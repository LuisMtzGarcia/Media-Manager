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
  claims: z.object({ P31: z.array(statement), P577: z.array(statement) }),
});

// A trailing release year disambiguates the search: "Dune 2021" and "Dune (2021)"
// both strip to "Dune" and pin 2021. Only a plausible past release year is treated
// as a filter; titles that merely end in a number ("Blade Runner 2049", "1917")
// keep their full text so the film itself can still be found.
function splitYear(query: string): { base: string; year?: number } {
  const now = new Date().getUTCFullYear();
  const paren = query.match(/^(.*?)\s*\((\d{4})\)\s*$/);
  const bare = query.match(/^(.*?)\s+(\d{4})\s*$/);
  const match = paren ?? bare;
  if (!match) return { base: query };
  const year = Number(match[2]);
  const base = match[1].trim();
  if (year < 1870 || year > now || !base) return { base: query };
  return { base, year };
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
function similarTitle(query: string, title: Title) {
  const needle = normalize(query);
  if (!needle) return false;
  const repeated = (value: string) => value.length > 1 && value.at(-1) === value.at(-2);
  const collapse = (value: string) => (repeated(value) ? value.slice(0, -1) : value);
  return [title.name, ...title.aliases].some((name) => {
    const candidate = normalize(name);
    if (!candidate) return false;
    return (
      candidate === needle ||
      collapse(candidate) === collapse(needle) ||
      distance(needle, candidate) <= Math.floor(needle.length * 0.22)
    );
  });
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
  private async retrieve(term: string, year?: number): Promise<Title[]> {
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
    const titles: Title[] = [];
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
      titles.push({
        id: `wikidata:${key}`,
        kind: "movie",
        name,
        year: release,
        aliases: [...new Set(other)].slice(0, 8),
      });
    }
    return titles;
  }
  async search(query: string): Promise<Title[]> {
    if (!query.trim() || query.length > 120) throw Error("INVALID_QUERY");
    const { base, year } = splitYear(query.trim());
    const titles: Title[] = [];
    const seen = new Set<string>();
    for (const term of variants(base)) {
      const found = await this.retrieve(term, year);
      for (const title of found)
        if (!seen.has(title.id)) {
          seen.add(title.id);
          titles.push(title);
        }
      if (found.some((title) => similarTitle(base, title))) break;
    }
    return titles;
  }
}
