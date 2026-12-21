import { normalize, type Title } from "./catalog";
import { searchUrl } from "./discovery";
import { comicUnits, parseComicFeed, parseComicPage } from "./book-feed-getcomics";
import {
  BOOK_FEED_NAME_LIMIT,
  BOOK_FEED_REQUEST_LIMIT,
  BOOK_FEED_TOTAL_TIMEOUT,
  type FeedBudget,
  feedText,
} from "./book-feed-request";
import { nyaaUnits, parseNyaaFeed, parseNyaaPage } from "./book-feed-nyaa";
import type { Hit } from "./selection";

const NYAA_ORIGIN = "https://nyaa.si";
const GETCOMICS_ORIGIN = "https://getcomics.org";
const ACCEPT = "application/rss+xml, application/xml, text/xml, text/html;q=0.8";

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

async function collect(site: Site, title: Title, names: string[], http: typeof fetch) {
  const budget: FeedBudget = { used: 0, deadline: Date.now() + BOOK_FEED_TOTAL_TIMEOUT };
  const units: number[] = [];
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
    units.push(...site.units(rows, title));
  }
  return units;
}

export async function discoverBookUnits(title: Title, http: typeof fetch): Promise<number[]> {
  if (!title || typeof title !== "object" || typeof title.name !== "string") return [];
  if (title.kind !== "manga" && title.kind !== "comic") return [];
  if (typeof http !== "function") return [];
  const names = searchNames(title);
  if (!names.length) return [];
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
  const units = await collect(site, title, names, http);
  return [...new Set(units.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
}
