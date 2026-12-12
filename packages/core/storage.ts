import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { lstat, statfs, readFile, mkdir, realpath, open } from "node:fs/promises";
import { join, dirname, win32 } from "node:path";
import { digest } from "./state";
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
    // File.Move is same-volume, fails if destination exists. No shell interpolation.
    await run(
      "pwsh.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[IO.File]::Move($env:MM_SRC,$env:MM_DEST)"],
      { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, MM_SRC: tmp, MM_DEST: target } },
    );
    if (!(await exists())) throw Error("CHECKSUM");
    return target;
  }
}
