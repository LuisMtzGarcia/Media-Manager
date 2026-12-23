import { execFile } from "node:child_process";
import { lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse, type DefaultTreeAdapterTypes as Dom } from "parse5";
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

const attr = (node: Dom.Element, name: string) =>
  node.attrs.find((item) => item.name === name)?.value ?? "";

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
    const response = await http(current.href, {
      method,
      body,
      headers,
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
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
    return { response, url: current.href };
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

async function openMirror(
  http: typeof fetch,
  mirror: BookMirror,
  signal: AbortSignal,
  depth = 0,
): Promise<{ response: Response; url: string }> {
  if (depth > 2) throw Error("PROVIDER_REFUSED");
  if (mirror.kind !== "link") throw Error("BAD_MANIFEST");
  if (mirror.provider !== "mediafire" && mirror.provider !== "1fichier") {
    return fetchFollowing(
      http,
      mirror.url,
      { method: "GET", headers: { Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1" } },
      signal,
    );
  }
  const parsed = validLinkUrl(mirror.url);
  if (!parsed) throw Error("UNSAFE_URL");
  if (mirror.provider === "mediafire" && /^download[0-9]*\.mediafire\.com$/i.test(parsed.hostname)) {
    return fetchFollowing(
      http,
      mirror.url,
      { method: "GET", headers: { Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1" } },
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
    return openMirror(http, direct, signal, depth + 1);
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
        Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1",
      },
    },
    signal,
  );
  if (await isHtmlResponse(posted.response)) {
    const nested = resolveMediaFireLink(await readHtml(posted.response, signal));
    if (!nested) throw Error("PROVIDER_REFUSED");
    return openMirror(http, nested, signal, depth + 1);
  }
  return posted;
}

async function megaPublicLink(storage: Storage, url: string, signal: AbortSignal) {
  if (!process.env.LOCALAPPDATA) throw Error("MEGA_CONFIG");
  const exe = join(process.env.LOCALAPPDATA, "MEGAcmd", "MegaClient.exe");
  if (
    !(await lstat(exe)
      .then((value) => value.isFile())
      .catch(() => false))
  )
    throw Error("MEGA_CONFIG");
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

async function streamDownload(
  storage: Storage,
  response: Response,
  signal: AbortSignal,
  onProgress: (n: number) => void,
  expectedSha256?: string,
): Promise<BookMirrorDownload> {
  if (!response.body) throw Error("PROVIDER_HTTP");
  if (await isHtmlResponse(response)) {
    await response.body.cancel().catch(() => undefined);
    throw Error("BAD_MAGIC");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) {
      await response.body.cancel().catch(() => undefined);
      throw Error("BAD_MAGIC");
    }
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 1) {
      await response.body.cancel().catch(() => undefined);
      throw Error("BAD_MAGIC");
    }
    capacity((await storage.verify()).free, length * 3);
  } else {
    await storage.verify();
  }
  const dir = await storage.dir(["Downloads", "Incomplete"]);
  const part = join(dir, crypto.randomUUID() + ".part");
  const reader = response.body.getReader();
  let total = 0;
  try {
    const handle = await open(part, "wx");
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value.length) continue;
        total += value.length;
        if (!Number.isSafeInteger(total) || total < 1) throw Error("SIZE_LIMIT");
        await handle.writeFile(value);
        onProgress(total);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await unlink(part).catch(() => undefined);
    throw error;
  }
  if (total < 1) {
    await unlink(part).catch(() => undefined);
    throw Error("BAD_MAGIC");
  }
  await storage.verify();
  const data = await readFile(part);
  if (data.length !== total) {
    await unlink(part).catch(() => undefined);
    throw Error("INTERRUPTED");
  }
  const magic = bookMagic(data);
  if (!magic) {
    await unlink(part).catch(() => undefined);
    throw Error("BAD_MAGIC");
  }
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
  const opened = await openMirror(http, mirror, options.signal);
  const { response } = opened;
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("RATE_LIMIT");
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("PROVIDER_AUTH");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("PROVIDER_HTTP");
  }
  return streamDownload(
    storage,
    response,
    options.signal,
    onProgress,
    options.expectedSha256,
  );
}
