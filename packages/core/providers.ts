import sharp from "sharp";
import { z } from "zod";
import { searchManga, searchMetron } from "./book-catalog";
import { imageFormat } from "./books";
import type { Title } from "./catalog";
import type { State } from "./state";
import { digest } from "./state";
import type { Storage } from "./storage";
export interface MetadataProvider {
  search(query: string): Promise<Title[]>;
}
export interface EditorialProvider {
  lookup(
    id: string,
  ): Promise<{ source: string; link: string; rating?: number; review?: string; award?: string }[]>;
}
const record = z.record(z.string(), z.unknown());
export async function bounded(response: Response, max: number) {
  if (!response.ok) throw Error(response.status === 429 ? "RATE_LIMIT" : "PROVIDER_HTTP");
  const reader = response.body?.getReader();
  if (!reader || Number(response.headers.get("content-length")) > max) throw Error("SIZE_LIMIT");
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
  return Buffer.concat(chunks);
}
export class Metadata implements MetadataProvider {
  constructor(
    private name: string,
    private http: typeof fetch = fetch,
  ) {}
  async search(query: string) {
    if (query.length > 150 || !query.trim()) throw Error("INVALID_QUERY");
    if (this.name === "mangabaka") return searchManga(query, this.http);
    if (this.name === "metron") return searchMetron(query, this.http);
    const q = encodeURIComponent(query);
    const headers: Record<string, string> = { Accept: "application/json" };
    let url: string;
    switch (this.name) {
      case "tmdb":
        if (!process.env.TMDB_TOKEN) throw Error("TMDB_CONFIG");
        headers.Authorization = "Bearer " + process.env.TMDB_TOKEN;
        url = "https://api.themoviedb.org/3/search/multi?include_adult=false&query=" + q;
        break;
      default:
        throw Error("UNKNOWN_PROVIDER");
    }
    const result = record.parse(
      JSON.parse(
        (
          await bounded(
            await this.http(url, { headers, redirect: "error", signal: AbortSignal.timeout(10000) }),
            4 * 1024 ** 2,
          )
        ).toString(),
      ),
    );
    const rows = z.array(record).parse(result.data ?? result.results);
    const items: Title[] = [];
    for (const row of rows.slice(0, 20)) {
      if (!Number.isSafeInteger(row.id)) continue;
      const id = this.name + ":" + row.id;
      const kind = row.media_type;
      const year = Number(String(row.first_air_date ?? row.release_date).slice(0, 4));
      const name = row.title ?? row.name;
      if ((kind !== "tv" && kind !== "movie") || !year || typeof name !== "string") continue;
      const artwork = [row.poster_path, row.backdrop_path]
        .filter((x) => typeof x === "string" && /^\/[\w.-]+$/.test(x))
        .map((x) => "https://image.tmdb.org/t/p/original" + x);
      items.push({
        id: kind === "tv" ? "tmdb-tv:" + row.id : id,
        year,
        kind,
        name,
        aliases: [row.original_name, row.original_title].filter(
          (x): x is string => typeof x === "string",
        ),
        artwork,
      });
    }
    return items;
  }
}
function mergeTitle(old: Title | undefined, item: Title): Title {
  // A refresh may omit release counts or completion flags. Keep every previously
  // validated field unless the provider supplies a defined replacement; never
  // invent counts or reset stored release progress, installed files or reading state.
  const merged: Record<string, unknown> = { ...(old ?? {}) };
  for (const [key, value] of Object.entries(item)) {
    if (value !== undefined) merged[key] = value;
  }
  merged.aliases = [...new Set([...(old?.aliases ?? []), ...(item.aliases ?? [])])];
  return merged as unknown as Title;
}
export async function enrich(state: State, source: MetadataProvider, query: string) {
  const items = await source.search(query);
  await state.tx(async (db) => {
    for (const item of items) {
      const old: Title | undefined = (await db.query("select data from titles where id=$1", [item.id]))
        .rows[0]?.data;
      if (old?.generated) throw Error("ID_CONFLICT");
      await state.put(db, mergeTitle(old, item));
    }
  });
  return items.map(({ id, name, year }) => ({ id, name, year }));
}
export async function artwork(storage: Storage, item: Title) {
  const paths: string[] = [];
  for (const [i, url] of (item.artwork ?? []).entries()) {
    const u = new URL(url);
    if (
      u.protocol !== "https:" ||
      !["image.tmdb.org", "images.mangabaka.dev"].includes(u.host) ||
      u.username ||
      u.password
    )
      throw Error("ARTWORK_ORIGIN");
    const input = await bounded(
      await fetch(u, { redirect: "error", signal: AbortSignal.timeout(15000) }),
      20 * 1024 ** 2,
    );
    imageFormat(input);
    const pic = sharp(input, { limitInputPixels: 32000000 });
    const format = (await pic.metadata()).format;
    if (!format || !["jpeg", "png", "webp"].includes(format)) throw Error("BAD_IMAGE");
    const image = await pic.jpeg({ quality: 95 }).toBuffer();
    paths.push(
      await storage.publish(
        ["Artwork", item.id.replace(":", "-")],
        (i ? "background-" : "cover-") + digest(image).slice(0, 12) + ".jpg",
        image,
      ),
    );
  }
  return paths;
}
