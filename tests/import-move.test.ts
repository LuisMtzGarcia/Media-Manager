import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, type State } from "../packages/core/state";
import {
  Storage,
  capacity,
  type MoveIntent,
  type MoveJournal,
} from "../packages/core/storage";
import { admitDownload, correctDownloadSize } from "../packages/core/space";

class MemoryJournal implements MoveJournal {
  rows = new Map<
    string,
    {
      id: string;
      asset?: string;
      source: string;
      target: string;
      bytes: number;
      hash: string;
      state: string;
      error?: string;
      leftover?: string;
    }
  >();
  seq = 0;
  failBegin = false;
  failFinish = false;
  discard = true;
  async begin(intent: MoveIntent) {
    if (this.failBegin) throw Error("JOURNAL_DOWN");
    let row = [...this.rows.values()].find(
      (item) => item.source === intent.source && item.target === intent.target,
    );
    if (!row) {
      row = { id: "move-" + ++this.seq, ...intent, state: "intent" };
      this.rows.set(row.id, row);
    } else {
      row.state = "intent";
      row.error = undefined;
    }
    return { id: row.id, state: row.state };
  }
  async finish(id: string, target: string, leftoverSource?: string) {
    if (this.failFinish) throw Error("COMMIT_DOWN");
    const row = this.rows.get(id);
    if (row) {
      row.state = "done";
      row.target = target;
      row.leftover = leftoverSource;
    }
  }
  async hold(id: string, code: string) {
    const row = this.rows.get(id);
    if (row) {
      row.state = "held";
      row.error = code;
    }
  }
  async discardSource() {
    return this.discard;
  }
}

async function tempStorage(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mm-import-move-")));
  const storage = new Storage(root);
  storage.verify = async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 });
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
    source,
    target,
  ) => {
    await rename(source, target);
  };
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, storage };
}

async function totalBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await totalBytes(path);
    else if (entry.isFile()) total += (await stat(path)).size;
  }
  return total;
}

test("peak disk use stays at one copy plus small overhead for a same-volume move", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.alloc(4 * 1024 * 1024, 7);
  const hash = digest(data);
  const sourceDir = join(root, "Downloads", "Incomplete", "Feature");
  await mkdir(sourceDir, { recursive: true });
  const source = join(sourceDir, "movie.mkv");
  await writeFile(source, data);
  const journal = new MemoryJournal();
  let peak = 0;
  const originalMove = (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move;
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
    from,
    to,
  ) => {
    peak = Math.max(peak, await totalBytes(root));
    await originalMove(from, to);
    peak = Math.max(peak, await totalBytes(root));
  };
  const target = await storage.moveFileTo(
    ["Library", "Movies", "Synthetic Feature (2021)"],
    "Synthetic Feature (2021).mkv",
    source,
    data.length,
    hash,
    { journal, asset: "00000000-0000-4000-8000-000000000001" },
  );
  assert.equal(await totalBytes(root), data.length);
  assert.ok(peak <= data.length + 4096, "peak disk use is one copy plus small overhead");
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal([...journal.rows.values()][0].state, "done");
  assert.equal([...journal.rows.values()][0].bytes, data.length);
  assert.equal([...journal.rows.values()][0].hash, hash);
});

test("crash before intent leaves the source untouched and no rename", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for crash before intent");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  const target = join(root, "Library", "Movies", "movie.mkv");
  const journal = new MemoryJournal();
  journal.failBegin = true;
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash, { journal }),
    /JOURNAL_DOWN/,
  );
  assert.deepEqual(await readFile(source), data);
  await assert.rejects(stat(target), /ENOENT/);
  assert.equal(journal.rows.size, 0);
});

test("crash after intent continues the move on restart", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for crash after intent");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  const journal = new MemoryJournal();
  const originalMove = (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move;
  let fail = true;
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
    from,
    to,
  ) => {
    if (fail) throw Error("POWER_CUT");
    await originalMove(from, to);
  };
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash, { journal }),
    /POWER_CUT/,
  );
  fail = false;
  assert.deepEqual(await readFile(source), data);
  await assert.rejects(stat(target), /ENOENT/);
  const row = [...journal.rows.values()][0];
  assert.equal(row.state, "intent");
  assert.equal(row.source, source);
  assert.equal(row.target, target);
  assert.equal(row.bytes, data.length);
  assert.equal(row.hash, hash);
  await storage.moveVerified(source, target, data.length, hash, { journal });
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal([...journal.rows.values()][0].state, "done");
});

test("crash after rename before commit finishes from the verified target on restart", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for crash after rename");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  const journal = new MemoryJournal();
  journal.failFinish = true;
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash, { journal }),
    /COMMIT_DOWN/,
  );
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal([...journal.rows.values()][0].state, "intent");
  journal.failFinish = false;
  await storage.moveVerified(source, target, data.length, hash, { journal });
  assert.deepEqual(await readFile(target), data);
  assert.equal([...journal.rows.values()][0].state, "done");
});

test("both existing files finish when target matches, remove only safe staging leftovers, and hold differing content", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for both and neither");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  await writeFile(source, data);
  await writeFile(target, data);
  const journal = new MemoryJournal();
  assert.equal(
    await storage.moveVerified(source, target, data.length, hash, { journal }),
    target,
  );
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal([...journal.rows.values()][0].state, "done");
  assert.equal([...journal.rows.values()][0].leftover, undefined);

  // A referenced or non-staging source is left in place and recorded.
  await writeFile(source, data);
  const keep = new MemoryJournal();
  keep.discard = false;
  assert.equal(
    await storage.moveVerified(source, target, data.length, hash, { journal: keep }),
    target,
  );
  assert.deepEqual(await readFile(source), data);
  assert.equal([...keep.rows.values()][0].leftover, source);

  // Differing target content holds and deletes nothing.
  await writeFile(target, Buffer.from("different target bytes"));
  const conflict = new MemoryJournal();
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash, { journal: conflict }),
    /MOVE_TARGET_MISMATCH/,
  );
  assert.deepEqual(await readFile(source), data);
  assert.deepEqual(await readFile(target), Buffer.from("different target bytes"));
  assert.equal([...conflict.rows.values()][0].state, "held");

  await rm(source);
  await rm(target);
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash),
    /MOVE_MISSING/,
  );
});

test("case-only path differences on a case-insensitive drive keep one file", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for case-only name");
  const hash = digest(data);
  const dir = join(root, "Library", "Movies");
  await mkdir(dir, { recursive: true });
  const actual = join(dir, "movie.mkv");
  await writeFile(actual, data);
  const journal = new MemoryJournal();
  const result = await storage.moveVerified(
    join(dir, "MOVIE.MKV"),
    join(dir, "Movie.MKV"),
    data.length,
    hash,
    { journal },
  );
  assert.equal(result, join(dir, "Movie.MKV"));
  assert.deepEqual(await readFile(actual), data);
  assert.equal((await readdir(dir)).length, 1, "no duplicate or lost file");
  assert.equal([...journal.rows.values()][0].state, "done");
});

test("offline volume refuses the move before touching files or holding the intent", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for offline move");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  storage.verify = async () => {
    throw Error("VOLUME_OFFLINE");
  };
  const journal = new MemoryJournal();
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash, { journal }),
    /VOLUME_OFFLINE/,
  );
  assert.deepEqual(await readFile(source), data);
  assert.equal(journal.rows.size, 0);
});

test("target exists with same or different content is handled without overwrite", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for target existence");
  const hash = digest(data);
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  await writeFile(target, data);
  const journal = new MemoryJournal();
  assert.equal(
    await storage.moveVerified(join(root, "Downloads", "Incomplete", "movie.mkv"), target, data.length, hash, {
      journal,
    }),
    target,
  );
  assert.deepEqual(await readFile(target), data);
  assert.equal([...journal.rows.values()][0].state, "done");
  const different = Buffer.from("different target bytes");
  await writeFile(target, different);
  await assert.rejects(
    storage.moveVerified(join(root, "Downloads", "Incomplete", "movie.mkv"), target, data.length, hash),
    /MOVE_TARGET_MISMATCH/,
  );
  assert.deepEqual(await readFile(target), different);
});

test("two racing workers move one file safely", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for racing workers");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  const journal = new MemoryJournal();
  const results = await Promise.all([
    storage.moveVerified(source, target, data.length, hash, { journal }),
    storage.moveVerified(source, target, data.length, hash, { journal }),
  ]);
  assert.deepEqual(results, [target, target]);
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal(journal.rows.size, 1);
  assert.equal([...journal.rows.values()][0].state, "done");
});

test("a worker that loses the race before verification finishes from the moved target", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for pre-move race");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  await writeFile(source, data);
  const journal = new MemoryJournal();
  const internal = storage as unknown as { statOrNull: (path: string) => Promise<unknown> };
  const originalStat = internal.statOrNull.bind(storage);
  let release: (() => void) | undefined;
  let reached!: () => void;
  const ready = new Promise<void>((resolve) => {
    reached = resolve;
  });
  internal.statOrNull = async (path: string) => {
    const result = await originalStat(path);
    if (path === target && result === null && !release) {
      await new Promise<void>((resolve) => {
        release = resolve;
        reached();
      });
    }
    return result;
  };
  const paused = storage.moveVerified(source, target, data.length, hash, { journal });
  await ready;
  assert.equal(await storage.moveVerified(source, target, data.length, hash, { journal }), target);
  release?.();
  assert.equal(await paused, target);
  assert.deepEqual(await readFile(target), data);
  await assert.rejects(stat(source), /ENOENT/);
  assert.equal(journal.rows.size, 1);
  assert.equal([...journal.rows.values()][0].state, "done");
});

test("cross-volume move fails closed without copying or deleting", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for cross volume");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await writeFile(source, data);
  await assert.rejects(
    storage.moveVerified(source, "Z:\\MediaManager\\Library\\Movies\\movie.mkv", data.length, hash),
    /CROSS_VOLUME/,
  );
  assert.deepEqual(await readFile(source), data);
});

test("download admission without a database checks needed bytes, reserve and plain message", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    const storage = {
      verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(
      admitDownload(storage, undefined, { bytes: 86 * 2 ** 30, kind: "movie" }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "LOW_SPACE");
        assert.match(error.message, /need .* free/i);
        assert.match(error.message, /need 106\.0 GB/);
        assert.match(error.message, /100\.0 GB free/);
        return true;
      },
    );
    process.env.MIN_FREE_GIB = "10";
    await admitDownload(storage, undefined, { bytes: 86 * 2 ** 30, kind: "movie" });
    const unknown = await admitDownload(storage, undefined, { kind: "comic" });
    assert.equal(unknown.limit, 90 * 2 ** 30);
    assert.equal(unknown.needed, 64 * 2 ** 20);
    const low = {
      verify: async () => ({ free: 10 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(admitDownload(low, undefined, { kind: "comic" }), /Not enough free space/);
    assert.throws(
      () => capacity(100, 86, 0, 20 * 2 ** 30),
      (error: Error & { code?: string }) => error.code === "LOW_SPACE",
    );
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});

function fakeAdmissionState(options: {
  currentChanged: Date;
  older: {
    asset: string;
    request?: string;
    total: number;
    bypasses?: number;
    kind?: string;
  }[];
}) {
  let admittedUpdates = 0;
  const state = {
    pool: { query: async () => ({ rows: [] }) },
    tx: async (
      fn: (db: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string) => {
          if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
          if (sql.includes("set admitted_at=null")) return { rows: [] };
          if (sql.includes("select a.asset,a.progress,a.reserved_bytes")) return { rows: [] };
          if (sql.includes("from acquisition_steps where asset=$1"))
            return {
              rows: [
                {
                  admitted_at: null,
                  changed: options.currentChanged,
                  progress: 0,
                  reserved_bytes: null,
                },
              ],
            };
          if (sql.includes("left join discoveries"))
            return {
              rows: options.older.map((row) => ({
                asset: row.asset,
                request: row.request,
                changed: new Date(options.currentChanged.getTime() - 60_000),
                progress: 0,
                admission_bypasses: row.bypasses ?? 0,
                total: row.total,
                kind: row.kind ?? "movie",
              })),
            };
          if (sql.includes("update acquisition_steps set admitted_at=now()")) {
            admittedUpdates++;
            return { rows: [] };
          }
          return { rows: [] };
        },
      }),
  } as unknown as State;
  return { state, admittedUpdates: () => admittedUpdates };
}

test("download fairness wait reports older queued transfer instead of low space", async () => {
  const previousFree = process.env.MIN_FREE_GIB;
  const previousBypasses = process.env.MM_ADMISSION_MAX_BYPASSES;
  try {
    process.env.MIN_FREE_GIB = "20";
    delete process.env.MM_ADMISSION_MAX_BYPASSES;
    const currentChanged = new Date("2026-12-31T13:00:00Z");
    const storage = {
      verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    const olderRequest = "c72c77fc-0000-4000-8000-000000000001";
    const queued = fakeAdmissionState({
      currentChanged,
      older: [{ asset: "older-asset", request: olderRequest, total: 50 * 2 ** 30 }],
    });
    await assert.rejects(
      admitDownload(storage, queued.state, {
        asset: "younger-asset",
        kind: "movie",
        bytes: 50 * 2 ** 30,
      }),
      (error: Error & {
        code?: string;
        reason?: string;
        older?: string;
        olderRequest?: string;
        olderBytes?: number;
        free?: number;
      }) => {
        assert.notEqual(error.code, "LOW_SPACE");
        assert.equal(error.code, "TRANSFER_BUSY");
        assert.equal(error.reason, "WAITING_FOR_OLDER");
        assert.equal(error.older, "older-asset");
        assert.equal(error.olderRequest, olderRequest);
        assert.equal(error.olderBytes, 50 * 2 ** 30);
        assert.equal(error.free, 100 * 2 ** 30);
        assert.match(error.message, /Waiting for older queued transfer c72c77fc/);
        assert.match(error.message, /50\.0 GB remaining/);
        assert.match(error.message, /free space 100\.0 GB/);
        assert.doesNotMatch(error.message, /Not enough free space/);
        return true;
      },
    );
    assert.equal(queued.admittedUpdates(), 0, "younger transfer was not admitted");
    const limited = fakeAdmissionState({
      currentChanged,
      older: [{ asset: "older-asset", request: "older-r2", total: 50 * 2 ** 30, bypasses: 3 }],
    });
    const tight = {
      verify: async () => ({ free: 40 * 2 ** 30, total: 80 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(
      admitDownload(tight, limited.state, {
        asset: "younger-asset",
        kind: "movie",
        bytes: 10 * 2 ** 30,
      }),
      (error: Error & { code?: string; reason?: string }) => {
        assert.equal(error.code, "TRANSFER_BUSY");
        assert.equal(error.reason, "WAITING_FOR_OLDER");
        assert.match(error.message, /Waiting for older queued transfer older-r2/);
        assert.match(error.message, /free space 40\.0 GB/);
        assert.doesNotMatch(error.message, /Not enough free space/);
        return true;
      },
    );
    assert.equal(limited.admittedUpdates(), 0, "bypass-capped younger transfer was not admitted");
    const empty = fakeAdmissionState({ currentChanged, older: [] });
    const tooSmall = {
      verify: async () => ({ free: 25 * 2 ** 30, total: 50 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(
      admitDownload(tooSmall, empty.state, {
        asset: "younger-asset",
        kind: "movie",
        bytes: 10 * 2 ** 30,
      }),
      (error: Error & { code?: string; reason?: string }) => {
        assert.equal(error.code, "LOW_SPACE");
        assert.equal(error.reason, undefined);
        assert.match(error.message, /Not enough free space/);
        assert.match(error.message, /need 30\.0 GB/);
        assert.match(error.message, /25\.0 GB free/);
        return true;
      },
    );
  } finally {
    if (previousFree === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previousFree;
    if (previousBypasses === undefined) delete process.env.MM_ADMISSION_MAX_BYPASSES;
    else process.env.MM_ADMISSION_MAX_BYPASSES = previousBypasses;
  }
});

test("failed space or database queries refuse instead of returning zero needed", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    const storage = {
      verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    const broken = {
      pool: { query: async () => { throw Error("DB_DOWN"); } },
      tx: async () => { throw Error("DB_DOWN"); },
    } as unknown as State;
    await assert.rejects(
      admitDownload(storage, broken, { asset: "asset-1", bytes: 10, kind: "movie" }),
      (error: Error & { code?: string }) => error.code === "LOW_SPACE",
    );
    await assert.rejects(
      correctDownloadSize(storage, broken, "asset-1", 10),
      (error: Error & { code?: string }) => error.code === "LOW_SPACE",
    );
    const offline = {
      verify: async () => { throw Error("VOLUME_OFFLINE"); },
    } as unknown as Storage;
    await assert.rejects(
      admitDownload(offline, undefined, { bytes: 10, kind: "movie" }),
      /VOLUME_OFFLINE/,
    );
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});
