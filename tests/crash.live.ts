import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { Queue, Worker, QueueEvents } from "bullmq";
import { connection } from "../packages/core/state";
test("real BullMQ worker process exits during work, next worker reclaims expired lock", {
  timeout: 30000,
}, async () => {
  const name = "mm-crash-" + crypto.randomUUID();
  const queue = new Queue(name, { connection: connection() });
  const events = new QueueEvents(name, { connection: { ...connection(), maxRetriesPerRequest: null } });
  let recovery: Worker | undefined;
  try {
    await events.waitUntilReady();
    const job = await queue.add("fixture", {}, { removeOnComplete: true, removeOnFail: true });
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const {Worker}=require('bullmq');const {connection}=require('./dist/packages/core/state');new Worker(process.argv[1],()=>process.exit(86),{connection:{...connection(),maxRetriesPerRequest:null},lockDuration:1200,stalledInterval:700});`,
        name,
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    const [code] = await once(child, "exit");
    assert.equal(code, 86);
    assert.equal(await job.getState(), "active");
    const finished = job.waitUntilFinished(events, 12000);
    recovery = new Worker(name, async () => "recovered", {
      connection: { ...connection(), maxRetriesPerRequest: null },
      stalledInterval: 700,
      lockDuration: 4000,
    });
    assert.equal(await finished, "recovered");
  } finally {
    await recovery?.close();
    await events.close();
    try {
      await queue.obliterate({ force: true });
    } finally {
      await queue.close();
    }
  }
});
