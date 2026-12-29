import type { Entry } from "yauzl";
import { readRarPages } from "./archives";
import { normalize as normalizeText, type Title } from "./catalog";
import {
  BOOK_LIMIT,
  bookLimits,
  extractBookEntry,
  openBookZip,
  parseComicInfo,
  type BookInfo,
} from "./books";

// Content checks for downloaded comic archives. An archive is opened with the
// same bounded ZIP reader used for normalization; no page bytes are decoded
// here except the small ComicInfo metadata and the nested member archives.
export const COMIC_CONTENT_MIN_ISSUE_PAGES = 2;
// A standard US comic issue has roughly 20-22 story pages. Fifteen is a
// conservative floor: it rejects a lone issue or a truncated scan substituted
// for a multi-issue run while allowing sparse real scans. Y: The Last Man
// #1-60 is about 1,300-1,500 pages, well above the 900-page floor.
export const COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE = 15;

const MAX_NESTED_ARCHIVE_BYTES = 2 * 1024 ** 3;
const MAX_DEPTH = 2;

export type ComicContentIssue = {
  unit: number;
  path: string;
  pages: number;
};

export type ComicContentReport = {
  ok: boolean;
  reason?: string;
  mode: "single" | "issues" | "edition";
  completeByEdition: boolean;
  issues: number[];
  pages: number;
  candidates: ComicContentIssue[];
  volumes?: number[];
};

type ZipEntryMeta = {
  name: string;
  base: string;
  parts: string[];
  parent: string;
  kind: "image" | "xml" | "nested";
  nestedType?: "cbz" | "cbr";
  read: () => Promise<Buffer>;
};

function validPart(part: string, benign: boolean) {
  return (
    !!part &&
    part.length <= 200 &&
    part !== "." &&
    part !== ".." &&
    (!part.startsWith(".") ||
      (benign && (part.toLowerCase() === ".ds_store" || part.startsWith("._")))) &&
    !part.startsWith(" ") &&
    !part.endsWith(".") &&
    !part.endsWith(" ") &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
  );
}

function benignEntry(parts: string[]) {
  const first = (parts[0] ?? "").toLowerCase();
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  return (
    first === "__macosx" ||
    base === ".ds_store" ||
    base === "thumbs.db" ||
    base === "zwater.jpg" ||
    base.startsWith("._") ||
    /\.(?:nfo|txt|url|ion|sfv|xml|pdf|epub|html?|docx?)$/.test(base)
  );
}

// One streaming pass over a ZIP's entries. Nested archives and pages are read
// lazily one entry at a time so inspection keeps only the archive plus at most
// one member in memory; extraction keeps only the wanted pages.
async function scanZip(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  onEntry: (entry: ZipEntryMeta) => Promise<void> | void,
): Promise<void> {
  const zip = await openBookZip(data).catch(() => {
    throw Error("UNSAFE_ARCHIVE");
  });
  const seen = new Set<string>();
  let count = 0;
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
      zip.on("error", () => fail(Error("UNSAFE_ARCHIVE"))).once("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++raw > limits.maxEntries * 2) throw Error("UNSAFE_ARCHIVE");
            const name = e.fileName;
            if (
              !name ||
              name.length > 400 ||
              name.includes("\\") ||
              name.startsWith("/") ||
              /[\p{Cc}\p{Cf}]/u.test(name) ||
              e.generalPurposeBitFlag & 1 ||
              ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000
            )
              throw Error("UNSAFE_ARCHIVE");
            const isDirectory = name.endsWith("/");
            const clean = isDirectory ? name.slice(0, -1) : name;
            const parts = clean.split("/");
            const base = parts[parts.length - 1] ?? "";
            const benign = benignEntry(parts) && base.toLowerCase() !== "comicinfo.xml";
            if (!parts.length || parts.some((part) => !validPart(part, benign)))
              throw Error("UNSAFE_ARCHIVE");
            if (isDirectory || benign) {
              zip.readEntry();
              return;
            }
            if (((e.externalFileAttributes >>> 16) & 0xf000) === 0x4000)
              throw Error("UNSAFE_ARCHIVE");
            const parent = parts.slice(0, -1).join("/");
            const key = clean.toLowerCase();
            if (seen.has(key)) throw Error("UNSAFE_ARCHIVE");
            seen.add(key);
            const lower = base.toLowerCase();
            const isImage = /\.(?:jpe?g|png|webp)$/.test(lower);
            const isXml = lower === "comicinfo.xml";
            const isNested = /\.(?:cbz|cbr)$/.test(lower);
            if (!isImage && !isXml && !isNested) throw Error("UNSAFE_ARCHIVE");
            if (++count > limits.maxEntries) throw Error("UNSAFE_ARCHIVE");
            if (isXml) {
              if (
                e.uncompressedSize <= 0 ||
                e.uncompressedSize > limits.maxXmlBytes ||
                e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
              )
                throw Error("BAD_METADATA");
            } else if (isNested) {
              if (
                !Number.isSafeInteger(e.uncompressedSize) ||
                e.uncompressedSize <= 0 ||
                e.uncompressedSize > MAX_NESTED_ARCHIVE_BYTES ||
                e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
              )
                throw Error("UNSAFE_ARCHIVE");
            } else if (
              e.uncompressedSize <= 0 ||
              e.uncompressedSize > limits.maxEntryBytes ||
              e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
            ) {
              throw Error("UNSAFE_ARCHIVE");
            }
            total += e.uncompressedSize;
            if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
              throw Error("UNSAFE_ARCHIVE");
            let cached: Promise<Buffer> | undefined;
            const read = () => {
              cached ??= extractBookEntry(zip, e);
              return cached;
            };
            await onEntry({
              name: clean,
              base,
              parts,
              parent,
              kind: isXml ? "xml" : isNested ? "nested" : "image",
              ...(isNested ? { nestedType: lower.endsWith(".cbz") ? ("cbz" as const) : ("cbr" as const) } : {}),
              read,
            });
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
}

type Candidate = {
  path: string;
  pages: number;
  info?: BookInfo;
  imageNames: string[];
};

function parseInfoBuffer(bytes: Buffer | undefined): BookInfo | undefined {
  if (!bytes) return undefined;
  try {
    return parseComicInfo(bytes.toString("utf8"), {
      allowUnusableNumber: true,
      allowMissingYear: true,
    });
  } catch {
    throw Error("BAD_METADATA");
  }
}
function titleTokens(value: string) {
  return (value.replaceAll("&", " and ").match(/[\p{L}\p{N}]+/gu) ?? []).map(
    (token) => normalizeText(token) || token.toLowerCase(),
  );
}

function containsTokens(haystack: string[], needle: string[]) {
  if (!needle.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start++) {
    if (needle.every((token, index) => haystack[start + index] === token)) return true;
  }
  return false;
}

function titleMatches(title: Title, text: string) {
  const tokens = titleTokens(text);
  const names = [title.name, ...(title.aliases ?? [])]
    .map(titleTokens)
    .filter((needle) => needle.length > 0);
  return names.some((needle) => containsTokens(tokens, needle));
}

function infoMatchesTitle(title: Title, info: BookInfo | undefined) {
  if (!info) return undefined;
  const series = String(info.Series ?? "");
  if (!series) return undefined;
  const normalized = normalizeText(series);
  const aliases = [title.name, ...(title.aliases ?? [])].map((name) => normalizeText(name));
  return aliases.includes(normalized) || titleMatches(title, series);
}

const SIDE_RE =
  /\b(?:extras?|bonus|cover\s*gallery|covers?|gallery|artwork|art\s*book|scans?|metadata|chapters?)\b/i;
const EXTRA_RE =
  /\b(?:extras?|bonus|cover\s*gallery|covers?|gallery|artwork|variant|promo|preview|sample)\b/i;
const COLLECTED_RE =
  /\b(?:tpb|trade\s*paperbacks?|omnibus|compendium|deluxe|hardcover|collection|collected)\b/i;
const VOLUME_RE = /\b(?:vol(?:ume)?|book|v)\.?\s*#?0*(\d{1,4})(?!\d)/i;
const EXPLICIT_ISSUE_RE =
  /(?:#\s*0*(\d{1,4})(?!\d)|\b(?:issue|iss|ch|chapter)\.?\s*#?0*(\d{1,4})(?!\d))/i;

function stripExt(name: string) {
  return name.replace(/\.(?:cbz|cbr|zip|rar)$/i, "");
}

function declaredRanges(releaseName: string | undefined) {
  const text = releaseName ?? "";
  let issueRange: [number, number] | undefined;
  const issue = text.match(/#\s*0*(\d+)\s*[-\u2013\u2014~]\s*#?0*(\d+)/);
  if (issue) {
    const first = Number(issue[1]);
    const last = Number(issue[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      issueRange = [first, last];
  }
  let volumeRange: [number, number] | undefined;
  const volume = text.match(
    /\b(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe(?:\s+edition)?|omnibus|compendium)\b[^\d#]{0,16}#?0*(\d+)\s*[-\u2013\u2014~]\s*(?:(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe(?:\s+edition)?|omnibus|compendium)\b[^\d#]{0,16})?#?0*(\d+)/i,
  );
  if (volume) {
    const first = Number(volume[1]);
    const last = Number(volume[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      volumeRange = [first, last];
  }
  return { issueRange, volumeRange };
}

function leafSegment(name: string) {
  const parts = name.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function parseIssueFromText(name: string): number | undefined {
  const text = stripExt(name);
  const explicit = text.match(EXPLICIT_ISSUE_RE);
  if (explicit) {
    const value = Number(explicit[1] ?? explicit[2]);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9999) return value;
  }
  // A volume marker without an explicit issue marker is a volume, never issue 1.
  if (VOLUME_RE.test(text)) return undefined;
  // Trailing or standalone short number, excluding years and release years.
  const candidates = [...text.matchAll(/(?<![\p{L}\p{N}])(\d{1,3})(?![\p{L}\p{N}])/gu)]
    .map((match) => ({ value: Number(match[1]), index: match.index ?? 0 }))
    .filter((entry) => entry.value > 0 && entry.value <= 999);
  if (!candidates.length) return undefined;
  const last = candidates[candidates.length - 1]!;
  const before = text.slice(0, last.index).toLowerCase();
  if (/\b(?:part|pt|disc|disk|cd|season|year)\s*[._-]?\s*$/.test(before)) return undefined;
  return last.value;
}

function parseIssueNumber(name: string): number | undefined {
  const segments = name.split("/").filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index--) {
    const value = parseIssueFromText(segments[index]!);
    if (value !== undefined) return value;
    // Only fall back to a parent folder when the leaf itself is generic.
    if (index === segments.length - 1 && !/^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(stripExt(segments[index]!)))
      return undefined;
  }
  return undefined;
}

function parseIssueRange(name: string): [number, number] | undefined {
  const leaf = stripExt(leafSegment(name));
  const explicit =
    leaf.match(/#\s*0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/) ??
    leaf.match(/\b(?:issues?|chapters?)\s*#?0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/i);
  if (explicit) {
    const first = Number(explicit[1]);
    const last = Number(explicit[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      return [first, last];
  }
  for (const match of leaf.matchAll(
    /(?<![\p{L}\p{N}#])0*(\d{1,3})\s*[-\u2013\u2014~]\s*0*(\d{1,3})(?![\p{L}\p{N}])/gu,
  )) {
    const before = leaf.slice(0, match.index ?? 0);
    if (/\b(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe|omnibus|compendium)\b[^\d]{0,14}$/i.test(before))
      continue;
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      return [first, last];
  }
  return undefined;
}

function parseVolumeFromText(name: string): number | undefined {
  const text = stripExt(name);
  const match = text.match(VOLUME_RE);
  if (match) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9999) return value;
  }
  const explicit = text.match(EXPLICIT_ISSUE_RE);
  if (explicit) return undefined;
  const candidates = [...text.matchAll(/(?<![\p{L}\p{N}])(\d{1,3})(?![\p{L}\p{N}])/gu)]
    .map((match) => Number(match[1]))
    .filter((value) => value > 0 && value <= 999);
  return candidates.at(-1);
}

function parseVolumeNumber(name: string): number | undefined {
  const segments = name.split("/").filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index--) {
    const value = parseVolumeFromText(segments[index]!);
    if (value !== undefined) return value;
    if (index === segments.length - 1 && !/^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(stripExt(segments[index]!)))
      return undefined;
  }
  return undefined;
}

function isExtraName(name: string) {
  const leaf = leafSegment(name);
  return SIDE_RE.test(leaf) || EXTRA_RE.test(leaf);
}

async function analyzeArchive(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  depth: number,
  prefix: string,
  processingDir?: string,
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  const imageGroups = new Map<string, { pages: number; names: string[] }>();
  const xmlByParent = new Map<string, Buffer>();
  await scanZip(data, limits, async (entry) => {
    if (entry.kind === "xml") {
      if (!xmlByParent.has(entry.parent)) xmlByParent.set(entry.parent, await entry.read());
      return;
    }
    if (entry.kind === "image") {
      const group = imageGroups.get(entry.parent) ?? { pages: 0, names: [] };
      group.pages++;
      group.names.push(entry.name);
      imageGroups.set(entry.parent, group);
      return;
    }
    if (depth >= MAX_DEPTH) throw Error("UNSAFE_ARCHIVE");
    const path = [prefix, entry.name].filter(Boolean).join("/");
    const bytes = await entry.read();
    if (entry.nestedType === "cbz") {
      candidates.push(...(await analyzeArchive(bytes, limits, depth + 1, path, processingDir)));
    } else {
      if (!processingDir) throw Error("UNSAFE_PATH");
      const pages = await readRarPages(bytes, {
        maxEntries: limits.maxEntries,
        maxEntryBytes: limits.maxEntryBytes,
        maxExpandedBytes: limits.maxExpandedBytes,
        maxRatio: limits.maxRatio,
        maxXmlBytes: limits.maxXmlBytes,
        workDir: processingDir,
      });
      const xml = pages.find((page) => page.base.toLowerCase() === "comicinfo.xml");
      const info = parseInfoBuffer(xml?.bytes);
      const imagePages = pages.filter((page) => /\.(?:jpe?g|png|webp)$/i.test(page.base));
      candidates.push({
        path,
        pages: imagePages.length,
        ...(info ? { info } : {}),
        imageNames: imagePages.map((page) => page.path),
      });
    }
  });
  if (imageGroups.size) {
    const rootXml = xmlByParent.get("");
    for (const [parent, group] of imageGroups) {
      const path = [prefix, parent].filter(Boolean).join("/");
      const xml =
        xmlByParent.get(parent) ??
        (imageGroups.size === 1 && parent !== "" ? rootXml : undefined);
      const info = parseInfoBuffer(xml);
      candidates.push({
        path,
        pages: group.pages,
        ...(info ? { info } : {}),
        imageNames: group.names,
      });
    }
  }
  return candidates;
}

async function extractFromArchive(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  targets: Map<string, number[]>,
  prefix: string,
  depth: number,
  processingDir: string | undefined,
  result: Map<number, { name: string; bytes: Buffer }[]>,
): Promise<void> {
  await scanZip(data, limits, async (entry) => {
    if (entry.kind === "image") {
      const groupPath = [prefix, entry.parent].filter(Boolean).join("/");
      const units = targets.get(groupPath);
      if (!units) return;
      const bytes = await entry.read();
      for (const unit of units) {
        const list = result.get(unit) ?? [];
        list.push({ name: entry.name, bytes });
        result.set(unit, list);
      }
      return;
    }
    if (entry.kind !== "nested") return;
    const path = [prefix, entry.name].filter(Boolean).join("/");
    let relevant = targets.has(path);
    if (!relevant) {
      for (const target of targets.keys()) {
        if (target.startsWith(path + "/")) {
          relevant = true;
          break;
        }
      }
    }
    if (!relevant) return;
    if (depth >= MAX_DEPTH) throw Error("UNSAFE_ARCHIVE");
    const bytes = await entry.read();
    if (entry.nestedType === "cbz") {
      await extractFromArchive(bytes, limits, targets, path, depth + 1, processingDir, result);
      return;
    }
    const units = targets.get(path);
    if (!units) return;
    if (!processingDir) throw Error("UNSAFE_PATH");
    const pages = await readRarPages(bytes, {
      maxEntries: limits.maxEntries,
      maxEntryBytes: limits.maxEntryBytes,
      maxExpandedBytes: limits.maxExpandedBytes,
      maxRatio: limits.maxRatio,
      maxXmlBytes: limits.maxXmlBytes,
      workDir: processingDir,
    });
    for (const page of pages) {
      if (!/\.(?:jpe?g|png|webp)$/i.test(page.base)) continue;
      for (const unit of units) {
        const list = result.get(unit) ?? [];
        list.push({ name: page.path, bytes: page.bytes });
        result.set(unit, list);
      }
    }
  });
}
function editionRange(units: number[]) {
  const sorted = [...new Set(units)].filter((unit) => Number.isSafeInteger(unit) && unit > 0).sort((a, b) => a - b);
  if (!sorted.length) return [];
  return Array.from({ length: sorted[sorted.length - 1]! - sorted[0]! + 1 }, (_, index) => sorted[0]! + index);
}

export async function inspectComicContent(
  data: Buffer,
  title: Title,
  options: { units: number[]; processingDir?: string; releaseName?: string },
): Promise<ComicContentReport> {
  const limits = bookLimits(data.length);
  const declared = declaredRanges(options.releaseName);
  const wanted = editionRange(options.units);
  if (!wanted.length)
    return { ok: false, reason: "no requested issues", mode: "single", completeByEdition: false, issues: [], pages: 0, candidates: [] };
  const candidates = await analyzeArchive(data, limits, 0, "", options.processingDir);
  if (!candidates.length)
    return { ok: false, reason: "archive has no readable comic pages", mode: "single", completeByEdition: false, issues: [], pages: 0, candidates: [] };

  const reject = (reason: string, mode: ComicContentReport["mode"]): ComicContentReport => ({
    ok: false,
    reason,
    mode,
    completeByEdition: false,
    issues: [],
    pages: candidates.reduce((sum, candidate) => sum + candidate.pages, 0),
    candidates: [],
  });

  // A single flat book (or a single folder/archive) is one work. If several
  // issues are requested it is judged as an edition/omnibus.
  if (candidates.length === 1) {
    const candidate = candidates[0]!;
    if (candidate.path && isExtraName(candidate.path)) return reject("no requested issues", "issues");
    const info = candidate.info;
    const titleOk = infoMatchesTitle(title, info);
    if (titleOk === false) return reject("different work", wanted.length > 1 ? "edition" : "single");
    const folderRange = candidate.path ? parseIssueRange(candidate.path) : undefined;
    if (folderRange) {
      const [first, last] = folderRange;
      const missing = wanted.filter((unit) => unit < first || unit > last);
      if (missing.length) return reject("missing issues " + missing.join(", "), "issues");
      const span = last - first + 1;
      const minimum =
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * Math.max(wanted.length, span);
      if (candidate.pages < minimum) return reject("tiny page count", "edition");
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: candidate.pages,
        candidates: [{ unit: wanted[0]!, path: candidate.path, pages: candidate.pages }],
        volumes: [1],
      };
    }
    if (wanted.length === 1) {
      if (info && Number.isSafeInteger(info.Number) && info.Number !== wanted[0])
        return reject("wrong issue", "single");
      if (candidate.path) {
        const namedIssue = parseIssueNumber(candidate.path);
        if (namedIssue === undefined && parseVolumeNumber(candidate.path) !== undefined)
          return reject("wrong issue", "single");
        if (namedIssue !== undefined && namedIssue !== wanted[0])
          return reject("wrong issue", "single");
      }
      if (candidate.pages < COMIC_CONTENT_MIN_ISSUE_PAGES) return reject("tiny page count", "single");
      return {
        ok: true,
        mode: "single",
        completeByEdition: false,
        issues: wanted,
        pages: candidate.pages,
        candidates: [{ unit: wanted[0]!, path: candidate.path, pages: candidate.pages }],
      };
    }
    if (candidate.path) {
      const leaf = stripExt(leafSegment(candidate.path));
      const issue = parseIssueNumber(candidate.path);
      if (issue !== undefined) {
        const missing = wanted.filter((unit) => unit !== issue);
        return reject("missing issues " + missing.join(", "), "issues");
      }
      if (VOLUME_RE.test(leaf) || /\btpb\b/i.test(leaf)) {
        const missing = declared.volumeRange
          ? Array.from(
              { length: declared.volumeRange[1] - declared.volumeRange[0] + 1 },
              (_, index) => declared.volumeRange![0] + index,
            ).filter((volume) => volume !== 1)
          : wanted.slice(1);
        return reject("missing volume " + (missing.join(", ") || "2"), "edition");
      }
    }
    const minimum = COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length;
    if (candidate.pages < minimum) return reject("tiny page count", "edition");
    return {
      ok: true,
      mode: "edition",
      completeByEdition: true,
      issues: wanted,
      pages: candidate.pages,
      candidates: candidate.path ? [{ unit: 1, path: candidate.path, pages: candidate.pages }] : [],
      volumes: [1],
    };
  }

  type Classified =
    | { kind: "extra"; candidate: Candidate }
    | { kind: "issue"; candidate: Candidate; unit: number; path: string }
    | { kind: "range"; candidate: Candidate; first: number; last: number }
    | { kind: "volume"; candidate: Candidate; volume: number }
    | { kind: "unknown"; candidate: Candidate };

  const classified: Classified[] = [];
  for (const candidate of candidates) {
    const name = candidate.path;
    if (isExtraName(name)) {
      classified.push({ kind: "extra", candidate });
      continue;
    }
    const info = candidate.info;
    const infoTitle = infoMatchesTitle(title, info);
    if (infoTitle === false) return reject("different work", "issues");
    const leaf = stripExt(leafSegment(name));
    const issueRange = parseIssueRange(leaf);
    if (issueRange) {
      classified.push({
        kind: "range",
        candidate,
        first: issueRange[0],
        last: issueRange[1],
      });
      continue;
    }
    const collectedMarker = COLLECTED_RE.test(leaf);
    const numberedVolume = VOLUME_RE.test(leaf) && !EXPLICIT_ISSUE_RE.test(leaf);
    if (collectedMarker || numberedVolume) {
      const volume = parseVolumeNumber(name);
      classified.push({ kind: "volume", candidate, volume: volume ?? 0 });
      continue;
    }
    if (info && infoTitle === true && Number.isSafeInteger(info.Number) && info.Number > 0) {
      classified.push({ kind: "issue", candidate, unit: info.Number, path: candidate.path });
      continue;
    }
    const issue = parseIssueNumber(name);
    if (issue !== undefined) {
      classified.push({ kind: "issue", candidate, unit: issue, path: candidate.path });
      continue;
    }
    classified.push({ kind: "unknown", candidate });
  }

  const issueEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "issue" }> => entry.kind === "issue",
  );
  const requiredIssues = editionRange([
    ...wanted,
    ...(declared.issueRange
      ? Array.from(
          { length: declared.issueRange[1] - declared.issueRange[0] + 1 },
          (_, index) => declared.issueRange![0] + index,
        )
      : []),
  ]);
  let missingIssues: string | undefined;
  if (issueEntries.length) {
    const byUnit = new Map<number, Extract<Classified, { kind: "issue" }>>();
    for (const entry of issueEntries) {
      if (!byUnit.has(entry.unit)) byUnit.set(entry.unit, entry);
    }
    const missing = requiredIssues.filter((unit) => !byUnit.has(unit));
    if (!missing.length) {
      const tiny = requiredIssues.find(
        (unit) => (byUnit.get(unit)?.candidate.pages ?? 0) < COMIC_CONTENT_MIN_ISSUE_PAGES,
      );
      if (tiny !== undefined) return reject("tiny page count", "issues");
      const selected = requiredIssues.map((unit) => {
        const entry = byUnit.get(unit)!;
        return { unit, path: entry.path, pages: entry.candidate.pages };
      });
      return {
        ok: true,
        mode: "issues",
        completeByEdition: false,
        issues: requiredIssues,
        pages: selected.reduce((sum, entry) => sum + entry.pages, 0),
        candidates: selected,
      };
    }
    missingIssues = "missing issues " + missing.join(", ");
  }

  const rangeEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "range" }> => entry.kind === "range",
  );
  let missingRange: string | undefined;
  if (rangeEntries.length) {
    const covered = new Set<number>();
    for (const entry of rangeEntries)
      for (let unit = entry.first; unit <= entry.last; unit++) covered.add(unit);
    const missing = requiredIssues.filter((unit) => !covered.has(unit));
    if (!missing.length) {
      const totalPages = rangeEntries.reduce((sum, entry) => sum + entry.candidate.pages, 0);
      const minimum =
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * Math.max(wanted.length, covered.size);
      if (totalPages < minimum) return reject("tiny page count", "edition");
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: totalPages,
        candidates: rangeEntries.map((entry, index) => ({
          unit: index + 1,
          path: entry.candidate.path,
          pages: entry.candidate.pages,
        })),
        volumes: [1],
      };
    }
    missingRange = "missing issues " + missing.join(", ");
  }

  const volumeEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "volume" }> => entry.kind === "volume",
  );
  if (volumeEntries.length) {
    const ordered = [...volumeEntries].sort(
      (left, right) =>
        left.volume - right.volume ||
        left.candidate.path.localeCompare(right.candidate.path, "en", { numeric: true }),
    );
    let assigned: { volume: number; candidate: Candidate }[];
    if (ordered.some((entry) => entry.volume === 0)) {
      const wholeRunSingle =
        ordered.length === 1 &&
        /\b(?:omnibus|compendium|collection|complete)\b/i.test(
          stripExt(leafSegment(ordered[0]!.candidate.path)),
        );
      const declaredCount = declared.volumeRange
        ? declared.volumeRange[1] - declared.volumeRange[0] + 1
        : undefined;
      const expectedCount = declaredCount ?? (ordered.length === wanted.length ? wanted.length : undefined);
      if (wholeRunSingle) {
        assigned = [{ volume: declared.volumeRange?.[0] ?? 1, candidate: ordered[0]!.candidate }];
      } else if (expectedCount === undefined || ordered.length !== expectedCount) {
        return reject(
          "cannot tell volumes apart: found " + ordered.length + " collected files",
          "edition",
        );
      } else {
        const start = declared.volumeRange?.[0] ?? 1;
        assigned = ordered.map((entry, index) => ({
          volume: start + index,
          candidate: entry.candidate,
        }));
      }
    } else {
      const seen = new Set<number>();
      for (const entry of ordered) {
        if (seen.has(entry.volume))
          return reject("duplicate volume " + entry.volume, "edition");
        seen.add(entry.volume);
      }
      assigned = ordered.map((entry) => ({ volume: entry.volume, candidate: entry.candidate }));
    }
    assigned.sort((left, right) => left.volume - right.volume);
    const volumes = assigned.map((entry) => entry.volume);
    if (assigned.length === 1 && wanted.length > 1) {
      const leaf = stripExt(leafSegment(assigned[0]!.candidate.path));
      const wholeRun = /\b(?:omnibus|compendium|collection|complete)\b/i.test(leaf);
      const expectedFirst = declared.volumeRange?.[0] ?? 1;
      const expectedLast = declared.volumeRange?.[1] ?? (wholeRun ? assigned[0]!.volume : wanted.length);
      const missing: number[] = [];
      for (let volume = expectedFirst; volume <= expectedLast; volume++)
        if (volume !== assigned[0]!.volume) missing.push(volume);
      if (missing.length)
        return reject("missing volume " + missing.join(", "), "edition");
      if (!wholeRun) return reject("one volume cannot cover a run", "edition");
    }
    const expectedFirst = declared.volumeRange?.[0] ?? 1;
    const expectedLast = declared.volumeRange?.[1] ?? volumes[volumes.length - 1]!;
    const missingVolumes: number[] = [];
    for (let volume = expectedFirst; volume <= expectedLast; volume++) {
      if (!volumes.includes(volume)) missingVolumes.push(volume);
    }
    if (missingVolumes.length)
      return reject("missing volume " + missingVolumes.join(", "), "edition");
    if (
      assigned.some(
        (entry) => entry.candidate.pages < COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE,
      )
    )
      return reject("tiny page count", "edition");
    const totalPages = assigned.reduce((sum, entry) => sum + entry.candidate.pages, 0);
    if (totalPages < COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length)
      return reject("tiny page count", "edition");
    return {
      ok: true,
      mode: "edition",
      completeByEdition: true,
      issues: wanted,
      pages: totalPages,
      candidates: assigned.map((entry) => ({
        unit: entry.volume,
        path: entry.candidate.path,
        pages: entry.candidate.pages,
      })),
      volumes,
    };
  }

  if (missingRange) return reject(missingRange, "issues");
  if (missingIssues) return reject(missingIssues, "issues");

  const unknowns = classified.filter(
    (entry): entry is Extract<Classified, { kind: "unknown" }> => entry.kind === "unknown",
  );
  if (unknowns.length) {
    // Oddly named files with no usable ComicInfo. Guess by order only when the
    // count is exactly equal; never cut a larger pack down to the first N.
    const usable = unknowns;
    if (usable.length !== wanted.length)
      return reject(
        "cannot tell issues apart: found " +
          usable.length +
          " files for " +
          wanted.length +
          " requested issues",
        "issues",
      );
    const tiny = usable.find(
      (entry) => entry.candidate.pages < COMIC_CONTENT_MIN_ISSUE_PAGES,
    );
    if (tiny) return reject("tiny page count", "issues");
    const chosen = [...usable].sort((left, right) =>
      left.candidate.path.localeCompare(right.candidate.path, "en", { numeric: true }),
    );
    const selected = wanted.map((unit, index) => ({
      unit,
      path: chosen[index]!.candidate.path,
      pages: chosen[index]!.candidate.pages,
    }));
    return {
      ok: true,
      mode: "issues",
      completeByEdition: false,
      issues: wanted,
      pages: selected.reduce((sum, entry) => sum + entry.pages, 0),
      candidates: selected,
    };
  }

  // Only extras/TPB copies were found: no actual issue files.
  return reject("no requested issues", "issues");
}

export async function extractComicContentPages(
  data: Buffer,
  report: ComicContentReport,
  options: { processingDir?: string } = {},
): Promise<{ unit: number; pages: { name: string; bytes: Buffer }[] }[]> {
  if (
    !report.ok ||
    (report.mode !== "issues" && !(report.mode === "edition" && report.completeByEdition)) ||
    !report.candidates.length
  )
    throw Error("BAD_MANIFEST");
  const limits = bookLimits(data.length);
  const targets = new Map<string, number[]>();
  for (const candidate of report.candidates) {
    const units = targets.get(candidate.path) ?? [];
    if (!units.includes(candidate.unit)) units.push(candidate.unit);
    targets.set(candidate.path, units);
  }
  const collected = new Map<number, { name: string; bytes: Buffer }[]>();
  await extractFromArchive(
    data,
    limits,
    targets,
    "",
    0,
    options.processingDir,
    collected,
  );
  return report.candidates.map((candidate) => {
    const pages = collected.get(candidate.unit);
    if (!pages?.length) throw Error("BAD_MANIFEST");
    pages.sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }));
    return { unit: candidate.unit, pages };
  });
}

export function comicContentCode(report: ComicContentReport, single: boolean) {
  if (report.ok) return undefined;
  if (single && (report.reason === "wrong issue" || report.reason === "different work"))
    return "BAD_METADATA";
  if (report.reason?.startsWith("missing")) return "CONTENT_INCOMPLETE";
  if (report.reason === "different work") return "CONTENT_WRONG_WORK";
  if (report.reason === "tiny page count") return "CONTENT_TINY_PAGES";
  return "CONTENT_MISMATCH";
}

export const COMIC_CONTENT_REASONS: Record<string, string> = {
  CONTENT_INCOMPLETE: "the file is missing requested issues",
  CONTENT_WRONG_WORK: "the file contains another work",
  CONTENT_TINY_PAGES: "the file has too few pages for the requested issues",
  CONTENT_MISMATCH: "the file content does not match the requested run",
};

export { BOOK_LIMIT };
