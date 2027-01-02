import { parse, parseFragment, type DefaultTreeAdapterTypes as Dom } from "parse5";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { attr, text, walk } from "./html";
import { digest } from "./state";
import type { Hit } from "./selection";

export function plain(s: string) {
  return s
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
const cls = (n: Dom.Element, c: string) => attr(n, "class").split(/\s+/).includes(c);
function clean(value: unknown) {
  return plain(text(parseFragment(String(value ?? "").slice(0, 4000))));
}
function integer(s: unknown) {
  return /^\d{1,12}$/.test(String(s)) ? Number(s) : undefined;
}
function size(s: string) {
  const m = s.match(/\b(\d+(?:\.\d+)?)\s*([KMGT]?)(i?)B\b/i);
  if (!m) return;
  const bytes = Math.round(Number(m[1]) * (m[3] ? 1024 : 1000) ** " KMGT".indexOf(m[2].toUpperCase()));
  if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
}
export function page(provider: string, ref: string) {
  if (provider === "nyaa" && /^\/view\/\d+$/.test(ref)) return "https://nyaa.si" + ref;
  // /dls/ is a direct-download button target, never an article detail path.
  if (
    provider === "getcomics" &&
    /^\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(ref) &&
    !/^\/dls\//i.test(ref)
  )
    return "https://getcomics.org" + ref;
  throw Error("UNSAFE_PAGE");
}
function post(provider: string, url: string, name: string, bytes?: number): Hit {
  const root = provider === "nyaa" ? "https://nyaa.si" : "https://getcomics.org";
  if (!URL.canParse(url, root) || !name) throw Error("LAYOUT_CHANGED");
  const u = new URL(url, root);
  let expected: string | undefined;
  try {
    expected = page(provider, u.pathname);
  } catch {
    expected = undefined;
  }
  if (u.origin !== root || u.username || u.password || expected !== root + u.pathname)
    throw Error("LAYOUT_CHANGED");
  return { provider, ref: u.pathname, name, bytes };
}
export function rss(provider: "getcomics" | "nyaa", body: string, category?: string): Hit[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(body) || !/<rss\b/i.test(body) || XMLValidator.validate(body) !== true)
    throw Error("LAYOUT_CHANGED");
  const channel = new XMLParser({
    processEntities: false,
    parseTagValue: false,
    ignoreAttributes: true,
    trimValues: true,
  }).parse(body)?.rss?.channel;
  if (!channel?.title) throw Error("LAYOUT_CHANGED");
  const rows = [channel.item ?? []].flat();
  return rows.slice(0, 100).map((r) => {
    if (typeof r.title !== "string") throw Error("LAYOUT_CHANGED");
    const name = clean(r.title);
    if (provider === "getcomics")
      return {
        ...post(provider, r.link, name, size(clean(r.description))),
        issuer: clean(r["dc:creator"]) || undefined,
      };
    const hash = String(r["nyaa:infoHash"]).toLowerCase();
    const itemCategory =
      typeof r["nyaa:categoryId"] === "string" ? r["nyaa:categoryId"] : "";
    if (!/^[a-f0-9]{40}$/.test(hash) || (category && category !== r["nyaa:categoryId"]))
      throw Error("LAYOUT_CHANGED");
    return {
      ...post(provider, r.guid, name, size(String(r["nyaa:size"]))),
      seeds: integer(r["nyaa:seeders"]),
      infoHash: hash,
      ...(itemCategory === "3_1" ? { language: "en" } : {}),
    };
  });
}
export function html(provider: "getcomics" | "nyaa", body: string): Hit[] {
  const documentNode = parse(body);
  const nodes = walk(documentNode);
  const rows: Hit[] = [];
  for (const node of nodes) {
    if (provider === "getcomics" && node.tagName === "article") {
      // Current GetComics search cards carry the title in h1.post-title > a.
      // Prefer that heading, with a heading fallback for older captured pages.
      const descendants = walk(node);
      const heading =
        descendants.find((n) => /^h[1-3]$/.test(n.tagName) && cls(n, "post-title")) ??
        descendants.find((n) => /^h[1-3]$/.test(n.tagName));
      const link = heading && walk(heading).find((n) => n.tagName === "a");
      if (link) rows.push(post(provider, attr(link, "href"), plain(text(link)), size(text(node))));
    }
    if (provider === "nyaa" && node.tagName === "tr") {
      const children = walk(node);
      const link = children.find((n) => n.tagName === "a" && /^\/view\/\d+$/.test(attr(n, "href")));
      if (!link) continue;
      const cells = children.filter((n) => n.tagName === "td");
      const hash = children
        .map((n) => attr(n, "href").match(/^magnet:\?xt=urn:btih:([a-f0-9]{40})\b/i)?.[1])
        .find(Boolean);
      rows.push({
        ...post(
          provider,
          attr(link, "href"),
          plain(attr(link, "title") || text(link)),
          size(text(node)),
        ),
        infoHash: hash?.toLowerCase(),
        seeds: cells.length >= 8 ? integer(text(cells[cells.length - 3]).trim()) : undefined,
      });
    }
  }
  // Current GetComics renders an explicit no-results page
  // (nav.pagination-noresults, "No Result: Please try another search query.").
  const empty =
    nodes.some((n) => cls(n, "pagination-noresults")) ||
    /no (?:results?|posts|torrents)|nothing found|couldn.t find|no matches found|please try another search query|\b0 articles?\b/i.test(
      text(documentNode),
    );
  if (!rows.length && !empty) throw Error("LAYOUT_CHANGED");
  return rows.slice(0, 100);
}
function nyaaFilePaths(fileList: Dom.Element) {
  const output: string[] = [];
  const folderName = (li: Dom.Element, nested: Dom.Element) => {
    const anchor = walk(li).find(
      (node) => node.tagName === "a" && (cls(node, "folder") || !attr(node, "href")),
    );
    if (anchor) return plain(text(anchor));
    const parts: string[] = [];
    const collect = (node: Dom.Node) => {
      if (node === nested) return;
      if ("value" in node) {
        parts.push(node.value);
        return;
      }
      if ("childNodes" in node) for (const child of node.childNodes) collect(child);
    };
    collect(li);
    return plain(parts.join(" "));
  };
  const visit = (node: Dom.Node, folders: string[]) => {
    if (!("childNodes" in node)) return;
    for (const child of node.childNodes) {
      if (output.length >= 300) return;
      if (!("tagName" in child)) continue;
      if (child.tagName === "li") {
        const nested = walk(child).find((nestedNode) => nestedNode.tagName === "ul");
        if (nested) {
          const folder = folderName(child, nested);
          visit(nested, folder ? [...folders, folder] : folders);
          continue;
        }
        const leaf = plain(text(child));
        if (!leaf) continue;
        output.push(folders.length ? [...folders, leaf].join("/") : leaf);
      } else if (child.tagName === "ul" || child.tagName === "div") {
        visit(child, folders);
      }
    }
  };
  visit(fileList, []);
  return output;
}

export function details(h: Hit, body: string): Hit {
  const nodes = walk(parse(body));
  if (h.provider === "nyaa") {
    const fileList = nodes.find(
      (n) => cls(n, "torrent-file-list") || attr(n, "id") === "torrent-file-list",
    );
    const submitter = nodes.find((n) => plain(text(n)).toLowerCase() === "submitter:");
    const parent = submitter?.parentNode;
    const user = parent && walk(parent).find((n) => /^\/user\/[\w.-]+$/.test(attr(n, "href")));
    const files = fileList ? nyaaFilePaths(fileList) : [];
    if (!files.length) throw Error("LAYOUT_CHANGED");
    return { ...h, files, issuer: user ? attr(user, "href").slice(6) : undefined };
  }
  const mirrors = new Set<string>();
  const buttons = new Set<string>();
  for (const n of nodes.filter((n) => n.tagName === "a")) {
    const href = attr(n, "href");
    if (!URL.canParse(href)) continue;
    const u = new URL(href);
    if (u.protocol !== "https:" || u.username || u.password) continue;
    if (/^(www\.)?pixeldrain\.com$/.test(u.hostname) && /^\/u\/[\w-]{4,32}$/.test(u.pathname))
      mirrors.add("pixeldrain:" + u.pathname.slice(3));
    else if (u.hostname === "mega.nz") mirrors.add("mega (manual)");
    else if (
      u.origin === "https://getcomics.org" &&
      !u.search &&
      !u.hash &&
      // Live /dls/ buttons can carry slash-separated base64-style tokens with
      // +, : and = padding. Keep segments opaque and bounded; no query, hash,
      // credentials or traversal characters.
      /^\/dls\/(?:[A-Za-z0-9_+:=-]{1,128}\/)*[A-Za-z0-9_+:=-]{4,256}$/.test(u.pathname) &&
      u.pathname.length <= 512 &&
      /^pixeldrain$/i.test(plain(text(n)).trim())
    )
      buttons.add(u.href);
    else if (u.hostname === "getcomics.org" && /^(?:mirror )?download\b/i.test(plain(text(n))))
      mirrors.add("intermediate page");
  }
  if (!mirrors.size && !buttons.size) throw Error("LAYOUT_CHANGED");
  const result = { ...h, mirrors: [...mirrors].sort().slice(0, 20) };
  if (buttons.size) pending.set(result, [...buttons].slice(0, 4));
  return result;
}
const pending = new WeakMap<Hit, string[]>();
export function pixeldrainButtons(h: Hit) {
  return pending.get(h) ?? [];
}
export function magnetHash(value: string) {
  if (!/^magnet:\?/i.test(value)) return;
  const xt = new URLSearchParams(value.slice(8)).get("xt")?.trim() ?? "";
  const match = /^urn:btih:([a-z0-9]{32}|[a-f0-9]{40})$/i.exec(xt);
  if (!match) return;
  const raw = match[1].toLowerCase();
  if (raw.length === 40) return raw;
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes: number[] = [];
  let bits = 0,
    acc = 0;
  for (const char of raw) {
    const index = alphabet.indexOf(char);
    if (index < 0) return;
    acc = (acc << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 255);
    }
  }
  return bytes.length === 20 ? Buffer.from(bytes).toString("hex") : undefined;
}
export function releases(input: unknown): Hit[] {
  if (!Array.isArray(input)) throw Error("LAYOUT_CHANGED");
  return input.slice(0, 100).map((r) => {
    if (
      !r ||
      typeof r.title !== "string" ||
      !Number.isSafeInteger(r.indexerId) ||
      typeof r.guid !== "string"
    )
      throw Error("LAYOUT_CHANGED");
    const infoHash = /^[a-f0-9]{40}$/i.test(r.infoHash ?? "")
      ? String(r.infoHash).toLowerCase()
      : undefined;
    // GUIDs can contain API tokens. Use a stable fingerprint and refresh by search.
    return {
      provider: "prowlarr",
      ref: r.indexerId + ":" + digest(r.guid),
      name: plain(r.title),
      origin: plain(String(r.indexer)),
      infoHash,
      bytes: Number.isSafeInteger(r.size) ? r.size : undefined,
      seeds: integer(r.seeders),
    };
  });
}
