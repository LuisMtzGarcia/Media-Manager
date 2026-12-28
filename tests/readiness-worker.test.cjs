"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

// Fake BullMQ installed before any dist module loads. No sockets, no fetch.
const calls = { closures: 0, queued: 0 };
class FakeQueue extends EventEmitter {
  constructor() { super(); }
  async upsertJobScheduler() {}
  async close() { calls.closures++; }
  async add() { calls.queued++; }
  async getActiveCount() { return 0; }
  async getWaitingCount() { return 0; }
}
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === "bullmq") return { Queue: FakeQueue, Worker: FakeQueue };
  return origLoad.call(this, req, ...rest);
};
globalThis.fetch = async () => { throw Error("READINESS_NETWORK_BLOCKED"); };

const imp = (n) => require("../dist/packages/core/" + n);
for (const [name, cls, method] of [
  ["releases", "Releases", "check"],
  ["requests", "Requests", "reconcile"],
  ["acquire", "Acquisition", "reconcile"],
  ["staging", "Staging", "reconcile"],
  ["post-transfer", "PostTransfer", "reconcile"],
]) imp(name)[cls].prototype[method] = async () => {};
imp("search").Searches.prototype.reconcile = async () => 0;
imp("search").Searches.prototype.due = async () => [{ request: "controlled" }];
const logCodes = [];
imp("log").log = (code) => { logCodes.push(code); };
const { Pipeline } = imp("worker");
const { ComicIntakeWorker } = imp("comic-intake");

const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

function harness() {
  const state = { started: 0, dispatchWhileHeld: 0, delivered: 0, held: undefined };
  let release;
  ComicIntakeWorker.prototype.runDue = async function () {
    state.started++;
    await new Promise((ok) => { state.held = ok; release = ok; });
    if (this.__fail) throw Error("CONTROLLED_INTAKE_FAILURE");
    return 1;
  };
  return { state, release: () => release?.() };
}

test("continuous: failed pass is logged, dispatch/deliver unstarved, cleanup complete, then recovers", async () => {
  calls.closures = 0; calls.queued = 0; logCodes.length = 0; unhandled.length = 0;
  const orig = ComicIntakeWorker.prototype.runDue;
  const { state } = harness();
  let failFirst = true;
  ComicIntakeWorker.prototype.runDue = async function () {
    state.started++;
    await new Promise((ok) => { state.held = ok; });
    if (failFirst) { failFirst = false; throw Error("CONTROLLED_INTAKE_FAILURE"); }
    return 1;
  };
  const pipe = new Pipeline({}, {}, async () => {});
  pipe.dispatch = async () => { if (state.held) state.dispatchWhileHeld++; };
  let tick = 0;
  pipe.deliver = async () => {
    state.delivered++;
    if (++tick === 1) { state.held?.(); return; } // release failing pass, keep looping
    state.held?.(); // release recovering pass
    process.emit("SIGTERM"); // process-local stop only
  };
  try {
    await pipe.run(false);
  } finally { await pipe.close(); }
  ComicIntakeWorker.prototype.runDue = orig;
  assert.equal(state.started, 2, "second tick started a new pass after failure");
  assert.equal(state.delivered, 2);
  assert.equal(state.dispatchWhileHeld, 2, "dispatch ran while a pass was held");
  assert.equal(calls.queued, 2, "searches enqueued on both ticks");
  assert.ok(logCodes.includes("INTAKE_FAILED"), "sanitized failure logged");
  assert.ok(calls.closures >= 3, "workers/queues closed");
  assert.equal(unhandled.length, 0, "no unhandled rejection");
  assert.equal(process.listenerCount("SIGINT"), 0);
  assert.equal(process.listenerCount("SIGTERM"), 0);
});

test("real runDue: second claim failure cannot escape while first claim is held", async () => {
  unhandled.length = 0;
  const origRunDue = ComicIntakeWorker.prototype.runDue;
  let releaseFirst;
  const state = {
    pool: {
      query: async (sql, params) => {
        if (sql.startsWith("select id from comic_intakes")) return { rows: [{ id: 1 }, { id: 2 }] };
        if (params?.[0] === 1) {
          await new Promise((ok) => { releaseFirst = ok; });
          return { rows: [] };
        }
        throw Error("SYNTHETIC_CLAIM_FAILURE");
      },
    },
  };
  try {
    const pass = new ComicIntakeWorker(state).runDue();
    const caught = [];
    pass.catch((e) => caught.push(e));
    for (let i = 0; i < 20 && typeof releaseFirst !== "function"; i++) await new Promise((ok) => setImmediate(ok));
    assert.equal(typeof releaseFirst, "function", "first claim must be held before releasing");
    releaseFirst();
    await assert.rejects(pass, /SYNTHETIC_CLAIM_FAILURE/);
    assert.equal(unhandled.length, 0, "no detached unhandled rejection");
    assert.equal(caught.length, 1);
  } finally {
    ComicIntakeWorker.prototype.runDue = origRunDue;
  }
});

test("once: a search created by the intake pass is not enqueued in the same pass", async () => {
  calls.queued = 0;
  const origRunDue = ComicIntakeWorker.prototype.runDue;
  const searches = imp("search").Searches.prototype;
  const origDue = searches.due;
  let intakeStarted = false;
  ComicIntakeWorker.prototype.runDue = async function () {
    intakeStarted = true;
    return 1;
  };
  searches.due = async () => (intakeStarted ? [{ request: "from-intake" }] : []);
  const pipe = new Pipeline({}, {}, async () => {});
  pipe.dispatch = async () => {};
  pipe.deliver = async () => {};
  try {
    await pipe.run(true);
    assert.equal(calls.queued, 0, "intake-created search must wait for the next pass");
  } finally {
    ComicIntakeWorker.prototype.runDue = origRunDue;
    searches.due = origDue;
    await pipe.close();
  }
});

test("once: failed pass rejects run and cleanup still runs", async () => {
  calls.closures = 0; logCodes.length = 0; unhandled.length = 0;
  const state = { started: 0, delivered: 0 };
  ComicIntakeWorker.prototype.runDue = async function () {
    state.started++;
    throw Error("CONTROLLED_INTAKE_FAILURE");
  };
  const pipe = new Pipeline({}, {}, async () => {});
  pipe.dispatch = async () => {};
  pipe.deliver = async () => { state.delivered++; };
  await assert.rejects(pipe.run(true), /CONTROLLED_INTAKE_FAILURE/);
  await pipe.close();
  assert.equal(state.started, 1);
  assert.ok(calls.closures >= 3, "workers/queues closed despite failure");
  assert.equal(unhandled.length, 0);
  assert.equal(process.listenerCount("SIGINT"), 0);
  assert.equal(process.listenerCount("SIGTERM"), 0);
});
