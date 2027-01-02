import { XMLParser } from "fast-xml-parser";
import { parse, type DefaultTreeAdapterTypes as Dom } from "parse5";
import { html, rss } from "./listings";
import type { Hit } from "./selection";
import type { Title } from "./catalog";
import { isOpmWebcomicReleaseName, isOpmWebcomicTitle } from "./book-feed-opm";
import {
  cutSubtitleText,
  isMultiUnitTail,
  matchSeriesPrefix,
  normalizeListing,
  specialChapterMarker,
  stripLeadingTags,
  stripTrailingRevision,
  validMangaYear,
  validUnit,
  wrongLanguage,
} from "./book-feed-match";

const CHAPTER = /\b(?:chapters?|chaps?|ch\.?|c)\.?\s*#?\s*(\d+(?:\.\d+)?)/i;
const BARE_CHAPTER = /(?<![\p{L}\p{N}])#?\s*(\d+(?:\.\d+)?)(?![\p{L}\p{N}])/gu;
const YEAR_NUMBER = /^(?:19|20)\d{2}$/;
const NON_SINGLE =
  /\b(?:batch|pack|complete|compilation|collection|omnibus|tankobon|all[-\s]?in[-\s]?one|vol(?:ume)?\.?\s*\d)\b/i;

function singleChapterTail(rest: string, allowedYear?: number) {
  if (/^(?:[A-Za-z0-9._]|[-_][A-Za-z])/.test(rest)) return false;
  const cleanRest = stripTrailingRevision(rest);
  if (specialChapterMarker(cleanRest)) return false;
  const metadataRest = cutSubtitleText(cleanRest);
  if (isMultiUnitTail(metadataRest, allowedYear) || CHAPTER.test(metadataRest)) return false;
  const cleaned = metadataRest
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ")
    .replace(/\bv\d+\b/gi, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ");
  return !/\d/.test(cleaned);
}

function attr(node: Dom.Element, key: string) {
  return node.attrs.find((item) => item.name === key)?.value ?? "";
}

function elements(root: Dom.Node) {
  const output: Dom.Element[] = [];
  const stack: Dom.Node[] = [root];
  let seen = 0;
  while (stack.length) {
    const node = stack.pop() as Dom.Node;
    if (++seen > 60000) break;
    if ("tagName" in node) output.push(node);
    if ("childNodes" in node) for (const child of node.childNodes) stack.push(child);
  }
  return output;
}

function itemKeys(item: Record<string, unknown>) {
  const keys: string[] = [];
  const guid = typeof item.guid === "string" ? item.guid : "";
  if (guid && URL.canParse(guid, "https://nyaa.si")) {
    const url = new URL(guid, "https://nyaa.si");
    if (url.origin === "https://nyaa.si" && /^\/view\/\d+$/.test(url.pathname))
      keys.push("ref:" + url.pathname);
  }
  const hash = String(item["nyaa:infoHash"] ?? "").toLowerCase();
  if (/^[a-f0-9]{40}$/.test(hash)) keys.push("hash:" + hash);
  return keys;
}

export function parseNyaaFeed(body: string): Hit[] {
  const rows = rss("nyaa", body);
  const channel = new XMLParser({
    processEntities: false,
    parseTagValue: false,
    ignoreAttributes: true,
    trimValues: true,
  }).parse(body)?.rss?.channel;
  const items = [channel?.item ?? []].flat().slice(0, 100) as Record<string, unknown>[];
  const categories = new Map<string, string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const category = String(item["nyaa:categoryId"] ?? "").trim();
    for (const key of itemKeys(item)) categories.set(key, category);
  }
  return rows.filter((row) => {
    const category =
      categories.get("ref:" + row.ref) ??
      (row.infoHash ? categories.get("hash:" + row.infoHash) : undefined);
    return category === "3_1";
  });
}

function htmlCategories(body: string) {
  const categories = new Map<string, string>();
  for (const row of elements(parse(body))) {
    if (row.tagName !== "tr") continue;
    const links = elements(row).filter((node) => node.tagName === "a");
    const views = links.filter((link) => /^\/view\/\d+$/.test(attr(link, "href")));
    if (!views.length) continue;
    const linksText = links.map((link) => `${attr(link, "title")} ${attr(link, "href")}`).join(" ");
    let category = "";
    for (const link of links) {
      const href = attr(link, "href");
      if (!href || !URL.canParse(href, "https://nyaa.si")) continue;
      const url = new URL(href, "https://nyaa.si");
      if (url.origin !== "https://nyaa.si") continue;
      const c = url.searchParams.get("c");
      if (c) {
        category = c;
        break;
      }
    }
    if (!category) {
      if (/non-english-translated|literature\s*-\s*raw/i.test(linksText)) category = "non-3_1";
      else if (/literature\s*-\s*english-translated/i.test(linksText)) category = "3_1";
    }
    for (const view of views) categories.set(attr(view, "href"), category);
  }
  return categories;
}

export function parseNyaaPage(body: string): Hit[] {
  const rows = html("nyaa", body);
  const categories = htmlCategories(body);
  return rows
    .filter((row) => {
      const category = categories.get(row.ref);
      return !category || category === "3_1";
    })
    .map((row) => ({ ...row, language: "en" as const }));
}

export function nyaaUnit(raw: string, title: Title): number | undefined {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full, title) || NON_SINGLE.test(full)) return;
  if (isOpmWebcomicReleaseName(full) && !isOpmWebcomicTitle(title)) return;
  if (isOpmWebcomicTitle(title) && !isOpmWebcomicReleaseName(full)) return;
  const name = stripLeadingTags(raw).replace(/_/g, " ");
  if (!name) return;
  const explicit = CHAPTER.exec(name);
  if (explicit && explicit.index !== undefined) {
    const unit = validUnit(explicit[1]);
    if (unit === undefined) return;
    const prefix = name
      .slice(0, explicit.index)
      .replace(/[\s,;:-]+$/g, "")
      .trim();
    const series = matchSeriesPrefix(prefix, title);
    if (!series) return;
    if (series.year !== undefined && !validMangaYear(series.year, title.year)) return;
    const rest = name.slice(explicit.index + explicit[0].length);
    if (!singleChapterTail(rest, title.year)) return;
    return unit;
  }
  for (const token of name.matchAll(BARE_CHAPTER)) {
    if (token.index === undefined) continue;
    const prefix = name
      .slice(0, token.index)
      .replace(/[\s,;:#-]+$/g, "")
      .trim();
    const series = matchSeriesPrefix(prefix, title);
    if (!series) continue;
    if (series.year !== undefined && !validMangaYear(series.year, title.year)) return;
    if (YEAR_NUMBER.test(token[1])) continue;
    const unit = validUnit(token[1]);
    if (unit === undefined) return;
    const rest = name.slice(token.index + token[0].length);
    if (!singleChapterTail(rest, title.year)) return;
    return unit;
  }
}

export function nyaaUnits(hits: Hit[], title: Title) {
  return hits.flatMap((hit) => {
    const unit = nyaaUnit(hit.name, title);
    return unit === undefined ? [] : [unit];
  });
}
