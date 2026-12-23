import assert from "node:assert/strict";
import test from "node:test";
import {
  finalizePixelDrainBudget,
  reservePixelDrainBudget,
} from "../packages/core/pixeldrain-budget";
import { State } from "../packages/core/state";

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await admin.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await admin.close();
      }
    }
  }
}

test("isolated PG PixelDrain budget reservations are atomic, durable, rolling and partial-safe", async () => {
  const previous = { ceiling: process.env.PIXELDRAIN_BUDGET_BYTES, headroom: process.env.PIXELDRAIN_BUDGET_HEADROOM_BYTES };
  try {
    delete process.env.PIXELDRAIN_BUDGET_BYTES;
    delete process.env.PIXELDRAIN_BUDGET_HEADROOM_BYTES;
    await withSchema(async (state, schema) => {
      const t0 = new Date("2026-12-23T00:00:00.000Z");
      const first = await reservePixelDrainBudget(state, {
        key: "book:a",
        bytes: 400,
        now: t0,
        limitBytes: 1000,
      });
      assert.equal(first.added, 400);
      assert.equal(first.activeBytes, 400);
      assert.equal(first.expiresAt.toISOString(), "2026-12-24T00:00:00.000Z");
      assert.equal(
        (
          await state.pool.query(
            "select bytes,expires_at::text from pixeldrain_budget where key='book:a'",
          )
        ).rows[0].bytes,
        "400",
      );

      const restarted = new State(schema);
      try {
        const second = await reservePixelDrainBudget(restarted, {
          key: "book:b",
          bytes: 500,
          now: new Date(t0.getTime() + 1000),
          limitBytes: 1000,
        });
        assert.equal(second.activeBytes, 900);
        await assert.rejects(
          reservePixelDrainBudget(restarted, {
            key: "book:c",
            bytes: 101,
            now: new Date(t0.getTime() + 2000),
            limitBytes: 1000,
          }),
          /PIXELDRAIN_BUDGET/,
        );
        const active = (
          await state.pool.query("select coalesce(sum(bytes),0)::bigint as total from pixeldrain_budget")
        ).rows[0].total;
        assert.equal(active, "900");
      } finally {
        await restarted.close();
      }

      // Partial transfer finalizes to actual bytes; retry tops up only the remainder.
      const partial = await finalizePixelDrainBudget(state, {
        key: "book:a",
        usedBytes: 150,
        now: new Date(t0.getTime() + 3000),
      });
      assert.equal(partial.bytes, 150);
      assert.equal(partial.released, 250);
      const retry = await reservePixelDrainBudget(state, {
        key: "book:a",
        bytes: 400,
        now: new Date(t0.getTime() + 4000),
        limitBytes: 1000,
      });
      assert.equal(retry.added, 250);
      assert.equal(retry.activeBytes, 900);
      await assert.rejects(
        reservePixelDrainBudget(state, {
          key: "book:d",
          bytes: 101,
          now: new Date(t0.getTime() + 5000),
          limitBytes: 1000,
        }),
        /PIXELDRAIN_BUDGET/,
      );

      // Concurrent cross-process reservations cannot oversubscribe the cap.
      await state.pool.query("delete from pixeldrain_budget");
      const left = new State(schema);
      const right = new State(schema);
      try {
        const results = await Promise.allSettled([
          reservePixelDrainBudget(left, {
            key: "race:left",
            bytes: 600,
            now: new Date(t0.getTime() + 6000),
            limitBytes: 1000,
          }),
          reservePixelDrainBudget(right, {
            key: "race:right",
            bytes: 600,
            now: new Date(t0.getTime() + 6000),
            limitBytes: 1000,
          }),
        ]);
        const fulfilled = results.filter((result) => result.status === "fulfilled");
        const rejected = results.filter((result) => result.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.match(String(rejected[0]?.reason), /PIXELDRAIN_BUDGET/);
        const winner = fulfilled[0] as PromiseFulfilledResult<{ key: string }>;
        const winnerKey = winner.value.key;
        const otherKey = winnerKey === "race:left" ? "race:right" : "race:left";
        const fill = await reservePixelDrainBudget(right, {
          key: otherKey,
          bytes: 400,
          now: new Date(t0.getTime() + 7000),
          limitBytes: 1000,
        });
        assert.equal(fill.activeBytes, 1000);
      } finally {
        await left.close();
        await right.close();
      }

      // Rolling 24-hour expiry frees old bytes and rejects until the exact boundary.
      await state.pool.query("delete from pixeldrain_budget");
      const old = await reservePixelDrainBudget(state, {
        key: "rolling:old",
        bytes: 1000,
        now: t0,
        limitBytes: 1000,
      });
      assert.equal(old.activeBytes, 1000);
      await assert.rejects(
        reservePixelDrainBudget(state, {
          key: "rolling:new",
          bytes: 1,
          now: new Date(t0.getTime() + 86_399_999),
          limitBytes: 1000,
        }),
        /PIXELDRAIN_BUDGET/,
      );
      const renewed = await reservePixelDrainBudget(state, {
        key: "rolling:new",
        bytes: 1,
        now: new Date(t0.getTime() + 86_400_000),
        limitBytes: 1000,
      });
      assert.equal(renewed.activeBytes, 1);

      // Retrying near expiry extends the rolling hold instead of freeing it early.
      await state.pool.query("delete from pixeldrain_budget");
      await reservePixelDrainBudget(state, {
        key: "rolling:retry",
        bytes: 1000,
        now: t0,
        limitBytes: 1000,
      });
      const near = new Date(t0.getTime() + 23 * 60 * 60 * 1000);
      const extended = await reservePixelDrainBudget(state, {
        key: "rolling:retry",
        bytes: 1000,
        now: near,
        limitBytes: 1000,
      });
      assert.equal(extended.added, 0);
      assert.equal(extended.expiresAt.getTime(), near.getTime() + 86_400_000);
      await assert.rejects(
        reservePixelDrainBudget(state, {
          key: "rolling:blocked",
          bytes: 1,
          now: new Date(t0.getTime() + 24 * 60 * 60 * 1000 + 1000),
          limitBytes: 1000,
        }),
        /PIXELDRAIN_BUDGET/,
      );

      // Environment lower ceiling/headroom is enforced against the same ledger.
      process.env.PIXELDRAIN_BUDGET_BYTES = "700";
      process.env.PIXELDRAIN_BUDGET_HEADROOM_BYTES = "200";
      await state.pool.query("delete from pixeldrain_budget");
      const envFirst = await reservePixelDrainBudget(state, {
        key: "env:a",
        bytes: 500,
        now: new Date(t0.getTime() + 100_000),
      });
      assert.equal(envFirst.limitBytes, 500);
      await assert.rejects(
        reservePixelDrainBudget(state, {
          key: "env:b",
          bytes: 1,
          now: new Date(t0.getTime() + 101_000),
        }),
        /PIXELDRAIN_BUDGET/,
      );
    });
  } finally {
    if (previous.ceiling === undefined) delete process.env.PIXELDRAIN_BUDGET_BYTES;
    else process.env.PIXELDRAIN_BUDGET_BYTES = previous.ceiling;
    if (previous.headroom === undefined) delete process.env.PIXELDRAIN_BUDGET_HEADROOM_BYTES;
    else process.env.PIXELDRAIN_BUDGET_HEADROOM_BYTES = previous.headroom;
  }
});
