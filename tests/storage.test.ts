import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { join } from "node:path";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import { digest } from "../packages/core/state";
import { Storage, verifiedFileHash } from "../packages/core/storage";

function replaceProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
  const old = target[key];
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => Object.defineProperty(target, key, { value: old, configurable: true, writable: true });
}

let virtualStorageSeq = 0;
function virtualStorage(t: test.TestContext, initial: Map<string, Buffer>) {
  const instance = ++virtualStorageSeq;
  const files = new Map(initial);
  const dirs = new Set<string>();
  const meta = new Map<string, { mtimeMs: number; ino: number | bigint; ctimeMs?: number }>();
  const inos = new Map<string, number>();
  const inoFor = (path: string) => {
    let value = inos.get(path);
    if (value === undefined) {
      value = inos.size + 1;
      inos.set(path, value);
    }
    return value;
  };
  const reads = { calls: 0, bytes: 0 };
  const root = "V:\\MediaManager";
  const stat = (path: string, options?: { bigint?: boolean }) => {
    const data = files.get(path);
    const extra = meta.get(path) ?? { mtimeMs: 1, ino: inoFor(path) };
    const isDir = !data && dirs.has(path);
    if (!data && !isDir) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    if (options?.bigint) {
      const mtimeNs = BigInt(Math.round(extra.mtimeMs * 1_000_000));
      const ctimeNs = BigInt(Math.round((extra.ctimeMs ?? extra.mtimeMs) * 1_000_000));
      return {
        isFile: () => !!data,
        isSymbolicLink: () => false,
        isDirectory: () => isDir,
        nlink: 1n,
        size: BigInt(data?.length ?? 0),
        dev: BigInt(instance),
        ino: typeof extra.ino === "bigint" ? extra.ino : BigInt(extra.ino),
        birthtimeNs: 1n,
        mtimeNs,
        ctimeNs,
      };
    }
    return {
      isFile: () => !!data,
      isSymbolicLink: () => false,
      isDirectory: () => isDir,
      nlink: 1,
      size: data?.length ?? 0,
      dev: instance,
      ino: typeof extra.ino === "bigint" ? Number(extra.ino) : extra.ino,
      birthtimeMs: 1,
      mtimeMs: extra.mtimeMs,
    };
  };
  const restoreLstat = replaceProperty(
    fspModule,
    "lstat",
    (async (path: unknown, options?: unknown) =>
      stat(String(path), options as { bigint?: boolean })) as typeof fspModule.lstat,
  );
  const restoreUnlink = replaceProperty(fspModule, "unlink", (async (path: unknown) => {
    if (!files.delete(String(path))) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
  }) as typeof fspModule.unlink);
  const restoreReadFile = replaceProperty(fspModule, "readFile", (async (path: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return Buffer.from(data);
  }) as typeof fspModule.readFile);
  const restoreOpen = replaceProperty(fspModule, "open", (async (path: unknown, flags: unknown) => {
    const key = String(path);
    if (flags === "wx" && files.has(key)) throw Object.assign(Error("EEXIST"), { code: "EEXIST" });
    if (flags === "a" && !files.has(key)) files.set(key, Buffer.alloc(0));
    if (flags === "wx") files.set(key, Buffer.alloc(0));
    return {
      writeFile: async (chunk: Buffer) => {
        const current = files.get(key) ?? Buffer.alloc(0);
        files.set(key, Buffer.concat([current, Buffer.from(chunk)]));
      },
      sync: async () => undefined,
      close: async () => undefined,
    };
  }) as unknown as typeof fspModule.open);
  const restoreStream = replaceProperty(fsModule, "createReadStream", ((path: unknown, options?: { start?: number }) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from(
      (async function* () {
        const chunk = Buffer.from(data.subarray(options?.start ?? 0));
        reads.calls++;
        reads.bytes += chunk.length;
        yield chunk;
      })(),
    );
  }) as unknown as typeof fsModule.createReadStream);
  const storage = new Storage("V:\\MediaManager");
  storage.verify = async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 });
  storage.dir = async (parts: string[], create = false) => {
    const path = join(root, ...parts);
    if (create) dirs.add(path);
    return path;
  };
  storage.staged = async (parts: string[], name: string) => {
    const path = join(root, ...parts, name);
    const data = files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  };
  storage.intake = async (name: string) => {
    const path = join(root, "Downloads", "Complete", name);
    const data = files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  };
  (storage as unknown as { move: (tmp: string, target: string) => Promise<void> }).move = async (tmp, target) => {
    const data = files.get(tmp);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    if (files.has(target)) throw Error("CONFLICT");
    files.set(target, data);
    files.delete(tmp);
    const current = meta.get(tmp) ?? { mtimeMs: 1, ino: inoFor(tmp) };
    meta.set(target, current);
    meta.delete(tmp);
  };
  t.after(() => {
    restoreStream();
    restoreOpen();
    restoreLstat();
    restoreUnlink();
    restoreReadFile();
  });
  return {
    files,
    storage,
    root,
    reads,
    touch(path: string, patch: { mtimeMs?: number; ino?: number | bigint; ctimeMs?: number }) {
      const current = meta.get(path) ?? { mtimeMs: 1, ino: inoFor(path) };
      meta.set(path, { ...current, ...patch });
    },
  };
}

test("publishLarge moves source to target without a second copy and reuses the verified hash", async (t) => {
  const source = Buffer.from("synthetic movie bytes for atomic move verification");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const targetPath = join("V:\\MediaManager", "Downloads", "Complete", hash + ".mkv");
  const { files, storage, reads } = virtualStorage(t, new Map([[sourcePath, Buffer.from(source)]]));
  const published = await storage.publishLarge(
    ["Downloads", "Complete"],
    hash + ".mkv",
    "movie.mkv",
    source.length,
    hash,
    ["Feature"],
  );
  assert.equal(published, targetPath);
  assert.deepEqual(files.get(targetPath), source);
  assert.equal(files.has(sourcePath), false, "the source is moved, not copied");
  assert.equal(files.size, 1, "only one copy exists");
  assert.equal(reads.bytes, source.length, "the verified hash is reused after the rename");
  const again = await storage.publishLarge(
    ["Downloads", "Complete"],
    hash + ".mkv",
    "movie.mkv",
    source.length,
    hash,
    ["Feature"],
  );
  assert.equal(again, targetPath, "target-only matching content finishes idempotently");
  assert.equal(files.size, 1);
});

test("verifiedFileHash reuses only unchanged size, mtime and identity and forces full verification", async (t) => {
  const data = Buffer.from("synthetic movie bytes for verified hash reuse");
  const path = join("V:\\MediaManager", "Downloads", "Complete", "movie.mkv");
  const { files, reads, touch } = virtualStorage(t, new Map([[path, Buffer.from(data)]]));
  assert.equal(await verifiedFileHash(path), digest(data));
  assert.equal(reads.bytes, data.length);
  assert.equal(await verifiedFileHash(path), digest(data));
  assert.equal(reads.bytes, data.length, "unchanged file reuses the verified hash");
  touch(path, { mtimeMs: 2 });
  assert.equal(await verifiedFileHash(path), digest(data));
  assert.equal(reads.bytes, data.length * 2, "changed mtime forces a full hash");
  touch(path, { ino: 2 });
  assert.equal(await verifiedFileHash(path), digest(data));
  assert.equal(reads.bytes, data.length * 3, "changed identity forces a full hash");
  files.set(path, Buffer.concat([data, Buffer.from("!")]));
  assert.equal(await verifiedFileHash(path), digest(Buffer.concat([data, Buffer.from("!")])));
  assert.equal(reads.bytes, data.length * 3 + data.length + 1, "changed size forces a full hash");
  assert.equal(await verifiedFileHash(path, true), digest(Buffer.concat([data, Buffer.from("!")])));
  assert.equal(
    reads.bytes,
    data.length * 3 + (data.length + 1) * 2,
    "forced verification always reads the full file",
  );
});

test("verifiedFileHash distinguishes bigint NTFS identity and change time", async (t) => {
  const first = Buffer.from("synthetic movie bytes for identity precision A");
  const second = Buffer.from("synthetic movie bytes for identity precision B");
  const third = Buffer.from("synthetic movie bytes for identity precision C");
  assert.equal(first.length, second.length);
  assert.equal(first.length, third.length);
  const path = join("V:\\MediaManager", "Downloads", "Complete", "movie.mkv");
  const { files, reads, touch } = virtualStorage(t, new Map([[path, Buffer.from(first)]]));
  touch(path, { ino: 9007199254740992n, mtimeMs: 5 });
  assert.equal(await verifiedFileHash(path), digest(first));
  const afterFirst = reads.bytes;
  files.set(path, Buffer.from(second));
  touch(path, { ino: 9007199254740993n, mtimeMs: 5 });
  assert.equal(await verifiedFileHash(path), digest(second), "bigint inode beyond 2^53 is distinct");
  assert.equal(reads.bytes, afterFirst + second.length);
  files.set(path, Buffer.from(third));
  touch(path, { ino: 9007199254740993n, mtimeMs: 5, ctimeMs: 9 });
  assert.equal(await verifiedFileHash(path), digest(third), "preserved mtime rewrite changes ctime");
  assert.equal(reads.bytes, afterFirst + second.length + third.length);
});

test("publishLarge treats an identical existing target as done and holds differing content", async (t) => {
  const source = Buffer.from("synthetic movie bytes for target conflict");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const targetPath = join("V:\\MediaManager", "Downloads", "Complete", hash + ".mkv");
  const same = virtualStorage(
    t,
    new Map<string, Buffer>([
      [sourcePath, Buffer.from(source)],
      [targetPath, Buffer.from(source)],
    ]),
  );
  const journal = {
    begin: async () => ({ id: "move-1", state: "intent" }),
    finish: async () => undefined,
    hold: async () => undefined,
    discardSource: async () => true,
  };
  assert.equal(
    await same.storage.publishLarge(
      ["Downloads", "Complete"],
      hash + ".mkv",
      "movie.mkv",
      source.length,
      hash,
      ["Feature"],
      { journal },
    ),
    targetPath,
  );
  assert.deepEqual(same.files.get(targetPath), source, "existing target is kept");
  assert.equal(same.files.has(sourcePath), false, "app staging duplicate is removed");
  const different = virtualStorage(
    t,
    new Map<string, Buffer>([
      [sourcePath, Buffer.from(source)],
      [targetPath, Buffer.from("different target bytes")],
    ]),
  );
  await assert.rejects(
    different.storage.publishLarge(
      ["Downloads", "Complete"],
      hash + ".mkv",
      "movie.mkv",
      source.length,
      hash,
      ["Feature"],
    ),
    /MOVE_TARGET_MISMATCH/,
  );
  assert.deepEqual(different.files.get(sourcePath), source, "source is untouched");
  assert.deepEqual(
    different.files.get(targetPath),
    Buffer.from("different target bytes"),
    "existing target is untouched",
  );
  const onlyDifferent = virtualStorage(
    t,
    new Map([[targetPath, Buffer.from("different target bytes")]]),
  );
  await assert.rejects(
    onlyDifferent.storage.publishLarge(
      ["Downloads", "Complete"],
      hash + ".mkv",
      "movie.mkv",
      source.length,
      hash,
      ["Feature"],
    ),
    /MOVE_TARGET_MISMATCH/,
  );
});

test("publish removes only its own temp file when publication fails", async (t) => {
  const bytes = Buffer.from("synthetic small file for temp cleanup");
  const { files, storage } = virtualStorage(
    t,
    new Map([[join("V:\\MediaManager", "Processing", "unrelated.part"), Buffer.from("keep")]]),
  );
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async () => {
    throw Error("MOVE_FAILED");
  };
  await assert.rejects(
    storage.publish(["Library", "Movies", "Synthetic (2021)"], "Synthetic.mkv", bytes),
    /MOVE_FAILED/,
  );
  const processing = [...files.keys()].filter((path) => path.includes("\\Processing\\"));
  assert.deepEqual(processing, [join("V:\\MediaManager", "Processing", "unrelated.part")]);
  assert.equal(files.has(join("V:\\MediaManager", "Library", "Movies", "Synthetic (2021)", "Synthetic.mkv")), false);
});

test("two concurrent publishLarge calls on one hash race safely with one moved copy", async (t) => {
  const source = Buffer.from("synthetic movie bytes for concurrent move");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const targetPath = join("V:\\MediaManager", "Downloads", "Complete", hash + ".mkv");
  const { files, storage } = virtualStorage(t, new Map([[sourcePath, Buffer.from(source)]]));
  const results = await Promise.all([
    storage.publishLarge(["Downloads", "Complete"], hash + ".mkv", "movie.mkv", source.length, hash, [
      "Feature",
    ]),
    storage.publishLarge(["Downloads", "Complete"], hash + ".mkv", "movie.mkv", source.length, hash, [
      "Feature",
    ]),
  ]);
  assert.deepEqual(results, [targetPath, targetPath]);
  assert.deepEqual(files.get(targetPath), source);
  assert.equal(files.has(sourcePath), false);
  assert.equal(files.size, 1);
});

test("moveVerified fails closed across volumes without touching either path", async (t) => {
  const source = Buffer.from("synthetic movie bytes for cross volume");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const { files, storage } = virtualStorage(t, new Map([[sourcePath, Buffer.from(source)]]));
  await assert.rejects(
    storage.moveVerified(sourcePath, "W:\\MediaManager\\Library\\Movies\\movie.mkv", source.length, hash),
    /CROSS_VOLUME/,
  );
  assert.deepEqual(files.get(sourcePath), source);
  assert.equal(files.size, 1);
});
