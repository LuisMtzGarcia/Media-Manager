import type { IncomingMessage, ServerResponse } from "node:http";

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000",
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

export function bindHost(host: string): string {
  if (!isLoopbackHost(host)) throw Error("WEB_CHAT_LOOPBACK_ONLY");
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" ? "127.0.0.1" : value;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || result[name] !== undefined) continue;
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }
  return result;
}

export function normalizeConfiguredOrigin(configured?: string): string {
  const value = (configured ?? "").trim().replace(/\/+$/, "");
  if (!value) throw Error("WEB_CHAT_ORIGIN_REQUIRED");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error("WEB_CHAT_ORIGIN_INVALID");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.pathname !== "/" && url.pathname !== ""))
    throw Error("WEB_CHAT_ORIGIN_INVALID");
  return url.origin;
}

export function allowedOrigins(configured: string, port: number): Set<string> {
  const origin = normalizeConfiguredOrigin(configured);
  return new Set([
    origin,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
}

export function hostAllowed(req: IncomingMessage, configured: string, port: number): boolean {
  const origin = new URL(normalizeConfiguredOrigin(configured));
  const host = String(req.headers.host ?? "").trim().toLowerCase();
  if (!host || !/^[a-z0-9.\-:[\]]+$/i.test(host)) return false;
  const allowed = new Set([
    origin.host.toLowerCase(),
    origin.hostname.toLowerCase(),
    `${origin.hostname.toLowerCase()}:443`,
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  return allowed.has(host);
}

export function originAllowed(
  req: IncomingMessage,
  options: { requireOrigin: boolean; configured?: string; port?: number },
): boolean {
  if (!options.configured || !options.port) return false;
  if (!hostAllowed(req, options.configured, options.port)) return false;
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (!origin) return !options.requireOrigin;
  if (origin === "null") return false;
  const normalized = origin.trim().toLowerCase();
  if (!allowedOrigins(options.configured, options.port).has(normalized)) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(normalized);
  } catch {
    return false;
  }
  const host = String(req.headers.host ?? "").trim().toLowerCase();
  const defaultPort = originUrl.protocol === "https:" ? ":443" : ":80";
  const normalizedHost = host.endsWith(defaultPort) ? host.slice(0, -defaultPort.length) : host;
  return normalizedHost === originUrl.host.toLowerCase();
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  check(key: string, now = Date.now()): { allowed: boolean; retryAfter: number } {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= this.limit) {
      const retryAfter = Math.max(1, Math.ceil((recent[0] + this.windowMs - now) / 1000));
      this.hits.set(key, recent);
      return { allowed: false, retryAfter };
    }
    recent.push(now);
    this.hits.set(key, recent);
    return { allowed: true, retryAfter: 0 };
  }
  clear(key?: string) {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}

export function applySecurityHeaders(res: ServerResponse) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  applySecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, status: number, code = "request failed") {
  sendJson(res, status, { error: code });
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 16 * 1024): Promise<unknown> {
  const type = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!type.startsWith("application/json")) throw new HttpError(415, "unsupported media type");
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "request too large");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new HttpError(413, "request too large");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid request");
  }
}
