import test from "node:test";
import assert from "node:assert/strict";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { Requests } from "../packages/core/requests";
import { Releases, recordProgress, readingList } from "../packages/core/releases";
import { Pipeline } from "../packages/core/worker";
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
    const title = { ...catalog[1], id: "proof", name: "Proof Pages", generated: false };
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
    assert.match((await r.handle("local", "a", "Download Proof Pages")).text, /1–4/);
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
