import {
  cleanComicTitle,
  comicSignals,
  stripLeadingRequest,
  stripMediaWords,
} from "./comic-requests";

export type Kind = "movie" | "tv" | "anime" | "animeMovie" | "comic" | "manga";
export type BookStatus = "finished" | "cancelled" | "hiatus" | "ongoing" | "unknown";
export function parseBookStatus(value: unknown): BookStatus {
  if (typeof value !== "string") return "unknown";
  const key = value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (["completed", "complete", "finished", "ended", "end"].includes(key)) return "finished";
  if (["cancelled", "canceled", "discontinued", "aborted"].includes(key)) return "cancelled";
  if (["hiatus", "on hold", "paused", "suspended"].includes(key)) return "hiatus";
  if (["releasing", "ongoing", "publishing", "active", "continuing", "running", "present"].includes(key))
    return "ongoing";
  return "unknown";
}
export function titleBookStatus(
  title: Pick<Title, "status" | "finished" | "publication">,
): BookStatus {
  if (typeof title.status === "string") return parseBookStatus(title.status);
  if (title.finished === true || title.publication?.finished === true) return "finished";
  if (title.finished === false || title.publication?.finished === false) return "ongoing";
  return "unknown";
}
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
  volumeCount?: number;
  finished?: boolean;
  // Provider status values normalize to BookStatus; persisted legacy rows may carry other strings.
  status?: string;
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
const placeholderIds = new Set([
  "demo",
  "demo-manga",
  "demo-tv",
  "sample:anime",
  "sample:manga",
  "sample:movie",
  "xkcd:sample",
]);
// Built-in generated demos, sample titles and the pinned xkcd sampler are
// retired fixtures. Never publish them to Komga/Jellyfin or offer them again.
export function isPlaceholderTitle(
  t: Pick<Title, "id" | "name" | "year" | "generated">,
) {
  return (
    t.generated === true ||
    placeholderIds.has(t.id) ||
    (t.name.toLowerCase() === "xkcd" && t.year === 2006)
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
    .replace(/\u00d7/g, "x")
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
// Pre-multiplication-sign normalization retained only to recognize values
// persisted before the × -> x change (aliases and comic intake keys).
export function legacyNormalize(s: string) {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
// Reusable title matching key: punctuation/spacing variants such as
// Spider-Man, Spider Man and Spiderman share one key, while decimal run
// markers such as 2.0 remain distinct from 20 and 2.
export function titleMatchKey(value: string) {
  const decimal = "\uE000";
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/\u00d7/g, "x")
    .replace(/&/g, "and")
    .replace(/['\u2018\u2019`]/g, "")
    .replace(/(?<=\d)\.(?=\d)/g, decimal)
    .replace(/[^\p{L}\p{N}\uE000]/gu, "")
    .replaceAll(decimal, ".");
}
export function legacyTitleMatchKey(value: string) {
  const decimal = "\uE000";
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/&/g, "and")
    .replace(/['\u2018\u2019`]/g, "")
    .replace(/(?<=\d)\.(?=\d)/g, decimal)
    .replace(/[^\p{L}\p{N}\uE000]/gu, "")
    .replaceAll(decimal, ".");
}
export function titleMatchRuns(key: string) {
  return (key.match(/\d+(?:\.\d+)*/g) ?? []).join("|");
}
// Loose reusable lookup key used only for exact title matching after removing
// articles. Punctuation and spacing vanish, but distinguishing words and decimal
// runs still separate unrelated titles such as U.S. War Machine 2.0 vs 20.
export function titleLookupKey(value: string) {
  const decimal = "\uE000";
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/\u00d7/g, "x")
    .replace(/&/g, " and ")
    .replace(/['\u2018\u2019`]/g, "")
    .replace(/(?<=\d)\.(?=\d)/g, decimal)
    .replace(/[^\p{L}\p{N}\uE000]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !["the", "a", "an"].includes(token))
    .map((token) => token.replaceAll(decimal, "."))
    .join("");
}
export function legacyTitleLookupKey(value: string) {
  const decimal = "\uE000";
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/&/g, " and ")
    .replace(/['\u2018\u2019`]/g, "")
    .replace(/(?<=\d)\.(?=\d)/g, decimal)
    .replace(/[^\p{L}\p{N}\uE000]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !["the", "a", "an"].includes(token))
    .map((token) => token.replaceAll(decimal, "."))
    .join("");
}
function stripMovieMarkers(value: string) {
  let text = value.trim();
  // Requests append a lowercase kind marker ("... movie"). Do not remove a
  // capitalized word that belongs to a literal title such as "The Lego Movie".
  const trailing = text.match(/^(.*\S)\s+([\p{L}]+)\s*$/u);
  if (
    trailing &&
    /^(?:movie|film)$/i.test(trailing[2]) &&
    /^\p{Ll}/u.test(trailing[2])
  )
    text = trailing[1].trim();
  const leading = text.match(/^(movie|film)\b\s+(.+)$/iu);
  if (leading && /^\p{Ll}/u.test(leading[1]) && !/^\d/.test(leading[2].trim()))
    text = leading[2].trim();
  return text;
}

function splitReleaseYear(value: string) {
  const now = new Date().getUTCFullYear();
  let text = value;
  let year: number | undefined;
  const parenthesized = text.match(/[\(\[]\s*((?:18|19|20)\d{2})\s*[\)\]]/);
  if (parenthesized?.index !== undefined) {
    const candidate = Number(parenthesized[1]);
    const without = (
      text.slice(0, parenthesized.index) +
      " " +
      text.slice(parenthesized.index + parenthesized[0].length)
    )
      .replace(/\s+/g, " ")
      .trim();
    if (candidate >= 1870 && candidate <= now && without) {
      year = candidate;
      text = without;
    }
  }
  if (year === undefined) {
    const trailing = text.match(/^(.*\S)\s+((?:18|19|20)\d{2})\s*$/);
    if (trailing) {
      const candidate = Number(trailing[2]);
      if (candidate >= 1870 && candidate <= now) {
        year = candidate;
        text = trailing[1].trim();
      }
    }
  }
  return { query: text.replace(/^[\s,;:.–—-]+|[\s,;:.–—-]+$/g, "").trim(), year };
}

export function parse(text: string) {
  const signals = comicSignals(text);
  const kind: Kind | undefined = signals.comicWord
    ? "comic"
    : signals.mangaWord
      ? "manga"
      : /\banime movie\b/i.test(text)
        ? "animeMovie"
        : /\bmovie\b/i.test(text)
          ? "movie"
          : /\banime\b/i.test(text)
            ? "anime"
            : /\btv show\b/i.test(text)
              ? "tv"
              : !signals.otherMedia && (signals.queue || signals.issue)
                ? "comic"
                : undefined;
  let value = stripLeadingRequest(text);
  if (kind === "movie") value = stripMovieMarkers(value);
  else value = cleanComicTitle(stripMediaWords(value));
  const { query, year } = splitReleaseYear(value.replace(/\s+/g, " ").trim());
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
const titleKey = (value: string) => titleMatchKey(value.replace(/^(?:the|a|an)\s+/i, ""));
export function resolve(
  text: string,
  items = catalog,
  options: { kind?: Kind | null; query?: string } = {},
) {
  const parsed = parse(text);
  const { year } = parsed;
  const query = options.query ?? parsed.query;
  const kind = options.kind === null ? undefined : (options.kind ?? parsed.kind);
  const needle = titleKey(query);
  if (!needle || needle.length > 120) return [];
  const runs = titleMatchRuns(needle);
  return items
    .filter((t) => (!kind || t.kind === kind) && (!year || t.year === year))
    .map((t) => ({
      t,
      delta: Math.min(
        ...[t.name, ...t.aliases]
          .map(titleKey)
          .filter((key) => titleMatchRuns(key) === runs)
          .map((key) => distance(needle, key)),
      ),
    }))
    .filter((x) => x.delta <= Math.floor(needle.length * 0.22))
    .sort((a, b) => a.delta - b.delta || a.t.year - b.t.year)
    .slice(0, 8)
    .map((x) => x.t);
}
export const label = (t: Title) => `${t.name} (${t.year}, ${t.kind})`;
