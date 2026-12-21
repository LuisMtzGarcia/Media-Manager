import { parse } from "parse5";
import type { DefaultTreeAdapterTypes as Dom } from "parse5";
import type { Entry } from "yauzl";
import { prepareArchive } from "./archives";
import { normalize as normalizeText, type Title } from "./catalog";
import { normalizeBook } from "./book-normalize";
import { BOOK_LIMIT, bookArchiveLimit, extractBookEntry, inspectBook, openBookZip } from "./books";
import { manifest } from "./grants";
import { validateIdentity } from "./intake";
import { digest } from "./state";
import { component, type Storage } from "./storage";

const MIB = 1024 ** 2;

export const COLLECTION_LIMIT = {
  maxBytes: 256 * MIB,
  maxExpandedBytes: 512 * MIB,
  maxEntries: 16,
  maxMemberBytes: bookArchiveLimit(false),
  maxRatio: BOOK_LIMIT.maxRatio,
  maxIssues: 12,
} as const;

export const GETCOMICS_PAGE_ORIGIN = "https://getcomics.org";
export const GETCOMICS_DIRECT_HOSTS = ["light.getcomics.info", "shadow.getcomics.info"] as const;
export const HANDOFF_SCHEMA = "media-manager.book-collection-handoff.v1";

export const DARK_KNIGHT_RETURNS_1986 = {
  title: {
    id: "comic:batman-the-dark-knight-returns",
    name: "Batman: The Dark Knight Returns",
    year: 1986,
    kind: "comic",
    aliases: ["The Dark Knight Returns", "Batman: The Dark Knight"],
  } satisfies Title,
  units: [1, 2, 3, 4] as const,
  archiveBytes: 234_053_853,
  pageRef: "/dc/batman-the-dark-knight-returns-1-4/",
  edition: "original-four-issue-collection",
} as const;

export type DirectLinkLabel = "download" | "mirror";
export type DirectArchiveLink = { label: DirectLinkLabel; url: string; order: number };
export type DirectArchiveResult = {
  data: Buffer;
  bytes: number;
  sha256: string;
  label: DirectLinkLabel;
  redirectHost?: string;
};

export interface DirectArchiveOptions {
  http?: typeof fetch;
  expectedBytes?: number;
  expectedSha256?: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type CollectionMember = {
  name: string;
  base: string;
  parent: string;
  kind: "cbz" | "cbr";
  bytes: Buffer;
};

export type CollectionIssue = {
  unit: number;
  number: number;
  member: string;
  sourceBytes: number;
  sourceSha256: string;
  data: Buffer;
  bytes: number;
  sha256: string;
  pages: number;
  info: Awaited<ReturnType<typeof inspectBook>>["info"];
};

export type BookCollectionSplit = {
  archiveBytes: number;
  archiveSha256: string;
  members: { name: string; bytes: number; sha256: string }[];
  issues: CollectionIssue[];
};

export interface SplitBookCollectionOptions {
  units: number[];
  expectedBytes?: number;
  expectedSha256?: string;
  requireMemberYear?: boolean;
  verifyImages?: boolean;
  cbrPath?: (member: {
    name: string;
    sha256: string;
    bytes: Buffer;
  }) => string | undefined | Promise<string | undefined>;
  prepareCbrMember?: (
    member: { name: string; sha256: string; bytes: Buffer },
    title: Title,
    unit: number,
  ) => Promise<Buffer>;
}

export type CollectionHandoff = {
  schema: typeof HANDOFF_SCHEMA;
  title: { id: string; name: string; year: number; kind: "comic" };
  edition: {
    provider: "getcomics";
    form: string;
    issueCount: number;
    units: number[];
  };
  source: {
    file: string;
    bytes: number;
    sha256: string;
    members: number;
    linkLabel: DirectLinkLabel | null;
    pageRef: string | null;
  };
  issues: {
    unit: number;
    offerName: string;
    file: string;
    bytes: number;
    sha256: string;
    pages: number;
    series: string;
    number: number;
    year: number;
    language: string | null;
    sourceMember: string;
    sourceBytes: number;
    sourceSha256: string;
  }[];
};

function textOf(node: Dom.Node, depth = 0): string {
  if (depth > 60) return "";
  if ("value" in node) return node.value;
  if ("childNodes" in node) return node.childNodes.map((child) => textOf(child, depth + 1)).join("");
  return "";
}

function attr(node: Dom.Element, name: string) {
  return node.attrs.find((item) => item.name === name)?.value ?? "";
}

function walk(root: Dom.Node) {
  const nodes = [root];
  const elements: Dom.Element[] = [];
  while (nodes.length) {
    const node = nodes.pop() as Dom.Node;
    if ("tagName" in node) {
      if (["style", "script", "noscript", "template", "iframe"].includes(node.tagName)) continue;
      elements.push(node);
    }
    if ("childNodes" in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        nodes.push(node.childNodes[index]);
    if (nodes.length + elements.length > 60000) throw Error("SIZE_LIMIT");
  }
  return elements;
}

function safeDecodedPath(pathname: string) {
  if (
    pathname.length > 1024 ||
    pathname.includes("//") ||
    /[\p{Cc}\p{Cf}\\]/u.test(pathname) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|2e|2f|5c|7f)/iu.test(pathname)
  )
    throw Error("UNSAFE_URL");
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw Error("UNSAFE_URL");
  }
  if (/[\p{Cc}\p{Cf}\\]/u.test(decoded)) throw Error("UNSAFE_URL");
  const trimmed = decoded.startsWith("/") ? decoded.slice(1) : decoded;
  for (const part of trimmed.split("/")) {
    if (!part || part === "." || part === "..") throw Error("UNSAFE_URL");
  }
}

const UNSAFE_RAW = /[\\]|%(?:0[0-9a-f]|1[0-9a-f]|2e|2f|5c|7f)/iu;

export function directArchiveUrl(raw: string) {
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    /[\p{Cc}\p{Cf}\s]/u.test(raw) ||
    UNSAFE_RAW.test(raw)
  )
    throw Error("UNSAFE_URL");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error("UNSAFE_URL");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "getcomics.org" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith("/dls/")
  )
    throw Error("UNSAFE_URL");
  safeDecodedPath(url.pathname);
  return url;
}

function redirectArchiveUrl(raw: string | null, from: URL) {
  if (!raw || raw.length > 2048 || /[\p{Cc}\p{Cf}\s]/u.test(raw) || UNSAFE_RAW.test(raw))
    throw Error("UNSAFE_REDIRECT");
  if (from.hostname !== "getcomics.org" || !from.pathname.startsWith("/dls/"))
    throw Error("UNSAFE_REDIRECT");
  let url: URL;
  try {
    url = new URL(raw, from);
  } catch {
    throw Error("UNSAFE_REDIRECT");
  }
  if (
    url.protocol !== "https:" ||
    !GETCOMICS_DIRECT_HOSTS.includes(url.hostname as (typeof GETCOMICS_DIRECT_HOSTS)[number]) ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === "/" ||
    url.pathname.length < 2 ||
    url.pathname.length > 1024 ||
    (url.search && url.search.length > 1024)
  )
    throw Error("UNSAFE_REDIRECT");
  try {
    safeDecodedPath(url.pathname);
  } catch {
    throw Error("UNSAFE_REDIRECT");
  }
  if (url.search && /%(?:0[0-9a-f]|1[0-9a-f]|2e|2f|5c|7f)/iu.test(url.search))
    throw Error("UNSAFE_REDIRECT");
  return url;
}

export function directArchiveLinks(html: string): DirectArchiveLink[] {
  if (typeof html !== "string" || html.length > 4 * MIB) throw Error("SIZE_LIMIT");
  const links: DirectArchiveLink[] = [];
  const seen = new Set<string>();
  let order = 0;
  for (const node of walk(parse(html))) {
    if (node.tagName !== "a") continue;
    const text = textOf(node)
      .normalize("NFKC")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    const label: DirectLinkLabel | undefined = /^(?:mirror\s+)?download(?:\s+now)?$/.test(text)
      ? text.startsWith("mirror")
        ? "mirror"
        : "download"
      : undefined;
    if (!label) continue;
    const url = directArchiveUrl(attr(node, "href"));
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    links.push({ label, url: url.href, order: order++ });
  }
  if (!links.length) throw Error("NO_DIRECT_LINK");
  return links;
}

async function discard(response: Response) {
  if (response.body) await response.body.cancel().catch(() => undefined);
}

function isRedirect(status: number) {
  return [301, 302, 303, 307, 308].includes(status);
}

async function fetchOneDirectArchive(
  link: DirectArchiveLink,
  options: DirectArchiveOptions,
): Promise<DirectArchiveResult> {
  const start = directArchiveUrl(link.url);
  const http = options.http ?? fetch;
  const maxBytes = options.maxBytes ?? COLLECTION_LIMIT.maxBytes;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > COLLECTION_LIMIT.maxBytes ||
    (options.expectedBytes !== undefined &&
      (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes <= 0))
  )
    throw Error("SIZE_LIMIT");
  const timeoutMs = options.timeoutMs ?? 600_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error("INVALID_TIMEOUT");
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const init: RequestInit = {
    method: "GET",
    redirect: "manual",
    credentials: "omit",
    headers: { Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1" },
    signal,
  };
  let current = start;
  let response = await http(current, init);
  let redirects = 0;
  if (isRedirect(response.status)) {
    const location = response.headers.get("location");
    await discard(response);
    current = redirectArchiveUrl(location, current);
    redirects = 1;
    response = await http(current, init);
    if (isRedirect(response.status)) {
      await discard(response);
      throw Error("UNSAFE_REDIRECT");
    }
  }
  if (response.status === 429) {
    await discard(response);
    throw Error("RATE_LIMIT");
  }
  if (response.status !== 200) {
    await discard(response);
    throw Error("PROVIDER_HTTP");
  }
  const contentType = response.headers.get("content-type");
  if (contentType && /text\/html/i.test(contentType)) {
    await discard(response);
    throw Error("BAD_MAGIC");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) {
      await discard(response);
      throw Error("SIZE_LIMIT");
    }
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes) {
      await discard(response);
      throw Error("SIZE_LIMIT");
    }
    if (options.expectedBytes !== undefined && length !== options.expectedBytes) {
      await discard(response);
      throw Error("SIZE_MISMATCH");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) throw Error("PROVIDER_HTTP");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) throw Error("SIZE_LIMIT");
      if (options.expectedBytes !== undefined && length > options.expectedBytes)
        throw Error("SIZE_MISMATCH");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!length) throw Error("SIZE_LIMIT");
  if (options.expectedBytes !== undefined && length !== options.expectedBytes)
    throw Error("SIZE_MISMATCH");
  const data = Buffer.concat(chunks);
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b || data[2] !== 0x03 || data[3] !== 0x04)
    throw Error("BAD_MAGIC");
  const sha256 = digest(data);
  if (options.expectedSha256 !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(options.expectedSha256) || sha256 !== options.expectedSha256)
      throw Error("CHECKSUM");
  }
  return {
    data,
    bytes: data.length,
    sha256,
    label: link.label,
    ...(redirects ? { redirectHost: current.hostname } : {}),
  };
}

export async function fetchDirectArchive(
  links: DirectArchiveLink[],
  options: DirectArchiveOptions = {},
): Promise<DirectArchiveResult> {
  if (!Array.isArray(links) || !links.length) throw Error("NO_DIRECT_LINK");
  if (links.length > 8) throw Error("UNSAFE_URL");
  const normalized = links.map((link) => {
    if (
      !link ||
      !["download", "mirror"].includes(link.label) ||
      !Number.isSafeInteger(link.order) ||
      link.order < 0
    )
      throw Error("UNSAFE_URL");
    const url = directArchiveUrl(link.url);
    return { ...link, url: url.href };
  });
  const seen = new Set<string>();
  const ordered = normalized
    .filter((link) => {
      const key = link.label + "\0" + link.url;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((left, right) => {
      const rank = Number(left.label === "mirror") - Number(right.label === "mirror");
      return rank || left.order - right.order;
    });
  let lastError: unknown;
  for (const link of ordered) {
    try {
      return await fetchOneDirectArchive(link, options);
    } catch (error) {
      if (
        error instanceof Error &&
        ["UNSAFE_URL", "UNSAFE_REDIRECT", "CHECKSUM", "SIZE_MISMATCH", "BAD_MAGIC"].includes(
          error.message,
        )
      )
        throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : Error("PROVIDER_HTTP");
}

function validPart(part: string) {
  return (
    !!part &&
    part.length <= 200 &&
    part !== "." &&
    part !== ".." &&
    !part.startsWith(".") &&
    !part.startsWith(" ") &&
    !part.endsWith(".") &&
    !part.endsWith(" ") &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
  );
}

async function readOuterArchive(data: Buffer): Promise<CollectionMember[]> {
  if (!Buffer.isBuffer(data) || data.length <= 0) throw Error("UNSAFE_ARCHIVE");
  if (data.length > COLLECTION_LIMIT.maxBytes) throw Error("SIZE_LIMIT");
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b || data[2] !== 0x03 || data[3] !== 0x04)
    throw Error("BAD_MAGIC");
  const zip = await openBookZip(data).catch(() => {
    throw Error("UNSAFE_ARCHIVE");
  });
  const members: CollectionMember[] = [];
  const seen = new Set<string>();
  let directory: string | undefined;
  let raw = 0;
  let total = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      zip
        .on("error", () => fail(Error("UNSAFE_ARCHIVE")))
        .once("end", () => {
          if (settled) return;
          settled = true;
          resolve();
        });
      zip.on("entry", (entry: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++raw > COLLECTION_LIMIT.maxEntries) throw Error("UNSAFE_ARCHIVE");
            const name = entry.fileName;
            if (
              !name ||
              name.length > 400 ||
              name.includes("\\") ||
              name.startsWith("/") ||
              /[\p{Cc}\p{Cf}]/u.test(name) ||
              entry.generalPurposeBitFlag & 1 ||
              ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
            )
              throw Error("UNSAFE_ARCHIVE");
            const isDirectory = name.endsWith("/");
            const clean = isDirectory ? name.slice(0, -1) : name;
            const parts = clean.split("/");
            if (!parts.length || parts.some((part) => !validPart(part))) throw Error("UNSAFE_ARCHIVE");
            if (isDirectory) {
              if (parts.length !== 1 || entry.uncompressedSize !== 0 || directory !== undefined)
                throw Error("UNSAFE_ARCHIVE");
              directory = parts[0];
              zip.readEntry();
              return;
            }
            if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0x4000 || parts.length > 2)
              throw Error("UNSAFE_ARCHIVE");
            const base = parts[parts.length - 1];
            const parent = parts.length === 2 ? parts[0] : "";
            const lower = base.toLowerCase();
            const kind = lower.endsWith(".cbz")
              ? ("cbz" as const)
              : lower.endsWith(".cbr")
                ? ("cbr" as const)
                : undefined;
            if (!kind || lower === ".cbz" || lower === ".cbr") throw Error("UNSAFE_ARCHIVE");
            const key = clean.toLowerCase();
            if (seen.has(key)) throw Error("UNSAFE_ARCHIVE");
            seen.add(key);
            if (
              !Number.isSafeInteger(entry.uncompressedSize) ||
              entry.uncompressedSize <= 0 ||
              entry.uncompressedSize > COLLECTION_LIMIT.maxMemberBytes ||
              entry.uncompressedSize > Math.max(1024, entry.compressedSize * COLLECTION_LIMIT.maxRatio)
            )
              throw Error("UNSAFE_ARCHIVE");
            total += entry.uncompressedSize;
            if (total > COLLECTION_LIMIT.maxExpandedBytes) throw Error("UNSAFE_ARCHIVE");
            if (members.length >= COLLECTION_LIMIT.maxIssues) throw Error("UNSAFE_ARCHIVE");
            const bytes = await extractBookEntry(zip, entry);
            if (bytes.length !== entry.uncompressedSize) throw Error("UNSAFE_ARCHIVE");
            members.push({ name: clean, base, parent, kind, bytes });
            zip.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      try {
        zip.readEntry();
      } catch {
        fail(Error("UNSAFE_ARCHIVE"));
      }
    });
  } finally {
    zip.close();
  }
  if (!members.length) throw Error("UNSAFE_ARCHIVE");
  const parent = members[0].parent;
  if (members.some((member) => member.parent !== parent)) throw Error("UNSAFE_ARCHIVE");
  if (directory !== undefined && directory !== parent) throw Error("UNSAFE_ARCHIVE");
  return members;
}

function normalizeUnits(units: number[]) {
  if (
    !Array.isArray(units) ||
    !units.length ||
    units.length > COLLECTION_LIMIT.maxIssues ||
    units.some((unit) => !Number.isSafeInteger(unit) || unit <= 0 || unit > 9999) ||
    new Set(units).size !== units.length
  )
    throw Error("BAD_EDITION");
  return [...units].sort((left, right) => left - right);
}

function labelTokens(label: string) {
  const text = label.replaceAll("&", " and ");
  return (text.match(/\p{L}+|\p{N}+/gu) ?? []).map(
    (token) => normalizeText(token) || token.toLowerCase(),
  );
}

function findTitleMatch(tokens: string[], candidates: string[][]) {
  for (const needle of candidates) {
    if (!needle.length) continue;
    for (let start = 0; start + needle.length <= tokens.length; start++) {
      if (needle.every((token, index) => tokens[start + index] === token)) return true;
    }
  }
  return false;
}

function memberUnit(memberName: string, title: Title, units: number[], requireYear: boolean) {
  const parts = memberName.split("/");
  const base = (parts[parts.length - 1] ?? "").replace(/\.(?:cbz|cbr)$/i, "");
  const full = memberName.replace(/\.(?:cbz|cbr)$/i, "");
  const candidates = [title.name, ...(title.aliases ?? [])]
    .map((name) => labelTokens(name))
    .filter((tokens) => tokens.length > 0);
  if (!findTitleMatch(labelTokens(full), candidates)) throw Error("BAD_EDITION");
  const years = [...full.matchAll(/\d+/g)]
    .filter((match) => match[0].length === 4 && Number(match[0]) >= 1900 && Number(match[0]) <= 2099)
    .map((match) => Number(match[0]));
  if (years.some((year) => year !== title.year)) throw Error("BAD_EDITION");
  if (requireYear && !years.some((year) => year === title.year)) throw Error("BAD_EDITION");
  const ofMatch = base.match(/(\d{1,4})\s*\(\s*of\s+(\d{1,4})\s*\)/i);
  if (ofMatch && Number(ofMatch[2]) !== Math.max(...units)) throw Error("BAD_EDITION");
  const baseWithoutCount = ofMatch ? base.replace(/\(\s*of\s+\d{1,4}\s*\)/i, "") : base;
  const issues = [...baseWithoutCount.matchAll(/\d+/g)]
    .filter((match) => !(match[0].length === 4 && Number(match[0]) >= 1900 && Number(match[0]) <= 2099))
    .map((match) => Number(match[0]));
  if (issues.length !== 1) throw Error("BAD_EDITION");
  const unit = issues[0];
  if (ofMatch && Number(ofMatch[1]) !== unit) throw Error("BAD_EDITION");
  if (!Number.isSafeInteger(unit) || !units.includes(unit)) throw Error("BAD_EDITION");
  return unit;
}

function isRar(bytes: Buffer) {
  if (bytes.length < 8) return false;
  const head = bytes.subarray(0, 8).toString("hex");
  return head.startsWith("526172211a0700") || head === "526172211a070100";
}

function isZip(bytes: Buffer) {
  return (
    bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
  );
}

function comparePageNames(left: string, right: string) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a.localeCompare(b, "en", { numeric: true }) || (left < right ? -1 : left > right ? 1 : 0);
}

async function pageHashes(data: Buffer) {
  const zip = await openBookZip(data);
  const pages: { base: string; hash: string }[] = [];
  let count = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      zip.on("error", fail).once("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (entry: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++count > BOOK_LIMIT.maxEntries) throw Error("UNSAFE_ARCHIVE");
            const name = entry.fileName;
            if (!name.endsWith("/") && /\.(?:jpe?g|png|webp)$/i.test(name)) {
              const bytes = await extractBookEntry(zip, entry);
              pages.push({
                base: (name.split("/").pop() ?? name).toLowerCase(),
                hash: digest(bytes),
              });
            }
            zip.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  pages.sort((left, right) => comparePageNames(left.base, right.base));
  return pages.map((page) => page.hash);
}

export async function splitBookCollection(
  data: Buffer,
  title: Title,
  options: SplitBookCollectionOptions,
): Promise<BookCollectionSplit> {
  if (
    !title ||
    typeof title.name !== "string" ||
    !title.name ||
    title.name.length > 220 ||
    /[\p{Cc}\p{Cf}]/u.test(title.name) ||
    title.kind !== "comic" ||
    !Number.isSafeInteger(title.year) ||
    title.year <= 0 ||
    !Array.isArray(title.aliases)
  )
    throw Error("BAD_METADATA");
  const units = normalizeUnits(options.units);
  if (!Buffer.isBuffer(data) || data.length <= 0) throw Error("UNSAFE_ARCHIVE");
  if (data.length > COLLECTION_LIMIT.maxBytes) throw Error("SIZE_LIMIT");
  const archiveSha256 = digest(data);
  if (options.expectedBytes !== undefined) {
    if (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes <= 0)
      throw Error("BAD_EDITION");
    if (data.length !== options.expectedBytes) throw Error("SIZE_MISMATCH");
  }
  if (options.expectedSha256 !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(options.expectedSha256) || archiveSha256 !== options.expectedSha256)
      throw Error("CHECKSUM");
  }
  const members = await readOuterArchive(data);
  if (members.length !== units.length) throw Error("BAD_EDITION");
  const seenUnits = new Set<number>();
  const seenSources = new Set<string>();
  const parsed = members.map((member) => {
    const unit = memberUnit(member.name, title, units, options.requireMemberYear ?? true);
    if (seenUnits.has(unit)) throw Error("BAD_EDITION");
    seenUnits.add(unit);
    const sourceSha256 = digest(member.bytes);
    if (seenSources.has(sourceSha256)) throw Error("BAD_EDITION");
    seenSources.add(sourceSha256);
    if (member.kind === "cbz") {
      if (!isZip(member.bytes)) throw Error("BAD_MAGIC");
    } else if (!isRar(member.bytes)) {
      throw Error("BAD_MAGIC");
    }
    return { member, unit, sourceSha256 };
  });
  if (units.some((unit) => !seenUnits.has(unit))) throw Error("BAD_EDITION");
  parsed.sort((left, right) => left.unit - right.unit);
  const outputs = new Set<string>();
  const issues: CollectionIssue[] = [];
  for (const item of parsed) {
    let sourceCbz: Buffer;
    if (item.member.kind === "cbz") {
      sourceCbz = item.member.bytes;
    } else {
      const member = {
        name: item.member.name,
        sha256: item.sourceSha256,
        bytes: item.member.bytes,
      };
      sourceCbz = options.prepareCbrMember
        ? await options.prepareCbrMember(member, title, item.unit)
        : await prepareCbrWithArchiveHelper(member, title, item.unit, options.cbrPath);
      if (!isZip(sourceCbz)) throw Error("BAD_MAGIC");
    }
    const normalized = await normalizeBook(sourceCbz, title, item.unit, true);
    const inspected = await inspectBook(normalized);
    validateIdentity(title, item.unit, inspected.info);
    if (inspected.info.LanguageISO !== "en") throw Error("BAD_METADATA");
    if (options.verifyImages !== false) {
      const sourcePages = await pageHashes(sourceCbz);
      const normalizedPages = await pageHashes(normalized);
      if (
        sourcePages.length !== normalizedPages.length ||
        sourcePages.some((hash, index) => hash !== normalizedPages[index])
      )
        throw Error("IMAGE_LOSS");
    }
    const sha256 = digest(normalized);
    if (outputs.has(sha256)) throw Error("BAD_EDITION");
    outputs.add(sha256);
    issues.push({
      unit: item.unit,
      number: inspected.info.Number,
      member: item.member.name,
      sourceBytes: item.member.bytes.length,
      sourceSha256: item.sourceSha256,
      data: normalized,
      bytes: normalized.length,
      sha256,
      pages: inspected.pages,
      info: inspected.info,
    });
  }
  return {
    archiveBytes: data.length,
    archiveSha256,
    members: parsed.map((item) => ({
      name: item.member.name,
      bytes: item.member.bytes.length,
      sha256: item.sourceSha256,
    })),
    issues,
  };
}

async function prepareCbrWithArchiveHelper(
  member: { name: string; sha256: string; bytes: Buffer },
  title: Title,
  unit: number,
  cbrPath: SplitBookCollectionOptions["cbrPath"],
) {
  if (!cbrPath) throw Error("CBR_WORK_PATH_REQUIRED");
  const path = await cbrPath(member);
  if (typeof path !== "string" || !path) throw Error("CBR_WORK_PATH_REQUIRED");
  const [grant] = manifest([
    {
      title: title.id,
      kind: "comic",
      year: title.year,
      season: 1,
      unit,
      authorized: true,
      name: title.name.slice(0, 120),
      bytes: member.bytes.length,
      sha256: member.sha256,
      via: { type: "local", file: member.sha256 + ".cbr" },
      archive: { format: "cbr" },
    },
  ]);
  return prepareArchive(path, grant, title);
}

export async function stageCollectionSourceMembers(
  storage: Pick<Storage, "publish">,
  title: Title,
  original: Buffer,
  units: number[],
) {
  if (!Buffer.isBuffer(original) || original.length <= 0) throw Error("UNSAFE_ARCHIVE");
  if (original.length > COLLECTION_LIMIT.maxBytes) throw Error("SIZE_LIMIT");
  if (!isZip(original)) throw Error("BAD_MAGIC");
  const sortedUnits = normalizeUnits(units);
  const members = await readOuterArchive(original);
  const directory = collectionHandoffDirectory(title, sortedUnits);
  const sourceSha256 = digest(original);
  await storage.publish(["Processing", directory], sourceSha256 + ".zip", original);
  const cbrPaths = new Map<string, string>();
  const audit: { name: string; bytes: number; sha256: string; kind: "cbz" | "cbr" }[] = [];
  for (const member of members) {
    const sha256 = digest(member.bytes);
    if (member.kind === "cbr") {
      const path = await storage.publish(
        ["Processing", directory, "members"],
        sha256 + ".cbr",
        member.bytes,
      );
      cbrPaths.set(sha256, path);
    }
    audit.push({ name: member.name, bytes: member.bytes.length, sha256, kind: member.kind });
  }
  return { directory, sourceSha256, cbrPaths, members: audit };
}

export function collectionHandoffDirectory(title: Title, units: number[]) {
  const sorted = normalizeUnits(units);
  const slug = (title.id.split(":").pop() ?? title.name)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const range = sorted[0] + "-" + sorted[sorted.length - 1];
  return component(`collection-${slug || "book"}-${title.year}-issues-${range}`);
}

export async function stageCollectionHandoff(
  storage: Pick<Storage, "publish">,
  title: Title,
  original: Buffer,
  split: BookCollectionSplit,
  options: { label?: DirectLinkLabel; pageRef?: string; edition?: string } = {},
): Promise<{ directory: string; relativeManifest: string; manifest: CollectionHandoff }> {
  if (
    !Buffer.isBuffer(original) ||
    original.length !== split.archiveBytes ||
    digest(original) !== split.archiveSha256
  )
    throw Error("CHECKSUM");
  const units = split.issues.map((issue) => issue.unit);
  if (
    !split.issues.length ||
    new Set(units).size !== units.length ||
    units.some((unit, index) => index > 0 && unit <= units[index - 1])
  )
    throw Error("BAD_EDITION");
  const directory = collectionHandoffDirectory(title, units);
  const parts = ["Processing", directory];
  const sourceName = split.archiveSha256 + ".zip";
  await storage.publish(parts, sourceName, original);
  for (const issue of split.issues) {
    if (
      !Buffer.isBuffer(issue.data) ||
      issue.data.length !== issue.bytes ||
      digest(issue.data) !== issue.sha256 ||
      issue.sha256 !== digest(issue.data)
    )
      throw Error("CHECKSUM");
    await storage.publish(parts, issue.sha256 + ".cbz", issue.data);
  }
  const manifest: CollectionHandoff = {
    schema: HANDOFF_SCHEMA,
    title: { id: title.id, name: title.name, year: title.year, kind: "comic" },
    edition: {
      provider: "getcomics",
      form:
        options.edition ??
        (units.length === 4 && units[0] === 1 ? "original-four-issue-collection" : "issue-collection"),
      issueCount: units.length,
      units,
    },
    source: {
      file: directory + "/" + sourceName,
      bytes: split.archiveBytes,
      sha256: split.archiveSha256,
      members: split.members.length,
      linkLabel: options.label ?? null,
      pageRef: options.pageRef ?? null,
    },
    issues: split.issues.map((issue) => ({
      unit: issue.unit,
      offerName: issue.sha256 + ".cbz",
      file: directory + "/" + issue.sha256 + ".cbz",
      bytes: issue.bytes,
      sha256: issue.sha256,
      pages: issue.pages,
      series: String(issue.info.Series),
      number: Number(issue.info.Number),
      year: Number(issue.info.Year),
      language: typeof issue.info.LanguageISO === "string" ? issue.info.LanguageISO : null,
      sourceMember: issue.member,
      sourceBytes: issue.sourceBytes,
      sourceSha256: issue.sourceSha256,
    })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  await storage.publish(parts, "manifest.json", manifestBytes);
  return { directory, relativeManifest: directory + "/manifest.json", manifest };
}
