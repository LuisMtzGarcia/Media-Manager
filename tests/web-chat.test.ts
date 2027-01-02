import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  bindHost,
  isLoopbackHost,
  originAllowed,
  parseCookies,
  RateLimiter,
  readJsonBody,
} from "../packages/core/web-security";
import {
  formatPairingCode,
  generatePairingCode,
  hashToken,
  normalizePairingCode,
  sessionCookie,
  clearSessionCookie,
} from "../packages/core/web-auth";
import {
  encryptWebPush,
  pushPayload,
  sendWebPush,
  validSubscription,
  vapidAuthorization,
  type VapidKeys,
} from "../packages/core/web-push";

test("server refuses non-loopback bind addresses", () => {
  for (const host of ["0.0.0.0", "::", "192.168.1.5", "10.0.0.2", "example.com", ""]) {
    assert.equal(isLoopbackHost(host), false, host);
    assert.throws(() => bindHost(host), /WEB_CHAT_LOOPBACK_ONLY/, host);
  }
  assert.equal(bindHost("127.0.0.1"), "127.0.0.1");
  assert.equal(bindHost("::1"), "::1");
  assert.equal(bindHost("localhost"), "127.0.0.1");
});

test("pairing codes are high entropy, normalized and stored only as hashes", () => {
  const code = generatePairingCode();
  assert.match(code, /^[A-Z2-9]{16}$/);
  assert.equal(normalizePairingCode(formatPairingCode(code)), code);
  assert.equal(normalizePairingCode("abcd-efgh"), "ABCDEFGH");
  assert.notEqual(hashToken(code), code);
  assert.equal(hashToken(code).length, 64);
  assert.notEqual(generatePairingCode(), generatePairingCode());
});

test("session cookie is HttpOnly, Secure, SameSite=Strict and clears", () => {
  const cookie = sessionCookie("secret-token");
  assert.match(cookie, /^mm_session=secret-token;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.match(clearSessionCookie(), /Max-Age=0/);
  assert.deepEqual(parseCookies("a=1; mm_session=abc%2Fdef; a=2"), { a: "1", mm_session: "abc/def" });
});

test("origin checks require configured origin plus loopback and reject foreign hosts", () => {
  const req = (headers: Record<string, string>) => ({ headers }) as never;
  const configured = "https://pc.tailnet.ts.net";
  const same = req({ host: "127.0.0.1:3220", origin: "http://127.0.0.1:3220" });
  assert.equal(originAllowed(same, { requireOrigin: true, configured, port: 3220 }), true);
  assert.equal(
    originAllowed(req({ host: "127.0.0.1:3220", origin: "https://evil.example" }), {
      requireOrigin: true,
      configured,
      port: 3220,
    }),
    false,
  );
  assert.equal(
    originAllowed(req({ host: "127.0.0.1:3220" }), { requireOrigin: true, configured, port: 3220 }),
    false,
  );
  assert.equal(
    originAllowed(req({ host: "127.0.0.1:3220" }), { requireOrigin: false, configured, port: 3220 }),
    true,
  );
  assert.equal(
    originAllowed(
      req({
        host: "127.0.0.1:3220",
        origin: "http://127.0.0.1:3220",
        "sec-fetch-site": "cross-site",
      }),
      { requireOrigin: true, configured, port: 3220 },
    ),
    false,
  );
  assert.equal(
    originAllowed(req({ host: "pc.tailnet.ts.net", origin: "https://pc.tailnet.ts.net" }), {
      requireOrigin: true,
      configured,
      port: 3220,
    }),
    true,
  );
  assert.equal(
    originAllowed(req({ host: "evil.example", origin: "https://evil.example" }), {
      requireOrigin: true,
      configured,
      port: 3220,
    }),
    false,
  );
  assert.equal(
    originAllowed(req({ host: "127.0.0.1:3220", origin: "https://pc.tailnet.ts.net" }), {
      requireOrigin: true,
      configured,
      port: 3220,
    }),
    false,
  );
  assert.equal(
    originAllowed(req({ host: "127.0.0.1:3220", origin: "http://127.0.0.1:3220" }), {
      requireOrigin: true,
      port: 3220,
    }),
    false,
  );
});

test("rate limiter bounds attempts and reports retry delay", () => {
  const limiter = new RateLimiter(3, 60_000);
  const now = 1_000_000;
  assert.equal(limiter.check("ip", now).allowed, true);
  assert.equal(limiter.check("ip", now + 1).allowed, true);
  assert.equal(limiter.check("ip", now + 2).allowed, true);
  const blocked = limiter.check("ip", now + 3);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= 60);
  assert.equal(limiter.check("other", now + 3).allowed, true);
});

test("body reader enforces JSON content type and size limit", async () => {
  const request = (body: string, type = "application/json", length?: number) =>
    ({
      headers: {
        "content-type": type,
        ...(length === undefined ? {} : { "content-length": String(length) }),
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(body);
      },
    }) as never;
  assert.deepEqual(await readJsonBody(request('{"ok":true}')), { ok: true });
  await assert.rejects(readJsonBody(request("{}", "text/plain")), /unsupported media type/);
  await assert.rejects(readJsonBody(request("x".repeat(200), "application/json", 200), 100), /too large/);
  await assert.rejects(readJsonBody(request("{bad")), /invalid request/);
});

test("push subscriptions allow only Apple HTTPS default-port endpoints without credentials or IP literals", () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const p256dh = ecdh.getPublicKey().toString("base64url");
  const auth = randomBytes(16).toString("base64url");
  const keys = { p256dh, auth };
  assert.ok(validSubscription({ endpoint: "https://web.push.apple.com/x", keys }));
  for (const endpoint of [
    "http://web.push.apple.com/x",
    "https://push.example/x",
    "https://web.push.apple.com:8443/x",
    "https://user:pass@web.push.apple.com/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://web.push.apple.com.evil.example/x",
  ])
    assert.equal(validSubscription({ endpoint, keys }), undefined, endpoint);
  assert.equal(validSubscription({ endpoint: "https://web.push.apple.com/x", keys: { p256dh: "bad", auth } }), undefined);
  assert.equal(validSubscription({ endpoint: "https://web.push.apple.com/x", keys: { p256dh, auth: "bad" } }), undefined);
});

test("sendWebPush revalidates the endpoint before any network call", async () => {
  const keys: VapidKeys = {
    publicKey: "x".repeat(87),
    privateKey: "x".repeat(87),
    subject: "mailto:owner@localhost.invalid",
  };
  let called = 0;
  const http: typeof fetch = async () => {
    called++;
    return new Response(null, { status: 201 });
  };
  await assert.rejects(
    sendWebPush(
      { endpoint: "https://push.example/x", p256dh: "x".repeat(87), auth: "x".repeat(22) },
      "{}",
      keys,
      { http },
    ),
    /BAD_SUBSCRIPTION/,
  );
  assert.equal(called, 0);
});

test("push payload is generic by default and never contains approval links", () => {
  const generic = JSON.parse(pushPayload(false, "Signal Harbor (2026) available"));
  assert.equal(generic.body, "Media Manager has an update");
  assert.doesNotMatch(JSON.stringify(generic), /Signal Harbor|approve|token|https?:/i);
  const titled = JSON.parse(pushPayload(true, "Signal Harbor (2026) available"));
  assert.match(titled.body, /Signal Harbor/);
  assert.equal(titled.url, "/");
});

test("web push encryption round-trips and VAPID JWT is ES256", () => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  const payload = Buffer.from(JSON.stringify({ body: "Media Manager has an update" }));
  const body = encryptWebPush(payload, {
    p256dh: ua.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
  });
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const asPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const shared = ua.computeSecret(asPublic);
  const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
  const prkKey = hmac(auth, shared);
  const ikm = hmac(
    prkKey,
    Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]),
  );
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  assert.equal(plain.at(-1), 2);
  assert.deepEqual(plain.subarray(0, -1), payload);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const keys: VapidKeys = {
    publicKey: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]).toString("base64url"),
    privateKey: Buffer.from(pair.privateKey.export({ format: "der", type: "pkcs8" })).toString("base64url"),
    subject: "mailto:owner@localhost.invalid",
  };
  const header = vapidAuthorization("https://push.example/x", keys, 1000);
  const match = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(match);
  assert.equal(match[2], keys.publicKey);
  const [h, p, s] = match[1]!.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
  assert.equal(claims.aud, "https://push.example");
  assert.equal(claims.exp, 1000 + 12 * 3600);
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${h}.${p}`),
      { key: pair.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s!, "base64url"),
    ),
    true,
  );
});

test("page shell has no inline script or inline handlers and renders text safely", () => {
  const html = readFileSync("apps/manager/web/index.html", "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  assert.ok(scripts.length > 0);
  assert.ok(scripts.every((tag) => /\bsrc=/.test(tag)), "all scripts must be external");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /style\s*=/i);
  const app = readFileSync("apps/manager/web/app.js", "utf8");
  const render = readFileSync("apps/manager/web/render.js", "utf8");
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(render, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.match(render, /textContent/);
  assert.match(html, /id="message-hint"/);
  assert.doesNotMatch(html, /Download a title or reply with a number/);
});

test("/searches review lines do not create web reply-choice buttons", () => {
  const source = readFileSync("apps/manager/web/render.js", "utf8").replace(/\bexport\s+/g, "");
  const context: { extractChoices?: (text: string) => Array<{ label: string; value: string }> } = {};
  runInNewContext(source + "\nthis.extractChoices = extractChoices;", context);
  const choices = context.extractChoices;
  assert.ok(choices);
  assert.equal(
    choices(
      "f130def0 · Dune · review · 14d old · Dune 2021 1080p WEB-DL · Review source with /why f130def0 abcdef012345. Draft with /template f130def0 abcdef012345 1 · file manifest: /template f130def0 abcdef012345 1, verify .runtime/sources.json, then /retry f130def0 · /reject f130def0 abcdef012345 · /results f130def0",
    ).length,
    0,
  );
  assert.equal(
    choices(
      "abcdef12 · Saga · review · 3d old · Waiting for your numbered choice: Some Listing · answer the numbered prompt in chat · /cancel abcdef12 · /results abcdef12",
    ).length,
    0,
  );
  assert.ok(choices("1. First\n2. Second\nReply with a number or cancel").length > 0);
});

test("web composer sends a new mid for edited text and reuses the pending mid only for unchanged retries", async () => {
  const source = readFileSync("apps/manager/web/app.js", "utf8").replace(
    /^import .*;\s*$/gm,
    "",
  );
  type FakeElement = {
    textContent: string;
    hidden: boolean;
    disabled: boolean;
    checked: boolean;
    value: string;
    listeners: Map<string, (event?: unknown) => unknown>;
    classList: { toggle(): void };
    addEventListener(type: string, listener: (event?: unknown) => unknown): void;
  };
  const element = (): FakeElement => {
    const listeners = new Map<string, (event?: unknown) => unknown>();
    return {
      textContent: "",
      hidden: false,
      disabled: false,
      checked: false,
      value: "",
      listeners,
      classList: { toggle() {} },
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
    };
  };
  const elements = new Map<string, FakeElement>();
  for (const id of [
    "login-view",
    "chat-view",
    "pair-form",
    "pair-code",
    "pair-label",
    "pair-submit",
    "pair-status",
    "messages",
    "message-form",
    "message-input",
    "send-button",
    "retry-button",
    "send-status",
    "connection-status",
    "refresh-button",
    "push-button",
    "push-status",
    "show-titles",
  ])
    elements.set(id, element());
  const posts: Array<{ mid: string; text: string }> = [];
  let failures = 0;
  let generated = 0;
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const fetchStub = async (path: string, options: { body?: string } = {}) => {
    if (path === "/api/session") return { ok: false, status: 401, json: async () => null };
    if (path === "/api/message") {
      const body = JSON.parse(String(options.body)) as { mid: string; text: string };
      posts.push(body);
      if (failures > 0) {
        failures--;
        return { ok: false, status: 500, json: async () => null };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          inbound: { id: 1, body: body.text },
          message: { id: 2, body: "ok" },
        }),
      };
    }
    throw Error("unexpected fetch " + path);
  };
  runInNewContext(source, {
    document: {
      visibilityState: "visible",
      addEventListener() {},
      getElementById: (id: string) => elements.get(id) ?? null,
    },
    window: { addEventListener() {} },
    fetch: fetchStub,
    crypto: { randomUUID: () => "generated-mid-" + ++generated },
    renderMessages() {},
    enablePush() {},
    console,
  });
  await flush();
  const form = elements.get("message-form")!;
  const input = elements.get("message-input")!;
  const retry = elements.get("retry-button")!;
  const submit = () => {
    form.listeners.get("submit")?.({ preventDefault() {} });
  };
  input.value = "first try";
  failures = 1;
  submit();
  await flush();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { mid: "generated-mid-1", text: "first try" });
  assert.equal(retry.hidden, false);

  input.value = "corrected text";
  failures = 1;
  submit();
  await flush();
  assert.equal(posts.length, 2);
  assert.equal(posts[1]!.text, "corrected text");
  assert.notEqual(
    posts[1]!.mid,
    posts[0]!.mid,
    "edited text after a lost response must not reuse the failed message id",
  );
  assert.equal(retry.hidden, false);

  failures = 0;
  retry.listeners.get("click")?.();
  await flush();
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[2], { mid: posts[1]!.mid, text: "corrected text" });
  assert.equal(retry.hidden, true);
});
