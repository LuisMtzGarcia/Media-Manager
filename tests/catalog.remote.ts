import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";

// Opt-in. Exercise the public metadata and listing adapters together. No private
// indexers, local permissions or acquisition client in this test process.
test("public title lookup through release review", { timeout: 600000 }, async (t) => {
  delete process.env.PROWLARR_KEY;
  delete process.env.BRAVE_SEARCH_KEY;
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const requests = new Requests(state);
    const engine = new Searches(
      state,
      { transfer: async () => assert.fail(), stop: async () => assert.fail() },
      undefined,
      async () => [],
    );
    for (const [kind, title, year] of [
      ["movie", "Big Buck Bunny", 2008],
      ["manga", "One Piece", 1997],
      ["anime", "Frieren", 2023],
    ] as const) {
      await t.test(kind, async () => {
        const ask = (text: string) => requests.handle(kind, crypto.randomUUID(), text);
        const offer = await ask("/lookup " + kind + " " + title);
        assert.match(offer.text.split("\n")[0], new RegExp(title + ".*" + year, "i"));
        const { request } = await ask("1");
        assert.ok(request);
        const row = (
          await state.pool.query(
            "select data from titles t join requests r on r.title=t.id where r.id=$1",
            [request],
          )
        ).rows[0];
        assert.equal(row.data.kind, kind);
        assert.equal(row.data.year, year);
        await engine.run(request);
        const reviews = await state.pool.query(
          "select key from discoveries where request=$1 and decision->>'outcome'='review'",
          [request],
        );
        t.diagnostic(kind + " · " + reviews.rowCount + " for review");
        assert.ok(reviews.rowCount, (await ask("/history " + request)).text.slice(0, 500));
        const approval = (await ask("/approve " + request + " " + reviews.rows[0].key)).text;
        if (kind === "manga") assert.match(approval, /Approved|Discovery only/);
        else assert.match(approval, /Discovery only/);
      });
    }
    for (const table of ["trusted_sources", "acquisition_steps", "sources"])
      assert.equal((await state.pool.query("select 1 from " + table)).rowCount, 0);
    assert.equal(
      (await state.pool.query("select 1 from assets where state<>'needs_source'")).rowCount,
      0,
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
