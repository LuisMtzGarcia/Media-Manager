import { join } from "node:path";
import { open, lstat, readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { type State, digest } from "./state";
import { capacity, component, type Storage } from "./storage";
import { releases } from "./listings";
import { inspectBook } from "./books";
import { bounded } from "./providers";
import type { Kind } from "./catalog";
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
export function rank(items: Candidate[], kind: Kind) {
  const anime = kind === "anime" || kind === "animeMovie";
  function score(c: Candidate) {
    return (
      c.quality +
      Number(!!c.remux !== anime) * 5000 +
      Number(!!c.original) * 500 +
      Number(anime && c.language === "ja") * 2000 +
      Number(!!c.dv && !anime) * 100 +
      Number(c.source === "pixeldrain") * 50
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
    const res = await this.http(this.url + "/info", {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const info = JSON.parse((await bounded(res, 65536)).toString());
    if (info.abuse_type || info.availability === "unavailable") throw Error("PROVIDER_REFUSED");
    return { name: String(info.name), bytes: Number(info.size) };
  }
  range(start: number, signal: AbortSignal) {
    return this.http(this.url, {
      headers: start ? { Range: "bytes=" + start + "-" } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      redirect: "error",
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
  if (!Number.isSafeInteger(total) || total < 1 || total > 128 * 1024 ** 2 || n < 0 || n > total)
    throw Error("SIZE_LIMIT");
  if (n === total) return;
  const res = await source.range(n, signal);
  if (res.status === 429) throw Error("RATE_LIMIT");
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
  const reader = res.body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length + n > total) throw Error("SIZE_LIMIT");
      await part.append(value);
      n += value.length;
      onProgress(n);
    }
  } finally {
    await reader.cancel();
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
) {
  if (
    !/^[a-f0-9]{64}$/.test(hash) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 128 * 1024 ** 2
  )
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
    capacity((await storage.verify()).free, total * 3);
    for (const src of sources.slice(0, 3)) {
      signal.throwIfAborted();
      try {
        const info = await src.inspect();
        if (
          info.bytes !== total ||
          !component(info.name)
            .toLowerCase()
            .endsWith("." + (archive ?? "cbz"))
        )
          throw Error("BAD_MANIFEST");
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
        break;
      } catch (e) {
        if (
          signal.aborted ||
          e === undefined ||
          (e instanceof Error && ["RATE_LIMIT", "SIZE_LIMIT", "UNSAFE_PATH"].includes(e.message))
        )
          throw e;
        if (src === sources.slice(0, 3).at(-1)) throw Error("TRANSFER_INTERRUPTED");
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
      throw Error("QUARANTINED");
    }
    return storage.publish(["Downloads", "Complete"], hash + "." + (archive ?? "cbz"), data);
  } finally {
    db.release(true);
  }
}
export function selectPack(files: { name: string; index: number; size: number }[], selected: number[]) {
  if (!selected.length || new Set(selected).size !== selected.length) throw Error("BAD_SELECTION");
  for (const f of files) {
    for (const name of f.name.split(/[\\/]/)) component(name);
    if (!Number.isSafeInteger(f.index) || f.index < 0 || !Number.isSafeInteger(f.size) || f.size <= 0)
      throw Error("BAD_PACK");
  }
  const chosen = files.filter((f) => selected.includes(f.index));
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
export class QBittorrent {
  constructor(private http: typeof fetch = fetch) {}
  private async call(path: string, body?: URLSearchParams | FormData) {
    if (!process.env.QBIT_SID) throw Error("QBIT_CONFIG");
    const origin = "http://127.0.0.1:8081";
    const r = await this.http(origin + "/api/v2/torrents/" + path, {
      method: body ? "POST" : "GET",
      headers: { Cookie: "SID=" + process.env.QBIT_SID, Origin: origin },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    return (await bounded(r, 4 * 1024 ** 2)).toString();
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
  async start(storage: Storage, hash: string, wanted: number[], active?: () => Promise<boolean>) {
    await this.selection(storage, hash, wanted);
    // qBittorrent may still report the completed previous selection while it updates priorities.
    for (let i = 0; i < 20; i++) {
      const { t, files } = await this.managed(storage, hash);
      if (
        t.state === "stoppedDL" &&
        wanted.every((n) => files.some((f) => f.index === n)) &&
        files.every((f) => wanted.includes(f.index) === f.priority > 0)
      ) {
        if (active && !(await active())) throw Error("SEARCH_CHANGED");
        await this.call("start", new URLSearchParams({ hashes: hash }));
        return;
      }
      if (
        !["stoppedUP", "stoppedDL", "checkingResumeData", "checkingDL", "checkingUP"].includes(t.state)
      )
        break;
      await wait(250);
    }
    throw Error("SELECTION_NOT_CONFIRMED");
  }
  async selection(storage: Storage, hash: string, wanted: number[]) {
    const { t, files } = await this.managed(storage, hash);
    if (!["stoppedDL", "stoppedUP"].includes(t.state)) throw Error("STOP_REQUIRED");
    const pick = selectPack(files, wanted);
    capacity((await storage.verify()).free, pick.bytes * 2);
    if (pick.unwanted)
      await this.call("filePrio", new URLSearchParams({ hash, id: pick.unwanted, priority: "0" }));
    await this.call("filePrio", new URLSearchParams({ hash, id: pick.wanted, priority: "1" }));
    return pick;
  }
}
