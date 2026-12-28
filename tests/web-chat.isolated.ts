import assert from "node:assert/strict";
import http from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { State } from "../packages/core/state";
import { createWebChatServer } from "../apps/manager/web-chat-server";
import {
  createPairingCode,
  hashToken,
  listSessions,
  revokeSession,
  SESSION_COOKIE,
} from "../packages/core/web-auth";
import { ensureTelegramOwner, ensureWebOwner, hasApprovalRights, WEB_OWNER_ACTOR } from "../packages/core/owner-channels";
import { deliverWebLive, deliverWebPush, queueWebOutbound } from "../packages/core/web-outbox";
import { loadOrCreateVapidKeys } from "../packages/core/web-push";
import { control } from "../packages/core/controls";
import { decide, type Hit } from "../packages/core/selection";
import { seedReadinessFixtures } from "./readiness-fixtures";

const staticDir = resolve(process.cwd(), "apps/manager/web");

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    return await fn(state);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

function request(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string } = {},
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolveResult, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path, method, headers: options.headers ?? {} },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () =>
            resolveResult({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      if (options.body !== undefined) req.write(options.body);
      req.end();
    },
  );
}

function cookieFrom(response: { headers: http.IncomingHttpHeaders }) {
  const raw = response.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(first, "expected Set-Cookie");
  return first.split(";")[0]!;
}

async function startServer(state: State, runtimeDir: string, pollMs = 60000) {
  return createWebChatServer({ state, port: 0, runtimeDir, staticDir, pollMs });
}

async function pair(port: number, state: State, label: string) {
  const pairing = await createPairingCode(state);
  const response = await request(port, "POST", "/api/pair", {
    headers: {
      "content-type": "application/json",
      origin: `http://127.0.0.1:${port}`,
      host: `127.0.0.1:${port}`,
    },
    body: JSON.stringify({ code: pairing.code, label }),
  });
  assert.equal(response.status, 200, response.body);
  const cookie = cookieFrom(response);
  const sessions = await listSessions(state);
  const session = sessions.find((row) => row.label === label);
  assert.ok(session);
  return { cookie, sessionId: session.id, response };
}

test("unpaired access, forged identity headers and cross-origin posts are rejected", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    await assert.rejects(
      createWebChatServer({ state, host: "0.0.0.0", port: 0, runtimeDir, staticDir }),
      /WEB_CHAT_LOOPBACK_ONLY/,
    );
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      assert.equal((await request(port, "GET", "/api/history")).status, 401);
      assert.equal((await request(port, "GET", "/api/session")).status, 401);
      assert.equal(
        (
          await request(port, "GET", "/api/history", {
            headers: { "tailscale-user-login": "owner@example.com" },
          })
        ).status,
        401,
      );
      const shell = await request(port, "GET", "/", {
        headers: { "tailscale-user-login": "owner@example.com" },
      });
      assert.equal(shell.status, 200);
      assert.match(String(shell.headers["content-security-policy"]), /script-src 'self'/);
      assert.doesNotMatch(shell.body, /Signal Harbor|web:owner/);
      const { cookie } = await pair(port, state, "Phone A");
      const origin = `http://127.0.0.1:${port}`;
      const body = JSON.stringify({ mid: "cross-origin-1", text: "status" });
      const headers = { "content-type": "application/json", cookie, host: `127.0.0.1:${port}` };
      assert.equal(
        (await request(port, "POST", "/api/message", { headers: { ...headers, origin: "https://evil.example" }, body })).status,
        403,
      );
      assert.equal((await request(port, "POST", "/api/message", { headers, body })).status, 403);
      assert.equal(
        (
          await request(port, "POST", "/api/message", {
            headers: { ...headers, origin, "sec-fetch-site": "cross-site" },
            body,
          })
        ).status,
        403,
      );
      const ok = await request(port, "POST", "/api/message", {
        headers: { ...headers, origin, "tailscale-user-login": "attacker@example.com" },
        body,
      });
      assert.equal(ok.status, 200, ok.body);
      const rows = await state.pool.query("select actor from web_outbox where mid=$1", ["cross-origin-1"]);
      assert.ok(rows.rows.every((row: { actor: string }) => row.actor === WEB_OWNER_ACTOR));
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("bad, expired, brute-forced and reused pairing codes fail without leaking codes", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const origin = `http://127.0.0.1:${port}`;
      const headers = { "content-type": "application/json", origin, host: `127.0.0.1:${port}` };
      const post = (code: string) =>
        request(port, "POST", "/api/pair", { headers, body: JSON.stringify({ code, label: "Phone" }) });
      const first = await createPairingCode(state);
      for (let i = 0; i < 5; i++) {
        const bad = await post("AAAA-BBBB-CCCC-DDDD");
        assert.equal(bad.status, 401);
        assert.doesNotMatch(bad.body, new RegExp(first.code.replaceAll("-", "") + "|" + first.code));
      }
      assert.equal((await post(first.code)).status, 401, "code is invalidated after five wrong guesses");
      const expiredCode = "ZZZZ-ZZZZ-ZZZZ-ZZZZ";
      await state.pool.query(
        "insert into web_pairing_codes(code_hash,expires_at) values($1,now()-interval '1 minute')",
        [hashToken(expiredCode.replaceAll("-", ""))],
      );
      assert.equal((await post(expiredCode)).status, 401);
      const fresh = await createPairingCode(state);
      const paired = await post(fresh.code);
      assert.equal(paired.status, 200);
      assert.match(String(paired.headers["set-cookie"]), /HttpOnly; Secure; SameSite=Strict/);
      assert.equal((await post(fresh.code)).status, 401, "one-time code cannot be reused");
      for (let i = 0; i < 10; i++) await post("QQQQ-QQQQ-QQQQ-QQQQ");
      const limited = await post("QQQQ-QQQQ-QQQQ-QQQQ");
      assert.equal(limited.status, 429);
      assert.ok(limited.headers["retry-after"]);
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("stolen or revoked sessions are rejected while two devices share one history", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const origin = `http://127.0.0.1:${port}`;
      const a = await pair(port, state, "Phone A");
      const b = await pair(port, state, "Phone B");
      const tokenA = decodeURIComponent(a.cookie.split("=")[1]!);
      const stored = await state.pool.query("select token_hash from web_sessions where id=$1", [a.sessionId]);
      assert.equal(stored.rows[0].token_hash, hashToken(tokenA));
      assert.notEqual(stored.rows[0].token_hash, tokenA);
      const headers = { "content-type": "application/json", origin, host: `127.0.0.1:${port}` };
      const sent = await request(port, "POST", "/api/message", {
        headers: { ...headers, cookie: a.cookie },
        body: JSON.stringify({ mid: "two-devices-1", text: "status" }),
      });
      assert.equal(sent.status, 200, sent.body);
      const historyB = await request(port, "GET", "/api/history", {
        headers: { cookie: b.cookie, host: `127.0.0.1:${port}` },
      });
      assert.equal(historyB.status, 200);
      const messages = JSON.parse(historyB.body).messages as Array<{ mid: string; direction: string }>;
      assert.ok(messages.some((m) => m.mid === "two-devices-1" && m.direction === "in"));
      assert.ok(messages.some((m) => m.mid === "two-devices-1" && m.direction === "out"));
      assert.equal(await revokeSession(state, a.sessionId), true);
      assert.equal(
        (await request(port, "GET", "/api/history", { headers: { cookie: a.cookie, host: `127.0.0.1:${port}` } })).status,
        401,
      );
      assert.equal(
        (await request(port, "GET", "/api/history", { headers: { cookie: b.cookie, host: `127.0.0.1:${port}` } })).status,
        200,
      );
      assert.equal(
        (
          await request(port, "GET", "/api/history", {
            headers: { cookie: `${SESSION_COOKIE}=tampered-token-value-1234567890`, host: `127.0.0.1:${port}` },
          })
        ).status,
        401,
      );
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("script text in titles stays JSON text and the page never renders HTML", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const { cookie } = await pair(port, state, "Phone");
      await ensureWebOwner(state.pool);
      await queueWebOutbound(
        state.pool,
        WEB_OWNER_ACTOR,
        "script-title-1",
        '<script>alert("x")</script> <img src=x onerror=alert(1)>',
      );
      const history = await request(port, "GET", "/api/history", {
        headers: { cookie, host: `127.0.0.1:${port}` },
      });
      assert.equal(history.status, 200);
      assert.match(String(history.headers["content-type"]), /application\/json/);
      assert.match(String(history.headers["content-security-policy"]), /default-src 'self'/);
      const parsed = JSON.parse(history.body) as { messages: Array<{ body: string }> };
      assert.ok(parsed.messages.some((m) => m.body.includes("<script>alert")));
      const shell = await request(port, "GET", "/", { headers: { host: `127.0.0.1:${port}` } });
      assert.doesNotMatch(shell.body, /<script>alert|onerror=/);
      const render = readFileSync("apps/manager/web/render.js", "utf8");
      const app = readFileSync("apps/manager/web/app.js", "utf8");
      assert.doesNotMatch(render + app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("double send with the same client mid creates one message and one reply", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const origin = `http://127.0.0.1:${port}`;
      const { cookie } = await pair(port, state, "Phone");
      const headers = { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, cookie };
      const body = JSON.stringify({ mid: "double-send-1", text: "Download Signal Harbor" });
      const [first, second] = await Promise.all([
        request(port, "POST", "/api/message", { headers, body }),
        request(port, "POST", "/api/message", { headers, body }),
      ]);
      assert.equal(first.status, 200, first.body);
      assert.equal(second.status, 200, second.body);
      const rows = await state.pool.query(
        "select direction,count(*)::int n from web_outbox where actor=$1 and mid=$2 group by direction order by direction",
        [WEB_OWNER_ACTOR, "double-send-1"],
      );
      assert.deepEqual(rows.rows, [
        { direction: "in", n: 1 },
        { direction: "out", n: 1 },
      ]);
      const cached = await state.pool.query(
        "select count(*)::int n from messages where actor=$1 and mid=$2",
        [WEB_OWNER_ACTOR, "double-send-1"],
      );
      assert.equal(cached.rows[0].n, 1);
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("server restart mid-reply keeps the pending reply and delivers it once", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const first = await startServer(state, runtimeDir);
    let cookie = "";
    try {
      const port = first.port;
      const paired = await pair(port, state, "Phone");
      cookie = paired.cookie;
      const sent = await request(port, "POST", "/api/message", {
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${port}`,
          host: `127.0.0.1:${port}`,
          cookie,
        },
        body: JSON.stringify({ mid: "restart-mid-1", text: "status" }),
      });
      assert.equal(sent.status, 200, sent.body);
    } finally {
      await first.close();
    }
    const pending = await state.pool.query(
      "select state from web_outbox where actor=$1 and mid=$2 and direction='out'",
      [WEB_OWNER_ACTOR, "restart-mid-1"],
    );
    assert.equal(pending.rows[0].state, "pending");
    const second = await startServer(state, runtimeDir);
    try {
      const port = second.port;
      const history = await request(port, "GET", "/api/history", {
        headers: { cookie, host: `127.0.0.1:${port}` },
      });
      assert.equal(history.status, 200);
      const messages = JSON.parse(history.body).messages as Array<{ mid: string; direction: string; body: string }>;
      assert.ok(messages.some((m) => m.mid === "restart-mid-1" && m.direction === "out"));
      const writes: string[] = [];
      const connections = new Map([[WEB_OWNER_ACTOR, new Set([{ write: (chunk: string) => (writes.push(chunk), true) }])]]);
      await deliverWebLive(state, connections);
      assert.equal(writes.length, 1);
      assert.match(writes[0]!, /event: message/);
      assert.match(writes[0]!, /restart-mid-1/);
      await deliverWebLive(state, connections);
      assert.equal(writes.length, 1, "sent reply is not delivered twice");
      const replay = await request(port, "POST", "/api/message", {
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${port}`,
          host: `127.0.0.1:${port}`,
          cookie,
        },
        body: JSON.stringify({ mid: "restart-mid-1", text: "status" }),
      });
      assert.equal(replay.status, 200);
      const count = await state.pool.query(
        "select count(*)::int n from web_outbox where actor=$1 and mid=$2 and direction='out'",
        [WEB_OWNER_ACTOR, "restart-mid-1"],
      );
      assert.equal(count.rows[0].n, 1);
    } finally {
      await second.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

async function seedVideoSearch(
  state: State,
  actor: string,
  title: { id: string; name: string; year: number; kind: "movie"; aliases: string[] },
  release: Hit,
) {
  const requestId = (
    await state.pool.query(
      "insert into requests(actor,title,season,units) values($1,$2,1,'{1}') returning id",
      [actor, title.id],
    )
  ).rows[0].id as string;
  const [verdict] = decide({ data: title, season: 1, units: [1] }, [release]);
  assert.ok(verdict);
  const decision = {
    key: verdict.key,
    outcome: verdict.outcome,
    units: verdict.units,
    reasons: verdict.reasons,
    quality: verdict.quality,
  };
  await state.pool.query("insert into searches(request,phase,attempt,revision) values($1,'review',1,0)", [
    requestId,
  ]);
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt) values($1,$2,$3::jsonb,$4::jsonb,1)",
    [requestId, verdict.key, JSON.stringify(release), JSON.stringify(decision)],
  );
  return { requestId, key: verdict.key };
}

test("approvals require a verified unrevoked owner channel with approval rights and Telegram stays strict", async () => {
  await withSchema(async (state) => {
    const title = { id: "web-chat-movie", name: "Amber Meridian", year: 2031, kind: "movie" as const, aliases: [] };
    await state.tx((db) => state.put(db, title));
    const release: Hit = {
      provider: "prowlarr",
      ref: "1:abc",
      name: "Amber Meridian 2031 1080p WEB-DL",
      infoHash: "c".repeat(40),
      seeds: 5,
      issuer: "Independent Indexer",
      bytes: 4096,
    };
    await ensureWebOwner(state.pool);
    const web = await seedVideoSearch(state, WEB_OWNER_ACTOR, title, release);
    assert.equal(await hasApprovalRights(state.pool, WEB_OWNER_ACTOR), true);
    const approved = await state.tx((db) => control(db, WEB_OWNER_ACTOR, `/approve ${web.requestId} ${web.key}`));
    assert.match(approved, /^Approved /);
    assert.equal(
      (await state.pool.query("select accepted from discoveries where request=$1 and key=$2", [web.requestId, web.key]))
        .rows[0].accepted,
      true,
    );
    const local = await seedVideoSearch(state, "local", title, release);
    assert.match(
      await state.tx((db) => control(db, "local", `/approve ${local.requestId} ${local.key}`)),
      /Discovery only\. Verify permissions/,
    );
    await ensureTelegramOwner(state.pool, "telegram:42");
    const telegram = await seedVideoSearch(state, "telegram:42", title, release);
    assert.match(
      await state.tx((db) => control(db, "telegram:42", `/approve ${telegram.requestId} ${telegram.key}`)),
      /^Approved /,
    );
    const noSeed = await seedVideoSearch(state, "telegram:42", title, { ...release, seeds: 0 });
    assert.match(
      await state.tx((db) => control(db, "telegram:42", `/approve ${noSeed.requestId} ${noSeed.key}`)),
      /No confirmed seeder|Discovery only/,
    );
    await state.pool.query(
      "insert into owner_channels(actor,channel,verified,approval_rights) values('web:unapproved','web',true,false)",
    );
    const unapproved = await seedVideoSearch(state, "web:unapproved", title, release);
    assert.match(
      await state.tx((db) => control(db, "web:unapproved", `/approve ${unapproved.requestId} ${unapproved.key}`)),
      /Discovery only\. Verify permissions/,
    );
    await state.pool.query("update owner_channels set revoked_at=now() where actor=$1", [WEB_OWNER_ACTOR]);
    const revoked = await seedVideoSearch(state, WEB_OWNER_ACTOR, title, release);
    assert.match(
      await state.tx((db) => control(db, WEB_OWNER_ACTOR, `/approve ${revoked.requestId} ${revoked.key}`)),
      /Discovery only\. Verify permissions/,
    );
  });
});

test("migration 0128 is additive, idempotent, backfills Telegram and old queries still run", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const temp = mkdtempSync(join(tmpdir(), "mm-web-migrations-"));
  const previous = process.cwd();
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    cpSync("migrations", join(temp, "migrations"), { recursive: true });
    rmSync(join(temp, "migrations", "0128_web_chat.sql"));
    cpSync("data", join(temp, "data"), { recursive: true });
    process.chdir(temp);
    state = new State(schema);
    await state.migrate();
    await state.pool.query(
      "insert into requests(actor,season,units) values('telegram:777',1,'{1}')",
    );
    cpSync(resolve(previous, "migrations", "0128_web_chat.sql"), join(temp, "migrations", "0128_web_chat.sql"));
    await state.migrate();
    await state.migrate();
    const channel = await state.pool.query(
      "select channel,verified,approval_rights from owner_channels where actor='telegram:777'",
    );
    assert.deepEqual(channel.rows[0], { channel: "telegram", verified: true, approval_rights: true });
    const tables = await state.pool.query(
      "select to_regclass('web_pairing_codes') pairing,to_regclass('web_sessions') sessions,to_regclass('web_push_subscriptions') push,to_regclass('web_outbox') outbox",
    );
    assert.ok(Object.values(tables.rows[0]).every(Boolean));
    const legacy = await state.pool.query(
      "select actor,title,season,units from requests where actor like 'telegram:%' order by created limit 5",
    );
    assert.equal(legacy.rowCount, 1);
    await state.pool.query("insert into web_outbox(actor,mid,direction,body) values('web:owner','m1','out','hello')");
    await state.pool.query(
      "insert into web_outbox(actor,mid,direction,body) values('web:owner','m1','out','hello') on conflict(actor,mid,direction) do nothing",
    );
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 1);
  } finally {
    process.chdir(previous);
    if (state) await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("web outbox is ordered, at-least-once, deduplicated and removes expired push subscriptions", async () => {
  await withSchema(async (state) => {
    await ensureWebOwner(state.pool);
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-1", "first");
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-2", "second");
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-1", "first");
    const writes: string[] = [];
    const connections = new Map([[WEB_OWNER_ACTOR, new Set([{ write: (chunk: string) => (writes.push(chunk), true) }])]]);
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 2);
    assert.ok(writes[0]!.indexOf("first") >= 0 && writes[1]!.indexOf("second") >= 0);
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 2);
    const pending = await state.pool.query(
      "select count(*)::int n from web_outbox where actor=$1 and state='pending'",
      [WEB_OWNER_ACTOR],
    );
    assert.equal(pending.rows[0].n, 0);
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const ecdh = (await import("node:crypto")).createECDH("prime256v1");
      ecdh.generateKeys();
      const p256dh = ecdh.getPublicKey().toString("base64url");
      const auth = (await import("node:crypto")).randomBytes(16).toString("base64url");
      await state.pool.query(
        "insert into web_push_subscriptions(actor,endpoint,p256dh,auth) values($1,$2,$3,$4),($1,$5,$3,$4)",
        [WEB_OWNER_ACTOR, "https://push.example/expired", p256dh, auth, "https://push.example/ok"],
      );
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "push-1", "Signal Harbor available");
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(null, { status: String(url).endsWith("/expired") ? 410 : 201 });
      };
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, 2);
      const subs = await state.pool.query(
        "select endpoint,last_success_at from web_push_subscriptions order by endpoint",
      );
      assert.equal(subs.rowCount, 1);
      assert.equal(subs.rows[0].endpoint, "https://push.example/ok");
      assert.ok(subs.rows[0].last_success_at);
      const pushed = await state.pool.query(
        "select pushed_at from web_outbox where actor=$1 and mid='push-1'",
        [WEB_OWNER_ACTOR],
      );
      assert.ok(pushed.rows[0].pushed_at);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
