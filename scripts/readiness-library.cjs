"use strict";
// Configured by the standalone probe after claiming its new, empty profile.
// The DB controller needs an NTFS temp directory. Only the test process writes
// generated media, with TEMP redirected into the checked Processing sandbox.
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { runDatabase, suites } = require("./readiness-db.cjs");
const { validate } = require("./readiness-library-guard.cjs");

async function runLibraryTests(kind) {
  const suite = suites[process.env.AUDIT_SUITE];
  if (!suite || suite.kind !== kind) throw Error("READINESS_LIBRARY_SUITE");
  validate(process.env, kind);
  const tmp = process.env.AUDIT_PG_TEMP;
  if (!tmp || !path.isAbsolute(tmp) || path.parse(tmp).root.toLowerCase() === "d:\\")
    throw Error("PG_TEMP_REQUIRED");
  // Keep the library client's event loop running while the database test
  // works, so idle connections close before the final inventory request.
  const child = spawn(process.execPath, [__filename], {
    cwd: path.resolve(__dirname, ".."),
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, TEMP: tmp, TMP: tmp, AUDIT_LIBRARY: kind },
  });
  const [status] = await once(child, "close");
  if (status !== 0) throw Error("READINESS_LIBRARY_DB_FAILED");
}
if (require.main === module) {
  const suite = suites[process.env.AUDIT_SUITE];
  if (!suite || process.env.AUDIT_LIBRARY !== suite.kind) throw Error("READINESS_LIBRARY_SUITE");
  validate(process.env, suite.kind);
  runDatabase({
    tools: path.join(process.env.AUDIT_BUNDLE, ".tools"),
    tests: ["dist/tests/" + suite.test + ".js"],
    library: process.env,
  }).catch((e) => {
    console.error(/^READINESS_[A-Z_]+/.test(e.message) ? e.message : "READINESS_DB_FAILURE");
    process.exitCode = 1;
  });
}
module.exports = { runLibraryTests };
