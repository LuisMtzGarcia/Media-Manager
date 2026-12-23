import assert from "node:assert/strict";
import test from "node:test";
import {
  PIXELDRAIN_BUDGET_BYTES,
  PIXELDRAIN_BUDGET_ERROR,
  PIXELDRAIN_BUDGET_WINDOW_MS,
  finalizePixelDrainBudget,
  pixelDrainBudgetConfig,
  reservePixelDrainBudget,
} from "../packages/core/pixeldrain-budget";
import type { State } from "../packages/core/state";

test("PixelDrain budget defaults to exact six billion bytes and supports lower ceiling/headroom", () => {
  const defaults = pixelDrainBudgetConfig({});
  assert.equal(PIXELDRAIN_BUDGET_BYTES, 6_000_000_000);
  assert.equal(PIXELDRAIN_BUDGET_WINDOW_MS, 86_400_000);
  assert.deepEqual(defaults, {
    ceilingBytes: 6_000_000_000,
    headroomBytes: 0,
    limitBytes: 6_000_000_000,
    windowMs: 86_400_000,
  });
  const lower = pixelDrainBudgetConfig({
    PIXELDRAIN_BUDGET_BYTES: "5000000",
    PIXELDRAIN_BUDGET_HEADROOM_BYTES: "500000",
  });
  assert.equal(lower.ceilingBytes, 5_000_000);
  assert.equal(lower.headroomBytes, 500_000);
  assert.equal(lower.limitBytes, 4_500_000);
  assert.equal(
    pixelDrainBudgetConfig({
      PIXELDRAIN_BUDGET_LIMIT_BYTES: "4000000",
      PIXELDRAIN_BUDGET_HEADROOM: "250000",
    }).limitBytes,
    3_750_000,
  );
  assert.equal(
    pixelDrainBudgetConfig({ PIXELDRAIN_BUDGET_BYTES: "999999999999" }).limitBytes,
    6_000_000_000,
    "cannot raise above conservative cap",
  );
  assert.equal(
    pixelDrainBudgetConfig({
      PIXELDRAIN_BUDGET_BYTES: "100",
      PIXELDRAIN_BUDGET_HEADROOM_BYTES: "200",
    }).limitBytes,
    0,
  );
  for (const invalid of ["-1", "1.5", "nan", "1e9", " 12x"]) {
    assert.throws(
      () => pixelDrainBudgetConfig({ PIXELDRAIN_BUDGET_BYTES: invalid }),
      /PIXELDRAIN_BUDGET_CONFIG/,
    );
  }
});

test("PixelDrain budget validates keys, sizes and timestamps before touching the database", async () => {
  const state = {
    tx: async () => {
      throw Error("DB_ACCESSED");
    },
  } as unknown as Pick<State, "tx">;
  await assert.rejects(
    reservePixelDrainBudget(state, { key: "bad key", bytes: 1 }),
    /BAD_BUDGET_KEY/,
  );
  await assert.rejects(
    reservePixelDrainBudget(state, { key: "ok", bytes: 0 }),
    /BAD_BUDGET_SIZE/,
  );
  await assert.rejects(
    reservePixelDrainBudget(state, { key: "ok", bytes: PIXELDRAIN_BUDGET_BYTES + 1 }),
    /BAD_BUDGET_SIZE/,
  );
  await assert.rejects(
    reservePixelDrainBudget(state, { key: "ok", bytes: 1, now: new Date(Number.NaN) }),
    /BAD_TIMESTAMP/,
  );
  await assert.rejects(
    finalizePixelDrainBudget(state, { key: "ok", usedBytes: -1 }),
    /BAD_BUDGET_SIZE/,
  );
  assert.equal(PIXELDRAIN_BUDGET_ERROR, "PIXELDRAIN_BUDGET");
});
