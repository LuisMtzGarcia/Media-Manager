import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { strToU8 } from "fflate";
import { capacity, component, fileHash } from "./storage";
import { digest } from "./state";
import type { Grant } from "./grants";
import type { Title } from "./catalog";
import {
  BOOK_LIMIT,
  bookArchiveLimit,
  bookLimits,
  GIF_IMAGE_RE,
  harmlessSideFile,
  inspectBook,
  isUnsafeProgramName,
  normalizeImagePage,
  packBook,
  SUPPORTED_IMAGE_RE,
  UNSUPPORTED_IMAGE_RE,
  unsafeError,
  unsupportedImagePages,
} from "./books";
export { harmlessSideFile } from "./books";

const run = promisify(execFile);
const bundledExecutable = resolve(".tools/archives/Files/7-Zip/7z.exe");
export function archiveExecutable(exists: (path: string) => boolean = existsSync) {
  const candidates = [
    process.env.ARCHIVE_7Z,
    bundledExecutable,
    process.env.ProgramFiles && join(process.env.ProgramFiles, "7-Zip", "7z.exe"),
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "7-Zip", "7z.exe"),
    "C:\\Program Files\\7-Zip\\7z.exe",
    "C:\\Program Files (x86)\\7-Zip\\7z.exe",
  ].filter((candidate): candidate is string => !!candidate);
  return candidates.find((candidate) => exists(candidate)) ?? bundledExecutable;
}
const executable = archiveExecutable();
const mib = 1024 ** 2;
const MAX_NESTED_ARCHIVE_BYTES = 2 * 1024 ** 3;
export function listing(
  text: string,
  options?: { mangaVolume?: boolean; dataLength?: number },
) {
  const seen = new Set<string>();
  const maxEntry = options?.mangaVolume ? bookArchiveLimit(true) : BOOK_LIMIT.ordinaryBytes;
  const maxTotal =
    options?.dataLength !== undefined
      ? bookLimits(options.dataLength, options.mangaVolume === true).maxExpandedBytes
      : BOOK_LIMIT.minExpandedBytes;
  let total = 0;
  const blocks = text.replace(/^[\r\n]+|[\r\n]+$/g, "").split(/\r?\n\r?\n/);
  // Bound raw entries while allowing benign release metadata alongside the pages.
  if (blocks.length > BOOK_LIMIT.maxEntries * 2)
    throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-count");
  return blocks.flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const fields = new Map<string, string>();
    for (const line of lines) {
      const i = line.indexOf(" = ");
      if (i <= 0 || fields.has(line.slice(0, i)))
        throw unsafeError("UNSAFE_ARCHIVE", "rar-listing-format", line.slice(0, 80));
      fields.set(line.slice(0, i), line.slice(i + 3));
    }
    const name = fields.get("Path") ?? "",
      size = Number(fields.get("Size"));
    const linked = (field: string) => {
      const value = fields.get(field)?.trim();
      return value !== undefined && value !== "" && value !== "-";
    };
    if (/[\p{Cc}\p{Cf}]/u.test(name))
      throw unsafeError("UNSAFE_ARCHIVE", "rar-name", name);
    const parts = name.split(/[\\/]/);
    for (const part of parts) component(part);
    const key = name.toLowerCase().replaceAll("\\", "/");
    if (seen.has(key))
      throw unsafeError("UNSAFE_ARCHIVE", "rar-duplicate-entry", name);
    if (/^[-@]/.test(name))
      throw unsafeError("UNSAFE_ARCHIVE", "rar-name", name);
    if (
      fields.get("Encrypted") === "+" ||
      fields.get("Split Before") === "+" ||
      fields.get("Split After") === "+" ||
      linked("Symbolic Link") ||
      linked("Hard Link") ||
      linked("Copy Link") ||
      /^[^ ]*l[rwx-]{9}/.test(fields.get("Attributes") ?? "")
    )
      throw unsafeError("UNSAFE_ARCHIVE", "rar-link-encrypted-split", name);
    seen.add(key);
    if (fields.get("Folder") === "+") return [];
    if (!Number.isSafeInteger(size) || size < 0)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-size", name);
    // Ignore inconsequential release metadata without weakening page checks.
    // Visible GIF files remain page candidates so normalization can validate/expand them.
    const sideGif =
      GIF_IMAGE_RE.test(name) &&
      parts.some(
        (part) =>
          part.startsWith(".") || part.toLowerCase() === "__macosx",
      );
    if (harmlessSideFile(parts) && (!GIF_IMAGE_RE.test(name) || sideGif)) return [];
    total += size;
    if (size <= 0 || size > maxEntry)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-size", name);
    if (total > maxTotal)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", name);
    if (!/\.(?:cbz|png|jpe?g|webp|gif)$|(?:^|[\\/])ComicInfo\.xml$/i.test(name))
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-type", name);
    return [{ name, size }];
  });
}
export type RarPage = { path: string; base: string; bytes: Buffer };

export type RarLimits = {
  maxEntries: number;
  maxEntryBytes: number;
  maxExpandedBytes: number;
  maxRatio: number;
  maxXmlBytes: number;
  workDir?: string;
};

function validRarPart(part: string, benign: boolean) {
  return (
    !!part &&
    part.length <= 1024 &&
    part !== "." &&
    part !== ".." &&
    (!part.startsWith(".") || benign) &&
    (benign || (!part.startsWith(" ") && !part.endsWith(".") && !part.endsWith(" "))) &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(part) &&
    (benign || !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
  );
}

function parseRarListing(text: string, limits: RarLimits) {
  const blocks = text.replace(/^[\r\n]+|[\r\n]+$/g, "").split(/\r?\n\r?\n/);
  if (!blocks.length || blocks.length > limits.maxEntries + 1)
    throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-count");
  const seen = new Set<string>();
  const entries: { name: string; base: string; size: number; path: string }[] = [];
  let total = 0;
  let count = 0;
  let xmlCount = 0;
  for (const block of blocks) {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const i = line.indexOf(" = ");
      if (i <= 0 || fields.has(line.slice(0, i)))
        throw unsafeError("UNSAFE_ARCHIVE", "rar-listing-format", line.slice(0, 80));
      fields.set(line.slice(0, i), line.slice(i + 3));
    }
    const name = fields.get("Path") ?? "";
    if (
      !name ||
      name.length > 1024 ||
      name.startsWith("/") ||
      name.startsWith("\\") ||
      /[\p{Cc}\p{Cf}]/u.test(name) ||
      /^[-@]/.test(name)
    )
      throw unsafeError("UNSAFE_ARCHIVE", "rar-name", name);
    const linked = (field: string) => {
      const value = fields.get(field)?.trim();
      return value !== undefined && value !== "" && value !== "-";
    };
    if (
      fields.get("Encrypted") === "+" ||
      fields.get("Split Before") === "+" ||
      fields.get("Split After") === "+" ||
      linked("Symbolic Link") ||
      linked("Hard Link") ||
      linked("Copy Link") ||
      /^[^ ]*l[rwx-]{9}/.test(fields.get("Attributes") ?? "")
    )
      throw unsafeError("UNSAFE_ARCHIVE", "rar-link-encrypted-split", name);
    const parts = name.split(/[\\/]/);
    const base = parts[parts.length - 1] ?? "";
    const lower = base.toLowerCase();
    const isNested = /\.(?:cbz|cbr|zip|rar)$/.test(lower);
    const isImage = SUPPORTED_IMAGE_RE.test(lower);
    const isUnsupported = UNSUPPORTED_IMAGE_RE.test(lower);
    const isComicInfo = lower === "comicinfo.xml";
    const program = isUnsafeProgramName(lower);
    const invalidImageName = /\.(?:jpe?g|png|webp|gif)\.\s*$/i.test(lower);
    const benign =
      !invalidImageName &&
      (harmlessSideFile(parts) ||
        (!isImage && !isNested && !isComicInfo && !program && !isUnsupported));
    if (
      !parts.length ||
      parts.some((part) => !validRarPart(part, benign || isUnsupported))
    )
      throw unsafeError("UNSAFE_PATH", "rar-path", name);
    const key = name.toLowerCase().replaceAll("\\", "/");
    if (seen.has(key)) throw unsafeError("UNSAFE_ARCHIVE", "rar-duplicate-entry", name);
    seen.add(key);
    if (fields.get("Folder") === "+") continue;
    const size = Number(fields.get("Size"));
    if (!Number.isSafeInteger(size) || size < 0)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-size", name);
    const packed = Number(fields.get("Packed Size"));
    const ratioOk =
      Number.isSafeInteger(packed) &&
      packed >= 0 &&
      size <= Math.max(1024, packed * limits.maxRatio);
    if (benign && !isUnsupported) {
      if (++count > limits.maxEntries)
        throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-count", name);
      total += size;
      if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
        throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", name);
      if (!ratioOk) throw unsafeError("UNSAFE_ARCHIVE", "rar-ratio-limit", name);
      continue;
    }
    if (isComicInfo) {
      if (++xmlCount > 1 || size <= 0 || size > limits.maxXmlBytes) throw Error("BAD_METADATA");
      total += size;
      if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
        throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", name);
      continue;
    }
    if (!isImage && !isNested && !isUnsupported)
      throw unsafeError("UNSAFE_ARCHIVE", program ? "rar-program" : "rar-entry-type", name);
    if (size <= 0 || size > (isNested ? MAX_NESTED_ARCHIVE_BYTES : limits.maxEntryBytes))
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-size", name);
    if (++count > limits.maxEntries)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-count", name);
    total += size;
    if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", name);
    if (!ratioOk) throw unsafeError("UNSAFE_ARCHIVE", "rar-ratio-limit", name);
    entries.push({ name, base, size, path: parts.join("/") });
  }
  return { entries, total };
}

export async function readRarPages(data: Buffer, limits: RarLimits): Promise<RarPage[]> {
  const rar4 = Buffer.from("526172211a0700", "hex");
  const rar5 = Buffer.from("526172211a070100", "hex");
  if (!data.subarray(0, 7).equals(rar4) && !data.subarray(0, 8).equals(rar5))
    throw unsafeError("UNSAFE_ARCHIVE", "rar-magic");
  if (!limits.workDir) throw unsafeError("UNSAFE_PATH", "rar-workdir");
  const base = limits.workDir;
  let baseStat: Awaited<ReturnType<typeof lstat>>;
  try {
    baseStat = await lstat(base);
  } catch {
    throw Error("VOLUME_OFFLINE");
  }
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink())
    throw unsafeError("UNSAFE_PATH", "rar-workdir-type");
  let real: string;
  try {
    real = await realpath(base);
  } catch {
    throw Error("VOLUME_OFFLINE");
  }
  if (real.toLowerCase() !== base.toLowerCase())
    throw unsafeError("UNSAFE_PATH", "rar-workdir-realpath");
  let space: Awaited<ReturnType<typeof statfs>>;
  try {
    space = await statfs(base);
  } catch {
    throw Error("VOLUME_OFFLINE");
  }
  capacity(space.bavail * space.bsize, data.length * 2);
  let dir: string;
  try {
    dir = await mkdtemp(join(base, "mm-book-rar-"));
  } catch {
    throw Error("VOLUME_OFFLINE");
  }
  const path = join(dir, "book.cbr");
  try {
    await writeFile(path, data, { flag: "wx" });
    const common = ["-sccUTF-8", "-p-", "-bd", "-spd", "-mmt=1", "--", path];
    let listed: string;
    try {
      const result = await run(executable, ["l", "-ba", "-slt", ...common], {
        timeout: 30000,
        maxBuffer: 4 * mib,
        windowsHide: true,
      });
      listed = result.stdout;
    } catch {
      throw unsafeError("UNSAFE_ARCHIVE", "rar-list");
    }
    const { entries, total: listedExpanded } = parseRarListing(listed, limits);
    capacity(space.bavail * space.bsize, Math.max(data.length * 2, data.length + listedExpanded));
    const extractDir = join(dir, "extract");
    await mkdir(extractDir, { recursive: true });
    const extractionTimeout = Math.max(
      120000,
      120000 + Math.ceil(data.length / (10 * 1024 ** 2)) * 1000,
    );
    try {
      await run(
        executable,
        [
          "x",
          "-y",
          `-o${extractDir}`,
          "-sccUTF-8",
          "-p-",
          "-bd",
          "-spd",
          "-mmt=1",
          "--",
          path,
        ],
        { timeout: extractionTimeout, maxBuffer: 4 * mib, windowsHide: true },
      );
    } catch {
      throw unsafeError("UNSAFE_ARCHIVE", "rar-extract");
    }
    const pages: RarPage[] = [];
    let extracted = 0;
    for (const entry of entries) {
      let bytes: Buffer;
      try {
        bytes = await readFile(join(extractDir, ...entry.path.split("/")));
      } catch {
        throw unsafeError("UNSAFE_ARCHIVE", "rar-extract-entry", entry.name);
      }
      if (bytes.length !== entry.size)
        throw unsafeError("UNSAFE_ARCHIVE", "rar-extract-size", entry.name);
      extracted += bytes.length;
      if (extracted > limits.maxExpandedBytes)
        throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", entry.name);
      pages.push({ path: entry.path, base: entry.base, bytes });
    }
    return pages;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
}

function updateComicInfoPageCount(xml: Buffer, pages: number) {
  const text = xml.toString("utf8");
  let updated: string;
  if (/<PageCount(?:\s[^>]*)?>[\s\S]*?<\/PageCount>/i.test(text)) {
    updated = text.replace(
      /(<PageCount(?:\s[^>]*)?>)[\s\S]*?(<\/PageCount>)/i,
      `$1${pages}$2`,
    );
  } else if (/<\/ComicInfo>/i.test(text)) {
    updated = text.replace(/<\/ComicInfo>/i, `<PageCount>${pages}</PageCount></ComicInfo>`);
  } else {
    return xml;
  }
  return updated === text ? xml : Buffer.from(updated, "utf8");
}

export async function prepareArchive(path: string, g: Grant, title: Title) {
  const a = g.archive;
  if (!a || (await fileHash(path)) !== g.sha256) throw Error("CHECKSUM");
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink())
    throw unsafeError("UNSAFE_PATH", "archive-path", path);
  const mangaVolume = g.kind === "manga" && !!g.sidecar?.startsWith("volume-");
  const limits = bookLimits(info.size, mangaVolume);
  const common = ["-sccUTF-8", "-p-", "-bd", "-spd", "-mmt=1", "--", path];
  const result = await run(executable, ["l", "-ba", "-slt", ...common], {
    timeout: 20000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  const entries = listing(result.stdout, { mangaVolume, dataLength: info.size });
  let extracted = 0;
  const extract = async (file: { name: string; size: number }) => {
    extracted += file.size;
    if (extracted > limits.maxExpandedBytes)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-expanded-limit", file.name);
    const { stdout } = await run(executable, ["e", "-so", ...common, file.name], {
      timeout: 20000,
      maxBuffer: file.size + 1,
      encoding: "buffer",
      windowsHide: true,
    });
    if (stdout.length !== file.size)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-extract-size", file.name);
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
  const badEntry = entries.find((f) => f.size > 16 * mib || /\.cbz$/i.test(f.name));
  if (badEntry)
    throw unsafeError("UNSAFE_ARCHIVE", "rar-entry-size-or-type", badEntry.name);
  const pageEntries = entries.filter((f) => !f.name.toLowerCase().endsWith(".xml"));
  const pageLikeGif = new Set(
    [
      ...unsupportedImagePages(
        pageEntries
          .filter((f) => /\.(?:jpe?g|png|webp|gif)$/i.test(f.name))
          .map((f) => {
            const base = f.name.split(/[\\/]/).at(-1) ?? f.name;
            const lower = base.toLowerCase();
            return {
              path: f.name.replaceAll("\\", "/"),
              base,
              supported: SUPPORTED_IMAGE_RE.test(lower),
              unsupported: UNSUPPORTED_IMAGE_RE.test(lower),
            };
          }),
      ).values(),
    ].flat(),
  );
  const pages = pageEntries
    .filter(
      (f) =>
        !GIF_IMAGE_RE.test(f.name) ||
        pageLikeGif.has(f.name.replaceAll("\\", "/")),
    )
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  // The normalized CBZ adds ComicInfo.xml, so pages must leave room in BOOK_LIMIT.maxEntries.
  if (!pages.length || pages.length >= BOOK_LIMIT.maxEntries)
    throw unsafeError("UNSAFE_ARCHIVE", "rar-page-count", pages[0]?.name);
  const files: Record<string, Uint8Array> = {};
  let outputPages = 0;
  for (const file of pages) {
    const bytes = await extract(file);
    let normalized: { bytes: Buffer; ext: string }[];
    try {
      normalized = await normalizeImagePage(bytes);
    } catch (error) {
      if (GIF_IMAGE_RE.test(file.name))
        throw unsafeError("UNSAFE_ARCHIVE", "unsupported-image-page", file.name);
      throw error;
    }
    if (outputPages + normalized.length >= BOOK_LIMIT.maxEntries)
      throw unsafeError("UNSAFE_ARCHIVE", "rar-page-count", file.name);
    for (const item of normalized) {
      files[String(++outputPages).padStart(4, "0") + "." + item.ext] = item.bytes;
    }
  }
  const existing = entries.filter((f) => /\.xml$/i.test(f.name));
  if (existing.length > 1) throw Error("BAD_METADATA");
  const generated = () => {
    const series = title.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    return strToU8(
      "<ComicInfo><Series>" +
        series +
        "</Series><Year>" +
        g.year +
        "</Year><Number>" +
        g.unit +
        "</Number><PageCount>" +
        outputPages +
        "</PageCount></ComicInfo>",
    );
  };
  // Scraped ComicInfo in comic archives often omits Number/Year or uses a series
  // variant; rebuild it from the authorized grant instead of preserving it.
  if (title.kind === "comic") files["ComicInfo.xml"] = generated();
  else if (existing.length)
    files["ComicInfo.xml"] = updateComicInfoPageCount(
      await extract(existing[0]),
      outputPages,
    );
  else {
    if (title.kind === "manga" || g.sidecar) throw Error("BAD_METADATA");
    files["ComicInfo.xml"] = generated();
  }
  const bytes = packBook(files);
  await inspectBook(bytes, { mangaVolume });
  return bytes;
}
