import test from "node:test";
import assert from "node:assert/strict";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { Requests } from "../packages/core/requests";
import { Releases, recordProgress, readingList } from "../packages/core/releases";
import { Pipeline } from "../packages/core/worker";
import { Acquisition } from "../packages/core/acquire";
import { Searches } from "../packages/core/search";
import { manifest } from "../packages/core/grants";
import { bind } from "../packages/core/intake";
test("English volume covers multiple requested chapters, single publication, progress survives quality change", async () => {
  const parent = new State(),
    storage = new Storage();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  const p = new Pipeline(state);
  try {
    await state.migrate();
    const title = {
      ...catalog[1],
      id: "proof",
      name: "Proof Pages",
      generated: false,
      finished: true,
      publication: { through: 8, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const feed = new Releases(state);
    const volume = {
      volume: 1,
      format: "volume",
      start: 1,
      end: 4,
      id: "en1",
      quality: 80,
      language: "en",
      released: "2020-10-10",
    };
    await feed.importFeed([
      { title: title.id, editions: [volume, { ...volume, volume: 2, id: "en2", start: 5, end: 8 }] },
    ]);
    const r = new Requests(state);
    assert.match((await r.handle("local", "a", "Download Proof Pages sample")).text, /1–4/);
    await r.handle("local", "b", "yes");
    const { id } = (await state.pool.query("select id from assets where unit=1")).rows[0];
    const book = await generateBook({ ...catalog[1], name: title.name }, 1);
    const filename = "proof-" + digest(book) + ".cbz";
    await storage.publish(["Downloads", "Complete"], filename, book);
    await bind(state, storage, id, filename, digest(book), "volume-en1");
    await p.process(id);
    await p.deliver();
    assert.equal((await state.pool.query("select * from assets where state='available'")).rowCount, 4);
    assert.equal((await state.pool.query("select * from sources")).rowCount, 1);
    await recordProgress(state, id, 2, false);
    await feed.importFeed([{ title: title.id, editions: [{ ...volume, id: "en1-hq", quality: 97 }] }]);
    const rows = await readingList(state, title.id);
    assert.equal(rows[0].id, "en1-hq");
    assert.equal(rows[0].position, 2);
    assert.equal(rows[0].installed_edition, "en1");
    assert.equal(rows[2].installed_edition, "en1");
    assert.equal(rows[2].upgrade_available, true);
    assert.equal(rows[4].installed_edition, null);
    await r.handle("local", "c", "continue");
    await r.handle("local", "d", "yes");
    assert.equal((await state.pool.query("select * from assets")).rowCount, 8);
    assert.equal((await state.pool.query("select * from notices")).rowCount, 1);
  } finally {
    await p.close();
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
test("opted-in AniList updates request only new episodes for the exact series, never a sequel", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  try {
    await s.migrate();
    const id = "anilist:12345";
    const requests = new Requests(s);
    const ask = async (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    await s.tx((db) =>
      s.put(db, {
        id,
        name: "Starlit Buoy",
        year: 2026,
        aliases: [],
        kind: "anime",
        related: [{ id: "anilist:23456", type: "SEQUEL" }],
        seasons: [{ released: 4, total: 12 }],
      }),
    );
    let calls = 0;
    let response = {
      id: 12345,
      startDate: { year: 2026 },
      format: "TV",
      status: "RELEASING",
      episodes: 12,
      nextAiringEpisode: { episode: 6 },
    };
    const feed = new Releases(s, async (_uri, init) => {
      calls++;
      assert.deepEqual(JSON.parse(String(init?.body)).variables.ids, [12345]);
      return Response.json({ data: { Page: { media: [response] } } });
    });
    const overdue = async () => {
      await s.pool.query("update follows set checked=now()-interval '2 hours'");
      await s.pool.query("update release_checks set checked=now()-interval '2 hours'");
    };
    const units = async () =>
      (await s.pool.query("select unit from assets order by unit")).rows.map((x) => x.unit);
    await ask("Download Starlit Buoy");
    assert.ok((await ask("yes")).request);
    await feed.checkAnime();
    assert.equal(calls, 0);
    assert.deepEqual(await units(), [1, 2, 3, 4]);
    await ask("continue");
    assert.match((await ask("yes")).text, /Monitoring enabled/);
    await overdue();
    await feed.checkAnime();
    await feed.checkAnime();
    assert.equal(calls, 1);
    await requests.reconcile();
    assert.deepEqual(await units(), [1, 2, 3, 4, 5]);
    assert.equal((await s.pool.query("select request from searches where enabled")).rowCount, 0);
    for (const bad of [
      { id: 23456 },
      { startDate: { year: 2025 } },
      { nextAiringEpisode: { episode: 3 } },
      { format: "MOVIE" },
    ]) {
      response = {
        ...response,
        id: 12345,
        startDate: { year: 2026 },
        format: "TV",
        nextAiringEpisode: { episode: 10 },
        ...bad,
      };
      await overdue();
      await feed.checkAnime();
      await requests.reconcile();
      assert.deepEqual(await units(), [1, 2, 3, 4, 5]);
      assert.equal(
        (await s.pool.query("select data from titles where id=$1", [id])).rows[0].data.seasons[0]
          .released,
        5,
      );
    }
    await ask("Stop following this series");
    const prior = calls;
    await overdue();
    await feed.checkAnime();
    assert.equal(calls, prior);
    assert.equal((await s.pool.query("select count(*) from requests")).rows[0].count, "2");
  } finally {
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
test("TMDB chat hydrates the pilot season and fetches the next season only on request", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  const token = process.env.TMDB_TOKEN;
  process.env.TMDB_TOKEN = "test";
  try {
    await s.migrate();
    const fetched: number[] = [];
    const service = new Releases(s, async (url) => {
      const season = Number(String(url).split("/").at(-1));
      fetched.push(season);
      const episodes = Array.from({ length: season === 1 ? 9 : 6 }, (_, i) => ({
        show_id: 42,
        season_number: season,
        episode_number: i + 1,
        air_date: season > 1 && i > 1 ? "2090-04-05" : "2020-03-03",
      }));
      return Response.json({ season_number: season === 3 ? 4 : season, episodes });
    });
    const r = new Requests(
      s,
      () => ({
        search: async () => [
          { id: "tmdb-tv:42", name: "Signal Array", kind: "tv", year: 2020, aliases: [] },
        ],
      }),
      service,
    );
    const ask = (text: string, mid: string = crypto.randomUUID()) => r.handle("local", mid, text);
    const offer = await ask("/lookup tmdb Signal Array", "initial");
    assert.match(offer.text, /S1 #1–5/);
    assert.deepEqual(await ask("/lookup tmdb Signal Array", "initial"), offer);
    assert.deepEqual(fetched, [1]);
    assert.ok((await ask("yes")).request);
    assert.deepEqual(fetched, [1]);
    const next = await ask("Download the next season", "next");
    assert.match(next.text, /S2 #1–2/);
    assert.equal((await s.pool.query("select * from requests where season=2")).rowCount, 0);
    assert.ok((await ask("yes")).request);
    assert.deepEqual(await ask("Download the next season", "next"), next);
    assert.deepEqual(fetched, [1, 2]);
    assert.match((await ask("next season")).text, /No matching/);
    assert.deepEqual(fetched, [1, 2, 3]);
    assert.equal((await s.pool.query("select * from requests where season=3")).rowCount, 0);
  } finally {
    if (token === undefined) delete process.env.TMDB_TOKEN;
    else process.env.TMDB_TOKEN = token;
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
test("an indivisible English manga volume needs per-request pack permission before any mirror request", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const s = new State(schema),
    storage = new (class extends Storage {
      override async dir(parts: string[], create = false) {
        // Give each run a fresh staging directory without changing the shared published paths.
        return parts.join("/") === "Downloads/Incomplete"
          ? super.dir([...parts, schema], true)
          : super.dir(parts, create);
      }
    })(),
    pipeline = new Pipeline(s);
  try {
    await s.migrate();
    const title = { ...catalog[1], id: "test-manga-volume", name: "Tide Ledger", generated: false };
    await s.tx((db) => s.put(db, title));
    await new Releases(s).importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "one-en",
            format: "volume",
            language: "en",
            volume: 1,
            quality: 88,
            released: "2026-01-01",
            start: 1,
            end: 3,
          },
        ],
      },
    ]);
    const bytes = await generateBook({ ...catalog[1], name: title.name }, 1);
    const entries = manifest([
      {
        title: title.id,
        kind: "manga",
        year: title.year,
        season: 1,
        unit: 1,
        issuer: "Test imprint",
        name: "Tide Ledger volume 1",
        authorized: true,
        bytes: bytes.length,
        sha256: digest(bytes),
        via: { type: "pixeldrain", ids: ["dead1", "live1"] },
        sidecar: "volume-one-en",
      },
    ]);
    const calls: string[] = [];
    const transport = new Acquisition(s, storage, undefined, async (url) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path.includes("dead1")) return new Response("", { status: 404 });
      if (path.endsWith("/info")) return Response.json({ name: "Tide Ledger.cbz", size: bytes.length });
      return new Response(new Uint8Array(bytes));
    });
    const engine = new Searches(s, transport, undefined, async () => entries);
    const r = new Requests(s);
    const ask = async (msg: string, actor = "local") => r.handle(actor, crypto.randomUUID(), msg);
    await ask("Download Tide Ledger chapter 2");
    const id = (await ask("yes")).request;
    assert.ok(id);
    await ask("Download Tide Ledger chapter 1", "other");
    assert.ok((await ask("yes", "other")).request);
    await engine.run(id);
    const key = (await s.pool.query("select key from discoveries where request=$1", [id])).rows[0].key;
    const args = id + " " + key;
    const results = (await ask("/results " + id)).text;
    assert.match(results, /chapters 1–3/);
    assert.ok(results.includes(bytes.length + " bytes"));
    await ask("/trust " + args);
    await ask("/acquire " + id);
    await engine.run(id);
    assert.deepEqual(calls, []);
    assert.match((await ask("/pack " + args, "other")).text, /unique/);
    await engine.run(id);
    assert.deepEqual(calls, []);
    await ask("/pack " + args);
    await engine.run(id);
    assert.deepEqual(calls, ["/api/file/dead1/info", "/api/file/live1/info", "/api/file/live1"]);
    const assets = (await s.pool.query("select id,state from assets order by unit")).rows;
    assert.deepEqual(
      assets.map((a) => a.state),
      ["covered", "queued", "covered"],
    );
    assert.deepEqual(
      (await s.pool.query("select requested from follows where actor='local'")).rows[0].requested,
      [2],
    );
    await pipeline.process(assets[1].id);
    await pipeline.deliver();
    assert.equal((await s.pool.query("select * from assets where state='available'")).rowCount, 3);
    assert.equal((await s.pool.query("select * from sources")).rowCount, 1);
    const list = await readingList(s, title.id);
    assert.ok(list.every((row) => row.installed_edition === "one-en" && !row.upgrade_available));
    await ask("Download Tide Ledger chapter 3");
    const later = (await ask("yes")).request;
    assert.ok(later);
    assert.equal((await s.pool.query("select * from searches where request=$1", [later])).rowCount, 0);
    assert.equal((await s.pool.query("select * from sources")).rowCount, 1);
  } finally {
    await pipeline.close();
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
