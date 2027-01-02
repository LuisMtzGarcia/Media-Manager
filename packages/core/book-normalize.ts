import { strToU8 } from "fflate";
import type { Entry } from "yauzl";
import { harmlessSideFile, readRarPages } from "./archives";
import { parseMangaFile } from "./book-feed-match";
import { normalize as normalizeText, titleBookStatus, type Title } from "./catalog";
import {
  bookLimits,
  extractBookEntry,
  GIF_IMAGE_RE,
  normalizeGifPage,
  openBookZip,
  packBook,
  parseComicInfo,
  SUPPORTED_IMAGE_RE,
  UNSUPPORTED_IMAGE_RE,
  unsafeError,
  unsupportedImagePages,
  validateImagePage,
  type ImageScanEntry,
} from "./books";
import { parseMangaPageLabelRange } from "./manga-quality-measure";
import {
  hasVolumeLabelToken,
  hasVolumeToken,
  maskVolumeMarkers,
  replaceFormatBrackets,
  volumeMarkers,
} from "./volume-marker";

type Page = {
  parent: string;
  base: string;
  bytes: Buffer;
  order?: string;
  nested?: boolean;
  frames?: Buffer[];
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

function validEntryPart(part: string, benign: boolean, leaf = false) {
  return (
    !!part &&
    part.length <= 200 &&
    part !== "." &&
    part !== ".." &&
    (!part.startsWith(".") ||
      (benign &&
        (part.toLowerCase() === ".ds_store" ||
          (leaf && part.startsWith("._")) ||
          (leaf && part.toLowerCase() === ".nomedia")))) &&
    !part.startsWith(" ") &&
    !part.endsWith(".") &&
    !part.endsWith(" ") &&
    !/[\p{Cc}\p{Cf}\\\\/:*?"<>|]/u.test(part) &&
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
  const gifCandidates: { path: string; page: Page; direct: boolean }[] = [];
  const imageEntries: ImageScanEntry[] = [];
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
      zip.on("error", () => fail(unsafeError("UNSAFE_ARCHIVE", "book-zip-read"))).once("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++raw > limits.maxEntries + 1)
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", e.fileName);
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
              throw unsafeError("UNSAFE_ARCHIVE", "book-name-or-link", name);
            const isDirectory = name.endsWith("/");
            const clean = isDirectory ? name.slice(0, -1) : name;
            const parts = clean.split("/");
            const base = parts[parts.length - 1] ?? "";
            const lower = base.toLowerCase();
            const isUnsupported = UNSUPPORTED_IMAGE_RE.test(lower);
            const benign = benignEntry(parts);
            if (
              !parts.length ||
              parts.some(
                (part, index) =>
                  !validEntryPart(part, benign || isUnsupported, index === parts.length - 1),
              )
            )
              throw unsafeError("UNSAFE_ARCHIVE", "book-path", clean);
            if (isDirectory) {
              if (benign || isUnsupported) {
                zip.readEntry();
                return;
              }
              if (parts.length !== 1 || e.uncompressedSize !== 0 || directory !== undefined)
                throw unsafeError("UNSAFE_ARCHIVE", "book-directory", clean);
              directory = parts[0];
              zip.readEntry();
              return;
            }
            const size = e.uncompressedSize;
            const compressed = e.compressedSize;
            if (
              !Number.isSafeInteger(size) ||
              size < 0 ||
              !Number.isSafeInteger(compressed) ||
              compressed < 0
            )
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-size", clean);
            const isXmlEntry = lower === "comicinfo.xml";
            if (!isXmlEntry && ++count > limits.maxEntries)
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", clean);
            total += size;
            if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
              throw unsafeError("UNSAFE_ARCHIVE", "book-expanded-limit", clean);
            if (benign || isUnsupported) {
              if (size > Math.max(1024, compressed * limits.maxRatio))
                throw unsafeError("UNSAFE_ARCHIVE", "book-ratio-limit", clean);
              if (GIF_IMAGE_RE.test(lower)) {
                const eligible =
                  !base.startsWith(".") &&
                  parts.length <= 2 &&
                  !parts
                    .slice(0, -1)
                    .some(
                      (part) =>
                        part.startsWith(".") || part.toLowerCase() === "__macosx",
                    );
                if (eligible) {
                  if (((e.externalFileAttributes >>> 16) & 0xf000) === 0x4000)
                    throw unsafeError("UNSAFE_ARCHIVE", "book-entry-type-or-depth", clean);
                  const key = clean.toLowerCase();
                  if (seen.has(key))
                    throw unsafeError("UNSAFE_ARCHIVE", "book-duplicate-entry", clean);
                  if (size <= 0 || size > limits.maxEntryBytes)
                    throw unsafeError("UNSAFE_ARCHIVE", "book-entry-size", clean);
                  seen.add(key);
                  const bytes = await extractBookEntry(zip, e);
                  imageEntries.push({
                    path: clean,
                    base,
                    supported: false,
                    unsupported: true,
                  });
                  gifCandidates.push({
                    path: clean,
                    page: {
                      parent: parts.length === 2 ? parts[0] : "",
                      base,
                      bytes,
                    },
                    direct: true,
                  });
                } else {
                  imageEntries.push({
                    path: clean,
                    base,
                    supported: false,
                    unsupported: true,
                  });
                }
                zip.readEntry();
                return;
              }
              if (isUnsupported)
                imageEntries.push({
                  path: clean,
                  base,
                  supported: false,
                  unsupported: true,
                });
              zip.readEntry();
              return;
            }
            if (((e.externalFileAttributes >>> 16) & 0xf000) === 0x4000 || parts.length > 2)
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-type-or-depth", clean);
            const parent = parts.length === 2 ? parts[0] : "";
            const key = clean.toLowerCase();
            if (seen.has(key))
              throw unsafeError("UNSAFE_ARCHIVE", "book-duplicate-entry", clean);
            seen.add(key);
            if (base.startsWith("."))
              throw unsafeError("UNSAFE_ARCHIVE", "book-hidden-entry", clean);
            const isXml = lower === "comicinfo.xml";
            const isImage = SUPPORTED_IMAGE_RE.test(lower);
            const isMetronInfo = parent === "" && base === "MetronInfo.xml";
            const isNested = /\.(?:cbz|cbr)$/.test(lower);
            if (!isXml && !isImage && !isMetronInfo && !isNested)
              throw unsafeError("UNSAFE_ARCHIVE", "book-entry-type", clean);
            if (isNested) {
              if (depth >= 1)
                throw unsafeError("UNSAFE_ARCHIVE", "book-nested-depth", clean);
              if (
                !Number.isSafeInteger(size) ||
                size <= 0 ||
                size > MAX_NESTED_ARCHIVE_BYTES ||
                size > Math.max(1024, compressed * limits.maxRatio)
              )
                throw unsafeError("UNSAFE_ARCHIVE", "book-nested-size-or-ratio", clean);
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
                    ...(page.frames ? { frames: page.frames } : {}),
                  });
                }
                total += inner.pages.reduce((sum, page) => sum + page.bytes.length, 0);
              } else {
                if (!processingDir)
                  throw unsafeError("UNSAFE_PATH", "book-rar-workdir", clean);
                const inner = await readRarPages(bytes, {
                  maxEntries: limits.maxEntries,
                  maxEntryBytes: limits.maxEntryBytes,
                  maxExpandedBytes: limits.maxExpandedBytes,
                  maxRatio: limits.maxRatio,
                  maxXmlBytes: limits.maxXmlBytes,
                  workDir: processingDir,
                });
                for (const page of inner) {
                  const pageLower = page.base.toLowerCase();
                  const innerPath = key + "/" + page.path;
                  if (GIF_IMAGE_RE.test(pageLower)) {
                    imageEntries.push({
                      path: innerPath,
                      base: page.base,
                      supported: false,
                      unsupported: true,
                    });
                    if (
                      !page.base.startsWith(".") &&
                      page.path.split("/").length <= 2 &&
                      !page.path.split("/").some((part) => part.startsWith("."))
                    )
                      gifCandidates.push({
                        path: innerPath,
                        page: {
                          parent,
                          base: page.base,
                          bytes: page.bytes,
                          order: innerPath,
                          nested: true,
                        },
                        direct: false,
                      });
                    continue;
                  }
                  if (UNSUPPORTED_IMAGE_RE.test(pageLower)) {
                    imageEntries.push({
                      path: innerPath,
                      base: page.base,
                      supported: false,
                      unsupported: true,
                    });
                    continue;
                  }
                  if (SUPPORTED_IMAGE_RE.test(pageLower))
                    imageEntries.push({
                      path: innerPath,
                      base: page.base,
                      supported: true,
                      unsupported: false,
                    });
                  pages.push({
                    parent,
                    base: page.base,
                    bytes: page.bytes,
                    order: innerPath,
                    nested: true,
                  });
                }
                total += inner.reduce((sum, page) => sum + page.bytes.length, 0);
              }
              if (pages.length > limits.maxEntries || total > limits.maxExpandedBytes)
                throw unsafeError("UNSAFE_ARCHIVE", "book-expanded-limit", clean);
              nested = true;
              zip.readEntry();
              return;
            }
            if (
              size <= 0 ||
              size > limits.maxEntryBytes ||
              size > Math.max(1024, compressed * limits.maxRatio)
            )
              throw unsafeError(
                "UNSAFE_ARCHIVE",
                size > limits.maxEntryBytes
                  ? "book-entry-size"
                  : size <= 0
                    ? "book-entry-size"
                    : "book-ratio-limit",
                clean,
              );
            if ((isXml || isMetronInfo) && size > limits.maxXmlBytes)
              throw Error("BAD_METADATA");
            const bytes = await extractBookEntry(zip, e);
            if (isXml) {
              if (xml) throw Error("BAD_METADATA");
              xml = { parent, bytes };
            } else if (isMetronInfo) {
              if (metronInfo)
                throw unsafeError("UNSAFE_ARCHIVE", "book-metron-duplicate", clean);
              metronInfo = true;
            } else {
              direct = true;
              imageEntries.push({
                path: clean,
                base,
                supported: true,
                unsupported: false,
              });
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
  const unsupported = unsupportedImagePages(imageEntries);
  const pageLike = new Set([...unsupported.values()].flat());
  const acceptedGif = new Set<string>();
  for (const candidate of gifCandidates) {
    if (!pageLike.has(candidate.path)) continue;
    try {
      candidate.page.frames = await normalizeGifPage(candidate.page.bytes);
    } catch {
      continue;
    }
    acceptedGif.add(candidate.path);
    pages.push(candidate.page);
    if (candidate.direct) direct = true;
  }
  const firstUnsupported = [...unsupported.values()]
    .flat()
    .find((path) => !acceptedGif.has(path));
  if (firstUnsupported)
    throw unsafeError("UNSAFE_ARCHIVE", "unsupported-image-page", firstUnsupported);
  if (!pages.length) throw Error("BAD_METADATA");
  if (direct && nested)
    throw unsafeError("UNSAFE_ARCHIVE", "book-mixed-layout", pages[0]?.base);
  const parent = pages[0].parent;
  if (pages.some((page) => page.parent !== parent))
    throw unsafeError("UNSAFE_ARCHIVE", "book-mixed-folders", pages[0]?.base);
  if (directory !== undefined && directory !== parent)
    throw unsafeError("UNSAFE_ARCHIVE", "book-directory-mismatch", directory);
  if (xml && xml.parent !== "" && xml.parent !== parent)
    throw unsafeError("UNSAFE_ARCHIVE", "book-xml-folder", parent);
  return { pages, xml: xml?.bytes, hasMetronInfo: metronInfo };
}

function existingMetadata(
  xml: Buffer,
  title: Title,
  unit: number,
  english: boolean,
  pages: number,
  allowUnusableNumber = false,
  expandedPages = pages,
) {
  const info = parseComicInfo(xml.toString(), { allowUnusableNumber, allowMissingYear: true });
  // An ongoing comic's later issues carry a cover year after the series year.
  // A missing Year is filled from the approved plan; a present wrong year is rejected.
  const coverYear = info.Year;
  const status = titleBookStatus(title);
  const coverDelta = Number.isSafeInteger(coverYear)
    ? (coverYear as number) - title.year
    : 0;
  const maxDrift = Math.max(5, Math.ceil(unit / 5));
  const yearMatches =
    !Number.isSafeInteger(coverYear) ||
    coverYear === title.year ||
    (title.kind === "comic" &&
      (status === "ongoing" || status === "finished"
        ? coverDelta === 1 ||
          (coverDelta > 1 &&
            coverDelta <= maxDrift &&
            unit > coverDelta * 2)
        : coverDelta === 1));
  const numberMatches = allowUnusableNumber
    ? !Number.isSafeInteger(info.Number) || info.Number === unit
    : info.Number === unit;
  if (
    (info.Series !== title.name && !(title.aliases ?? []).includes(info.Series)) ||
    !numberMatches ||
    !yearMatches ||
    !Number.isSafeInteger(Number(info.PageCount)) ||
    (Number(info.PageCount) !== pages && Number(info.PageCount) !== expandedPages)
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
    if (!needle.length || needle.length > tokens.length) continue;
    if (!needle.every((token, index) => tokens[index] === token)) continue;
    if (!found || needle.length > found.end) {
      found = { start: 0, end: needle.length };
    }
  }
  return found;
}

function isAmbiguousSingleWordBook(tokens: string[], match: { start: number; end: number } | undefined) {
  return (
    !!match &&
    match.end === 1 &&
    /^book$/i.test(tokens[1] ?? "") &&
    /^\d+$/.test(tokens[2] ?? "")
  );
}

function matchedTitlePrefixEnd(title: Title, text: string) {
  let bestEnd = -1;
  for (const name of [title.name, ...(title.aliases ?? [])]) {
    const words = (name.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) =>
      word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    if (!words.length) continue;
    const match = text.match(
      new RegExp("^\\s*" + words.join("[^\\p{L}\\p{N}]+"), "iu"),
    );
    if (match && match[0].length > bestEnd) bestEnd = match[0].length;
  }
  return bestEnd;
}

function hasIssueBefore(prefix: string) {
  return /(?:#\s*0*\d{1,4}|(?<![\p{L}\p{N}])(?:c|ch|chapter|chap|issue|iss)\.?\s*#?0*\d{1,4}(?:[x.-]\d{1,4})?(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])0*\d{1,3}(?![\p{L}\p{N}]))/u.test(
    prefix,
  );
}

function bracketEnclosed(text: string, index: number) {
  const before = text.slice(0, index);
  const lastOpen = Math.max(
    before.lastIndexOf("("),
    before.lastIndexOf("["),
    before.lastIndexOf("{"),
  );
  const lastClose = Math.max(
    before.lastIndexOf(")"),
    before.lastIndexOf("]"),
    before.lastIndexOf("}"),
  );
  return lastOpen > lastClose;
}

function collectLabelNumbers(
  text: string,
  volume: Set<number>,
  chapter: Set<number>,
  issue: Set<number>,
  prefixEnd = 0,
) {
  const add = (set: Set<number>, raw: string) => {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) set.add(value);
  };
  const volumeMarkersFound = volumeMarkers(text).filter(
    (marker) => marker.index >= prefixEnd,
  );
  for (const marker of volumeMarkersFound) add(volume, String(marker.value));
  if (!volumeMarkersFound.length && hasVolumeToken(text.slice(Math.max(0, prefixEnd))))
    volume.add(0);
  const masked = maskVolumeMarkers(text);
  for (const match of masked.matchAll(
    /(?<![\p{L}\p{N}])(?:chapter|chap|ch|c)\.?\s*#?0*(\d{1,4})(?:[x.-]\d{1,4})?(?![\p{L}\p{N}])/giu,
  ))
    add(chapter, match[1]);
  for (const match of masked.matchAll(/(?<![\p{L}\p{N}])(?:issue)\.?\s*#?0*(\d{1,4})(?![\p{L}\p{N}])/giu))
    add(issue, match[1]);
  for (const match of masked.matchAll(/(?<![\p{L}\p{N}])#\s*0*(\d{1,4})(?![\p{L}\p{N}])/gu))
    add(issue, match[1]);
}

const MANGA_VOLUME_MIN_PAGES = 40;
const MANGA_FULL_VOLUME_PAGES = 100;

function assertNoMalformedVolumeLabels(pages: Page[], title: Title) {
  const candidates = [title.name, ...(title.aliases ?? [])]
    .map((name) => labelTokens(name))
    .filter((tokens) => tokens.length > 0);
  const labels = [
    ...(pages[0].parent ? [pages[0].parent] : []),
    ...pages
      .filter((page) => !page.nested)
      .map((page) => page.base.replace(/\.(?:jpe?g|png|webp|gif)$/i, "")),
  ];
  for (const raw of labels) {
    const normalizedRaw = raw.normalize("NFKC");
    const rawMarkers = volumeMarkers(normalizedRaw);
    if (
      rawMarkers.some(
        (marker) =>
          marker.kind === "v" &&
          bracketEnclosed(normalizedRaw, marker.index) &&
          !hasIssueBefore(normalizedRaw.slice(0, marker.index)),
      )
    )
      throw Error("BAD_METADATA");
    const cleaned = replaceFormatBrackets(raw);
    const tokens = labelTokens(cleaned);
    const match = findTitleMatch(tokens, candidates);
    if (isAmbiguousSingleWordBook(tokens, match)) throw Error("BAD_METADATA");
    if (rawMarkers.length) continue;
    const remainderTokens = match ? tokens.slice(match.end) : tokens;
    const remainder = remainderTokens.join(" ");
    if (hasVolumeLabelToken(remainder)) throw Error("BAD_METADATA");
    if (match && remainderTokens.length > 0) {
      const first = remainderTokens[0] ?? "";
      const second = remainderTokens[1] ?? "";
      const clean =
        /^\d+$/.test(first) ||
        (/^(?:issue|iss|ch|chapter|chap|c)$/i.test(first) && /^\d+$/.test(second));
      if (!clean) throw Error("BAD_METADATA");
    }
  }
}

function validateSourceLabels(
  pages: Page[],
  title: Title,
  unit: number,
  oneShot = false,
  sourceName?: string,
  volumeContext = false,
  hasMetronInfo = false,
) {
  const candidates = [title.name, ...(title.aliases ?? [])]
    .map((name) => labelTokens(name))
    .filter((tokens) => tokens.length > 0);
  const leaf = sourceName
    ? (sourceName.replaceAll("\\", "/").split("/").at(-1) ?? "")
    : "";
  const pageLabels = pages
    .filter((page) => !page.nested)
    .map((page) => page.base.replace(/\.(?:jpe?g|png|webp|gif)$/i, ""));
  const pageCount = pages.reduce(
    (sum, page) => sum + (page.frames?.length ?? 1),
    0,
  );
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
    const cleaned = replaceFormatBrackets(raw);
    const tokens = labelTokens(cleaned);
    const match = findTitleMatch(tokens, candidates);
    if (isAmbiguousSingleWordBook(tokens, match)) throw Error("BAD_METADATA");
    const prefixEnd = matchedTitlePrefixEnd(title, cleaned);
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
    collectLabelNumbers(cleaned, sets.volume, sets.chapter, sets.issue, prefixEnd);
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
    if (
      sourceVolume === undefined &&
      !hasMetronInfo &&
      !volumeContext &&
      volume.size === 0 &&
      chapter.size === 0 &&
      issue.size === 0 &&
      unit !== 1
    )
      throw Error("BAD_METADATA");
    // An explicit issue number wins over a run-number volume label.
    if (issue.size === 1) {
      if (!issue.has(unit)) throw Error("BAD_METADATA");
      if (chapter.size === 1 && !chapter.has(unit)) throw Error("BAD_METADATA");
      return;
    }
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
  const explicitIssue = new Set([...archive.issue, ...pageIssue]);
  if (explicitIssue.size === 1) {
    if (!explicitIssue.has(unit)) throw Error("BAD_METADATA");
    const explicitChapter = new Set([...archive.chapter, ...pageChapter]);
    if (explicitChapter.size === 1 && !explicitChapter.has(unit)) throw Error("BAD_METADATA");
    return;
  }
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
  if (pageCount < MANGA_VOLUME_MIN_PAGES) throw Error("BAD_METADATA");
  const chapters = new Set([...archive.chapter, ...pageChapter]);
  if (chapters.size > 0) {
    if (chapters.size < 2) throw Error("BAD_METADATA");
  } else if (pageCount < MANGA_FULL_VOLUME_PAGES) {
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
  const { pages, xml, hasMetronInfo } = await readArchive(data, limits, 0, options.processingDir);
  assertNoMalformedVolumeLabels(pages, title);
  let language: string | undefined;
  const volumeContext = options.collection === true || title.volumesOnly === true;
  const pageCount = pages.reduce(
    (sum, page) => sum + (page.frames?.length ?? 1),
    0,
  );
  if (xml) {
    if (
      title.kind === "manga" &&
      volumeContext &&
      pageCount < MANGA_VOLUME_MIN_PAGES
    )
      throw Error("BAD_METADATA");
    const allowUnusableNumber =
      title.kind === "comic" && (options.oneShot === true || options.collection === true);
    language = existingMetadata(
      xml,
      title,
      unit,
      english,
      pages.length,
      allowUnusableNumber,
      pageCount,
    );
  } else {
    validateSourceLabels(
      pages,
      title,
      unit,
      options.oneShot === true,
      typeof options.sourceName === "string" ? options.sourceName : undefined,
      volumeContext,
      hasMetronInfo,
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
  let outputIndex = 0;
  for (const page of ordered) {
    const labelRange = parseMangaPageLabelRange(page.base);
    const label = labelRange
      ? "-p" +
        String(labelRange.first).padStart(3, "0") +
        "-" +
        String(labelRange.last).padStart(3, "0")
      : "";
    if (page.frames) {
      for (let frameIndex = 0; frameIndex < page.frames.length; frameIndex++) {
        if (++outputIndex > limits.maxEntries)
          throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", page.base);
        const frameLabel = frameIndex === 0 ? label : "";
        files[String(outputIndex).padStart(4, "0") + frameLabel + ".png"] =
          page.frames[frameIndex]!;
      }
      continue;
    }
    const ext = await validateImagePage(page.bytes, page.base.toLowerCase());
    const suffix = ext === "jpeg" ? "jpg" : ext;
    if (++outputIndex > limits.maxEntries)
      throw unsafeError("UNSAFE_ARCHIVE", "book-entry-count", page.base);
    files[String(outputIndex).padStart(4, "0") + label + "." + suffix] = page.bytes;
  }
  files["ComicInfo.xml"] = strToU8(comicInfoXml(title.name, title.year, unit, outputIndex, language));
  return packBook(files);
}
