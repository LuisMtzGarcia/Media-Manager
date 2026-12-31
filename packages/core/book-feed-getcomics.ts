import { html, rss } from "./listings";
import type { Hit } from "./selection";
import type { Title } from "./catalog";
import {
  explicitYears,
  isMultiUnitTail,
  matchSeriesPrefix,
  normalizeListing,
  stripLeadingTags,
  validUnit,
  wrongLanguage,
} from "./book-feed-match";

const ISSUE = /(?:#\s*|\bissue\s*#?\s*|\bno\.?\s*#?\s*)(\d+(?:\.\d+)?)/i;
const NON_SINGLE =
  /\b(?:variants?|virgin|incentive|retailer|foil|sketch|facsimile|reprints?|second\s+printing|2nd\s+printing|3rd\s+printing|4th\s+printing|ratio|cover\s+[a-h]|[a-h]\s+cover|connecting\s+cover|alternate\s+cover|blank\s+cover|annuals?|specials?|one[-\s]?shots?|oneshots?|giant|deluxe|ashcan|preview|prologues?|epilogues?|reboots?|relaunch(?:es)?|tpbs?|trade\s+paperbacks?|hardcover|hardcovers|omnibus(?:es)?|compendiums?|collected|collections?|pack|bundle|batch|complete|vol(?:ume)?s?\.?\s*\d+|books?\s+\d+|1:\s*\d+)\b/i;

export function parseComicFeed(body: string): Hit[] {
  return rss("getcomics", body);
}

export function parseComicPage(body: string): Hit[] {
  return html("getcomics", body);
}

export function comicUnit(raw: string, title: Title): number | undefined {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full, title) || NON_SINGLE.test(full)) return;
  const name = stripLeadingTags(raw);
  if (!name) return;
  const match = ISSUE.exec(name);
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
  if (/^(?:[A-Za-z0-9._]|[-_][A-Za-z])/.test(rest)) return;
  if (/\b(?:part|pt)\.?\s*(?:\d+|[ivx]+)\b/i.test(rest)) return;
  if (isMultiUnitTail(rest, title.year) || ISSUE.test(rest)) return;
  // Publication-year suffixes can follow the run start (for example issue #12 in 2025
  // for a 2024 series), but earlier dates cannot belong to this run.
  if (explicitYears(rest).some((year) => year < title.year)) return;
  return unit;
}

export function comicUnits(hits: Hit[], title: Title) {
  return hits.flatMap((hit) => {
    const unit = comicUnit(hit.name, title);
    return unit === undefined ? [] : [unit];
  });
}
