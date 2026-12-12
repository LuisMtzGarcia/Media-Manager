import test from "node:test";
import assert from "node:assert/strict";
import { authorized, query } from "../packages/core/diagnostics";
import { safeEvent } from "../packages/core/log";
import { LocalAI } from "../packages/core/ai";
test("strict read-only pagination and bearer auth", () => {
  const key = "x".repeat(64);
  assert.equal(authorized("Bearer " + key, key), true);
  for (const header of ["", key, "Bearer " + key + "!"]) assert.equal(authorized(header, key), false);
  for (const bad of [
    { view: "sql" },
    { command: "shell" },
    { limit: 51 },
    { offset: -1 },
    { trace: "not-an-id" },
  ])
    assert.equal(query.safeParse(bad).success, false);
});
test("logs admit no free-form failure or provider data", () => {
  const sample = "Authorization: Bearer password123";
  assert.equal(
    JSON.stringify(safeEvent(sample, sample, sample)),
    JSON.stringify({ code: "UNEXPECTED" }),
  );
});
test("inference busy or offline returns no suggestion and leaves title resolution independent", async () => {
  assert.equal(
    await new LocalAI(async () => {
      throw Error();
    }).suggest("title", "x"),
    null,
  );
  let count = 0;
  assert.equal(
    await new LocalAI(async () => {
      count++;
      return Response.json([{ is_processing: true, n_ctx: 16384 }]);
    }).suggest("title", "x"),
    null,
  );
  assert.equal(count, 1);
});
