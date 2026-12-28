import pino from "pino";
import { createStream } from "rotating-file-stream";
import { mkdirSync } from "node:fs";
export function safeEvent(code: string, trace?: string, provider?: string, ms?: number) {
  return {
    code: /^[A-Z_]{3,40}$/.test(code) ? code : "UNEXPECTED",
    trace: trace && /^[0-9a-f-]{36}$/.test(trace) ? trace : undefined,
    provider:
      provider &&
      [
        "komga",
        "jellyfin",
        "fixture",
        "xkcd",
        "discovery",
        "intake",
        "pipeline",
        "messaging",
        "redis",
        "postgres",
        "worker",
        "api",
        "ai",
        "book",
      ].includes(provider)
        ? provider
        : undefined,
    ms: Number.isFinite(ms) ? ms : undefined,
  };
}
export function rotating(path: string, size: "5M" | "1K" = "5M", maxFiles = 7) {
  mkdirSync(path, { recursive: true });
  return createStream("manager.log", { path, interval: "1d", size, maxFiles });
}
const recent = new Map<string, number>();
let writer: pino.Logger | undefined;
export function log(code: string, trace?: string, provider?: string, ms?: number) {
  const obj = safeEvent(code, trace, provider, ms);
  const key = [obj.code, obj.provider, obj.trace].join(".");
  const failure = !["AVAILABLE", "PROCESSING", "CONFIRMED", "NOTIFIED", "STARTED", "STOPPED"].includes(
    obj.code,
  );
  if (failure && (recent.get(key) ?? 0) > Date.now() - 60000) return;
  if (recent.size > 1000) recent.clear();
  if (failure) recent.set(key, Date.now());
  if (!writer) {
    writer = pino(
      {
        base: null,
        level: process.env.LOG_LEVEL || "info",
        redact: { paths: ["password", "token", "authorization", "headers", "secret"], remove: true },
      },
      rotating(".runtime/logs"),
    );
  }
  writer[failure ? "error" : "info"](obj);
}
