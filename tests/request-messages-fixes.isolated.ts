import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import type { Title } from "../packages/core/catalog";
import { Pipeline } from "../packages/core/worker";
import { control } from "../packages/core/controls";
import { deliverReplies } from "../packages/core/telegram";
import {
  dispatchDailySummary,
  dispatchRequestMessages,
  needsAnswer,
  nextSearchText,
  dropPendingProgressMessages,
  dropCancelledRequestMessages,
  questionBody,
  setbackBody,
  setbackCause,
  startedBody,
} from "../packages/core/request-messages";

async function withSchema<T>(fn: (state: State, reopen: () => Promise<State>) => Promise<T>) {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let current: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    const state = new State(schema);
    await state.migrate();
    current = state;
    const adopt = (s: State) => {
      current = s;
      const close = s.close.bind(s);
      let done = false;
      s.close = async () => {
        if (done) return;
        done = true;
        await close();
      };
    };
    adopt(state);
    const reopen = async () => {
      await current?.close();
      const next = new State(schema);
      await next.migrate();
      adopt(next);
      return next;
    };
    return await fn(state, reopen);
  } finally {
    try {
      if (current) await current.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

const yTitle: Title = {
  id: "test-y-last-man",
  name: "Y: The Last Man",
  year: 2002,
  kind: "comic",
  aliases: [],
};
const hawkeyeTitle: Title = {
  id: "test-hawkeye",
  name: "Hawkeye",
  year: 2012,
  kind: "comic",
  aliases: [],
};

async function seedTitle(state: State, title: Title) {
  await state.tx(async (db) => state.put(db, title));
}

async function addRequest(
  state: State,
  input: {
    id?: string;
    actor: string;
    title: Title;
    units: number[];
    phase?: string;
    due?: string;
    revision?: number;
    notified?: boolean;
  },
) {
  const id = input.id ?? crypto.randomUUID();
  await seedTitle(state, input.title);
  await state.pool.query(
    "insert into requests(id,actor,title,season,units,notified) values($1,$2,$3,1,$4,$5)",
    [id, input.actor, input.title.id, input.units, input.notified ?? false],
  );
  await state.pool.query(
    "insert into searches(request,phase,revision,summary,changed) values($1,$2,$3,'',$4)",
    [id, input.phase ?? "transferring", input.revision ?? 1, new Date().toISOString()],
  );
  if (input.due)
    await state.pool.query("update searches set due=$2 where request=$1", [id, input.due]);
  return id;
}

async function addAsset(
  state: State,
  title: Title,
  unit: number,
  stateName = "needs_source",
  verified = false,
) {
  const row = await state.pool.query(
    "insert into assets(title,season,unit,state,hash) values($1,1,$2,$3,$4) returning id",
    [title.id, unit, stateName, verified ? `hash-${title.id}-${unit}` : null],
  );
  const asset = row.rows[0].id as string;
  if (verified)
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'test',1,'{}'::jsonb)",
      [asset, `hash-${title.id}-${unit}`],
    );
  return asset;
}

async function addStep(
  state: State,
  request: string,
  title: Title,
  unit: number,
  input: {
    key?: string;
    state: string;
    progress: number;
    error?: string | null;
    revision?: number;
    changed?: string;
    release?: Record<string, unknown>;
  },
) {
  const found = await state.pool.query(
    "select id from assets where title=$1 and season=1 and unit=$2",
    [title.id, unit],
  );
  const asset = found.rows[0]?.id ?? (await addAsset(state, title, unit));
  const key = input.key ?? `candidate-${asset}`;
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true) on conflict do nothing",
    [request, key, JSON.stringify(input.release ?? { bytes: 5_900_000_000, coverage: [1] }), "{}"],
  );
  await state.pool.query(
    `insert into acquisition_steps(asset,request,key,state,progress,error,revision,changed)
     values($1,$2,$3,$4,$5,$6,$7,coalesce($8::timestamptz,now()))
     on conflict(asset) do update set request=excluded.request,key=excluded.key,state=excluded.state,
       progress=excluded.progress,error=excluded.error,revision=excluded.revision,changed=excluded.changed`,
    [
      asset,
      request,
      key,
      input.state,
      input.progress,
      input.error ?? null,
      input.revision ?? 1,
      input.changed ?? null,
    ],
  );
  return asset;
}

async function telegramBodies(state: State, actor: string) {
  return (
    await state.pool.query("select body from telegram_outbox where actor=$1 order by id", [actor])
  ).rows.map((row) => row.body as string);
}

test("Pipeline.deliver sends exactly one ready message per user and channel", async () => {
  await withSchema(async (state) => {
    const tg = "telegram:601";
    const tgReq = await addRequest(state, {
      actor: tg,
      title: hawkeyeTitle,
      units: [1, 2],
      phase: "searching",
      notified: false,
    });
    await addAsset(state, hawkeyeTitle, 1, "available", true);
    await addAsset(state, hawkeyeTitle, 2, "available", true);
    const localReq = await addRequest(state, {
      actor: "local",
      title: yTitle,
      units: [1, 2],
      phase: "searching",
      notified: false,
    });
    await addAsset(state, yTitle, 1, "available", true);
    await addAsset(state, yTitle, 2, "available", true);
    const pipeline = new Pipeline(state, {} as never, async () => undefined);
    pipeline.storage.verify = async () => ({ free: 1e11, total: 2e11 });
    try {
      await pipeline.deliver();
      await pipeline.deliver();
      await pipeline.deliver();
    } finally {
      await pipeline.close();
    }
    const tgReady = (
      await state.pool.query(
        "select mid,body from telegram_outbox where actor=$1 and body like '%is ready%' order by id",
        [tg],
      )
    ).rows as Array<{ mid: string; body: string }>;
    assert.equal(tgReady.length, 1);
    assert.match(tgReady[0]!.mid, /^reqmsg_ready_/);
    assert.equal(tgReady[0]!.body, "*Hawkeye* #1–2 is ready in Komga. All 2 issues are there.");
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and mid like 'notice:%'", [tg])).rowCount,
      0,
    );
    const localNotices = (
      await state.pool.query(
        "select body from notices where request=$1 union all select body from actor_notices where actor='local' and body like '%is ready%'",
        [localReq],
      )
    ).rows as Array<{ body: string }>;
    assert.equal(localNotices.length, 1);
    assert.equal(localNotices[0]!.body, "*Y: The Last Man* #1–2 is ready in Komga. All 2 issues are there.");
    assert.equal(
      (await state.pool.query("select 1 from actor_notices where actor='local' and body like '%is ready%'")).rowCount,
      0,
    );
    // A crash after completion but before the dispatcher still sends once.
    await state.pool.query("delete from request_messages where actor=$1", [tg]);
    await state.pool.query("delete from telegram_outbox where actor=$1", [tg]);
    await state.pool.query("update searches set phase='complete' where request=$1", [tgReq]);
    await dispatchRequestMessages(state);
    await dispatchRequestMessages(state);
    assert.equal((await telegramBodies(state, tg)).length, 1);
  });
});

test("cancelling a request drops all its pending messages without touching other wanted ones", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:602";
    const a = await addRequest(state, { actor, title: yTitle, units: [1, 2, 3] });
    await addStep(state, a, yTitle, 1, { key: "good", state: "downloading", progress: 512 });
    await dispatchRequestMessages(state);
    assert.equal((await telegramBodies(state, actor)).length, 1);
    const startedMid = (
      await state.pool.query("select mid from telegram_outbox where actor=$1", [actor])
    ).rows[0].mid as string;
    assert.match(startedMid, /^reqmsg_started_/);
    // A setback replaces the started message: no orphan pending started remains.
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged')",
      [a],
    );
    await dispatchRequestMessages(state);
    const rows = (
      await state.pool.query("select mid,body from telegram_outbox where actor=$1 order by id", [actor])
    ).rows as Array<{ mid: string; body: string }>;
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.mid, /^reqmsg_setback_/);
    assert.match(rows[0]!.body, /^The first copy of \*Y: The Last Man\* was damaged\./);
    // Another user and another request stay queued.
    const other = await addRequest(state, { actor: "telegram:603", title: yTitle, units: [1] });
    await addStep(state, other, yTitle, 1, { key: "other", state: "downloading", progress: 10 });
    await dispatchRequestMessages(state);
    // Shared ready download: two requests, one collected file.
    const s1 = await addRequest(state, {
      actor: "telegram:604",
      title: hawkeyeTitle,
      units: [1, 2],
      phase: "complete",
    });
    const s2 = await addRequest(state, {
      actor: "telegram:604",
      title: hawkeyeTitle,
      units: [3, 4],
      phase: "complete",
    });
    const parent = await addAsset(state, hawkeyeTitle, 1, "available");
    for (let unit = 2; unit <= 4; unit++) {
      const child = await addAsset(state, hawkeyeTitle, unit, "available");
      await state.pool.query("update assets set covered_by=$2 where id=$1", [child, parent]);
    }
    await dispatchRequestMessages(state);
    assert.equal((await telegramBodies(state, "telegram:604")).length, 1);
    // Cancel only the first request of the shared download: the message is still wanted.
    await state.pool.query("update searches set phase='cancelled' where request=$1", [s1]);
    await dispatchRequestMessages(state);
    assert.equal((await telegramBodies(state, "telegram:604")).length, 1);
    // Cancel the request that owned the started/setback message: all its pending rows go.
    await state.pool.query("update searches set phase='cancelled' where request=$1", [a]);
    await dispatchRequestMessages(state);
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and state='pending'", [actor])).rowCount,
      0,
    );
    assert.equal((await telegramBodies(state, "telegram:603")).length, 1);
    // Now cancel the second shared request too: its pending ready message goes.
    await state.pool.query("update searches set phase='cancelled' where request=$1", [s2]);
    await dispatchRequestMessages(state);
    assert.equal((await telegramBodies(state, "telegram:604")).length, 0);
  });
});

test("temporary failures send no setback; all codes and unknown codes get true causes", async () => {
  await withSchema(async (state) => {
    assert.equal(setbackCause("CHECKSUM"), "damaged");
    assert.equal(setbackCause("BAD_MAGIC_WRONG_TYPE"), "damaged");
    assert.equal(setbackCause("CONTENT_INCOMPLETE"), "incomplete");
    assert.equal(setbackCause("CONTENT_TINY_PAGES"), "incomplete");
    assert.equal(setbackCause("INTERRUPTED"), "incomplete");
    assert.equal(setbackCause("CONTENT_WRONG_WORK"), "wrong book");
    assert.equal(setbackCause("BAD_METADATA"), "wrong book");
    assert.equal(setbackCause("BAD_MAGIC_HTML"), "wrong book");
    assert.equal(setbackCause("SOURCE_GONE"), "source gone");
    assert.equal(setbackCause("PROVIDER_HTTP_4XX"), "source gone");
    assert.equal(setbackCause("TORRENT_MISSING"), "source gone");
    assert.equal(setbackCause("PROVIDER_TEMPORARY"), "didn't work");
    assert.equal(setbackCause("SOME_UNKNOWN_CODE"), "didn't work");
    assert.equal(
      setbackCause(
        "CONTENT_MISMATCH",
        "Content rejected for \"X\": reason=unsupported image page: Run/005.gif rule=unsupported-image-page entry=Run/005.gif",
      ),
      "unsupported pages",
    );
    assert.equal(
      setbackCause("UNSAFE_ARCHIVE", "Refused for \"X\": rule=unsupported-image-page entry=Run/005.gif"),
      "unsupported pages",
    );
    assert.equal(
      setbackCause(
        "CONTENT_WRONG_WORK",
        "Content rejected for \"X\": reason=different work rule=series entry=Run/001.cbz",
      ),
      "wrong series",
    );
    assert.equal(
      setbackCause(
        "CONTENT_MISMATCH",
        "Content rejected for \"X\": reason=ambiguous series for issue 1 rule=series entry=Run/001.cbz",
      ),
      "wrong series",
    );
    const actor = "telegram:605";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, request, yTitle, 1, {
      key: "temporary",
      state: "failed",
      progress: 0,
      error: "PROVIDER_TEMPORARY",
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'PROVIDER_TEMPORARY','retry')",
      [request],
    );
    await dispatchRequestMessages(state);
    assert.deepEqual(await telegramBodies(state, actor), []);
    // Unknown final code says "didn't work", nothing invented.
    const unknown = await addRequest(state, {
      actor,
      title: hawkeyeTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, unknown, hawkeyeTitle, 1, {
      key: "unknown",
      state: "failed",
      progress: 0,
      error: "MYSTERY_FAILURE",
    });
    await dispatchRequestMessages(state);
    const sent = await telegramBodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^The first copy of \*Hawkeye\* didn't work\. No other copy is available\./);
  });
});

test("transient provider HTTP failures stay quiet and permanent 4xx sends one source-gone setback", async () => {
  await withSchema(async (state) => {
    const transientActor = "telegram:609";
    const transient = await addRequest(state, {
      actor: transientActor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, transient, yTitle, 1, {
      key: "provider-http",
      state: "failed",
      progress: 0,
      error: "PROVIDER_HTTP",
    });
    await addStep(state, transient, yTitle, 2, {
      key: "provider-http-5xx",
      state: "failed",
      progress: 0,
      error: "PROVIDER_HTTP_5XX",
    });
    await dispatchRequestMessages(state);
    assert.deepEqual(await telegramBodies(state, transientActor), []);

    const permanentActor = "telegram:610";
    const permanent = await addRequest(state, {
      actor: permanentActor,
      title: hawkeyeTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, permanent, hawkeyeTitle, 1, {
      key: "provider-http-4xx",
      state: "failed",
      progress: 0,
      error: "PROVIDER_HTTP_4XX",
    });
    await dispatchRequestMessages(state);
    await dispatchRequestMessages(state);
    const permanentBodies = await telegramBodies(state, permanentActor);
    assert.equal(permanentBodies.length, 1);
    assert.match(
      permanentBodies[0]!,
      /^The first copy of \*Hawkeye\* came from a source that is gone\./,
    );

    const contentActor = "telegram:611";
    const content = await addRequest(state, {
      actor: contentActor,
      title: yTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       values($1,$2,1,'getcomics','/comics/bad/','Bad release','CONTENT_WRONG_WORK','reason=different work')`,
      [content, yTitle.id],
    );
    await dispatchRequestMessages(state);
    const contentBodies = await telegramBodies(state, contentActor);
    assert.equal(contentBodies.length, 1);
    assert.match(contentBodies[0]!, /^The first copy of \*Y: The Last Man\* was the wrong series\./);
  });
});

test("refusal messages say unsupported pages or wrong series without rule or entry names", async () => {
  await withSchema(async (state) => {
    const pagesActor = "telegram:607";
    const pages = await addRequest(state, {
      actor: pagesActor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, pages, yTitle, 1, {
      key: "unsupported-pages",
      state: "failed",
      progress: 0,
      error: "CONTENT_MISMATCH",
    });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CONTENT_MISMATCH',$2)", [
      pages,
      'Content rejected for "X": reason=unsupported image page: Run/005.gif rule=unsupported-image-page entry=Run/005.gif',
    ]);
    const seriesActor = "telegram:608";
    const series = await addRequest(state, {
      actor: seriesActor,
      title: hawkeyeTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, series, hawkeyeTitle, 1, {
      key: "wrong-series",
      state: "failed",
      progress: 0,
      error: "CONTENT_WRONG_WORK",
    });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CONTENT_WRONG_WORK',$2)", [
      series,
      'Content rejected for "X": reason=different work rule=series entry=Run/001.cbz',
    ]);
    await dispatchRequestMessages(state);
    const pageBodies = await telegramBodies(state, pagesActor);
    const seriesBodies = await telegramBodies(state, seriesActor);
    assert.equal(pageBodies.length, 1);
    assert.equal(seriesBodies.length, 1);
    assert.match(pageBodies[0]!, /^The first copy of \*Y: The Last Man\* had unsupported pages\./);
    assert.match(seriesBodies[0]!, /^The first copy of \*Hawkeye\* was the wrong series\./);
    for (const body of [pageBodies[0]!, seriesBodies[0]!])
      assert.doesNotMatch(body, /rule=|entry=|unsupported-image-page|005\.gif|different work/);
  });
});

test("old failed waiting request stays quiet at rollout but is told when it fails again", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:606";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, request, yTitle, 1, {
      key: "old",
      state: "failed",
      progress: 0,
      error: "CONTENT_INCOMPLETE",
    });
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    await state.pool.query("update requests set created=$2 where id=$1", [request, tenDaysAgo]);
    await state.pool.query("update searches set changed=$2 where request=$1", [request, tenDaysAgo]);
    await state.pool.query("update acquisition_steps set changed=$1 where request=$2", [
      tenDaysAgo,
      request,
    ]);
    await state.pool.query("delete from request_messages");
    await state.pool.query("delete from migrations where name='0133_request_messages.sql'");
    await state.migrate();
    await dispatchRequestMessages(state);
    assert.deepEqual(await telegramBodies(state, actor), []);
    // Failing again after the update is news and is told once.
    await state.pool.query(
      "update acquisition_steps set changed=now()+interval '1 second' where request=$1",
      [request],
    );
    await dispatchRequestMessages(state);
    await dispatchRequestMessages(state);
    const sent = await telegramBodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^The first copy of \*Y: The Last Man\* was incomplete\./);
  });
});

test("needsAnswer covers comic questions, conversations, review, held items and post-transfers", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:607";
    assert.equal(await needsAnswer(state.pool, actor), false);
    await state.pool.query(
      "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification) values($1,'Monsters','monsters','{}','h1','ambiguous','unsure')",
      [actor],
    );
    const intake = (await state.pool.query("select id from comic_intakes where actor=$1", [actor])).rows[0].id;
    await state.pool.query(
      "insert into comic_intake_questions(intake_id,actor,asked_at) values($1,$2,now())",
      [intake, actor],
    );
    assert.equal(await needsAnswer(state.pool, actor), true);

    const film = "telegram:608";
    await state.pool.query(
      "insert into conversations(actor,context) values($1,$2)",
      [film, JSON.stringify({ choices: [{ id: "film-1", season: 1, units: [1] }] })],
    );
    assert.equal(await needsAnswer(state.pool, film), true);

    const reviewActor = "telegram:609";
    const reviewReq = await addRequest(state, {
      actor: reviewActor,
      title: yTitle,
      units: [1],
      phase: "review",
    });
    assert.equal(await needsAnswer(state.pool, reviewActor), true);
    await state.pool.query("update searches set phase='transferring' where request=$1", [reviewReq]);
    assert.equal(await needsAnswer(state.pool, reviewActor), false);

    const heldActor = "telegram:610";
    const heldReq = await addRequest(state, {
      actor: heldActor,
      title: hawkeyeTitle,
      units: [1],
      phase: "processing",
    });
    await addAsset(state, hawkeyeTitle, 1, "held");
    assert.equal(await needsAnswer(state.pool, heldActor), true);
    await state.pool.query("update assets set state='available' where title=$1", [hawkeyeTitle.id]);
    assert.equal(await needsAnswer(state.pool, heldActor), false);
    const heldAsset = (await state.pool.query("select id from assets where title=$1", [hawkeyeTitle.id])).rows[0].id;
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,'test-post','{}','{}',1,true)",
      [heldReq],
    );
    await state.pool.query(
      "insert into post_transfers(request,asset,key,revision,state) values($1,$2,'test-post',1,'held')",
      [heldReq, heldAsset],
    );
    assert.equal(await needsAnswer(state.pool, heldActor), true);

    // Daily summary omits the closing line for an open film question.
    const summaryActor = "telegram:611";
    const ready = await addRequest(state, {
      actor: summaryActor,
      title: yTitle,
      units: [1],
      phase: "complete",
    });
    await addAsset(state, yTitle, 1, "available");
    await state.pool.query(
      "insert into conversations(actor,context) values($1,$2)",
      [summaryActor, JSON.stringify({ choices: [{ id: "film-2", season: 1, units: [1] }] })],
    );
    const due = new Date();
    due.setHours(20, 0, 0, 0);
    assert.equal(await dispatchDailySummary(state, { now: due, force: true }), 1);
    const summary = (await telegramBodies(state, summaryActor))[0]!;
    assert.match(summary, /^Today: 1 ready/);
    assert.doesNotMatch(summary, /Nothing needs an answer from you\./);
    assert.ok(ready);
  });
});

test("next search time is shortly when due is past and tomorrow only across local midnight, surviving restart", async () => {
  await withSchema(async (state, reopen) => {
    const now = new Date(2026, 0, 1, 23, 59, 0);
    assert.equal(nextSearchText("searching", undefined, now), "shortly");
    assert.equal(nextSearchText("waiting", new Date(2026, 0, 1, 23, 0, 0), now), "shortly");
    assert.equal(
      nextSearchText("waiting", new Date(2026, 0, 2, 0, 5, 0), now),
      "tomorrow at 12:05 AM",
    );
    assert.equal(
      nextSearchText("waiting", new Date(2026, 0, 1, 23, 59, 30), now),
      "at 11:59 PM",
    );
    const actor = "telegram:612";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() - 60_000).toISOString(),
    });
    await addStep(state, request, yTitle, 1, {
      key: "old",
      state: "failed",
      progress: 0,
      error: "CHECKSUM",
    });
    await dispatchRequestMessages(state);
    const first = (await telegramBodies(state, actor))[0]!;
    assert.match(first, /I'll search again shortly\./);
    const next = await reopen();
    await dispatchRequestMessages(next);
    assert.deepEqual(await telegramBodies(next, actor), [first]);
  });
});

test("a cancelled then restarted request is not silent; old CANCELLED log does not count forever", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:613";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "searching",
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CANCELLED','old cancel')",
      [request],
    );
    await addStep(state, request, yTitle, 1, { key: "good", state: "downloading", progress: 512 });
    await dispatchRequestMessages(state);
    const sent = await telegramBodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^Getting \*Y: The Last Man\*:/);
    // Currently cancelled still stays silent and removes pending.
    const cancelled = await addRequest(state, {
      actor: "telegram:614",
      title: yTitle,
      units: [1],
      phase: "cancelled",
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CANCELLED','cancel')",
      [cancelled],
    );
    await addStep(state, cancelled, yTitle, 1, { key: "good", state: "downloading", progress: 512 });
    await dispatchRequestMessages(state);
    assert.deepEqual(await telegramBodies(state, "telegram:614"), []);
  });
});

test("two workers dispatching at once never duplicate a message", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:615";
    const request = await addRequest(state, {
      actor,
      title: hawkeyeTitle,
      units: [1, 2],
      phase: "complete",
    });
    await addAsset(state, hawkeyeTitle, 1, "available");
    await addAsset(state, hawkeyeTitle, 2, "available");
    const results = await Promise.all([
      dispatchRequestMessages(state),
      dispatchRequestMessages(state),
    ]);
    assert.ok(results[0]! >= 1);
    assert.equal((await telegramBodies(state, actor)).length, 1);
    assert.equal(
      (await state.pool.query("select 1 from request_messages where request=$1 and kind='ready'", [request])).rowCount,
      1,
    );
  });
});

test("very long titles and markup in listing names stay bounded and plain", () => {
  const long = "A".repeat(600);
  const started = startedBody({ title: long, kind: "comic", complete: true, bytes: 1024 ** 3 });
  assert.ok(started.startsWith("Getting *AAAA"));
  assert.ok(started.length < 400);
  assert.ok(started.includes("…"));
  assert.ok(!started.includes("\n"));
  const question = questionBody({
    title: "Monsters <script>alert(1)</script>",
    choices: [
      { label: "<b>Bold</b> *name* & more\n2. Injected line", best: true },
      { label: "Another <img src=x>" },
    ],
  });
  const lines = question.split("\n");
  // Header, two numbered choices, one blank separator, reply.
  assert.equal(lines.length, 5);
  assert.equal(lines[3], "");
  assert.match(lines[1]!, /^1\. <b>Bold<\/b> \*name\* & more 2\. Injected line \(best match\)$/);
  assert.match(lines[2]!, /^2\. Another <img src=x>$/);
  assert.ok(question.includes("Which *Monsters <script>alert(1)</script>*?"));
});

test("download progress then completion drops the pending started message before ready", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:620";
    const request = await addRequest(state, {
      actor,
      title: hawkeyeTitle,
      units: [1, 2],
      phase: "processing",
      notified: false,
    });
    await addStep(state, request, hawkeyeTitle, 1, {
      key: "hawkeye",
      state: "downloading",
      progress: 512,
    });
    await dispatchRequestMessages(state);
    const started = (
      await state.pool.query("select mid from telegram_outbox where actor=$1 and state='pending'", [actor])
    ).rows as Array<{ mid: string }>;
    assert.equal(started.length, 1);
    assert.match(started[0]!.mid, /^reqmsg_started_/);
    // Download finishes: assets become available, step is gone, search complete.
    await state.pool.query("delete from acquisition_steps where request=$1", [request]);
    await state.pool.query("delete from discoveries where request=$1", [request]);
    const unitOne = (
      await state.pool.query("select id from assets where title=$1 and unit=1", [hawkeyeTitle.id])
    ).rows[0].id as string;
    await state.pool.query("update assets set state='available',hash=$2 where id=$1", [
      unitOne,
      "hash-hawkeye-1",
    ]);
    await addAsset(state, hawkeyeTitle, 2, "available");
    await state.pool.query("update searches set phase='complete' where request=$1", [request]);
    await dispatchRequestMessages(state);
    const rows = (
      await state.pool.query(
        "select mid,body,state from telegram_outbox where actor=$1 and state='pending' order by id",
        [actor],
      )
    ).rows as Array<{ mid: string; body: string; state: string }>;
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.mid, /^reqmsg_ready_/);
    assert.equal(rows[0]!.body, "*Hawkeye* #1–2 is ready in Komga. All 2 issues are there.");
    assert.deepEqual(
      (await state.pool.query("select mid,state,request from telegram_outbox where actor=$1 and mid like 'reqmsg_started_%'", [actor])).rows,
      [],
    );
  });
});

test("worker completion drops the pending started message in its transaction", async () => {
  await withSchema(async (state) => {
    const actor = "local";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "processing",
      notified: false,
    });
    await addStep(state, request, yTitle, 1, {
      key: "y",
      state: "downloading",
      progress: 512,
    });
    await dispatchRequestMessages(state);
    assert.equal(
      (await state.pool.query("select 1 from actor_notices where actor=$1 and mid like 'reqmsg_started_%' and delivered is null", [actor])).rowCount,
      1,
    );
    await state.pool.query("delete from acquisition_steps where request=$1", [request]);
    await state.pool.query("delete from discoveries where request=$1", [request]);
    const unitOne = (
      await state.pool.query("select id from assets where title=$1 and unit=1", [yTitle.id])
    ).rows[0].id as string;
    await state.pool.query("update assets set state='available',hash=$2 where id=$1", [
      unitOne,
      "hash-y-1",
    ]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,'hash-y-1','test',1,'{}'::jsonb)",
      [unitOne],
    );
    await addAsset(state, yTitle, 2, "available", true);
    const pipeline = new Pipeline(state, {} as never);
    pipeline.storage.verify = async () => ({ free: 1e11, total: 2e11 });
    try {
      await pipeline.deliver();
    } finally {
      await pipeline.close();
    }
    assert.equal(
      (await state.pool.query("select 1 from actor_notices where actor=$1 and mid like 'reqmsg_started_%' and delivered is null", [actor])).rowCount,
      0,
    );
    const notices = (
      await state.pool.query("select body from notices where request=$1", [request])
    ).rows as Array<{ body: string }>;
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.body, "*Y: The Last Man* #1–2 is ready in Komga. All 2 issues are there.");
  });
});

test("/cancel atomically drops pending started messages before replies are delivered", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:621";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "transferring",
    });
    await addStep(state, request, yTitle, 1, {
      key: "y",
      state: "downloading",
      progress: 512,
    });
    await dispatchRequestMessages(state);
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and mid like 'reqmsg_started_%' and state='pending'", [actor])).rowCount,
      1,
    );
    const reply = await state.tx((db) => control(db, actor, "/cancel " + request.slice(0, 8)));
    assert.match(reply, /Search cancelled/);
    // Still inside the same transaction boundary: no stale started row can be delivered.
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and mid like 'reqmsg_%' and state='pending'", [actor])).rowCount,
      0,
    );
    await dispatchRequestMessages(state);
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and state='pending'", [actor])).rowCount,
      0,
    );
  });
});

test("completion committed between steps select and emit never queues a stale started message", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:622";
    const request = await addRequest(state, {
      actor,
      title: hawkeyeTitle,
      units: [1, 2],
      phase: "processing",
      notified: false,
    });
    await addStep(state, request, hawkeyeTitle, 1, {
      key: "hawkeye",
      state: "downloading",
      progress: 512,
    });
    const unitOne = (
      await state.pool.query("select id from assets where title=$1 and unit=1", [hawkeyeTitle.id])
    ).rows[0].id as string;
    await state.pool.query("update assets set state='available',hash=$2 where id=$1", [
      unitOne,
      "hash-hawkeye-1",
    ]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,'hash-hawkeye-1','test',1,'{}'::jsonb)",
      [unitOne],
    );
    await addAsset(state, hawkeyeTitle, 2, "available", true);
    // Interleaving: dispatch has read the downloading step, then completion
    // commits before dispatch's emit transaction begins.
    let injected = false;
    const originalTx = state.tx.bind(state) as (...args: never[]) => Promise<unknown>;
    const tx = state.tx.bind(state);
    state.tx = (async (fn: Parameters<State["tx"]>[0]) => {
      if (!injected) {
        injected = true;
        await tx(async (db) => {
          await db.query("update searches set phase='complete' where request=$1", [request]);
          await db.query("delete from acquisition_steps where request=$1", [request]);
          await dropPendingProgressMessages(db, request);
        });
      }
      return tx(fn);
    }) as State["tx"];
    await dispatchRequestMessages(state);
    state.tx = tx;
    void originalTx;
    const rows = (
      await state.pool.query(
        "select mid,body,state from telegram_outbox where actor=$1 and state='pending' order by id",
        [actor],
      )
    ).rows as Array<{ mid: string; body: string; state: string }>;
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.mid, /^reqmsg_ready_/);
    assert.equal(rows[0]!.body, "*Hawkeye* #1–2 is ready in Komga. All 2 issues are there.");
    assert.equal(
      (await state.pool.query("select 1 from telegram_outbox where actor=$1 and mid like 'reqmsg_started_%'", [actor])).rowCount,
      0,
    );
    const sends: string[] = [];
    await deliverReplies(state, {
      send: async (_actor, body) => {
        sends.push(body);
      },
    });
    assert.deepEqual(sends, ["*Hawkeye* #1–2 is ready in Komga. All 2 issues are there."]);
  });
});
test("durable content rejection sends one actionable setback per request even without a failed step row", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:623";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       values($1,$2,1,'getcomics','/x/','Y #1','BAD_METADATA','wrong issue')`,
      [request, yTitle.id],
    );
    // No acquisition_steps row at all: the durable rejection alone is enough.
    await dispatchRequestMessages(state);
    await dispatchRequestMessages(state);
    const sent = await telegramBodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(
      sent[0]!,
      /^The copy of \*Y: The Last Man\* was the wrong issue\. No other copy is available\. I'll search again .+\. You don't need to do anything\.$/,
    );
    assert.doesNotMatch(sent[0]!, /rule=|entry=|\/x\//);

    // A shared-release victim gets its own durable rejection and message.
    const victimActor = "telegram:624";
    const victim = await addRequest(state, {
      actor: victimActor,
      title: yTitle,
      units: [2],
      phase: "transferring",
      due: new Date().toISOString(),
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       values($1,$2,1,'getcomics','/x/','Y #1','CONTENT_INCOMPLETE','missing issues 2')`,
      [victim, yTitle.id],
    );
    await dispatchRequestMessages(state);
    await dispatchRequestMessages(state);
    const victimSent = await telegramBodies(state, victimActor);
    assert.equal(victimSent.length, 1);
    assert.match(victimSent[0]!, /^The first copy of \*Y: The Last Man\* was incomplete\./);

    // A started replacement keeps the alternative wording instead of "no other copy".
    const replacementActor = "telegram:625";
    const replacement = await addRequest(state, {
      actor: replacementActor,
      title: hawkeyeTitle,
      units: [1],
      phase: "transferring",
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason,created)
       values($1,$2,1,'getcomics','/h/','Hawkeye #1','CONTENT_MISMATCH','wrong issue',now()-interval '1 minute')`,
      [replacement, hawkeyeTitle.id],
    );
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CONTENT_MISMATCH',$2)",
      [replacement, 'Content rejected for "X": reason=wrong issue'],
    );
    await addStep(state, replacement, hawkeyeTitle, 1, {
      key: "replacement",
      state: "downloading",
      progress: 512,
      revision: 2,
    });
    await dispatchRequestMessages(state);
    const replacementSent = await telegramBodies(state, replacementActor);
    assert.equal(replacementSent.length, 1);
    assert.equal(
      replacementSent[0],
      "The copy of *Hawkeye* was the wrong issue. I'm downloading the #1 issue instead. You don't need to do anything.",
    );
  });
});

test("owner /retry clears durable content rejections for that request only", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:626";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    const sameTitleOther = await addRequest(state, {
      actor: "telegram:627",
      title: yTitle,
      units: [2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    const otherTitle = await addRequest(state, {
      actor: "telegram:630",
      title: hawkeyeTitle,
      units: [1],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    for (const [id, title] of [
      [request, yTitle],
      [sameTitleOther, yTitle],
      [otherTitle, hawkeyeTitle],
    ] as const)
      await state.pool.query(
        `insert into content_rejections
           (request,title_id,season,provider,ref,release_name,code,reason)
         values($1,$2,1,'getcomics','/x/',$3,'CONTENT_WRONG_WORK','different work')`,
        [id, title.id, title.name + " #1"],
      );
    const reply = await state.tx((db) => control(db, actor, "/retry " + request.slice(0, 8)));
    assert.match(reply, /Search queued again/);
    for (const id of [request, sameTitleOther])
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int n from content_rejections where request=$1",
            [id],
          )
        ).rows[0].n,
        0,
        "same-title rejection cleared",
      );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from content_rejections where request=$1",
          [otherTitle],
        )
      ).rows[0].n,
      1,
      "unrelated title stays blocked",
    );
    assert.equal(
      (
        await state.pool.query("select count(*)::int n from content_rejections")
      ).rows[0].n,
      1,
    );
  });
});

test("newer failure and active replacement suppress stale content setbacks", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:628";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason,created)
       values($1,$2,1,'getcomics','/old/','Y #1','BAD_METADATA','wrong issue',now()-interval '1 minute')`,
      [request, yTitle.id],
    );
    await addStep(state, request, yTitle, 1, {
      key: "newer-failure",
      state: "failed",
      progress: 0,
      error: "BAD_MAGIC",
      changed: new Date().toISOString(),
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'BAD_MAGIC',$2)",
      [request, "Approved download dropped: the file was not a readable ZIP or RAR archive."],
    );
    await dispatchRequestMessages(state);
    const sent = await telegramBodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^The first copy of \*Y: The Last Man\* was damaged\./);
    assert.doesNotMatch(sent[0]!, /wrong issue/);

    const replacementActor = "telegram:629";
    const replacement = await addRequest(state, {
      actor: replacementActor,
      title: hawkeyeTitle,
      units: [1],
      phase: "transferring",
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason,created)
       values($1,$2,1,'getcomics','/h/','Hawkeye #1','BAD_METADATA','wrong issue',now()-interval '1 minute')`,
      [replacement, hawkeyeTitle.id],
    );
    await addStep(state, replacement, hawkeyeTitle, 1, {
      key: "replacement-planning",
      state: "planned",
      progress: 0,
      revision: 2,
    });
    await dispatchRequestMessages(state);
    assert.deepEqual(await telegramBodies(state, replacementActor), []);
  });
});

test("refusal reasons map to accurate issue, edition and incomplete causes", () => {
  for (const detail of [
    'Content rejected for "X": reason=single issue of a series',
    'Content rejected for "X": reason=issue 1 year does not match the run',
  ]) {
    assert.equal(setbackCause("BAD_METADATA", detail), "wrong issue", detail);
  }
  for (const detail of [
    'Content rejected for "X": reason=duplicate volume 2',
    'Content rejected for "X": reason=not one complete book',
  ]) {
    assert.equal(setbackCause("BAD_METADATA", detail), "wrong edition", detail);
  }
  for (const detail of [
    "Approved download dropped for \"X\": the file contains another work (duplicate volume 2).",
    "Approved download dropped for \"X\": ambiguous series for issue 1 (ambiguous series for issue 1).",
  ]) {
    assert.equal(
      setbackCause("CONTENT_MISMATCH", detail),
      detail.includes("duplicate volume") ? "wrong edition" : "wrong series",
      detail,
    );
  }
  assert.equal(
    setbackCause("CONTENT_INCOMPLETE", 'Content rejected for "X": reason=one volume cannot cover a run'),
    "incomplete",
  );
  assert.equal(
    setbackBody({ title: "X", cause: "wrong edition" }),
    "The first copy of *X* was the wrong edition. No other copy is available. You don't need to do anything.",
  );
});

test("already superseded request messages are not churned by cleanup passes", async () => {
  await withSchema(async (state) => {
    const request = await addRequest(state, {
      actor: "local",
      title: hawkeyeTitle,
      units: [1],
      phase: "complete",
    });
    await state.pool.query(
      "insert into request_messages(actor,topic,kind,mid,body,request,state,updated) values('local',$1,'baseline','reqmsg_baseline','baseline',$2,'superseded','2026-01-01T00:00:00Z')",
      [`request:${request}:progress`, request],
    );
    const before = (
      await state.pool.query("select updated from request_messages where request=$1", [request])
    ).rows[0].updated as Date;
    await state.tx(async (db) => dropPendingProgressMessages(db, request));
    await state.tx(async (db) => dropCancelledRequestMessages(db, request));
    const after = (
      await state.pool.query("select updated from request_messages where request=$1", [request])
    ).rows[0].updated as Date;
    assert.equal(new Date(after).toISOString(), new Date(before).toISOString());
  });
});
