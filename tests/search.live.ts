import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";

test("search creation shares request transaction, replay and actor isolation", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await state.migrate();
    const r = new Requests(state);
    for (const actor of ["local", "telegram:12"]) {
      await r.handle(actor, "1", "Download Superior Spider-Man 2013");
      const [a, b] = await Promise.all([r.handle(actor, "2", "yes"), r.handle(actor, "2", "yes")]);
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
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
