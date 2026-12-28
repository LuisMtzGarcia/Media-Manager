import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { component, type Storage } from "./storage";
import { inspectBook } from "./books";
import { digest, type State } from "./state";
import { admitDownload, releaseAdmission } from "./space";
import { DbMoveJournal } from "./import-move";
export async function megaClient(): Promise<string | undefined> {
  if (!process.env.LOCALAPPDATA) return;
  const exe = join(process.env.LOCALAPPDATA, "MEGAcmd", "MegaClient.exe");
  return (await lstat(exe)
    .then((s) => s.isFile())
    .catch(() => false))
    ? exe
    : undefined;
}
export function megaPath(remote: string) {
  if (
    !remote.startsWith("/") ||
    !remote.endsWith(".cbz") ||
    remote.length > 400 ||
    /[#%&;!~\[\]{}]/.test(remote)
  )
    throw Error("INVALID_MEGA_PATH");
  const names = remote.slice(1).split("/").map(component);
  return names[names.length - 1];
}
// Only a single owner-approved file in an existing, signed-in MEGAcmd account.
// Never pass link keys or passwords via the process command line.
export async function megaBook(
  storage: Storage,
  remote: string,
  expected: string,
  size: number,
  signal?: AbortSignal,
  state?: State,
  asset?: string,
  kind?: string,
) {
  const name = megaPath(remote);
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 128 * 2 ** 20 ||
    !/^[a-f0-9]{64}$/.test(expected)
  )
    throw Error("BAD_MANIFEST");
  const exe = await megaClient();
  if (!exe) throw Error("MEGA_CONFIG");
  await admitDownload(storage, state, {
    ...(asset ? { asset } : {}),
    ...(kind ? { kind } : {}),
    bytes: size,
    progress: 0,
  });
  try {
    const parts = ["Downloads", "Incomplete", crypto.randomUUID()];
    const dir = await storage.dir(parts, true);
    await promisify(execFile)(exe, ["get", remote, dir], {
      windowsHide: true,
      cwd: dir,
      timeout: 600000,
      signal,
      maxBuffer: 1024 ** 2,
    });
    const path = join(await storage.dir(parts), name);
    const st = await lstat(path);
    if (!st.isFile() || st.size !== size || st.isSymbolicLink()) throw Error("BAD_MANIFEST");
    const bytes = await readFile(path);
    try {
      if (digest(bytes) !== expected) throw Error("CHECKSUM");
      await inspectBook(bytes);
    } catch {
      await storage.publish(["Quarantine"], digest(bytes) + ".blocked", bytes);
      throw Error("QUARANTINED");
    }
    return await storage.moveFileTo(
      ["Downloads", "Complete"],
      expected + ".cbz",
      path,
      size,
      expected,
      {
        ...(state ? { journal: new DbMoveJournal(state) } : {}),
        ...(asset ? { asset } : {}),
      },
    );
  } finally {
    await releaseAdmission(state, asset);
  }
}
