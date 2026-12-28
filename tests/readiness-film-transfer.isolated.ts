import assert from "node:assert/strict";
import test from "node:test";
import { Discovery } from "../packages/core/discovery";
import { manifest } from "../packages/core/grants";
import { Requests } from "../packages/core/requests";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { State } from "../packages/core/state";
import { control } from "../packages/core/controls";
import type { Title } from "../packages/core/catalog";

const globals = globalThis as typeof globalThis & {
  __READINESS_ISOLATION_ACTIVE__?: boolean;
  __READINESS_PG_PORT__?: number;
};
assert.equal(globals.__READINESS_ISOLATION_ACTIVE__, true);
assert.ok(Number.isSafeInteger(globals.__READINESS_PG_PORT__));
assert.ok(globals.__READINESS_PG_PORT__! >= 20000 && globals.__READINESS_PG_PORT__! <= 65535);

test("film transfer requires owner approval and maps only the synthetic authorized grant", async () => {
  const real = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await real.pool.query("create schema " + schema);
  const state = new State(schema);
  const actor = "local";
  const title: Title = {
    id: "tmdb:readiness-glass-meridian-2026",
    name: "Glass Meridian",
    year: 2026,
    kind: "movie",
    aliases: [],
    released: 2026,
  };
  const grant = manifest([
    {
      title: title.id,
      kind: "movie",
      year: 2026,
      season: 1,
      unit: 1,
      name: "Glass Meridian 2026 1080p WEB-DL",
      authorized: true,
      issuer: "Synthetic Studio",
      bytes: 123456789,
      sha256: "e".repeat(64),
      via: {
        type: "torrent",
        hash: "a".repeat(40),
        index: 0,
        path: "Glass Meridian 2026 1080p WEB-DL.mkv",
      },
    },
  ]);
  const priorKey = process.env.PROWLARR_KEY;
  process.env.PROWLARR_KEY = "synthetic-1337x";
  const callbacks: string[] = [];
  const callbackErrors: string[] = [];
  const discovery = new Discovery(state, async (input) => {
    try {
      const url = new URL(String(input));
      callbacks.push(url.toString());
      if (url.hostname === "archive.org")
        return new Response(JSON.stringify({ response: { docs: [] } }), { status: 200 });
      if (url.hostname === "127.0.0.1" && url.port === "9696" && url.pathname === "/api/v1/indexer")
        return new Response(
          JSON.stringify([{ id: 7, name: "1337x", enable: true, protocol: "torrent" }]),
          { status: 200 },
        );
      if (url.hostname === "127.0.0.1" && url.port === "9696" && url.pathname === "/api/v1/search") {
        assert.equal(url.searchParams.get("indexerIds"), "7");
        return new Response(
          JSON.stringify([
            {
              indexerId: 7,
              protocol: "torrent",
              infoHash: "a".repeat(40),
              title: grant[0].name,
              size: grant[0].bytes,
              seeders: 12,
              guid: "synthetic-film",
            },
          ]),
          { status: 200 },
        );
      }
      throw Error("UNEXPECTED_SYNTHETIC_HTTP " + url.origin + url.pathname);
    } catch (error) {
      callbackErrors.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
  });
  const jobs: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      jobs.push(job);
      return "pending";
    },
    stop: async () => {},
  };
  try {
    await state.migrate();
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    assert.match(
      (await requests.handle(actor, "film-1", "download Glass Meridian 2026")).text,
      /Glass Meridian/i,
    );
    const confirmed = await requests.handle(actor, "film-2", "yes");
    assert.ok(confirmed.request);
    const searches = new Searches(state, transport, discovery, async () => grant);
    await searches.run(confirmed.request!);
    assert.equal(jobs.length, 0);
    assert.equal(callbackErrors.length, 0);
    assert.ok(callbacks.some((url) => url.includes("/api/v1/search")));
    const rows = (
      await state.pool.query(
        "select key from discoveries where request=$1 and release->>'grant' is not null and release->>'infoHash'=$2",
        [confirmed.request, "a".repeat(40)],
      )
    ).rows;
    assert.equal(rows.length, 1);
    const key = rows[0].key as string;
    const wrongActor = await state.tx((db) =>
      control(db, "intruder", `/approve ${confirmed.request} ${key}`),
    );
    assert.match(wrongActor, /not yours|not found|incompatible|request/i);
    const afterIntruder = (
      await state.pool.query("select accepted from discoveries where request=$1 and key=$2", [
        confirmed.request,
        key,
      ])
    ).rows[0];
    assert.equal(afterIntruder.accepted, false);
    assert.equal(jobs.length, 0);
    const approved = await state.tx((db) => control(db, actor, `/approve ${confirmed.request} ${key}`));
    assert.match(approved, /Approved/i);
    assert.equal(jobs.length, 0);
    await searches.run(confirmed.request!);
    const afterApprovalRun = (
      await state.pool.query(
        "select s.enabled,d.accepted from searches s join discoveries d on d.request=s.request where s.request=$1 and d.key=$2",
        [confirmed.request, key],
      )
    ).rows[0];
    assert.equal(afterApprovalRun.enabled, false);
    assert.equal(afterApprovalRun.accepted, true);
    assert.equal(jobs.length, 0);
    const acquire = await state.tx((db) => control(db, actor, `/acquire ${confirmed.request}`));
    assert.match(acquire, /enabled/i);
    await searches.run(confirmed.request!);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].request, confirmed.request);
    assert.deepEqual(jobs[0].rule, grant[0]);
    const selected = (
      await state.pool.query("select release from discoveries where request=$1 and key=$2", [
        confirmed.request,
        key,
      ])
    ).rows[0].release;
    assert.equal(selected.seeds, 12);
    assert.deepEqual(callbackErrors, []);
  } finally {
    if (priorKey === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = priorKey;
    await state.close();
    await real.pool.query("drop schema " + schema + " cascade");
    await real.close();
  }
});
