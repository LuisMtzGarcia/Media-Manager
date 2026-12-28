import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { Diagnostics } from "../packages/core/diagnostics";
import { deliverAlerts } from "../packages/core/controls";
import { markAlertsSeen } from "../apps/manager/chat";
import { Requests } from "../packages/core/requests";
import { FIXTURE_IDS, seedReadinessFixtures } from "./readiness-fixtures";
import {
  consume,
  deliverReplies,
  listen,
  Telegram,
  TelegramConfigError,
  type Messenger,
  type Update,
} from "../packages/core/telegram";

const message = (update_id: number, actor: number, text: string): Update => ({
  update_id,
  message: { text, from: { id: actor }, chat: { id: actor, type: "private" } },
});

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    return await fn(state);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

function fakeBot(
  updates: Update[],
  options: { fail?: (actor: string) => boolean; ignoreOffset?: boolean } = {},
) {
  const sends: { actor: string; body: string }[] = [];
  const polls: number[] = [];
  const bot: Messenger = {
    async poll(offset) {
      polls.push(offset);
      return options.ignoreOffset ? updates : updates.filter((u) => u.update_id >= offset);
    },
    async send(actor, body) {
      if (options.fail?.(actor)) throw Error("TELEGRAM_HTTP");
      sends.push({ actor, body });
    },
  };
  return { bot, sends, polls };
}

test("temporary send failure stays pending with capped growing delays and never blocks another actor", async () => {
  await withSchema(async (state) => {
    const updates = [
      message(1, 42, "status"),
      message(2, 43, "status"),
      message(3, 44, "status"),
    ];
    const { bot, sends } = fakeBot(updates, { fail: (actor) => actor === "telegram:42" });
    await consume(state, bot, new Set(["42", "43"]));
    assert.deepEqual(
      sends.map((s) => s.actor),
      ["telegram:43"],
    );
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "4",
    );
    let row = (
      await state.pool.query(
        "select state,attempts,last_error,next_attempt from telegram_outbox where actor=$1",
        ["telegram:42"],
      )
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, "TELEGRAM_HTTP");
    let previous = new Date(row.next_attempt).getTime();
    for (let attempt = 2; attempt <= 12; attempt++) {
      const due = new Date(previous);
      await deliverReplies(state, bot, { now: () => due });
      row = (
        await state.pool.query(
          "select state,attempts,last_error,next_attempt from telegram_outbox where actor=$1",
          ["telegram:42"],
        )
      ).rows[0];
      assert.equal(row.attempts, attempt);
      assert.equal(row.state, "pending");
      const next = new Date(row.next_attempt).getTime();
      assert.ok(next > previous);
      assert.ok(next - previous <= 3600000);
      previous = next;
    }
    assert.equal(sends.length, 1);
    const later = fakeBot([message(4, 45, "status")], { fail: (actor) => actor === "telegram:42" });
    await consume(state, later.bot, new Set(["42", "43", "45"]));
    assert.deepEqual(
      later.sends.map((s) => s.actor),
      ["telegram:45"],
    );
  });
});

test("permanent send failure is terminal and not retried", async () => {
  await withSchema(async (state) => {
    const updates = [message(1, 42, "status"), message(2, 43, "status")];
    const bot: Messenger = {
      async poll(offset) {
        return updates.filter((u) => u.update_id >= offset);
      },
      async send(actor) {
        if (actor === "telegram:42") throw Error("DENIED");
      },
    };
    await consume(state, bot, new Set(["42", "43"]));
    let row = (
      await state.pool.query(
        "select state,attempts,last_error from telegram_outbox where actor=$1",
        ["telegram:42"],
      )
    ).rows[0];
    assert.equal(row.state, "failed");
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, "DENIED");
    await deliverReplies(state, bot, { now: () => new Date(Date.now() + 86400000) });
    row = (
      await state.pool.query(
        "select state,attempts from telegram_outbox where actor=$1",
        ["telegram:42"],
      )
    ).rows[0];
    assert.equal(row.state, "failed");
    assert.equal(row.attempts, 1);
  });
});

test("rejected Telegram token keeps messages pending, reports diagnostics and logs once per state change", async () => {
  const previous = {
    token: process.env.TELEGRAM_TOKEN,
    users: process.env.TELEGRAM_USERS,
  };
  process.env.TELEGRAM_TOKEN = "123456:" + "a".repeat(35);
  process.env.TELEGRAM_USERS = "42";
  try {
  await withSchema(async (state) => {
    await state.pool.query(
      `insert into telegram_outbox(actor,mid,update_id,body,created,next_attempt) values
       ('telegram:42','t1',1,'first',now()-interval '2 minutes',date_trunc('milliseconds',now())),
       ('telegram:42','t2',2,'second',now()-interval '1 minute',date_trunc('milliseconds',now()))`,
    );
    const token = "123456:" + "a".repeat(35);
    let status = 401;
    const sent: string[] = [];
    const http: typeof fetch = async (_url, init) => {
      if (status === 401)
        return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
      sent.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true, result: {} });
    };
    const bot = new Telegram(token, http);
    bot.allowed.clear();
    bot.allowed.add("42");
    const events = async (code: string) =>
      (
        await state.pool.query("select count(*)::int n from events where code=$1", [code])
      ).rows[0].n as number;
    const t0 = new Date();
    await deliverReplies(state, bot, { now: () => t0 });
    let rows = (
      await state.pool.query(
        "select mid,state,attempts,last_error,next_attempt from telegram_outbox order by mid",
      )
    ).rows;
    assert.equal(rows[0].state, "pending");
    assert.equal(rows[0].attempts, 1);
    assert.equal(rows[0].last_error, "TELEGRAM_CONFIG");
    assert.equal(rows[1].state, "pending");
    assert.equal(rows[1].attempts, 0);
    let report = (await new Diagnostics(state).report({ view: "telegram" })) as {
      status?: string;
      pending?: number;
    };
    assert.equal(report.status, "not working: check TELEGRAM_TOKEN");
    assert.equal(report.pending, 2);
    assert.equal(await events("TELEGRAM_TOKEN_REJECTED"), 1);
    const retry = new Date(rows[0].next_attempt);
    await deliverReplies(state, bot, { now: () => retry });
    rows = (
      await state.pool.query(
        "select mid,state,attempts,last_error,next_attempt from telegram_outbox order by mid",
      )
    ).rows;
    assert.equal(rows[0].state, "pending");
    assert.equal(rows[0].attempts, 2);
    assert.equal(await events("TELEGRAM_TOKEN_REJECTED"), 1);
    status = 200;
    const after = new Date(rows[0].next_attempt);
    await deliverReplies(state, bot, { now: () => after });
    assert.deepEqual(sent, ["first", "second"]);
    rows = (
      await state.pool.query("select state from telegram_outbox order by mid")
    ).rows;
    assert.ok(rows.every((row) => row.state === "sent"));
    report = (await new Diagnostics(state).report({ view: "telegram" })) as {
      status?: string;
    };
    assert.equal(report.status, "configured");
    assert.equal(await events("TELEGRAM_TOKEN_ACCEPTED"), 1);
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','t3',3,'third',date_trunc('milliseconds',now()))",
    );
    status = 401;
    await deliverReplies(state, bot, { now: () => new Date(after.getTime() + 3600000) });
    assert.equal(await events("TELEGRAM_TOKEN_REJECTED"), 2);
  });
  } finally {
    if (previous.token === undefined) delete process.env.TELEGRAM_TOKEN;
    else process.env.TELEGRAM_TOKEN = previous.token;
    if (previous.users === undefined) delete process.env.TELEGRAM_USERS;
    else process.env.TELEGRAM_USERS = previous.users;
  }
});

test("a 401 during a multi-part reply keeps the whole message pending and ordered", async () => {
  await withSchema(async (state) => {
    const token = "123456:" + "b".repeat(35);
    const body = Array.from({ length: 5 }, (_, i) => "part-" + i + " " + "x".repeat(1200)).join("\n");
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','multi',1,$1,date_trunc('milliseconds',now()))",
      [body],
    );
    let calls = 0;
    const sent: string[] = [];
    const http: typeof fetch = async (_url, init) => {
      calls++;
      if (calls === 2) return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
      sent.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true, result: {} });
    };
    const bot = new Telegram(token, http);
    bot.allowed.clear();
    bot.allowed.add("42");
    const t0 = new Date();
    await deliverReplies(state, bot, { now: () => t0 });
    let row = (
      await state.pool.query("select state,attempts,last_error,next_attempt from telegram_outbox where mid='multi'")
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, "TELEGRAM_CONFIG");
    assert.ok(!String(row.last_error).includes(token));
    const report = await new Diagnostics(state).report({ view: "telegram" });
    assert.equal((report as { status?: string }).status, "not working: check TELEGRAM_TOKEN");
    assert.doesNotMatch(JSON.stringify(report), new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const after = new Date(row.next_attempt);
    await deliverReplies(state, bot, { now: () => after });
    row = (await state.pool.query("select state from telegram_outbox where mid='multi'")).rows[0];
    assert.equal(row.state, "sent");
    assert.ok(sent.length >= 2);
    assert.equal(sent[0], sent[sent.length - 2]);
  });
});

test("a revoked bot token during identify is reported by diagnostics", async () => {
  const previous = { token: process.env.TELEGRAM_TOKEN, users: process.env.TELEGRAM_USERS };
  process.env.TELEGRAM_TOKEN = "123456:" + "c".repeat(35);
  process.env.TELEGRAM_USERS = "42";
  try {
    await withSchema(async (state) => {
      const bot = {
        allowed: new Set(["42"]),
        async identify(): Promise<string> {
          throw new TelegramConfigError("TELEGRAM_TOKEN", "was rejected by Telegram");
        },
        async poll(): Promise<Update[]> {
          return [];
        },
        async send(): Promise<void> {},
      } as unknown as Telegram;
      await assert.rejects(listen(state, bot), /TELEGRAM_CONFIG/);
      const report = (await new Diagnostics(state).report({ view: "telegram" })) as {
        status?: string;
      };
      assert.equal(report.status, "not working: check TELEGRAM_TOKEN");
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int n from events where code='TELEGRAM_TOKEN_REJECTED'",
          )
        ).rows[0].n,
        1,
      );
    });
  } finally {
    if (previous.token === undefined) delete process.env.TELEGRAM_TOKEN;
    else process.env.TELEGRAM_TOKEN = previous.token;
    if (previous.users === undefined) delete process.env.TELEGRAM_USERS;
    else process.env.TELEGRAM_USERS = previous.users;
  }
});

test("Telegram 403 and 400 send failures stay permanent", async () => {
  for (const status of [400, 403]) {
    await withSchema(async (state) => {
      await state.pool.query(
        "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','bad',1,'hello',date_trunc('milliseconds',now()))",
      );
      const bot = new Telegram("123456:" + "a".repeat(35), async () =>
        Response.json({ ok: false, description: "Bad Request" }, { status }),
      );
      bot.allowed.clear();
      bot.allowed.add("42");
      await deliverReplies(state, bot);
      const row = (
        await state.pool.query(
          "select state,attempts,last_error from telegram_outbox where mid='bad'",
        )
      ).rows[0];
      assert.equal(row.state, "failed", String(status));
      assert.equal(row.attempts, 1, String(status));
      assert.equal(row.last_error, "TELEGRAM_HTTP", String(status));
    });
  }
});

test("Telegram delivery and local display never mark each other's alerts", async () => {
  await withSchema(async (state) => {
    const localRequest = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,'{1}') returning id",
        [FIXTURE_IDS.signalHarbor],
      )
    ).rows[0].id;
    const telegramRequest = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('telegram:42',$1,1,'{1}') returning id",
        [FIXTURE_IDS.signalHarbor],
      )
    ).rows[0].id;
    await state.pool.query("insert into searches(request) values($1),($2)", [
      localRequest,
      telegramRequest,
    ]);
    const localAlert = (
      await state.pool.query(
        "insert into search_alerts(request,body) values($1,'local-alert') returning id",
        [localRequest],
      )
    ).rows[0].id;
    const localNotice = (
      await state.pool.query(
        "insert into actor_notices(actor,mid,body) values('local','local-notice','local-notice-body') returning id",
      )
    ).rows[0].id;
    await state.pool.query(
      "insert into search_alerts(request,body) values($1,'telegram-alert')",
      [telegramRequest],
    );
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','pending-one',1,'hello',date_trunc('milliseconds',now()))",
    );
    const sent: string[] = [];
    await deliverAlerts(state, async (_actor, body) => {
      sent.push(body);
    });
    assert.ok(sent.includes("telegram-alert"));
    assert.equal(
      (
        await state.pool.query("select sent from search_alerts where id=$1", [localAlert])
      ).rows[0].sent,
      null,
      "Telegram delivery must not mark a local search alert",
    );
    assert.equal(
      (
        await state.pool.query("select delivered from actor_notices where id=$1", [localNotice])
      ).rows[0].delivered,
      null,
      "Telegram delivery must not mark a local actor notice",
    );
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','pending-two',2,'later',date_trunc('milliseconds',now()))",
    );
    await markAlertsSeen(state, [
      { kind: "search", id: String(localAlert), body: "local-alert", at: new Date().toISOString() },
      { kind: "notice", id: String(localNotice), body: "local-notice-body", at: new Date().toISOString() },
    ]);
    assert.equal(
      (
        await state.pool.query("select state from telegram_outbox where mid='pending-two'")
      ).rows[0].state,
      "pending",
      "local display must not mark a Telegram outbox row",
    );
    assert.equal(
      (
        await state.pool.query("select sent from search_alerts where id=$1", [localAlert])
      ).rows[0].sent !== null,
      true,
    );
  });
});

test("diagnostics reports pending and failed outbox counts without message text or user ids", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,state,last_error) values('telegram:42','p',1,'secret pending body','pending',null),('telegram:43','f',2,'secret failed body','failed','DENIED')",
    );
    const report = (await new Diagnostics(state).report({ view: "telegram" })) as {
      pending: number;
      failed: number;
    };
    assert.equal(report.pending, 1);
    assert.equal(report.failed, 1);
    const text = JSON.stringify(report);
    assert.doesNotMatch(text, /secret|telegram:42|telegram:43|pending body|failed body/);
  });
});

test("delivery sends outside a transaction and honors full retry_after from the database clock", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','rate',1,'hello',date_trunc('milliseconds',now()))",
    );
    let openTransactions = -1;
    const bot: Messenger = {
      async poll() {
        return [];
      },
      async send() {
        openTransactions = (
          await state.pool.query(
            "select count(*)::int n from pg_stat_activity where datname=current_database() and state='idle in transaction'",
          )
        ).rows[0].n;
        const error = Error("TELEGRAM_HTTP") as Error & { retryAfter?: number };
        error.retryAfter = 120;
        throw error;
      },
    };
    await deliverReplies(state, bot);
    assert.equal(openTransactions, 0);
    const row = (
      await state.pool.query(
        "select state,attempts,last_error,extract(epoch from next_attempt-now())::float8 as wait from telegram_outbox where mid='rate'",
      )
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, "TELEGRAM_HTTP");
    assert.ok(row.wait > 110 && row.wait <= 125, "full retry_after must be honored: " + row.wait);
  });
});

test("a stale worker failure cannot clear a newer claim's lease or overwrite its attempts", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','stale',1,'hello',date_trunc('milliseconds',now()))",
    );
    const t0 = new Date();
    let releaseA!: () => void;
    let releaseB!: () => void;
    let startedA!: () => void;
    let startedB!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const gateB = new Promise<void>((r) => (releaseB = r));
    const inA = new Promise<void>((r) => (startedA = r));
    const inB = new Promise<void>((r) => (startedB = r));
    const botA: Messenger = {
      async poll() {
        return [];
      },
      async send() {
        startedA();
        await gateA;
        throw Error("TELEGRAM_HTTP");
      },
    };
    const botB: Messenger = {
      async poll() {
        return [];
      },
      async send() {
        startedB();
        await gateB;
      },
    };
    const a = deliverReplies(state, botA, { now: () => t0 });
    await inA;
    const t1 = new Date(t0.getTime() + 3 * 60 * 1000);
    const b = deliverReplies(state, botB, { now: () => t1 });
    await inB;
    releaseA();
    await a;
    let row = (
      await state.pool.query(
        "select state,attempts,lease_until from telegram_outbox where mid='stale'",
      )
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.attempts, 0);
    assert.ok(row.lease_until);
    releaseB();
    await b;
    row = (
      await state.pool.query(
        "select state,attempts,lease_until from telegram_outbox where mid='stale'",
      )
    ).rows[0];
    assert.equal(row.state, "sent");
    assert.equal(row.attempts, 1);
    assert.equal(row.lease_until, null);
  });
});

test("a stale worker failure cannot resurrect a row already marked sent by a newer claim", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','stale-sent',1,'hello',date_trunc('milliseconds',now()))",
    );
    const t0 = new Date();
    let releaseA!: () => void;
    let startedA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const inA = new Promise<void>((r) => (startedA = r));
    const botA: Messenger = {
      async poll() {
        return [];
      },
      async send() {
        startedA();
        await gateA;
        throw Error("TELEGRAM_HTTP");
      },
    };
    const botB: Messenger = {
      async poll() {
        return [];
      },
      async send() {},
    };
    const a = deliverReplies(state, botA, { now: () => t0 });
    await inA;
    await deliverReplies(state, botB, { now: () => new Date(t0.getTime() + 3 * 60 * 1000) });
    releaseA();
    await a;
    const row = (
      await state.pool.query(
        "select state,attempts,lease_until from telegram_outbox where mid='stale-sent'",
      )
    ).rows[0];
    assert.equal(row.state, "sent");
    assert.equal(row.attempts, 1);
    assert.equal(row.lease_until, null);
  });
});

test("crash between send and record resends once after the lease expires and never loses the message", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','crash',1,'hello',date_trunc('milliseconds',now()))",
    );
    const sends: string[] = [];
    const bot: Messenger = {
      async poll() {
        return [];
      },
      async send(_actor, body) {
        sends.push(body);
      },
    };
    const original = state.tx.bind(state);
    let calls = 0;
    state.tx = async (fn) => {
      calls++;
      if (calls === 2) throw Error("CRASH");
      return original(fn);
    };
    try {
      await deliverReplies(state, bot);
    } finally {
      state.tx = original;
    }
    assert.deepEqual(sends, ["hello"]);
    let row = (
      await state.pool.query("select state,lease_until from telegram_outbox where mid='crash'")
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.ok(row.lease_until);
    await deliverReplies(state, bot);
    assert.deepEqual(sends, ["hello"]);
    await state.pool.query(
      "update telegram_outbox set lease_until=now()-interval '1 second' where mid='crash'",
    );
    await deliverReplies(state, bot);
    assert.deepEqual(sends, ["hello", "hello"]);
    row = (await state.pool.query("select state from telegram_outbox where mid='crash'")).rows[0];
    assert.equal(row.state, "sent");
  });
});

test("alerts use the durable outbox and denied or removed users become terminal", async () => {
  await withSchema(async (state) => {
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    for (const [index, actor] of ["telegram:42", "telegram:43", "telegram:44"].entries()) {
      await state.tx(async (db) => {
        await db.query(
          "insert into requests(id,actor,title,season,units) values($1,$2,'demo',1,array[1])",
          [ids[index], actor],
        );
        await db.query("insert into searches(request,phase) values($1,'review')", [ids[index]]);
        await db.query("insert into search_alerts(request,body) values($1,$2)", [
          ids[index],
          "Alert body " + index,
        ]);
      });
    }
    const sends: { actor: string; body: string; request: string }[] = [];
    const send = async (actor: string, body: string, request: string) => {
      if (actor === "telegram:42") throw Error("DENIED");
      if (actor === "telegram:43") {
        const error = Error("TELEGRAM_HTTP") as Error & { permanent?: boolean };
        error.permanent = true;
        throw error;
      }
      sends.push({ actor, body, request });
    };
    await deliverAlerts(state, send);
    assert.deepEqual(sends, [
      { actor: "telegram:44", body: "Alert body 2", request: ids[2] },
    ]);
    const rows = (
      await state.pool.query(
        "select actor,state,last_error,request from telegram_outbox order by actor",
      )
    ).rows;
    assert.deepEqual(
      rows.map((row) => [row.actor, row.state, row.last_error, row.request]),
      [
        ["telegram:42", "failed", "DENIED", ids[0]],
        ["telegram:43", "failed", "TELEGRAM_HTTP", ids[1]],
        ["telegram:44", "sent", null, ids[2]],
      ],
    );
    const alerts = (
      await state.pool.query("select count(*)::int n from search_alerts where sent is null")
    ).rows[0].n;
    assert.equal(alerts, 0);
    await deliverAlerts(state, send);
    assert.equal(sends.length, 1);
  });
});

test("replies for one user stay in order while an earlier one waits without blocking other users", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      `insert into telegram_outbox(actor,mid,update_id,body,created,next_attempt) values
       ('telegram:42','a1',1,'first',now()-interval '3 minutes',now()+interval '1 hour'),
       ('telegram:42','a2',2,'second',now()-interval '2 minutes',now()),
       ('telegram:43','b1',3,'other',now()-interval '1 minute',now())`,
    );
    const sends: string[] = [];
    const bot: Messenger = {
      async poll() {
        return [];
      },
      async send(actor, body) {
        sends.push(actor + ":" + body);
      },
    };
    await deliverReplies(state, bot);
    assert.deepEqual(sends, ["telegram:43:other"]);
    await state.pool.query(
      "update telegram_outbox set next_attempt=date_trunc('milliseconds',now()) where actor='telegram:42' and mid='a1'",
    );
    await deliverReplies(state, bot);
    assert.deepEqual(sends, [
      "telegram:43:other",
      "telegram:42:first",
      "telegram:42:second",
    ]);
  });
});

test("malformed TELEGRAM_PAIRED_AFTER refuses to poll and cannot replay old commands", async () => {
  await withSchema(async (state) => {
    const previous = process.env.TELEGRAM_PAIRED_AFTER;
    process.env.TELEGRAM_PAIRED_AFTER = "12abc";
    const polls: number[] = [];
    const bot: Messenger = {
      async poll(offset) {
        polls.push(offset);
        return [message(1, 42, "status")];
      },
      async send() {},
    };
    try {
      await assert.rejects(consume(state, bot, new Set(["42"])), /TELEGRAM_CONFIG/);
      assert.deepEqual(polls, []);
      assert.equal(
        (await state.pool.query("select count(*)::int n from telegram_outbox")).rows[0].n,
        0,
      );
    } finally {
      if (previous === undefined) delete process.env.TELEGRAM_PAIRED_AFTER;
      else process.env.TELEGRAM_PAIRED_AFTER = previous;
    }
  });
});

test("a failing update handler is retried a bounded number of times, recorded, reported and skipped", async () => {
  await withSchema(async (state) => {
    const updates = [message(1, 42, "boom"), message(2, 43, "status")];
    const { bot, sends } = fakeBot(updates);
    const original = Requests.prototype.handle;
    let attempts = 0;
    Requests.prototype.handle = async function (actor, mid, raw, storage) {
      if (actor === "telegram:42" && raw === "boom") {
        attempts++;
        throw Error("HANDLER_BAD");
      }
      return original.call(this, actor, mid, raw, storage);
    };
    try {
      await consume(state, bot, new Set(["42", "43"]));
    } finally {
      Requests.prototype.handle = original;
    }
    assert.equal(attempts, 3);
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "3",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from events where code='MESSAGE_FAILED'"))
        .rows[0].n,
      1,
    );
    assert.ok(sends.some((entry) => entry.actor === "telegram:43"));
    const failure = sends.find((entry) => entry.actor === "telegram:42");
    assert.ok(failure);
    assert.match(failure.body, /failed|went wrong/i);
  });
});

test("a database outage during an update handler is not treated as a bad message", async () => {
  await withSchema(async (state) => {
    const updates = [message(1, 42, "status")];
    const { bot, sends } = fakeBot(updates);
    const original = Requests.prototype.handle;
    let attempts = 0;
    Requests.prototype.handle = async function () {
      attempts++;
      const error = Error("connection failure") as Error & { code?: string };
      error.code = "08006";
      throw error;
    };
    try {
      await assert.rejects(consume(state, bot, new Set(["42"])), /connection failure/);
    } finally {
      Requests.prototype.handle = original;
    }
    assert.equal(attempts, 1);
    assert.equal(
      (await state.pool.query("select count(*)::int n from offsets where channel='telegram'"))
        .rows[0].n,
      0,
    );
    assert.equal(sends.length, 0);
    assert.equal(
      (await state.pool.query("select count(*)::int n from telegram_outbox")).rows[0].n,
      0,
    );
  });
});

test("forwarded messages from the owner are ignored with a short explanation", async () => {
  await withSchema(async (state) => {
    const base = message(1, 42, "status");
    const forwarded = {
      ...base,
      message: { ...base.message!, forward_origin: { type: "user" } },
    } as unknown as Update;
    const { bot, sends } = fakeBot([forwarded]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(sends.length, 1);
    assert.equal(sends[0].actor, "telegram:42");
    assert.match(sends[0].body, /Forwarded messages are ignored/);
    assert.doesNotMatch(sends[0].body, /No requests yet/);
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "2",
    );
  });
});

test("diagnostics reports Telegram configured or not configured without values", async () => {
  await withSchema(async (state) => {
    const previous = {
      token: process.env.TELEGRAM_TOKEN,
      users: process.env.TELEGRAM_USERS,
      after: process.env.TELEGRAM_PAIRED_AFTER,
    };
    try {
      delete process.env.TELEGRAM_TOKEN;
      delete process.env.TELEGRAM_USERS;
      delete process.env.TELEGRAM_PAIRED_AFTER;
      let report = (await new Diagnostics(state).report({ view: "telegram" })) as {
        status?: string;
        configured?: boolean;
      };
      assert.equal(report.status, "not configured");
      assert.equal(report.configured, false);
      process.env.TELEGRAM_TOKEN = "123456:" + "a".repeat(35);
      process.env.TELEGRAM_USERS = "42";
      report = (await new Diagnostics(state).report({ view: "telegram" })) as {
        status?: string;
        configured?: boolean;
      };
      assert.equal(report.status, "configured");
      assert.equal(report.configured, true);
      assert.doesNotMatch(JSON.stringify(report), /123456|telegram:42|"42"/);
      process.env.TELEGRAM_USERS = "42,,43";
      report = (await new Diagnostics(state).report({ view: "telegram" })) as {
        status?: string;
        configured?: boolean;
      };
      assert.equal(report.status, "not configured");
      assert.equal(report.configured, false);
    } finally {
      if (previous.token === undefined) delete process.env.TELEGRAM_TOKEN;
      else process.env.TELEGRAM_TOKEN = previous.token;
      if (previous.users === undefined) delete process.env.TELEGRAM_USERS;
      else process.env.TELEGRAM_USERS = previous.users;
      if (previous.after === undefined) delete process.env.TELEGRAM_PAIRED_AFTER;
      else process.env.TELEGRAM_PAIRED_AFTER = previous.after;
    }
  });
});

test("crash after action commit but before reply persistence loses no request and duplicates no acquisition", async () => {
  await withSchema(async (state) => {
    const updates = [message(1, 42, "Download Signal Harbor"), message(2, 42, "yes")];
    const sends: { actor: string; body: string }[] = [];
    const bot: Messenger = {
      async poll(offset) {
        return updates.filter((u) => u.update_id >= offset).slice(0, 1);
      },
      async send(actor, body) {
        sends.push({ actor, body });
      },
    };
    // Warm the idempotent schema setup so the injected crash lands on reply persistence.
    await deliverReplies(state, bot);
    await consume(state, bot, new Set(["42"]));
    assert.equal(sends.length, 1);
    assert.match(sends[0]!.body, /Signal Harbor/);

    const original = state.tx.bind(state);
    let calls = 0;
    state.tx = async (fn) => {
      calls++;
      if (calls === 2) throw Error("CRASH");
      return original(fn);
    };
    try {
      await assert.rejects(consume(state, bot, new Set(["42"])), /CRASH/);
    } finally {
      state.tx = original;
    }

    // Offer was acknowledged, but the confirmed request's reply/offset did not commit.
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "2",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests where actor='telegram:42'"))
        .rows[0].n,
      1,
    );
    assert.equal((await state.pool.query("select count(*)::int n from telegram_outbox")).rows[0].n, 1);
    assert.equal(sends.length, 1);

    // Replaying the unacknowledged update reuses the cached action and delivers both replies once.
    await consume(state, bot, new Set(["42"]));
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "3",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests where actor='telegram:42'"))
        .rows[0].n,
      1,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from telegram_outbox where state='sent'"))
        .rows[0].n,
      2,
    );
    assert.deepEqual(
      sends.map((s) => s.actor),
      ["telegram:42", "telegram:42"],
    );
    assert.match(sends[0]!.body, /Signal Harbor/);
    assert.match(sends[1]!.body, /Request /);
  });
});

test("listen starts, consumes one update, and shuts down cleanly on SIGINT so it can restart", async () => {
  await withSchema(async (state) => {
    const sends: { actor: string; body: string }[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const bot: Messenger & { allowed: Set<string>; identify: () => Promise<string> } = {
      allowed: new Set(["42"]),
      async identify() {
        return "syntheticbot";
      },
      async poll() {
        await blocked;
        return [message(1, 42, "status")];
      },
      async send(actor, body) {
        sends.push({ actor, body });
      },
    };
    process.env.TELEGRAM_TOKEN = "123456:" + "a".repeat(35);
    process.env.TELEGRAM_USERS = "42";
    try {
      const first = listen(state, bot as never);
      // Wait until the poll is blocked, then stop the listener.
      await new Promise((r) => setTimeout(r, 200));
      process.emit("SIGINT");
      release();
      await first;
      assert.equal(sends.length, 1);
      assert.equal(sends[0].body, "No requests yet.");
      // Advisory lock released: a second listener can start and stop.
      const second = listen(state, bot as never);
      await new Promise((r) => setTimeout(r, 200));
      process.emit("SIGINT");
      release();
      await second;
    } finally {
      delete process.env.TELEGRAM_TOKEN;
      delete process.env.TELEGRAM_USERS;
    }
  });
});

test("duplicate update delivery is idempotent and replies never leak across chats", async () => {
  await withSchema(async (state) => {
    let updates = [
      message(20, 42, "Download Signal Harbor"),
      message(20, 42, "Download Signal Harbor"),
    ];
    const sends: { actor: string; body: string }[] = [];
    const bot: Messenger = {
      async poll() {
        return updates;
      },
      async send(actor, body) {
        sends.push({ actor, body });
      },
    };
    const ids = new Set(["42", "43"]);
    await consume(state, bot, ids);
    updates = [
      message(21, 42, "yes"),
      message(21, 42, "yes"),
      message(22, 43, "status"),
      message(22, 43, "status"),
      message(23, 44, "status"),
    ];
    await consume(state, bot, ids);

    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        .pointer,
      "24",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from requests where actor='telegram:42'"))
        .rows[0].n,
      1,
    );
    assert.equal((await state.pool.query("select count(*)::int n from telegram_outbox")).rows[0].n, 3);
    assert.deepEqual(
      sends.map((s) => s.actor).sort(),
      ["telegram:42", "telegram:42", "telegram:43"],
    );
    const to43 = sends.filter((s) => s.actor === "telegram:43");
    assert.equal(to43.length, 1);
    assert.equal(to43[0].body, "No requests yet.");
    assert.ok(sends.every((s) => s.actor !== "telegram:44"));
    assert.ok(
      sends
        .filter((s) => s.actor === "telegram:42")
        .every((s) => !s.body.includes("No requests yet.")),
    );
  });
});
