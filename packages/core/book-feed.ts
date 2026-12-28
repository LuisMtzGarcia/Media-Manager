import { normalize, type Title } from "./catalog";
import {
  getcomicsQueries,
  isMangaAnthology,
  mangaAnthologyQueries,
  searchUrl,
} from "./discovery";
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

export type BookPackSnapshot = {
  key: string;
  ref?: string;
  name?: string;
  units: number[];
  complete: boolean;
};

export type BookFeedResult = {
  units: number[];
  // Units seen on standalone chapter listings. A unit present here is always
  // treated as a live feed unit even if a mixed pack also contains it.
  standalone: number[];
  // Units derived exclusively from individual files listed on mixed packs.
  pack: number[];
  // False when an eligible mixed-pack detail could not be inspected. Monitors
  // keep the affected pack baseline open so a later successful scan cannot flood.
  pack_complete: boolean;
  // Per-pack snapshots inspected on this scan. Failed details are reported as
  // incomplete and must not be recorded as seen membership.
  packs: BookPackSnapshot[];
  // Rotation cursor for the next bounded scan when more packs are eligible
  // than the per-scan detail budget can inspect.
  pack_next_cursor: number;
  // All eligible pack identities known to this scan, including packs whose
  // details rotated, failed or were not inspected yet. Monitors use this to
  // distinguish initial baseline inventory from later genuinely new packs.
  pack_inventory: string[];
};

export type BookFeedOptions = { pack_cursor?: number };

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

function packKey(hit: Hit) {
  return hit.infoHash ? "hash:" + hit.infoHash : "ref:" + hit.ref;
}

function eligiblePacks(title: Title, hits: Hit[]) {
  const byKey = new Map<string, Hit>();
  if (title.kind !== "manga") return [] as Hit[];
  for (const hit of hits) {
    if (hit.provider !== "nyaa" || hit.language !== "en") continue;
    if (!/^\/view\/\d+$/.test(hit.ref)) continue;
    if (!nyaaMixedPack(hit.name, title) && !isMangaAnthology(hit.name)) continue;
    const key = packKey(hit);
    if (!byKey.has(key)) byKey.set(key, hit);
  }
  return [...byKey.values()].sort(
    (a, b) => packKey(a).localeCompare(packKey(b)) || a.name.localeCompare(b.name),
  );
}

const validUnit = (n: number) => Number.isSafeInteger(n) && n > 0;

export async function discoverBookFeed(
  title: Title,
  http: typeof fetch,
  options: BookFeedOptions = {},
): Promise<BookFeedResult> {
  const empty = (): BookFeedResult => ({
    units: [],
    standalone: [],
    pack: [],
    pack_complete: true,
    packs: [],
    pack_next_cursor: 0,
    pack_inventory: [],
  });
  if (!title || typeof title !== "object" || typeof title.name !== "string") return empty();
  if (title.kind !== "manga" && title.kind !== "comic") return empty();
  if (typeof http !== "function") return empty();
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
  const comic = site.name === "getcomics";
  const names = comic ? getcomicsQueries(title) : searchNames(title);
  if (!names.length) return empty();
  const budget: FeedBudget = { used: 0, deadline: Date.now() + BOOK_FEED_TOTAL_TIMEOUT };
  const standalone: number[] = [];
  const hits: Hit[] = [];
  const seenHits = new Set<string>();
  const fallbacks: string[] = [];
  const addRows = (rows: Hit[]) => {
    standalone.push(...site.units(rows, title));
    for (const row of rows) {
      const key = row.infoHash ? "hash:" + row.infoHash : "ref:" + row.ref;
      if (seenHits.has(key)) continue;
      seenHits.add(key);
      hits.push(row);
    }
  };
  const affordable = () =>
    budget.used < BOOK_FEED_REQUEST_LIMIT && Date.now() < budget.deadline;
  const listing = async (name: string, feed: boolean) => {
    if (!affordable()) return { rows: undefined, failed: false };
    try {
      const body = await feedText(
        http,
        searchUrl(site.name, name, site.category, feed),
        site.origin,
        budget,
        ACCEPT,
      );
      return { rows: feed ? site.feed(body) : site.page(body), failed: false };
    } catch (error) {
      if (error instanceof Error && error.message === "BUDGET") throw error;
      return { rows: undefined, failed: true };
    }
  };
  let matched = false;
  if (comic) {
    // Try ordered GetComics variants as RSS. Stop as soon as a variant yields
    // an exact matching issue run; on a transport/rate-limit failure for one
    // variant try its HTML search immediately before moving on.
    for (const name of names) {
      if (!affordable() || matched) break;
      const first = await listing(name, true);
      if (first.rows?.length) {
        addRows(first.rows);
        if (site.units(first.rows, title).length) matched = true;
        continue;
      }
      if (first.failed && affordable()) {
        const fallback = await listing(name, false);
        if (fallback.rows?.length) {
          addRows(fallback.rows);
          if (site.units(fallback.rows, title).length) matched = true;
        }
      } else if (!first.failed) {
        fallbacks.push(name);
      }
    }
  } else {
    // First try every alias as RSS without spending requests on HTML fallbacks.
    let rssFailed = false;
    for (const name of names) {
      if (!affordable()) break;
      const { rows, failed } = await listing(name, true);
      if (failed) rssFailed = true;
      if (rows?.length) addRows(rows);
      else fallbacks.push(name);
    }
    // Also search known weekly manga anthologies when Nyaa RSS is healthy.
    // Keep total search requests bounded so detail inspection still has budget.
    if (!rssFailed) {
      const seenNames = new Set(names.map(normalize));
      const extras = mangaAnthologyQueries(Math.min(2, Math.max(0, 4 - names.length)));
      for (const name of extras) {
        if (!affordable()) break;
        const key = normalize(name);
        if (!key || seenNames.has(key)) continue;
        seenNames.add(key);
        const { rows } = await listing(name, true);
        if (rows?.length) addRows(rows);
        else fallbacks.push(name);
      }
    }
  }

  const packs: BookPackSnapshot[] = [];
  const packUnits: number[] = [];
  const detailAttempted = new Set<string>();
  const successful = new Set<string>();
  let packBudgetFailure = false;
  let cursor =
    Number.isSafeInteger(options.pack_cursor) && (options.pack_cursor as number) >= 0
      ? (options.pack_cursor as number)
      : 0;

  const inspectPacks = async () => {
    if (title.kind !== "manga") return;
    const candidates = eligiblePacks(title, hits);
    if (!candidates.length) return;
    const start = ((cursor % candidates.length) + candidates.length) % candidates.length;
    const ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
    for (const hit of ordered) {
      if (detailAttempted.size >= PACK_DETAIL_LIMIT) break;
      const key = packKey(hit);
      if (detailAttempted.has(key)) continue;
      if (!affordable()) {
        packBudgetFailure = true;
        break;
      }
      detailAttempted.add(key);
      try {
        const body = await feedText(http, page("nyaa", hit.ref), NYAA_ORIGIN, budget, ACCEPT);
        const parsed = details(hit, body);
        const chapters = packChapters(title, Array.isArray(parsed.files) ? parsed.files : []);
        const units = [...chapters.keys()].filter(validUnit).sort((a, b) => a - b);
        packs.push({ key, ref: hit.ref, name: hit.name, units, complete: true });
        successful.add(key);
        packUnits.push(...units);
      } catch (error) {
        if (error instanceof Error && error.message === "BUDGET") throw error;
        // A missing or malformed detail page never invents chapters from title
        // ranges and never blocks standalone chapter detection.
        packs.push({ key, ref: hit.ref, name: hit.name, units: [], complete: false });
      }
    }
  };

  // Pack details always take priority over spending requests on alias HTML
  // fallbacks, including pack candidates revealed by a fallback page.
  await inspectPacks();
  while (fallbacks.length && affordable()) {
    if (comic && matched) break;
    const name = fallbacks.shift() as string;
    const { rows } = await listing(name, false);
    if (rows?.length) {
      addRows(rows);
      if (comic && site.units(rows, title).length) matched = true;
    }
    await inspectPacks();
  }
  if (affordable() && detailAttempted.size < PACK_DETAIL_LIMIT) await inspectPacks();

  const candidates = eligiblePacks(title, hits);
  let nextCursor = 0;
  let packComplete = !packBudgetFailure;
  if (candidates.length) {
    const start = ((cursor % candidates.length) + candidates.length) % candidates.length;
    let firstUninspected = -1;
    for (let i = 0; i < candidates.length; i++) {
      const index = (start + i) % candidates.length;
      const key = packKey(candidates[index]);
      if (!successful.has(key)) packComplete = false;
      if (firstUninspected < 0 && !detailAttempted.has(key)) firstUninspected = index;
    }
    nextCursor = firstUninspected >= 0 ? firstUninspected : start;
  }
  cursor = nextCursor;
  const standaloneUnits = [...new Set(standalone.filter(validUnit))].sort((a, b) => a - b);
  const pack = [...new Set(packUnits.filter(validUnit))].sort((a, b) => a - b);
  const units = [...new Set([...standaloneUnits, ...pack])].sort((a, b) => a - b);
  return {
    units,
    standalone: standaloneUnits,
    pack,
    pack_complete: packComplete,
    packs,
    pack_next_cursor: cursor,
    pack_inventory: candidates.map(packKey),
  };
}

export async function discoverBookUnits(
  title: Title,
  http: typeof fetch,
  options: BookFeedOptions = {},
): Promise<number[]> {
  return (await discoverBookFeed(title, http, options)).units;
}
