import { normalize, type Title } from "./catalog";
import { searchUrl } from "./discovery";
import { comicUnits, parseComicFeed, parseComicPage } from "./book-feed-getcomics";
import { nyaaMixedPack, packChapters } from "./book-feed-match";
import {
  BOOK_FEED_NAME_LIMIT,
  BOOK_FEED_REQUEST_LIMIT,
  BOOK_FEED_TOTAL_TIMEOUT,
  type FeedBudget,
  feedText,
} from "./book-feed-request";
import { nyaaUnits, parseNyaaFeed, parseNyaaPage } from "./book-feed-nyaa";
import { details, page } from "./listings";
import type { Hit } from "./selection";

const NYAA_ORIGIN = "https://nyaa.si";
const GETCOMICS_ORIGIN = "https://getcomics.org";
const ACCEPT = "application/rss+xml, application/xml, text/xml, text/html;q=0.8";
const PACK_DETAIL_LIMIT = 3;

export type BookFeedResult = {
  units: number[];
  // Units seen on standalone chapter listings. A unit present here is always
  // treated as a live feed unit even if a mixed pack also contains it.
  standalone: number[];
  // Units derived exclusively from individual files listed on mixed packs.
  pack: number[];
  // False when an eligible mixed-pack detail could not be inspected. Monitors
  // keep the pack baseline open so a later successful scan cannot flood.
  pack_complete: boolean;
};

function searchNames(title: Title) {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]) {
    if (typeof raw !== "string") continue;
    const name = raw
      .normalize("NFKC")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (!name) continue;
    const key = normalize(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= BOOK_FEED_NAME_LIMIT) break;
  }
  return names;
}

type Site = {
  name: "nyaa" | "getcomics";
  origin: string;
  category: string;
  feed: (body: string) => Hit[];
  page: (body: string) => Hit[];
  units: (hits: Hit[], title: Title) => number[];
};

async function collectRows(site: Site, title: Title, names: string[], http: typeof fetch) {
  const budget: FeedBudget = { used: 0, deadline: Date.now() + BOOK_FEED_TOTAL_TIMEOUT };
  const standalone: number[] = [];
  const hits: Hit[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (budget.used >= BOOK_FEED_REQUEST_LIMIT || Date.now() >= budget.deadline) break;
    let rows: Hit[] = [];
    try {
      const body = await feedText(
        http,
        searchUrl(site.name, name, site.category, true),
        site.origin,
        budget,
        ACCEPT,
      );
      rows = site.feed(body);
    } catch {
      rows = [];
    }
    if (!rows.length && budget.used < BOOK_FEED_REQUEST_LIMIT && Date.now() < budget.deadline) {
      try {
        const body = await feedText(
          http,
          searchUrl(site.name, name, site.category, false),
          site.origin,
          budget,
          ACCEPT,
        );
        rows = site.page(body);
      } catch {
        rows = [];
      }
    }
    standalone.push(...site.units(rows, title));
    for (const row of rows) {
      const key = row.infoHash ? "hash:" + row.infoHash : "ref:" + row.ref;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(row);
    }
  }
  return { budget, standalone, hits };
}

async function packUnits(
  title: Title,
  hits: Hit[],
  budget: FeedBudget,
  http: typeof fetch,
) {
  const units: number[] = [];
  const seen = new Set<string>();
  let fetched = 0;
  let complete = true;
  for (const hit of hits) {
    if (hit.provider !== "nyaa" || hit.language !== "en") continue;
    if (!/^\/view\/\d+$/.test(hit.ref)) continue;
    if (!nyaaMixedPack(hit.name, title)) continue;
    const key = hit.infoHash ?? hit.ref;
    if (seen.has(key)) continue;
    if (fetched >= PACK_DETAIL_LIMIT) break;
    if (budget.used >= BOOK_FEED_REQUEST_LIMIT || Date.now() >= budget.deadline) {
      complete = false;
      break;
    }
    seen.add(key);
    fetched++;
    try {
      const body = await feedText(http, page("nyaa", hit.ref), NYAA_ORIGIN, budget, ACCEPT);
      const parsed = details(hit, body);
      const chapters = packChapters(title, Array.isArray(parsed.files) ? parsed.files : []);
      units.push(...chapters.keys());
    } catch {
      // A missing or malformed detail page never invents chapters from title
      // ranges and never blocks standalone chapter detection.
      complete = false;
    }
  }
  return { units, complete };
}

export async function discoverBookFeed(title: Title, http: typeof fetch): Promise<BookFeedResult> {
  if (!title || typeof title !== "object" || typeof title.name !== "string")
    return { units: [], standalone: [], pack: [], pack_complete: true };
  if (title.kind !== "manga" && title.kind !== "comic")
    return { units: [], standalone: [], pack: [], pack_complete: true };
  if (typeof http !== "function") return { units: [], standalone: [], pack: [], pack_complete: true };
  const names = searchNames(title);
  if (!names.length) return { units: [], standalone: [], pack: [], pack_complete: true };
  const site: Site =
    title.kind === "manga"
      ? {
          name: "nyaa",
          origin: NYAA_ORIGIN,
          category: "3_1",
          feed: parseNyaaFeed,
          page: parseNyaaPage,
          units: nyaaUnits,
        }
      : {
          name: "getcomics",
          origin: GETCOMICS_ORIGIN,
          category: "1_2",
          feed: parseComicFeed,
          page: parseComicPage,
          units: comicUnits,
        };
  const { budget, standalone, hits } = await collectRows(site, title, names, http);
  const fromPacks =
    title.kind === "manga"
      ? await packUnits(title, hits, budget, http)
      : { units: [] as number[], complete: true };
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
  const standaloneUnits = [...new Set(standalone.filter(valid))].sort((a, b) => a - b);
  const pack = [...new Set(fromPacks.units.filter(valid))].sort((a, b) => a - b);
  const units = [...new Set([...standaloneUnits, ...pack])].sort((a, b) => a - b);
  return { units, standalone: standaloneUnits, pack, pack_complete: fromPacks.complete };
}

export async function discoverBookUnits(title: Title, http: typeof fetch): Promise<number[]> {
  return (await discoverBookFeed(title, http)).units;
}
