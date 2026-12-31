import assert from "node:assert/strict";
import test from "node:test";
import { shouldReplacePlannedStep } from "../packages/core/search";

const step = (overrides: Partial<{ request: string; key: string; state: string; revision: number | string }> = {}) => ({
  request: "request-1",
  key: "key-new",
  state: "planned",
  revision: 5,
  ...overrides,
});

test("planned acquisition steps are repinned when a retry selects a different key or revision", () => {
  assert.equal(shouldReplacePlannedStep(step({ key: "key-old" }), "request-1", "key-new", 5), true);
  assert.equal(shouldReplacePlannedStep(step({ revision: 3 }), "request-1", "key-new", 5), true);
  assert.equal(shouldReplacePlannedStep(step({ revision: "3" }), "request-1", "key-new", 5), true);
});

test("planned replacement leaves current and non-planned steps alone", () => {
  assert.equal(shouldReplacePlannedStep(undefined, "request-1", "key-new", 5), false);
  assert.equal(shouldReplacePlannedStep(step(), "request-1", "key-new", 5), false);
  assert.equal(shouldReplacePlannedStep(step({ key: "key-old" }), "request-2", "key-new", 5), false);
  for (const state of ["downloading", "checking", "staging", "preparing", "predownloading", "prestaged", "bound", "failed", "stopped"]) {
    assert.equal(
      shouldReplacePlannedStep(step({ key: "key-old", state }), "request-1", "key-new", 5),
      false,
      state,
    );
  }
});
