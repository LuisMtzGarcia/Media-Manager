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
  assert.equal(safeEvent("PROVIDER_HTTP_5XX", undefined, "book").provider, "book");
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
test("long-context local model is accepted and the active model id is used", async () => {
  const calls: { path: string; body?: { model?: string; temperature?: number } }[] = [];
  const value = await new LocalAI(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname === "/slots") return Response.json([{ is_processing: false, n_ctx: 65536 }]);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "muse" }] });
    if (url.pathname === "/v1/chat/completions")
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Superior Spider-Man" } }],
      });
    throw Error(url.pathname);
  }).suggest("title", "Superior Spidermna");
  assert.equal(value, "Superior Spider-Man");
  assert.deepEqual(
    calls.map((call) => call.path),
    ["/slots", "/v1/models", "/v1/chat/completions"],
  );
  assert.equal(calls[2].body?.model, "muse");
  assert.equal(calls[2].body?.temperature, 0);
});
test("128K-context diagnostic uses active museab model with bounded completion", async () => {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const value = await new LocalAI(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname === "/slots") return Response.json([{ is_processing: false, n_ctx: 131072 }]);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "museab" }] });
    if (url.pathname === "/v1/chat/completions")
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Likely a transient slot timeout." } }],
      });
    throw Error(url.pathname);
  }).suggest("diagnostic", "Job failed once, then succeeded on retry.");
  assert.equal(value, "Likely a transient slot timeout.");
  assert.deepEqual(
    calls.map((call) => call.path),
    ["/slots", "/v1/models", "/v1/chat/completions"],
  );
  assert.equal(calls[2].body?.model, "museab");
  assert.equal(calls[2].body?.temperature, 0);
  assert.equal(calls[2].body?.max_tokens, 512);
  assert.deepEqual(calls[2].body?.chat_template_kwargs, { reasoning_effort: "low" });
});
test("128K-context non-stop completion is rejected", async () => {
  const value = await new LocalAI(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/slots") return Response.json([{ is_processing: false, n_ctx: 131072 }]);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "museab" }] });
    return Response.json({
      choices: [{ finish_reason: "length", message: { content: "Truncated" } }],
    });
  }).suggest("diagnostic", "x");
  assert.equal(value, null);
});
test("small-context server is ignored without attempting completion", async () => {
  const calls: string[] = [];
  assert.equal(
    await new LocalAI(async (input) => {
      calls.push(new URL(String(input)).pathname);
      return Response.json([{ is_processing: false, n_ctx: 4096 }]);
    }).suggest("title", "x"),
    null,
  );
  assert.deepEqual(calls, ["/slots"]);
});
