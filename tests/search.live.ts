import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { seedReadinessFixtures } from "./readiness-fixtures";

test("search creation shares request transaction, replay and actor isolation", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await state.migrate();
    await seedReadinessFixtures(state);
    let calls = 0;
    const lookupRequests = new Requests(state, () => ({
      search: async (q) => {
        calls++;
        assert.equal(q, "Pacific Trails");
        return [
          {
            id: "anilist:135790",
            name: q,
            kind: "anime",
            year: 2026,
            aliases: ["Trails"],
            seasons: [{ total: 12, released: 4 }],
          },
        ];
      },
    }), undefined, { suggest: async () => null });
    const lookup = await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails");
    assert.match(lookup.text, /#1–4/);
    assert.deepEqual(
      await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails"),
      lookup,
    );
    assert.equal(calls, 1);
    assert.equal((await state.pool.query("select * from searches")).rowCount, 0);
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const actor of ["local", "telegram:12"]) {
      const first = await r.handle(actor, "1", "Download Superior Spider-Man 2013 comic");
      const choice = first.text.split("\n").find((line) => line.includes("2013"));
      assert.ok(choice, "expected a 2013 choice in: " + first.text);
      const pick = choice.match(/^(\d+)\./)?.[1];
      assert.ok(pick, "expected a numbered 2013 choice in: " + first.text);
      const [a, b] = await Promise.all([r.handle(actor, "2", pick), r.handle(actor, "2", pick)]);
      assert.ok(a.request);
      assert.deepEqual(a, b);
    }
    assert.equal(
      (
        await state.pool.query(
          "select * from searches where phase='searching' and expires>now()+interval '29 days'",
        )
      ).rowCount,
      2,
    );
    assert.equal(
      (await state.pool.query("select * from assets where state='needs_source'")).rowCount,
      3,
    );
    await r.handle("local", "3", "Download Harbor Lights");
    await r.handle("local", "4", "yes");
    assert.equal((await state.pool.query("select * from searches")).rowCount, 2);
    const confirmed = await lookupRequests.handle("telegram:345", "2", "yes");
    assert.ok(confirmed.request);
    assert.equal(
      (await state.pool.query("select * from searches where request=$1", [confirmed.request])).rowCount,
      1,
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
