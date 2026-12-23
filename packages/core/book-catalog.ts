import { z } from "zod";
import { distance, normalize, type Title } from "./catalog";

// QA is adding finished?: boolean to Title in catalog.ts. Keeping the extension here
// lets providers return and persist the field without editing catalog.ts in this slice.
export type BookTitle = Title & { finished?: boolean };

const record = z.record(z.string(), z.unknown());
const titleEntry = z.object({
  title: z.string(),
  language: z.string(),
  is_primary: z.boolean().optional(),
});
const MAX_JSON = 4 * 1024 ** 2;
const MAX_ALIASES = 15;

export function validBookQuery(query: string) {
  if (query.length > 150 || !query.trim()) throw Error("INVALID_QUERY");
}

async function fetchJson(
  http: typeof fetch,
  url: string,
  headers: Record<string, string>,
  max = MAX_JSON,
): Promise<unknown> {
  const response = await http(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error(response.status === 429 ? "RATE_LIMIT" : "PROVIDER_HTTP");
  const reader = response.body?.getReader();
  const declared = Number(response.headers.get("content-length"));
  if (!reader || declared > max) throw Error("SIZE_LIMIT");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) throw Error("SIZE_LIMIT");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// MangaBaka's aggregate total_chapters for Yu Yu Hakusho is 176 because it counts
// the included Two Shots one-shot; the original serialized manga is 175 chapters.
// Sources: https://en.wikipedia.org/wiki/Yu_Yu_Hakusho (175 chapters, 19 volumes)
// and https://api.mangabaka.org/v2/series/5380 (completed, 19 volumes).
const mangaOverrides: Record<number, { aliases?: string[]; released?: number }> = {
  5380: { aliases: ["YuYu Hakusho", "Yuu Yuu Hakusho"], released: 175 },
};

// Curated, credentialless comic fallbacks with public sources:
// - Batman: The Dark Knight Returns: Wikipedia https://en.wikipedia.org/wiki/The_Dark_Knight_Returns
//   and Wikidata https://www.wikidata.org/wiki/Q810863 describe the completed 1986 four-issue miniseries.
// - Iron Man: Crash: Wikipedia https://en.wikipedia.org/wiki/List_of_Iron_Man_titles and
//   https://en.wikipedia.org/wiki/Mike_Saenz identify the September 1988 Marvel graphic novel
//   written and drawn by Mike Saenz; Open Library https://openlibrary.org/books/OL2262402M
//   records the 1988 Epic Comics/Marvel 72-page edition. It is a single finished graphic novel.
// - Batman: Digital Justice: Pepe Moreno Studio
//   https://pepemorenostudio.com/products/batman-digital-justice-graphic-novel and Wikipedia
//   https://en.wikipedia.org/wiki/Batman:_Digital_Justice describe the single 1990 DC graphic novel.
// - Spider-Man: Quality of Life: SpiderFan
//   https://spiderfan.org/title/comics/spiderman_quality_life.html and
//   https://spiderfan.org/review/comics/spiderman_quality_life/004.html list the four-issue
//   limited series #1-4 (July-October 2002); Wikipedia
//   https://en.wikipedia.org/wiki/List_of_limited_series identifies the 2002 Marvel Comics run.
// - Batman: Year 100: DC
//   https://www.dc.com/graphic-novels/batman-year-100-2006/batman-year-100 identifies the 2006
//   four-issue miniseries by Paul Pope; its collected bonus story is not counted as a unit.
// - Absolute Batman: Wikipedia https://en.wikipedia.org/wiki/Absolute_Batman and Wikidata
//   https://www.wikidata.org/wiki/Q130858129 describe the ongoing monthly series begun October 9, 2024.
//   Its id stays the built-in catalog id "absolute" from packages/core/catalog.ts.
// No issue total is set for an ongoing series, and no artwork URL is invented.
const curatedComics: BookTitle[] = [
  {
    id: "comic:batman-the-dark-knight-returns",
    name: "Batman: The Dark Knight Returns",
    year: 1986,
    kind: "comic",
    aliases: ["The Dark Knight Returns", "Batman: The Dark Knight"],
    finished: true,
    released: 4,
  },
  {
    id: "comic:iron-man-crash",
    name: "Iron Man: Crash",
    year: 1988,
    kind: "comic",
    aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
    finished: true,
    released: 1,
  },
  {
    id: "comic:batman-digital-justice",
    name: "Batman: Digital Justice",
    year: 1990,
    kind: "comic",
    aliases: ["Batman Digital Justice", "Digital Justice"],
    finished: true,
    released: 1,
  },
  {
    id: "comic:spider-man-quality-of-life",
    name: "Spider-Man: Quality of Life",
    year: 2002,
    kind: "comic",
    aliases: ["Spider-Man Quality of Life"],
    finished: true,
    released: 4,
  },
  {
    id: "comic:batman-year-100",
    name: "Batman: Year 100",
    year: 2006,
    kind: "comic",
    aliases: ["Batman Year 100", "Year 100"],
    finished: true,
    released: 4,
  },
  {
    id: "absolute",
    name: "Absolute Batman",
    year: 2024,
    kind: "comic",
    aliases: [],
    finished: false,
  },
];

function cloneBook(t: BookTitle): BookTitle {
  return { ...t, aliases: [...t.aliases] };
}
export function curatedComicTitles(): BookTitle[] {
  return curatedComics.map(cloneBook);
}

function matchScore(needle: string, names: string[], allowPrefix: boolean): number | undefined {
  let best: number | undefined;
  for (const value of names) {
    const candidate = normalize(value);
    if (!candidate) continue;
    let score: number | undefined;
    if (candidate === needle) score = 0;
    else {
      const delta = distance(needle, candidate);
      if (delta <= Math.floor(needle.length * 0.22)) score = 1 + delta;
      else if (allowPrefix && needle.length >= 3 && candidate.startsWith(needle))
        score = 10 + candidate.length - needle.length;
      else if (
        allowPrefix &&
        needle.length >= 3 &&
        candidate.length >= 3 &&
        needle.startsWith(candidate)
      )
        score = 20 + needle.length - candidate.length;
    }
    if (score !== undefined && (best === undefined || score < best)) best = score;
  }
  return best;
}

function validName(value: string) {
  const name = value.trim();
  if (!name || name.length > 200 || /[\p{Cc}\p{Cf}]/u.test(name)) return undefined;
  return name;
}

function cleanAliases(name: string, values: string[]) {
  const seen = new Set<string>([name]);
  const aliases: string[] = [];
  for (const value of values) {
    const alias = validName(value);
    if (!alias) continue;
    if (seen.has(alias)) continue;
    seen.add(alias);
    aliases.push(alias);
    if (aliases.length >= MAX_ALIASES) break;
  }
  return aliases;
}

function parseMangaRow(raw: unknown): BookTitle | undefined {
  const row = record.safeParse(raw);
  if (!row.success || row.data.type !== "manga") return;
  const id = row.data.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return;
  const published = record.safeParse(row.data.published).data;
  const start = typeof published?.start_date === "string" ? published.start_date : "";
  const year = Number(start.match(/^(\d{4})-/)?.[1]);
  if (!Number.isSafeInteger(year) || year < 1800 || year > 2100) return;
  const entries = Array.isArray(row.data.titles) ? row.data.titles : [];
  const names: { title: string; language: string; primary: boolean }[] = [];
  for (const entry of entries) {
    const parsed = titleEntry.safeParse(entry);
    if (!parsed.success) continue;
    const title = validName(parsed.data.title);
    if (title)
      names.push({
        title,
        language: parsed.data.language,
        primary: parsed.data.is_primary === true,
      });
  }
  const name =
    names.find((n) => n.language === "en" && n.primary)?.title ??
    names.find((n) => n.language === "en")?.title;
  if (!name) return;
  const cover = record.safeParse(row.data.cover).data;
  const artwork = typeof cover?.raw === "string" ? [cover.raw] : [];
  const override = mangaOverrides[id];
  const aliases = cleanAliases(name, [...(override?.aliases ?? []), ...names.map((n) => n.title)]);
  const status = typeof row.data.status === "string" ? row.data.status.toLowerCase() : "";
  const finished = status === "completed" ? true : status === "releasing" ? false : undefined;
  const chapters = row.data.total_chapters;
  const total =
    typeof chapters === "number" && Number.isSafeInteger(chapters) && chapters > 0
      ? chapters
      : undefined;
  const released = finished === true ? (override?.released ?? total) : undefined;
  // Keep the independently verified publication endpoint separate from feed
  // units/released counts. Ongoing totals are not used as a finite release set,
  // but they remain an authoritative publication lower bound for planning.
  const publication =
    finished !== undefined && total !== undefined
      ? {
          through: finished ? (override?.released ?? total) : total,
          finished,
          source: "mangabaka",
        }
      : undefined;
  return {
    id: "mangabaka:" + id,
    name,
    year,
    kind: "manga",
    aliases,
    artwork,
    ...(finished === undefined ? {} : { finished }),
    ...(released === undefined ? {} : { released }),
    ...(publication ? { publication } : {}),
  };
}

export function parseMangaResults(query: string, payload: unknown): BookTitle[] {
  validBookQuery(query);
  const needle = normalize(query);
  if (!needle) return [];
  const result = record.parse(payload);
  const rows = z.array(record).parse(result.data ?? result.results);
  const ranked: { title: BookTitle; score: number; index: number }[] = [];
  for (const [index, row] of rows.slice(0, 20).entries()) {
    const title = parseMangaRow(row);
    if (!title) continue;
    const score = matchScore(needle, [title.name, ...title.aliases], true);
    if (score === undefined) continue;
    ranked.push({ title, score, index });
  }
  return ranked.sort((a, b) => a.score - b.score || a.index - b.index).map((entry) => entry.title);
}

export async function searchManga(query: string, http: typeof fetch = fetch): Promise<BookTitle[]> {
  validBookQuery(query);
  const url = "https://api.mangabaka.org/v2/series/search?q=" + encodeURIComponent(query);
  const payload = await fetchJson(http, url, { Accept: "application/json" });
  return parseMangaResults(query, payload);
}

function findCuratedComic(name: string, year: number) {
  const needle = normalize(name);
  return curatedComics.find(
    (comic) =>
      comic.year === year && [comic.name, ...comic.aliases].some((value) => normalize(value) === needle),
  );
}

export function parseMetronResults(query: string, payload: unknown): BookTitle[] {
  validBookQuery(query);
  const result = record.parse(payload);
  const rows = z.array(record).parse(result.data ?? result.results);
  const items: BookTitle[] = [];
  for (const row of rows.slice(0, 20)) {
    const id = row.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) continue;
    const name = typeof row.name === "string" ? validName(row.name) : undefined;
    const year = Number(row.year_began);
    if (!name || !Number.isSafeInteger(year) || year < 1800 || year > 2100) continue;
    const curated = findCuratedComic(name, year);
    if (curated) items.push(cloneBook(curated));
    else items.push({ id: "metron:" + id, name, year, kind: "comic", aliases: [] });
  }
  return items;
}

export function searchCuratedComics(query: string): BookTitle[] {
  validBookQuery(query);
  const needle = normalize(query);
  if (!needle) return [];
  const ranked: { title: BookTitle; score: number; index: number }[] = [];
  for (const [index, comic] of curatedComics.entries()) {
    const score = matchScore(needle, [comic.name, ...comic.aliases], false);
    if (score === undefined) continue;
    ranked.push({ title: cloneBook(comic), score, index });
  }
  return ranked.sort((a, b) => a.score - b.score || a.index - b.index).map((entry) => entry.title);
}

export async function searchMetron(
  query: string,
  http: typeof fetch = fetch,
  token = process.env.METRON_TOKEN,
): Promise<BookTitle[]> {
  validBookQuery(query);
  const auth = typeof token === "string" ? token.trim() : "";
  if (!auth) return searchCuratedComics(query);
  const url = "https://metron.cloud/api/series/?q=" + encodeURIComponent(query);
  const payload = await fetchJson(http, url, {
    Accept: "application/json",
    Authorization: "Token " + auth,
  });
  return parseMetronResults(query, payload);
}
