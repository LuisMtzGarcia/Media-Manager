"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const PRELOAD = path.join(__dirname, "..", "scripts", "readiness-isolation.cjs");

// Inert sentinels injected before requiring the preload. If the preload's
// BullMQ/fetch guards are missing (WIP), the sentinel Queue is exposed and
// the original fetch escapes, which these child checks detect.
const SENTINEL_PRELUDE = `
const Module = require("node:module");
const sentinel = { bullmqLoads: 0, pgLoads: 0 };
class SentinelQueue { async add() { return "ESCAPED_QUEUE"; } async close() {} }
class FakePool {
  constructor(config) { this.options = config; }
}
const fakePg = { Pool: FakePool };
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === "bullmq") { sentinel.bullmqLoads++; return { Queue: SentinelQueue, Worker: SentinelQueue }; }
  if (req === "pg") { sentinel.pgLoads++; return fakePg; }
  return origLoad.call(this, req, ...rest);
};
globalThis.__sentinel = sentinel;
globalThis.__originalFetchCalls = 0;
globalThis.fetch = async () => { globalThis.__originalFetchCalls++; return "ESCAPED_FETCH"; };
`;

function runChild(port, body) {
  const env = { ...process.env };
  if (port === undefined) delete env.READINESS_PG_PORT;
  else env.READINESS_PG_PORT = String(port);
  const script = SENTINEL_PRELUDE + `\n(async () => { ${body} })().catch((e) => { console.error(e); process.exit(1); });`;
  return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env });
}

test("preload blocks BullMQ and fetch, sets markers, retargets loopback 15432 only", async () => {
  const body = `
    require(${JSON.stringify(PRELOAD)});
    const assert = require("node:assert/strict");
    const { Queue, Worker } = require("bullmq");
    const pg = require("pg");
    assert.equal(globalThis.__sentinel.bullmqLoads, 0, "sentinel BullMQ loader must not be reached");
    assert.ok(globalThis.__sentinel.pgLoads >= 1, "pg must load through the sentinel");
    assert.equal(globalThis.__READINESS_ISOLATION_ACTIVE__, true);
    assert.equal(globalThis.__READINESS_PG_PORT__, 60997);
    const q = new Queue();
    assert.equal(q.on(), q);
    await q.close();
    await assert.rejects(q.add(), /READINESS_QUEUE_BLOCKED/);
    await assert.rejects(q.upsertJobScheduler(), /READINESS_QUEUE_BLOCKED/);
    await assert.rejects(q.getActiveCount(), /READINESS_QUEUE_BLOCKED/);
    await assert.rejects(q.getWaitingCount(), /READINESS_QUEUE_BLOCKED/);
    assert.equal(Worker, Queue);
    await assert.rejects(globalThis.fetch("https://example.invalid"), /READINESS_NETWORK_BLOCKED/);
    assert.equal(globalThis.__originalFetchCalls, 0, "original fetch must not escape");
    const loopback = new pg.Pool({ host: "127.0.0.1", port: 15432 });
    assert.equal(loopback.options.port, 60997);
    assert.equal(loopback.options.host, "127.0.0.1");
    const otherPort = new pg.Pool({ host: "127.0.0.1", port: 15433 });
    assert.equal(otherPort.options.port, 15433);
    const otherHost = new pg.Pool({ host: "db.example.invalid", port: 15432 });
    assert.equal(otherHost.options.port, 15432);
  `;
  const r = runChild(60997, body);
  assert.equal(r.status, 0, r.stderr);
});

test("preload rejects missing, unsafe, and out-of-range ports", () => {
  for (const port of [undefined, "abc", 19999, 65536, 8080, 15432, 16379]) {
    const r = runChild(port, `require(${JSON.stringify(PRELOAD)});`);
    assert.notEqual(r.status, 0, `port ${port} must fail`);
    assert.match(r.stderr, /READINESS_PG_PORT_MISSING/, `port ${port}`);
  }
});
