"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { validate } = require("../scripts/readiness-library-guard.cjs");
const { runDatabase } = require("../scripts/readiness-db.cjs");
test("ordinary DB entry rejects media suites, duplicate tests and empty selections before launching anything", async () => {
  for (const tests of [
    [],
    ["dist/tests/offers.live.js"],
    ["dist/tests/releases.live.js"],
    ["dist/tests/intake.live.js"],
    ["dist/tests/readiness-comic-flow.isolated.js"],
    ["dist/tests/readiness-compendium-flow.isolated.js"],
    ["tests/readiness-restart.test.cjs"],
    ["dist/tests/search.live.js", "dist/tests/search.live.js"],
  ]) {
    await assert.rejects(
      runDatabase({ tools: __dirname, tests }),
      /READINESS_TEST_NOT_ALLOWLISTED|READINESS_ARGUMENTS/,
    );
  }
});
test("private queue accepts both socket forms and cannot fall through to other ports", () => {
  // Capture connection attempts before loading the adapter. No socket is opened.
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const assert = require("node:assert/strict");
    const net = require("node:net");
    const observed = [];
    const { isolate } = require("./scripts/readiness-queue.cjs");
    net.Socket.prototype.connect = function (...args) {
      const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
      observed.push([opts.host ?? args[1], opts.port ?? opts]);
      return this;
    };
    Object.assign(process.env, { READINESS_PG_PORT: "62121", REDIS_PASSWORD: "a".repeat(64) });
    for (const port of ["", "16379", "25601", "62121", "65536"]) {
      process.env.READINESS_QUEUE_PORT = port;
      assert.throws(isolate, /READINESS_PORT_UNSAFE/);
    }
    process.env.READINESS_QUEUE_PORT = "62122";
    isolate();
    const loopback = "127.0.0.1";
    new net.Socket().connect(15432, loopback);
    new net.Socket().connect({host:loopback, port:16379});
    new net.Socket().connect([{host:loopback, port:15432}]);
    for (const args of [["15432", loopback], [15432, "localhost"], [15432, "203.0.113.1"],
                        [8080, loopback], [{path:"unused"}]]) {
      assert.throws(() => new net.Socket().connect(...args), /READINESS_NETWORK_BLOCKED/);
    }
    assert.deepEqual(observed, [[loopback,62121],[loopback,62122],[loopback,62121]]);
  `,
    ],
    {
      cwd: require("node:path").join(__dirname, ".."),
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.equal(child.status, 0, child.stderr);
});
const env = {
  AUDIT_ROOT: "D:\\MediaManager\\Processing\\readiness-komga-" + "a".repeat(32),
  AUDIT_BOOT: "b".repeat(32),
  AUDIT_BUNDLE: "C:\\test",
  AUDIT_PORT: "58292",
  AUDIT_SERVER: "800",
};
test("library sandbox rejects a service port, the database port, and invalid process identity", () => {
  assert.equal(validate(env, "komga").port, 58292);
  for (const port of [
    "",
    "1.3",
    "20000.2",
    "x",
    "65536",
    "8080",
    "9696",
    "15432",
    "16379",
    "18096",
    "25601",
    "58292",
  ])
    assert.throws(
      () => validate({ ...env, AUDIT_PORT: port, READINESS_PG_PORT: "58292" }, "komga"),
      /READINESS_LIBRARY_REQUIRED/,
    );
  for (const key of Object.keys(env))
    assert.throws(() => validate({ ...env, [key]: undefined }, "komga"), /READINESS_LIBRARY_REQUIRED/);
});
test("library sandbox rejects wrong service, traversal, non-owned and installation paths", () => {
  assert.throws(() => validate(env, "jellyfin"), /READINESS_LIBRARY_REQUIRED/);
  for (const root of [
    "D:\\MediaManager",
    "D:\\MediaManager\\Library\\Comics",
    env.AUDIT_ROOT + "\\..",
    env.AUDIT_ROOT.slice(0, -1),
    env.AUDIT_ROOT.replace("D:", "C:"),
  ])
    assert.throws(() => validate({ ...env, AUDIT_ROOT: root }, "komga"), /READINESS_LIBRARY_REQUIRED/);
});
