import { z } from "zod";
import { bounded, type MetadataProvider } from "./providers";
import { distance, normalize, type Title } from "./catalog";

const filmTypes = new Set(["Q11424", "Q24869", "Q202866", "Q17517379", "Q917641", "Q506240"]);
const id = z.string().regex(/^Q[1-9]\d{0,11}$/);
const text = z.object({
  value: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
});
const statement = z.object({
  rank: z.enum(["deprecated", "normal", "preferred"]),
  mainsnak: z.object({
    datavalue: z
      .object({
        value: z.object({
          id: id.optional(),
          time: z.string().optional(),
          precision: z.number().optional(),
        }),
      })
      .optional(),
  }),
});
const entity = z.object({
  id,
  labels: z.object({ en: text.optional(), mul: text.optional() }),
  aliases: z.object({ en: z.array(z.unknown()).optional() }).optional(),
  claims: z.object({
    P31: z.array(statement),
    P577: z.array(statement),
    P57: z.array(statement).optional(),
    P161: z.array(statement).optional(),
  }),
});
const labelEntity = z.object({
  labels: z.object({ en: text.optional(), mul: text.optional() }),
});

// Generic streaming/platform vocabulary is context, never part of the title.
// Longest first so "amazon prime video" wins over any shorter phrase.
const PLATFORMS: [string, string][] = [
  ["amazon prime video", "Amazon Prime Video"],
  ["prime video", "Prime Video"],
  ["apple tv plus", "Apple TV+"],
  ["apple tv+", "Apple TV+"],
  ["paramount plus", "Paramount+"],
  ["paramount+", "Paramount+"],
  ["criterion channel", "Criterion Channel"],
  ["youtube movies", "YouTube Movies"],
  ["disney plus", "Disney+"],
  ["disney+", "Disney+"],
  ["amazon prime", "Amazon Prime"],
  ["google tv", "Google TV"],
  ["hbo max", "HBO Max"],
  ["crunchyroll", "Crunchyroll"],
  ["fandango at home", "Fandango at Home"],
  ["netflix", "Netflix"],
  ["hulu", "Hulu"],
  ["peacock", "Peacock"],
  ["mubi", "MUBI"],
  ["tubi", "Tubi"],
  ["vudu", "Vudu"],
];
const platformPattern = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:(?:streaming\\s+on|available\\s+on|on|en|via|through|desde)\\s+)?(" +
    PLATFORMS.map(([name]) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") +
    ")(?![\\p{L}\\p{N}])",
  "iu",
);
const directorCue =
  /\s+(?:directed\s+by|dir\.|dirigida\s+por|dirigido\s+por|direcci[oó]n\s+de|realizada\s+por)\s+(.+)$/iu;
// Bare "by/de/por" is only a context cue when followed by a proper-looking
// multi-word name. This keeps titles such as "Stand by Me" intact.
const byCue =
  /\s+(?:by|de|por|with|con|starring)\s+((?:\p{Lu}[\p{L}'’.-]*)(?:\s+\p{Lu}[\p{L}'’.-]*){1,3})\s*$/u;
const TITLE_CONTEXT_STOP = new Set([
  "part",
  "chapter",
  "episode",
  "season",
  "volume",
  "vol",
  "book",
  "the",
  "of",
  "and",
  "a",
  "an",
  "el",
  "la",
  "los",
  "las",
  "de",
  "del",
]);
const ARTICLES = new Set(["the", "a", "an", "el", "la", "los", "las", "un", "una"]);

export type ParsedFilmQuery = {
  base: string;
  year?: number;
  director?: string;
  platform?: string;
};

function plausibleYear(value: number) {
  return Number.isInteger(value) && value >= 1870 && value <= new Date().getUTCFullYear();
}

function trimPunctuation(value: string) {
  return value
    .replace(/\s+/g, " ")
    .replace(/^[\s,;:.!?¡¿"'“”‘’\-]+|[\s,;:.!?¡¿"'“”‘’\-]+$/g, "")
    .trim();
}

// Parse title-bearing query context without guessing facts: release year,
// director cue and streaming platform are extracted, while the remaining title
// text is preserved exactly. No title-specific exceptions are used.
export function parseFilmQuery(raw: string): ParsedFilmQuery {
  let value = raw.trim().replace(/\s+/g, " ");
  let platform: string | undefined;
  const platformMatch = value.match(platformPattern);
  if (platformMatch?.index !== undefined) {
    const key = platformMatch[1].toLowerCase().replace(/\s+/g, " ");
    platform = PLATFORMS.find(([name]) => name === key)?.[1] ?? platformMatch[1];
    value = (
      value.slice(0, platformMatch.index) +
      " " +
      value.slice(platformMatch.index + platformMatch[0].length)
    )
      .replace(/\s+/g, " ")
      .trim();
  }
  let director: string | undefined;
  const cueMatch = value.match(directorCue) ?? value.match(byCue);
  if (cueMatch?.index !== undefined) {
    director = trimPunctuation(cueMatch[1]);
    value = value.slice(0, cueMatch.index).trim();
  }
  let year: number | undefined;
  const parenthesized = value.match(/[\(\[]\s*((?:18|19|20)\d{2})\s*[\)\]]/);
  if (parenthesized?.index !== undefined) {
    const candidate = Number(parenthesized[1]);
    const without = trimPunctuation(
      (value.slice(0, parenthesized.index) + " " + value.slice(parenthesized.index + parenthesized[0].length))
        .replace(/\s+/g, " "),
    );
    if (plausibleYear(candidate) && without) {
      year = candidate;
      value = without;
    }
  }
  if (year === undefined) {
    const contextual = value.match(/\s+(?:del?|a[nñ]o|year|from|in)\s+((?:18|19|20)\d{2})\s*$/iu);
    if (contextual?.index !== undefined) {
      const candidate = Number(contextual[1]);
      const base = trimPunctuation(value.slice(0, contextual.index));
      if (plausibleYear(candidate) && base) {
        year = candidate;
        value = base;
      }
    }
  }
  if (year === undefined) {
    const trailing = value.match(/^(.*\S)\s+((?:18|19|20)\d{2})\s*$/);
    if (trailing) {
      const candidate = Number(trailing[2]);
      const base = trimPunctuation(trailing[1]);
      if (plausibleYear(candidate) && base) {
        year = candidate;
        value = base;
      }
    }
  }
  value = trimPunctuation(value);
  return {
    base: value,
    ...(year !== undefined ? { year } : {}),
    ...(director ? { director } : {}),
    ...(platform ? { platform } : {}),
  };
}

function tokenize(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/['’`]/g, "")
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const repeated = (value: string) => value.length > 1 && value.at(-1) === value.at(-2);
const collapse = (value: string) => (repeated(value) ? value.slice(0, -1) : value);

function tokenSimilar(left: string, right: string) {
  if (left === right) return true;
  if (Math.min(left.length, right.length) < 3 || left[0] !== right[0]) return false;
  return distance(left, right) <= Math.max(1, Math.floor(Math.max(left.length, right.length) * 0.22));
}

function partialTitleMatch(query: string[], candidate: string[]) {
  if (query.length < 2 || candidate.length <= query.length) return false;
  if (candidate.length - query.length > 3) return false;
  let at = 0;
  const matched: number[] = [];
  for (const word of query) {
    while (at < candidate.length && !tokenSimilar(word, candidate[at])) at++;
    if (at >= candidate.length) return false;
    matched.push(at);
    at++;
  }
  if (!candidate.slice(0, matched[0]).every((word) => ARTICLES.has(word))) return false;
  return matched.at(-1) === candidate.length - 1;
}

// A user may omit middle words ("Good Luck Don't Die" for "Good Luck, Have
// Fun, Don't Die"), split a compact title, repeat a final letter or mistype it.
// Extra candidate words are only accepted before the first word (articles) or
// between the user's words, so a shorter request never silently absorbs a
// different suffix/subtitle/sequel.
export function matchFilmTitle(
  query: string,
  title: Title,
): "exact" | "fuzzy" | "partial" | undefined {
  const needle = normalize(query);
  if (!needle) return;
  const words = tokenize(query);
  let best: "exact" | "fuzzy" | "partial" | undefined;
  const rank = { partial: 1, fuzzy: 2, exact: 3 } as const;
  const consider = (kind: "exact" | "fuzzy" | "partial") => {
    if (!best || rank[kind] > rank[best]) best = kind;
  };
  for (const name of [title.name, ...title.aliases]) {
    const candidate = normalize(name);
    if (!candidate) continue;
    if (candidate === needle || collapse(candidate) === collapse(needle)) return "exact";
    if (needle.length >= 3 && distance(needle, candidate) <= Math.floor(needle.length * 0.22))
      consider("fuzzy");
    if (partialTitleMatch(words, tokenize(name))) consider("partial");
  }
  return best;
}

// Compact natural spellings can omit a word break and one repeated final letter
// ("raygun" for Ray Gunn). Keep lookup variants small and stop at the first term
// that yields a credible film match so public requests stay bounded.
function variants(query: string): string[] {
  const terms = [query];
  if (!/^[\p{L}\p{N}]{5,24}$/u.test(query)) return terms;
  const seen = new Set([query.toLowerCase()]);
  const add = (value: string) => {
    const key = value.toLowerCase();
    if (terms.length < 6 && !seen.has(key)) {
      seen.add(key);
      terms.push(value);
    }
  };
  const chars = Array.from(query);
  const last = chars.at(-1)?.toLowerCase();
  const previous = chars.at(-2)?.toLowerCase();
  if (chars.length > 2 && last === previous) add(query.slice(0, -1));
  const positions = Array.from({ length: chars.length - 1 }, (_, i) => i + 1).sort(
    (a, b) => Math.abs(a - chars.length / 2) - Math.abs(b - chars.length / 2) || a - b,
  );
  for (const p of positions) add(`${query.slice(0, p)} ${query.slice(p)}`);
  return terms;
}

// Bounded fallback for unquoted trailing context ("raygun Brad Bird Netflix").
// Only multi-word capitalized suffixes are considered, and only when what
// remains still looks like a title (never a bare article or sequel connector).
function trailingPrefixes(base: string): { prefix: string; suffix: string }[] {
  const words = base.trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return [];
  const found: { prefix: string; suffix: string }[] = [];
  for (let drop = 2; drop <= 3 && drop < words.length; drop++) {
    const suffixWords = words.slice(-drop);
    const remaining = words.slice(0, -drop);
    if (
      !suffixWords.every((word) => /^\p{Lu}[\p{L}'’.-]*$/u.test(word)) ||
      suffixWords.some((word) =>
        TITLE_CONTEXT_STOP.has(word.toLowerCase().replace(/[^\p{L}]/gu, "")),
      )
    )
      continue;
    if (remaining.every((word) => ARTICLES.has(word.toLowerCase()))) continue;
    if (remaining.length === 1 && !/^\p{Ll}/u.test(remaining[0])) continue;
    found.push({ prefix: remaining.join(" "), suffix: suffixWords.join(" ") });
  }
  return found;
}

function localQuery(query: string) {
  return query
    .replace(/^(?:please )?(?:download|get|find|fetch|add)\s+(?:the )?/i, "")
    .replace(
      /\b(?:the )?(?:comic(?: ?book)?|manga|anime movie|movie|anime|tv show|(?:19|20)\d{2})\b/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function resolverMatches(value: string, title: Title) {
  const needle = normalize(value);
  if (!needle) return true;
  const limit = Math.floor(needle.length * 0.22);
  return [title.name, ...title.aliases].some(
    (name) => distance(needle, normalize(name)) <= limit,
  );
}

function personMatches(label: string, hint: string) {
  const left = normalize(hint);
  const right = normalize(label);
  if (!left || !right) return false;
  if (left === right || right.includes(left) || left.includes(right)) return true;
  if (Math.min(left.length, right.length) < 4) return false;
  return (
    distance(left, right) <=
    Math.max(1, Math.floor(Math.max(left.length, right.length) * 0.22))
  );
}

// Public entity search is only a shortlist. Require film type and a release date on the same item.
export class FilmMetadata implements MetadataProvider {
  constructor(private http: typeof fetch = fetch) {}
  private async api(params: Record<string, string>) {
    const url =
      "https://www.wikidata.org/w/api.php?" +
      new URLSearchParams({ format: "json", language: "en", ...params });
    const r = await this.http(url, {
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "User-Agent": "PersonalMediaManager/1.0 (private Windows media catalogue; manual film search)",
      },
    });
    const data = JSON.parse((await bounded(r, 6 * 1024 * 1024)).toString());
    if (data?.error) throw Error("PROVIDER_HTTP");
    return data;
  }
  private async directorLabels(ids: string[], cache: Map<string, string>) {
    const missing = [...new Set(ids)].filter((key) => !cache.has(key));
    for (let i = 0; i < missing.length; i += 12) {
      const batch = missing.slice(i, i + 12);
      const articles = await this.api({
        action: "wbgetentities",
        ids: batch.join("|"),
        languages: "en|mul",
        props: "labels",
      });
      const rows = z.record(z.string(), z.unknown()).parse(articles.entities);
      for (const key of batch) {
        const parsed = labelEntity.safeParse(rows[key]);
        const label = parsed.success
          ? (parsed.data.labels.en?.value ?? parsed.data.labels.mul?.value)
          : undefined;
        cache.set(key, label ?? "");
      }
    }
  }
  private async retrieve(
    term: string,
    year: number | undefined,
    hints: { director?: string },
    cache: Map<string, string>,
  ): Promise<Title[]> {
    const result = await this.api({ action: "wbsearchentities", limit: "24", search: term });
    const keys = [
      ...new Set(
        z
          .array(z.object({ id }))
          .max(24)
          .parse(result.search)
          .map((r) => r.id),
      ),
    ];
    if (!keys.length) return [];
    const rows: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += 12) {
      const batch = keys.slice(i, i + 12);
      const articles = await this.api({
        action: "wbgetentities",
        ids: batch.join("|"),
        languages: "en|mul",
        props: "labels|aliases|claims",
      });
      Object.assign(rows, z.record(z.string(), z.unknown()).parse(articles.entities));
    }
    const films: {
      key: string;
      name: string;
      release: number;
      aliases: string[];
      directors: string[];
    }[] = [];
    for (const key of keys) {
      const parsed = entity.safeParse(rows[key]);
      if (!parsed.success || parsed.data.id !== key) continue;
      const { claims, labels, aliases } = parsed.data;
      if (
        !claims.P31.some(
          (c) => c.rank !== "deprecated" && filmTypes.has(c.mainsnak.datavalue?.value.id ?? ""),
        )
      )
        continue;
      const dates = claims.P577.flatMap((c) => {
        const value = c.mainsnak.datavalue?.value;
        if (c.rank === "deprecated" || !value?.time || !value.precision || value.precision < 9)
          return [];
        const y = Number(value.time.match(/^\+(\d{4})-/)?.[1]);
        return y >= 1870 && y <= new Date().getUTCFullYear() ? [y] : [];
      });
      if (!dates.length) continue;
      const release = Math.min(...dates);
      if (year !== undefined && release !== year) continue;
      // Identity comes from the hydrated label only (en preferred, then mul),
      // never from the search API's matched alias.
      const name = labels.en?.value ?? labels.mul?.value;
      if (!name) continue;
      const other = (aliases?.en ?? []).flatMap((a) => {
        const row = text.safeParse(a);
        return row.success && row.data.value !== name ? [row.data.value] : [];
      });
      const directors = [...(claims.P57 ?? []), ...(claims.P161 ?? [])].flatMap((c) => {
        const value = c.mainsnak.datavalue?.value;
        return c.rank !== "deprecated" && value?.id ? [value.id] : [];
      });
      films.push({ key, name, release, aliases: other, directors });
    }
    const directors = new Map<string, string[]>();
    if (hints.director) {
      await this.directorLabels(
        films.flatMap((film) => film.directors),
        cache,
      );
      for (const film of films)
        directors.set(
          film.key,
          film.directors.map((key) => cache.get(key) ?? "").filter(Boolean),
        );
    }
    let selected = films;
    if (hints.director) {
      const annotated = films.filter((film) => (directors.get(film.key)?.length ?? 0) > 0);
      if (annotated.length) {
        selected = annotated.filter((film) =>
          (directors.get(film.key) ?? []).some((label) =>
            personMatches(label, hints.director ?? ""),
          ),
        );
      }
    }
    return selected.map((film) => ({
      id: `wikidata:${film.key}`,
      kind: "movie",
      name: film.name,
      year: film.release,
      aliases: [...new Set(film.aliases)].slice(0, 8),
    }));
  }
  async search(query: string): Promise<Title[]> {
    if (!query.trim() || query.length > 120) throw Error("INVALID_QUERY");
    const parsed = parseFilmQuery(query.trim());
    const base = parsed.base;
    if (!base) return [];
    const cache = new Map<string, string>();
    const titles: Title[] = [];
    const seen = new Map<string, Title>();
    const credible = new Set<string>();
    const add = (found: Title[], basis: string) => {
      for (const title of found) {
        if (!seen.has(title.id)) {
          seen.set(title.id, title);
          titles.push(title);
        }
        if (matchFilmTitle(basis, title)) credible.add(title.id);
      }
    };
    const run = async (
      basis: string,
      terms: string[],
      hints: { director?: string },
    ): Promise<boolean> => {
      for (const term of terms) {
        const found = await this.retrieve(term, parsed.year, hints, cache);
        add(found, basis);
        if (found.some((title) => matchFilmTitle(basis, title))) return true;
      }
      return false;
    };
    const clues: { director?: string } = parsed.director
      ? { director: parsed.director }
      : {};
    let matched = await run(base, variants(base).slice(0, 6), clues);
    if (!matched) {
      for (const { prefix, suffix } of trailingPrefixes(base)) {
        const hints = clues.director ? clues : { director: suffix };
        if (await run(prefix, variants(prefix).slice(0, 4), hints)) {
          matched = true;
          break;
        }
      }
    }
    const alias = localQuery(query.trim());
    if (alias) {
      for (const title of titles) {
        if (!credible.has(title.id) || resolverMatches(alias, title)) continue;
        const next = title.aliases.filter((value) => normalize(value) !== normalize(alias));
        if (next.length >= 8) next[7] = alias;
        else next.push(alias);
        title.aliases = next;
      }
    }
    return titles;
  }
}
