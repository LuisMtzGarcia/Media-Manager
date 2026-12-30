import { strToU8 } from "fflate";
import type { Entry } from "yauzl";
import { harmlessSideFile, readRarPages } from "./archives";
import { parseMangaFile } from "./book-feed-match";
import { normalize as normalizeText, titleBookStatus, type Title } from "./catalog";
import {
  bookLimits,
  extractBookEntry,
  openBookZip,
  packBook,
  parseComicInfo,
  validateImagePage,
} from "./books";
import { parseMangaPageLabelRange } from "./manga-quality-measure";

type Page = {
  parent: string;
  base: string;
  bytes: Buffer;
  order?: string;
  nested?: boolean;
};

const GENERIC_LABEL_TOKENS = new Set([
  "page",
  "pages",
  "p",
  "pg",
  "cover",
  "covers",
  "front",
  "back",
  "inside",
  "scan",
  "scans",
  "scanner",
  "scanlation",
  "translated",
  "translation",
  "digital",
  "digitalrip",
  "raw",
  "raws",
  "hd",
  "sd",
  "web",
  "webrip",
  "retail",
  "repack",
  "fixed",
  "comic",
  "comics",
  "manga",
  "manhwa",
  "manhua",
  "english",
  "eng",
  "en",
  "jp",
  "jpn",
  "japanese",
  "color",
  "colored",
  "colour",
  "c2c",
  "cbz",
  "cbr",
  "zip",
  "rar",
  "volume",
  "vol",
  "chapter",
  "chap",
  "ch",
  "issue",
  "part",
  "pt",
  "the",
  "and",
  "of",
  "a",
  "an",
  "no",
  "number",
  "series",
  "book",
  "complete",
  "full",
  "bonus",
  "extra",
  "extras",
  "omake",
  "special",
  "group",
  "release",
  "releases",
  "v",
  "c",
  "d",
]);

function benignEntry(parts: string[]) {
  return (
    harmlessSideFile(parts) &&
    !/\.xml$/i.test(parts[parts.length - 1] ?? "")
  );
}

function validEntryPart(part: string, benign: boolean) {
  return (
    !!part &&
    part.length <= 200 &&
    part !== "." &&
    part !== ".." &&
    (!part.startsWith(".") ||
      (benign &&
        (part.toLowerCase() === ".ds_store" ||
          part.startsWith("._")))) &&
    !part.startsWith(" ") &&
    !part.endsWith(".") &&
    !part.endsWith(" ") &&
    !/[\p{Cc}\p{Cf}\\/:*?"<>|]/u.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
  );
}

const MAX_NESTED_ARCHIVE_BYTES = 2 * 1024 ** 3;

async function readArchive(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  depth = 0,
  processingDir?: string,
) {
  const zip = await openBookZip(data);
  const pages: Page[] = [];
  const seen = new Set<string>();
  let xml: { parent: string; bytes: Buffer } | undefined;
  let metronInfo = false;
  let directory: string | undefined;
  let total = 0;
  let count = 0;
  let raw = 0;
  let direct = false;
  let nested = false;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      zip.on("error", () => fail(Error("UNSAFE_ARCHIVE"))).once("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++raw > limits.maxEntries + 1) throw Error("UNSAFE_ARCHIVE");
            const name = e.fileName;
            if (
              !name ||
              name.length > 400 ||
              name.includes("\\") ||
              name.startsWith("/") ||
              /[\p{Cc}\p{Cf}]/u.test(name) ||
              e.generalPurposeBitFlag & 1 ||
              ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000
            )
              throw Error("UNSAFE_ARCHIVE");
            const isDirectory = name.endsWith("/");
            const clean = isDirectory ? name.slice(0, -1) : name;
            const parts = clean.split("/");
            const benign = benignEntry(parts);
            if (!parts.length || parts.some((part) => !validEntryPart(part, benign)))
              throw Error("UNSAFE_ARCHIVE");
            if (isDirectory) {
              if (benign) {
                zip.readEntry();
                return;
              }
              if (parts.length !== 1 || e.uncompressedSize !== 0 || directory !== undefined)
                throw Error("UNSAFE_ARCHIVE");
              directory = parts[0];
              zip.readEntry();
              return;
            }
            if (benign) {
              zip.readEntry();
              return;
            }
            if (((e.externalFileAttributes >>> 16) & 0xf000) === 0x4000 || parts.length > 2)
              throw Error("UNSAFE_ARCHIVE");
            const base = parts[parts.length - 1];
            const parent = parts.length === 2 ? parts[0] : "";
            const key = clean.toLowerCase();
            if (seen.has(key)) throw Error("UNSAFE_ARCHIVE");
            seen.add(key);
            if (base.startsWith(".")) throw Error("UNSAFE_ARCHIVE");
            const lower = base.toLowerCase();
            const isXml = lower === "comicinfo.xml";
            const isImage = /\.(?:jpg|jpeg|png|webp)$/.test(lower);
            const isMetronInfo = parent === "" && base === "MetronInfo.xml";
            const isNested = /\.(?:cbz|cbr)$/.test(lower);
            if (!isXml && !isImage && !isMetronInfo && !isNested) throw Error("UNSAFE_ARCHIVE");
            if (!isXml && ++count > limits.maxEntries) throw Error("UNSAFE_ARCHIVE");
            if (isNested) {
              if (depth >= 1) throw Error("UNSAFE_ARCHIVE");
              if (
                !Number.isSafeInteger(e.uncompressedSize) ||
                e.uncompressedSize <= 0 ||
                e.uncompressedSize > MAX_NESTED_ARCHIVE_BYTES ||
                e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
              )
                throw Error("UNSAFE_ARCHIVE");
              total += e.uncompressedSize;
              if (total > limits.maxExpandedBytes) throw Error("UNSAFE_ARCHIVE");
              const bytes = await extractBookEntry(zip, e);
              if (lower.endsWith(".cbz")) {
                const inner = await readArchive(bytes, limits, depth + 1, processingDir);
                for (const page of inner.pages) {
                  pages.push({
                    parent,
                    base: page.base,
                    bytes: page.bytes,
                    order: key + "/" + (page.order ?? page.base),
                    nested: true,
                  });
                }
                total += inner.pages.reduce((sum, page) => sum + page.bytes.length, 0);
              } else {
                if (!processingDir) throw Error("UNSAFE_PATH");
                const inner = await readRarPages(bytes, {
                  maxEntries: limits.maxEntries,
                  maxEntryBytes: limits.maxEntryBytes,
                  maxExpandedBytes: limits.maxExpandedBytes,
                  maxRatio: limits.maxRatio,
                  maxXmlBytes: limits.maxXmlBytes,
                  workDir: processingDir,
                });
                for (const page of inner) {
                  pages.push({
                    parent,
                    base: page.base,
                    bytes: page.bytes,
                    order: key + "/" + page.path,
                    nested: true,
                  });
                }
                total += inner.reduce((sum, page) => sum + page.bytes.length, 0);
              }
              if (pages.length > limits.maxEntries || total > limits.maxExpandedBytes)
                throw Error("UNSAFE_ARCHIVE");
              nested = true;
              zip.readEntry();
              return;
            }
            total += e.uncompressedSize;
            if (
              e.uncompressedSize <= 0 ||
              e.uncompressedSize > limits.maxEntryBytes ||
              total > limits.maxExpandedBytes ||
              e.uncompressedSize > Math.max(1024, e.compressedSize * limits.maxRatio)
            )
              throw Error("UNSAFE_ARCHIVE");
            if ((isXml || isMetronInfo) && e.uncompressedSize > limits.maxXmlBytes)
              throw Error("BAD_METADATA");
            const bytes = await extractBookEntry(zip, e);
            if (isXml) {
              if (xml) throw Error("BAD_METADATA");
              xml = { parent, bytes };
            } else if (isMetronInfo) {
              if (metronInfo) throw Error("UNSAFE_ARCHIVE");
              metronInfo = true;
            } else {
              direct = true;
              pages.push({ parent, base, bytes });
            }
            zip.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  if (!pages.length) throw Error("BAD_METADATA");
  if (direct && nested) throw Error("UNSAFE_ARCHIVE");
  const parent = pages[0].parent;
  if (pages.some((page) => page.parent !== parent)) throw Error("UNSAFE_ARCHIVE");
  if (directory !== undefined && directory !== parent) throw Error("UNSAFE_ARCHIVE");
  if (xml && xml.parent !== "" && xml.parent !== parent) throw Error("UNSAFE_ARCHIVE");
  return { pages, xml: xml?.bytes };
}

function existingMetadata(
  xml: Buffer,
  title: Title,
  unit: number,
  english: boolean,
  pages: number,
  allowUnusableNumber = false,
) {
  const info = parseComicInfo(xml.toString(), { allowUnusableNumber, allowMissingYear: true });
  // An ongoing comic's later issues carry a cover year after the series year.
  // A missing Year is filled from the approved plan; a present wrong year is rejected.
  const coverYear = info.Year;
  const yearMatches =
    !Number.isSafeInteger(coverYear) ||
    coverYear === title.year ||
    (title.kind === "comic" &&
      titleBookStatus(title) === "ongoing" &&
      coverYear > title.year);
  const numberMatches = allowUnusableNumber
    ? !Number.isSafeInteger(info.Number) || info.Number === unit
    : info.Number === unit;
  if (
    (info.Series !== title.name && !(title.aliases ?? []).includes(info.Series)) ||
    !numberMatches ||
    !yearMatches ||
    !Number.isSafeInteger(Number(info.PageCount)) ||
    Number(info.PageCount) !== pages
  )
    throw Error("BAD_METADATA");
  let language: string | undefined;
  if (info.LanguageISO !== undefined) {
    if (typeof info.LanguageISO !== "string") throw Error("BAD_METADATA");
    const value = info.LanguageISO.trim();
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value)) throw Error("BAD_METADATA");
    language = /^en(?:-|$)/i.test(value) ? "en" : value;
  }
  if (title.kind === "manga") {
    if (!english) throw Error("BAD_METADATA");
    if (language !== undefined && language !== "en") throw Error("BAD_METADATA");
    language = "en";
  } else if (english) {
    if (language !== undefined && language !== "en") throw Error("BAD_METADATA");
    language = "en";
  }
  return language;
}

function labelTokens(label: string) {
  const text = label.replaceAll("&", " and ");
  return (text.match(/\p{L}+|\p{N}+/gu) ?? []).map(
    (token) => normalizeText(token) || token.toLowerCase(),
  );
}

function findTitleMatch(tokens: string[], candidates: string[][]) {
  let found: { start: number; end: number } | undefined;
  for (const needle of candidates) {
    for (let start = 0; start + needle.length <= tokens.length; start++) {
      if (!needle.every((token, index) => tokens[start + index] === token)) continue;
      if (
        !found ||
        start < found.start ||
        (start === found.start && needle.length > found.end - found.start)
      )
        found = { start, end: start + needle.length };
      break;
    }
  }
  return found;
}

function collectLabelNumbers(
  text: string,
  volume: Set<number>,
  chapter: Set<number>,
  issue: Set<number>,
) {
  const add = (set: Set<number>, raw: string) => {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) set.add(value);
  };
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])(?:volume|vol|v)\.?\s*#?0*(\d{1,4})(?![\p{L}\p{N}])/giu,
  ))
    add(volume, match[1]);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])(?:chapter|chap|ch|c)\.?\s*#?0*(\d{1,4})(?:[x.-]\d{1,4})?(?![\p{L}\p{N}])/giu,
  ))
    add(chapter, match[1]);
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])(?:issue)\.?\s*#?0*(\d{1,4})(?![\p{L}\p{N}])/giu))
    add(issue, match[1]);
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])#\s*0*(\d{1,4})(?![\p{L}\p{N}])/gu))
    add(issue, match[1]);
}

const MANGA_VOLUME_MIN_PAGES = 40;
const MANGA_FULL_VOLUME_PAGES = 100;

function validateSourceLabels(
  pages: Page[],
  title: Title,
  unit: number,
  oneShot = false,
  sourceName?: string,
  volumeContext = false,
) {
  const candidates = [title.name, ...(title.aliases ?? [])]
    .map((name) => labelTokens(name))
    .filter((tokens) => tokens.length > 0);
  const leaf = sourceName
    ? (sourceName.replaceAll("\\", "/").split("/").at(-1) ?? "")
    : "";
  const pageLabels = pages
    .filter((page) => !page.nested)
    .map((page) => page.base.replace(/\.(?:jpe?g|png|webp)$/i, ""));
  const archive = {
    volume: new Set<number>(),
    chapter: new Set<number>(),
    issue: new Set<number>(),
  };
  const pageVolume = new Set<number>();
  const chapterVolume = new Set<number>();
  const pageChapter = new Set<number>();
  const pageIssue = new Set<number>();
  const collect = (
    raw: string,
    sets: { volume: Set<number>; chapter: Set<number>; issue: Set<number> },
  ) => {
    const tokens = labelTokens(raw);
    const match = findTitleMatch(tokens, candidates);
    if (match) {
      const next = tokens[match.end];
      // A one-shot graphic novel's page scans may append the page number
      // directly after the title; that is pagination, not an issue number.
      if (!oneShot && next && /^\d+$/.test(next) && !/^(?:19|20)\d{2}$/.test(next)) {
        const value = Number(next);
        if (Number.isSafeInteger(value) && value > 0 && value <= 9999) sets.issue.add(value);
      }
    } else if (
      tokens.some(
        (token) => /\p{L}/u.test(token) && token.length >= 3 && !GENERIC_LABEL_TOKENS.has(token),
      )
    ) {
      throw Error("BAD_METADATA");
    }
    collectLabelNumbers(raw, sets.volume, sets.chapter, sets.issue);
  };
  let sourceVolume: number | undefined;
  if (leaf) {
    const parsed = parseMangaFile(title, leaf);
    if (parsed?.kind === "volume") sourceVolume = parsed.number;
    const sourceLabel = {
      volume: new Set<number>(),
      chapter: new Set<number>(),
      issue: new Set<number>(),
    };
    collect(leaf, sourceLabel);
  }
  if (pages[0].parent) collect(pages[0].parent, archive);
  for (const raw of pageLabels) {
    const local = {
      volume: new Set<number>(),
      chapter: new Set<number>(),
      issue: new Set<number>(),
    };
    collect(raw, local);
    for (const value of local.chapter) pageChapter.add(value);
    for (const value of local.issue) pageIssue.add(value);
    // On a page that names a chapter, a volume tag describes that chapter's
    // original volume (for example "c001 (v01)" in a collected edition), not
    // the volume file being normalized. Plain page volume labels still identify
    // the archive.
    const target = local.chapter.size ? chapterVolume : pageVolume;
    for (const value of local.volume) target.add(value);
  }
  if (title.kind !== "manga") {
    const volume = new Set([...archive.volume, ...pageVolume, ...chapterVolume]);
    const chapter = new Set([...archive.chapter, ...pageChapter]);
    const issue = new Set([...archive.issue, ...pageIssue]);
    if ([volume, chapter, issue].some((set) => set.size > 1)) throw Error("BAD_METADATA");
    if (volume.size === 1) {
      if (!volume.has(unit)) throw Error("BAD_METADATA");
      return;
    }
    for (const set of [chapter, issue]) {
      if (set.size === 1 && !set.has(unit)) throw Error("BAD_METADATA");
    }
    return;
  }
  if (sourceVolume !== undefined && sourceVolume !== unit) throw Error("BAD_METADATA");
  if ([archive.volume, archive.issue].some((set) => set.size > 1)) throw Error("BAD_METADATA");
  if (archive.volume.size === 1 && !archive.volume.has(unit)) throw Error("BAD_METADATA");
  if (pageVolume.size > 1) throw Error("BAD_METADATA");
  if (pageVolume.size === 1 && !pageVolume.has(unit)) throw Error("BAD_METADATA");
  const trustedVolume = sourceVolume === unit;
  if (chapterVolume.size > 0) {
    if (!trustedVolume) {
      for (const value of chapterVolume) if (value !== unit) throw Error("BAD_METADATA");
    }
  }
  if (archive.issue.size === 1 && !archive.issue.has(unit) && !trustedVolume)
    throw Error("BAD_METADATA");
  const identifiedVolume =
    sourceVolume !== undefined ||
    archive.volume.size === 1 ||
    pageVolume.size === 1 ||
    chapterVolume.size > 0 ||
    volumeContext;
  if (!identifiedVolume) {
    if (archive.chapter.size > 1) throw Error("BAD_METADATA");
    if (archive.chapter.size === 1 && !archive.chapter.has(unit)) throw Error("BAD_METADATA");
    if (pageIssue.size > 1) throw Error("BAD_METADATA");
    if (pageIssue.size === 1 && !pageIssue.has(unit)) throw Error("BAD_METADATA");
    if (pageChapter.size === 1 && !pageChapter.has(unit)) throw Error("BAD_METADATA");
    if (pageChapter.size > 1) throw Error("BAD_METADATA");
    return;
  }
  if (pages.length < MANGA_VOLUME_MIN_PAGES) throw Error("BAD_METADATA");
  const chapters = new Set([...archive.chapter, ...pageChapter]);
  if (chapters.size > 0) {
    if (chapters.size < 2) throw Error("BAD_METADATA");
  } else if (pages.length < MANGA_FULL_VOLUME_PAGES) {
    throw Error("BAD_METADATA");
  }
}

function comicInfoXml(
  series: string,
  year: number,
  number: number,
  pages: number,
  language: string | undefined,
) {
  const escapeText = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  let xml =
    "<ComicInfo><Series>" +
    escapeText(series) +
    "</Series><Number>" +
    number +
    "</Number><Year>" +
    year +
    "</Year><PageCount>" +
    pages +
    "</PageCount>";
  if (language) xml += "<LanguageISO>" + escapeText(language) + "</LanguageISO>";
  return xml + "</ComicInfo>";
}

export async function normalizeBook(
  data: Buffer,
  title: Title,
  unit: number,
  english: boolean,
  options: {
    oneShot?: boolean;
    collection?: boolean;
    processingDir?: string;
    sourceName?: string;
  } = {},
): Promise<Buffer> {
  if (!title || (title.kind !== "comic" && title.kind !== "manga")) throw Error("WRONG_KIND");
  if (
    !Buffer.isBuffer(data) ||
    typeof title.name !== "string" ||
    !title.name ||
    title.name.length > 220 ||
    /[\p{Cc}\p{Cf}]/u.test(title.name) ||
    !Number.isSafeInteger(title.year) ||
    title.year <= 0 ||
    !Number.isSafeInteger(unit) ||
    unit <= 0 ||
    typeof english !== "boolean"
  )
    throw Error("BAD_METADATA");
  if (title.kind === "manga" && !english) throw Error("BAD_METADATA");
  const mangaVolume = title.kind === "manga" && english;
  const limits = bookLimits(data.length, mangaVolume);
  const { pages, xml } = await readArchive(data, limits, 0, options.processingDir);
  let language: string | undefined;
  const volumeContext = options.collection === true || title.volumesOnly === true;
  if (xml) {
    if (
      title.kind === "manga" &&
      volumeContext &&
      pages.length < MANGA_VOLUME_MIN_PAGES
    )
      throw Error("BAD_METADATA");
    const allowUnusableNumber =
      title.kind === "comic" && (options.oneShot === true || options.collection === true);
    language = existingMetadata(xml, title, unit, english, pages.length, allowUnusableNumber);
  } else {
    validateSourceLabels(
      pages,
      title,
      unit,
      options.oneShot === true,
      typeof options.sourceName === "string" ? options.sourceName : undefined,
      volumeContext,
    );
    language = title.kind === "manga" || english ? "en" : undefined;
  }
  const ordered = [...pages].sort((a, b) => {
    const aKey = a.order ?? a.base;
    const bKey = b.order ?? b.base;
    const left = aKey.toLowerCase();
    const right = bKey.toLowerCase();
    return (
      left.localeCompare(right, "en", { numeric: true }) ||
      (aKey < bKey ? -1 : aKey > bKey ? 1 : 0)
    );
  });
  const files: Record<string, Uint8Array> = {};
  for (let index = 0; index < ordered.length; index++) {
    const page = ordered[index];
    const ext = await validateImagePage(page.bytes, page.base.toLowerCase());
    const suffix = ext === "jpeg" ? "jpg" : ext;
    const labelRange = parseMangaPageLabelRange(page.base);
    const label = labelRange
      ? "-p" +
        String(labelRange.first).padStart(3, "0") +
        "-" +
        String(labelRange.last).padStart(3, "0")
      : "";
    files[String(index + 1).padStart(4, "0") + label + "." + suffix] = page.bytes;
  }
  files["ComicInfo.xml"] = strToU8(comicInfoXml(title.name, title.year, unit, ordered.length, language));
  return packBook(files);
}
