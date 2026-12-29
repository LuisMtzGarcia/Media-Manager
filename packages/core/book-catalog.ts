import { z } from "zod";
import {
  distance,
  parseBookStatus,
  titleLookupKey,
  titleMatchKey,
  titleMatchRuns,
  type BookStatus,
  type Title,
} from "./catalog";

// QA is adding finished?: boolean to Title in catalog.ts. Keeping the extension here
// lets providers return and persist the field without editing catalog.ts in this slice.
export type BookTitle = Title & { finished?: boolean; status?: BookStatus };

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
// MangaBaka's aggregate total_chapters for Battle Angel Alita (8221) is 54 because
// it counts an extra chapter; Wikipedia/Kitsu and the verified English VIZ volumes
// v01-v09 in data/verified-editions.json cover 53 chapters.
const mangaOverrides: Record<number, { aliases?: string[]; released?: number }> = {
  5380: { aliases: ["YuYu Hakusho", "Yuu Yuu Hakusho"], released: 175 },
  8221: { released: 53 },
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
// Additional publisher-verified finite and ongoing scoped books:
// - 300: Dark Horse 1998 five-issue limited series by Frank Miller and Lynn Varley.
// - Superman by Grant Morrison Omnibus (DC, 2021): single 2021 omnibus edition
//   collecting Action Comics #0-18 and Action Comics Annual #1.
// - Iron Man Epic Collection Vol. 1: The Golden Avenger (Marvel, 2014): GCD issue
//   1207731, ISBN 978-0-7851-8863-6, on sale 2014-10-29; collects Tales of Suspense
//   #39-72. A single collected volume; vol. 12 is not included or aliased.
// - The Omega Book (Mad Cave, 2026, James Patrick): five-issue series, #5 on sale
//   2026-12-09 and publisher series bundle lists one TPB plus five digital issues.
// - Radiant Black (Image, 2021, Kyle Higgins): ongoing main series; #44 released
//   2026-10-14 and #45 scheduled 2026-12-23.
// - Deicidium Vol. 1: Returned (Image, 2026): ISBN 978-1-5343-3495-3 trade
//   paperback released 2026-11-11. The collected volume itself is complete; the
//   comic feed matches single issues, not future collected volumes.
// - Amazing Spider-Man Epic Collection Vol. 1: Great Power (Marvel, 2014):
//   ISBN 978-0-7851-8834-6, released 2014-10-14. Single collected volume; vol. 29
//   is not included or aliased.
// - The Last Starfighter (Mad Cave, 2026): five-issue series; #5 on sale
//   2026-12-02 is the publisher-announced finale.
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
  // Additional publisher-verified curated comic metadata:
  // - Daredevil: Born Again #227-233 (Marvel, 1986, Frank Miller/David Mazzucchelli).
  // - Midnight Spider-Man #1-3 released as of 2026-12-22 (Marvel, Phillip Kennedy
  //   Johnson/ScieTronc; ongoing).
  // - Transformers #1-39 released as of 2026-12-22 (Image/Skybound, 2023; v6 #31-36,
  //   #40 dated January 2027).
  // - Odin #1-6 of 9 released as of 2026-12-22 (Image, 2026).
  // - Captain America #1-19 released as of 2026-12-22 (Marvel, Chip Zdarsky, 2025;
  //   #20 upcoming).
  // - Saga #1-72 released as of 2026-12-22 (Image, 2012; hiatus, not finished).
  // - Alias #1-28 (Marvel, Brian Michael Bendis, 2001; finished; fan omnibus not doubled).
  // - Space Relic Hunters (Magnetic Press, 2026, standalone by Runberg).
  // - Y: The Last Man #1-60 (DC/Vertigo, 2002; finished).
  // - Saviour #1-6 (Trident Comics, 1989, Mark Millar; finished; no earlier anthology debut verified).
  // - The Walking Dead #1-12 scope: original black-and-white first two TPBs only.
  // - U.S. War Machine 2.0 #1-3 (Marvel, Chuck Austen, 2003; finished; excludes 2001 run).
  {
    id: "comic:daredevil-born-again",
    name: "Daredevil: Born Again",
    year: 1986,
    kind: "comic",
    aliases: ["Daredevil Born Again", "Daredevil"],
    finished: true,
    units: [227, 228, 229, 230, 231, 232, 233],
  },
  {
    id: "comic:midnight-spider-man",
    name: "Midnight Spider-Man",
    year: 2026,
    kind: "comic",
    aliases: ["Midnight Spiderman", "Midnight Spider Man"],
    finished: false,
    released: 3,
  },
  {
    id: "comic:transformers-2023",
    name: "Transformers",
    year: 2023,
    kind: "comic",
    aliases: ["Skybound Transformers", "Transformers Skybound"],
    finished: false,
    released: 39,
  },
  {
    id: "comic:odin-2026",
    name: "Odin",
    year: 2026,
    kind: "comic",
    aliases: ["Odin 2026"],
    finished: false,
    released: 6,
  },
  {
    id: "comic:captain-america-2025",
    name: "Captain America",
    year: 2025,
    kind: "comic",
    aliases: ["Captain America Chip Zdarsky", "Captain America by Chip Zdarsky"],
    finished: false,
    released: 19,
  },
  {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: false,
    status: "hiatus",
    released: 72,
  },
  {
    id: "comic:alias-2001",
    name: "Alias",
    year: 2001,
    kind: "comic",
    aliases: ["Alias Jessica Jones"],
    finished: true,
    released: 28,
  },
  {
    id: "comic:space-relic-hunters-2026",
    name: "Space Relic Hunters",
    year: 2026,
    kind: "comic",
    aliases: ["Space Relic Hunters Runberg", "Runberg Space Relic Hunters"],
    finished: true,
    released: 1,
  },
  {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man", "Y The Last Man Brian Vaughan", "Y: The Last Man Vaughan"],
    finished: true,
    released: 60,
  },
  {
    id: "comic:saviour-1989",
    name: "Saviour",
    year: 1989,
    kind: "comic",
    aliases: ["The Saviour", "Mark Millar Saviour", "Saviour Mark Millar"],
    finished: true,
    released: 6,
  },
  {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: [
      "Walking Dead",
      "The Walking Dead 2003",
      "The Walking Dead Robert Kirkman",
      "Walking Dead Kirkman",
    ],
    finished: true,
    released: 12,
  },
  {
    id: "comic:us-war-machine-2-0-2003",
    name: "U.S. War Machine 2.0",
    year: 2003,
    kind: "comic",
    aliases: ["US War Machine 2.0", "us war machine 2.0"],
    finished: true,
    released: 3,
  },
  {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300", "Frank Miller's 300"],
    finished: true,
    released: 5,
  },
  {
    id: "comic:superman-by-grant-morrison-omnibus-2021",
    name: "Superman by Grant Morrison Omnibus",
    year: 2021,
    kind: "comic",
    aliases: [
      "Superman by Grant Morrison Omnibus (2021)",
      "Superman Grant Morrison Omnibus",
      "Superman by Grant Morrison",
      "Grant Morrison Superman Omnibus",
    ],
    finished: true,
    released: 1,
  },
  {
    id: "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
    name: "Iron Man Epic Collection Vol. 1: The Golden Avenger",
    year: 2014,
    kind: "comic",
    aliases: [
      "Iron Man Epic Collection Vol. 1 The Golden Avenger",
      "Iron Man Epic Collection Vol 1 The Golden Avenger",
      "Iron Man Epic Collection Volume 1 The Golden Avenger",
      "Iron Man Epic Collection: The Golden Avenger",
      "Iron Man Epic Collection Golden Avenger",
      "The Iron Man Epic Collection Vol. 1: The Golden Avenger",
    ],
    finished: true,
    released: 1,
  },
  {
    id: "comic:omega-book-2026",
    name: "The Omega Book",
    year: 2026,
    kind: "comic",
    aliases: ["Omega Book", "The Omega Book James Patrick", "The Omega Book 2026"],
    finished: true,
    released: 5,
  },
  {
    id: "comic:radiant-black-2021",
    name: "Radiant Black",
    year: 2021,
    kind: "comic",
    aliases: ["Radiant Black Image", "Radiant Black Kyle Higgins"],
    finished: false,
    released: 44,
  },
  {
    id: "comic:deicidium-vol-1-returned-2026",
    name: "Deicidium Vol. 1: Returned",
    year: 2026,
    kind: "comic",
    aliases: [
      "Deicidium",
      "Deicidium Vol. 1 Returned",
      "Deicidium Vol 1 Returned",
      "Deicidium Volume 1 Returned",
      "Deicidium Vol. 1: Returned TP",
      "Deicidium Returned",
    ],
    finished: true,
    released: 1,
  },
  {
    id: "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
    name: "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
    year: 2014,
    kind: "comic",
    aliases: [
      "Amazing Spider-Man Epic Collection Vol. 1 Great Power",
      "Amazing Spider-Man Epic Collection Vol 1 Great Power",
      "Amazing Spider-Man Epic Collection Volume 1 Great Power",
      "Amazing Spider-Man Epic Collection: Great Power",
      "The Amazing Spider-Man Epic Collection Vol. 1: Great Power",
      "Amazing Spider-Man Epic Collection Vol. 1",
      "Amazing Spider-Man Epic Collection Great Power",
    ],
    finished: true,
    released: 1,
  },
  {
    id: "comic:last-starfighter-2026",
    name: "The Last Starfighter",
    year: 2026,
    kind: "comic",
    aliases: ["Last Starfighter", "The Last Starfighter Mad Cave"],
    finished: true,
    released: 5,
  },
  // - Daredevil: The Man Without Fear #1-5 (Marvel, 1993-1994): five-issue
  //   miniseries by Frank Miller and John Romita Jr.
  //   https://en.wikipedia.org/wiki/Daredevil:_The_Man_Without_Fear
  {
    id: "comic:daredevil-man-without-fear-1993",
    name: "Daredevil: The Man Without Fear",
    year: 1993,
    kind: "comic",
    aliases: ["Daredevil Man Without Fear", "Daredevil: Man Without Fear"],
    finished: true,
    released: 5,
  },
  // - Batman: The Impostor #1-3 (DC Black Label, 2021-2022): three-issue
  //   miniseries by Mattson Tomlin and Andrea Sorrentino.
  //   https://en.wikipedia.org/wiki/Batman:_The_Impostor
  {
    id: "comic:batman-the-impostor-2021",
    name: "Batman: The Impostor",
    year: 2021,
    kind: "comic",
    aliases: [
      "Batman The Impostor",
      "Batman: Impostor",
      "Batman The Impostor Tomlin",
      "Batman Impostor Mattson Tomlin",
    ],
    finished: true,
    released: 3,
  },
  // - Spider-Man: Blue #1-6 (Marvel, 2002-2003): six-issue miniseries by
  //   Jeph Loeb and Tim Sale.
  //   https://en.wikipedia.org/wiki/Spider-Man:_Blue
  {
    id: "comic:spider-man-blue-2002",
    name: "Spider-Man: Blue",
    year: 2002,
    kind: "comic",
    aliases: ["Spider-Man Blue", "Spider Man: Blue"],
    finished: true,
    released: 6,
  },
  // - Batman: Arkham Asylum – A Serious House on Serious Earth (DC, 1989):
  //   single original graphic novel written by Grant Morrison and painted by
  //   Dave McKean. https://en.wikipedia.org/wiki/Arkham_Asylum:_A_Serious_House_on_Serious_Earth
  //   and https://www.dc.com/graphic-novels/batman-arkham-asylum-a-serious-house-on-serious-earth
  //   describe one 1989 graphic novel with no serialized issues.
  {
    id: "comic:batman-arkham-asylum-1989",
    name: "Batman: Arkham Asylum – A Serious House on Serious Earth",
    year: 1989,
    kind: "comic",
    aliases: [
      "Batman: Arkham Asylum",
      "Batman Arkham Asylum",
      "Batman: Arkham Asylum - A Serious House on Serious Earth",
      "Arkham Asylum: A Serious House on Serious Earth",
      "Arkham Asylum",
    ],
    finished: true,
    released: 1,
  },
  // - Violent Cases (1987): single original graphic novel by Neil Gaiman and
  //   Dave McKean, first published by Escape Books in 1987.
  //   https://en.wikipedia.org/wiki/Violent_Cases
  {
    id: "comic:violent-cases-1987",
    name: "Violent Cases",
    year: 1987,
    kind: "comic",
    aliases: ["Violent Cases Neil Gaiman", "Violent Cases Gaiman McKean"],
    finished: true,
    released: 1,
  },
  // - Black Orchid (DC, 1988-1989): three-issue miniseries written by Neil
  //   Gaiman and painted by Dave McKean, published December 1988-February 1989.
  //   https://en.wikipedia.org/wiki/Black_Orchid_(comics)
  {
    id: "comic:black-orchid-1988",
    name: "Black Orchid",
    year: 1988,
    kind: "comic",
    aliases: ["Black Orchid Neil Gaiman", "Black Orchid Gaiman McKean", "Black Orchid DC"],
    finished: true,
    released: 3,
  },
  // - Marvels (Marvel, 1994): four-issue miniseries written by Kurt Busiek and
  //   painted by Alex Ross, published January-April 1994.
  //   https://en.wikipedia.org/wiki/Marvels_(comics)
  {
    id: "comic:marvels-1994",
    name: "Marvels",
    year: 1994,
    kind: "comic",
    aliases: ["Marvels 1994", "Marvels Kurt Busiek", "Marvels Alex Ross"],
    finished: true,
    released: 4,
  },
  // - Kingdom Come (DC, 1996): four-issue miniseries written by Mark Waid and
  //   painted by Alex Ross, published May-August 1996.
  //   https://en.wikipedia.org/wiki/Kingdom_Come_(comics)
  {
    id: "comic:kingdom-come-1996",
    name: "Kingdom Come",
    year: 1996,
    kind: "comic",
    aliases: ["Kingdom Come 1996", "Kingdom Come Mark Waid", "Kingdom Come Alex Ross"],
    finished: true,
    released: 4,
  },
];

function cloneBook(t: BookTitle): BookTitle {
  return { ...t, aliases: [...t.aliases] };
}
export function curatedComicTitles(): BookTitle[] {
  return curatedComics.map(cloneBook);
}

function matchScore(needle: string, names: string[], allowPrefix: boolean): number | undefined {
  const needleRuns = titleMatchRuns(needle);
  let best: number | undefined;
  for (const value of names) {
    const candidate = titleMatchKey(value);
    if (!candidate) continue;
    const sameRuns = titleMatchRuns(candidate) === needleRuns;
    let score: number | undefined;
    if (candidate === needle) score = 0;
    else {
      const delta = distance(needle, candidate);
      if (sameRuns && delta <= Math.floor(needle.length * 0.22)) score = 1 + delta;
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
  const status = parseBookStatus(row.data.status);
  const finished = status === "finished" ? true : status === "ongoing" ? false : undefined;
  const chapters = row.data.total_chapters;
  const total =
    typeof chapters === "number" && Number.isSafeInteger(chapters) && chapters > 0
      ? chapters
      : undefined;
  const finalVolume = row.data.final_volume;
  const volumeCount =
    typeof finalVolume === "number" && Number.isSafeInteger(finalVolume) && finalVolume > 0
      ? finalVolume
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
    status,
    ...(released === undefined ? {} : { released }),
    ...(volumeCount === undefined ? {} : { volumeCount }),
    ...(publication ? { publication } : {}),
  };
}

export function parseMangaResults(query: string, payload: unknown): BookTitle[] {
  validBookQuery(query);
  const needle = titleMatchKey(query);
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
  const needle = titleLookupKey(name);
  return curatedComics.find(
    (comic) =>
      comic.year === year &&
      [comic.name, ...comic.aliases].some((value) => titleLookupKey(value) === needle),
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
    if (curated) {
      items.push(cloneBook(curated));
      continue;
    }
    const status = parseBookStatus(row.status);
    const finished = status === "finished" ? true : status === "ongoing" ? false : undefined;
    items.push({
      id: "metron:" + id,
      name,
      year,
      kind: "comic",
      aliases: [],
      ...(finished === undefined ? {} : { finished }),
      status,
    });
  }
  return items;
}

export function searchCuratedComics(query: string): BookTitle[] {
  validBookQuery(query);
  const needle = titleLookupKey(query);
  if (!needle) return [];
  // Exact punctuation/spacing equivalence first: retain only titles whose full
  // normalized name or alias matches exactly, never fuzzy unrelated runs.
  const ranked: { title: BookTitle; index: number }[] = [];
  for (const [index, comic] of curatedComics.entries()) {
    if (![comic.name, ...comic.aliases].some((value) => titleLookupKey(value) === needle))
      continue;
    ranked.push({ title: cloneBook(comic), index });
  }
  return ranked.sort((a, b) => a.index - b.index).map((entry) => entry.title);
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
