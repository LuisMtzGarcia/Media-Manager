import type { Title } from "./catalog";
import { bounded, type MetadataProvider } from "./providers";
import { z } from "zod";
const item = z.object({
  id: z.number().int().positive(),
  format: z.string().nullable(),
  status: z.string(),
  title: z.object({
    romaji: z.string().nullable(),
    english: z.string().nullable(),
    native: z.string().nullable(),
  }),
  startDate: z.object({ year: z.number().int().nullable() }),
  episodes: z.number().int().positive().max(10000).nullable(),
  nextAiringEpisode: z.object({ episode: z.number().int().positive() }).nullable(),
  relations: z.object({
    edges: z.array(z.object({ relationType: z.string(), node: z.object({ id: z.number().int() }) })),
  }),
});
export class AnimeMetadata implements MetadataProvider {
  constructor(private http: typeof fetch = fetch) {}
  async episodes(ids: string[]) {
    const numbers = [...new Set(ids)].map((id) => {
      if (!/^anilist:[1-9]\d{0,8}$/.test(id)) throw Error("BAD_SERIES");
      return Number(id.slice(8));
    });
    if (!numbers.length || numbers.length > 30) throw Error("INVALID_QUERY");
    const response = await this.http("https://graphql.anilist.co", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        query:
          "query($ids:[Int]){Page(page:1,perPage:30){media(id_in:$ids,type:ANIME,isAdult:false){id startDate{year} format status episodes nextAiringEpisode{episode}}}}",
        variables: { ids: numbers },
      }),
    });
    const page = JSON.parse((await bounded(response, 2 ** 20)).toString()).data?.Page?.media;
    if (!Array.isArray(page) || page.length > numbers.length) throw Error("BAD_SERIES");
    const result = new Map<
      string,
      { year: number; total?: number; released: number; finished: boolean }
    >();
    for (const raw of page) {
      const row = item.omit({ title: true, relations: true }).safeParse(raw);
      if (!row.success) continue;
      const { id, startDate, format, status, episodes, nextAiringEpisode } = row.data;
      if (!numbers.includes(id) || !startDate.year || !["TV", "TV_SHORT", "ONA"].includes(format ?? ""))
        continue;
      const finished = status === "FINISHED";
      const released = finished
        ? episodes
        : status === "RELEASING"
          ? (nextAiringEpisode?.episode ?? 1) - 1
          : 0;
      if (!released || released > 10000 || (episodes && released > episodes)) continue;
      const key = "anilist:" + id;
      if (result.has(key)) throw Error("BAD_SERIES");
      result.set(key, { year: startDate.year, total: episodes ?? undefined, released, finished });
    }
    return result;
  }
  async search(query: string): Promise<Title[]> {
    if (!query.trim() || query.length > 120) throw Error("INVALID_QUERY");
    const r = await this.http("https://graphql.anilist.co", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        query:
          "query($q:String!){Page(page:1,perPage:8){media(search:$q,type:ANIME,isAdult:false){id title{romaji english native} startDate{year} format status episodes nextAiringEpisode{episode} relations{edges{relationType node{id}}}}}}",
        variables: { q: query },
      }),
    });
    const rows = z
      .array(item)
      .parse(JSON.parse((await bounded(r, 2 ** 20)).toString()).data?.Page?.media);
    const out: Title[] = [];
    for (const row of rows) {
      const year = row.startDate.year,
        names = Object.values(row.title).filter((n): n is string => !!n && n.length < 120);
      const name = row.title.english || row.title.romaji;
      if (
        !year ||
        !name ||
        !["TV", "TV_SHORT", "ONA", "MOVIE"].includes(row.format ?? "") ||
        !["FINISHED", "RELEASING"].includes(row.status)
      )
        continue;
      const movie = row.format === "MOVIE",
        total = row.episodes ?? undefined;
      const released =
        row.status === "FINISHED"
          ? (total ?? 0)
          : Math.max(0, (row.nextAiringEpisode?.episode ?? 1) - 1);
      if (!movie && !released) continue;
      out.push({
        id: "anilist:" + row.id,
        kind: movie ? "animeMovie" : "anime",
        name,
        year,
        aliases: [...new Set(names)].filter((a) => a !== name),
        related: row.relations.edges
          .filter((e) => ["SEQUEL", "PREQUEL", "SIDE_STORY", "ALTERNATIVE"].includes(e.relationType))
          .map((e) => ({ id: "anilist:" + e.node.id, type: e.relationType })),
        ...(movie ? {} : { seasons: [{ total, released }] }),
      });
    }
    return out;
  }
}
