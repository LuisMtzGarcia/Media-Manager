import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { bookPath, generateBook } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Komga } from "../packages/core/komga";
import { offerFile } from "../packages/core/local-offers";
import type { Searches } from "../packages/core/search";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
import { Pipeline } from "../packages/core/worker";

const globals = globalThis as typeof globalThis & {
  __READINESS_ISOLATION_ACTIVE__?: boolean;
  __READINESS_PG_PORT__?: number;
  __READINESS_LIBRARY_ACTIVE__?: boolean;
};
assert.equal(globals.__READINESS_ISOLATION_ACTIVE__, true);
assert.ok(Number.isSafeInteger(globals.__READINESS_PG_PORT__));
assert.ok(globals.__READINESS_PG_PORT__! >= 20000 && globals.__READINESS_PG_PORT__! <= 65535);
assert.equal(process.env.AUDIT_LIBRARY, "komga");
assert.equal(globals.__READINESS_LIBRARY_ACTIVE__, true);

export async function setup() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  return { parent, schema, state };
}
export async function cleanup(
  parent: State,
  schema: string,
  state?: State,
  pipeline?: Pipeline,
) {
  await pipeline?.close();
  await state?.close();
  await parent.pool.query("drop schema if exists " + schema + " cascade");
  await parent.close();
}
export function createPipeline(state: State) {
  const storage = new Storage();
  const library = {
    verify: (filename: string, collection: string) =>
      new Komga(storage).verify(filename, collection),
  };
  return { pipeline: new Pipeline(state, library), storage };
}
const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function nyaaItem(id: number, title: string, hash: string, category = "3_1") {
  return (
    `<item><title>${xml(title)}</title>` +
    `<guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
    `<link>https://nyaa.si/download/${id}.torrent</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 -0000</pubDate>` +
    `<nyaa:infoHash>${hash}</nyaa:infoHash>` +
    `<nyaa:categoryId>${category}</nyaa:categoryId>` +
    `<nyaa:category>Literature - English-translated</nyaa:category>` +
    `<nyaa:size>45.2 MiB</nyaa:size><nyaa:seeders>12</nyaa:seeders>` +
    `<nyaa:leechers>1</nyaa:leechers><nyaa:downloads>90</nyaa:downloads></item>`
  );
}
export function nyaaFeed(
  items: Array<{ id: number; title: string; hash: string; category?: string }>,
) {
  return `<rss><channel><title>Nyaa - Home</title>${items
    .map((item) => nyaaItem(item.id, item.title, item.hash, item.category))
    .join("")}</channel></rss>`;
}
export function detailHtml(files: string[]) {
  return (
    '<div class="torrent-file-list"><ul>' +
    files.map((file) => `<li>${xml(file)}</li>`).join("") +
    "</ul></div>"
  );
}
export function comicFeed(titles: string[]) {
  return (
    "<rss><channel><title>GetComics</title>" +
    titles
      .map(
        (title, index) =>
          `<item><title>${xml(title)}</title>` +
          `<link>https://getcomics.org/dc/synthetic-${index + 1}/</link>` +
          `<pubDate>Sun, 21 Dec 2026 10:00:00 +0000</pubDate>` +
          `<dc:creator><![CDATA[Admin]]></dc:creator>` +
          `<description><![CDATA[<p>Size : 45 MB</p>]]></description></item>`,
      )
      .join("") +
    "</channel></rss>"
  );
}
export async function generatedBook(title: Title, unit: number) {
  return generateBook(
    { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
    unit,
  );
}
export async function offerLocal(
  state: State,
  storage: Storage,
  request: string,
  title: Title,
  unit: number,
  sidecar?: string,
  bookUnit = unit,
) {
  const bytes = await generatedBook(title, bookUnit);
  const leaf = digest(bytes) + ".cbz";
  await storage.publish(["Downloads", "Complete"], leaf, bytes);
  await offerFile(state, storage, request, unit, leaf, sidecar);
  return leaf;
}
export async function komgaBooks(storage: Storage, collection: string, title: Title) {
  const folder = bookPath(title, 1).parts[2];
  const series = await new Komga(storage).seriesFor(collection, folder);
  assert.ok(series, "missing Komga series " + folder);
  const auth =
    "Basic " +
    Buffer.from("manager@localhost.invalid:" + process.env.KOMGA_PASSWORD).toString("base64");
  const response = await fetch(
    "http://127.0.0.1:25601/api/v1/series/" + series.id + "/books?size=100",
    {
      method: "GET",
      headers: { Authorization: auth },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    },
  );
  assert.equal(response.status, 200);
  const data = (await response.json()) as {
    content: Array<{
      id: string;
      url: string;
      deleted: boolean;
      media: { status: string; pagesCount: number };
      metadata: { numberSort: number };
    }>;
  };
  const books = data.content.filter((book) => !book.deleted);
  return { series, books };
}
export async function runSearch(state: State, engine: Searches, request: string) {
  await state.pool.query("update searches set due=now() where request=$1", [request]);
  await engine.run(request);
}
export async function runUntilBound(
  state: State,
  engine: Searches,
  request: string,
  titleId: string,
) {
  for (let attempt = 0; attempt < 30; attempt++) {
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const bound = (
      await state.pool.query(
        "select a.id from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and s.state='bound' and a.state<>'available' order by a.unit limit 1",
        [titleId],
      )
    ).rows[0] as { id: string } | undefined;
    if (bound) return bound.id;
  }
  throw Error("NO_BOUND_ASSET");
}
export async function approveAndAcquire(state: State, request: string, keys: string[]) {
  for (const key of keys) {
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/approve ${request} ${key}`),
      /Approved/i,
    );
  }
  assert.match(
    await control(state.pool as unknown as PoolClient, "local", `/acquire ${request}`),
    /enabled/i,
  );
}
export function packQbit(
  packs: Array<{ hash: string; name: string; files: string[] }>,
  rawByFile: Map<string, Buffer>,
) {
  const torrents = new Map<
    string,
    {
      state: string;
      name: string;
      files: Array<{
        name: string;
        index: number;
        size: number;
        priority: number;
        progress: number;
      }>;
    }
  >();
  const starts: number[][] = [];
  const qb = {
    managed: async (_storage: Storage, hash: string) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      return {
        t: { state: torrent.state, hash, name: torrent.name },
        files: structuredClone(torrent.files),
      };
    },
    stage: async (_storage: Storage, magnet: string) => {
      const hash = magnet.match(/btih:([a-f0-9]{40})/)?.[1] as string;
      const pack = packs.find((entry) => entry.hash === hash);
      if (!pack) throw Error("UNKNOWN_PACK");
      torrents.set(hash, {
        state: "stoppedUP",
        name: pack.name,
        files: pack.files.map((name, index) => ({
          name,
          index,
          size: rawByFile.get(name)?.length ?? 10000 + index,
          priority: 0,
          progress: 0,
        })),
      });
    },
    start: async (_storage: Storage, hash: string, wanted: number[]) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      starts.push([...wanted]);
      for (const file of torrent.files) {
        file.priority = wanted.includes(file.index) ? 1 : 0;
        if (wanted.includes(file.index)) file.progress = 1;
      }
      torrent.state = "downloading";
    },
    stop: async (_storage: Storage, hash: string) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      if (!torrent.files.some((file) => file.priority === 1 && file.progress === 1))
        throw Error("STOP_BEFORE_COMPLETE");
      torrent.state = "stoppedUP";
    },
  } as unknown as QBittorrent;
  return { qb, starts };
}
