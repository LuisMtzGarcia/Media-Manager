import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import {
  consume,
  deliverReplies,
  listen,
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

test("permanent send failure for one actor never blocks another and reaches terminal failure", async () => {
  await withSchema(async (state) => {
    const updates = [
      message(1, 42, "status"),
      message(2, 43, "status"),
      message(3, 44, "status"),
    ];
    const { bot, sends } = fakeBot(updates, { fail: (actor) => actor === "telegram:42" });
    await consume(state, bot, new Set(["42", "43"]));

    // Actor 42's failed send does not block actor 43 or acknowledgement of the offset.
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

    // Retry with exponential backoff until the terminal failure state.
    let previous = new Date(row.next_attempt).getTime();
    for (let attempt = 2; attempt <= 5; attempt++) {
      const due = new Date(previous);
      await deliverReplies(state, bot, { now: () => due });
      row = (
        await state.pool.query(
          "select state,attempts,last_error,next_attempt from telegram_outbox where actor=$1",
          ["telegram:42"],
        )
      ).rows[0];
      assert.equal(row.attempts, attempt);
      assert.equal(row.state, attempt === 5 ? "failed" : "pending");
      const next = new Date(row.next_attempt).getTime();
      assert.ok(next > previous);
      previous = next;
    }
    assert.equal(sends.length, 1);

    // Terminal failure is not retried, and a later authorized actor still succeeds.
    await deliverReplies(state, bot, { now: () => new Date(previous + 3600000) });
    assert.equal(sends.length, 1);
    const later = fakeBot([message(4, 45, "status")], { fail: (actor) => actor === "telegram:42" });
    await consume(state, later.bot, new Set(["42", "43", "45"]));
    assert.deepEqual(
      later.sends.map((s) => s.actor),
      ["telegram:45"],
    );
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
    process.env.TELEGRAM_TOKEN = "synthetic";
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
