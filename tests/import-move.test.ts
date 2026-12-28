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
import { ensureDownloadSpace, unknownDownloadLimit } from "../packages/core/space";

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
    }
  >();
  seq = 0;
  failBegin = false;
  failFinish = false;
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
  async finish(id: string, target: string) {
    if (this.failFinish) throw Error("COMMIT_DOWN");
    const row = this.rows.get(id);
    if (row) {
      row.state = "done";
      row.target = target;
    }
  }
  async hold(id: string, code: string) {
    const row = this.rows.get(id);
    if (row) {
      row.state = "held";
      row.error = code;
    }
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

test("both or neither files hold with a clear reason and delete nothing", async (t) => {
  const { root, storage } = await tempStorage(t);
  const data = Buffer.from("synthetic film bytes for both and neither");
  const hash = digest(data);
  const source = join(root, "Downloads", "Incomplete", "movie.mkv");
  const target = join(root, "Library", "Movies", "movie.mkv");
  await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
  await mkdir(join(root, "Library", "Movies"), { recursive: true });
  await writeFile(source, data);
  await writeFile(target, data);
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash),
    /MOVE_BOTH_EXIST/,
  );
  assert.deepEqual(await readFile(source), data);
  assert.deepEqual(await readFile(target), data);
  await rm(source);
  await rm(target);
  await assert.rejects(
    storage.moveVerified(source, target, data.length, hash),
    /MOVE_MISSING/,
  );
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

function fakeSpaceState(rows: { progress?: number; total?: string }[]) {
  return {
    pool: {
      query: async (sql: string) => {
        if (sql.includes("from acquisition_steps")) return { rows };
        throw Error("UNEXPECTED_SQL");
      },
    },
  } as unknown as State;
}

test("download space includes other active and queued downloads, reserve and plain message", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    const storage = {
      verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(
      ensureDownloadSpace(storage, fakeSpaceState([]), 86 * 2 ** 30),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "LOW_SPACE");
        assert.match(error.message, /need .* free/i);
        assert.match(error.message, /need 106\.0 GB/);
        assert.match(error.message, /100\.0 GB free/);
        return true;
      },
    );
    const other = fakeSpaceState([{ progress: 0, total: String(20 * 2 ** 30) }]);
    const roomy = {
      verify: async () => ({ free: 120 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(ensureDownloadSpace(roomy, other, 86 * 2 ** 30), /Not enough free space/);
    await ensureDownloadSpace(roomy, fakeSpaceState([]), 86 * 2 ** 30);
    process.env.MIN_FREE_GIB = "10";
    await ensureDownloadSpace(storage, fakeSpaceState([]), 86 * 2 ** 30);
    assert.throws(
      () => capacity(100, 86, 0, 20 * 2 ** 30),
      (error: Error & { code?: string }) => error.code === "LOW_SPACE",
    );
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});

test("unknown download sizes use the free space above reserve and fail closed", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    const storage = {
      verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    assert.equal(await unknownDownloadLimit(storage, fakeSpaceState([])), 80 * 2 ** 30);
    const low = {
      verify: async () => ({ free: 10 * 2 ** 30, total: 200 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(unknownDownloadLimit(low, fakeSpaceState([])), /Not enough free space/);
    const unknownOther = fakeSpaceState([{ progress: 0, total: "0" }]);
    const roomy = {
      verify: async () => ({ free: 200 * 2 ** 30, total: 300 * 2 ** 30 }),
    } as unknown as Storage;
    await assert.rejects(
      ensureDownloadSpace(roomy, unknownOther, 86 * 2 ** 30),
      /Not enough free space/,
    );
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});
