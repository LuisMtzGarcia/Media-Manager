import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import type { Title } from "../packages/core/catalog";
import {
  dailySummaryBody,
  dispatchDailySummary,
  dispatchRequestMessages,
  questionBody,
  readyBody,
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
const blameTitle: Title = {
  id: "test-blame-master",
  name: "Blame!: Master Edition",
  year: 2016,
  kind: "manga",
  aliases: [],
};
void blameTitle;
const hawkeyeTitle: Title = {
  id: "test-hawkeye",
  name: "Hawkeye",
  year: 2012,
  kind: "comic",
  aliases: [],
};
void hawkeyeTitle;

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
  },
) {
  const id = input.id ?? crypto.randomUUID();
  await seedTitle(state, input.title);
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)",
    [id, input.actor, input.title.id, input.units],
  );
  await state.pool.query(
    "insert into searches(request,phase,revision,summary,changed) values($1,$2,$3,'',$4)",
    [id, input.phase ?? "transferring", input.revision ?? 1, new Date().toISOString()],
  );
  if (input.due)
    await state.pool.query("update searches set due=$2 where request=$1", [id, input.due]);
  return id;
}

async function addAsset(state: State, title: Title, unit: number, stateName = "needs_source") {
  const row = await state.pool.query(
    "insert into assets(title,season,unit,state) values($1,1,$2,$3) returning id",
    [title.id, unit, stateName],
  );
  return row.rows[0].id as string;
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
  const asset =
    found.rows[0]?.id ?? (await addAsset(state, title, unit));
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

async function bodies(state: State, actor: string) {
  return (
    await state.pool.query(
      "select body from telegram_outbox where actor=$1 order by id",
      [actor],
    )
  ).rows.map((row) => row.body as string);
}

test("setback is sent only after the replacement download has really started", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:501";
    const request = await addRequest(state, { actor, title: yTitle, units: Array.from({ length: 60 }, (_, i) => i + 1) });
    await addStep(state, request, yTitle, 1, {
      key: "first-copy",
      state: "failed",
      progress: 0,
      error: "CHECKSUM",
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged')",
      [request],
    );
    // Replacement planned, but no bytes yet: still nothing.
    await addStep(state, request, yTitle, 1, {
      key: "replacement",
      state: "planned",
      progress: 0,
      revision: 2,
      release: { bytes: 2_000_000_000, coverage: Array.from({ length: 60 }, (_, i) => i + 1) },
    });
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), []);
    // Bytes arrive: now the setback is true and sent once.
    await state.pool.query(
      "update acquisition_steps set state='downloading',progress=4096,changed=now() where request=$1 and key='replacement'",
      [request],
    );
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), [
      "The first copy of *Y: The Last Man* was damaged. I'm downloading the #1–60 set instead. You don't need to do anything.",
    ]);
  });
});

test("setback states each true cause in plain words", () => {
  assert.equal(setbackCause("CHECKSUM"), "damaged");
  assert.equal(setbackCause("BAD_MAGIC"), "damaged");
  assert.equal(setbackCause("INTERRUPTED"), "incomplete");
  assert.equal(setbackCause("CONTENT_INCOMPLETE"), "incomplete");
  assert.equal(setbackCause("CONTENT_WRONG_WORK"), "wrong book");
  assert.equal(setbackCause("BAD_METADATA"), "wrong book");
  assert.equal(setbackCause("SOURCE_GONE"), "source gone");
  assert.match(
    setbackBody({ title: "X", cause: "incomplete", replacement: { units: [1, 2, 3], kind: "comic" } }),
    /The first copy of \*X\* was incomplete\. I'm downloading the #1–3 set instead\. You don't need to do anything\./,
  );
  assert.match(
    setbackBody({ title: "X", cause: "wrong book", replacement: { units: [1], kind: "comic" } }),
    /The copy of \*X\* was the wrong book\. I'm downloading the #1 issue instead\./,
  );
  assert.match(
    setbackBody({ title: "X", cause: "source gone", replacement: { units: [1, 2], kind: "comic" } }),
    /came from a source that is gone\./,
  );
});

test("setback without another copy says so and when the next search is", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:502";
    const request = await addRequest(state, {
      actor,
      title: yTitle,
      units: [1, 2],
      phase: "waiting",
      due: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    });
    await addStep(state, request, yTitle, 1, {
      key: "only-copy",
      state: "failed",
      progress: 0,
      error: "CONTENT_INCOMPLETE",
    });
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'CONTENT_INCOMPLETE','incomplete')",
      [request],
    );
    await dispatchRequestMessages(state);
    const sent = await bodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^The first copy of \*Y: The Last Man\* was incomplete\. No other copy is available\. I'll search again .+\. You don't need to do anything\.$/);
  });
});

test("several failures close together make one message that replaces the older one", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:503";
    const request = await addRequest(state, { actor, title: yTitle, units: [1, 2, 3, 4] });
    await addStep(state, request, yTitle, 1, { key: "bad-1", state: "failed", progress: 0, error: "CHECKSUM" });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged')", [request]);
    await addStep(state, request, yTitle, 1, { key: "bad-2", state: "failed", progress: 0, error: "INTERRUPTED" });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'INTERRUPTED','cut off')", [request]);
    await addStep(state, request, yTitle, 1, { key: "good", state: "downloading", progress: 100, revision: 2 });
    await dispatchRequestMessages(state);
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged again')", [request]);
    await dispatchRequestMessages(state);
    const sent = await bodies(state, actor);
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0],
      "The first copy of *Y: The Last Man* was damaged. I'm downloading the #1–4 set instead. You don't need to do anything.",
    );
  });
});

test("worker restart never sends a request message twice", async () => {
  await withSchema(async (state, reopen) => {
    const actor = "telegram:504";
    const request = await addRequest(state, { actor, title: yTitle, units: [1, 2, 3] });
    await addStep(state, request, yTitle, 1, { key: "bad", state: "failed", progress: 0, error: "CHECKSUM" });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged')", [request]);
    await addStep(state, request, yTitle, 1, { key: "good", state: "downloading", progress: 512, revision: 2 });
    await dispatchRequestMessages(state);
    assert.equal((await bodies(state, actor)).length, 1);
    const next = await reopen();
    await dispatchRequestMessages(next);
    await dispatchRequestMessages(next);
    assert.equal((await bodies(next, actor)).length, 1);
  });
});

test("cancelled request sends no message and removes a pending one", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:505";
    const request = await addRequest(state, { actor, title: yTitle, units: [1, 2, 3] });
    await addStep(state, request, yTitle, 1, { key: "bad", state: "failed", progress: 0, error: "CHECKSUM" });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CHECKSUM','damaged')", [request]);
    await addStep(state, request, yTitle, 1, { key: "good", state: "downloading", progress: 512, revision: 2 });
    await dispatchRequestMessages(state);
    assert.equal((await bodies(state, actor)).length, 1);
    await state.pool.query("update searches set phase='cancelled' where request=$1", [request]);
    await dispatchRequestMessages(state);
    // Pending message for the cancelled request is removed, never sent.
    assert.equal((await state.pool.query("select 1 from telegram_outbox where actor=$1 and state='pending'", [actor])).rowCount, 0);
    assert.equal((await bodies(state, actor)).length, 0);
    // While the current state is cancelled no new message is queued.
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CANCELLED','cancelled')", [request]);
    await dispatchRequestMessages(state);
    assert.equal((await bodies(state, actor)).length, 0);
    // A restarted request (current state searching) is not silenced by the old log.
    await state.pool.query("update searches set phase='searching' where request=$1", [request]);
    await dispatchRequestMessages(state);
    assert.equal((await bodies(state, actor)).length, 1);
  });
});

test("started message waits for bytes and names only known size and completeness", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:506";
    const request = await addRequest(state, { actor, title: blameTitle, units: [1, 2, 3, 4, 5] });
    await addStep(state, request, blameTitle, 1, {
      key: "blame",
      state: "downloading",
      progress: 0,
      release: { bytes: 5_900_000_000, coverage: [1, 2, 3, 4, 5] },
    });
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), []);
    await state.pool.query("update acquisition_steps set progress=1024 where request=$1", [request]);
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), [
      'Getting *Blame!: Master Edition*: complete, 5.5 GB. I\'ll tell you when it\'s ready to read. Reply "cancel" to stop.',
    ]);
    assert.equal(
      startedBody({ title: "X", kind: "movie" }),
      'Getting *X*. I\'ll tell you when it\'s ready to watch. Reply "cancel" to stop.',
    );
  });
});

test("question is numbered with the best answer first", () => {
  const body = questionBody({
    title: "Monsters",
    choices: [
      { label: "Barry Windsor-Smith, 2021, one book", best: true },
      { label: "A different series called *Monsters*" },
    ],
  });
  assert.equal(
    body,
    "Which *Monsters*?\n1. Barry Windsor-Smith, 2021, one book (best match)\n2. A different series called *Monsters*\n\nReply 1 or 2.",
  );
});

test("ready message waits for the library and uses the real count", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:507";
    const request = await addRequest(state, {
      actor,
      title: hawkeyeTitle,
      units: Array.from({ length: 22 }, (_, i) => i + 1),
      phase: "processing",
    });
    for (let unit = 1; unit <= 22; unit++) await addAsset(state, hawkeyeTitle, unit, "available");
    // Not complete yet: the library has not confirmed it.
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), []);
    await state.pool.query("update searches set phase='complete' where request=$1", [request]);
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), [
      "*Hawkeye* #1–22 is ready in Komga. All 22 issues are there.",
    ]);
  });
});

test("collected editions never get a wrong issue count", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:508";
    await addRequest(state, {
      actor,
      title: yTitle,
      units: Array.from({ length: 60 }, (_, i) => i + 1),
      phase: "complete",
    });
    const parent = await addAsset(state, yTitle, 1, "available");
    for (let unit = 2; unit <= 60; unit++) {
      const child = await addAsset(state, yTitle, unit, "available");
      await state.pool.query("update assets set covered_by=$2 where id=$1", [child, parent]);
    }
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), ["*Y: The Last Man* is ready in Komga."]);
    assert.equal(
      readyBody({ title: "Film", kind: "movie" }),
      "*Film* is ready in Jellyfin.",
    );
    assert.equal(
      readyBody({ title: "Show", kind: "tv", season: 1, availableCount: 8 }),
      "*Show* is ready in Jellyfin. All 8 episodes are there.",
    );
  });
});

test("two requests served by one download get one ready message", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:509";
    const first = await addRequest(state, { actor, title: hawkeyeTitle, units: [1, 2, 3], phase: "complete" });
    const second = await addRequest(state, { actor, title: hawkeyeTitle, units: [4, 5, 6], phase: "complete" });
    const parent = await addAsset(state, hawkeyeTitle, 1, "available");
    for (let unit = 2; unit <= 6; unit++) {
      const child = await addAsset(state, hawkeyeTitle, unit, "available");
      await state.pool.query("update assets set covered_by=$2 where id=$1", [child, parent]);
    }
    await dispatchRequestMessages(state);
    const sent = await bodies(state, actor);
    // Both requests resolve to the same collected file: one message.
    assert.deepEqual(sent, ["*Hawkeye* is ready in Komga."]);
    assert.ok(first && second);
  });
});

test("daily summary waits for 20:00 local, skips no news and ends honestly", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:510";
    const request = await addRequest(state, { actor, title: hawkeyeTitle, units: [1], phase: "complete" });
    await addAsset(state, hawkeyeTitle, 1, "available");
    const early = new Date();
    early.setHours(19, 0, 0, 0);
    assert.equal(await dispatchDailySummary(state, { now: early }), 0);
    assert.deepEqual(await bodies(state, actor), []);
    const due = new Date();
    due.setHours(20, 0, 0, 0);
    assert.equal(await dispatchDailySummary(state, { now: due }), 1);
    const sent = await bodies(state, actor);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^Today: 1 ready, 0 downloading, 0 still searching\./);
    assert.match(sent[0]!, /\nReady: \*Hawkeye\*\./);
    assert.match(sent[0]!, /\nNothing needs an answer from you\.$/);
    // Same day again: skipped.
    assert.equal(await dispatchDailySummary(state, { now: due }), 0);
    // A quiet day with no requests has no summary.
    const other = "telegram:511";
    const quiet = await dispatchDailySummary(state, { now: due });
    assert.equal(quiet, 0);
    assert.deepEqual(await bodies(state, other), []);
    // Needs an answer: ending line is omitted.
    await state.pool.query(
      "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification) values($1,'Monsters','monsters','{}','h','ambiguous','unsure')",
      [actor],
    );
    const intake = (await state.pool.query("select id from comic_intakes where actor=$1", [actor])).rows[0].id;
    await state.pool.query(
      "insert into comic_intake_questions(intake_id,actor,asked_at) values($1,$2,now())",
      [intake, actor],
    );
    const nextDay = new Date(due);
    nextDay.setDate(due.getDate() + 1);
    await state.pool.query("update searches set changed=$2 where request=$1", [request, nextDay.toISOString()]);
    await dispatchDailySummary(state, { now: nextDay });
    const after = await bodies(state, actor);
    assert.equal(after.length, 2);
    assert.doesNotMatch(after[1]!, /Nothing needs an answer from you\./);
    assert.equal(
      dailySummaryBody({ ready: 0, downloading: 0, searching: 0, needsAnswer: false }),
      "Today: 0 ready, 0 downloading, 0 still searching.\nNothing needs an answer from you.",
    );
  });
});

test("first start after migration 0133 sends no late messages for old rows and first summary counts only new news", async () => {
  await withSchema(async (state) => {
    const actor = "telegram:520";
    const oldActive = await addRequest(state, { actor, title: yTitle, units: [1, 2, 3] });
    await addStep(state, oldActive, yTitle, 1, { key: "old-fail", state: "failed", progress: 0, error: "CHECKSUM" });
    await state.pool.query("insert into search_log(request,code,detail) values($1,'CHECKSUM','old damage')", [oldActive]);
    await addStep(state, oldActive, yTitle, 1, { key: "old-good", state: "downloading", progress: 900, revision: 2 });
    const oldDone = await addRequest(state, { actor, title: hawkeyeTitle, units: [1, 2], phase: "complete" });
    await addAsset(state, hawkeyeTitle, 1, "available");
    await addAsset(state, hawkeyeTitle, 2, "available");
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await state.pool.query("update requests set created=$2 where id=any($1::uuid[])", [[oldActive, oldDone], past]);
    await state.pool.query("update searches set changed=$2 where request=any($1::uuid[])", [[oldActive, oldDone], past]);
    await state.pool.query("update acquisition_steps set changed=$1", [past]);
    // Simulate old rows existing before migration 0133 is applied.
    await state.pool.query("delete from request_messages");
    await state.pool.query("delete from migrations where name='0133_request_messages.sql'");
    await state.migrate();
    await dispatchRequestMessages(state);
    assert.deepEqual(await bodies(state, actor), []);
    const due = new Date();
    due.setHours(20, 0, 0, 0);
    assert.equal(await dispatchDailySummary(state, { now: due }), 0);
    assert.deepEqual(await bodies(state, actor), []);
    // News after the update is reported, and the first summary counts only it.
    const nyx: Title = { id: "test-nyx", name: "NYX", year: 2003, kind: "comic", aliases: [] };
    const fresh = await addRequest(state, { actor, title: nyx, units: [1, 2, 3], phase: "complete" });
    await addAsset(state, nyx, 1, "available");
    await addAsset(state, nyx, 2, "available");
    await addAsset(state, nyx, 3, "available");
    await dispatchRequestMessages(state);
    const ready = await bodies(state, actor);
    assert.deepEqual(ready, ["*NYX* #1–3 is ready in Komga. All 3 issues are there."]);
    await state.pool.query("update searches set changed=now()+interval '1 second' where request=$1", [fresh]);
    assert.equal(await dispatchDailySummary(state, { now: due }), 1);
    const all = await bodies(state, actor);
    assert.equal(all.length, 2);
    assert.match(all[1]!, /^Today: 1 ready, 0 downloading, 0 still searching\./);
    assert.match(all[1]!, /Ready: \*NYX\*\./);
    assert.doesNotMatch(all[1]!, /Hawkeye|Y: The Last Man/);
  });
});