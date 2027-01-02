import { parse, type DefaultTreeAdapterTypes as Dom } from "parse5";
import { attr, text, walk } from "./html";
import { normalize, type Title } from "./catalog";
import { normalizeImagePage, packBook } from "./books";
import { ProviderError } from "./book-providers";

export const OPM_WEBCOMIC_ORIGIN = "https://opmwc.anwinsharon.com";
export const OPM_IMAGE_ORIGIN = "https://opm-images.anwinsharon.com";
export const OPM_WEBCOMIC_SOURCE = "opmwc";
export const OPM_WEBCOMIC_ISSUER = "anwinsharon";
// The reader currently covers chapters 100-160. Refuse anything beyond the
// verified range instead of discovering or probing future chapters.
export const OPM_WEBCOMIC_CHAPTER_MIN = 100;
export const OPM_WEBCOMIC_CHAPTER_MAX = 160;
export const OPM_WEBCOMIC_MAX_PAGES = 200;
export const OPM_WEBCOMIC_PAGE_BYTES = 1024 * 1024;
export const OPM_WEBCOMIC_IMAGE_BYTES = 12 * 1024 * 1024;
export const OPM_WEBCOMIC_CHAPTER_BYTES = 160 * 1024 * 1024;
const OPM_FETCH_TIMEOUT_MS = 15_000;
const OPM_DEFAULT_DELAY_MS = 150;
const OPM_REGION_BYTES = 64 * 1024;
const OPM_SITEMAP_BYTES = 512 * 1024;
const OPM_USER_AGENT = "MediaManagerBot/1.0";

const OPM_TITLE_KEYS = new Set([
  "onepunchmanoriginalwebcomic",
  "onepunchmanwebcomic",
  "opmwebcomic",
  "opmoriginalwebcomic",
]);
const OPM_WEBCOMIC_MARKER = /onepunchman(?:original)?webcomic/;

export function isOpmWebcomicTitle(title: Title | undefined | null): boolean {
  if (!title || title.kind !== "manga" || title.year !== 2009) return false;
  const names = [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])].filter(
    (value): value is string => typeof value === "string" && !!value,
  );
  if (names.some((name) => /murata|remake/i.test(name))) return false;
  return names.some((name) => OPM_TITLE_KEYS.has(normalize(name)));
}

export function isOpmWebcomicReleaseName(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw) return false;
  const key = normalize(raw);
  if (/murata/.test(key)) return false;
  return OPM_WEBCOMIC_MARKER.test(key);
}

export function opmChapterReleaseName(chapter: number): string {
  return "One Punch Man (Original WebComic) Chapter " + chapter + " [English]";
}

export function opmChapterRef(chapter: number): string {
  return "/read/" + chapter;
}

export function opmChapterFromRef(ref: unknown): number | undefined {
  if (typeof ref !== "string") return;
  const match = /^\/read\/(\d{1,3})$/.exec(ref);
  if (!match) return;
  const chapter = Number(match[1]);
  if (
    !Number.isSafeInteger(chapter) ||
    chapter < OPM_WEBCOMIC_CHAPTER_MIN ||
    chapter > OPM_WEBCOMIC_CHAPTER_MAX
  )
    return;
  return chapter;
}

export function opmWebcomicChapterForHit(release: {
  provider?: unknown;
  ref?: unknown;
  name?: unknown;
  language?: unknown;
}): number | undefined {
  if (!release || release.provider !== OPM_WEBCOMIC_SOURCE) return;
  if (release.language !== undefined && release.language !== "en") return;
  const chapter = opmChapterFromRef(release.ref);
  if (chapter === undefined) return;
  if (release.name !== opmChapterReleaseName(chapter)) return;
  return chapter;
}

function fail(code: string, retryAfterSeconds?: number): ProviderError {
  return new ProviderError(code, retryAfterSeconds);
}

function retryAfterSeconds(value: string | null): number | undefined {
  if (value === null) return;
  const textValue = value.trim();
  if (!textValue) return;
  if (/^\d+$/.test(textValue)) {
    const seconds = Number(textValue);
    return Number.isSafeInteger(seconds) ? Math.min(seconds, 30 * 86400) : undefined;
  }
  const at = Date.parse(textValue);
  if (!Number.isFinite(at)) return;
  return Math.min(30 * 86400, Math.max(0, Math.ceil((at - Date.now()) / 1000)));
}

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function cleanText(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function robotsAllows(
  body: string,
  path: string,
  userAgent: string = OPM_USER_AGENT,
): boolean {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
  let current:
    | { agents: string[]; rules: Array<{ allow: boolean; path: string }> }
    | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      if (value) current.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && current) {
      if (!value) continue;
      current.rules.push({ allow: key === "allow", path: value });
    }
  }
  const agent = userAgent.toLowerCase();
  const specific = groups.filter((group) =>
    group.agents.some((name) => name !== "*" && agent.startsWith(name)),
  );
  const applicable = specific.length
    ? specific
    : groups.filter((group) => group.agents.includes("*"));
  const rules = applicable.flatMap((group) => group.rules);
  if (!rules.length) return true;
  let best: { allow: boolean; length: number } | undefined;
  for (const rule of rules) {
    const anchored = rule.path.endsWith("$");
    const pattern = anchored ? rule.path.slice(0, -1) : rule.path;
    const source =
      "^" +
      pattern
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      (anchored ? "$" : "");
    if (!new RegExp(source).test(path)) continue;
    const length = pattern.replaceAll("*", "").length;
    if (!best || length > best.length || (length === best.length && rule.allow && !best.allow))
      best = { allow: rule.allow, length };
  }
  return best ? best.allow : true;
}

export const OPM_CACHE_TTL_MS = 5 * 60_000;

export type OpmClientOptions = {
  http?: typeof fetch;
  delayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
  cacheTtlMs?: number;
};

type OpmCacheEntry = { expires: number; body: string };
const opmTextCache = new WeakMap<typeof fetch, Map<string, OpmCacheEntry>>();

function cacheTtlFor(options: OpmClientOptions) {
  if (typeof options.cacheTtlMs === "number" && Number.isFinite(options.cacheTtlMs))
    return Math.max(0, Math.floor(options.cacheTtlMs));
  return OPM_CACHE_TTL_MS;
}

async function cachedText(request: OpmRequest): Promise<string> {
  const http = request.options.http ?? fetch;
  const ttl = cacheTtlFor(request.options);
  const key = request.origin + request.path;
  let cache = opmTextCache.get(http);
  if (ttl > 0) {
    const hit = cache?.get(key);
    if (hit && hit.expires > Date.now()) return hit.body;
  }
  const body = (await opmRequest(request)).toString("utf8");
  if (ttl > 0) {
    if (!cache) {
      cache = new Map();
      opmTextCache.set(http, cache);
    }
    cache.set(key, { expires: Date.now() + ttl, body });
  }
  return body;
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { name?: unknown; code?: unknown; cause?: unknown };
  const name = typeof value.name === "string" ? value.name : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = typeof value.code === "string" ? value.code : "";
  if (
    [
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "ESOCKETTIMEDOUT",
    ].includes(code)
  )
    return true;
  return value.cause && value.cause !== error ? isTimeoutError(value.cause) : false;
}

function transientError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  return fail(isTimeoutError(error) ? "PROVIDER_TIMEOUT" : "PROVIDER_TEMPORARY");
}

type OpmRequest = {
  origin: string;
  path: string;
  accept: string;
  maxBytes: number;
  notFoundCode: string;
  options: OpmClientOptions;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
let opmRequestTail: Promise<void> = Promise.resolve();
let opmLastRequestAt = 0;

function delayFor(options: OpmClientOptions) {
  if (typeof options.delayMs === "number" && Number.isFinite(options.delayMs))
    return Math.max(0, Math.floor(options.delayMs));
  const env = Number(process.env.OPMWC_REQUEST_DELAY_MS);
  return Number.isFinite(env) && env >= 0 ? Math.floor(env) : OPM_DEFAULT_DELAY_MS;
}

async function paced<T>(options: OpmClientOptions, work: () => Promise<T>): Promise<T> {
  const previous = opmRequestTail;
  let release!: () => void;
  opmRequestTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous.catch(() => undefined);
  try {
    const wait = Math.max(0, opmLastRequestAt + delayFor(options) - Date.now());
    if (wait > 0) await (options.sleep ?? defaultSleep)(wait);
    opmLastRequestAt = Date.now();
    return await work();
  } finally {
    release();
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw fail("OPM_RESPONSE_TOO_LARGE");
  const reader = response.body?.getReader();
  if (!reader) throw fail("OPM_RESPONSE_EMPTY");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      length += value.length;
      if (length > maxBytes) throw fail("OPM_RESPONSE_TOO_LARGE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

function statusError(status: number, response: Response, notFoundCode: string): ProviderError {
  if (status === 429)
    return fail("RATE_LIMIT", retryAfterSeconds(response.headers.get("retry-after")));
  if (status === 401 || status === 403) return fail("PROVIDER_AUTH");
  if (status === 408) return fail("PROVIDER_TIMEOUT");
  if (status >= 500 && status <= 599) return fail("PROVIDER_HTTP_5XX");
  if (status >= 300 && status <= 399) return fail("OPM_REDIRECT_REFUSED");
  if (status === 404 || status === 410) return fail(notFoundCode);
  return fail("PROVIDER_HTTP_4XX");
}

async function opmRequest(request: OpmRequest): Promise<Buffer> {
  const http = request.options.http ?? fetch;
  const url = request.origin + request.path;
  return await paced(request.options, async () => {
    let response: Response;
    try {
      response = await http(url, {
        method: "GET",
        headers: {
          Accept: request.accept,
          "User-Agent": request.options.userAgent ?? OPM_USER_AGENT,
        },
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(request.options.timeoutMs ?? OPM_FETCH_TIMEOUT_MS, 60_000)),
        ),
      });
    } catch (error) {
      throw transientError(error);
    }
    if (response.url) {
      let final: URL;
      try {
        final = new URL(response.url);
      } catch {
        throw fail("OPM_ORIGIN");
      }
      if (
        final.protocol !== "https:" ||
        final.origin !== request.origin ||
        final.username ||
        final.password
      )
        throw fail("OPM_ORIGIN");
    }
    if (response.status < 200 || response.status >= 300)
      throw statusError(response.status, response, request.notFoundCode);
    try {
      return await readBounded(response, request.maxBytes);
    } catch (error) {
      throw transientError(error);
    }
  });
}

async function assertRobotsAllowed(
  origin: string,
  paths: readonly string[],
  options: OpmClientOptions,
): Promise<void> {
  const body = await cachedText({
    origin,
    path: "/robots.txt",
    accept: "text/plain",
    maxBytes: OPM_REGION_BYTES,
    notFoundCode: "OPM_ROBOTS_UNAVAILABLE",
    options,
  });
  for (const path of paths) {
    if (!robotsAllows(body, path, options.userAgent ?? OPM_USER_AGENT))
      throw fail("OPM_ROBOTS_DISALLOWED");
  }
}

export function parseOpmSitemap(body: string): number[] {
  if (!/<urlset\b/i.test(body) || body.length > OPM_SITEMAP_BYTES) return [];
  const chapters = new Set<number>();
  for (const match of body.matchAll(/<loc>\s*([^<]{1,500})\s*<\/loc>/gi)) {
    let url: URL;
    try {
      url = new URL(match[1].trim());
    } catch {
      continue;
    }
    if (
      url.protocol !== "https:" ||
      url.origin !== OPM_WEBCOMIC_ORIGIN ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      continue;
    const path = /^\/read\/(\d{1,3})$/.exec(url.pathname);
    if (!path) continue;
    const chapter = Number(path[1]);
    if (
      Number.isSafeInteger(chapter) &&
      chapter >= OPM_WEBCOMIC_CHAPTER_MIN &&
      chapter <= OPM_WEBCOMIC_CHAPTER_MAX
    )
      chapters.add(chapter);
  }
  return [...chapters].sort((a, b) => a - b);
}

export async function fetchOpmAvailableChapters(
  options: OpmClientOptions = {},
): Promise<number[]> {
  await assertRobotsAllowed(OPM_WEBCOMIC_ORIGIN, ["/read/", "/sitemap.xml"], options);
  const body = await cachedText({
    origin: OPM_WEBCOMIC_ORIGIN,
    path: "/sitemap.xml",
    accept: "application/xml, text/xml;q=0.8",
    maxBytes: OPM_SITEMAP_BYTES,
    notFoundCode: "OPM_SITEMAP_UNAVAILABLE",
    options,
  });
  return parseOpmSitemap(body);
}

export type OpmImageUrl = { id: string; width: number; url: string };

export function parseOpmImageUrl(raw: string): OpmImageUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw fail("OPM_INVALID_IMAGE_URL");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== OPM_IMAGE_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== "/image"
  )
    throw fail("OPM_INVALID_IMAGE_URL");
  const keys = [...url.searchParams.keys()];
  if (
    keys.length !== 2 ||
    keys.filter((key) => key === "id").length !== 1 ||
    keys.filter((key) => key === "w").length !== 1
  )
    throw fail("OPM_INVALID_IMAGE_URL");
  const id = url.searchParams.get("id") ?? "";
  const widthText = url.searchParams.get("w") ?? "";
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(id) || !/^\d{1,4}$/.test(widthText))
    throw fail("OPM_INVALID_IMAGE_URL");
  const width = Number(widthText);
  if (width < 1 || width > 4096) throw fail("OPM_INVALID_IMAGE_URL");
  return { id, width, url: OPM_IMAGE_ORIGIN + "/image?id=" + id + "&w=" + width };
}

function cls(node: Dom.Element, name: string) {
  return attr(node, "class").split(/\s+/).includes(name);
}

function imageForFigure(img: Dom.Element): { id: string; urls: string[] } {
  const src = attr(img, "src");
  if (!src) throw fail("OPM_MISSING_IMAGE");
  const primary = parseOpmImageUrl(src);
  const candidates = [primary];
  const srcset = attr(img, "srcset");
  if (srcset.trim()) {
    for (const rawEntry of srcset.split(",")) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      const parts = entry.split(/\s+/);
      const rawUrl = parts[0];
      if (!rawUrl) throw fail("OPM_INVALID_IMAGE_URL");
      const descriptor = parts.slice(1).join(" ");
      if (descriptor && !/^\d{1,4}w$/.test(descriptor))
        throw fail("OPM_INVALID_IMAGE_URL");
      const parsed = parseOpmImageUrl(rawUrl);
      if (parsed.id !== primary.id) throw fail("OPM_IMAGE_MISMATCH");
      if (descriptor && Number(descriptor.slice(0, -1)) !== parsed.width)
        throw fail("OPM_IMAGE_MISMATCH");
      candidates.push(parsed);
    }
  }
  const byWidth = new Map<number, OpmImageUrl>();
  for (const candidate of candidates) {
    if (candidate.width <= 1200 && !byWidth.has(candidate.width))
      byWidth.set(candidate.width, candidate);
  }
  if (!byWidth.has(1200)) throw fail("OPM_BEST_IMAGE_MISSING");
  const urls = [...byWidth.values()]
    .sort((left, right) => right.width - left.width)
    .map((candidate) => candidate.url);
  return { id: primary.id, urls };
}

export type OpmChapterPage = {
  chapter: number;
  pageCount: number;
  pages: string[];
  candidates: string[][];
};

export function parseOpmChapterPage(body: string, chapter: number): OpmChapterPage {
  if (typeof body !== "string" || !body || body.length > OPM_WEBCOMIC_PAGE_BYTES)
    throw fail("OPM_INVALID_PAGE");
  if (
    !Number.isSafeInteger(chapter) ||
    chapter < OPM_WEBCOMIC_CHAPTER_MIN ||
    chapter > OPM_WEBCOMIC_CHAPTER_MAX
  )
    throw fail("OPM_CHAPTER_RANGE");
  let nodes: Dom.Element[];
  try {
    nodes = walk(parse(body));
  } catch {
    throw fail("OPM_INVALID_PAGE");
  }
  const headings = nodes.filter((node) => node.tagName === "h1");
  if (headings.length !== 1) throw fail("OPM_CHAPTER_MISMATCH");
  if (cleanText(text(headings[0])) !== "Chapter " + chapter)
    throw fail("OPM_CHAPTER_MISMATCH");
  const captions = nodes.filter((node) => node.tagName === "span" && cls(node, "caption"));
  if (captions.length !== 1) throw fail("OPM_CAPTION_MISMATCH");
  const caption = /^(\d{1,3}) pages?$/i.exec(cleanText(text(captions[0])));
  if (!caption) throw fail("OPM_CAPTION_MISMATCH");
  const pageCount = Number(caption[1]);
  if (
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1 ||
    pageCount > OPM_WEBCOMIC_MAX_PAGES
  )
    throw fail("OPM_CAPTION_MISMATCH");
  const figures = nodes.filter((node) => node.tagName === "figure" && cls(node, "opm-page"));
  if (figures.length !== pageCount) throw fail("OPM_CAPTION_MISMATCH");
  const seen = new Set<string>();
  const pages: string[] = [];
  const candidates: string[][] = [];
  for (let index = 0; index < figures.length; index++) {
    const figure = figures[index];
    const children = walk(figure);
    const images = children.filter((node) => node.tagName === "img");
    if (images.length !== 1)
      throw fail(images.length === 0 ? "OPM_MISSING_IMAGE" : "OPM_DUPLICATE_IMAGE");
    const figcaptions = children.filter((node) => node.tagName === "figcaption");
    if (figcaptions.length !== 1) throw fail("OPM_CAPTION_MISMATCH");
    if (cleanText(text(figcaptions[0])) !== String(index + 1))
      throw fail("OPM_CAPTION_MISMATCH");
    const image = imageForFigure(images[0]);
    if (seen.has(image.id)) throw fail("OPM_DUPLICATE_IMAGE");
    seen.add(image.id);
    pages.push(image.urls[0]!);
    candidates.push(image.urls);
  }
  return { chapter, pageCount, pages, candidates };
}

export async function fetchOpmChapterCbz(input: {
  title: Title;
  chapter: number;
  http?: typeof fetch;
  delayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
  cacheTtlMs?: number;
}): Promise<Buffer> {
  if (!isOpmWebcomicTitle(input.title)) throw fail("OPM_TITLE_MISMATCH");
  const chapter = input.chapter;
  if (
    !Number.isSafeInteger(chapter) ||
    chapter < OPM_WEBCOMIC_CHAPTER_MIN ||
    chapter > OPM_WEBCOMIC_CHAPTER_MAX
  )
    throw fail("OPM_CHAPTER_RANGE");
  const options: OpmClientOptions = {
    ...(input.http ? { http: input.http } : {}),
    ...(input.delayMs !== undefined ? { delayMs: input.delayMs } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.sleep ? { sleep: input.sleep } : {}),
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    ...(input.cacheTtlMs !== undefined ? { cacheTtlMs: input.cacheTtlMs } : {}),
  };
  await assertRobotsAllowed(OPM_WEBCOMIC_ORIGIN, [opmChapterRef(chapter)], options);
  await assertRobotsAllowed(OPM_IMAGE_ORIGIN, ["/image"], options);
  const pageBody = (
    await opmRequest({
      origin: OPM_WEBCOMIC_ORIGIN,
      path: opmChapterRef(chapter),
      accept: "text/html, application/xhtml+xml;q=0.8",
      maxBytes: OPM_WEBCOMIC_PAGE_BYTES,
      notFoundCode: "OPM_UNAVAILABLE",
      options,
    })
  ).toString("utf8");
  const parsed = parseOpmChapterPage(pageBody, chapter);
  const files: Record<string, Uint8Array> = {};
  let total = 0;
  let outputBytes = 0;
  let outputPages = 0;
  for (let index = 0; index < parsed.pages.length; index++) {
    const imageUrls = parsed.candidates?.[index]?.length
      ? parsed.candidates[index]!
      : [parsed.pages[index]!];
    let chosen: { bytes: Buffer; ext: string }[] | undefined;
    let invalidImage = false;
    let lastError: unknown;
    for (const imageUrl of imageUrls) {
      let url: URL;
      try {
        url = new URL(imageUrl);
      } catch {
        throw fail("OPM_INVALID_IMAGE_URL");
      }
      if (url.origin !== OPM_IMAGE_ORIGIN || url.pathname !== "/image")
        throw fail("OPM_INVALID_IMAGE_URL");
      let bytes: Buffer;
      try {
        bytes = await opmRequest({
          origin: OPM_IMAGE_ORIGIN,
          path: url.pathname + url.search,
          accept: "image/avif, image/webp, image/jpeg, image/png, image/gif;q=0.9",
          maxBytes: OPM_WEBCOMIC_IMAGE_BYTES,
          notFoundCode: "OPM_IMAGE_MISSING",
          options,
        });
      } catch (error) {
        if (error instanceof ProviderError && error.message !== "OPM_IMAGE_MISSING")
          throw error;
        lastError = error;
        continue;
      }
      total += bytes.length;
      if (total > OPM_WEBCOMIC_CHAPTER_BYTES) throw fail("OPM_RESPONSE_TOO_LARGE");
      let normalized: { bytes: Buffer; ext: string }[];
      try {
        normalized = await normalizeImagePage(bytes);
      } catch {
        invalidImage = true;
        continue;
      }
      chosen = normalized;
      break;
    }
    if (!chosen) {
      if (invalidImage) throw fail("OPM_INVALID_IMAGE");
      throw lastError ?? fail("OPM_INVALID_IMAGE");
    }
    for (const item of chosen) {
      outputBytes += item.bytes.length;
      if (outputBytes > OPM_WEBCOMIC_CHAPTER_BYTES) throw fail("OPM_RESPONSE_TOO_LARGE");
      const suffix = item.ext === "jpeg" ? "jpg" : item.ext;
      files[String(++outputPages).padStart(4, "0") + "." + suffix] = item.bytes;
    }
  }
  files["ComicInfo.xml"] = Buffer.from(
    "<ComicInfo><Series>" +
      escapeXml(input.title.name) +
      "</Series><Number>" +
      chapter +
      "</Number><Year>" +
      input.title.year +
      "</Year><PageCount>" +
      outputPages +
      "</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    "utf8",
  );
  return packBook(files);
}
