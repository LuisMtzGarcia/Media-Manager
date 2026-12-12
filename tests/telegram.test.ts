import test from "node:test";
import assert from "node:assert/strict";
import { Telegram, authorizedUpdate } from "../packages/core/telegram";
test("private chat must match an authorized human", () => {
  const message = { chat: { id: 42, type: "private" }, from: { id: 42 }, text: "yes" };
  const ids = new Set(["42"]);
  for (const m of [
    { ...message, chat: { id: 42, type: "group" } },
    { ...message, from: { id: 1 } },
    { ...message, from: { id: 42, is_bot: true } },
  ])
    assert.equal(authorizedUpdate({ message: m, update_id: 3 }, ids), null);
  assert.equal(authorizedUpdate({ message, update_id: 3 }, ids)?.actor, "telegram:42");
});
test("long poll sends offset, never sends to unlisted chat", async () => {
  const api = new Telegram("fake", async (_, o) => {
    assert.equal(JSON.parse(String(o?.body)).offset, 30);
    return Response.json({ ok: true, result: [] });
  });
  api.allowed.clear();
  api.allowed.add("42");
  assert.deepEqual(await api.poll(30), []);
  await assert.rejects(api.send("telegram:41", "denied"), /DENIED/);
});
