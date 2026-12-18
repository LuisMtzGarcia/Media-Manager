import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { State } from "../packages/core/state";
import { Discovery } from "../packages/core/discovery";

// Opt-in. Requires the private Prowlarr profile and FlareSolverr on loopback ports 9696 and 8191.
test("1337x through private Prowlarr resolves a movie torrent hash", { timeout: 180000 }, async () => {
  const old = process.env.PROWLARR_KEY;
  const configured = (() => {
    try {
      return readFileSync(".runtime/indexer/config.xml", "utf8").includes("<Port>9696</Port>")
        ? readFileSync(".runtime/indexer/config.xml", "utf8").match(/<ApiKey>([a-f0-9]{32})<\/ApiKey>/)?.[1]
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const key = old ?? configured;
  if (!key) throw Error("PROWLARR_KEY missing");
  process.env.PROWLARR_KEY = key;
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = crypto.randomUUID();
    const data = {
      id: "film-1337x-test",
      name: "Big Buck Bunny",
      aliases: [],
      kind: "movie" as const,
      year: 2008,
    };
    await state.tx(async (db) => {
      await db.query("insert into titles(id,data) values($1,$2)", [data.id, data]);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
        [id, data.id],
      );
      await db.query("insert into searches(request) values($1)", [id]);
    });
    const result = await new Discovery(state).collect(
      id,
      { data, season: 1, units: [1] },
      async () => true,
    );
    const hits = result.hits.filter(
      (h) => h.provider === "prowlarr" && /^1337x$/i.test(h.origin ?? ""),
    );
    assert.ok(hits.length, result.notes.slice(-12).join(" | "));
    assert.ok(hits.some((h) => /^[a-f0-9]{40}$/.test(h.infoHash ?? "")));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(key));
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
    if (old === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = old;
  }
});
