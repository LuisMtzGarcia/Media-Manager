import { execFile } from "node:child_process";
import { lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse } from "parse5";
import { attr, walk } from "./html";
import { megaClient } from "./mega";
import { bounded } from "./providers";
import { capacity, component, type Storage } from "./storage";
import { digest } from "./state";

// GetComics lists several download hosts. PixelDrain keeps its dedicated
// budgeted path; these descriptors cover every other host or direct link the
// listing exposes.
export type BookMirror =
  | { kind: "pixeldrain"; id: string }
  | {
      kind: "link";
      provider: "getcomics" | "mega" | "mediafire" | "1fichier" | "direct";
      url: string;
    };

export type BookMirrorDownload = {
  data: Buffer;
  bytes: number;
  path?: string;
  cbr?: boolean;
};

const PIXEL_ID = /^[a-z0-9_-]{4,32}$/i;
const PRIVATE_HOST =
  /^(?:localhost|127\.|0\.0\.0\.0|\[?::1\]?|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i;

function validLinkUrl(raw: unknown): URL | undefined {
  if (typeof raw !== "string") return;
  const text = raw.trim();
  if (!text || text.length > 2048 || /[\p{Cc}\p{Cf}\s]/u.test(text)) return;
  if (/\.\.(?:[\\/]|$)|%(?:2e|2f|5c)/i.test(text)) return;
  if (!URL.canParse(text)) return;
  const url = new URL(text);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !url.hostname ||
    PRIVATE_HOST.test(url.hostname)
  )
    return;
  return url;
}

function directGetComicsPath(pathname: string) {
  return /^\/dls\/(?:[A-Za-z0-9_+:=-]{1,128}\/)*[A-Za-z0-9_+:=-]{4,256}$/.test(pathname);
}

export function classifyBookUrl(raw: unknown): BookMirror | undefined {
  const url = validLinkUrl(raw);
  if (!url) return;
  const host = url.hostname.toLowerCase();
  if (
    (host === "pixeldrain.com" || host === "www.pixeldrain.com") &&
    /^\/u\/[\w-]{4,32}$/.test(url.pathname)
  )
    return { kind: "pixeldrain", id: url.pathname.slice(3) };
  if (
    host === "getcomics.org" &&
    directGetComicsPath(url.pathname) &&
    url.pathname.length <= 512
  )
    return { kind: "link", provider: "getcomics", url: url.href };
  if (host === "light.getcomics.info" || host === "shadow.getcomics.info")
    return { kind: "link", provider: "getcomics", url: url.href };
  if (host === "mega.nz" || host === "www.mega.nz")
    return { kind: "link", provider: "mega", url: url.href };
  if (host === "mediafire.com" || host === "www.mediafire.com" || host.endsWith(".mediafire.com"))
    return { kind: "link", provider: "mediafire", url: url.href };
  if (host === "1fichier.com" || host === "www.1fichier.com" || host.endsWith(".1fichier.com"))
    return { kind: "link", provider: "1fichier", url: url.href };
  return { kind: "link", provider: "direct", url: url.href };
}

// Convert stored GetComics mirror hints (from detail enrichment or local tests)
// into normalized descriptors. Unknown hints such as "intermediate page" are
// skipped here and resolved from the detail page at transfer time.
export function parseBookMirrors(mirrors: unknown): BookMirror[] {
  if (!Array.isArray(mirrors)) return [];
  const result: BookMirror[] = [];
  const seen = new Set<string>();
  const push = (mirror: BookMirror | undefined) => {
    if (!mirror || result.length >= 20) return;
    const key = mirror.kind === "pixeldrain" ? "pixeldrain:" + mirror.id : mirror.url;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(mirror);
  };
  for (const raw of mirrors) {
    if (typeof raw !== "string" || raw.length > 2048) continue;
    if (raw.startsWith("pixeldrain:")) {
      const id = raw.slice("pixeldrain:".length);
      if (PIXEL_ID.test(id)) push({ kind: "pixeldrain", id });
      continue;
    }
    const prefixed = raw.match(/^(mega|mediafire|1fichier|direct|getcomics):(.+)$/i);
    if (prefixed) {
      const rest = prefixed[2] as string;
      const provider = (prefixed[1] as string).toLowerCase();
      if (provider === "getcomics" && rest.startsWith("/")) {
        const url = "https://getcomics.org" + rest;
        const mirror = classifyBookUrl(url);
        if (mirror?.kind === "link" && mirror.provider === "getcomics") push(mirror);
      } else {
        const mirror = classifyBookUrl(rest);
        if (mirror?.kind === "link") {
          if (provider === "direct" && mirror.provider === "direct") push(mirror);
          else if (mirror.provider === provider) push(mirror);
          else if (provider === "getcomics" && mirror.provider === "getcomics") push(mirror);
        }
      }
      continue;
    }
    push(classifyBookUrl(raw));
  }
  return result;
}

function decodeEntities(value: string) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#038;", "&")
    .replaceAll("&#38;", "&");
}

// Article pages contain many navigation, category, social and CDN image links.
// classifyBookUrl accepts those as "direct"; only explicit download providers
// and GetComics redirect targets are real mirrors.
function classifyDetailMirror(raw: unknown): BookMirror | undefined {
  const mirror = classifyBookUrl(raw);
  if (!mirror) return;
  if (mirror.kind === "link" && mirror.provider === "direct") return;
  return mirror;
}

const MAX_DETAIL_MIRRORS = 50;

// Fetch the GetComics article page and extract every listed provider link.
export async function getComicsDetailMirrors(
  http: typeof fetch,
  ref: string,
  signal: AbortSignal,
): Promise<BookMirror[]> {
  if (
    typeof ref !== "string" ||
    !/^\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(ref) ||
    /^\/dls\//i.test(ref)
  )
    throw Error("BAD_MANIFEST");
  const response = await http("https://getcomics.org" + ref, {
    method: "GET",
    redirect: "error",
    credentials: "omit",
    headers: { Accept: "text/html;q=0.9, */*;q=0.1" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(16000)]),
  });
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("RATE_LIMIT");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("PROVIDER_HTTP");
  }
  const body = (await bounded(response, 4 * 1024 ** 2)).toString();
  const mirrors: BookMirror[] = [];
  const seen = new Set<string>();
  for (const node of walk(parse(body))) {
    if (node.tagName !== "a") continue;
    const mirror = classifyDetailMirror(decodeEntities(attr(node, "href")));
    if (!mirror) continue;
    const key = mirror.kind === "pixeldrain" ? "pixeldrain:" + mirror.id : mirror.url;
    if (seen.has(key)) continue;
    seen.add(key);
    mirrors.push(mirror);
    if (mirrors.length >= MAX_DETAIL_MIRRORS) break;
  }
  return mirrors;
}

function downloadTimeout(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function idleGuard(signal: AbortSignal, idleMs: number, totalMs: number) {
  const controller = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => undefined);
  const abort = (reason: Error) => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    rejectAbort?.(reason);
  };
  const reset = () => {
    if (controller.signal.aborted) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort(Error("DOWNLOAD_TIMEOUT")), idleMs);
    idleTimer.unref?.();
  };
  const onAbort = () => abort(signal.reason instanceof Error ? signal.reason : Error("ABORTED"));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  totalTimer = setTimeout(() => abort(Error("DOWNLOAD_TIMEOUT")), totalMs);
  totalTimer.unref?.();
  reset();
  return {
    signal: controller.signal,
    reset,
    race<T>(promise: Promise<T>): Promise<T> {
      return Promise.race([promise, aborted]);
    },
    cleanup() {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}
type IdleGuard = ReturnType<typeof idleGuard>;
function guardedResponse(response: Response, guard: IdleGuard): Response {
  const body = response.body;
  if (!body) {
    guard.cleanup();
    return response;
  }
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await guard.race(reader.read());
        if (done) {
          guard.cleanup();
          controller.close();
          return;
        }
        guard.reset();
        controller.enqueue(value);
      } catch (error) {
        guard.cleanup();
        await reader.cancel().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      guard.cleanup();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
async function fetchFollowing(
  http: typeof fetch,
  rawUrl: string,
  init: { method?: string; body?: URLSearchParams; headers?: Record<string, string> },
  signal: AbortSignal,
): Promise<{ response: Response; url: string }> {
  let current = validLinkUrl(rawUrl);
  if (!current) throw Error("UNSAFE_URL");
  let method = init.method ?? "GET";
  let body: string | undefined = init.body?.toString();
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted();
    const guard = idleGuard(
      signal,
      downloadTimeout("MM_DOWNLOAD_IDLE_MS", 60000),
      downloadTimeout("MM_DOWNLOAD_TOTAL_MS", 6 * 60 * 60 * 1000),
    );
    let response: Response;
    try {
      response = await guard.race(
        http(current.href, {
          method,
          body,
          headers,
          redirect: "manual",
          credentials: "omit",
          signal: guard.signal,
        }),
      );
      guard.reset();
    } catch (error) {
      guard.cleanup();
      throw error;
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      guard.cleanup();
      if (!location || hop === 4) throw Error("UNSAFE_REDIRECT");
      let next: URL | undefined;
      try {
        next = validLinkUrl(new URL(location, current).href);
      } catch {
        next = undefined;
      }
      if (!next) throw Error("UNSAFE_REDIRECT");
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = undefined;
        headers = {};
      }
      current = next;
      continue;
    }
    return { response: guardedResponse(response, guard), url: current.href };
  }
  throw Error("UNSAFE_REDIRECT");
}

async function isHtmlResponse(response: Response) {
  const type = response.headers.get("content-type") ?? "";
  return /text\/html/i.test(type);
}

async function readHtml(response: Response, signal: AbortSignal) {
  const text = (await bounded(response, 4 * 1024 ** 2)).toString();
  signal.throwIfAborted();
  return text;
}

function resolveMediaFireLink(html: string) {
  const hrefs = [...html.matchAll(/href=["']([^"']+)["']/gi)].map((match) =>
    decodeEntities(match[1] as string),
  );
  for (const href of hrefs) {
    try {
      const url = new URL(href, "https://www.mediafire.com");
      if (
        url.protocol === "https:" &&
        /^download[0-9]*\.mediafire\.com$/i.test(url.hostname) &&
        !url.username &&
        !url.password
      )
        return classifyBookUrl(url.href);
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveOneFichierForm(html: string, pageUrl: string) {
  const form = html.match(/<form\b[^>]*action=["']([^"']+)["'][^>]*>/i);
  if (!form) return undefined;
  const action = decodeEntities(form[1] as string);
  if (!validLinkUrl(new URL(action, pageUrl).href)) return undefined;
  const params = new URLSearchParams();
  for (const input of html.matchAll(/<input\b[^>]*>/gi)) {
    const tag = input[0];
    const name = tag.match(/\bname=["']([^"']+)["']/i)?.[1];
    if (!name) continue;
    const value = tag.match(/\bvalue=["']([^"']*)["']/i)?.[1] ?? "";
    if (params.size >= 32 && !params.has(name)) continue;
    params.set(decodeEntities(name), decodeEntities(value));
  }
  if (!params.size) return undefined;
  const url = new URL(action, pageUrl);
  return { action: url.href, params };
}

type MirrorRange = { start: number; ifRange?: string };

function mirrorDownloadHeaders(range?: MirrorRange): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1",
  };
  if (range) {
    headers.Range = "bytes=" + range.start + "-";
    if (range.ifRange) headers["If-Range"] = range.ifRange;
  }
  return headers;
}

async function openMirror(
  http: typeof fetch,
  mirror: BookMirror,
  signal: AbortSignal,
  depth = 0,
  range?: MirrorRange,
): Promise<{ response: Response; url: string }> {
  if (depth > 2) throw Error("PROVIDER_REFUSED");
  if (mirror.kind !== "link") throw Error("BAD_MANIFEST");
  if (mirror.provider !== "mediafire" && mirror.provider !== "1fichier") {
    return fetchFollowing(
      http,
      mirror.url,
      { method: "GET", headers: mirrorDownloadHeaders(range) },
      signal,
    );
  }
  const parsed = validLinkUrl(mirror.url);
  if (!parsed) throw Error("UNSAFE_URL");
  if (mirror.provider === "mediafire" && /^download[0-9]*\.mediafire\.com$/i.test(parsed.hostname)) {
    return fetchFollowing(
      http,
      mirror.url,
      { method: "GET", headers: mirrorDownloadHeaders(range) },
      signal,
    );
  }
  const page = await fetchFollowing(
    http,
    mirror.url,
    { method: "GET", headers: { Accept: "text/html, */*;q=0.1" } },
    signal,
  );
  if (!(await isHtmlResponse(page.response))) return page;
  const html = await readHtml(page.response, signal);
  if (mirror.provider === "mediafire") {
    const direct = resolveMediaFireLink(html);
    if (!direct) throw Error("PROVIDER_REFUSED");
    return openMirror(http, direct, signal, depth + 1, range);
  }
  const form = resolveOneFichierForm(html, page.url);
  if (!form) throw Error("PROVIDER_REFUSED");
  const posted = await fetchFollowing(
    http,
    form.action,
    {
      method: "POST",
      body: form.params,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...mirrorDownloadHeaders(range),
      },
    },
    signal,
  );
  if (await isHtmlResponse(posted.response)) {
    const nested = resolveMediaFireLink(await readHtml(posted.response, signal));
    if (!nested) throw Error("PROVIDER_REFUSED");
    return openMirror(http, nested, signal, depth + 1, range);
  }
  return posted;
}

async function megaPublicLink(storage: Storage, url: string, signal: AbortSignal) {
  const exe = await megaClient();
  if (!exe) throw Error("MEGA_CONFIG");
  const parts = ["Downloads", "Incomplete", crypto.randomUUID()];
  const dir = await storage.dir(parts, true);
  await promisify(execFile)(exe, ["get", url, dir], {
    windowsHide: true,
    cwd: dir,
    timeout: 600000,
    signal,
    maxBuffer: 1024 ** 2,
  });
  const names = await readdir(dir);
  if (names.length !== 1) throw Error("BAD_MANIFEST");
  const name = names[0] as string;
  component(name);
  const path = join(dir, name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error("BAD_MANIFEST");
  return readFile(path);
}

function bookMagic(data: Buffer) {
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04)
    return "zip";
  const rar4 = Buffer.from("526172211a0700", "hex");
  const rar5 = Buffer.from("526172211a070100", "hex");
  if (data.subarray(0, 7).equals(rar4) || data.subarray(0, 8).equals(rar5)) return "rar";
  return undefined;
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined);
}

function checkDownloadStatus(response: Response) {
  if (response.status === 429) throw Error("RATE_LIMIT");
  if (response.status === 401 || response.status === 403) throw Error("PROVIDER_AUTH");
}

function declaredLength(response: Response, optional: boolean): number | undefined {
  const declared = response.headers.get("content-length");
  if (declared === null) {
    if (optional) return undefined;
    throw Error("BAD_MAGIC");
  }
  if (!/^\d+$/.test(declared)) throw Error("BAD_MAGIC");
  const length = Number(declared);
  if (!Number.isSafeInteger(length) || length < 1) throw Error("BAD_MAGIC");
  return length;
}

function responseValidator(response: Response): string | undefined {
  const etag = response.headers.get("etag")?.trim();
  if (etag && etag.length <= 256 && !/^W\//i.test(etag)) return etag;
  const modified = response.headers.get("last-modified")?.trim();
  if (modified && modified.length <= 128) return modified;
  return;
}

function partialToken(validator: string | undefined, expectedSha256: string | undefined) {
  if (validator !== undefined) {
    const token = Buffer.from(validator, "utf8").toString("base64url");
    if (token.length <= 100) return token;
  }
  if (expectedSha256 !== undefined && /^[a-f0-9]{64}$/.test(expectedSha256)) return "h";
  return;
}

function tokenValidator(token: string) {
  if (token === "h") return;
  return Buffer.from(token, "base64url").toString("utf8");
}

function partialBaseKey(
  mirror: Extract<BookMirror, { kind: "link" }>,
  expectedSha256: string | undefined,
) {
  return digest(
    ["book-mirror-part", mirror.provider, mirror.url, expectedSha256 ?? ""].join("\n"),
  ).slice(0, 40);
}

type MirrorPartial = { name: string; path: string; total: number; token: string; size: number };

async function mirrorPartials(dir: string, baseKey: string): Promise<MirrorPartial[]> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const result: MirrorPartial[] = [];
  for (const name of names) {
    if (!name.startsWith(baseKey + ".") || !name.endsWith(".part")) continue;
    const middle = name.slice(baseKey.length + 1, -".part".length);
    const match = middle.match(/^(\d{1,16})\.([A-Za-z0-9_-]{1,100})$/);
    if (!match) continue;
    const total = Number(match[1]);
    if (!Number.isSafeInteger(total) || total < 1) continue;
    const path = join(dir, name);
    const stat = await lstat(path).catch(() => null);
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw Error("UNSAFE_PATH");
    result.push({ name, path, total, token: match[2] as string, size: stat.size });
  }
  return result.sort((a, b) => b.size - a.size);
}

function completedMagic(data: Buffer, expectedSha256: string | undefined) {
  const magic = bookMagic(data);
  if (!magic) return;
  if (expectedSha256 !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || digest(data) !== expectedSha256) return;
  }
  return magic;
}

async function finishDownload(
  part: string,
  data: Buffer,
  magic: NonNullable<ReturnType<typeof bookMagic>>,
  expectedSha256: string | undefined,
): Promise<BookMirrorDownload> {
  if (expectedSha256 !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || digest(data) !== expectedSha256) {
      await unlink(part).catch(() => undefined);
      throw Error("CHECKSUM");
    }
  }
  if (magic === "rar") return { data, bytes: data.length, path: part, cbr: true };
  await unlink(part).catch(() => undefined);
  return { data, bytes: data.length };
}

async function legacyCompletePartial(
  dir: string,
  total: number,
  expectedSha256: string | undefined,
): Promise<{ path: string; data: Buffer; magic: "zip" | "rar" } | undefined> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/i.test(name))
      continue;
    const path = join(dir, name);
    const stat = await lstat(path).catch(() => null);
    if (!stat || stat.size !== total) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw Error("UNSAFE_PATH");
    const data = await readFile(path);
    const magic = completedMagic(data, expectedSha256);
    if (magic) return { path, data, magic };
  }
  return;
}

async function writeStream(
  part: string,
  mode: "wx" | "a+",
  expectedOffset: number,
  response: Response,
  signal: AbortSignal,
  onProgress: (n: number) => void,
  limit: number | undefined,
  resumable: boolean,
): Promise<number> {
  if (!response.body) throw Error("PROVIDER_HTTP");
  if (await isHtmlResponse(response)) {
    await discard(response);
    if (resumable) await unlink(part).catch(() => undefined);
    throw Error("BAD_MAGIC");
  }
  const reader = response.body.getReader();
  let total = expectedOffset;
  try {
    const handle = await open(part, mode);
    try {
      if (mode === "a+") {
        const size = (await handle.stat()).size;
        if (size !== expectedOffset) throw Error("RANGE_MISMATCH");
      }
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value.length) continue;
        total += value.length;
        if (
          !Number.isSafeInteger(total) ||
          total < 1 ||
          total > 128 * 2 ** 30 ||
          (limit !== undefined && total > limit)
        )
          throw Error("SIZE_LIMIT");
        await handle.writeFile(value);
        onProgress(total);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (!resumable || total <= 0) await unlink(part).catch(() => undefined);
    throw error;
  }
  return total;
}

export async function downloadBookMirrorLink(
  http: typeof fetch,
  storage: Storage,
  mirror: Extract<BookMirror, { kind: "link" }>,
  options: {
    signal: AbortSignal;
    onProgress?: (n: number) => void;
    expectedSha256?: string;
  },
): Promise<BookMirrorDownload> {
  const onProgress = options.onProgress ?? (() => undefined);
  if (mirror.provider === "mega") {
    const data = await megaPublicLink(storage, mirror.url, options.signal);
    const magic = bookMagic(data);
    if (!magic) throw Error("BAD_MAGIC");
    if (options.expectedSha256 !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(options.expectedSha256) || digest(data) !== options.expectedSha256)
        throw Error("CHECKSUM");
    }
    onProgress(data.length);
    return magic === "rar"
      ? {
          data,
          bytes: data.length,
          path: await storage.publish(
            ["Downloads", "Incomplete"],
            digest(data) + ".cbr",
            data,
          ),
          cbr: true,
        }
      : { data, bytes: data.length };
  }
  const dir = await storage.dir(["Downloads", "Incomplete"]);
  const baseKey = partialBaseKey(mirror, options.expectedSha256);
  let resume: MirrorPartial | undefined;
  for (const partial of await mirrorPartials(dir, baseKey)) {
    if (partial.size > partial.total) {
      await unlink(partial.path).catch(() => undefined);
      continue;
    }
    if (partial.size === partial.total) {
      const data = await readFile(partial.path);
      if (data.length === partial.total) {
        const magic = completedMagic(data, options.expectedSha256);
        if (magic) return finishDownload(partial.path, data, magic, options.expectedSha256);
      }
      await unlink(partial.path).catch(() => undefined);
      continue;
    }
    if (partial.size > 0 && !resume) resume = partial;
    else if (partial.size === 0) await unlink(partial.path).catch(() => undefined);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    options.signal.throwIfAborted();
    const range: MirrorRange | undefined = resume
      ? {
          start: resume.size,
          ...(resume.token === "h"
            ? {}
            : { ifRange: tokenValidator(resume.token) as string }),
        }
      : undefined;
    const opened = await openMirror(http, mirror, options.signal, 0, range);
    const { response } = opened;
    checkDownloadStatus(response);
    if (response.status === 416 && resume) {
      await discard(response);
      await unlink(resume.path).catch(() => undefined);
      resume = undefined;
      if (attempt === 0) continue;
      throw Error("RANGE_MISMATCH");
    }
    if (response.status === 206) {
      if (!resume) {
        await discard(response);
        throw Error("RANGE_MISMATCH");
      }
      const contentRange = response.headers.get("content-range") ?? "";
      const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      const start = Number(match?.[1]);
      const end = Number(match?.[2]);
      const total = Number(match?.[3]);
      if (
        !match ||
        start !== resume.size ||
        !Number.isSafeInteger(total) ||
        total !== resume.total ||
        end !== total - 1 ||
        start > end
      ) {
        await discard(response);
        await unlink(resume.path).catch(() => undefined);
        throw Error("RANGE_MISMATCH");
      }
      const remaining = response.headers.get("content-length");
      if (remaining !== null) {
        if (!/^\d+$/.test(remaining) || Number(remaining) !== total - start) {
          await discard(response);
          throw Error("RANGE_MISMATCH");
        }
      }
      capacity((await storage.verify()).free, total * 3);
      const partial = resume;
      const count = await writeStream(
        partial.path,
        "a+",
        partial.size,
        response,
        options.signal,
        onProgress,
        total,
        true,
      );
      if (count !== total) throw Error("INTERRUPTED");
      await storage.verify();
      const data = await readFile(partial.path);
      if (data.length !== total) throw Error("INTERRUPTED");
      const magic = bookMagic(data);
      if (!magic) {
        await unlink(partial.path).catch(() => undefined);
        throw Error("BAD_MAGIC");
      }
      return finishDownload(partial.path, data, magic, options.expectedSha256);
    }
    if (response.status !== 200) {
      await discard(response);
      throw Error("PROVIDER_HTTP");
    }
    if (resume) {
      await unlink(resume.path).catch(() => undefined);
      resume = undefined;
    }
    const total = declaredLength(response, true);
    if (total !== undefined) capacity((await storage.verify()).free, total * 3);
    else await storage.verify();
    if (total !== undefined) {
      const legacy = await legacyCompletePartial(dir, total, options.expectedSha256);
      if (legacy) {
        await discard(response);
        onProgress(total);
        return finishDownload(legacy.path, legacy.data, legacy.magic, options.expectedSha256);
      }
    }
    const validator = responseValidator(response);
    const token = total === undefined ? undefined : partialToken(validator, options.expectedSha256);
    const resumable = total !== undefined && token !== undefined;
    const part =
      resumable && token
        ? join(dir, baseKey + "." + total + "." + token + ".part")
        : join(dir, crypto.randomUUID() + ".part");
    if (resumable) await unlink(part).catch(() => undefined);
    const count = await writeStream(
      part,
      "wx",
      0,
      response,
      options.signal,
      onProgress,
      total,
      resumable,
    );
    if (count < 1) {
      await unlink(part).catch(() => undefined);
      throw Error("BAD_MAGIC");
    }
    if (total !== undefined && count !== total) {
      if (!resumable) await unlink(part).catch(() => undefined);
      throw Error("INTERRUPTED");
    }
    await storage.verify();
    const data = await readFile(part);
    if (data.length !== count) {
      if (!resumable) await unlink(part).catch(() => undefined);
      throw Error("INTERRUPTED");
    }
    const magic = bookMagic(data);
    if (!magic) {
      await unlink(part).catch(() => undefined);
      throw Error("BAD_MAGIC");
    }
    return finishDownload(part, data, magic, options.expectedSha256);
  }
  throw Error("RANGE_MISMATCH");
}
