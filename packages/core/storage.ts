import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { lstat, statfs, readFile, mkdir, realpath, open, unlink } from "node:fs/promises";
import { join, dirname, win32 } from "node:path";
import { digest } from "./state";
export async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 ** 2 })) hash.update(chunk);
  return hash.digest("hex");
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
export function capacity(
  free: number,
  need: number,
  reserved = 0,
  min = Number(process.env.MIN_FREE_GIB ?? 20) * 2 ** 30,
) {
  if (
    [free, need, reserved, min].some((x) => !Number.isSafeInteger(x) || x < 0) ||
    free - need - reserved < min
  )
    throw Error("LOW_SPACE");
}
export class Storage {
  private checked = 0;
  async verify() {
    if (process.platform !== "win32") throw Error("VOLUME_OFFLINE");
    try {
      if (Date.now() - this.checked > 60000) {
        await run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", "scripts/volume.ps1"], {
          windowsHide: true,
          timeout: 20000,
        });
        this.checked = Date.now();
      }
      const id = JSON.parse(await readFile(".runtime/volume.json", "utf8"));
      const stat = await lstat(root);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        String(stat.dev) !== id.dev ||
        (await readFile(join(root, ".volume"), "utf8")) !== id.marker
      )
        throw Error();
      const fs = await statfs(root);
      return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
    } catch {
      this.checked = 0;
      throw Error("VOLUME_OFFLINE");
    }
  }
  async dir(parts: string[], create = false) {
    await this.verify();
    let path = root;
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
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    const path = join(await this.dir(parts, true), component(name));
    const valid = async () => {
      const st = await lstat(path).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!st) return false;
      if (!st.isFile() || st.isSymbolicLink() || st.size !== bytes || (await verifiedFileHash(path, true)) !== hash)
        throw Error("CONFLICT");
      return true;
    };
    if (await valid()) return path;
    const src = subfolder
      ? await this.staged(["Downloads", "Incomplete", ...subfolder], source)
      : await this.intake(source);
    if (src.bytes !== bytes) throw Error("CHECKSUM");
    const processing = await this.dir(["Processing"]);
    const baseTmp = join(processing, hash + ".copy.part");
    let tmp = join(processing, hash + "." + randomUUID() + ".copy.part");
    let st = await lstat(baseTmp).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (st) {
      if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > bytes)
        throw Error("CONFLICT");
      try {
        // Claim a resumable partial atomically so two workers never append to one file.
        await this.move(baseTmp, tmp);
        st = await lstat(tmp);
      } catch {
        st = null;
        tmp = join(processing, hash + "." + randomUUID() + ".copy.part");
      }
    }
    if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > bytes))
      throw Error("CONFLICT");
    const offset = st?.size ?? 0;
    capacity((await this.verify()).free, bytes - offset);
    const fd = await open(tmp, st ? "a" : "wx");
    try {
      let n = offset;
      for await (const chunk of createReadStream(src.path, { start: offset, highWaterMark: 2 ** 20 })) {
        n += chunk.length;
        if (n > bytes) throw Error("CHECKSUM");
        if (n % (128 * 2 ** 20) < 2 ** 20) await this.verify();
        await fd.writeFile(chunk);
      }
      await fd.sync();
    } finally {
      await fd.close();
    }
    if ((await fileHash(tmp)) !== hash) {
      await this.quarantinePartial(tmp, hash);
      throw Error("CHECKSUM");
    }
    if ((await this.dir(parts)) !== dirname(path)) throw Error("UNSAFE_PATH");
    try {
      await this.move(tmp, path);
    } catch (error) {
      try {
        if (await valid()) {
          await unlink(tmp).catch(() => undefined);
          return path;
        }
      } catch (conflict) {
        await unlink(tmp).catch(() => undefined);
        throw conflict;
      }
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    if ((await verifiedFileHash(path, true)) !== hash) throw Error("CHECKSUM");
    return path;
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
        digest(await readFile(target)) !== expected
      )
        throw Error("CONFLICT");
      return true;
    };
    if (await exists()) return target;
    const tmp = join(await this.dir(["Processing"]), crypto.randomUUID() + ".part");
    capacity((await this.verify()).free, bytes.length * 2);
    const handle = await open(tmp, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (digest(await readFile(tmp)) !== expected) throw Error("CHECKSUM");
    if ((await this.dir(parts)) !== dirname(target) || win32.parse(target).root !== "D:\\")
      throw Error("UNSAFE_PATH");
    await this.move(tmp, target);
    if (!(await exists())) throw Error("CHECKSUM");
    return target;
  }
  private async quarantinePartial(tmp: string, hash: string) {
    // Only the exact copy partial owned by this publishLarge attempt is eligible.
    const st = await lstat(tmp).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!st) return;
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return;
    const dir = await this.dir(["Quarantine"], true);
    let target = join(dir, hash + ".copy.part");
    const existing = await lstat(target).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (existing) target = join(dir, hash + "." + randomUUID() + ".copy.part");
    try {
      await this.move(tmp, target);
    } catch {
      // The validated app-created temporary file must not block every future copy.
      await unlink(tmp).catch(() => undefined);
    }
  }
  private async move(tmp: string, target: string) {
    // File.Move is same-volume, fails if destination exists. No shell interpolation.
    await run(
      "pwsh.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[IO.File]::Move($env:MM_SRC,$env:MM_DEST)"],
      { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, MM_SRC: tmp, MM_DEST: target } },
    );
  }
}
