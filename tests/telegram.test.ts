import test from "node:test";
import assert from "node:assert/strict";
import { pair } from "../packages/core/pairing";
import { listen, Telegram, authorizedUpdate } from "../packages/core/telegram";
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
test("rate limit returns immediately with the full retry_after", async () => {
  const api = new Telegram("fake", async () =>
    Response.json({ ok: false, parameters: { retry_after: 2 } }, { status: 429 }),
  );
  api.allowed.clear();
  api.allowed.add("42");
  const started = Date.now();
  await assert.rejects(api.send("telegram:42", "busy"), (error: unknown) => {
    assert.equal((error as { retryAfter?: number }).retryAfter, 2);
    return true;
  });
  assert.ok(Date.now() - started < 1000, "send must not wait inside the API call");
});
test("long replies split on safe boundaries and keep the Request id", async () => {
  const sent: string[] = [];
  const api = new Telegram("fake", async (_url, options) => {
    sent.push(JSON.parse(String(options?.body)).text);
    return Response.json({ ok: true, result: {} });
  });
  api.allowed.clear();
  api.allowed.add("42");
  const lines = Array.from(
    { length: 260 },
    (_, index) => "Line " + index + " " + "word ".repeat(4) + "😀",
  );
  const body = lines.join("\n") + "\nRequest 12345678-1234-4123-8123-123456789abc";
  await api.send("telegram:42", body);
  assert.ok(sent.length > 1);
  assert.equal(sent.join(""), body);
  assert.ok(sent.every((chunk) => chunk.length <= 4000));
  assert.match(sent.at(-1) ?? "", /Request 12345678-1234-4123-8123-123456789abc$/);
  for (const chunk of sent) {
    const first = chunk.charCodeAt(0);
    const last = chunk.charCodeAt(chunk.length - 1);
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), "chunk must not start with a low surrogate");
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "chunk must not end with a high surrogate");
  }
});
test("missing or bad Telegram settings name the setting without printing its value", async () => {
  const previous = {
    token: process.env.TELEGRAM_TOKEN,
    users: process.env.TELEGRAM_USERS,
    after: process.env.TELEGRAM_PAIRED_AFTER,
  };
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TELEGRAM_USERS;
    delete process.env.TELEGRAM_PAIRED_AFTER;
    await assert.rejects(listen({} as never), /TELEGRAM_CONFIG/);
    assert.ok(errors.some((line) => /TELEGRAM_TOKEN/.test(line)));
    process.env.TELEGRAM_TOKEN = "123456:" + "a".repeat(35);
    process.env.TELEGRAM_USERS = "not-a-number-secret";
    errors.length = 0;
    await assert.rejects(listen({} as never), /TELEGRAM_CONFIG/);
    assert.ok(errors.some((line) => /TELEGRAM_USERS/.test(line)));
    assert.ok(errors.every((line) => !line.includes("not-a-number-secret")));
    process.env.TELEGRAM_USERS = "42";
    process.env.TELEGRAM_PAIRED_AFTER = "12secret";
    errors.length = 0;
    await assert.rejects(listen({} as never), /TELEGRAM_CONFIG/);
    assert.ok(errors.some((line) => /TELEGRAM_PAIRED_AFTER/.test(line)));
    assert.ok(errors.every((line) => !line.includes("12secret")));
  } finally {
    console.error = original;
    if (previous.token === undefined) delete process.env.TELEGRAM_TOKEN;
    else process.env.TELEGRAM_TOKEN = previous.token;
    if (previous.users === undefined) delete process.env.TELEGRAM_USERS;
    else process.env.TELEGRAM_USERS = previous.users;
    if (previous.after === undefined) delete process.env.TELEGRAM_PAIRED_AFTER;
    else process.env.TELEGRAM_PAIRED_AFTER = previous.after;
  }
});
const fakeToken = "123456:" + "a".repeat(35);
test("private pairing ignores /start, groups, mismatched users, wrong codes and bots", async () => {
  const lines: string[] = [];
  const result = await pair(
    fakeToken,
    (x) => lines.push(x),
    async (url, options) => {
      if (String(url).endsWith("/getMe"))
        return Response.json({ ok: true, result: { is_bot: true, username: "fakebot" } });
      if (String(url).endsWith("/getWebhookInfo"))
        return Response.json({ ok: true, result: { url: "" } });
      assert.ok(String(url).endsWith("/getUpdates"));
      assert.equal(options?.redirect, "error");
      assert.ok(lines.every((l) => !l.includes(fakeToken)));
      const code = lines.at(-1) ?? "";
      assert.match(code, /^\/pair [a-f0-9]{24}$/);
      const msg = (
        update_id: number,
        text = code,
        from = 45,
        chat = 45,
        type = "private",
        is_bot = false,
      ) => ({ update_id, message: { text, from: { id: from, is_bot }, chat: { id: chat, type } } });
      return Response.json({
        ok: true,
        result: [
          msg(1, "/start"),
          msg(2, code, 45, 45, "group"),
          msg(3, code, 44),
          msg(4, code, 45, 45, "private", true),
          msg(5, "/pair bogus"),
          msg(6, code, 12345678901, 12345678901),
        ],
      });
    },
  );
  assert.deepEqual(result, { id: 12345678901, offset: 7 });
});
test("pairing refuses existing webhooks, expired challenges and malformed credentials", async () => {
  const silent = () => {};
  let hook = true;
  let now = 0;
  const http: typeof fetch = async (url) => {
    if (String(url).endsWith("/getMe"))
      return Response.json({ ok: true, result: { is_bot: true, username: "fakebot" } });
    if (String(url).endsWith("/getWebhookInfo"))
      return Response.json({ ok: true, result: { url: hook ? "https://example.org" : "" } });
    assert.equal(hook, false);
    now = 301000;
    return Response.json({ ok: true, result: [] });
  };
  await assert.rejects(pair("bad", silent, http), /INVALID_TOKEN/);
  await assert.rejects(pair(fakeToken, silent, http), /WEBHOOK_ACTIVE/);
  hook = false;
  await assert.rejects(
    pair(fakeToken, silent, http, () => now),
    /PAIR_EXPIRED/,
  );
});
