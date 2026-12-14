import { z } from "zod";
import { bounded, type MetadataProvider } from "./providers";
import type { Title } from "./catalog";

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
  labels: z.object({ en: text }),
  aliases: z.object({ en: z.array(z.unknown()).optional() }).optional(),
  claims: z.object({ P31: z.array(statement), P577: z.array(statement) }),
});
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
  async search(query: string): Promise<Title[]> {
    if (!query.trim() || query.length > 120) throw Error("INVALID_QUERY");
    const result = await this.api({ action: "wbsearchentities", limit: "8", search: query.trim() });
    const keys = [
      ...new Set(
        z
          .array(z.object({ id }))
          .max(8)
          .parse(result.search)
          .map((r) => r.id),
      ),
    ];
    if (!keys.length) return [];
    const articles = await this.api({
      action: "wbgetentities",
      ids: keys.join("|"),
      languages: "en",
      props: "labels|aliases|claims",
    });
    const rows = z.record(z.string(), z.unknown()).parse(articles.entities);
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
      const name = labels.en.value;
      const other = (aliases?.en ?? []).flatMap((a) => {
        const row = text.safeParse(a);
        return row.success && row.data.value !== name ? [row.data.value] : [];
      });
      titles.push({
        id: "wikidata:" + key,
        kind: "movie",
        name,
        year: Math.min(...dates),
        aliases: [...new Set(other)].slice(0, 8),
      });
    }
    return titles;
  }
}
