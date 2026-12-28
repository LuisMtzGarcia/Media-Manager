import { test, expect } from "@playwright/test";
import http from "node:http";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const staticDir = resolve(process.cwd(), "apps/manager/web");
const types: Record<string, string> = {
  "/": "text/html; charset=utf-8",
  "/app.js": "text/javascript; charset=utf-8",
  "/render.js": "text/javascript; charset=utf-8",
  "/push.js": "text/javascript; charset=utf-8",
  "/styles.css": "text/css; charset=utf-8",
  "/manifest.webmanifest": "application/manifest+json; charset=utf-8",
  "/sw.js": "text/javascript; charset=utf-8",
  "/icon.svg": "image/svg+xml",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/apple-touch-icon.png": "image/png",
};
const files: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/render.js": "render.js",
  "/push.js": "push.js",
  "/styles.css": "styles.css",
  "/manifest.webmanifest": "manifest.webmanifest",
  "/sw.js": "sw.js",
  "/icon.svg": "icon.svg",
  "/icon-192.png": "icon-192.png",
  "/icon-512.png": "icon-512.png",
  "/apple-touch-icon.png": "apple-touch-icon.png",
};

async function startMock() {
  const posts: Array<{ mid: string; text: string }> = [];
  const messages = [
    {
      id: "1",
      mid: "seed",
      direction: "out",
      body: "1. Signal Harbor (2026, comic) #1–3\n2. Paper Comet (2026, manga) #1–7\nReply with a number to confirm, or cancel.",
      request: null,
      state: "sent",
      created: new Date().toISOString(),
      sentAt: new Date().toISOString(),
    },
  ];
  let nextId = 2;
  let retryAttempts = 0;
  const streams = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: true, actor: "web:owner", label: "Phone", expiresAt: new Date(Date.now() + 86400000).toISOString(), showTitles: false, vapidPublicKey: "" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ messages, showTitles: false, vapidPublicKey: "" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("event: ready\ndata: {}\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/message") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { mid: string; text: string };
        posts.push(parsed);
        if (parsed.text === "retry me" && retryAttempts++ === 0) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "request failed" }));
          return;
        }
        const existingIn = messages.find((m) => m.mid === parsed.mid && m.direction === "in");
        const inbound = existingIn ?? {
          id: String(nextId++),
          mid: parsed.mid,
          direction: "in",
          body: parsed.text,
          request: null,
          state: "sent",
          created: new Date().toISOString(),
          sentAt: new Date().toISOString(),
        };
        if (!existingIn) messages.push(inbound);
        const existing = messages.find((m) => m.mid === parsed.mid && m.direction === "out");
        const message = existing ?? {
          id: String(nextId++),
          mid: parsed.mid,
          direction: "out",
          body: "Reply to " + parsed.text,
          request: null,
          state: "sent",
          created: new Date().toISOString(),
          sentAt: new Date().toISOString(),
        };
        if (!existing) messages.push(message);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, inbound, message }));
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/settings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const file = files[url.pathname];
    if (req.method === "GET" && file) {
      res.writeHead(200, { "content-type": types[url.pathname] ?? "application/octet-stream" });
      res.end(readFileSync(join(staticDir, file)));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("no port");
  return {
    port: address.port,
    posts,
    close: async () => {
      for (const stream of streams) stream.end();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

test("mobile web chat is usable at 375px, escapes titles, taps choices and retries with one mid", async ({ page }, info) => {
  test.skip(info.project.name !== "mini", "phone check runs once in the mini project");
  const mock = await startMock();
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`http://127.0.0.1:${mock.port}/`);
    await expect(page.locator("#chat-view")).toBeVisible();
    await expect(page.locator("#messages")).toContainText("Signal Harbor");
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= 375)).toBe(true);
    await expect(page.locator("#message-input")).toHaveAttribute("aria-label", "Message");
    const hint = page.locator("#message-hint");
    await expect(hint).toBeVisible();
    const hintBox = await hint.boundingBox();
    expect(hintBox?.x ?? 0).toBeGreaterThanOrEqual(0);
    expect((hintBox?.x ?? 0) + (hintBox?.width ?? 0)).toBeLessThanOrEqual(375);
    const choice = page.locator(".choice").first();
    await expect(choice).toContainText("Signal Harbor");
    await choice.tap();
    await expect.poll(() => mock.posts.length).toBe(1);
    expect(mock.posts[0]!.text).toBe("1");
    await expect(page.locator("#messages")).toContainText("Reply to 1");
    const own = page.locator(".message.in").filter({ hasText: "1" }).last();
    await expect(own).toBeVisible();
    await expect(own).toHaveClass(/message in/);
    await page.reload();
    await expect(page.locator("#messages")).toContainText("Reply to 1");
    await expect(page.locator(".message.in").filter({ hasText: "1" }).last()).toBeVisible();
    await page.locator("#message-input").fill("retry me");
    await page.locator("#send-button").tap();
    await expect(page.locator("#retry-button")).toBeVisible();
    await page.locator("#retry-button").tap();
    await expect.poll(() => mock.posts.length).toBe(3);
    expect(mock.posts[1]!.mid).toBe(mock.posts[2]!.mid);
    expect(mock.posts[1]!.text).toBe("retry me");
    await expect(page.locator("#messages")).toContainText("Reply to retry me");
    const screenshot = process.env.MM_WEB_CHAT_SCREENSHOT || join(tmpdir(), "mm-web-chat-mobile.png");
    await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
  } finally {
    await mock.close();
  }
});
