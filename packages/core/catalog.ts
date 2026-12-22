export type Kind = "movie" | "tv" | "anime" | "animeMovie" | "comic" | "manga";
export interface MangaPublicationEndpoint {
  through: number;
  finished: boolean;
  source: string;
}
export interface Title {
  id: string;
  name: string;
  year: number;
  kind: Kind;
  aliases: string[];
  seasons?: { total?: number; released: number; units?: number[] }[];
  units?: number[];
  firstVolume?: number[];
  released?: number;
  finished?: boolean;
  publication?: MangaPublicationEndpoint;
  volumesOnly?: boolean;
  generated?: boolean;
  retired?: boolean;
  artwork?: string[];
  related?: { id: string; type: string }[];
  absoluteOffsets?: number[];
}
export function isXkcd(t: Title) {
  return (
    t.id === "xkcd:sample" &&
    t.kind === "comic" &&
    t.name === "xkcd" &&
    t.year === 2006 &&
    t.released === 4
  );
}
export const catalog: Title[] = [
  {
    id: "demo",
    name: "Signal Harbor",
    year: 2026,
    kind: "comic",
    aliases: ["signal harbour", "demo"],
    released: 5,
    generated: true,
  },
  {
    id: "demo-manga",
    name: "Paper Comet",
    year: 2026,
    kind: "manga",
    aliases: [],
    released: 7,
    generated: true,
  },
  {
    id: "demo-tv",
    name: "Harbor Lights",
    year: 2026,
    kind: "tv",
    aliases: [],
    seasons: [
      { total: 9, released: 9 },
      { total: 12, released: 4 },
    ],
    generated: true,
  },
  { id: "xkcd:sample", name: "xkcd", year: 2006, kind: "comic", aliases: [], released: 4 },
  { id: "tmdb:1858", name: "Transformers", year: 2007, kind: "movie", aliases: [] },
  {
    id: "tmdb:1857",
    name: "The Transformers: The Movie",
    year: 1986,
    kind: "movie",
    aliases: ["Transformers"],
  },
  {
    id: "tmdb:9799",
    name: "The Fast and the Furious",
    year: 2001,
    kind: "movie",
    aliases: ["Fast and Furious 1", "Fast & Furious 1"],
  },
  { id: "absolute", name: "Absolute Batman", kind: "comic", year: 2024, aliases: [] },
  ...[2013, 2018, 2023].map((year) => ({
    id: `superior-${year}`,
    name: "Superior Spider-Man",
    kind: "comic" as const,
    year,
    aliases: ["The Superior Spider-Man"],
  })),
  {
    id: "amazing",
    name: "The Amazing Spider-Man",
    kind: "comic",
    year: 1963,
    aliases: ["Amazing Spider-Man"],
  },
];
export function normalize(s: string) {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
export function parse(text: string) {
  const kind: Kind | undefined = /\bcomic(?: ?book)?\b/i.test(text)
    ? "comic"
    : /\bmanga\b/i.test(text)
      ? "manga"
      : /\banime movie\b/i.test(text)
        ? "animeMovie"
        : /\bmovie\b/i.test(text)
          ? "movie"
          : /\banime\b/i.test(text)
            ? "anime"
            : /\btv show\b/i.test(text)
              ? "tv"
              : undefined;
  const year = Number(text.match(/\b(?:19|20)\d{2}\b/)?.[0]) || undefined;
  const query = text
    .replace(/^(?:please )?(?:download|get|find|fetch|add)\s+(?:the )?/i, "")
    .replace(
      /\b(?:the )?(?:comic(?: ?book)?|manga|anime movie|movie|anime|tv show|(?:19|20)\d{2})\b/gi,
      "",
    )
    .trim();
  return { query, kind, year };
}
export function sample(t: Title, season = 1, full = false) {
  if (!Number.isSafeInteger(season) || season < 1) return [];
  if (t.kind === "movie" || t.kind === "animeMovie") return [1];
  const info = t.seasons?.[season - 1];
  const count = info?.total ? Math.min(6, Math.ceil(info.total / 2)) : 3;
  if (!full && t.volumesOnly && t.firstVolume) return t.firstVolume;
  const units = info?.units ?? t.units;
  if (units)
    return [...new Set(units)]
      .filter((x) => x > 0)
      .sort((a, b) => a - b)
      .slice(0, full ? 100000 : count);
  const released = info?.released ?? t.released ?? (t.seasons ? 0 : count);
  const n = full ? released : Math.min(t.volumesOnly ? 1 : count, released);
  return Array.from({ length: Math.min(500, n) }, (_, i) => i + 1);
}
export function distance(left: string, right: string) {
  let row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (const a of left) {
    const next = [row[0] + 1];
    for (let j = 1; j <= right.length; j++)
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + Number(a !== right[j - 1]));
    row = next;
  }
  return row[right.length];
}
export function resolve(text: string, items = catalog) {
  const { query, kind, year } = parse(text);
  const needle = normalize(query);
  if (!needle || needle.length > 120) return [];
  return items
    .filter((t) => (!kind || t.kind === kind) && (!year || t.year === year))
    .map((t) => ({
      t,
      delta: Math.min(...[t.name, ...t.aliases].map((x) => distance(needle, normalize(x)))),
    }))
    .filter((x) => x.delta <= Math.floor(needle.length * 0.22))
    .sort((a, b) => a.delta - b.delta || a.t.year - b.t.year)
    .slice(0, 8)
    .map((x) => x.t);
}
export const label = (t: Title) => `${t.name} (${t.year}, ${t.kind})`;
