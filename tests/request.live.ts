import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
test("serialized duplicate messages, continuation, contextual season and actor isolation", async () => {
  const real = new State();
  await real.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await real.pool.query("create schema " + schema);
  const s = new State();
  s.pool.on("connect", (client) => {
    void client.query("set search_path to " + schema + ",public");
  });
  const actor = "test-" + crypto.randomUUID(),
    r = new Requests(s);
  const ask = (mid: string, text: string) => r.handle(actor, mid, text);
  try {
    await s.migrate();
    assert.equal((await s.pool.query("select current_schema()")).rows[0].current_schema, schema);
    assert.match((await ask("1", "Download Superior Spidermna")).text, /2023/);
    assert.equal((await ask("2", "yes")).request, undefined);
    assert.match((await ask("3", "Download Harbor Lights")).text, /1–5/);
    const [a, b] = await Promise.all([ask("4", "yes"), ask("4", "yes")]);
    assert.ok(a.request);
    assert.deepEqual(a, b);
    await ask("5", "I liked it, download the rest");
    assert.match((await ask("6", "yes")).text, /6, 7, 8, 9/);
    await ask("7", "continue");
    assert.match((await ask("8", "yes")).text, /Already/);
    assert.match((await ask("9", "Download the next season")).text, /S2/);
    await ask("10", "yes");
    assert.deepEqual(await ask("4", "yes"), a);
    assert.match((await ask("11", "Download the next season")).text, /No matching/);
    assert.equal((await r.handle("other", "1", "status")).text, "No requests yet.");
  } finally {
    await s.close();
    await real.pool.query("drop schema " + schema + " cascade");
    await real.close();
  }
});
