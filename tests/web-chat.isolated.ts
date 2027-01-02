import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import http from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { State } from "../packages/core/state";
import { createWebChatServer } from "../apps/manager/web-chat-server";
import {
  createPairingCode,
  createSession,
  hashToken,
  listSessions,
  pruneWebState,
  revokeAllSessions,
  revokeSession,
  SESSION_COOKIE,
} from "../packages/core/web-auth";
import { ensureTelegramOwner, ensureWebOwner, hasApprovalRights, WEB_OWNER_ACTOR } from "../packages/core/owner-channels";
import { deliverWebAlerts, deliverWebLive, deliverWebPush, notifyWebItems, queueWebOutbound, type LiveConnection } from "../packages/core/web-outbox";
import { notifyHeldItems, queueHeldNotice } from "../packages/core/item-notices";
import { loadOrCreateVapidKeys } from "../packages/core/web-push";
import { control } from "../packages/core/controls";
import { decide, type Hit } from "../packages/core/selection";
import { seedReadinessFixtures } from "./readiness-fixtures";

const staticDir = resolve(process.cwd(), "apps/manager/web");

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    return await fn(state, schema);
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

const configuredOrigin = "https://pc.tailnet.ts.net";

async function startServer(state: State, runtimeDir: string, pollMs = 60000) {
  return createWebChatServer({ state, port: 0, runtimeDir, staticDir, pollMs, configuredOrigin });
}

function pushKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

async function activeSession(state: State, label = "Phone") {
  const session = await createSession(state, WEB_OWNER_ACTOR, label);
  return { ...session, cookie: `${SESSION_COOKIE}=${session.token}` };
}

async function subscribePush(state: State, sessionId: string, endpoint: string) {
  const keys = pushKeys();
  await state.pool.query(
    `insert into web_push_subscriptions(actor,session_id,endpoint,p256dh,auth,updated_at)
     values($1,$2,$3,$4,$5,now())
     on conflict(session_id) do update set endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=now()`,
    [WEB_OWNER_ACTOR, sessionId, endpoint, keys.p256dh, keys.auth],
  );
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error("timeout");
}

function openStream(port: number, cookie: string) {
  const events: string[] = [];
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: "/api/events",
      method: "GET",
      headers: { cookie, host: `127.0.0.1:${port}` },
    },
    (res) => {
      res.on("data", (chunk) => events.push(Buffer.from(chunk).toString("utf8")));
      res.on("end", () => resolveClosed());
      res.on("close", () => resolveClosed());
    },
  );
  req.on("error", () => resolveClosed());
  req.end();
  return { events, closed, close: () => req.destroy() };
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
      createWebChatServer({ state, host: "0.0.0.0", port: 0, runtimeDir, staticDir, configuredOrigin }),
      /WEB_CHAT_LOOPBACK_ONLY/,
    );
    await assert.rejects(
      createWebChatServer({ state, host: "127.0.0.1", port: 0, runtimeDir, staticDir }),
      /WEB_CHAT_ORIGIN/,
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
      assert.equal(
        (
          await request(port, "POST", "/api/pair", {
            headers: {
              "content-type": "application/json",
              host: "evil.example",
              origin: "https://evil.example",
            },
            body: JSON.stringify({ code: "AAAA-BBBB-CCCC-DDDD" }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await request(port, "GET", "/api/session", {
            headers: { host: "pc.tailnet.ts.net", origin: configuredOrigin },
          })
        ).status,
        401,
      );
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

test("wrong pairing guesses do not burn active codes and a valid code still pairs after failures", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const origin = `http://127.0.0.1:${port}`;
      const headers = { "content-type": "application/json", origin, host: `127.0.0.1:${port}` };
      const post = (code: string, extra: Record<string, string> = {}) =>
        request(port, "POST", "/api/pair", {
          headers: { ...headers, ...extra },
          body: JSON.stringify({ code, label: "Phone" }),
        });
      const first = await createPairingCode(state);
      const second = await createPairingCode(state);
      for (let i = 0; i < 8; i++) {
        const bad = await post("AAAA-BBBB-CCCC-DDDD", { "x-forwarded-for": `203.0.113.${i + 1}` });
        assert.ok([401, 429].includes(bad.status), String(bad.status));
        assert.doesNotMatch(bad.body, new RegExp(first.code.replaceAll("-", "") + "|" + first.code));
      }
      const attempts = await state.pool.query(
        "select attempts from web_pairing_codes where code_hash=any($1::text[])",
        [[hashToken(first.code.replaceAll("-", "")), hashToken(second.code.replaceAll("-", ""))]],
      );
      assert.ok(attempts.rows.every((row: { attempts: number }) => row.attempts === 0));
      const pairedFirst = await post(first.code);
      assert.equal(pairedFirst.status, 200, pairedFirst.body);
      assert.match(String(pairedFirst.headers["set-cookie"]), /HttpOnly; Secure; SameSite=Strict/);
      const pairedSecond = await post(second.code);
      assert.equal(pairedSecond.status, 200, pairedSecond.body);
      assert.equal((await post(first.code)).status, 401, "one-time code cannot be reused");
      const expiredCode = "ZZZZ-ZZZZ-ZZZZ-ZZZZ";
      await state.pool.query(
        "insert into web_pairing_codes(code_hash,expires_at) values($1,now()-interval '1 minute')",
        [hashToken(expiredCode.replaceAll("-", ""))],
      );
      assert.equal((await post(expiredCode)).status, 401);
      for (let i = 0; i < 20; i++) await post("QQQQ-QQQQ-QQQQ-QQQQ");
      const limited = await post("QQQQ-QQQQ-QQQQ-QQQQ");
      assert.equal(limited.status, 429);
      assert.ok(limited.headers["retry-after"]);
      const fresh = await createPairingCode(state);
      assert.equal((await post(fresh.code)).status, 200, "owner can still pair while another caller is limited");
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
    let sessionId = "";
    try {
      const port = first.port;
      const paired = await pair(port, state, "Phone");
      cookie = paired.cookie;
      sessionId = paired.sessionId;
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
      const connection: LiveConnection = {
        sessionId,
        actor: WEB_OWNER_ACTOR,
        write: (chunk: string) => {
          writes.push(chunk);
          return true;
        },
      };
      const connections = new Map([[sessionId, new Set([connection])]]);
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

test("/searches over web shows review holds safely with commands and stays actor scoped", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir);
    try {
      const port = server.port;
      const origin = `http://127.0.0.1:${port}`;
      const { cookie } = await pair(port, state, "Phone");
      await ensureWebOwner(state.pool);
      const title = {
        id: "web-chat-script-hold",
        name: "<script>alert('hold')</script> Dune",
        year: 2024,
        kind: "movie" as const,
        aliases: [],
      };
      await state.tx((db) => state.put(db, title));
      const release: Hit = {
        provider: "prowlarr",
        ref: "1:hold",
        name: "<script>alert('hold')</script> Dune 2024 1080p WEB-DL",
        infoHash: "b".repeat(40),
        seeds: 5,
        issuer: "Independent Indexer",
        bytes: 4096,
      };
      const hold = await seedVideoSearch(state, WEB_OWNER_ACTOR, title, release);
      const other = await seedVideoSearch(state, "telegram:42", title, release);
      const short = hold.requestId.slice(0, 8);
      const key12 = hold.key.slice(0, 12);
      const summary =
        title.name +
        " 2024 1080p WEB-DL · Review source with /why " +
        short +
        " " +
        key12 +
        ". Draft with /template " +
        short +
        " " +
        key12 +
        " 1";
      await state.pool.query("update requests set created=now()-interval '14 days' where id=$1", [
        hold.requestId,
      ]);
      await state.pool.query("update searches set summary=$2 where request=$1", [
        hold.requestId,
        summary,
      ]);
      const sent = await request(port, "POST", "/api/message", {
        headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, cookie },
        body: JSON.stringify({ mid: "searches-hold-1", text: "/searches" }),
      });
      assert.equal(sent.status, 200, sent.body);
      assert.match(String(sent.headers["content-type"]), /application\/json/);
      assert.ok(sent.body.includes("<script>alert('hold')</script> Dune"));
      const parsed = JSON.parse(sent.body) as { message: { body: string } };
      const body = parsed.message.body;
      assert.ok(body.includes(short + " · " + title.name + " · review · 14d old · "));
      assert.ok(body.includes("/why " + short + " " + key12));
      assert.ok(body.includes("/reject " + short + " " + key12));
      assert.ok(body.includes("/results " + short));
      assert.ok(body.includes("file manifest: /template " + short + " " + key12 + " 1"));
      assert.ok(body.includes(".runtime/sources.json"));
      assert.ok(body.includes("/retry " + short));
      assert.doesNotMatch(body, /^\s*\d{1,3}\.\s+/m);
      assert.doesNotMatch(body, /\breply\b|\bchoose\b|\bselection\b|\bcancel\b/i);
      assert.ok(!body.includes(other.requestId.slice(0, 8) + " · "));
      const outbox = await state.pool.query(
        "select body from web_outbox where actor=$1 and mid=$2 and direction='out'",
        [WEB_OWNER_ACTOR, "searches-hold-1"],
      );
      assert.equal(outbox.rows[0].body, body);
      const history = await request(port, "GET", "/api/history", {
        headers: { cookie, host: `127.0.0.1:${port}` },
      });
      assert.equal(history.status, 200);
      assert.match(String(history.headers["content-type"]), /application\/json/);
      const messages = (JSON.parse(history.body) as { messages: Array<{ body: string }> }).messages;
      assert.ok(messages.some((message) => message.body === body));
      const shell = await request(port, "GET", "/", { headers: { host: `127.0.0.1:${port}` } });
      assert.doesNotMatch(shell.body, /<script>alert\('hold'\)<\/script> Dune/);
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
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
    await createSession(state, WEB_OWNER_ACTOR, "Phone");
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

test("migration 0128 applies after 0129 and 0130 are already recorded", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const temp = mkdtempSync(join(tmpdir(), "mm-web-migration-order-"));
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
    const before = (
      await state.pool.query(
        "select name from migrations where name in ('0128_web_chat.sql','0129_book_feed_budget.sql','0130_import_moves.sql') order by name",
      )
    ).rows.map((row: { name: string }) => row.name);
    assert.deepEqual(before, ["0129_book_feed_budget.sql", "0130_import_moves.sql"]);
    cpSync(resolve(previous, "migrations", "0128_web_chat.sql"), join(temp, "migrations", "0128_web_chat.sql"));
    await state.migrate();
    const after = (
      await state.pool.query(
        "select name from migrations where name in ('0128_web_chat.sql','0129_book_feed_budget.sql','0130_import_moves.sql') order by name",
      )
    ).rows.map((row: { name: string }) => row.name);
    assert.deepEqual(after, [
      "0128_web_chat.sql",
      "0129_book_feed_budget.sql",
      "0130_import_moves.sql",
    ]);
    await createSession(state, WEB_OWNER_ACTOR, "Phone");
    await state.pool.query("insert into web_outbox(actor,mid,direction,body) values('web:owner','m1','out','hello')");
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
    const session = await activeSession(state, "Phone A");
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-1", "first");
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-2", "second");
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "order-1", "first");
    const writes: string[] = [];
    const connection: LiveConnection = {
      sessionId: session.sessionId,
      actor: WEB_OWNER_ACTOR,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    };
    const connections = new Map([[session.sessionId, new Set([connection])]]);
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
    const live = await state.pool.query(
      "select count(*)::int n from web_deliveries where session_id=$1 and live_delivered_at is not null",
      [session.sessionId],
    );
    assert.equal(live.rows[0].n, 2);
    await state.pool.query(
      "update web_outbox set created=now()-interval '8 days' where mid in ('order-1','order-2')",
    );
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const expiredSession = await activeSession(state, "Phone Expired");
      const okSession = await activeSession(state, "Phone OK");
      await subscribePush(state, expiredSession.sessionId, "https://web.push.apple.com/expired");
      await subscribePush(state, okSession.sessionId, "https://web.push.apple.com/ok");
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
      assert.equal(subs.rows[0].endpoint, "https://web.push.apple.com/ok");
      assert.ok(subs.rows[0].last_success_at);
      const pushed = await state.pool.query(
        "select push_state,push_sent_at from web_deliveries where session_id=$1 and outbox_id=(select id from web_outbox where mid='push-1')",
        [okSession.sessionId],
      );
      assert.equal(pushed.rows[0].push_state, "sent");
      assert.ok(pushed.rows[0].push_sent_at);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("revoking a device closes its live stream, removes push subscriptions and blocks push after revoke", async () => {
  await withSchema(async (state, schema) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir, 60000);
    try {
      const port = server.port;
      const a = await pair(port, state, "Phone A");
      const b = await pair(port, state, "Phone B");
      await subscribePush(state, a.sessionId, "https://web.push.apple.com/a");
      await subscribePush(state, b.sessionId, "https://web.push.apple.com/b");
      const stream = openStream(port, a.cookie);
      await waitFor(() => stream.events.join("").includes("event: ready"));
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "revoke-msg-1", "secret after revoke");
      const cli = new State(schema);
      try {
        assert.equal(await revokeSession(cli, a.sessionId), true);
      } finally {
        await cli.close();
      }
      await Promise.race([
        stream.closed,
        new Promise((_, reject) => setTimeout(() => reject(Error("stream did not close")), 2000)),
      ]);
      const subs = await state.pool.query(
        "select session_id from web_push_subscriptions order by session_id",
      );
      assert.deepEqual(subs.rows.map((row: { session_id: string }) => row.session_id), [b.sessionId]);
      const writes: string[] = [];
      const stale: LiveConnection = {
        sessionId: a.sessionId,
        actor: WEB_OWNER_ACTOR,
        write: (chunk: string) => {
          writes.push(chunk);
          return true;
        },
      };
      await deliverWebLive(state, new Map([[a.sessionId, new Set([stale])]]));
      assert.equal(writes.length, 0, "revoked session must not receive live delivery");
      assert.doesNotMatch(stream.events.join(""), /secret after revoke/);
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 201 });
      };
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.deepEqual(calls, ["https://web.push.apple.com/b"]);
      const cli2 = new State(schema);
      try {
        await revokeAllSessions(cli2);
      } finally {
        await cli2.close();
      }
      assert.equal(
        (await state.pool.query("select count(*)::int n from web_push_subscriptions")).rows[0].n,
        0,
      );
      const expired = await activeSession(state, "Phone Expired");
      await subscribePush(state, expired.sessionId, "https://web.push.apple.com/expired");
      await state.pool.query(
        "update web_sessions set expires_at=now()-interval '1 minute' where id=$1",
        [expired.sessionId],
      );
      await pruneWebState(state);
      assert.equal(
        (await state.pool.query("select count(*)::int n from web_push_subscriptions where session_id=$1", [
          expired.sessionId,
        ])).rows[0].n,
        0,
      );
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("overlapping push ticks claim with a lease and send once", async () => {
  await withSchema(async (state, schema) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const session = await activeSession(state, "Phone");
      await subscribePush(state, session.sessionId, "https://web.push.apple.com/lease");
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "lease-1", "hello");
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return new Response(null, { status: 201 });
      };
      const second = new State(schema);
      try {
        await Promise.all([
          deliverWebPush(state, { vapid, http: fakeHttp }),
          deliverWebPush(second, { vapid, http: fakeHttp }),
        ]);
      } finally {
        await second.close();
      }
      assert.equal(calls.length, 1);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("live delivery to one device does not suppress push for another offline device", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const a = await activeSession(state, "Phone A");
      const b = await activeSession(state, "Phone B");
      await subscribePush(state, a.sessionId, "https://web.push.apple.com/a");
      await subscribePush(state, b.sessionId, "https://web.push.apple.com/b");
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "two-device-1", "hello");
      const writes: string[] = [];
      const connection: LiveConnection = {
        sessionId: a.sessionId,
        actor: WEB_OWNER_ACTOR,
        write: (chunk: string) => {
          writes.push(chunk);
          return true;
        },
      };
      await deliverWebLive(state, new Map([[a.sessionId, new Set([connection])]]));
      assert.equal(writes.length, 1);
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 201 });
      };
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.deepEqual(calls, ["https://web.push.apple.com/b"]);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("revoked Telegram owner channel stays revoked after new messages", async () => {
  await withSchema(async (state) => {
    await ensureTelegramOwner(state.pool, "telegram:42");
    await state.pool.query("update owner_channels set revoked_at=now() where actor='telegram:42'");
    await ensureTelegramOwner(state.pool, "telegram:42");
    const row = (
      await state.pool.query("select revoked_at from owner_channels where actor='telegram:42'")
    ).rows[0];
    assert.ok(row.revoked_at);
    assert.equal(await hasApprovalRights(state.pool, "telegram:42"), false);
    await ensureTelegramOwner(state.pool, "telegram:43");
    assert.equal(await hasApprovalRights(state.pool, "telegram:43"), true);
  });
});

test("web outbox creates no rows before pairing and retention bounds old rows", async () => {
  await withSchema(async (state) => {
    await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "pre-pair-1", "hello");
    await state.pool.query(
      "insert into web_outbox(actor,mid,direction,body) values($1,'pre-pair-2','out','hello')",
      [WEB_OWNER_ACTOR],
    );
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
    await activeSession(state, "Phone");
    for (let i = 0; i < 230; i++)
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, `retain-${i}`, `message ${i}`);
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir, 50);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const rows = await state.pool.query(
        "select mid from web_outbox where actor=$1 order by id",
        [WEB_OWNER_ACTOR],
      );
      assert.equal(rows.rowCount, 230, "recent pending rows are kept until delivered or aged out");
      assert.ok(rows.rows.some((row: { mid: string }) => row.mid === "retain-229"));
      assert.ok(rows.rows.some((row: { mid: string }) => row.mid === "retain-0"));
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("dropped database listener does not crash the server and revocation still closes streams", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir, 50);
    try {
      const port = server.port;
      const paired = await pair(port, state, "Phone");
      const stream = openStream(port, paired.cookie);
      await waitFor(() => stream.events.join("").includes("event: ready"));
      const killed = await state.pool.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
         where datname=current_database() and pid<>pg_backend_pid()
           and query ilike '%listen web_sessions_revoked%'`,
      );
      assert.ok((killed.rowCount ?? 0) >= 1, "listener backend should be found");
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal((await request(port, "GET", "/healthz")).status, 200);
      await revokeSession(state, paired.sessionId);
      await Promise.race([
        stream.closed,
        new Promise((_, reject) => setTimeout(() => reject(Error("stream did not close")), 3000)),
      ]);
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("two live streams for one session are both closed on revoke and a fifth is capped", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    const server = await startServer(state, runtimeDir, 60000);
    try {
      const port = server.port;
      const paired = await pair(port, state, "Phone");
      const first = openStream(port, paired.cookie);
      const second = openStream(port, paired.cookie);
      await waitFor(
        () =>
          first.events.join("").includes("event: ready") &&
          second.events.join("").includes("event: ready"),
      );
      await revokeSession(state, paired.sessionId);
      await Promise.race([
        Promise.all([first.closed, second.closed]),
        new Promise((_, reject) => setTimeout(() => reject(Error("streams did not close")), 3000)),
      ]);
      const other = await pair(port, state, "Phone 2");
      const streams = [0, 1, 2, 3].map(() => openStream(port, other.cookie));
      await waitFor(() => streams.every((s) => s.events.join("").includes("event: ready")));
      const fifth = openStream(port, other.cookie);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(fifth.events.join("").includes("event: ready") === false);
      for (const stream of [...streams, fifth]) stream.close();
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("database restart while a page is open fails closed and revoke during outage is enforced", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-chat-"));
    let outage = false;
    const flakyPool = new Proxy(state.pool, {
      get(target, property) {
        if (property === "query")
          return (...args: unknown[]) => {
            if (outage) return Promise.reject(Error("DB_DOWN"));
            return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const flakyState = { ...state, pool: flakyPool, tx: state.tx.bind(state) } as State;
    const server = await createWebChatServer({
      state: flakyState,
      port: 0,
      runtimeDir,
      staticDir,
      pollMs: 50,
      configuredOrigin,
    });
    try {
      const port = server.port;
      const paired = await pair(port, state, "Phone");
      const stream = openStream(port, paired.cookie);
      await waitFor(() => stream.events.join("").includes("event: ready"));
      const killer = new State((await state.pool.query("select current_schema() as s")).rows[0].s);
      try {
        await killer.pool.query(
          `select pg_terminate_backend(pid) from pg_stat_activity
           where datname=current_database() and pid<>pg_backend_pid()`,
        );
      } finally {
        await killer.close();
      }
      await waitFor(async () => {
        try {
          return (await request(port, "GET", "/healthz")).status === 200;
        } catch {
          return false;
        }
      }, 4000);
      outage = true;
      await Promise.race([
        stream.closed,
        new Promise((_, reject) => setTimeout(() => reject(Error("stream stayed open during outage")), 4000)),
      ]);
      await revokeSession(state, paired.sessionId);
      outage = false;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const reconnect = openStream(port, paired.cookie);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(!reconnect.events.join("").includes("event: ready"));
      reconnect.close();
    } finally {
      await server.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("push crash mid-lease is retried and attempts end in a visible failed state", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const session = await activeSession(state, "Phone");
      await subscribePush(state, session.sessionId, "https://web.push.apple.com/crash");
      const outbox = await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "crash-push-1", "hello");
      assert.ok(outbox);
      await state.pool.query(
        `insert into web_deliveries(outbox_id,session_id,push_state,push_attempts,push_lease_until)
         values($1,$2,'sending',1,now()-interval '1 minute')`,
        [outbox.id, session.sessionId],
      );
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 201 });
      };
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, 1, "expired sending lease must be claimable");
      const row = (
        await state.pool.query(
          "select push_state from web_deliveries where outbox_id=$1 and session_id=$2",
          [outbox.id, session.sessionId],
        )
      ).rows[0];
      assert.equal(row.push_state, "sent");
      const second = await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "crash-push-2", "hello");
      assert.ok(second);
      await state.pool.query(
        `insert into web_deliveries(outbox_id,session_id,push_state,push_attempts,push_lease_until)
         values($1,$2,'sending',8,now()-interval '1 minute')`,
        [second.id, session.sessionId],
      );
      const before = calls.length;
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, before, "exhausted attempts must not send");
      const failed = (
        await state.pool.query(
          "select push_state from web_deliveries where outbox_id=$1 and session_id=$2",
          [second.id, session.sessionId],
        )
      ).rows[0];
      assert.equal(failed.push_state, "failed");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("live delivery claims pending or expired leases and bounds attempts to failed", async () => {
  await withSchema(async (state) => {
    const session = await activeSession(state, "Phone");
    const outbox = await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "live-lease-1", "hello");
    assert.ok(outbox);
    await state.pool.query(
      "update web_outbox set lease_until=now()+interval '1 minute',attempts=1 where id=$1",
      [outbox.id],
    );
    const writes: string[] = [];
    const connection: LiveConnection = {
      sessionId: session.sessionId,
      actor: WEB_OWNER_ACTOR,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    };
    const connections = new Map([[session.sessionId, new Set([connection])]]);
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 0, "active lease must not be claimed");
    await state.pool.query(
      "update web_outbox set lease_until=now()-interval '1 minute' where id=$1",
      [outbox.id],
    );
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 1, "expired lease must be claimable");
    const second = await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "live-lease-2", "hello");
    assert.ok(second);
    await state.pool.query(
      "update web_outbox set lease_until=now()-interval '1 minute',attempts=8 where id=$1",
      [second.id],
    );
    const before = writes.length;
    await deliverWebLive(state, connections);
    assert.equal(writes.length, before, "exhausted live attempts must not send");
    const failed = (
      await state.pool.query("select state from web_outbox where id=$1", [second.id])
    ).rows[0];
    assert.equal(failed.state, "failed");
  });
});

test("push crash after send before acknowledge is retried once and then acknowledged", async () => {
  await withSchema(async (state) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "mm-web-push-"));
    try {
      const vapid = await loadOrCreateVapidKeys(runtimeDir);
      const session = await activeSession(state, "Phone");
      await subscribePush(state, session.sessionId, "https://web.push.apple.com/ack");
      const outbox = await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, "ack-push-1", "hello");
      assert.ok(outbox);
      const calls: string[] = [];
      const fakeHttp: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 201 });
      };
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, 1);
      await state.pool.query(
        `update web_deliveries set push_state='sending',push_sent_at=null,
           push_lease_until=now()-interval '1 minute',push_attempts=2
         where outbox_id=$1 and session_id=$2`,
        [outbox.id, session.sessionId],
      );
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, 2, "crash before acknowledge resends at least once");
      const row = (
        await state.pool.query(
          "select push_state,push_sent_at from web_deliveries where outbox_id=$1 and session_id=$2",
          [outbox.id, session.sessionId],
        )
      ).rows[0];
      assert.equal(row.push_state, "sent");
      assert.ok(row.push_sent_at);
      await deliverWebPush(state, { vapid, http: fakeHttp });
      assert.equal(calls.length, 2, "acknowledged push is not sent again");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

test("retention keeps pending rows, pending choices and recent inbound while bounding delivered and old rows", async () => {
  await withSchema(async (state) => {
    const session = await activeSession(state, "Phone");
    for (let i = 0; i < 230; i++)
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, `pending-${i}`, `pending ${i}`);
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1", [WEB_OWNER_ACTOR]))
        .rows[0].n,
      230,
      "recent pending rows must not be dropped",
    );
    await state.pool.query("delete from web_outbox where actor=$1", [WEB_OWNER_ACTOR]);
    for (let i = 0; i < 205; i++)
      await state.pool.query(
        "insert into web_outbox(actor,mid,direction,body,state,sent_at) values($1,$2,'in',$3,'sent',now())",
        [WEB_OWNER_ACTOR, `inbound-${i}`, `inbound ${i}`],
      );
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1", [WEB_OWNER_ACTOR]))
        .rows[0].n,
      205,
      "recent inbound rows are bounded by age, not count",
    );
    await state.pool.query("delete from web_outbox where actor=$1", [WEB_OWNER_ACTOR]);
    for (let i = 0; i < 205; i++)
      await queueWebOutbound(state.pool, WEB_OWNER_ACTOR, `choice-${i}`, `choice ${i}`);
    await state.pool.query(
      "insert into conversations(actor,context) values($1,$2::jsonb) on conflict(actor) do update set context=excluded.context",
      [WEB_OWNER_ACTOR, JSON.stringify({ choices: [{ id: "x", season: 1, units: [1], follow: false }], choicesMid: "choice-0" })],
    );
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1 and mid='choice-0'", [
        WEB_OWNER_ACTOR,
      ])).rows[0].n,
      1,
      "pending choice row must survive beyond the newest 200",
    );
    await state.pool.query(
      "insert into web_outbox(actor,mid,direction,body,state,created) values($1,'old-inbound','in','old','sent',now()-interval '31 days')",
      [WEB_OWNER_ACTOR],
    );
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1 and mid='old-inbound'", [
        WEB_OWNER_ACTOR,
      ])).rows[0].n,
      0,
      "expired inbound rows are bounded by age",
    );
    await state.pool.query(
      "insert into web_outbox(actor,mid,direction,body,state,created) values($1,'old-choice','out','old choice','pending',now()-interval '31 days')",
      [WEB_OWNER_ACTOR],
    );
    await state.pool.query(
      "update conversations set context=$2::jsonb where actor=$1",
      [WEB_OWNER_ACTOR, JSON.stringify({ choices: [{ id: "x", season: 1, units: [1], follow: false }], choicesMid: "old-choice" })],
    );
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1 and mid='old-choice'", [
        WEB_OWNER_ACTOR,
      ])).rows[0].n,
      1,
      "open choice must never be dropped",
    );
    await state.pool.query("update web_sessions set revoked_at=now()-interval '2 days' where id=$1", [
      session.sessionId,
    ]);
    await pruneWebState(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_sessions where id=$1", [session.sessionId]))
        .rows[0].n,
      0,
      "old revoked sessions are pruned",
    );
  });
});

test("pre-pairing alerts are not falsely marked sent and paired alerts are queued truthfully", async () => {
  await withSchema(async (state) => {
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values($1,$2,1,'{1}') returning id",
        [WEB_OWNER_ACTOR, "readiness-signal-harbor"],
      )
    ).rows[0].id as string;
    await state.pool.query("insert into searches(request,phase) values($1,'review')", [requestId]);
    await state.pool.query("insert into search_alerts(request,body) values($1,'pre-pair alert')", [requestId]);
    await deliverWebAlerts(state);
    assert.equal(
      (await state.pool.query("select count(*)::int n from web_outbox where actor=$1", [WEB_OWNER_ACTOR]))
        .rows[0].n,
      0,
    );
    const alert = (
      await state.pool.query("select sent from search_alerts where request=$1", [requestId])
    ).rows[0];
    assert.equal(alert, undefined, "pre-pairing alert is discarded, not falsely marked sent");
    await activeSession(state, "Phone");
    await state.pool.query("insert into search_alerts(request,body) values($1,'paired alert')", [requestId]);
    await deliverWebAlerts(state);
    const queued = await state.pool.query(
      "select body from web_outbox where actor=$1 and direction='out'",
      [WEB_OWNER_ACTOR],
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].body, "paired alert");
    const sent = (
      await state.pool.query("select sent from search_alerts where request=$1 and body='paired alert'", [requestId])
    ).rows[0];
    assert.ok(sent.sent);
  });
});

test("web item notices wait for pairing and deliver once for held and retry items", async () => {
  await withSchema(async (state) => {
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values($1,$2,1,'{1,2}') returning id",
        [WEB_OWNER_ACTOR, "readiness-signal-harbor"],
      )
    ).rows[0].id as string;
    await state.pool.query("insert into searches(request,phase) values($1,'review')", [requestId]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('readiness-signal-harbor',1,1,'held','CHECKSUM'),('readiness-signal-harbor',1,2,'retry','KOMGA_HTTP')",
    );
    await state.pool.query(
      "update assets set attempts=4 where title='readiness-signal-harbor' and unit=2",
    );
    await notifyWebItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 0);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
    const session = await activeSession(state, "Phone");
    await notifyWebItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 2);
    const queued = await state.pool.query(
      "select mid,body from web_outbox where actor=$1 and direction='out' order by mid",
      [WEB_OWNER_ACTOR],
    );
    assert.equal(queued.rowCount, 2);
    assert.ok(queued.rows.some((row: { body: string }) => /on hold: the file checksum did not match/i.test(row.body) && /\/retry or \/results/.test(row.body)));
    assert.ok(queued.rows.some((row: { body: string }) => /still waiting: the comic library did not respond/i.test(row.body)));
    await notifyWebItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 2);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 2);
    const writes: string[] = [];
    const connection: LiveConnection = {
      sessionId: session.sessionId,
      actor: WEB_OWNER_ACTOR,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    };
    const connections = new Map([[session.sessionId, new Set([connection])]]);
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 2);
    await deliverWebLive(state, connections);
    assert.equal(writes.length, 2);
  });
});

test("web item notice rolls back with its outbox row when the second insert fails", async () => {
  await withSchema(async (state) => {
    await activeSession(state, "Phone");
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values($1,$2,1,'{1}') returning id",
        [WEB_OWNER_ACTOR, "readiness-signal-harbor"],
      )
    ).rows[0].id as string;
    await state.pool.query("insert into searches(request,phase) values($1,'review')", [requestId]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('readiness-signal-harbor',1,1,'held','CHECKSUM')",
    );
    await state.pool.query(
      "create or replace function fail_item_notice() returns trigger language plpgsql as $$ begin raise exception 'FAIL_ITEM_NOTICE'; end $$",
    );
    await state.pool.query(
      "create trigger fail_item_notice before insert on item_notices for each row execute function fail_item_notice()",
    );
    await assert.rejects(notifyWebItems(state), /FAIL_ITEM_NOTICE/);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 0);
    await state.pool.query("drop trigger fail_item_notice on item_notices");
    await state.pool.query("drop function fail_item_notice()");
    await notifyWebItems(state);
    await notifyWebItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 1);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 1);
  });
});

test("search-review held notice for web waits for pairing and dedupes like worker notices", async () => {
  await withSchema(async (state) => {
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values($1,$2,1,'{1}') returning id",
        [WEB_OWNER_ACTOR, "readiness-signal-harbor"],
      )
    ).rows[0].id as string;
    await state.pool.query("insert into searches(request,phase) values($1,'review')", [requestId]);
    const asset = (
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error) values('readiness-signal-harbor',1,1,'held','CHECKSUM') returning id",
      )
    ).rows[0].id as string;
    const data = (
      await state.pool.query("select data from titles where id='readiness-signal-harbor'")
    ).rows[0].data;
    const row = { asset, unit: 1, reason: "CHECKSUM", data, request: requestId, actor: WEB_OWNER_ACTOR };
    assert.equal(await state.tx((db) => queueHeldNotice(db, row)), false);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 0);
    await activeSession(state, "Phone");
    assert.equal(await state.tx((db) => queueHeldNotice(db, row)), true);
    assert.equal(await state.tx((db) => queueHeldNotice(db, row)), false);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 1);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 1);
    const body = (await state.pool.query("select body from web_outbox where actor=$1", [WEB_OWNER_ACTOR])).rows[0].body as string;
    assert.match(body, /on hold: the file checksum did not match/i);
    assert.match(body, /\/retry or \/results/);
  });
});

test("Telegram item notices are unaffected by web notice handling", async () => {
  await withSchema(async (state) => {
    const requestId = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('telegram:42',$1,1,'{1}') returning id",
        ["readiness-signal-harbor"],
      )
    ).rows[0].id as string;
    await state.pool.query("insert into searches(request,phase) values($1,'review')", [requestId]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('readiness-signal-harbor',1,1,'held','CHECKSUM')",
    );
    await notifyWebItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 0);
    await notifyHeldItems(state);
    assert.equal((await state.pool.query("select count(*)::int n from telegram_outbox where actor='telegram:42' and mid like 'held:%'")).rows[0].n, 1);
    assert.equal((await state.pool.query("select count(*)::int n from item_notices")).rows[0].n, 1);
    assert.equal((await state.pool.query("select count(*)::int n from web_outbox")).rows[0].n, 0);
  });
});
