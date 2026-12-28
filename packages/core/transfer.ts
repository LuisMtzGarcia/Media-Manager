import { join } from "node:path";
import { open, lstat, readFile, unlink } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { PoolClient } from "pg";
import { type State, digest } from "./state";
import { capacity, component, type Storage } from "./storage";
import { admitDownload, releaseAdmission } from "./space";
import { DbMoveJournal } from "./import-move";
import { releases } from "./listings";
import { inspectBook } from "./books";
import { bounded } from "./providers";
import type { Kind } from "./catalog";
import { finalizePixelDrainBudget, reservePixelDrainBudget } from "./pixeldrain-budget";
// Advisory lock registry and order (all locks are PostgreSQL advisory locks):
//   0     session try-lock, key job id: one publication worker per asset.
//   55    session try-lock, key request id: one Searches.run per request.
//   56    xact lock, key torrent infoHash: torrent hash ownership/start
//         serialization across search selection and book Nyaa acquisition
//         (single-file and pack). Held only for the busy check and ownership
//         mark; never across network calls.
//   57    xact lock, key torrent hash: season-pack selection memory
//         (recorded/accumulate/remember selections). DB-only transaction.
//   58    session try-lock, key asset id: one post-transfer reconciliation per
//         asset.
//   61    xact lock, key 'pixeldrain-budget': rolling PixelDrain budget rows.
//   772015 xact lock: schema migrations.
//   772087 session try-lock: single Telegram listener.
//   772088 session try-lock: single PixelDrain transfer writer.
//   887710 xact lock: publication disk-capacity reservation.
// Order: 55 -> 56, 55 -> 57, 55 -> 772088 -> 61. Locks 56, 57 and 61 are
// transaction-scoped, never nested with each other, and never held across a
// network call. Session locks 55, 58 and 772088 are non-blocking try-locks
// scoped to their long-running operation (search run, post-transfer asset,
// PixelDrain transfer writer).
export const APP_STOPPED = "APP_STOPPED";
export const OWNER_PAUSED = "OWNER_PAUSED";
export function qbitStoppedByClient(t: unknown) {
  if (!t || typeof t !== "object") return false;
  const row = t as Record<string, unknown>;
  const state = String(row.state ?? "");
  if (/^(?:error|missingFiles)$/i.test(state)) return true;
  if (Number(row.error ?? 0) !== 0) return true;
  if (state === "stoppedUP" || state === "pausedUP") {
    const ratio = Number(row.ratio ?? 0);
    const maxRatio = Number(row.max_ratio ?? 0);
    const seeding = Number(row.seeding_time ?? 0);
    const maxSeeding = Number(row.max_seeding_time ?? 0);
    if ((maxRatio > 0 && ratio >= maxRatio) || (maxSeeding > 0 && seeding >= maxSeeding))
      return true;
  }
  return false;
}
function downloadTimeout(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function idleGuard(signal: AbortSignal, idleMs: number, totalMs: number) {
  const controller = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => undefined);
  const abort = (reason: Error) => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    rejectAbort?.(reason);
  };
  const reset = () => {
    if (controller.signal.aborted) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort(Error("DOWNLOAD_TIMEOUT")), idleMs);
    idleTimer.unref?.();
  };
  const onAbort = () => abort(signal.reason instanceof Error ? signal.reason : Error("ABORTED"));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  totalTimer = setTimeout(() => abort(Error("DOWNLOAD_TIMEOUT")), totalMs);
  totalTimer.unref?.();
  reset();
  return {
    signal: controller.signal,
    reset,
    race<T>(promise: Promise<T>): Promise<T> {
      return Promise.race([promise, aborted]);
    },
    cleanup() {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}
export interface Candidate {
  name: string;
  bytes: number;
  source: string;
  allowed: boolean;
  language?: string;
  quality: number;
  remux?: boolean;
  dv?: boolean;
  original?: boolean;
}
export function pixelDrainAuth() {
  const raw = process.env.PIXELDRAIN_API_KEY;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const key = raw.trim();
  if (/[\r\n]/.test(key)) throw Error("PIXELDRAIN_AUTH");
  return "Bearer " + key;
}
export function pixelDrainHeaders(extra: Record<string, string> = {}) {
  const auth = pixelDrainAuth();
  return { ...extra, ...(auth ? { Authorization: auth } : {}) };
}
function pixelRetryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null) return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? Math.min(seconds, 30 * 86400) : undefined;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(30 * 86400, Math.max(0, Math.ceil((at - Date.now()) / 1000)));
}
function pixelStatusError(status: number, response: Response) {
  const code =
    status === 408
      ? "PROVIDER_TIMEOUT"
      : status >= 500 && status <= 599
        ? "PROVIDER_HTTP_5XX"
        : status >= 400 && status <= 499
          ? "PROVIDER_HTTP_4XX"
          : "PROVIDER_HTTP";
  const error = Error(code) as Error & { retryAfterSeconds?: number };
  const retryAfter = pixelRetryAfter(response);
  if (retryAfter !== undefined) error.retryAfterSeconds = retryAfter;
  return error;
}
export async function pixelDrainFetch(
  http: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = pixelDrainHeaders(
    init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? (init.headers as Record<string, string>)
      : {},
  );
  const response = await http(url, { ...init, headers, redirect: "error" });
  if (response.status === 429) {
    await response.body?.cancel();
    const error = Error("RATE_LIMIT") as Error & { retryAfterSeconds?: number };
    const retryAfter = pixelRetryAfter(response);
    if (retryAfter !== undefined) error.retryAfterSeconds = retryAfter;
    throw error;
  }
  if (response.status === 408 || response.status >= 500 || (response.status >= 400 && response.status <= 499 && response.status !== 401 && response.status !== 403)) {
    await response.body?.cancel();
    throw pixelStatusError(response.status, response);
  }
  if (response.status === 401 || response.status === 403) {
    let value = "";
    if (response.status === 403) {
      try {
        const reader = response.body?.getReader();
        if (reader) {
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          for (;;) {
            const { done, value: chunk } = await reader.read();
            if (done) break;
            bytes += chunk.length;
            if (bytes > 65536) break;
            chunks.push(chunk);
          }
          await reader.cancel();
          const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { value?: unknown };
          if (typeof parsed.value === "string") value = parsed.value;
        } else {
          await response.body?.cancel();
        }
      } catch {
        value = "";
      }
    } else {
      await response.body?.cancel();
    }
    const quota = new Set([
      "download_limit_exceeded",
      "transfer_limit_exceeded",
      "max_concurrent_downloads",
      "ip_download_limited_captcha_required",
      "file_rate_limited_captcha_required",
    ]);
    throw Error(quota.has(value) ? "PIXELDRAIN_QUOTA" : "PIXELDRAIN_AUTH");
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw Error("PIXELDRAIN_REDIRECT");
  }
  return response;
}
export function rank(items: Candidate[], kind: Kind) {
  const anime = kind === "anime" || kind === "animeMovie";
  const drift = pixelDrainAuth() ? 100 : 50;
  function score(c: Candidate) {
    return (
      c.quality +
      Number(!!c.remux !== anime) * 5000 +
      Number(!!c.original) * 500 +
      Number(anime && c.language === "ja") * 2000 +
      Number(!!c.dv && !anime) * 100 +
      Number(c.source === "pixeldrain") * drift
    );
  }
  return items
    .filter(
      (c) =>
        c.allowed &&
        Number.isSafeInteger(c.bytes) &&
        c.bytes > 0 &&
        (kind !== "manga" || c.language === "en") &&
        /\.(cbz|mkv|mp4)$/i.test(c.name),
    )
    .sort((a, b) => score(b) - score(a));
}
export interface Discovery {
  search(q: string): Promise<Candidate[]>;
}
export class Prowlarr implements Discovery {
  constructor(private http: typeof fetch = fetch) {}
  async search(q: string) {
    if (!process.env.PROWLARR_KEY) throw Error("PROWLARR_CONFIG");
    const response = await this.http(
      "http://127.0.0.1:9696/api/v1/search?query=" + encodeURIComponent(q),
      {
        headers: { "X-Api-Key": process.env.PROWLARR_KEY },
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      },
    );
    return releases(JSON.parse((await bounded(response, 4 * 1024 ** 2)).toString())).map((h) => ({
      ...h,
      source: h.origin ?? h.provider,
      bytes: h.bytes ?? 0,
      quality: 0,
      allowed: false,
    }));
  }
}
export interface Source {
  inspect(): Promise<{ name: string; bytes: number }>;
  range(start: number, signal: AbortSignal): Promise<Response>;
}
export class PixelDrain implements Source {
  private url: string;
  constructor(
    id: string,
    private http: typeof fetch = fetch,
  ) {
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(id)) throw Error("BAD_ID");
    this.url = "https://pixeldrain.com/api/file/" + id;
  }
  async inspect() {
    const res = await pixelDrainFetch(this.http, this.url + "/info", {
      signal: AbortSignal.timeout(10000),
    });
    const info = JSON.parse((await bounded(res, 65536)).toString());
    if (info.abuse_type || info.availability === "unavailable") throw Error("PROVIDER_REFUSED");
    return { name: String(info.name), bytes: Number(info.size) };
  }
  range(start: number, signal: AbortSignal) {
    return pixelDrainFetch(this.http, this.url, {
      headers: start ? { Range: "bytes=" + start + "-" } : {},
      signal,
    });
  }
}
export interface Partial {
  length(): Promise<number>;
  append(data: Uint8Array): Promise<void>;
}
export async function resume(
  source: Source,
  part: Partial,
  total: number,
  signal: AbortSignal,
  onProgress: (n: number) => void,
) {
  signal.throwIfAborted();
  let n = await part.length();
  if (!Number.isSafeInteger(total) || total < 1 || n < 0 || n > total) throw Error("SIZE_LIMIT");
  if (n === total) return;
  const guard = idleGuard(
    signal,
    downloadTimeout("MM_DOWNLOAD_IDLE_MS", 60000),
    downloadTimeout("MM_DOWNLOAD_TOTAL_MS", 6 * 60 * 60 * 1000),
  );
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await guard.race(source.range(n, guard.signal));
    if (res.status === 429) {
      await res.body?.cancel();
      throw Error("RATE_LIMIT");
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw Error("PIXELDRAIN_AUTH");
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw Error("PIXELDRAIN_REDIRECT");
    }
    if (res.status === 408 || res.status === 425 || res.status >= 500) {
      await res.body?.cancel();
      throw Error("PROVIDER_HTTP");
    }
    if (
      !res.body ||
      (n === 0
        ? res.status !== 200
        : res.status !== 206 ||
          res.headers.get("content-range") !== "bytes " + n + "-" + (total - 1) + "/" + total)
    ) {
      await res.body?.cancel();
      throw Error("RANGE_MISMATCH");
    }
    reader = res.body.getReader();
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await guard.race(reader.read());
      if (done) break;
      guard.reset();
      if (value.length + n > total) throw Error("SIZE_LIMIT");
      await part.append(value);
      n += value.length;
      onProgress(n);
    }
  } finally {
    guard.cleanup();
    await reader?.cancel().catch(() => undefined);
  }
  if (n !== total) throw Error("INTERRUPTED");
}
export async function authorizedBook(
  state: State,
  storage: Storage,
  sources: Source[],
  hash: string,
  total: number,
  signal: AbortSignal,
  onProgress: (n: number) => void,
  archive?: "zip" | "rar" | "cbr",
  asset?: string,
  kind?: string,
) {
  if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(total) || total < 1)
    throw Error("BAD_MANIFEST");
  const db = await state.pool.connect();
  try {
    if (!(await db.query("select pg_try_advisory_lock(772088) ok")).rows[0].ok)
      throw Error("TRANSFER_BUSY");
    const dir = await storage.dir(["Downloads", "Incomplete"]);
    const part = join(dir, hash + ".part");
    const st = await lstat(part).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink > 1)) throw Error("UNSAFE_PATH");
    await admitDownload(storage, state, {
      ...(asset ? { asset } : {}),
      ...(kind ? { kind } : {}),
      bytes: total,
      progress: st?.size ?? 0,
    });
    const partBytes = async () =>
      lstat(part)
        .then((value) => value.size)
        .catch(() => 0);
    for (const src of sources.slice(0, 3)) {
      signal.throwIfAborted();
      let budgetKey: string | undefined;
      try {
        const info = await src.inspect();
        if (
          info.bytes !== total ||
          !component(info.name)
            .toLowerCase()
            .endsWith("." + (archive ?? "cbz"))
        )
          throw Error("BAD_MANIFEST");
        if (src instanceof PixelDrain) {
          const key = "pixeldrain:authorized:" + hash;
          await reservePixelDrainBudget(state, { key, bytes: total });
          budgetKey = key;
        }
        const fd = await open(part, "a+");
        try {
          await resume(
            src,
            {
              length: async () => (await fd.stat()).size,
              append: async (data) => {
                await storage.verify();
                await fd.writeFile(data);
              },
            },
            total,
            signal,
            onProgress,
          );
          await fd.sync();
        } finally {
          await fd.close();
        }
        if (budgetKey) {
          await finalizePixelDrainBudget(state, { key: budgetKey, usedBytes: total }).catch(
            () => undefined,
          );
          budgetKey = undefined;
        }
        break;
      } catch (e) {
        if (budgetKey) {
          const usedBytes = Math.min(total, await partBytes());
          await finalizePixelDrainBudget(state, { key: budgetKey, usedBytes }).catch(
            () => undefined,
          );
          budgetKey = undefined;
        }
        if (
          signal.aborted ||
          e === undefined ||
          (e instanceof Error &&
            [
              "RATE_LIMIT",
              "SIZE_LIMIT",
              "UNSAFE_PATH",
              "PIXELDRAIN_AUTH",
              "PIXELDRAIN_REDIRECT",
              "PIXELDRAIN_QUOTA",
              "PIXELDRAIN_BUDGET",
            ].includes(e.message))
        )
          throw e;
        if (src === sources.slice(0, 3).at(-1)) {
          if (
            e instanceof Error &&
            [
              "PROVIDER_HTTP_4XX",
              "PROVIDER_HTTP_5XX",
              "PROVIDER_TIMEOUT",
              "PROVIDER_HTTP",
              "PROVIDER_DNS",
            ].includes(e.message)
          )
            throw e;
          throw Error("TRANSFER_INTERRUPTED");
        }
        await wait(500);
      }
    }
    await storage.verify();
    const data = await readFile(part);
    if (data.length !== total) throw Error("INTERRUPTED");
    try {
      if (digest(data) !== hash) throw Error("CHECKSUM");
      if (!archive) await inspectBook(data);
    } catch {
      await storage.publish(["Quarantine"], digest(data) + ".blocked", data);
      const current = await lstat(part).catch(() => null);
      if (current && current.isFile() && !current.isSymbolicLink() && current.nlink === 1)
        await unlink(part).catch(() => undefined);
      throw Error("QUARANTINED");
    }
    return storage.moveFileTo(
      ["Downloads", "Complete"],
      hash + "." + (archive ?? "cbz"),
      part,
      total,
      hash,
      { journal: new DbMoveJournal(state), ...(asset ? { asset } : {}) },
    );
  } finally {
    await releaseAdmission(state, asset);
    db.release(true);
  }
}
export function selectPack(files: { name: string; index: number; size: number }[], selected: number[]) {
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    selected.some((index) => !Number.isSafeInteger(index) || index < 0) ||
    new Set(selected).size !== selected.length
  )
    throw Error("BAD_SELECTION");
  const wanted = new Set(selected);
  for (const f of files) {
    if (!Number.isSafeInteger(f.index) || f.index < 0 || !Number.isSafeInteger(f.size) || f.size <= 0)
      throw Error("BAD_PACK");
    try {
      for (const name of f.name.split(/[\\/]/)) component(name);
    } catch (e) {
      // Unselected files stay at priority 0; only selected paths must be safe.
      if (wanted.has(f.index) || !(e instanceof Error) || e.message !== "UNSAFE_PATH") throw e;
    }
  }
  const chosen = files.filter((f) => wanted.has(f.index));
  if (
    chosen.length !== selected.length ||
    chosen.some((x) => !/\.(?:mkv|mp4|cbz|srt|cbr|zip|rar)$/i.test(x.name))
  )
    throw Error("BAD_SELECTION");
  return {
    bytes: chosen.reduce((s, f) => s + f.size, 0),
    wanted: selected.join("|"),
    unwanted: files
      .filter((x) => !selected.includes(x.index))
      .map((x) => x.index)
      .join("|"),
  };
}
export async function recordedPackSelections(db: Pick<PoolClient, "query">, hash: string) {
  const result = await db.query(
    "select file_index from season_pack_selections where hash=$1 order by file_index",
    [hash],
  );
  return (result.rows as { file_index: number | string }[]).map((row) => Number(row.file_index));
}
export async function rememberPackSelections(
  db: Pick<PoolClient, "query">,
  hash: string,
  indexes: readonly number[],
) {
  const unique = [...new Set(indexes.filter((index) => Number.isSafeInteger(index) && index >= 0))];
  if (!unique.length) return;
  await db.query(
    `insert into season_pack_selections(hash,file_index)
     select $1::text, unnest($2::int[])
     on conflict (hash,file_index) do nothing`,
    [hash, unique],
  );
}
export function explicitPackSelection(
  files: readonly { index: number; priority?: number; progress?: number }[],
  allowed: readonly number[],
  recorded?: readonly number[],
) {
  // Stored selections are authoritative: the app knows which files it chose.
  // Priorities are only a legacy fallback for torrents with no stored record.
  if (recorded !== undefined)
    return [...new Set(recorded.filter((index) => allowed.includes(index)))].sort((a, b) => a - b);
  if (!files.length) return [];
  if (files.every((file) => (file.priority ?? 0) > 0)) {
    // qBittorrent gives every newly added file priority 1. That default is not
    // an explicit selection unless bytes have already moved (legacy in-progress).
    if (!files.some((file) => (file.progress ?? 0) > 0)) return [];
    return [...new Set(allowed)].sort((a, b) => a - b);
  }
  return files
    .filter((file) => (file.priority ?? 0) > 0 && allowed.includes(file.index))
    .map((file) => file.index)
    .sort((a, b) => a - b);
}
export function accumulatePack(
  files: { index: number; priority?: number; progress?: number }[],
  allowed: readonly number[],
  requested: readonly number[],
  recorded?: readonly number[],
) {
  const active = explicitPackSelection(files, allowed, recorded);
  return [...new Set([...active, ...requested])].sort((a, b) => a - b);
}
const QBIT_ORIGIN = "http://127.0.0.1:8081";
const QBIT_USERNAME = "media-manager";
const QBIT_TIMEOUT = 10000;
const QBIT_LOGIN_MAX = 4096;
const QBIT_PASSWORD_MAX = 4096;
const renewals = new WeakMap<typeof fetch, Promise<string>>();

export interface QBittorrentOptions {
  readPassword?: () => Promise<string>;
  timeoutMs?: number;
}

function hasControl(value: string) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validSid(sid: string) {
  if (!sid || sid.length > 512) return false;
  for (const char of sid) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || char === ";" || char === "," || char === '"')
      return false;
  }
  return true;
}

async function managedPassword() {
  const value = (
    await readFile(join(process.cwd(), ".runtime", "qbittorrent", "password"), "utf8")
  ).trim();
  if (!value || value.length > QBIT_PASSWORD_MAX || hasControl(value)) throw Error("QBIT_CONFIG");
  return value;
}

function sessionId(headers: Headers) {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = getSetCookie ? getSetCookie.call(headers) : [headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    for (const part of cookie.split(/,(?=\s*[A-Za-z0-9_-]+=)/)) {
      const pair = part.split(";", 1)[0].trim();
      if (!pair.startsWith("SID=")) continue;
      const sid = pair.slice(4);
      if (validSid(sid)) return sid;
    }
  }
  return undefined;
}

function managedLoopback(response: Response) {
  if (response.redirected || response.type === "opaqueredirect") return false;
  if (!response.url) return true;
  try {
    return new URL(response.url).origin === QBIT_ORIGIN;
  } catch {
    return false;
  }
}

async function discard(response: Response) {
  if (response.body) await response.body.cancel().catch(() => undefined);
}

export class QBittorrent {
  constructor(
    private http: typeof fetch = fetch,
    private options: QBittorrentOptions = {},
  ) {}
  private timeout() {
    const ms = this.options.timeoutMs ?? QBIT_TIMEOUT;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : QBIT_TIMEOUT;
  }
  private async authenticate() {
    let password: string;
    try {
      password = (await (this.options.readPassword ?? managedPassword)()).trim();
    } catch {
      throw Error("QBIT_CONFIG");
    }
    if (!password || password.length > QBIT_PASSWORD_MAX || hasControl(password))
      throw Error("QBIT_CONFIG");
    let response: Response;
    try {
      response = await this.http(QBIT_ORIGIN + "/api/v2/auth/login", {
        method: "POST",
        headers: { Origin: QBIT_ORIGIN, Referer: QBIT_ORIGIN + "/" },
        body: new URLSearchParams({ username: QBIT_USERNAME, password }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeout()),
      });
    } catch {
      throw Error("QBIT_AUTH");
    }
    if (!managedLoopback(response)) {
      await discard(response);
      throw Error("QBIT_AUTH");
    }
    if (!response.ok) {
      await discard(response);
      throw Error("QBIT_AUTH");
    }
    let text: string;
    try {
      text = (await bounded(response, QBIT_LOGIN_MAX)).toString();
    } catch {
      await discard(response);
      throw Error("QBIT_AUTH");
    }
    const sid = sessionId(response.headers);
    if (text.trim() !== "Ok." || !sid) throw Error("QBIT_AUTH");
    return sid;
  }
  private renew() {
    const pending = renewals.get(this.http);
    if (pending) return pending;
    let promise: Promise<string>;
    promise = this.authenticate()
      .then((sid) => {
        process.env.QBIT_SID = sid;
        return sid;
      })
      .finally(() => {
        if (renewals.get(this.http) === promise) renewals.delete(this.http);
      });
    renewals.set(this.http, promise);
    return promise;
  }
  private async call(
    path: string,
    body?: URLSearchParams | FormData,
    guard?: () => Promise<boolean>,
  ) {
    let sid = process.env.QBIT_SID;
    if (!sid) throw Error("QBIT_CONFIG");
    let renewed = false;
    for (;;) {
      const r = await this.http(QBIT_ORIGIN + "/api/v2/torrents/" + path, {
        method: body ? "POST" : "GET",
        headers: { Cookie: "SID=" + sid, Origin: QBIT_ORIGIN },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeout()),
      });
      if (r.status === 403 && managedLoopback(r)) {
        await discard(r);
        if (renewed) throw Error("QBIT_AUTH");
        renewed = true;
        const current = process.env.QBIT_SID;
        if (!current) throw Error("QBIT_CONFIG");
        sid = current === sid ? await this.renew() : current;
        if (guard && !(await guard())) throw Error("SEARCH_CHANGED");
        continue;
      }
      return (await bounded(r, 4 * 1024 ** 2)).toString();
    }
  }
  async stage(storage: Storage, input: string | Blob, metadata = false) {
    const f = new FormData();
    if (typeof input === "string") {
      if (!/^magnet:\?xt=urn:btih:[0-9a-f]{40}$/i.test(input)) throw Error("MAGNET_INVALID");
      f.set("urls", input);
    } else {
      if (input.size > 2 ** 20 || input.size < 16) throw Error("TORRENT_SIZE");
      f.set("torrents", input, "authorized.torrent");
    }
    const path = await storage.dir(["Downloads", "Incomplete"]);
    for (const [k, v] of Object.entries({
      savepath: path,
      downloadPath: path,
      stopped: metadata ? "false" : "true",
      ...(metadata ? { stopCondition: "MetadataReceived" } : {}),
      autoTMM: "false",
      tags: "media-manager",
    }))
      f.set(k, v);
    if ((await this.call("add", f)).trim() !== "Ok.") throw Error("TORRENT_REJECTED");
  }
  async managed(storage: Storage, hash: string) {
    if (!/^[0-9a-f]{40}$/.test(hash)) throw Error("BAD_ID");
    const rows = JSON.parse(await this.call("info?hashes=" + hash));
    if (Array.isArray(rows) && !rows.length) throw Error("TORRENT_MISSING");
    const t = rows[0];
    if (
      rows.length !== 1 ||
      t.hash !== hash ||
      t.tags !== "media-manager" ||
      t.save_path !== (await storage.dir(["Downloads", "Incomplete"]))
    )
      throw Error("UNMANAGED_TORRENT");
    const files = JSON.parse(await this.call("files?hash=" + hash)) as {
      name: string;
      index: number;
      priority: number;
      progress?: number;
      size: number;
    }[];
    return { t, files };
  }
  async status(storage: Storage, hash: string) {
    const { t, files } = await this.managed(storage, hash);
    return {
      state: t.state,
      progress: Number(t.progress),
      downloaded: Number(t.downloaded),
      files: files.slice(0, 200),
    };
  }
  async stop(storage: Storage, hash: string) {
    await this.managed(storage, hash);
    await this.call("stop", new URLSearchParams({ hashes: hash }));
  }
  async forget(storage: Storage, hash: string) {
    await this.managed(storage, hash);
    await this.call("delete", new URLSearchParams({ hashes: hash, deleteFiles: "false" }));
  }
  async start(
    storage: Storage,
    hash: string,
    wanted: number[],
    active?: () => Promise<boolean>,
  ): Promise<"started" | "pending"> {
    await this.selection(storage, hash, wanted, active);
    // qBittorrent may still report the completed previous selection while it updates priorities.
    let lastState = "";
    let lastFiles: { index: number; priority: number }[] = [];
    for (let i = 0; i < 20; i++) {
      const { t, files } = await this.managed(storage, hash);
      lastState = String(t.state ?? "");
      lastFiles = files;
      if (
        ["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(t.state) &&
        wanted.every((n) => files.some((f) => f.index === n)) &&
        files.every((f) => wanted.includes(f.index) === f.priority > 0)
      ) {
        if (active && !(await active())) throw Error("SEARCH_CHANGED");
        await this.call("start", new URLSearchParams({ hashes: hash }), active);
        return "started";
      }
      if (
        ![
          "stoppedUP",
          "stoppedDL",
          "pausedUP",
          "pausedDL",
          "checkingResumeData",
          "checkingDL",
          "checkingUP",
        ].includes(t.state)
      )
        break;
      await wait(250);
    }
    if (
      /^checking(?:ResumeData|DL|UP)$/.test(lastState) &&
      wanted.every((n) => lastFiles.some((f) => f.index === n))
    )
      return "pending";
    throw Error("SELECTION_NOT_CONFIRMED");
  }
  async selection(
    storage: Storage,
    hash: string,
    wanted: number[],
    active?: () => Promise<boolean>,
  ) {
    const { t, files } = await this.managed(storage, hash);
    if (!["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(t.state))
      throw Error("STOP_REQUIRED");
    const pick = selectPack(files, wanted);
    const remaining = files
      .filter((file) => wanted.includes(file.index))
      .reduce(
        (sum, file) =>
          sum +
          Math.max(
            0,
            file.size - Math.floor((file.progress ?? 0) * file.size),
          ),
        0,
      );
    capacity((await storage.verify()).free, remaining);
    if (pick.unwanted)
      await this.call(
        "filePrio",
        new URLSearchParams({ hash, id: pick.unwanted, priority: "0" }),
        active,
      );
    await this.call(
      "filePrio",
      new URLSearchParams({ hash, id: pick.wanted, priority: "1" }),
      active,
    );
    return pick;
  }
}
