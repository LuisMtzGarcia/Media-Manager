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

function virtualStorage(t: test.TestContext, initial: Map<string, Buffer>) {
  const files = new Map(initial);
  const dirs = new Set<string>();
  const meta = new Map<string, { mtimeMs: number; ino: number | bigint; ctimeMs?: number }>();
  const reads = { calls: 0, bytes: 0 };
  const root = "V:\\MediaManager";
  const stat = (path: string, options?: { bigint?: boolean }) => {
    const data = files.get(path);
    const extra = meta.get(path) ?? { mtimeMs: 1, ino: 1 };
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
        dev: 1n,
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
      dev: 1,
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
  const storage = new Storage();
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
  };
  t.after(() => {
    restoreStream();
    restoreOpen();
    restoreLstat();
    restoreUnlink();
  });
  return {
    files,
    storage,
    root,
    reads,
    touch(path: string, patch: { mtimeMs?: number; ino?: number | bigint; ctimeMs?: number }) {
      const current = meta.get(path) ?? { mtimeMs: 1, ino: 1 };
      meta.set(path, { ...current, ...patch });
    },
  };
}

test("publishLarge quarantines a complete corrupt copy partial and retries from the source", async (t) => {
  const source = Buffer.from("synthetic movie bytes for copy partial recovery");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const tmpPath = join("V:\\MediaManager", "Processing", hash + ".copy.part");
  const targetPath = join("V:\\MediaManager", "Downloads", "Complete", hash + ".mkv");
  const unrelated = join("V:\\MediaManager", "Processing", "unrelated.part");
  const corrupt = Buffer.from(source);
  corrupt[0] ^= 0xff;
  const { files, storage } = virtualStorage(
    t,
    new Map<string, Buffer>([
      [sourcePath, Buffer.from(source)],
      [tmpPath, corrupt],
      [unrelated, Buffer.from("keep")],
    ]),
  );
  await assert.rejects(
    storage.publishLarge(["Downloads", "Complete"], hash + ".mkv", "movie.mkv", source.length, hash, ["Feature"]),
    /CHECKSUM/,
  );
  assert.deepEqual(files.get(sourcePath), source, "source bytes are untouched");
  assert.equal(files.has(targetPath), false, "no library file is created from corrupt bytes");
  assert.equal(files.has(tmpPath), false, "the exact app-created partial is moved out of Processing");
  assert.deepEqual(files.get(unrelated), Buffer.from("keep"), "unrelated Processing files are untouched");
  const quarantined = [...files.entries()].filter(([path]) => path.includes("\\Quarantine\\"));
  assert.equal(quarantined.length, 1);
  assert.match(quarantined[0][0], new RegExp(hash + "\\.copy\\.part$"));
  assert.deepEqual(quarantined[0][1], corrupt);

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
  assert.deepEqual(files.get(sourcePath), source);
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

test("publishLarge fully verifies the final target after move", async (t) => {
  const source = Buffer.from("synthetic movie bytes for final verification");
  const hash = digest(source);
  const sourcePath = join("V:\\MediaManager", "Downloads", "Incomplete", "Feature", "movie.mkv");
  const targetPath = join("V:\\MediaManager", "Downloads", "Complete", hash + ".mkv");
  const { files, storage } = virtualStorage(t, new Map([[sourcePath, Buffer.from(source)]]));
  const originalMove = (storage as unknown as { move: (tmp: string, target: string) => Promise<void> }).move;
  (storage as unknown as { move: (tmp: string, target: string) => Promise<void> }).move = async (
    tmp,
    target,
  ) => {
    if (target === targetPath) {
      const data = files.get(tmp);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      const swapped = Buffer.from(data);
      swapped[0] ^= 0xff;
      files.set(target, swapped);
      files.delete(tmp);
      return;
    }
    return originalMove(tmp, target);
  };
  await assert.rejects(
    storage.publishLarge(
      ["Downloads", "Complete"],
      hash + ".mkv",
      "movie.mkv",
      source.length,
      hash,
      ["Feature"],
    ),
    /CHECKSUM/,
  );
});

test("two concurrent publishLarge calls on one hash never share a partial", async (t) => {
  const source = Buffer.from("synthetic movie bytes for concurrent copy");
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
  assert.deepEqual(files.get(sourcePath), source);
});
