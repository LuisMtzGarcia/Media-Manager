import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { component, fileHash } from "./storage";
import { digest } from "./state";
import type { Grant } from "./grants";
import type { Title } from "./catalog";
import { BOOK_LIMIT, bookArchiveLimit, inspectBook, imageFormat } from "./books";

const run = promisify(execFile);
const executable = resolve(".tools/archives/Files/7-Zip/7z.exe");
const mib = 1024 ** 2;
export function listing(text: string, options?: { mangaVolume?: boolean }) {
  const seen = new Set<string>();
  const maxEntry = options?.mangaVolume ? bookArchiveLimit(true) : BOOK_LIMIT.ordinaryBytes;
  const maxTotal = options?.mangaVolume
    ? BOOK_LIMIT.mangaVolumeExpandedBytes
    : BOOK_LIMIT.ordinaryExpandedBytes;
  let total = 0;
  const blocks = text.replace(/^[\r\n]+|[\r\n]+$/g, "").split(/\r?\n\r?\n/);
  if (blocks.length > 500) throw Error("UNSAFE_ARCHIVE");
  return blocks.flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const fields = new Map<string, string>();
    for (const line of lines) {
      const i = line.indexOf(" = ");
      if (i <= 0 || fields.has(line.slice(0, i))) throw Error("UNSAFE_ARCHIVE");
      fields.set(line.slice(0, i), line.slice(i + 3));
    }
    const name = fields.get("Path") ?? "",
      size = Number(fields.get("Size"));
    const linked = (field: string) => {
      const value = fields.get(field)?.trim();
      return value !== undefined && value !== "" && value !== "-";
    };
    for (const part of name.split(/[\\/]/)) component(part);
    const key = name.toLowerCase().replaceAll("\\", "/");
    if (
      seen.has(key) ||
      /^[\-@]/.test(name) ||
      fields.get("Encrypted") === "+" ||
      fields.get("Split Before") === "+" ||
      fields.get("Split After") === "+" ||
      linked("Symbolic Link") ||
      linked("Hard Link") ||
      linked("Copy Link") ||
      /^[^ ]*l[rwx-]{9}/.test(fields.get("Attributes") ?? "")
    )
      throw Error("UNSAFE_ARCHIVE");
    seen.add(key);
    if (fields.get("Folder") === "+") return [];
    total += size;
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > maxEntry ||
      total > maxTotal ||
      !/\.(?:cbz|png|jpe?g|webp)$|(?:^|[\\/])ComicInfo\.xml$/i.test(name)
    )
      throw Error("UNSAFE_ARCHIVE");
    return [{ name, size }];
  });
}
export async function prepareArchive(path: string, g: Grant, title: Title) {
  const a = g.archive;
  if (!a || (await fileHash(path)) !== g.sha256) throw Error("CHECKSUM");
  const mangaVolume = g.kind === "manga" && !!g.sidecar?.startsWith("volume-");
  const common = ["-sccUTF-8", "-p-", "-bd", "-spd", "-mmt=1", "--", path];
  const result = await run(executable, ["l", "-ba", "-slt", ...common], {
    timeout: 20000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  const entries = listing(result.stdout, { mangaVolume });
  const extract = async (file: { name: string; size: number }) => {
    const { stdout } = await run(executable, ["e", "-so", ...common, file.name], {
      timeout: 20000,
      maxBuffer: file.size + 1,
      encoding: "buffer",
      windowsHide: true,
    });
    if (stdout.length !== file.size) throw Error("UNSAFE_ARCHIVE");
    return stdout;
  };
  if (a.member) {
    const f = entries.find((r) => r.name === a.member && /\.cbz$/i.test(r.name));
    if (!f) throw Error("BAD_MANIFEST");
    const bytes = await extract(f);
    if (digest(bytes) !== a.sha256) throw Error("CHECKSUM");
    await inspectBook(bytes, { mangaVolume });
    return bytes;
  }
  if (entries.some((f) => f.size > 16 * mib || /\.cbz$/i.test(f.name))) throw Error("UNSAFE_ARCHIVE");
  const pages = entries
    .filter((f) => !f.name.toLowerCase().endsWith(".xml"))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  if (!pages.length || pages.length > 499) throw Error("UNSAFE_ARCHIVE");
  const files: Record<string, Uint8Array> = {};
  for (const file of pages) {
    const bytes = await extract(file);
    files[String(Object.keys(files).length + 1).padStart(4, "0") + "." + imageFormat(bytes)] = bytes;
  }
  const existing = entries.filter((f) => /\.xml$/i.test(f.name));
  if (existing.length > 1) throw Error("BAD_METADATA");
  if (existing.length) files["ComicInfo.xml"] = await extract(existing[0]);
  else {
    if (title.kind === "manga" || g.sidecar) throw Error("BAD_METADATA");
    const series = title.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    files["ComicInfo.xml"] = strToU8(
      "<ComicInfo><Series>" +
        series +
        "</Series><Year>" +
        g.year +
        "</Year><Number>" +
        g.unit +
        "</Number><PageCount>" +
        pages.length +
        "</PageCount></ComicInfo>",
    );
  }
  const bytes = Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
  await inspectBook(bytes, { mangaVolume });
  return bytes;
}
