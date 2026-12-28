import { consume, deliverReplies, type Messenger } from "../packages/core/telegram";
import { Pipeline } from "../packages/core/worker";
import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { seedReadinessFixtures, FIXTURE_IDS } from "./readiness-fixtures";
test("serialized duplicate messages, continuation, contextual season and actor isolation", async () => {
  const real = new State();
  await real.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await real.pool.query("create schema " + schema);
  const s = new State(schema);
  const actor = "test-" + crypto.randomUUID(),
    r = new Requests(s, undefined, undefined, { suggest: async () => null });
  const ask = (mid: string, text: string) => r.handle(actor, mid, text);
  try {
    await s.migrate();
    await seedReadinessFixtures(s);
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
    assert.match((await ask("12", "Download Paper Comet chapter 1")).text, /Paper Comet/);
    await ask("13", "yes");
    assert.equal(
      (await s.pool.query("select season from requests where actor=$1 and title=$2", [actor, FIXTURE_IDS.paperComet]))
        .rows[0].season,
      1,
    );
    assert.match((await ask("14", "Download Paper Comet episode 1")).text, /No matching/);
    const msg = (id: number, text: string) => ({
      update_id: id,
      message: { from: { id: 42 }, chat: { type: "private", id: 42 }, text },
    });
    const bot: Messenger = {
      poll: async () => [msg(1, "Download Signal Harbor"), msg(2, "yes"), msg(2, "yes")],
      send: async () => {},
    };
    await consume(s, bot, new Set(["42"]));
    await consume(s, bot, new Set(["42"]));
    assert.equal((await s.pool.query("select * from requests where actor='telegram:42'")).rowCount, 1);
    assert.equal((await s.pool.query("select pointer from offsets")).rows[0].pointer, "3");
    await s.pool.query("update follows set checked=now()-interval '2 hours' where enabled");
    assert.equal(await r.reconcile(), 1);
    assert.equal(await r.reconcile(), 0);
    let calls = 0;
    const pipeline = new Pipeline(s, undefined, async () => {
      calls++;
    });
    try {
      const ids = (
        await s.pool.query("select id from assets where title=$1 order by unit", [
          FIXTURE_IDS.signalHarbor,
        ])
      ).rows.map((row) => String(row.id));
      const id = ids[0];
      // Test-only authorization: matching hash and source rows so process() reaches
      // storage.verify and deliver can verify the finished library items.
      for (const assetId of ids) {
        const hash = "test-only-" + assetId;
        await s.pool.query(
          "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'test-only',1,'{}'::jsonb)",
          [assetId, hash],
        );
        await s.pool.query("update assets set hash=$2 where id=$1", [assetId, hash]);
      }
      await s.pool.query("update assets set state='retry' where id=$1", [id]);
      pipeline.storage.verify = async () => {
        throw Error("VOLUME_OFFLINE");
      };
      await assert.rejects(pipeline.process(id), /VOLUME_OFFLINE/);
      assert.equal(
        (await s.pool.query("select state from assets where id=$1", [id])).rows[0].state,
        "retry",
      );
      await s.pool.query("update assets set state='available' where title=$1", [FIXTURE_IDS.signalHarbor]);
      await s.pool.query("update requests set notified=true where title=$1", [FIXTURE_IDS.harborLights]);
      pipeline.storage.verify = async () => ({ free: 1e11, total: 2e11 });
      await pipeline.deliver();
      assert.equal(calls, 0, "Telegram notices are queued instead of sent directly");
      assert.equal((await s.pool.query("select * from notices")).rowCount, 1);
      const outbox = await s.pool.query(
        "select actor,body,state from telegram_outbox where mid like 'notice:%'",
      );
      assert.equal(outbox.rowCount, 1);
      assert.equal(outbox.rows[0].actor, "telegram:42");
      assert.equal(outbox.rows[0].state, "pending");
      await pipeline.deliver();
      assert.equal(calls, 0);
      assert.equal(
        (await s.pool.query("select * from telegram_outbox where mid like 'notice:%'")).rowCount,
        1,
      );
      const sent: string[] = [];
      await deliverReplies(s, {
        poll: async () => [],
        send: async (_actor, body) => {
          sent.push(body);
        },
      });
      assert.equal(sent.length, 1);
      assert.match(sent[0], /Signal Harbor/);
      await deliverReplies(s, {
        poll: async () => [],
        send: async () => {
          throw Error("unexpected duplicate");
        },
      });
      assert.equal(sent.length, 1);
    } finally {
      await pipeline.close();
    }
  } finally {
    await s.close();
    await real.pool.query("drop schema " + schema + " cascade");
    await real.close();
  }
});
