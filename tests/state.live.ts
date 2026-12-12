import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "bullmq";
import { State, connection } from "../packages/core/state";
test("repeat migration and pg_trgm alias shortlist", async () => {
  const state = new State();
  try {
    await state.migrate();
    await state.migrate();
    assert.deepEqual(
      (await state.tx((db) => state.search(db, "Download Superior Spidermna"))).map((t) => t.year),
      [2013, 2018, 2023],
    );
  } finally {
    await state.close();
  }
});
test("BullMQ duplicate identity and scheduler", async () => {
  const q = new Queue("mm-scheduler-test-" + crypto.randomUUID(), { connection: connection() });
  try {
    const id = crypto.randomUUID();
    const a = await q.add("probe", {}, { jobId: id, delay: 3600000 });
    const b = await q.add("probe", {}, { jobId: id, delay: 3600000 });
    assert.equal(a.id, b.id);
    await a.remove();
    await q.upsertJobScheduler(id, { every: 3600000 }, { name: "probe" });
    assert.ok(await q.getJobScheduler(id));
    await q.removeJobScheduler(id);
  } finally {
    try {
      await q.obliterate();
    } finally {
      await q.close();
    }
  }
});
