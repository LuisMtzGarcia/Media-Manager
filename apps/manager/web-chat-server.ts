import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PoolClient } from "pg";
import type { State } from "../../packages/core/state";
import { log } from "../../packages/core/log";
import {
  authenticateSession,
  pruneWebState,
  redeemPairingCode,
  SESSION_COOKIE,
  sessionActive,
  sessionCookie,
  type WebSession,
} from "../../packages/core/web-auth";
import { setShowTitles } from "../../packages/core/owner-channels";
import {
  deliverWebLive,
  deliverWebPush,
  handleWebMessage,
  listWebHistory,
  WEB_MID,
  type LiveConnection,
  type WebMessage,
} from "../../packages/core/web-outbox";
import {
  loadOrCreateVapidKeys,
  validSubscription,
  type VapidKeys,
} from "../../packages/core/web-push";
import {
  applySecurityHeaders,
  bindHost,
  hostAllowed,
  HttpError,
  normalizeConfiguredOrigin,
  originAllowed,
  parseCookies,
  RateLimiter,
  readJsonBody,
  sendError,
  sendJson,
} from "../../packages/core/web-security";

export type WebChatServerOptions = {
  state: State;
  host?: string;
  port?: number;
  runtimeDir?: string;
  staticDir?: string;
  configuredOrigin?: string;
  vapid?: VapidKeys;
  http?: typeof fetch;
  now?: () => Date;
  pollMs?: number;
};

const STATIC: Record<string, { file: string; type: string; headers?: Record<string, string> }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/render.js": { file: "render.js", type: "text/javascript; charset=utf-8" },
  "/push.js": { file: "push.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8" },
  "/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8", headers: { "Service-Worker-Allowed": "/" } },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/icon-192.png": { file: "icon-192.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
};

function publicMessage(row: WebMessage) {
  return {
    id: String(row.id),
    mid: row.mid,
    direction: row.direction,
    body: row.body,
    request: row.request,
    state: row.state,
    created: row.created instanceof Date ? row.created.toISOString() : String(row.created),
    sentAt: row.sent_at instanceof Date ? row.sent_at.toISOString() : row.sent_at,
  };
}

function clientKey(req: IncomingMessage) {
  return req.socket.remoteAddress ?? "loopback";
}

export async function createWebChatServer(options: WebChatServerOptions) {
  const state = options.state;
  const host = bindHost(options.host ?? process.env.WEB_CHAT_HOST ?? "127.0.0.1");
  const port = options.port ?? Number(process.env.WEB_CHAT_PORT ?? 3220);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("WEB_CHAT_PORT_INVALID");
  const runtimeDir = options.runtimeDir ?? ".runtime";
  const staticDir = options.staticDir ?? resolve(process.cwd(), "apps/manager/web");
  let configuredOrigin: string;
  try {
    configuredOrigin = normalizeConfiguredOrigin(options.configuredOrigin ?? process.env.WEB_CHAT_ORIGIN);
  } catch {
    throw Error(
      "WEB_CHAT_ORIGIN is required: set WEB_CHAT_ORIGIN=https://<pc-tailnet-name> (for example https://pc.tailnet.ts.net)",
    );
  }
  const vapid = options.vapid ?? (await loadOrCreateVapidKeys(runtimeDir));
  const connections = new Map<string, Set<LiveConnection>>();
  const streams = new Map<string, Set<{ res: ServerResponse; connection: LiveConnection }>>();
  const openResponses = new Set<ServerResponse>();
  const MAX_STREAMS_PER_SESSION = 4;
  const pairLimiter = new RateLimiter(10, 5 * 60_000);
  const messageLimiter = new RateLimiter(60, 60_000);
  const pushLimiter = new RateLimiter(30, 60_000);
  let running = true;
  let actualPort = port;
  let tickCount = 0;
  let listener: PoolClient | undefined;
  let listenerStopped = false;
  let listenerTimer: NodeJS.Timeout | undefined;
  let listenerBackoff = 250;
  state.pool.on("error", () => log("DB_ERROR", undefined, "web-chat"));

  const now = () => (options.now ? options.now() : new Date());
  const csrf = (req: IncomingMessage, res: ServerResponse) => {
    if (originAllowed(req, { requireOrigin: true, configured: configuredOrigin, port: actualPort }))
      return true;
    sendError(res, 403, "forbidden");
    return false;
  };
  const sessionFor = async (req: IncomingMessage): Promise<WebSession | undefined> => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return undefined;
    return authenticateSession(state, token, now());
  };
  const requireSession = async (req: IncomingMessage, res: ServerResponse) => {
    const session = await sessionFor(req);
    if (session) return session;
    sendError(res, 401, "unauthorized");
    return undefined;
  };
  const limit = (limiter: RateLimiter, key: string, res: ServerResponse) => {
    const result = limiter.check(key, now().getTime());
    if (result.allowed) return true;
    sendJson(res, 429, { error: "too many requests" }, { "Retry-After": String(result.retryAfter) });
    return false;
  };

  const closeStream = (sessionId: string) => {
    const entries = streams.get(sessionId);
    const set = connections.get(sessionId);
    streams.delete(sessionId);
    connections.delete(sessionId);
    for (const connection of set ?? []) {
      try {
        connection.close?.();
      } catch {
        // already closed
      }
    }
    for (const entry of entries ?? []) {
      try {
        entry.res.end();
      } catch {
        // already closed
      }
    }
  };
  const closeActorStreams = (actor: string) => {
    for (const [sessionId, entries] of [...streams]) {
      if ([...entries].some((entry) => entry.connection.actor === actor)) closeStream(sessionId);
    }
  };
  const closeAllStreams = () => {
    for (const sessionId of [...streams.keys()]) closeStream(sessionId);
    for (const sessionId of [...connections.keys()]) closeStream(sessionId);
  };
  const resync = async () => {
    try {
      await pruneWebState(state);
      for (const sessionId of [...connections.keys()]) {
        let active = false;
        try {
          active = await sessionActive(state, sessionId);
        } catch {
          active = false;
        }
        if (!active) closeStream(sessionId);
      }
      await deliverWebLive(state, connections, { now: options.now });
      await deliverWebPush(state, { vapid, http: options.http, now: options.now });
    } catch {
      log("DELIVERY_FAILED", undefined, "web-chat");
    }
  };
  const scheduleListener = () => {
    if (listenerStopped || listenerTimer) return;
    listenerTimer = setTimeout(() => {
      listenerTimer = undefined;
      void connectListener();
    }, listenerBackoff);
    listenerTimer.unref?.();
    listenerBackoff = Math.min(5000, listenerBackoff * 2);
  };
  const connectListener = async () => {
    if (listenerStopped) return;
    let client: PoolClient | undefined;
    try {
      client = await state.pool.connect();
      client.on("error", (error) => {
        log("WEB_CHAT_LISTENER_ERROR", undefined, "web-chat");
        if (listener === client) listener = undefined;
        try {
          client?.release(error);
        } catch {
          // already released
        }
        scheduleListener();
      });
      client.on("notification", (message) => {
        if (message.channel === "web_session_revoked" && message.payload)
          closeStream(message.payload);
        if (message.channel === "web_sessions_revoked" && message.payload)
          closeActorStreams(message.payload);
      });
      await client.query("listen web_session_revoked");
      await client.query("listen web_sessions_revoked");
      if (listenerStopped) {
        client.release();
        return;
      }
      listener = client;
      listenerBackoff = 250;
      await resync();
    } catch {
      if (client) {
        try {
          client.release();
        } catch {
          // already released
        }
      }
      scheduleListener();
    }
  };
  await connectListener();

  const tick = async () => {
    if (!running) return;
    try {
      tickCount++;
      let dbOk = true;
      try {
        if (tickCount % 10 === 1) await pruneWebState(state);
      } catch {
        dbOk = false;
      }
      for (const sessionId of [...connections.keys()]) {
        let active = false;
        try {
          active = await sessionActive(state, sessionId);
        } catch {
          dbOk = false;
          active = false;
        }
        if (!active) closeStream(sessionId);
      }
      if (!dbOk) {
        closeAllStreams();
        return;
      }
      await deliverWebLive(state, connections, { now: options.now });
      await deliverWebPush(state, { vapid, http: options.http, now: options.now });
    } catch {
      log("DELIVERY_FAILED", undefined, "web-chat");
      closeAllStreams();
    }
  };
  const timer = setInterval(() => void tick(), options.pollMs ?? 1000);
  timer.unref?.();

  const serveStatic = async (pathname: string, res: ServerResponse) => {
    const entry = STATIC[pathname];
    if (!entry) return false;
    try {
      const content = await readFile(join(staticDir, entry.file));
      applySecurityHeaders(res);
      res.setHeader("Content-Type", entry.type);
      res.setHeader("Cache-Control", pathname === "/sw.js" ? "no-cache" : "no-cache");
      for (const [name, value] of Object.entries(entry.headers ?? {})) res.setHeader(name, value);
      res.writeHead(200);
      res.end(content);
    } catch {
      sendError(res, 404, "not found");
    }
    return true;
  };

  const handleApi = async (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    const method = req.method ?? "GET";
    if (pathname === "/healthz" && method === "GET") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/session" && method === "GET") {
      const session = await requireSession(req, res);
      if (!session) return;
      sendJson(res, 200, {
        authenticated: true,
        actor: session.actor,
        label: session.label,
        expiresAt: session.expiresAt.toISOString(),
        showTitles: session.showTitles,
        vapidPublicKey: vapid.publicKey,
      });
      return;
    }
    if (pathname === "/api/pair" && method === "POST") {
      if (!csrf(req, res)) return;
      const body = (await readJsonBody(req)) as { code?: unknown; label?: unknown };
      if (!body || typeof body !== "object" || typeof body.code !== "string" || body.code.length > 64) {
        sendError(res, 400, "invalid request");
        return;
      }
      const session = await redeemPairingCode(state, body.code, body.label, { now: now() });
      if (!session) {
        if (!limit(pairLimiter, clientKey(req), res)) return;
        sendError(res, 401, "pairing failed");
        return;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          actor: session.actor,
          label: session.label,
          expiresAt: session.expiresAt.toISOString(),
          showTitles: false,
          vapidPublicKey: vapid.publicKey,
        },
        { "Set-Cookie": sessionCookie(session.token) },
      );
      return;
    }
    if (pathname === "/api/message" && method === "POST") {
      if (!csrf(req, res)) return;
      const session = await requireSession(req, res);
      if (!session) return;
      if (!limit(messageLimiter, session.id, res)) return;
      const body = (await readJsonBody(req)) as { mid?: unknown; text?: unknown };
      if (
        !body ||
        typeof body !== "object" ||
        typeof body.mid !== "string" ||
        !WEB_MID.test(body.mid) ||
        typeof body.text !== "string" ||
        !body.text.trim() ||
        body.text.length > 500
      ) {
        sendError(res, 400, "invalid request");
        return;
      }
      const result = await handleWebMessage(state, session.actor, body.mid, body.text);
      if (!result) {
        sendError(res, 500, "request failed");
        return;
      }
      sendJson(res, 200, {
        ok: true,
        inbound: publicMessage(result.inbound),
        message: publicMessage(result.outbound),
      });
      void tick();
      return;
    }
    if (pathname === "/api/history" && method === "GET") {
      const session = await requireSession(req, res);
      if (!session) return;
      const url = new URL(req.url ?? "/", "http://localhost");
      const after = Number(url.searchParams.get("after") ?? 0);
      const limitValue = Number(url.searchParams.get("limit") ?? 100);
      const messages = await listWebHistory(
        state,
        session.actor,
        Number.isFinite(after) && after > 0 ? Math.trunc(after) : 0,
        Number.isFinite(limitValue) ? limitValue : 100,
      );
      sendJson(res, 200, {
        messages: messages.map(publicMessage),
        showTitles: session.showTitles,
        vapidPublicKey: vapid.publicKey,
      });
      return;
    }
    if (pathname === "/api/events" && method === "GET") {
      const session = await requireSession(req, res);
      if (!session) return;
      if (
        !originAllowed(req, {
          requireOrigin: false,
          configured: configuredOrigin,
          port: actualPort,
        })
      ) {
        sendError(res, 403, "forbidden");
        return;
      }
      const existingStreams = streams.get(session.id);
      if (existingStreams && existingStreams.size >= MAX_STREAMS_PER_SESSION) {
        sendError(res, 429, "too many streams");
        return;
      }
      applySecurityHeaders(res);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.writeHead(200);
      res.write("event: ready\ndata: {}\n\n");
      const connection: LiveConnection = {
        sessionId: session.id,
        actor: session.actor,
        write: (chunk) => res.write(chunk),
        close: () => res.end(),
      };
      let connectionSet = connections.get(session.id);
      if (!connectionSet) {
        connectionSet = new Set();
        connections.set(session.id, connectionSet);
      }
      connectionSet.add(connection);
      let streamSet = streams.get(session.id);
      if (!streamSet) {
        streamSet = new Set();
        streams.set(session.id, streamSet);
      }
      const entry = { res, connection };
      streamSet.add(entry);
      openResponses.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          // closed below
        }
      }, 20_000);
      heartbeat.unref?.();
      const cleanup = () => {
        clearInterval(heartbeat);
        openResponses.delete(res);
        const currentConnections = connections.get(session.id);
        if (currentConnections) {
          currentConnections.delete(connection);
          if (!currentConnections.size) connections.delete(session.id);
        }
        const currentStreams = streams.get(session.id);
        if (currentStreams) {
          currentStreams.delete(entry);
          if (!currentStreams.size) streams.delete(session.id);
        }
      };
      req.on("close", cleanup);
      res.on("error", cleanup);
      void tick();
      return;
    }
    if (pathname === "/api/push/key" && method === "GET") {
      const session = await requireSession(req, res);
      if (!session) return;
      sendJson(res, 200, { publicKey: vapid.publicKey });
      return;
    }
    if (pathname === "/api/push/subscribe" && method === "POST") {
      if (!csrf(req, res)) return;
      const session = await requireSession(req, res);
      if (!session) return;
      if (!limit(pushLimiter, session.id, res)) return;
      const body = await readJsonBody(req);
      const subscription = validSubscription(body);
      if (!subscription) {
        sendError(res, 400, "invalid request");
        return;
      }
      await state.pool.query(
        "delete from web_push_subscriptions where endpoint=$1 and session_id<>$2",
        [subscription.endpoint, session.id],
      );
      await state.pool.query(
        `insert into web_push_subscriptions(actor,session_id,endpoint,p256dh,auth,updated_at)
         values($1,$2,$3,$4,$5,now())
         on conflict(session_id) do update set endpoint=excluded.endpoint,p256dh=excluded.p256dh,
           auth=excluded.auth,updated_at=now(),failure_count=0`,
        [session.actor, session.id, subscription.endpoint, subscription.p256dh, subscription.auth],
      );
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/push/unsubscribe" && method === "POST") {
      if (!csrf(req, res)) return;
      const session = await requireSession(req, res);
      if (!session) return;
      const body = (await readJsonBody(req)) as { endpoint?: unknown };
      if (!body || typeof body.endpoint !== "string" || body.endpoint.length > 2048) {
        sendError(res, 400, "invalid request");
        return;
      }
      await state.pool.query(
        "delete from web_push_subscriptions where session_id=$1 and endpoint=$2",
        [session.id, body.endpoint],
      );
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/settings" && method === "POST") {
      if (!csrf(req, res)) return;
      const session = await requireSession(req, res);
      if (!session) return;
      const body = (await readJsonBody(req)) as { showTitles?: unknown };
      if (!body || typeof body.showTitles !== "boolean") {
        sendError(res, 400, "invalid request");
        return;
      }
      await setShowTitles(state.pool, session.actor, body.showTitles);
      sendJson(res, 200, { ok: true, showTitles: body.showTitles });
      return;
    }
    sendError(res, 404, "not found");
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!hostAllowed(req, configuredOrigin, actualPort)) {
        sendError(res, 403, "invalid host");
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname.startsWith("/api/") || pathname === "/healthz") {
        await handleApi(req, res, pathname);
        return;
      }
      if ((req.method ?? "GET") === "GET" && (await serveStatic(pathname, res))) return;
      sendError(res, 404, "not found");
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(res, error.status, error.code);
        return;
      }
      log("WEB_CHAT_ERROR", undefined, "web-chat");
      if (!res.headersSent) sendError(res, 500, "request failed");
      else res.end();
    }
  };

  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string" || !["127.0.0.1", "::1"].includes(address.address)) {
    listenerStopped = true;
    if (listenerTimer) clearTimeout(listenerTimer);
    listener?.release();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw Error("WEB_CHAT_LOOPBACK_ONLY");
  }
  actualPort = address.port;
  return {
    server,
    host: address.address,
    port: address.port,
    vapid,
    close: async () => {
      running = false;
      listenerStopped = true;
      clearInterval(timer);
      if (listenerTimer) clearTimeout(listenerTimer);
      if (listener) {
        listener.removeAllListeners("notification");
        listener.removeAllListeners("error");
        await listener.query("unlisten web_session_revoked").catch(() => {});
        await listener.query("unlisten web_sessions_revoked").catch(() => {});
        listener.release();
        listener = undefined;
      }
      for (const set of connections.values()) {
        for (const connection of set) {
          try {
            connection.write("event: close\ndata: {}\n\n");
          } catch {
            // ignore closed streams
          }
        }
      }
      closeAllStreams();
      for (const response of openResponses) {
        try {
          response.end();
        } catch {
          // ignore closed streams
        }
      }
      openResponses.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
