import assert from "node:assert/strict";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type { PoolClient } from "pg";

import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import timersPromises = require("node:timers/promises");
import videoModule = require("../packages/core/video");

import { Acquisition } from "../packages/core/acquire";
import { AnimeMetadata } from "../packages/core/anime";
import { bookPath, generateBook } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { type Grant, manifest } from "../packages/core/grants";
import { videoPath } from "../packages/core/intake";
import { Komga } from "../packages/core/komga";
import { Releases, readingList, recordProgress } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { digest, type State } from "../packages/core/state";
import { component, type Storage } from "../packages/core/storage";
import { type Notify, Pipeline } from "../packages/core/worker";
import { withSchema } from "./helpers/pg";

type AssetDbRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
  attempts: number;
  retry_at: Date;
  bytes: number;
  hash: string | null;
  filename: string | null;
  report: Record<string, unknown> | null;
  changed: Date;
  last_error: string | null;
  covered_by: string | null;
};
type RequestDbRow = {
  id: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  created: Date;
  notified: boolean;
  next_notice: Date;
  notice_attempts: number;
};
type FollowDbRow = {
  actor: string;
  title: string;
  season: number;
  enabled: boolean;
  requested: number[];
  downloaded: number[];
  watched: number[];
  checked: Date;
};

async function titleRow(state: State, id: string): Promise<Title | undefined> {
  return (await state.pool.query<{ data: Title }>("select data from titles where id=$1", [id])).rows[0]
    ?.data;
}

async function requestRow(state: State, id: string): Promise<RequestDbRow | undefined> {
  return (
    await state.pool.query<RequestDbRow>(
      "select id,actor,title,season,units,created,notified,next_notice,notice_attempts from requests where id=$1",
      [id],
    )
  ).rows[0];
}

const assetColumns =
  "id,title,season,unit,state,attempts,retry_at,bytes::int as bytes,hash,filename,report,changed,last_error,covered_by";

async function assetsForTitle(state: State, title: string): Promise<AssetDbRow[]> {
  return (
    await state.pool.query<AssetDbRow>(
      `select ${assetColumns} from assets where title=$1 order by unit`,
      [title],
    )
  ).rows;
}

async function assetById(state: State, id: string): Promise<AssetDbRow | undefined> {
  return (await state.pool.query<AssetDbRow>(`select ${assetColumns} from assets where id=$1`, [id]))
    .rows[0];
}

async function assetForUnit(
  state: State,
  title: string,
  season: number,
  unit: number,
): Promise<AssetDbRow | undefined> {
  return (
    await state.pool.query<AssetDbRow>(
      `select ${assetColumns} from assets where title=$1 and season=$2 and unit=$3`,
      [title, season, unit],
    )
  ).rows[0];
}

async function followRow(
  state: State,
  actor: string,
  title: string,
  season: number,
): Promise<FollowDbRow | undefined> {
  return (
    await state.pool.query<FollowDbRow>(
      "select actor,title,season,enabled,requested,downloaded,watched,checked from follows where actor=$1 and title=$2 and season=$3",
      [actor, title, season],
    )
  ).rows[0];
}

async function searchPhase(state: State, request: string): Promise<string | undefined> {
  return (
    await state.pool.query<{ phase: string }>("select phase from searches where request=$1", [request])
  ).rows[0]?.phase;
}

async function noticeBody(state: State, request: string): Promise<string | undefined> {
  return (
    await state.pool.query<{ body: string }>("select body from notices where request=$1", [request])
  ).rows[0]?.body;
}

async function readingOrderFor(state: State, title: string) {
  return (
    await state.pool.query<{ unit: number; edition: string }>(
      "select unit,edition from reading_order where title=$1 order by unit",
      [title],
    )
  ).rows;
}

async function outboxRows(state: State) {
  return (
    await state.pool.query<{ actor: string; mid: string; body: string; state: string }>(
      "select actor,mid,body,state from telegram_outbox order by id",
    )
  ).rows;
}

type CountTable =
  | "requests"
  | "searches"
  | "assets"
  | "sources"
  | "acquisition_steps"
  | "notices"
  | "telegram_outbox";

async function countRows(
  state: State,
  table: CountTable,
  filter = "",
  params: unknown[] = [],
): Promise<number> {
  const result = await state.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table}${filter ? ` where ${filter}` : ""}`,
    params,
  );
  return Number(result.rows[0]?.n ?? 0);
}

async function makeDue(state: State, request: string) {
  await state.pool.query("update searches set due=now() where request=$1", [request]);
}

async function insertAsset(
  state: State,
  row: {
    id?: string;
    title: string;
    season?: number;
    unit: number;
    state: string;
    attempts?: number;
    retry_at?: Date | null;
    bytes?: number;
    hash?: string | null;
    filename?: string | null;
    report?: unknown;
    changed?: Date | null;
    last_error?: string | null;
    covered_by?: string | null;
  },
): Promise<string> {
  const id = row.id ?? crypto.randomUUID();
  await state.pool.query(
    `insert into assets(id,title,season,unit,state,attempts,retry_at,bytes,hash,filename,report,changed,last_error,covered_by)
     values($1,$2,$3,$4,$5,$6,coalesce($7,now()),$8,$9,$10,$11,coalesce($12,now()),$13,$14)`,
    [
      id,
      row.title,
      row.season ?? 1,
      row.unit,
      row.state,
      row.attempts ?? 0,
      row.retry_at ?? null,
      row.bytes ?? 0,
      row.hash ?? null,
      row.filename ?? null,
      row.report ?? null,
      row.changed ?? null,
      row.last_error ?? null,
      row.covered_by ?? null,
    ],
  );
  return id;
}

async function insertSource(
  state: State,
  row: {
    asset: string;
    hash: string;
    source_name: string;
    size_bytes?: string | number;
    evidence?: unknown;
    volume_number?: number | null;
    edition_id?: string | null;
  },
) {
  await state.pool.query(
    "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,$3,$4,$5,$6,$7)",
    [
      row.asset,
      row.hash,
      row.source_name,
      String(row.size_bytes ?? "1"),
      row.evidence ?? {},
      row.volume_number ?? null,
      row.edition_id ?? null,
    ],
  );
}

async function insertRequest(
  state: State,
  row: {
    id?: string;
    actor: string;
    title: string;
    season?: number;
    units: number[];
    created?: Date | null;
    notified?: boolean;
    next_notice?: Date | null;
    notice_attempts?: number;
  },
): Promise<string> {
  const id = row.id ?? crypto.randomUUID();
  await state.pool.query(
    "insert into requests(id,actor,title,season,units,created,notified,next_notice,notice_attempts) values($1,$2,$3,$4,$5,coalesce($6,now()),$7,coalesce($8,now()),$9)",
    [
      id,
      row.actor,
      row.title,
      row.season ?? 1,
      row.units,
      row.created ?? null,
      row.notified ?? false,
      row.next_notice ?? null,
      row.notice_attempts ?? 0,
    ],
  );
  return id;
}

async function insertFollow(
  state: State,
  row: {
    actor: string;
    title: string;
    season?: number;
    enabled?: boolean;
    requested?: number[];
    downloaded?: number[];
    watched?: number[];
    checked?: Date | null;
  },
) {
  await state.pool.query(
    "insert into follows(actor,title,season,enabled,requested,downloaded,watched,checked) values($1,$2,$3,$4,$5,$6,$7,coalesce($8,now()))",
    [
      row.actor,
      row.title,
      row.season ?? 1,
      row.enabled ?? false,
      row.requested ?? [],
      row.downloaded ?? [],
      row.watched ?? [],
      row.checked ?? null,
    ],
  );
}

async function insertSearch(state: State, request: string, phase = "searching") {
  await state.pool.query("insert into searches(request,phase) values($1,$2)", [request, phase]);
}

async function insertDiscovery(state: State, request: string, key: string) {
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt) values($1,$2,'{}'::jsonb,'{}'::jsonb,0)",
    [request, key],
  );
}

async function insertStep(
  state: State,
  row: {
    asset: string;
    request: string;
    key: string;
    state: string;
    progress?: number;
    revision?: number;
    failures?: number;
    error?: string | null;
  },
) {
  await state.pool.query(
    "insert into acquisition_steps(asset,request,key,state,progress,changed,error,revision,failures,progress_at) values($1,$2,$3,$4,$5,now(),$6,$7,$8,now())",
    [
      row.asset,
      row.request,
      row.key,
      row.state,
      row.progress ?? 0,
      row.error ?? null,
      row.revision ?? 0,
      row.failures ?? 0,
    ],
  );
}

async function insertPostTransfer(
  state: State,
  row: { asset: string; request: string; key: string; revision: number; state: string },
) {
  await state.pool.query(
    "insert into post_transfers(asset,request,key,revision,state) values($1,$2,$3,$4,$5)",
    [row.asset, row.request, row.key, row.revision, row.state],
  );
}

type Published = { parts: string[]; name: string; path: string; bytes: Buffer };

class MemoryStorage {
  readonly files: Map<string, Buffer>;
  readonly published: Published[] = [];
  readonly large: { parts: string[]; name: string; path: string; hash: string }[] = [];
  offline = false;
  readonly root = "virtual";

  constructor(files?: Map<string, Buffer>) {
    this.files = files ?? new Map<string, Buffer>();
  }

  private assertPart(part: string) {
    if (component(part) !== part) throw Error("UNSAFE_PATH");
  }

  async verify() {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    return { free: 200 * 1024 ** 3, total: 400 * 1024 ** 3 };
  }

  async dir(parts: string[], _create = false) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    for (const part of parts) this.assertPart(part);
    return join(this.root, ...parts);
  }

  async intake(name: string) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(this.root, "Downloads", "Complete", name);
    const data = this.files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  }

  async staged(parts: string[], name: string) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(await this.dir(parts), name);
    const data = this.files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  }

  async publish(parts: string[], name: string, bytes: Buffer) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
    if (!existing) {
      this.files.set(path, Buffer.from(bytes));
      this.published.push({ parts: [...parts], name, path, bytes: Buffer.from(bytes) });
    }
    return path;
  }

  async publishLarge(
    parts: string[],
    name: string,
    source: string,
    bytes: number,
    hash: string,
    subfolder?: string[],
  ) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    this.assertPart(name);
    this.assertPart(source);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing) {
      if (existing.length !== bytes || digest(existing) !== hash) throw Error("MOVE_TARGET_MISMATCH");
      const sourcePath = subfolder
        ? join(await this.dir(["Downloads", "Incomplete", ...subfolder]), source)
        : join(await this.dir(["Downloads", "Complete"]), source);
      const sourceData = this.files.get(sourcePath);
      if (sourceData) {
        if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
        this.files.delete(sourcePath);
      }
      return path;
    }
    const src = subfolder
      ? join(await this.dir(["Downloads", "Incomplete", ...subfolder]), source)
      : join(await this.dir(["Downloads", "Complete"]), source);
    const data = this.files.get(src);
    if (!data || data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
    this.files.set(path, Buffer.from(data));
    this.files.delete(src);
    this.large.push({ parts: [...parts], name, path, hash });
    return path;
  }
  async moveFileTo(parts: string[], name: string, sourcePath: string, bytes: number, hash: string) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    this.assertPart(name);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing) {
      if (existing.length !== bytes || digest(existing) !== hash) throw Error("MOVE_TARGET_MISMATCH");
      const sourceData = this.files.get(sourcePath);
      if (sourceData) {
        if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
        this.files.delete(sourcePath);
      }
      return path;
    }
    const data = this.files.get(sourcePath);
    if (!data || data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
    this.files.set(path, Buffer.from(data));
    this.files.delete(sourcePath);
    if (name.endsWith(".cbz"))
      this.published.push({ parts: [...parts], name, path, bytes: Buffer.from(data) });
    else this.large.push({ parts: [...parts], name, path, hash });
    return path;
  }
}

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

type Runtime = {
  storage: MemoryStorage;
  state: State;
  pipeline: Pipeline;
  komga: { scans: string[]; polls: number };
  komgaVerified: { filename: string; collection: string }[];
  jellyfin: { refresh: number; items: number };
  inspectCalls: { file: string; tracks: unknown[] }[];
  reads: { calls: number; bytes: number };
};

function runtime(t: test.TestContext, state: State, files: Map<string, Buffer>): Runtime {
  const storage = new MemoryStorage(files);
  const restoreWait = replaceProperty(timersPromises, "setTimeout", () => Promise.resolve());
  t.after(restoreWait);
  const restoreRead = replaceProperty(fspModule, "readFile", (async (
    path: unknown,
    options?: unknown,
  ) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const encoding =
      typeof options === "string" ? options : (options as { encoding?: BufferEncoding })?.encoding;
    return encoding ? data.toString(encoding as BufferEncoding) : Buffer.from(data);
  }) as typeof fspModule.readFile);
  const reads = { calls: 0, bytes: 0 };
  const restoreLstat = replaceProperty(fspModule, "lstat", (async (path: unknown, options?: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    if ((options as { bigint?: boolean } | undefined)?.bigint)
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: BigInt(data.length),
        nlink: 1n,
        dev: 1n,
        ino: 1n,
        birthtimeNs: 1n,
        mtimeNs: 1_000_000_000n,
        ctimeNs: 1_000_000_000n,
      };
    return {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      size: data.length,
      nlink: 1,
      dev: 1,
      ino: 1,
      birthtimeMs: 1,
      mtimeMs: 1,
      ctimeMs: 1,
    };
  }) as typeof fspModule.lstat);
  const restoreStream = replaceProperty(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    reads.calls++;
    reads.bytes += data.length;
    return Readable.from([Buffer.from(data)]);
  });
  const inspectCalls: { file: string; tracks: unknown[] }[] = [];
  const restoreInspect = replaceProperty(videoModule, "inspectVideo", (async (
    file: string,
    tracks: unknown[],
  ) => {
    inspectCalls.push({ file, tracks: structuredClone(tracks) });
    return {
      action: "preserve",
      profile: "none",
      duration: 60,
      width: 1920,
      height: 1080,
      codec: "h264",
      pq: false,
      audio: [{ language: "jpn", codec: "aac", delivery: "no verified Atmos" }],
      embedded: [
        { language: "eng", forced: false, codec: "subrip" },
        { language: "spa", forced: false, codec: "subrip" },
      ],
      subtitles: { ready: tracks.length === 2 },
      mediaInfo: ["AVC", "AAC"],
      mkvTracks: 4,
      ready: tracks.length === 2,
    };
  }) as unknown as typeof videoModule.inspectVideo);

  const komga = { scans: [] as string[], polls: 0 };
  const komgaVerified: { filename: string; collection: string }[] = [];
  const jellyfin = { refresh: 0, items: 0 };
  const publishedBooks = new Map<string, string>();
  const restoreFetch = replaceProperty(globalThis, "fetch", (async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.origin === "http://127.0.0.1:25601") {
      const path = url.pathname.replace(/^\/api\/v1\//, "") + url.search;
      if (method === "GET" && path === "libraries") {
        const libs = await Promise.all(
          ["Comics", "Manga"].map(async (collection) => ({
            root: await storage.dir(["Library", collection]),
            id: `komga-${collection.toLowerCase()}`,
            scanOnStartup: false,
            emptyTrashAfterScan: false,
            scanInterval: "DISABLED",
          })),
        );
        return Response.json(libs);
      }
      if (method === "POST" && path.startsWith("libraries/komga-") && path.includes("/scan")) {
        const collection = path.split("/")[1].slice("komga-".length).toLowerCase();
        const entries = storage.published
          .filter((entry) => entry.parts[1]?.toLowerCase() === collection && entry.name.endsWith(".cbz"))
          .map((entry) => entry.path);
        komga.scans.push(entries.at(-1) ?? "");
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path.startsWith("books?")) {
        komga.polls++;
        const libraryId = url.searchParams.get("library_id");
        const collection = libraryId === "komga-comics" ? "Comics" : "Manga";
        const content = storage.published
          .filter((entry) => entry.parts[1] === collection && entry.name.endsWith(".cbz"))
          .map((entry) => {
            const id = publishedBooks.get(entry.path) ?? `komga-book-${publishedBooks.size + 1}`;
            publishedBooks.set(entry.path, id);
            return {
              id,
              url: entry.path,
              deleted: false,
              media: { status: "READY", pagesCount: 3 },
            };
          });
        return Response.json({ last: true, content });
      }
      throw Error(`unexpected Komga request ${method} ${path}`);
    }
    if (url.origin === "http://127.0.0.1:18096") {
      const path = url.pathname.replace(/^\//, "") + url.search;
      if (method === "GET" && path === "Library/VirtualFolders") {
        const folders = ["Movies", "TV Shows", "Anime Movies", "Anime Shows"];
        const libs = await Promise.all(
          folders.map(async (name) => ({
            Locations: [await storage.dir(["Library", name])],
            LibraryOptions: { EnableRealtimeMonitor: false },
          })),
        );
        return Response.json(libs);
      }
      if (method === "GET" && path === "ScheduledTasks")
        return Response.json([{ Key: "RefreshLibrary", Triggers: [] }]);
      if (method === "POST" && path === "Library/Refresh") {
        jellyfin.refresh++;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path.startsWith("Items?")) {
        jellyfin.items++;
        const items = [...files.entries()]
          .filter(([file]) => file.startsWith(join(storage.root, "Library")) && file.endsWith(".mkv"))
          .map(([file]) => ({
            Path: file,
            Id: `jellyfin-${file.split(/[\\/]/).pop()}`,
          }));
        return Response.json({ Items: items });
      }
      throw Error(`unexpected Jellyfin request ${method} ${path}`);
    }
    throw Error(`unexpected synthetic fetch ${url.href}`);
  }) as typeof fetch);
  const restoreKomgaPassword = process.env.KOMGA_PASSWORD;
  const restoreJellyKey = process.env.JELLY_KEY;
  process.env.KOMGA_PASSWORD = "synthetic-komga-password";
  process.env.JELLY_KEY = "synthetic-jellyfin-key";

  const queue = {
    add: async () => undefined,
    close: async () => undefined,
  };
  const actualKomga = new Komga(storage as unknown as Storage);
  const library = {
    verify: async (filename: string, collection: string) => {
      komgaVerified.push({ filename, collection });
      return actualKomga.verify(filename, collection);
    },
  };
  const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
    state,
    storage: storage as unknown as Storage,
    library,
    notify: undefined,
    queue,
  });
  t.after(() => {
    if (restoreKomgaPassword === undefined) delete process.env.KOMGA_PASSWORD;
    else process.env.KOMGA_PASSWORD = restoreKomgaPassword;
    if (restoreJellyKey === undefined) delete process.env.JELLY_KEY;
    else process.env.JELLY_KEY = restoreJellyKey;
    restoreFetch();
    restoreInspect();
    restoreStream();
    restoreLstat();
    restoreRead();
  });
  return { storage, state, pipeline, komga, komgaVerified, jellyfin, inspectCalls, reads };
}

test("synthetic manga chapters acquire in order, publish through Komga and reject duplicate work", {
  timeout: 30000,
}, async (t) => {
  await withSchema(async (state) => {
    const files = new Map<string, Buffer>();
    const { storage, pipeline, komga, komgaVerified } = runtime(t, state, files);
    const manga: Title = {
      id: "manga-lanterns",
      name: "Lantern Chapters",
      year: 2024,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, manga));
    const feed = new Releases(state);
    await feed.importFeed([
      {
        title: manga.id,
        editions: [
          {
            id: "c1",
            format: "chapter",
            language: "en",
            quality: 80,
            start: 1,
            end: 1,
            released: "2021-01-01",
          },
          {
            id: "c2",
            format: "chapter",
            language: "en",
            quality: 80,
            start: 2,
            end: 2,
            released: "2021-02-01",
          },
          {
            id: "c3",
            format: "chapter",
            language: "en",
            quality: 80,
            start: 3,
            end: 3,
            released: "2021-03-01",
          },
          {
            id: "c4",
            format: "chapter",
            language: "en",
            quality: 80,
            start: 4,
            end: 4,
            released: "2021-04-01",
          },
          {
            id: "c5",
            format: "chapter",
            language: "en",
            quality: 80,
            start: 5,
            end: 5,
            released: "2099-01-01",
          },
          {
            id: "jp1",
            format: "volume",
            volume: 1,
            language: "ja",
            quality: 100,
            start: 1,
            end: 4,
            released: "2020-01-01",
          },
        ],
      },
    ]);
    assert.deepEqual((await titleRow(state, manga.id))?.units, [1, 2, 3, 4]);
    assert.equal((await titleRow(state, manga.id))?.volumesOnly, false);

    const requests = new Requests(state);
    let mid = 0;
    const ask = (text: string, actor = "local", messageId?: string) =>
      requests.handle(actor, messageId ?? `manga-${++mid}`, text);

    const initial = await ask("Download Lantern Chapters sample");
    assert.match(initial.text, /1–3/);
    const confirmed = await ask("yes");
    const oldRequest = confirmed.request;
    assert.ok(oldRequest);
    assert.deepEqual((await requestRow(state, oldRequest))?.units, [1, 2, 3]);
    assert.deepEqual(
      (await assetsForTitle(state, manga.id)).map((row) => [row.unit, row.state]),
      [
        [1, "needs_source"],
        [2, "needs_source"],
        [3, "needs_source"],
      ],
    );
    const duplicate = await ask("Download Lantern Chapters sample");
    assert.match(duplicate.text, /1–3/);
    assert.match((await ask("yes")).text, /Already requested/);
    assert.equal(await countRows(state, "requests"), 1);
    assert.equal(await countRows(state, "searches"), 1);
    assert.equal(await countRows(state, "assets"), 3);

    const grants: Grant[] = [];
    for (const unit of [1, 2, 3]) {
      const book = await generateBook({ ...catalog[1], name: manga.name, year: manga.year }, unit);
      const name = `lantern-c${unit}.cbz`;
      const path = join(storage.root, "Downloads", "Complete", name);
      files.set(path, book);
      grants.push(
        manifest([
          {
            title: manga.id,
            year: manga.year,
            kind: "manga",
            season: 1,
            unit,
            issuer: "Synthetic Scanlation",
            name: `Lantern Chapters c00${unit} (2024) (Digital) (English)`,
            authorized: true,
            bytes: book.length,
            sha256: digest(book),
            via: { type: "local", file: name },
          },
        ])[0],
      );
    }
    const acquisition = new Acquisition(state, storage as unknown as Storage);
    const searches = new Searches(state, acquisition, undefined, async () => grants);
    await searches.run(oldRequest);
    const discoveryKey = (
      await state.pool.query<{ key: string }>(
        "select key from discoveries where request=$1 order by priority,key limit 1",
        [oldRequest],
      )
    ).rows[0]?.key;
    assert.ok(discoveryKey);
    assert.equal(await searchPhase(state, oldRequest), "review");
    assert.match((await ask(`/trust ${oldRequest} ${discoveryKey.slice(0, 12)}`)).text, /Trusted/);
    await ask(`/acquire ${oldRequest}`);
    for (let step = 0; step < 6; step++) {
      await makeDue(state, oldRequest);
      await searches.run(oldRequest);
    }
    assert.deepEqual(
      (await assetsForTitle(state, manga.id)).map((row) => [row.unit, row.state]),
      [
        [1, "queued"],
        [2, "queued"],
        [3, "queued"],
      ],
    );
    assert.equal(await countRows(state, "sources"), 3);
    const stepCount = await countRows(state, "acquisition_steps");
    await searches.run(oldRequest);
    assert.equal(await countRows(state, "acquisition_steps"), stepCount);

    const ordered = await assetsForTitle(state, manga.id);
    for (const asset of ordered) {
      await pipeline.process(asset.id);
      const expected = bookPath(manga, asset.unit);
      const assetRow = await assetById(state, asset.id);
      assert.ok(assetRow);
      assert.equal(assetRow.state, "available");
      assert.equal(assetRow.filename, join(await storage.dir(expected.parts), expected.name));
      assert.deepEqual(assetRow.report?.pages, 3);
      assert.deepEqual(assetRow.report?.language, "en");
    }
    const publishedManga = storage.published
      .filter((entry) => entry.path.endsWith(".cbz"))
      .map((entry) => entry.path);
    assert.deepEqual(
      publishedManga,
      [1, 2, 3].map((unit) => {
        const path = bookPath(manga, unit);
        return join("virtual", ...path.parts, path.name);
      }),
    );
    assert.deepEqual(
      komgaVerified.map((entry) => entry.filename),
      publishedManga,
    );
    assert.ok(komgaVerified.every((entry) => entry.collection === "Manga"));
    assert.deepEqual(komga.scans, publishedManga);
    assert.ok(komga.polls >= 3);
    const firstRow = await assetById(state, ordered[0].id);
    assert.ok(firstRow);
    await state.pool.query("update assets set state='published' where id=$1", [ordered[0].id]);
    const publishedBeforeRetry = storage.published.length;
    await pipeline.process(ordered[0].id);
    assert.equal(storage.published.length, publishedBeforeRetry);
    assert.equal((await assetById(state, ordered[0].id))?.state, "available");
    assert.equal(komgaVerified.length, 4);
    assert.equal(komgaVerified[3].filename, publishedManga[0]);
    assert.equal(komgaVerified[3].collection, "Manga");
    assert.equal(storage.published.filter((entry) => entry.path.endsWith(".cbz")).length, 3);
    const duplicateProcess = await pipeline.process(ordered[0].id);
    assert.equal(duplicateProcess, undefined);
    assert.equal(storage.published.filter((entry) => entry.path.endsWith(".cbz")).length, 3);

    await pipeline.deliver();
    assert.equal((await requestRow(state, oldRequest))?.notified, true);
    assert.equal(
      (await noticeBody(state, oldRequest)) ?? "",
      "*Lantern Chapters* #1–3 is ready in Komga. All 3 issues are there.",
    );
    assert.equal(await searchPhase(state, oldRequest), "complete");
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 1);

    const chapterTwoId = ordered[1].id;
    await recordProgress(state, chapterTwoId, 2, false);
    const reading = await readingList(state, manga.id);
    assert.equal(reading.find((row) => row.unit === 2)?.position, 2);
    assert.equal(reading.filter((row) => row.completed === false).length, 1);
    assert.deepEqual((await titleRow(state, manga.id))?.units, [1, 2, 3, 4]);
    assert.deepEqual(
      (await readingOrderFor(state, manga.id)).map((row) => row.edition),
      ["c1", "c2", "c3", "c4"],
    );
  });
});

test("packed manga volume extras retain chapter reading progress and reading order", async (t) => {
  await withSchema(async (state) => {
    runtime(t, state, new Map<string, Buffer>());
    const title: Title = {
      id: "manga-packed",
      name: "Packed Chapters",
      year: 2023,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, title));
    const feed = new Releases(state);
    await feed.importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "v1",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 90,
            start: 1,
            end: 3,
            released: "2022-01-01",
          },
        ],
      },
    ]);
    const stored = await titleRow(state, title.id);
    assert.deepEqual(stored?.units, [1, 2, 3]);
    assert.deepEqual(stored?.firstVolume, [1, 2, 3]);
    assert.equal(stored?.volumesOnly, true);
    const parentId = "00000000-0000-4000-8000-000000000010";
    const child1 = "00000000-0000-4000-8000-000000000011";
    const child3 = "00000000-0000-4000-8000-000000000013";
    const unrelated = "00000000-0000-4000-8000-000000000014";
    const base = {
      title: title.id,
      season: 1,
      attempts: 0,
      bytes: 0,
      hash: null,
      filename: "virtual\\Library\\Manga\\Packed Chapters (2023)\\Packed Chapters (2023) v0001.cbz",
      report: { pages: 12, remote: "komga-packed" },
      last_error: null,
    };
    await insertAsset(state, {
      ...base,
      id: parentId,
      unit: 2,
      state: "available",
      covered_by: null,
    });
    await insertAsset(state, {
      ...base,
      id: child1,
      unit: 1,
      state: "available",
      covered_by: parentId,
    });
    await insertAsset(state, {
      ...base,
      id: child3,
      unit: 3,
      state: "available",
      covered_by: parentId,
    });
    await insertAsset(state, {
      ...base,
      id: unrelated,
      unit: 4,
      state: "available",
      covered_by: null,
    });
    await insertSource(state, {
      asset: parentId,
      hash: "f".repeat(64),
      source_name: "packed-v1.cbz",
      size_bytes: "1024",
      evidence: {},
      volume_number: 1,
      edition_id: "v1",
    });
    await insertFollow(state, {
      actor: "local",
      title: title.id,
      season: 1,
      enabled: false,
      requested: [2],
      downloaded: [1, 2, 3],
      watched: [],
    });
    const result = await recordProgress(state, child1, 4, false);
    assert.deepEqual(result, { id: child1, position: 4 });
    await recordProgress(state, child3, 0, true);
    const rows = await readingList(state, title.id);
    assert.equal(rows.length, 3);
    assert.equal(rows.find((row) => row.unit === 1)?.position, 4);
    assert.equal(rows.find((row) => row.unit === 1)?.installed_edition, "v1");
    assert.equal(rows.find((row) => row.unit === 1)?.upgrade_available, false);
    assert.equal(rows.find((row) => row.unit === 3)?.completed, true);
    assert.equal(rows.find((row) => row.unit === 2)?.position, null);
    assert.deepEqual((await followRow(state, "local", title.id, 1))?.watched, [3]);
    await assert.rejects(recordProgress(state, unrelated, 1, false), /NOT_AVAILABLE/);
  });
});

function animeGrant(
  unit: number,
  fixtures: Map<string, { bytes: Buffer; name: string; sidecar: string }>,
): Grant {
  const fixture = fixtures.get(String(unit));
  assert.ok(fixture);
  return manifest([
    {
      title: "anilist:70001",
      year: 2026,
      kind: "anime",
      season: 1,
      unit,
      issuer: "Synthetic Anime BD",
      name: `Starlit Buoy S01E${String(unit).padStart(2, "0")} 1080p BD`,
      authorized: true,
      bytes: fixture.bytes.length,
      sha256: digest(fixture.bytes),
      via: { type: "local", file: fixture.name },
      sidecar: fixture.sidecar,
      quality: 800,
    },
  ])[0];
}

test("synthetic anime season publishes ordered episodes, continues a missing episode and ignores duplicates", {
  timeout: 30000,
}, async (t) => {
  await withSchema(async (state) => {
    const files = new Map<string, Buffer>();
    const { storage, pipeline, komga, jellyfin } = runtime(t, state, files);
    const animeCalls: string[] = [];
    let nextEpisode = 5;
    const fakeHttp: typeof fetch = async (input, init) => {
      assert.equal(String(input), "https://graphql.anilist.co");
      const body = JSON.parse(String(init?.body)) as { query: string; variables: { ids?: number[] } };
      if (body.query.includes("media(id_in")) {
        animeCalls.push("episodes");
        assert.deepEqual(body.variables.ids, [70001]);
        return Response.json({
          data: {
            Page: {
              media: [
                {
                  id: 70001,
                  startDate: { year: 2026 },
                  format: "TV",
                  status: "RELEASING",
                  episodes: 12,
                  nextAiringEpisode: { episode: nextEpisode },
                },
              ],
            },
          },
        });
      }
      if (body.query.includes("media(search")) {
        animeCalls.push("search");
        return Response.json({
          data: {
            Page: {
              media: [
                {
                  id: 70001,
                  title: { romaji: "Starlit Buoy", english: "Starlit Buoy", native: null },
                  startDate: { year: 2026 },
                  format: "TV",
                  status: "RELEASING",
                  episodes: 12,
                  nextAiringEpisode: { episode: 5 },
                  relations: { edges: [{ relationType: "SEQUEL", node: { id: 70002 } }] },
                },
              ],
            },
          },
        });
      }
      throw Error("unexpected AniList query");
    };
    const feed = new Releases(state, fakeHttp);
    const requests = new Requests(state, () => new AnimeMetadata(fakeHttp), feed);
    let mid = 0;
    const ask = (text: string, messageId?: string) =>
      requests.handle("local", messageId ?? `anime-${++mid}`, text);

    const lookup = await ask("/lookup anime Starlit Buoy");
    assert.match(lookup.text, /Starlit Buoy \(2026, anime\) S1 #1–4/);
    const initial = await ask("yes");
    const firstRequest = initial.request;
    assert.ok(firstRequest);
    const titleId = "anilist:70001";
    assert.deepEqual((await titleRow(state, titleId))?.seasons, [{ total: 12, released: 4 }]);
    assert.deepEqual((await titleRow(state, titleId))?.related, [
      { id: "anilist:70002", type: "SEQUEL" },
    ]);
    assert.equal(animeCalls.filter((entry) => entry === "search").length, 1);
    assert.deepEqual((await requestRow(state, firstRequest))?.units, [1, 2, 3, 4]);
    assert.equal(await countRows(state, "searches"), 1);
    assert.deepEqual(
      (await assetsForTitle(state, titleId)).map((row) => [row.unit, row.state]),
      [
        [1, "needs_source"],
        [2, "needs_source"],
        [3, "needs_source"],
        [4, "needs_source"],
      ],
    );

    const repeat = await ask("Download Starlit Buoy episode 2");
    assert.match(repeat.text, /#2/);
    assert.match((await ask("yes")).text, /Already requested/);
    assert.equal(await countRows(state, "requests"), 1);
    assert.equal(await countRows(state, "searches"), 1);
    assert.equal(await countRows(state, "assets"), 4);

    const srt = (language: "en" | "es-419", unit: number) =>
      Buffer.from(
        "1\n00:00:01,000 --> 00:00:20,000\n" +
          (language === "en" ? "Synthetic English line " : "Synthetic Spanish line ") +
          unit +
          "\n\n2\n00:00:21,000 --> 00:00:59,000\n" +
          (language === "en" ? "Synthetic English end " : "Synthetic Spanish end ") +
          unit +
          "\n",
      );
    const episodeFiles = new Map<string, { bytes: Buffer; name: string; sidecar: string }>();
    for (const unit of [1, 2, 3, 4, 5]) {
      const bytes = Buffer.from(`synthetic anime episode ${unit} MKV payload`);
      const en = srt("en", unit);
      const es = srt("es-419", unit);
      const videoName = `anime-e${unit}-${digest(bytes).slice(0, 12)}.mkv`;
      const enName = `anime-e${unit}-en.srt`;
      const esName = `anime-e${unit}-es.srt`;
      const sidecar = `anime-e${unit}-proof.json`;
      files.set(join(storage.root, "Downloads", "Complete", videoName), bytes);
      files.set(join(storage.root, "Downloads", "Complete", enName), en);
      files.set(join(storage.root, "Downloads", "Complete", esName), es);
      files.set(
        join(storage.root, "Downloads", "Complete", sidecar),
        Buffer.from(
          JSON.stringify({
            verifiedFor: digest(bytes),
            tracks: [
              {
                name: enName,
                hash: digest(en),
                language: "en",
                full: true,
                forced: false,
                verifiedDriftMs: 0,
              },
              {
                name: esName,
                hash: digest(es),
                language: "es-419",
                full: true,
                forced: false,
                verifiedDriftMs: 0,
              },
            ],
          }),
        ),
      );
      episodeFiles.set(String(unit), { bytes, name: videoName, sidecar });
    }
    const grants = [1, 2, 3, 4, 5].map((unit) => animeGrant(unit, episodeFiles));
    const acquisition = new Acquisition(state, storage as unknown as Storage);
    const searches = new Searches(state, acquisition, undefined, async () => grants);
    await searches.run(firstRequest);
    const key = (
      await state.pool.query<{ key: string }>(
        "select key from discoveries where request=$1 order by priority,key limit 1",
        [firstRequest],
      )
    ).rows[0]?.key;
    assert.ok(key);
    assert.equal(await searchPhase(state, firstRequest), "review");
    assert.match((await ask(`/trust ${firstRequest} ${key.slice(0, 12)}`)).text, /Trusted/);
    await ask(`/acquire ${firstRequest}`);
    for (let step = 0; step < 8; step++) {
      await makeDue(state, firstRequest);
      await searches.run(firstRequest);
    }
    assert.deepEqual(
      (await assetsForTitle(state, titleId)).map((row) => [row.unit, row.state]),
      [
        [1, "queued"],
        [2, "queued"],
        [3, "queued"],
        [4, "queued"],
      ],
    );
    assert.equal(await countRows(state, "sources"), 4);
    assert.equal(await countRows(state, "acquisition_steps"), 4);

    const sortedAssets = () => assetsForTitle(state, titleId);
    for (const asset of await sortedAssets()) {
      await pipeline.process(asset.id);
      const row = await assetById(state, asset.id);
      const animeTitle = await titleRow(state, titleId);
      assert.ok(row);
      assert.ok(animeTitle);
      const path = videoPath(animeTitle, 1, asset.unit);
      const expected = join(await storage.dir(path.parts), `${path.stem}.mkv`);
      assert.equal(row.state, "available");
      assert.equal(row.filename, expected);
      assert.equal(row.report?.remote, `jellyfin-${path.stem}.mkv`);
      assert.equal(row.report?.ready, true);
      assert.deepEqual(row.report?.audio, [
        { language: "jpn", codec: "aac", delivery: "no verified Atmos" },
      ]);
      for (const tag of ["en", "es-419"]) {
        const subtitle = join(await storage.dir(path.parts), `${path.stem}.${tag}.srt`);
        const publishedSubtitle = storage.files.get(subtitle);
        assert.ok(publishedSubtitle);
        assert.equal(digest(publishedSubtitle), digest(srt(tag as "en" | "es-419", asset.unit)));
      }
    }
    assert.equal(jellyfin.refresh, 4);
    await pipeline.deliver();
    assert.equal((await requestRow(state, firstRequest))?.notified, true);
    assert.equal((await noticeBody(state, firstRequest)) ?? "", "*Starlit Buoy* is ready in Jellyfin.");
    assert.equal(await searchPhase(state, firstRequest), "complete");
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 1);

    const duplicateEpisode = await ask("Download Starlit Buoy episode 2");
    assert.match(duplicateEpisode.text, /#2/);
    assert.match((await ask("yes")).text, /Already requested/);
    assert.equal(await countRows(state, "requests"), 1);
    assert.equal(await countRows(state, "searches"), 1);

    const monitorOffer = await ask("continue");
    assert.match(monitorOffer.text, /\+ monitor/);
    assert.match((await ask("yes")).text, /Monitoring enabled/);
    const follow = await followRow(state, "local", titleId, 1);
    assert.equal(follow?.enabled, true);
    assert.deepEqual(follow?.requested, [1, 2, 3, 4]);
    assert.equal(await countRows(state, "requests"), 1);
    assert.equal(await countRows(state, "searches"), 1);

    nextEpisode = 6;
    const callsBefore = animeCalls.filter((entry) => entry === "episodes").length;
    await feed.checkAnime();
    assert.equal(animeCalls.filter((entry) => entry === "episodes").length, callsBefore + 1);
    assert.deepEqual((await titleRow(state, titleId))?.seasons, [{ total: 12, released: 5 }]);
    await feed.checkAnime();
    assert.equal(animeCalls.filter((entry) => entry === "episodes").length, callsBefore + 1);

    await state.pool.query(
      "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1 and season=1",
      [titleId],
    );
    assert.equal(await requests.reconcile(), 1);
    assert.equal(await countRows(state, "requests"), 2);
    const secondRequest = (
      await state.pool.query<{ id: string; units: number[] }>(
        "select id,units from requests where title=$1 and id<>$2",
        [titleId, firstRequest],
      )
    ).rows[0];
    assert.ok(secondRequest);
    assert.deepEqual(secondRequest.units, [5]);
    assert.equal((await assetForUnit(state, titleId, 1, 5))?.state, "needs_source");
    assert.equal(await countRows(state, "sources"), 4);
    assert.equal(await countRows(state, "notices"), 1);
    assert.equal(await requests.reconcile(), 0);
    await state.pool.query(
      "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1 and season=1",
      [titleId],
    );
    await requests.reconcile();
    assert.equal(await countRows(state, "requests"), 2);
    assert.equal(await countRows(state, "searches"), 2);
    assert.deepEqual(
      (await assetsForTitle(state, titleId)).map((row) => [row.unit, row.state]),
      [
        [1, "available"],
        [2, "available"],
        [3, "available"],
        [4, "available"],
        [5, "needs_source"],
      ],
    );
    assert.deepEqual((await followRow(state, "local", titleId, 1))?.requested, [1, 2, 3, 4, 5]);

    await ask(`/acquire ${secondRequest.id}`);
    for (let step = 0; step < 4; step++) {
      await makeDue(state, secondRequest.id);
      await searches.run(secondRequest.id);
    }
    assert.equal((await assetForUnit(state, titleId, 1, 5))?.state, "queued");
    assert.equal(await countRows(state, "sources"), 5);
    assert.equal(await countRows(state, "acquisition_steps"), 5);
    const fifth = await assetForUnit(state, titleId, 1, 5);
    const fifthTitle = await titleRow(state, titleId);
    assert.ok(fifth);
    assert.ok(fifthTitle);
    await pipeline.process(fifth.id);
    const fifthRow = await assetById(state, fifth.id);
    assert.ok(fifthRow);
    const fifthPath = videoPath(fifthTitle, 1, 5);
    assert.equal(fifthRow.state, "available");
    assert.equal(fifthRow.filename, join(await storage.dir(fifthPath.parts), `${fifthPath.stem}.mkv`));
    assert.equal(fifthRow.filename?.endsWith("S01E05.mkv"), true);
    assert.equal(jellyfin.refresh, 5);
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 2);
    assert.equal(
      (await noticeBody(state, secondRequest.id)) ?? "",
      "*Starlit Buoy* is ready in Jellyfin.",
    );
    assert.equal(await searchPhase(state, secondRequest.id), "complete");
    assert.equal((await requestRow(state, firstRequest))?.notified, true);
    await pipeline.process(fifth.id);
    assert.equal(storage.large.filter((entry) => entry.name.endsWith(".mkv")).length, 5);
    const publishedVideos = storage.large
      .filter((entry) => entry.name.endsWith(".mkv"))
      .map((entry) => entry.path);
    assert.deepEqual(
      publishedVideos,
      [1, 2, 3, 4, 5].map((unit) => {
        assert.ok(fifthTitle);
        const path = videoPath(fifthTitle, 1, unit);
        return join("virtual", ...path.parts, `${path.stem}.mkv`);
      }),
    );
    assert.ok(publishedVideos.every((path) => path.includes(join("Library", "Anime Shows"))));
    assert.equal(komga.scans.length, 0);
  });
});

test("partial manga readiness notifies new readable coverage once, lists gaps and never completes early", async (t) => {
  await withSchema(async (state) => {
    const { storage, pipeline } = runtime(t, state, new Map<string, Buffer>());
    const manga: Title = {
      id: "manga-partial",
      name: "Partial Lanterns",
      year: 2024,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, manga));
    const requestId = "00000000-0000-4000-8000-000000000101";
    await insertRequest(state, {
      id: requestId,
      actor: "telegram:reader",
      title: manga.id,
      season: 1,
      units: [1, 2, 3],
    });
    const addAsset = async (unit: number, assetState: string) => {
      const id = crypto.randomUUID();
      const hash = digest(Buffer.from(`partial:${unit}`));
      await insertAsset(state, {
        id,
        title: manga.id,
        season: 1,
        unit,
        state: assetState,
        hash: assetState === "available" ? hash : null,
      });
      if (assetState === "available")
        await insertSource(state, {
          asset: id,
          hash,
          source_name: "t",
          size_bytes: "1",
          evidence: {},
          volume_number: null,
          edition_id: null,
        });
    };
    await addAsset(1, "available");
    await addAsset(2, "needs_source");
    await addAsset(3, "needs_source");
    const sent: { actor: string; text: string; id: string }[] = [];
    const notify: Notify = async (actor, text, id) => {
      sent.push({ actor, text, id });
    };
    (pipeline as unknown as { notify?: Notify }).notify = notify;

    await pipeline.deliver();
    assert.equal(sent.length, 0, "Telegram notices are queued in the durable outbox");
    const outbox = () => outboxRows(state);
    const firstOutbox = await outbox();
    assert.equal(firstOutbox.length, 1);
    assert.equal(firstOutbox[0].actor, "telegram:reader");
    assert.equal(
      firstOutbox[0].body,
      "Partial Lanterns (2024) partially available · new 1 · readable 1 · gaps 2, 3",
    );
    assert.equal((await requestRow(state, requestId))?.notified, false);
    assert.equal(await searchPhase(state, requestId), undefined);
    const partialEvent = await state.pool.query("select 1 from events where trace=$1 and code=$2", [
      requestId,
      "PARTIAL_NOTIFIED:1",
    ]);
    assert.ok(partialEvent.rowCount);

    await pipeline.deliver();
    await pipeline.deliver();
    assert.equal((await outbox()).length, 1);

    const restarted = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
      state,
      storage: storage as unknown as Storage,
      library: pipeline.library,
      notify,
      queue: pipeline.queue,
    });
    await restarted.deliver();
    assert.equal((await outbox()).length, 1);

    const second = await assetForUnit(state, manga.id, 1, 2);
    assert.ok(second);
    const secondHash = digest(Buffer.from("partial:2"));
    await state.pool.query("update assets set state='available',hash=$2 where id=$1", [
      second.id,
      secondHash,
    ]);
    await insertSource(state, {
      asset: second.id,
      hash: secondHash,
      source_name: "t",
      size_bytes: "1",
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
    await restarted.deliver();
    const secondOutbox = await outbox();
    assert.equal(secondOutbox.length, 2);
    assert.equal(
      secondOutbox[1].body,
      "Partial Lanterns (2024) partially available · new 2 · readable 1, 2 · gaps 3",
    );
    assert.equal((await requestRow(state, requestId))?.notified, false);
    await restarted.deliver();
    assert.equal((await outbox()).length, 2);

    const third = await assetForUnit(state, manga.id, 1, 3);
    assert.ok(third);
    const thirdHash = digest(Buffer.from("partial:3"));
    await state.pool.query("update assets set state='available',hash=$2 where id=$1", [
      third.id,
      thirdHash,
    ]);
    await insertSource(state, {
      asset: third.id,
      hash: thirdHash,
      source_name: "t",
      size_bytes: "1",
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
    await pipeline.deliver();
    assert.equal((await outbox()).length, 2);
    assert.equal((await requestRow(state, requestId))?.notified, true);
  });
});

test("deliver skips unconfigured Telegram without losing notices and verifies outside transactions", async (t) => {
  await withSchema(async (state) => {
    const { storage, pipeline } = runtime(t, state, new Map<string, Buffer>());
    const manga: Title = {
      id: "manga-notify",
      name: "Notify Lanterns",
      year: 2024,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, manga));
    const requestId = "00000000-0000-4000-8000-000000000102";
    await insertRequest(state, {
      id: requestId,
      actor: "telegram:reader",
      title: manga.id,
      season: 1,
      units: [1],
    });
    const notifyAsset = crypto.randomUUID();
    const notifyHash = digest(Buffer.from("notify:1"));
    await insertAsset(state, {
      id: notifyAsset,
      title: manga.id,
      season: 1,
      unit: 1,
      state: "available",
      hash: notifyHash,
    });
    await insertSource(state, {
      asset: notifyAsset,
      hash: notifyHash,
      source_name: "t",
      size_bytes: "1",
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
    let verifyCalls = 0;
    let inTx = 0;
    const originalTx = state.tx.bind(state);
    state.tx = async <T>(fn: (db: PoolClient) => Promise<T>): Promise<T> => {
      inTx++;
      try {
        return await originalTx(fn);
      } finally {
        inTx--;
      }
    };
    const originalVerify = storage.verify.bind(storage);
    storage.verify = async () => {
      assert.equal(inTx, 0, "verification must run outside a transaction");
      verifyCalls++;
      return originalVerify();
    };

    await pipeline.deliver("all");
    assert.equal(verifyCalls, 0, "no token skips Telegram verification");
    assert.equal(await countRows(state, "telegram_outbox"), 0);
    assert.equal((await requestRow(state, requestId))?.notified, false);

    (pipeline as unknown as { notify?: Notify }).notify = async () => {
      throw Error("DIRECT_SEND");
    };
    await pipeline.deliver("all");
    assert.equal(verifyCalls, 1);
    assert.equal(await countRows(state, "telegram_outbox"), 0);
    assert.equal((await requestRow(state, requestId))?.notified, true);
    await pipeline.deliver("all");
    assert.equal(verifyCalls, 1, "queued notice is not re-verified");
    assert.equal(await countRows(state, "telegram_outbox"), 0);
  });
});

test("deliver requires verified evidence and no active work before completing", async (t) => {
  await withSchema(async (state) => {
    const { pipeline } = runtime(t, state, new Map<string, Buffer>());
    const title = async (id: string, kind: Title["kind"]) => {
      const value: Title = { id, name: id, year: 2024, kind, aliases: [] };
      await state.tx((client) => state.put(client, value));
      return value;
    };
    const request = (id: string, value: Title, units: number[]) =>
      insertRequest(state, { id, actor: "local", title: value.id, season: 1, units });
    const asset = (
      id: string,
      value: Title,
      unit: number,
      hash: string | null,
      covered = null as string | null,
    ) =>
      insertAsset(state, {
        id,
        title: value.id,
        season: 1,
        unit,
        state: "available",
        hash,
        covered_by: covered,
      });
    const source = (id: string, hash: string) =>
      insertSource(state, {
        asset: id,
        hash,
        source_name: "t",
        size_bytes: "1",
        evidence: {},
        volume_number: null,
        edition_id: null,
      });
    const comic = await title("comic-unverified", "comic");
    const manga = await title("manga-unverified", "manga");
    const stepTitle = await title("manga-step-unverified", "manga");
    const postTitle = await title("manga-post-unverified", "manga");
    const coveredTitle = await title("comic-covered-unverified", "comic");
    const comicReq = crypto.randomUUID();
    const noHashReq = crypto.randomUUID();
    const coveredReq = crypto.randomUUID();
    const stepReq = crypto.randomUUID();
    const postReq = crypto.randomUUID();
    await request(comicReq, comic, [1]);
    await asset(crypto.randomUUID(), comic, 1, "a".repeat(64));
    await request(noHashReq, manga, [1]);
    await asset(crypto.randomUUID(), manga, 1, null);
    await request(coveredReq, coveredTitle, [2]);
    const parent = crypto.randomUUID();
    await asset(parent, coveredTitle, 1, "b".repeat(64));
    await asset(crypto.randomUUID(), coveredTitle, 2, null, parent);
    await request(stepReq, stepTitle, [1]);
    const stepAsset = crypto.randomUUID();
    await asset(stepAsset, stepTitle, 1, "c".repeat(64));
    await source(stepAsset, "c".repeat(64));
    await insertSearch(state, stepReq);
    await insertDiscovery(state, stepReq, "k");
    await insertStep(state, {
      asset: stepAsset,
      request: stepReq,
      key: "k",
      state: "downloading",
      progress: 0,
      revision: 0,
      failures: 0,
    });
    await request(postReq, postTitle, [1]);
    const postAsset = crypto.randomUUID();
    await asset(postAsset, postTitle, 1, "d".repeat(64));
    await source(postAsset, "d".repeat(64));
    await insertSearch(state, postReq);
    await insertDiscovery(state, postReq, "pt");
    await insertPostTransfer(state, {
      asset: postAsset,
      request: postReq,
      key: "pt",
      revision: 0,
      state: "working",
    });
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 0);
    assert.equal(await countRows(state, "requests", "notified"), 0);
    await state.pool.query("update acquisition_steps set state='bound' where asset=$1", [stepAsset]);
    await state.pool.query("update post_transfers set state='handed' where request=$1", [postReq]);
    const comicAsset = (await assetsForTitle(state, comic.id))[0];
    assert.ok(comicAsset);
    await source(comicAsset.id, "a".repeat(64));
    await source(parent, "b".repeat(64));
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 4);
    assert.equal((await requestRow(state, noHashReq))?.notified, false);
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 4);
  });
});

test("deliver completes verified film, TV, anime, comic, manga and covered searches once", async (t) => {
  await withSchema(async (state) => {
    const files = new Map<string, Buffer>();
    const { storage, pipeline } = runtime(t, state, files);
    const title = async (id: string, kind: Title["kind"]) => {
      const value: Title = { id, name: id, year: 2024, kind, aliases: [] };
      await state.tx((client) => state.put(client, value));
      return value;
    };
    const add = async (value: Title, unit: number, kind: "video" | "book", requested = true) => {
      const id = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      let hash: string;
      let filename: string | null = null;
      let evidence: Record<string, unknown> = {};
      if (kind === "video") {
        const path = videoPath(value, 1, unit);
        const dir = await storage.dir(path.parts);
        filename = join(dir, `${path.stem}.mkv`);
        hash = digest(Buffer.from(`video:${value.id}:${unit}`));
        const srt = Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nVerified\n");
        files.set(join(dir, `${path.stem}.en.srt`), srt);
        evidence = {
          verifiedFor: hash,
          tracks: [
            {
              name: "en.srt",
              hash: digest(srt),
              language: "en",
              full: true,
              forced: false,
              verifiedDriftMs: 0,
            },
          ],
        };
      } else {
        hash = digest(Buffer.from(`book:${value.id}:${unit}`));
      }
      await insertAsset(state, {
        id,
        title: value.id,
        season: 1,
        unit,
        state: "available",
        hash,
        filename,
        report: null,
        changed: new Date("2020-01-01T00:00:00.000Z"),
        covered_by: null,
      });
      await insertSource(state, {
        asset: id,
        hash,
        source_name: "verified",
        size_bytes: "1",
        evidence,
        volume_number: null,
        edition_id: null,
      });
      if (requested)
        await insertRequest(state, {
          id: requestId,
          actor: "local",
          title: value.id,
          season: 1,
          units: [unit],
        });
      return { id, requestId, hash };
    };
    const film = await title("film-verified", "movie");
    const tv = await title("tv-verified", "tv");
    const anime = await title("anime-verified", "anime");
    const comic = await title("comic-verified", "comic");
    const manga = await title("manga-verified", "manga");
    const collection = await title("covered-verified", "comic");
    const filmAdded = await add(film, 1, "video");
    await insertSearch(state, filmAdded.requestId);
    await state.pool.query("insert into search_alerts(request,body,due) values($1,$2,now())", [
      filmAdded.requestId,
      `${filmAdded.requestId.slice(0, 8)} · Library verified`,
    ]);
    await add(tv, 1, "video");
    await add(anime, 1, "video");
    await add(comic, 1, "book");
    await add(manga, 1, "book");
    const parent = await add(collection, 1, "book", false);
    const childId = crypto.randomUUID();
    const childReq = crypto.randomUUID();
    await insertAsset(state, {
      id: childId,
      title: collection.id,
      season: 1,
      unit: 2,
      state: "available",
      hash: null,
      covered_by: parent.id,
    });
    await insertRequest(state, {
      id: childReq,
      actor: "local",
      title: collection.id,
      season: 1,
      units: [2],
    });
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 6);
    assert.equal(await countRows(state, "requests", "not notified"), 0);
    assert.match((await noticeBody(state, childReq)) ?? "", /ready/);
    assert.equal(
      (await noticeBody(state, filmAdded.requestId)) ?? "",
      "*film-verified* is ready in Jellyfin.",
    );
    const alert = (
      await state.pool.query<{ sent: Date | null }>("select sent from search_alerts where request=$1", [
        filmAdded.requestId,
      ])
    ).rows[0];
    assert.ok(alert?.sent, "old pending COMPLETE alert is suppressed");
    await pipeline.deliver();
    assert.equal(await countRows(state, "notices"), 6);
  });
});

test("temporary library scan failures keep retrying instead of holding", {
  timeout: 30000,
}, async (t) => {
  await withSchema(async (state) => {
    const files = new Map<string, Buffer>();
    const { storage, pipeline } = runtime(t, state, files);
    const title: Title = {
      id: "manga-temporary-scan",
      name: "Temporary Scan",
      year: 2024,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, title));
    const book = await generateBook(
      { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
      1,
    );
    const name = "temporary-scan-c001.cbz";
    files.set(join(storage.root, "Downloads", "Complete", name), book);
    const id = "00000000-0000-4000-8000-000000000099";
    await insertAsset(state, {
      id,
      title: title.id,
      season: 1,
      unit: 1,
      state: "queued",
      hash: null,
      filename: null,
      report: null,
      covered_by: null,
    });
    await insertSource(state, {
      asset: id,
      hash: digest(book),
      source_name: name,
      size_bytes: String(book.length),
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
    pipeline.library.verify = async () => {
      throw Error("SCAN_PENDING");
    };
    for (let i = 0; i < 4; i++) {
      const asset = await assetById(state, id);
      assert.ok(asset);
      const reset = await state.pool.query(
        "update assets set state='queued',retry_at=now() where id=$1",
        [id],
      );
      assert.equal(reset.rowCount, 1);
      await assert.rejects(pipeline.process(id), /SCAN_PENDING/);
    }
    const asset = await assetById(state, id);
    assert.ok(asset);
    assert.equal(asset.last_error, "SCAN_PENDING");
    assert.equal(asset.state, "retry");
  });
});

test("temporary library failures use growing capped durable delays, survive restart and do not rehash published files", {
  timeout: 30000,
}, async (t) => {
  await withSchema(async (state) => {
    const files = new Map<string, Buffer>();
    const { storage, pipeline, reads } = runtime(t, state, files);
    const title: Title = {
      id: "manga-temporary-retry",
      name: "Temporary Retry",
      year: 2024,
      kind: "manga",
      aliases: [],
    };
    await state.tx((client) => state.put(client, title));
    const book = await generateBook(
      { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
      1,
    );
    const path = bookPath(title, 1);
    const filename = join(storage.root, ...path.parts, path.name);
    files.set(filename, book);
    const id = "00000000-0000-4000-8000-000000000098";
    const hash = digest(book);
    await insertAsset(state, {
      id,
      title: title.id,
      season: 1,
      unit: 1,
      state: "published",
      attempts: 0,
      bytes: book.length,
      hash,
      filename,
      report: { pages: 1, language: "en" },
      covered_by: null,
    });
    await insertSource(state, {
      asset: id,
      hash,
      source_name: "temporary-retry-c001.cbz",
      size_bytes: String(book.length),
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
    pipeline.library.verify = async () => {
      throw Error("SCAN_PENDING");
    };
    const delays = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 640_000];
    for (let i = 0; i < delays.length; i++) {
      await assert.rejects(pipeline.process(id), /SCAN_PENDING/);
      const asset = await assetById(state, id);
      assert.ok(asset);
      assert.equal(asset.state, "retry");
      assert.equal(asset.last_error, "SCAN_PENDING");
      assert.equal(asset.attempts, i + 1);
      assert.equal(asset.retry_at.getTime() - asset.changed.getTime(), delays[i]);
      assert.equal(reads.calls, 1, "published file is hashed once and reused");
      if (i < delays.length - 1) {
        const due = await state.pool.query("update assets set retry_at=now() where id=$1", [id]);
        assert.equal(due.rowCount, 1);
      }
    }
    const restarted = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
      state,
      storage: storage as unknown as Storage,
      library: pipeline.library,
      notify: undefined,
      queue: pipeline.queue,
    });
    const before = await assetById(state, id);
    assert.ok(before);
    const future = (
      await state.pool.query<{ due: boolean }>(
        "select retry_at > now() as due from assets where id=$1",
        [id],
      )
    ).rows[0];
    assert.equal(future?.due, true, "not due before durable retry time");
    await restarted.process(id);
    assert.equal((await assetById(state, id))?.attempts, before.attempts);
    const due = await state.pool.query("update assets set retry_at=now() where id=$1", [id]);
    assert.equal(due.rowCount, 1);
    await assert.rejects(restarted.process(id), /SCAN_PENDING/);
    const after = await assetById(state, id);
    assert.ok(after);
    assert.equal(after.attempts, before.attempts + 1);
    assert.equal(after.retry_at.getTime() - after.changed.getTime(), 640_000);
    assert.equal(reads.calls, 1, "restart still reuses the verified hash");
  });
});
