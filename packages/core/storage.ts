import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { lstat, statfs, readFile, mkdir, realpath, open, unlink } from "node:fs/promises";
import { join, dirname, resolve, win32 } from "node:path";
import { digest } from "./state";
export const MAX_BUFFERED_FILE_BYTES = 4 * 1024 ** 3;
export async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 ** 2 })) hash.update(chunk);
  return hash.digest("hex");
}
export async function readBoundedFile(
  path: string,
  maxBytes = MAX_BUFFERED_FILE_BYTES,
): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const data = await readFile(path);
    if (data.length > maxBytes || data.length > MAX_BUFFERED_FILE_BYTES)
      throw Error("SIZE_LIMIT");
    return data;
  }
  try {
    const before = await handle.stat();
    if (
      typeof (handle as { read?: unknown }).read !== "function" ||
      typeof (before as { isFile?: unknown }).isFile !== "function"
    ) {
      await handle.close();
      const data = await readFile(path);
      if (data.length > maxBytes || data.length > MAX_BUFFERED_FILE_BYTES)
        throw Error("SIZE_LIMIT");
      return data;
    }
    if (!before.isFile() || before.isSymbolicLink()) throw Error("UNSAFE_PATH");
    if (
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > maxBytes ||
      before.size > MAX_BUFFERED_FILE_BYTES
    )
      throw Error("SIZE_LIMIT");
    let buffer: Buffer;
    try {
      buffer = Buffer.allocUnsafe(before.size);
    } catch {
      throw Error("SIZE_LIMIT");
    }
    let offset = 0;
    const chunk = 64 * 1024 ** 2;
    while (offset < before.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        Math.min(chunk, before.size - offset),
        offset,
      );
      if (!bytesRead) throw Error("INTERRUPTED");
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size) throw Error("INTERRUPTED");
    return buffer;
  } finally {
    await handle.close();
  }
}
type VerifiedHash = { size: string; mtime: string; identity: string; hash: string };
const verifiedHashes = new Map<string, VerifiedHash>();
type StatLike = {
  dev?: number | bigint;
  ino?: number | bigint;
  size: number | bigint;
  nlink: number | bigint;
  birthtimeNs?: bigint;
  birthtimeMs?: number | bigint;
  ctimeNs?: bigint;
  ctimeMs?: number | bigint;
  mtimeNs?: bigint;
  mtimeMs?: number | bigint;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};
function fileIdentity(st: StatLike) {
  if (st.dev === undefined || st.ino === undefined) return undefined;
  const birth =
    st.birthtimeNs !== undefined
      ? String(st.birthtimeNs)
      : st.birthtimeMs !== undefined
        ? String(st.birthtimeMs)
        : undefined;
  if (birth === undefined) return undefined;
  const ctime =
    st.ctimeNs !== undefined
      ? String(st.ctimeNs)
      : st.ctimeMs !== undefined
        ? String(st.ctimeMs)
        : "";
  return `${String(st.dev)}:${String(st.ino)}:${birth}:${ctime}`;
}
function fileSize(st: StatLike) {
  return String(st.size);
}
function fileMtime(st: StatLike) {
  return st.mtimeNs !== undefined
    ? String(st.mtimeNs)
    : st.mtimeMs !== undefined
      ? String(st.mtimeMs)
      : undefined;
}
function singleLink(st: StatLike) {
  return typeof st.nlink === "bigint" ? st.nlink === 1n : st.nlink === 1;
}
export async function verifiedFileHash(path: string, force = false) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || !singleLink(before)) throw Error("UNSAFE_FILE");
  const identity = fileIdentity(before);
  const mtime = fileMtime(before);
  if (!identity || mtime === undefined) return fileHash(path);
  const cached = verifiedHashes.get(path);
  if (
    !force &&
    cached &&
    cached.size === fileSize(before) &&
    cached.mtime === mtime &&
    cached.identity === identity
  )
    return cached.hash;
  const hash = await fileHash(path);
  const after = await lstat(path, { bigint: true });
  if (!after.isFile() || after.isSymbolicLink() || !singleLink(after)) throw Error("UNSAFE_FILE");
  if (
    fileIdentity(after) !== identity ||
    fileSize(after) !== fileSize(before) ||
    fileMtime(after) !== mtime
  )
    throw Error("CHECKSUM");
  verifiedHashes.set(path, { size: fileSize(after), mtime, identity, hash });
  return hash;
}
export async function rememberVerifiedHash(path: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
  const st = await lstat(path, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || !singleLink(st)) throw Error("UNSAFE_FILE");
  const identity = fileIdentity(st);
  const mtime = fileMtime(st);
  if (!identity || mtime === undefined) return;
  verifiedHashes.set(path, { size: fileSize(st), mtime, identity, hash });
}
export type MoveIntent = {
  asset?: string;
  source: string;
  target: string;
  bytes: number;
  hash: string;
};
export type MoveJournal = {
  begin(intent: MoveIntent): Promise<{ id: string; state: string }>;
  finish(id: string, target: string, leftoverSource?: string): Promise<void>;
  hold(id: string, code: string): Promise<void>;
  discardSource?(
    source: string,
    asset: string | undefined,
    hash: string,
    moveId: string,
  ): Promise<boolean>;
};
const run = promisify(execFile);
export const root = "D:\\MediaManager";
export function component(s: string) {
  if (
    !s ||
    s.length > 120 ||
    s.endsWith(".") ||
    s.endsWith(" ") ||
    /[\p{Cc}\\/:*?"<>|]/u.test(s) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)
  )
    throw Error("UNSAFE_PATH");
  return s;
}
export function boundedComponent(value: string, max: number, identity: string) {
  if (value.length <= max) return component(value);
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 8);
  const suffix = "-" + hash;
  if (max <= suffix.length) throw Error("UNSAFE_PATH");
  let prefix = value.slice(0, max - suffix.length);
  if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  prefix = prefix.replace(/[ .]+$/u, "");
  return component(prefix + suffix);
}
export function safetyReserve() {
  const raw = process.env.MIN_FREE_GIB;
  const value = raw === undefined || raw === "" ? 20 : Number(raw);
  if (!Number.isFinite(value) || value < 0) return 20 * 2 ** 30;
  return Math.floor(value * 2 ** 30);
}
function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes >= 2 ** 30) return (bytes / 2 ** 30).toFixed(1) + " GB";
  if (bytes >= 2 ** 20) return (bytes / 2 ** 20).toFixed(1) + " MB";
  if (bytes >= 2 ** 10) return (bytes / 2 ** 10).toFixed(1) + " KB";
  return bytes + " bytes";
}
export function lowSpace(needed: number, free: number) {
  const error = Error(
    "Not enough free space: need " + formatBytes(needed) + ", " + formatBytes(free) + " free.",
  ) as Error & { code: string; needed: number; free: number };
  error.code = "LOW_SPACE";
  error.needed = needed;
  error.free = free;
  return error;
}
export function capacity(
  free: number,
  need: number,
  reserved = 0,
  min = safetyReserve(),
) {
  if (
    [free, need, reserved, min].some((x) => !Number.isSafeInteger(x) || x < 0) ||
    free - need - reserved < min
  )
    throw lowSpace(need + reserved + min, free);
}
export function resolvePwsh(env: NodeJS.ProcessEnv = process.env, baseDir = process.cwd()) {
  const candidates: string[] = [];
  const explicit = env.MM_SUPERVISION_PWSH?.trim();
  if (explicit) candidates.push(resolve(baseDir, explicit));
  const tools = env.MM_SUPERVISION_TOOLS?.trim();
  if (tools) candidates.push(resolve(baseDir, tools, "pwsh", "pwsh.exe"));
  candidates.push(resolve(baseDir, ".tools", "pwsh", "pwsh.exe"));
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return "pwsh.exe";
}
export class Storage {
  private checked = 0;
  constructor(readonly base = root) {}
  async verify() {
    if (process.platform !== "win32") throw Error("VOLUME_OFFLINE");
    try {
      if (Date.now() - this.checked > 60000) {
        await run(resolvePwsh(), ["-NoProfile", "-NonInteractive", "-File", "scripts/volume.ps1"], {
          windowsHide: true,
          timeout: 20000,
        });
        this.checked = Date.now();
      }
      const id = JSON.parse(await readFile(".runtime/volume.json", "utf8"));
      const stat = await lstat(this.base);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        String(stat.dev) !== id.dev ||
        (await readFile(join(this.base, ".volume"), "utf8")) !== id.marker
      )
        throw Error();
      const fs = await statfs(this.base);
      return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
    } catch {
      this.checked = 0;
      throw Error("VOLUME_OFFLINE");
    }
  }
  async dir(parts: string[], create = false) {
    await this.verify();
    let path = this.base;
    for (const part of parts) {
      path = join(path, component(part));
      if (create)
        await mkdir(path).catch((e) => {
          if (e.code !== "EEXIST") throw e;
        });
      const st = await lstat(path);
      if (
        !st.isDirectory() ||
        st.isSymbolicLink() ||
        (await realpath(path)).toLowerCase() !== path.toLowerCase()
      )
        throw Error("UNSAFE_PATH");
    }
    return path;
  }
  async intake(name: string) {
    const path = join(await this.dir(["Downloads", "Complete"]), component(name));
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size === 0)
      throw Error("UNSAFE_FILE");
    return { path, bytes: stat.size };
  }
  async existing(path: string) {
    await this.verify();
    const base = win32.resolve(this.base);
    const resolved = win32.resolve(path);
    if (
      resolved.toLowerCase() !== path.toLowerCase() ||
      !resolved.toLowerCase().startsWith(base.toLowerCase() + "\\")
    )
      throw Error("UNSAFE_PATH");
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !st.size)
      throw Error("UNSAFE_FILE");
    return { path, bytes: st.size };
  }
  async staged(parts: string[], name: string) {
    const path = join(await this.dir(parts), component(name));
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !st.size) throw Error("UNSAFE_FILE");
    return { path, bytes: st.size };
  }
  async publishLarge(
    parts: string[],
    name: string,
    source: string,
    bytes: number,
    hash: string,
    subfolder?: string[],
    options?: { journal?: MoveJournal; asset?: string },
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    const sourcePath = subfolder
      ? join(await this.dir(["Downloads", "Incomplete", ...subfolder]), component(source))
      : join(await this.dir(["Downloads", "Complete"]), component(source));
    return this.moveFileTo(parts, name, sourcePath, bytes, hash, options);
  }
  async moveFileTo(
    parts: string[],
    name: string,
    sourcePath: string,
    bytes: number,
    hash: string,
    options?: { journal?: MoveJournal; asset?: string },
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw Error("CHECKSUM");
    const path = join(await this.dir(parts, true), component(name));
    if ((await this.dir(parts)) !== dirname(path)) throw Error("UNSAFE_PATH");
    return this.moveVerified(sourcePath, path, bytes, hash, options);
  }
  async moveVerified(
    sourcePath: string,
    targetPath: string,
    bytes: number,
    hash: string,
    options?: { journal?: MoveJournal; asset?: string },
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw Error("CHECKSUM");
    await this.verify();
    const sourceRoot = win32.parse(sourcePath).root.toLowerCase();
    const targetRoot = win32.parse(targetPath).root.toLowerCase();
    if (!sourceRoot || !targetRoot || sourceRoot !== targetRoot) throw Error("CROSS_VOLUME");
    if (win32.resolve(sourcePath).toLowerCase() === win32.resolve(targetPath).toLowerCase()) {
      const st = await this.statOrNull(targetPath);
      if (
        !st ||
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.nlink !== 1 ||
        st.size !== bytes ||
        (await verifiedFileHash(targetPath)) !== hash
      )
        throw Error("MOVE_TARGET_MISMATCH");
      if (options?.journal) {
        const intent = await options.journal.begin({
          ...(options?.asset ? { asset: options.asset } : {}),
          source: sourcePath,
          target: targetPath,
          bytes,
          hash,
        });
        await options.journal.finish(intent.id, targetPath);
      }
      return targetPath;
    }
    const sourceStat = await this.statOrNull(sourcePath);
    const targetStat = await this.statOrNull(targetPath);
    if (
      sourceStat &&
      targetStat &&
      sourceStat.dev !== undefined &&
      targetStat.dev !== undefined &&
      sourceStat.ino !== undefined &&
      targetStat.ino !== undefined &&
      String(sourceStat.dev) === String(targetStat.dev) &&
      String(sourceStat.ino) === String(targetStat.ino)
    ) {
      // Case-only name difference on a case-insensitive drive: same file, no move or delete.
      if (
        !targetStat.isFile() ||
        targetStat.isSymbolicLink() ||
        targetStat.nlink !== 1 ||
        targetStat.size !== bytes ||
        (await verifiedFileHash(targetPath)) !== hash
      )
        throw Error("MOVE_TARGET_MISMATCH");
      if (options?.journal) {
        const intent = await options.journal.begin({
          ...(options?.asset ? { asset: options.asset } : {}),
          source: sourcePath,
          target: targetPath,
          bytes,
          hash,
        });
        await options.journal.finish(intent.id, targetPath);
      }
      return targetPath;
    }
    const journal = options?.journal;
    if (sourceStat && targetStat) {
      return this.resolveBothExist(
        sourcePath,
        targetPath,
        bytes,
        hash,
        sourceStat,
        targetStat,
        journal,
        options?.asset,
      );
    }
    if (!sourceStat && !targetStat) throw Error("MOVE_MISSING");
    if (!sourceStat && targetStat) {
      return this.finishFromTarget(
        sourcePath,
        targetPath,
        bytes,
        hash,
        journal,
        options?.asset,
      );
    }
    if (
      !sourceStat ||
      !sourceStat.isFile() ||
      sourceStat.isSymbolicLink() ||
      sourceStat.nlink !== 1 ||
      sourceStat.size !== bytes
    )
      throw Error("CHECKSUM");
    const sourceDev = sourceStat.dev;
    const targetDir = await this.statOrNull(dirname(targetPath));
    if (
      sourceDev !== undefined &&
      targetDir?.dev !== undefined &&
      String(sourceDev) !== String(targetDir.dev)
    )
      throw Error("CROSS_VOLUME");
    let before: Awaited<ReturnType<typeof lstat>>;
    try {
      const actual = await verifiedFileHash(sourcePath);
      if (actual !== hash) throw Error("CHECKSUM");
      before = await lstat(sourcePath, { bigint: true });
    } catch (error) {
      // A racing worker may have moved the source to the target between the first stat and verification.
      const afterSource = await this.statOrNull(sourcePath);
      const afterTarget = await this.statOrNull(targetPath);
      if (!afterSource && afterTarget)
        return this.finishFromTarget(sourcePath, targetPath, bytes, hash, journal, options?.asset);
      if (afterSource && afterTarget)
        return this.resolveBothExist(
          sourcePath,
          targetPath,
          bytes,
          hash,
          afterSource,
          afterTarget,
          journal,
          options?.asset,
        );
      if (!afterSource && !afterTarget) throw Error("MOVE_MISSING");
      throw error;
    }
    const identity = fileIdentity(before);
    const mtime = fileMtime(before);
    let intentId: string | undefined;
    if (journal) {
      const intent = await journal.begin({
        ...(options?.asset ? { asset: options.asset } : {}),
        source: sourcePath,
        target: targetPath,
        bytes,
        hash,
      });
      intentId = intent.id;
    }
    try {
      await this.move(sourcePath, targetPath);
    } catch (error) {
      let afterSource = await this.statOrNull(sourcePath);
      let afterTarget = await this.statOrNull(targetPath);
      for (let attempt = 0; attempt < 5 && afterSource && !afterTarget; attempt++) {
        // A racing worker may be mid-rename on Windows; recheck before failing.
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        afterSource = await this.statOrNull(sourcePath);
        afterTarget = await this.statOrNull(targetPath);
        if (afterSource && !afterTarget) {
          try {
            await this.move(sourcePath, targetPath);
            afterSource = null;
            afterTarget = await this.statOrNull(targetPath);
          } catch {
            afterSource = await this.statOrNull(sourcePath);
            afterTarget = await this.statOrNull(targetPath);
          }
        }
      }
      if (!afterSource && afterTarget) {
        if (
          afterTarget.isFile() &&
          !afterTarget.isSymbolicLink() &&
          afterTarget.nlink === 1 &&
          afterTarget.size === bytes &&
          (await verifiedFileHash(targetPath)) === hash
        ) {
          if (journal && intentId) await journal.finish(intentId, targetPath);
          return targetPath;
        }
        if (journal && intentId) await journal.hold(intentId, "MOVE_TARGET_MISMATCH");
        throw Error("MOVE_TARGET_MISMATCH");
      }
      if (afterSource && afterTarget) {
        return this.resolveBothExist(
          sourcePath,
          targetPath,
          bytes,
          hash,
          afterSource,
          afterTarget,
          journal,
          options?.asset,
          intentId,
        );
      }
      if (!afterSource && !afterTarget) {
        if (journal && intentId) await journal.hold(intentId, "MOVE_MISSING");
        throw Error("MOVE_MISSING");
      }
      throw error;
    }
    const after = await lstat(targetPath, { bigint: true });
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      !singleLink(after) ||
      after.size !== BigInt(bytes)
    ) {
      if (journal && intentId) await journal.hold(intentId, "MOVE_TARGET_MISMATCH");
      throw Error("MOVE_TARGET_MISMATCH");
    }
    let verified: string;
    if (
      identity &&
      mtime !== undefined &&
      fileIdentity(after) === identity &&
      fileSize(after) === fileSize(before) &&
      fileMtime(after) === mtime
    ) {
      verified = hash;
      verifiedHashes.set(targetPath, {
        size: fileSize(after),
        mtime,
        identity,
        hash,
      });
    } else {
      verified = await verifiedFileHash(targetPath, true);
    }
    if (verified !== hash) {
      if (journal && intentId) await journal.hold(intentId, "MOVE_TARGET_MISMATCH");
      throw Error("MOVE_TARGET_MISMATCH");
    }
    if (journal && intentId) await journal.finish(intentId, targetPath);
    return targetPath;
  }
  private async finishFromTarget(
    sourcePath: string,
    targetPath: string,
    bytes: number,
    hash: string,
    journal: MoveJournal | undefined,
    asset: string | undefined,
  ) {
    const targetStat = await this.statOrNull(targetPath);
    if (!targetStat) throw Error("MOVE_MISSING");
    if (
      !targetStat.isFile() ||
      targetStat.isSymbolicLink() ||
      targetStat.nlink !== 1 ||
      targetStat.size !== bytes
    )
      throw Error("MOVE_TARGET_MISMATCH");
    const actual = await verifiedFileHash(targetPath);
    if (actual !== hash) throw Error("MOVE_TARGET_MISMATCH");
    if (journal) {
      const intent = await journal.begin({
        ...(asset ? { asset } : {}),
        source: sourcePath,
        target: targetPath,
        bytes,
        hash,
      });
      await journal.finish(intent.id, targetPath);
    }
    return targetPath;
  }
  private async resolveBothExist(
    sourcePath: string,
    targetPath: string,
    bytes: number,
    hash: string,
    sourceStat: Awaited<ReturnType<Storage["statOrNull"]>>,
    targetStat: Awaited<ReturnType<Storage["statOrNull"]>>,
    journal: MoveJournal | undefined,
    asset: string | undefined,
    existingIntentId?: string,
  ) {
    if (
      !sourceStat ||
      !targetStat ||
      !targetStat.isFile() ||
      targetStat.isSymbolicLink() ||
      targetStat.nlink !== 1 ||
      targetStat.size !== bytes ||
      (await verifiedFileHash(targetPath)) !== hash
    ) {
      if (journal) {
        const intent =
          existingIntentId !== undefined
            ? { id: existingIntentId }
            : await journal.begin({
                ...(asset ? { asset } : {}),
                source: sourcePath,
                target: targetPath,
                bytes,
                hash,
              });
        await journal.hold(intent.id, "MOVE_TARGET_MISMATCH");
      }
      throw Error("MOVE_TARGET_MISMATCH");
    }
    const intent =
      existingIntentId !== undefined
        ? { id: existingIntentId }
        : journal
          ? await journal.begin({
              ...(asset ? { asset } : {}),
              source: sourcePath,
              target: targetPath,
              bytes,
              hash,
            })
          : undefined;
    let leftover: string | undefined = sourcePath;
    const relative = win32.relative(this.base, sourcePath).replaceAll("\\", "/").toLowerCase();
    const staging =
      relative.startsWith("downloads/incomplete/") || relative.startsWith("downloads/complete/");
    if (
      journal?.discardSource &&
      intent &&
      staging &&
      sourceStat.isFile() &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.nlink === 1 &&
      (await verifiedFileHash(sourcePath)) === hash &&
      (await journal.discardSource(sourcePath, asset, hash, intent.id))
    ) {
      try {
        await unlink(sourcePath);
        leftover = undefined;
      } catch {
        leftover = sourcePath;
      }
    }
    if (journal && intent) await journal.finish(intent.id, targetPath, leftover);
    return targetPath;
  }
  private async statOrNull(path: string) {
    return lstat(path).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
  }
  async publish(parts: string[], name: string, bytes: Buffer) {
    const expected = digest(bytes);
    const target = join(await this.dir(parts, true), component(name));
    const exists = async () => {
      const st = await lstat(target).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!st) return false;
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size !== bytes.length ||
        (await fileHash(target)) !== expected
      )
        throw Error("CONFLICT");
      return true;
    };
    if (await exists()) return target;
    const tmp = join(await this.dir(["Processing"]), crypto.randomUUID() + ".part");
    capacity((await this.verify()).free, bytes.length);
    try {
      const handle = await open(tmp, "wx");
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if ((await fileHash(tmp)) !== expected) throw Error("CHECKSUM");
      if (
        (await this.dir(parts)) !== dirname(target) ||
        win32.parse(target).root.toLowerCase() !== win32.parse(this.base).root.toLowerCase()
      )
        throw Error("UNSAFE_PATH");
      await this.move(tmp, target);
      if (!(await exists())) throw Error("CHECKSUM");
      return target;
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }
  private async move(tmp: string, target: string) {
    // File.Move is same-volume, fails if destination exists. No shell interpolation.
    await run(
      resolvePwsh(),
      ["-NoProfile", "-NonInteractive", "-Command", "[IO.File]::Move($env:MM_SRC,$env:MM_DEST)"],
      { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, MM_SRC: tmp, MM_DEST: target } },
    );
  }
}
