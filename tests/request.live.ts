import { consume, deliverReplies, type Messenger } from "../packages/core/telegram";
import { Pipeline } from "../packages/core/worker";
import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Releases } from "../packages/core/releases";
import {
  displayAlerts,
  markAlertsSeen,
  say,
  sayAndDisplay,
  unseenAlerts,
  unseenAlertsPage,
} from "../apps/manager/chat";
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
      poll: async (offset) =>
        offset < 2
          ? [msg(1, "Download Signal Harbor")]
          : [msg(2, "yes"), msg(2, "yes")],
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
    const sent: string[] = [];
    const pipeline = new Pipeline(s, undefined, async (_actor, body) => {
      calls++;
      sent.push(body);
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
        "select actor,body,state from telegram_outbox where mid like 'reqmsg_ready_%'",
      );
      assert.equal(outbox.rowCount, 1);
      assert.equal(outbox.rows[0].actor, "telegram:42");
      assert.equal(outbox.rows[0].state, "pending");
      const queued = (
        await s.pool.query(
          "select mid from telegram_outbox where actor=$1 and state='pending' and mid like 'reqmsg_%' order by mid",
          ["telegram:42"],
        )
      ).rows as Array<{ mid: string }>;
      const queuedReady = queued.filter((row) => row.mid.startsWith("reqmsg_ready_"));
      const queuedDaily = queued.filter((row) => row.mid.startsWith("reqmsg_daily_"));
      assert.equal(queuedReady.length, 1, "one request ready message is queued");
      assert.equal(queuedReady.length + queuedDaily.length, queued.length);
      assert.ok(queuedDaily.length <= 1, "at most one daily summary is queued");
      await pipeline.deliver();
      const expectedCalls = queuedReady.length + queuedDaily.length;
      assert.equal(
        calls,
        expectedCalls,
        "queued request notice and any due daily summary are each delivered once",
      );
      assert.equal(
        (await s.pool.query("select * from telegram_outbox where mid like 'reqmsg_ready_%'")).rowCount,
        1,
      );
      assert.equal(sent.length, expectedCalls);
      const readySent = sent.filter((body) => body.startsWith("*Signal Harbor*"));
      assert.equal(readySent.length, 1, "the ready message is delivered once");
      assert.match(readySent[0]!, /^\*Signal Harbor\* #1–3 is ready in Komga\./);
      if (queuedDaily.length)
        assert.equal(
          sent.filter((body) => body.startsWith("Today:")).length,
          1,
          "the daily summary is delivered once",
        );
      assert.equal(new Set(sent).size, sent.length, "no duplicate Telegram messages");
      await deliverReplies(s, {
        send: async () => {
          throw Error("unexpected duplicate");
        },
      });
      assert.equal(sent.length, expectedCalls);
    } finally {
      await pipeline.close();
    }
  } finally {
    await s.close();
    await real.pool.query("drop schema " + schema + " cascade");
    await real.close();
  }
});

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  const parent = new State();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await seedReadinessFixtures(state);
    return await fn(state);
  } finally {
    await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
}

test("requests report every asset state and never create a second download", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const ask = (actor: string, mid: string, text: string) => requests.handle(actor, mid, text);
    const titleId = FIXTURE_IDS.signalHarbor;
    const cases: Array<[string, RegExp, string | null]> = [
      ["held", /on hold.*checksum/i, "CHECKSUM"],
      ["queued", /downloading/i, null],
      ["running", /downloading/i, null],
      ["retry", /downloading/i, null],
      ["published", /being added/i, null],
      ["prestaged", /being added/i, null],
      ["covered", /being added/i, null],
      ["available", /already in library/i, null],
    ];
    for (const [assetState, expected, error] of cases) {
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error) values($1,1,1,$2,$3) on conflict(title,season,unit) do update set state=excluded.state,last_error=excluded.last_error",
        [titleId, assetState, error],
      );
      const actor = "state-" + assetState;
      const offer = await ask(actor, assetState + "-offer", "Download Signal Harbor issue 1");
      assert.match(offer.text, /Signal Harbor/, assetState);
      const reply = await ask(actor, assetState + "-yes", "yes");
      assert.match(reply.text, expected, assetState);
      assert.ok(!/already processing/i.test(reply.text), assetState);
      if (assetState === "held") assert.ok(!/CHECKSUM/.test(reply.text), "plain hold reason");
      assert.ok(reply.request, assetState);
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from searches s join requests r on r.id=s.request where r.actor=$1",
          [actor],
        )).rows[0].n,
        0,
        assetState + " must not create a search",
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from assets where title=$1", [titleId])).rows[0].n,
        1,
        assetState + " must not create a second asset",
      );
    }
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values($1,1,1,'queued',null) on conflict(title,season,unit) do update set state='queued',last_error=null",
      [titleId],
    );
    for (const actor of ["queued-a", "queued-b"]) {
      await ask(actor, actor + "-offer", "Download Signal Harbor issue 1");
      const reply = await ask(actor, actor + "-yes", "yes");
      assert.match(reply.text, /downloading/i, actor);
      assert.ok(reply.request, actor);
    }
    assert.equal(
      (await state.pool.query(
        "select count(*)::int n from requests where title=$1 and actor in ('queued-a','queued-b')",
        [titleId],
      )).rows[0].n,
      2,
      "each requester has a request row for one outcome notice",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from assets where title=$1", [titleId])).rows[0].n,
      1,
    );
  });
});

test("cancelled and expired requests offer a restart and keep rejected releases rejected", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "restart-actor";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("offer", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const first = await ask("yes", "yes");
    assert.ok(first.request);
    const requestId = first.request;
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source) values($1,'user-reject','{}','{}',1,true,'user'),($1,'auto-reject','{}','{}',1,true,'auto')",
      [requestId],
    );
    await state.pool.query(
      "update searches set phase='cancelled',summary='Search cancelled' where request=$1",
      [requestId],
    );
    assert.match((await ask("again-offer", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const restartOffer = await ask("again-yes", "yes");
    assert.match(restartOffer.text, /cancelled/i);
    assert.match(restartOffer.text, /yes/i);
    assert.equal(restartOffer.request, requestId);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [requestId])).rows[0]
        .phase,
      "cancelled",
    );
    const restarted = await ask("again-confirm", "yes");
    assert.equal(restarted.request, requestId);
    assert.match(restarted.text, /searching/i);
    const search = (
      await state.pool.query(
        "select phase,revision,expires>now() live from searches where request=$1",
        [requestId],
      )
    ).rows[0];
    assert.equal(search.phase, "searching");
    assert.equal(search.live, true);
    assert.deepEqual(
      (
        await state.pool.query(
          "select key,rejected from discoveries where request=$1 order by key",
          [requestId],
        )
      ).rows,
      [
        { key: "auto-reject", rejected: true },
        { key: "user-reject", rejected: true },
      ],
    );
    await state.pool.query(
      "update searches set phase='expired',expires=now()-interval '1 day' where request=$1",
      [requestId],
    );
    assert.match((await ask("exp-offer", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const expiredOffer = await ask("exp-yes", "yes");
    assert.match(expiredOffer.text, /expired/i);
    assert.equal(expiredOffer.request, requestId);
    const expiredRestart = await ask("exp-confirm", "yes");
    assert.equal(expiredRestart.request, requestId);
    assert.match(expiredRestart.text, /searching/i);
    const expiredSearch = (
      await state.pool.query("select phase,expires>now() live from searches where request=$1", [
        requestId,
      ])
    ).rows[0];
    assert.equal(expiredSearch.phase, "searching");
    assert.equal(expiredSearch.live, true);
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests where actor=$1", [actor]))
        .rows[0].n,
      1,
    );
  });
});

test("restarting a cancelled auto-approved request does not keep auto approval", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "restart-auto";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("offer", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const first = await ask("yes", "yes");
    assert.ok(first.request);
    await state.pool.query("update requests set auto_approve=true where id=$1", [first.request]);
    await state.pool.query(
      "update searches set phase='cancelled',summary='Search cancelled' where request=$1",
      [first.request],
    );
    assert.match((await ask("again-offer", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    assert.match((await ask("again-yes", "yes")).text, /cancelled/i);
    const restarted = await ask("again-confirm", "yes");
    assert.equal(restarted.request, first.request);
    assert.match(restarted.text, /searching/i);
    const row = (
      await state.pool.query("select auto_approve from requests where id=$1", [first.request])
    ).rows[0];
    assert.equal(row.auto_approve, false);
  });
});

test("ordinary phrases and polite confirmations work without clearing offers", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "phrases";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("h1", "help")).text, /Media Manager|Download/);
    assert.match((await ask("h2", "hi")).text, /Download|help/i);
    assert.match((await ask("h3", "thanks")).text, /welcome/i);
    assert.equal((await ask("h4", "what's downloading?")).text, "No requests yet.");
    const storage = await ask("s1", "Download Storage Wars");
    assert.match(storage.text, /No reliable match/);
    assert.ok(!/GiB free|Storage unavailable/.test(storage.text));
    for (const name of ["Help", "Hi", "Thanks", "Yes, Man"]) {
      await state.tx((db) =>
        state.put(db, {
          id: "test:" + name.toLowerCase().replace(/\W+/g, "-"),
          name,
          year: 2020,
          kind: "comic",
          aliases: [],
          released: 1,
        }),
      );
    }
    for (const name of ["Help", "Hi", "Thanks", "Yes, Man"]) {
      const offer = await ask("d-" + name, "Download " + name);
      assert.match(offer.text, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name);
      assert.match(offer.text, /Reply yes to confirm, or cancel\./);
      await ask("c-" + name, "cancel");
    }
    assert.match((await ask("o1", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const yesPlease = await ask("y1", "yes please");
    assert.ok(yesPlease.request);
    assert.match(yesPlease.text, /Signal Harbor/);
    const other = "phrases-es";
    const askEs = (mid: string, text: string) => requests.handle(other, mid, text);
    assert.match((await askEs("o2", "Download Signal Harbor issue 2")).text, /Signal Harbor/);
    const si = await askEs("y2", "sí");
    assert.ok(si.request);
    assert.match(si.text, /Signal Harbor/);
    assert.match((await ask("o3", "Download Signal Harbor issue 3")).text, /Signal Harbor/);
    assert.match((await ask("c3", "no gracias")).text, /Selection cleared/);
    assert.match((await ask("o4", "Download Signal Harbor issue 4")).text, /Signal Harbor/);
    const vague = await ask("v4", "maybe");
    assert.match(vague.text, /Reply yes|confirm|cancel/i);
    assert.equal(vague.request, undefined);
    const afterVague = await ask("y4", "yes");
    assert.ok(afterVague.request);
    assert.match(afterVague.text, /Signal Harbor/);
    assert.match((await ask("o5", "Download Signal Harbor issue 5")).text, /Signal Harbor/);
    assert.match((await ask("c5", "cancel please")).text, /Selection cleared/);
  });
});

test("start and help examples use active catalog titles", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const command of ["/start", "/help", "help"]) {
      const reply = await requests.handle("help-actor", command, command);
      assert.match(reply.text, /Superior Spider-Man 2013 issue 1/);
      assert.match(reply.text, /Transformers 2007 movie/);
      assert.ok(!/xkcd|Harbor Lights/i.test(reply.text));
    }
  });
});

test("exact match, numbered choice and next-step replies keep request IDs", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const exact = await requests.handle(
      "exact-actor",
      "exact-offer",
      "Download Transformers 2007 movie",
    );
    assert.match(exact.text, /Transformers \(2007, movie\)/);
    assert.ok(!/1986/.test(exact.text));
    const chosen = await requests.handle("exact-actor", "exact-yes", "yes");
    assert.ok(chosen.request);
    assert.match(chosen.text, /searching|use \/searches/i);
    const duplicateOffer = await requests.handle(
      "exact-actor",
      "exact-again",
      "Download Transformers 2007 movie",
    );
    assert.match(duplicateOffer.text, /Transformers \(2007, movie\)/);
    const duplicate = await requests.handle("exact-actor", "exact-again-yes", "yes");
    assert.equal(duplicate.request, chosen.request);
    assert.match(duplicate.text, /Already requested/);
    assert.match(duplicate.text, /Use \/searches|I'll tell you|ready/i);
    const numbered = await requests.handle(
      "numbered-actor",
      "numbered-offer",
      "Download Superior Spider-Man",
    );
    assert.match(numbered.text, /Superior Spider-Man \(2013, comic\)/);
    assert.match(numbered.text, /Superior Spider-Man \(2018, comic\)/);
    assert.match(numbered.text, /Superior Spider-Man \(2023, comic\)/);
    const picked = await requests.handle("numbered-actor", "numbered-yes", "3");
    assert.ok(picked.request);
    assert.match(picked.text, /Superior Spider-Man \(2018, comic\)/);
    assert.match(picked.text, /searching|use \/searches/i);
  });
});

test("ambiguous phrases never confirm a catalog offer", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-ambiguous";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    for (const [index, phrase] of [
      "yes but not that one",
      "no, 2",
      "sí pero la otra",
      "yes please cancel",
      "ok?",
      "99",
    ].entries()) {
      assert.match((await ask("o" + index, "Download Signal Harbor issue 1")).text, /Signal Harbor/);
      const reply = await ask("p" + index, phrase);
      assert.equal(reply.request, undefined, phrase + " must not start anything");
      assert.ok(!/searching/i.test(reply.text), phrase);
    }
    assert.match((await ask("ofinal", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const yes = await ask("pfinal", "yes");
    assert.ok(yes.request);
  });
});

test("out-of-range numbers never restart a cancelled request", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-restart-number";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("o1", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const yes = await ask("y1", "yes");
    const id = yes.request;
    await state.pool.query("update searches set phase='cancelled' where request=$1", [id]);
    assert.match((await ask("o2", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const offer = await ask("y2", "yes");
    assert.match(offer.text, /cancelled/i);
    const restartNumber = await ask("p9", "99");
    assert.equal(restartNumber.request, undefined, "out-of-range number must not restart");
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
      "cancelled",
    );
    const restart = await ask("p10", "yes");
    assert.equal(restart.request, id);
    assert.match(restart.text, /searching/i);
  });
});

test("restart offer does not revive a cancelled request whose asset is held", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-held-restart";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("o1", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const first = await ask("y1", "yes");
    const id = first.request;
    await state.pool.query("update searches set phase='cancelled' where request=$1", [id]);
    await state.pool.query(
      "update assets set state='held',last_error='CHECKSUM' where title=$1 and season=1 and unit=1",
      [FIXTURE_IDS.signalHarbor],
    );
    assert.match((await ask("o2", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const reply = await ask("y2", "yes");
    assert.match(reply.text, /on hold|checksum/i);
    assert.ok(!/Reply yes to start it again/i.test(reply.text));
  });
});

test("re-requesting a cancelled unit is not hidden by a newer request for another unit", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-multi-request";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("o1", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const first = await ask("y1", "yes");
    const id1 = first.request;
    await state.pool.query("update searches set phase='cancelled' where request=$1", [id1]);
    assert.match((await ask("o2", "Download Signal Harbor issue 2")).text, /Signal Harbor/);
    const second = await ask("y2", "yes");
    const id2 = second.request;
    assert.notEqual(id2, id1);
    assert.match((await ask("o3", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const reply = await ask("y3", "yes");
    assert.equal(reply.request, id1, "should offer restart of the cancelled unit 1 request");
    assert.match(reply.text, /cancelled/i);
  });
});

test("mixed state replies choose the next step for unfinished units", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-mixed-next";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values($1,1,1,'available',null)",
      [FIXTURE_IDS.signalHarbor],
    );
    assert.match((await ask("o1", "Download Signal Harbor")).text, /Signal Harbor/);
    const reply = await ask("y1", "yes");
    assert.match(reply.text, /already in library/i);
    assert.match(reply.text, /searching/i);
    assert.ok(!/ready to open/i.test(reply.text), "unfinished units are not ready to open");
    assert.match(reply.text, /use \/searches/i);
  });
});

test("restart confirmations are serialized and redelivery is idempotent", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-restart-concurrent";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("o1", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const first = await ask("y1", "yes");
    const id = first.request;
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       select $1,title,season,'getcomics','/old/','Signal Harbor #1','BAD_METADATA','wrong issue'
       from requests where id=$1`,
      [id],
    );
    await state.pool.query("update searches set phase='cancelled' where request=$1", [id]);
    assert.match((await ask("o2", "Download Signal Harbor issue 1")).text, /Signal Harbor/);
    const offer = await ask("y2", "yes");
    assert.match(offer.text, /cancelled/i);
    const before = (
      await state.pool.query("select revision from searches where request=$1", [id])
    ).rows[0].revision;
    const [a, b] = await Promise.all([ask("c1", "yes"), ask("c2", "yes")]);
    const restarted = [a, b].filter((r) => r.request === id && /searching/i.test(r.text));
    assert.equal(restarted.length, 1, "only one confirmation restarts");
    const after = (
      await state.pool.query("select phase,revision from searches where request=$1", [id])
    ).rows[0];
    assert.equal(after.phase, "searching");
    assert.equal(Number(after.revision), Number(before) + 1);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from content_rejections where request=$1",
          [id],
        )
      ).rows[0].n,
      0,
    );
    const replay = await ask("c1", "yes");
    assert.deepEqual(replay, a);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='RESTART'",
          [id],
        )
      ).rows[0].n,
      1,
    );
  });
});

test("state replies cover mixed units and unknown hold codes without raw codes", async () => {
  await withSchema(async (state) => {
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "probe-mixed";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    const titleId = FIXTURE_IDS.signalHarbor;
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values($1,1,3,'queued',null),($1,1,2,'held','NEW_UNKNOWN_CODE')",
      [titleId],
    );
    assert.match((await ask("o1", "Download Signal Harbor")).text, /Signal Harbor/);
    const reply = await ask("y1", "yes");
    assert.match(reply.text, /on hold: processing stopped and needs attention/i);
    assert.match(reply.text, /downloading/i);
    assert.match(reply.text, /searching/i);
    assert.ok(!/NEW_UNKNOWN_CODE/.test(reply.text), "no raw error code");
    assert.ok(reply.request);
    assert.ok(
      reply.text.indexOf("unit 1") < reply.text.indexOf("unit 2") &&
        reply.text.indexOf("unit 2") < reply.text.indexOf("unit 3"),
      "units are reported in ascending order: " + reply.text,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from searches where request=$1", [reply.request]))
        .rows[0].n,
      1,
    );
  });
});

test("local chat marks actor notices only after display", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into actor_notices(actor,mid,body,created) values('local','notice-display','notice-body',now())",
    );
    const result = await say(state, "status", { deferMark: true });
    assert.match(result.text, /notice-body/);
    assert.equal(result.pending?.length, 1);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and delivered is null",
        )
      ).rows[0].n,
      1,
      "notice stays unseen until the caller displays it",
    );
    await markAlertsSeen(state, result.pending ?? []);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and delivered is null",
        )
      ).rows[0].n,
      0,
    );
  });
});

test("one-shot say marks actor notices only after display", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into actor_notices(actor,mid,body,created) values('local','say-display','say-body',now())",
    );
    await assert.rejects(
      sayAndDisplay(state, "status", () => {
        throw Error("DISPLAY_FAILED");
      }),
      /DISPLAY_FAILED/,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and delivered is null",
        )
      ).rows[0].n,
      1,
      "a failed display must not mark the notice",
    );
    const printed: string[] = [];
    const result = await sayAndDisplay(state, "status", (text) => printed.push(text));
    assert.match(printed.join("\n"), /say-body/);
    assert.equal(result.pending?.length, 1);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and delivered is null",
        )
      ).rows[0].n,
      0,
    );
  });
});

test("local chat unseen alerts are oldest first, limited and marked only after display", async () => {
  await withSchema(async (state) => {
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,'{1}') returning id",
        [FIXTURE_IDS.signalHarbor],
      )
    ).rows[0].id;
    await state.pool.query("insert into searches(request) values($1)", [requestId]);
    for (let i = 0; i < 25; i++)
      await state.pool.query(
        "insert into search_alerts(request,body,due) values($1,$2,now()-interval '1 hour' + ($3 || ' seconds')::interval)",
        [requestId, "alert-" + i, String(i)],
      );
    await state.pool.query(
      "insert into actor_notices(actor,mid,body,created) values('local','notice-old','notice-body',now()-interval '2 hours')",
    );
    const first = await unseenAlerts(state);
    assert.equal(first.length, 20);
    assert.equal(first[0].body, "notice-body");
    assert.equal(first[1].body, "alert-0");
    assert.equal(first[19].body, "alert-18");
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_alerts where sent is null")).rows[0]
        .n,
      25,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from actor_notices where delivered is null"))
        .rows[0].n,
      1,
    );
    await markAlertsSeen(state, first);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_alerts where sent is null")).rows[0]
        .n,
      6,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from actor_notices where delivered is null"))
        .rows[0].n,
      0,
    );
    const second = await unseenAlerts(state);
    assert.equal(second.length, 6);
    assert.equal(second[0].body, "alert-19");
    await markAlertsSeen(state, second);
    assert.equal((await unseenAlerts(state)).length, 0);
  });
});

test("missed completion notices show oldest first, count remaining and mark after display", async () => {
  await withSchema(async (state) => {
    const oldRequest = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,'{1}') returning id",
        [FIXTURE_IDS.signalHarbor],
      )
    ).rows[0].id;
    await state.pool.query(
      "insert into notices(request,body,sent) values($1,'old-history',now()-interval '2 hours')",
      [oldRequest],
    );
    assert.equal((await unseenAlertsPage(state)).alerts.length, 0);
    const base = new Date(
      (await state.pool.query("select clock_timestamp() as t")).rows[0].t,
    ).getTime();
    for (let i = 0; i < 25; i++) {
      const request = (
        await state.pool.query(
          "insert into requests(actor,title,season,units) values('local',$1,1,'{1}') returning id",
          [FIXTURE_IDS.signalHarbor],
        )
      ).rows[0].id;
      await state.pool.query("insert into notices(request,body,sent) values($1,$2,$3)", [
        request,
        "completion-" + i,
        new Date(base + i * 1000).toISOString(),
      ]);
    }
    const first = await unseenAlertsPage(state);
    assert.equal(first.alerts.length, 20);
    assert.equal(first.remaining, 5);
    assert.equal(first.alerts[0].body, "completion-0");
    assert.equal(first.alerts[19].body, "completion-19");
    assert.equal((await unseenAlertsPage(state)).alerts[0].body, "completion-0");
    await markAlertsSeen(state, first.alerts);
    const second = await unseenAlertsPage(state);
    assert.equal(second.alerts.length, 5);
    assert.equal(second.remaining, 0);
    assert.equal(second.alerts[0].body, "completion-20");
    await markAlertsSeen(state, second.alerts);
    assert.equal((await unseenAlertsPage(state)).alerts.length, 0);
  });
});

test("live chat displays every unseen alert once, including older pages and clock-skewed rows", async () => {
  await withSchema(async (state) => {
    const base = new Date(
      (await state.pool.query("select clock_timestamp() as t")).rows[0].t,
    ).getTime();
    for (let i = 0; i < 25; i++)
      await state.pool.query(
        "insert into actor_notices(actor,mid,body,created) values('local',$1,$2,$3)",
        ["n" + i, "notice-" + i, new Date(base - 3600000 + i * 1000).toISOString()],
      );
    const first: string[] = [];
    const page1 = await displayAlerts(state, (body) => { first.push(body); });
    assert.equal(page1.alerts.length, 20);
    assert.equal(page1.remaining, 5);
    assert.equal(first.length, 20);
    const second: string[] = [];
    const page2 = await displayAlerts(state, (body) => { second.push(body); });
    assert.equal(page2.alerts.length, 5);
    assert.equal(page2.remaining, 0);
    assert.equal(second[0], "notice-20");
    const request = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,'{1}') returning id",
        [FIXTURE_IDS.signalHarbor],
      )
    ).rows[0].id;
    await state.pool.query("insert into searches(request) values($1)", [request]);
    await state.pool.query(
      "insert into search_alerts(request,body,due) values($1,'skewed',clock_timestamp()-interval '1 hour')",
      [request],
    );
    const third: string[] = [];
    const page3 = await displayAlerts(state, (body) => { third.push(body); });
    assert.deepEqual(third, ["skewed"]);
    assert.equal(page3.alerts.length, 1);
  });
});

test("two chat windows do not display the same alert twice and a failed display keeps it unseen", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into actor_notices(actor,mid,body,created) values('local','two-window','once',now())",
    );
    await assert.rejects(
      displayAlerts(state, () => {
        throw Error("DISPLAY_FAILED");
      }),
      /DISPLAY_FAILED/,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and delivered is null",
        )
      ).rows[0].n,
      1,
    );
    const printed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const inFirst = new Promise<void>((resolve) => (started = resolve));
    const first = displayAlerts(state, async (body) => {
      printed.push(body);
      started();
      await gate;
    });
    await inFirst;
    const second = displayAlerts(state, (body) => { printed.push("second:" + body); });
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(printed, ["once"]);
    assert.equal(a.alerts.length, 1);
    assert.equal(b.alerts.length, 0);
  });
});

test("reconcile repairs an old comic follow without queueing the back catalog", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "test:old-follow",
      name: "Old Harbor",
      year: 2026,
      kind: "comic" as const,
      aliases: [],
      released: 10,
      finished: false,
    };
    await state.tx((db) => state.put(db, title));
    await state.pool.query(
      "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{1}','{1}',now()-interval '2 hours')",
      [title.id],
    );
    await state.pool.query(
      "insert into assets(title,season,unit,state) values($1,1,1,'available')",
      [title.id],
    );
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    assert.equal(await requests.reconcile(), 1);
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests")).rows[0].n,
      0,
      "old follow must not queue the back catalog",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from searches")).rows[0].n,
      0,
    );
    const monitor = (
      await state.pool.query(
        "select state,seen,auto_acquire,pack_state from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0];
    assert.equal(monitor.state, "active");
    assert.deepEqual(monitor.seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(monitor.auto_acquire, true);
    assert.deepEqual(monitor.pack_state, { mode: "follow" });
    let feed = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const releases = new Releases(
      state,
      async () => {
        throw Error("NO_NETWORK");
      },
      async () => [...feed],
    );
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests")).rows[0].n,
      0,
      "first scan after repair must not backfill",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from searches")).rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from acquisition_steps")).rows[0].n,
      0,
    );
    feed = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    await state.pool.query(
      "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
      [title.id],
    );
    assert.equal(await releases.checkBooks(), 1);
    const created = (
      await state.pool.query(
        "select r.units,r.auto_approve,s.enabled from requests r join searches s on s.request=r.id",
      )
    ).rows;
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].units, [11]);
    assert.equal(created[0].enabled, true);
    assert.equal(created[0].auto_approve, false);
    assert.equal(
      (await state.pool.query("select count(*)::int n from acquisition_steps")).rows[0].n,
      0,
      "no download without approval or trusted grant",
    );
  });
});

test("reconcile keeps requested gaps in a partly owned run visible without backfill", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "test:partly-owned-follow",
      name: "Partly Owned Harbor",
      year: 2026,
      kind: "comic" as const,
      aliases: [],
      released: 10,
      finished: false,
    };
    await state.tx((db) => state.put(db, title));
    await state.pool.query(
      "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{1,2,3,4,5}','{1,2}',now()-interval '2 hours')",
      [title.id],
    );
    await state.pool.query(
      "insert into assets(title,season,unit,state) values($1,1,1,'available'),($1,1,2,'available'),($1,1,3,'needs_source'),($1,1,4,'needs_source'),($1,1,5,'needs_source')",
      [title.id],
    );
    const request = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,'{3,4,5}') returning id",
        [title.id],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into searches(request,phase,expires) values($1,'expired',now()-interval '1 day')",
      [request],
    );
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    assert.equal(await requests.reconcile(), 1);
    assert.equal(await state.pool.query("select count(*)::int n from requests").then((r) => r.rows[0].n), 1);
    const monitor = (
      await state.pool.query(
        "select state,seen from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0];
    assert.equal(monitor.state, "active");
    assert.deepEqual(monitor.seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const releases = new Releases(
      state,
      async () => {
        throw Error("NO_NETWORK");
      },
      async () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(await state.pool.query("select count(*)::int n from requests").then((r) => r.rows[0].n), 1);
    const search = (
      await state.pool.query("select phase,expires>now() future from searches where request=$1", [request])
    ).rows[0];
    assert.equal(search.phase, "searching");
    assert.equal(search.future, true);
  });
});

test("comic continuation creates a monitor, survives redelivery and respects unfollow", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "test:comic-continuation-monitor",
      name: "Harbor Continuation",
      year: 2026,
      kind: "comic" as const,
      aliases: [],
      released: 5,
      finished: false,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "continuation-actor";
    const ask = (mid: string, text: string) => requests.handle(actor, mid, text);
    assert.match((await ask("offer", "Download Harbor Continuation comic")).text, /#1–3/);
    assert.ok((await ask("first", "yes")).request);
    assert.match((await ask("continue-offer", "continue")).text, /#1–5 \+ monitor/);
    const confirmed = await ask("continue-yes", "yes");
    assert.ok(confirmed.request);
    const monitor = (
      await state.pool.query(
        "select state,status,seen,auto_acquire,pack_state from book_monitors where actor=$1 and title=$2 and season=1",
        [actor, title.id],
      )
    ).rows[0];
    assert.equal(monitor.state, "active");
    assert.equal(monitor.status, "ongoing");
    assert.deepEqual(monitor.seen, [1, 2, 3, 4, 5]);
    assert.equal(monitor.auto_acquire, true);
    assert.deepEqual(monitor.pack_state, { mode: "follow" });
    assert.equal(
      (
        await state.pool.query(
          "select enabled,checked from follows where actor=$1 and title=$2 and season=1",
          [actor, title.id],
        )
      ).rows[0].checked,
      null,
    );
    assert.deepEqual(await ask("continue-yes", "yes"), confirmed);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from book_monitors where actor=$1 and title=$2",
          [actor, title.id],
        )
      ).rows[0].n,
      1,
    );
    assert.match((await ask("unfollow", `/unfollow ${confirmed.request}`)).text, /Stopped monitoring/);
    assert.equal(
      (
        await state.pool.query(
          "select enabled from follows where actor=$1 and title=$2 and season=1",
          [actor, title.id],
        )
      ).rows[0].enabled,
      false,
    );
    assert.equal(
      (
        await state.pool.query(
          "select state from book_monitors where actor=$1 and title=$2 and season=1",
          [actor, title.id],
        )
      ).rows[0].state,
      "stopped",
    );
    await state.pool.query(
      "update follows set checked=now()-interval '2 hours' where actor=$1 and title=$2",
      [actor, title.id],
    );
    assert.equal(await requests.reconcile(), 0);
    assert.equal(
      (
        await state.pool.query(
          "select state from book_monitors where actor=$1 and title=$2 and season=1",
          [actor, title.id],
        )
      ).rows[0].state,
      "stopped",
    );
    assert.match((await ask("follow-again", `/follow ${confirmed.request}`)).text, /Monitoring enabled/);
    assert.equal(
      (
        await state.pool.query(
          "select state from book_monitors where actor=$1 and title=$2 and season=1",
          [actor, title.id],
        )
      ).rows[0].state,
      "active",
    );
  });
});
