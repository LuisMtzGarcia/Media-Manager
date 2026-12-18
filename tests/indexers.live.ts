import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { State } from "../packages/core/state";
import { Discovery } from "../packages/core/discovery";
import type { Title } from "../packages/core/catalog";

// Opt-in. Requires the private Prowlarr profile and FlareSolverr on loopback ports 9696 and 8191.

function prowlarrKey(existing: string | undefined) {
  const configured = (() => {
    try {
      const xml = readFileSync(".runtime/indexer/config.xml", "utf8");
      return xml.includes("<Port>9696</Port>")
        ? xml.match(/<ApiKey>([a-f0-9]{32})<\/ApiKey>/)?.[1]
        : undefined;
    } catch {
      return undefined;
    }
  })();
  return existing ?? configured;
}

async function withState(fn: (state: State) => Promise<void>) {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await fn(state);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
}

async function collect(state: State, data: Title, units: number[]) {
  const id = crypto.randomUUID();
  await state.tx(async (db) => {
    await db.query("insert into titles(id,data) values($1,$2)", [data.id, data]);
    await db.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
      [id, data.id, "{" + units.join(",") + "}"],
    );
    await db.query("insert into searches(request) values($1)", [id]);
  });
  return new Discovery(state).collect(id, { data, season: 1, units }, async () => true);
}

test("1337x through private Prowlarr resolves a movie torrent hash", { timeout: 180000 }, async () => {
  const old = process.env.PROWLARR_KEY;
  const key = prowlarrKey(old);
  if (!key) throw Error("PROWLARR_KEY missing");
  process.env.PROWLARR_KEY = key;
  try {
    await withState(async (state) => {
      const data: Title = {
        id: "film-1337x-test",
        name: "Big Buck Bunny",
        aliases: [],
        kind: "movie",
        year: 2008,
      };
      const result = await collect(state, data, [1]);
      const hits = result.hits.filter(
        (h) => h.provider === "prowlarr" && /^1337x$/i.test(h.origin ?? ""),
      );
      assert.ok(hits.length, result.notes.slice(-12).join(" | "));
      assert.ok(hits.some((h) => /^[a-f0-9]{40}$/.test(h.infoHash ?? "")));
      assert.doesNotMatch(JSON.stringify(result), new RegExp(key));
    });
  } finally {
    if (old === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = old;
  }
});

test("1337x TV search resolves an episodic torrent hash", { timeout: 240000 }, async () => {
  const old = process.env.PROWLARR_KEY;
  const key = prowlarrKey(old);
  if (!key) throw Error("PROWLARR_KEY missing");
  process.env.PROWLARR_KEY = key;
  try {
    await withState(async (state) => {
      const data: Title = {
        id: "tv-1337x-test",
        name: "The Dick Van Dyke Show",
        aliases: [],
        kind: "tv",
        year: 1961,
      };
      const result = await collect(state, data, [1]);
      const hits = result.hits.filter(
        (h) => h.provider === "prowlarr" && /^1337x$/i.test(h.origin ?? ""),
      );
      assert.ok(hits.length, result.notes.slice(-12).join(" | "));
      assert.ok(hits.some((h) => /^[a-f0-9]{40}$/.test(h.infoHash ?? "")));
      assert.ok(hits.some((h) => /s01|season\s*1|E01/i.test(h.name)), result.notes.join(" | "));
      assert.doesNotMatch(JSON.stringify(result), new RegExp(key));
    });
  } finally {
    if (old === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = old;
  }
});
