import { XMLParser } from "fast-xml-parser";
import { html, rss } from "./listings";
import type { Hit } from "./selection";
import type { Title } from "./catalog";
import {
  isMultiUnitTail,
  matchSeriesPrefix,
  normalizeListing,
  stripLeadingTags,
  validUnit,
  wrongLanguage,
} from "./book-feed-match";

const CHAPTER = /\b(?:chapters?|chaps?|ch\.?|c)\.?\s*#?\s*(\d+(?:\.\d+)?)/i;
const NON_SINGLE =
  /\b(?:batch|pack|complete|compilation|collection|omnibus|tankobon|all[-\s]?in[-\s]?one|vol(?:ume)?\.?\s*\d)\b/i;

export function parseNyaaFeed(body: string): Hit[] {
  const rows = rss("nyaa", body);
  const channel = new XMLParser({
    processEntities: false,
    parseTagValue: false,
    ignoreAttributes: true,
    trimValues: true,
  }).parse(body)?.rss?.channel;
  const items = [channel?.item ?? []].flat().slice(0, 100);
  return rows.filter((_, index) => {
    const category = String(items[index]?.["nyaa:categoryId"] ?? "").trim();
    return !category || category === "3_1";
  });
}

export function parseNyaaPage(body: string): Hit[] {
  return html("nyaa", body);
}

export function nyaaUnit(raw: string, title: Title): number | undefined {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full) || NON_SINGLE.test(full)) return;
  const name = stripLeadingTags(raw);
  if (!name) return;
  const match = CHAPTER.exec(name);
  if (!match || match.index === undefined) return;
  const unit = validUnit(match[1]);
  if (unit === undefined) return;
  const prefix = name
    .slice(0, match.index)
    .replace(/[\s,;:-]+$/g, "")
    .trim();
  const series = matchSeriesPrefix(prefix, title);
  if (!series) return;
  if (series.year !== undefined && series.year !== title.year) return;
  const rest = name.slice(match.index + match[0].length);
  if (isMultiUnitTail(rest, title.year)) return;
  return unit;
}

export function nyaaUnits(hits: Hit[], title: Title) {
  return hits.flatMap((hit) => {
    const unit = nyaaUnit(hit.name, title);
    return unit === undefined ? [] : [unit];
  });
}
