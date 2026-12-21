import assert from "node:assert/strict";
import test from "node:test";
import { loadDvEngine, loadDvVerify } from "../packages/core/dv-jobs-adapters";

test("DV CLI loads the compiled conversion and verification modules", async () => {
  const engine = await loadDvEngine();
  const verifier = await loadDvVerify();
  assert.equal(typeof engine.inspectDv, "function");
  assert.equal(typeof engine.convertDv, "function");
  assert.equal(typeof verifier.verifyDv, "function");
});
