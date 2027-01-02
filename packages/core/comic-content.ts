import type { Entry } from "yauzl";
import { harmlessSideFile, readRarPages } from "./archives";
import { normalize as normalizeText, titleBookStatus, type Title } from "./catalog";
import {
  BOOK_LIMIT,
  bookLimits,
  extractBookEntry,
  GIF_IMAGE_RE,
  isUnsafeProgramName,
  openBookZip,
  parseComicInfo,
  SUPPORTED_IMAGE_RE,
  UNSUPPORTED_IMAGE_RE,
  unsafeError,
  unsupportedImagePages,
  validateGifPage,
  type BookInfo,
  type ImageScanEntry,
} from "./books";
import {
  hasVolumeLabelToken,
  hasVolumeToken,
  maskVolumeMarkers,
  replaceFormatBrackets,
  volumeMarker,
  volumeMarkers,
} from "./volume-marker";

// Content checks for downloaded comic archives. An archive is opened with the
// same bounded ZIP reader used for normalization; no page bytes are decoded
// here except the small ComicInfo metadata and the nested member archives.
export const COMIC_CONTENT_MIN_ISSUE_PAGES = 4;
const COMIC_CONTENT_MIN_SPECIAL_PAGES = 2;
// A standard US comic issue has roughly 20-22 story pages. Fifteen is a
// conservative floor: it rejects a lone issue or a truncated scan substituted
// for a multi-issue run while allowing sparse real scans. Y: The Last Man
// #1-60 is about 1,300-1,500 pages, well above the 900-page floor.
export const COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE = 15;

const MAX_NESTED_ARCHIVE_BYTES = 2 * 1024 ** 3;
const MAX_DEPTH = 2;

export type ComicContentIssue = {
  unit: number;
  path: string;
  pages: number;
  acceptedGifNames?: string[];
};

export type ComicContentReport = {
  ok: boolean;
  reason?: string;
  rule?: string;
  entry?: string;
  mode: "single" | "issues" | "edition";
  completeByEdition: boolean;
  issues: number[];
  pages: number;
  candidates: ComicContentIssue[];
  volumes?: number[];
};

type ZipEntryMeta = {
  name: string;
  base: string;
  parts: string[];
  parent: string;
  kind: "image" | "xml" | "nested" | "unsupported-image" | "gif-image";
  nestedType?: "cbz" | "cbr";
  read: () => Promise<Buffer>;
};

function validPart(part: string, benign: boolean) {
  return (
    !!part &&
    part.length <= 1024 &&
    part !== "." &&
    part !== ".." &&
    (!part.startsWith(".") || benign) &&
    (benign || (!part.startsWith(" ") && !part.endsWith(".") && !part.endsWith(" "))) &&
    !/[\p{Cc}\p{Cf}\\\\/:*?"<>|]/u.test(part) &&
    (benign || !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
  );
}

// One streaming pass over a ZIP's entries. Nested archives and pages are read
// lazily one entry at a time so inspection keeps only the archive plus at most
// one member in memory; extraction keeps only the wanted pages.
async function scanZip(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  onEntry: (entry: ZipEntryMeta) => Promise<void> | void,
): Promise<void> {
  const zip = await openBookZip(data).catch(() => {
    throw unsafeError("UNSAFE_ARCHIVE", "zip-open");
  });
  const seen = new Set<string>();
  let count = 0;
  let raw = 0;
  let total = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      zip.on("error", () => fail(unsafeError("UNSAFE_ARCHIVE", "zip-read"))).once("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (e: Entry) => {
        if (settled) return;
        void (async () => {
          try {
            if (++raw > limits.maxEntries * 2)
              throw unsafeError("UNSAFE_ARCHIVE", "zip-entry-count", e.fileName);
            const name = e.fileName;
            if (
              !name ||
              name.length > 1024 ||
              name.includes("\\") ||
              name.startsWith("/") ||
              /[\p{Cc}\p{Cf}]/u.test(name) ||
              e.generalPurposeBitFlag & 1 ||
              ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000
            )
              throw unsafeError("UNSAFE_ARCHIVE", "zip-name-or-link", name);
            const isDirectory = name.endsWith("/");
            const clean = isDirectory ? name.slice(0, -1) : name;
            const parts = clean.split("/");
            const base = parts[parts.length - 1] ?? "";
            const lower = base.toLowerCase();
            const isImage = SUPPORTED_IMAGE_RE.test(lower);
            const isUnsupported = UNSUPPORTED_IMAGE_RE.test(lower);
            const isXml = lower === "comicinfo.xml";
            const isNested = /\.(?:cbz|cbr|zip|rar)$/.test(lower);
            const program = isUnsafeProgramName(lower);
            const invalidImageName = /\.(?:jpe?g|png|webp|gif)\.\s*$/i.test(lower);
            const benign =
              !invalidImageName &&
              (harmlessSideFile(parts) ||
                (!isImage && !isXml && !isNested && !program && !isUnsupported));
            if (
              !parts.length ||
              parts.some((part) => !validPart(part, benign || isUnsupported))
            )
              throw unsafeError("UNSAFE_PATH", "zip-path", clean);
            if (isDirectory) {
              zip.readEntry();
              return;
            }
            if (((e.externalFileAttributes >>> 16) & 0xf000) === 0x4000)
              throw unsafeError("UNSAFE_ARCHIVE", "zip-symlink", clean);
            const parent = parts.slice(0, -1).join("/");
            const key = clean.toLowerCase();
            if (seen.has(key))
              throw unsafeError("UNSAFE_ARCHIVE", "zip-duplicate-entry", clean);
            seen.add(key);
            const size = e.uncompressedSize;
            const compressed = e.compressedSize;
            if (
              !Number.isSafeInteger(size) ||
              size < 0 ||
              !Number.isSafeInteger(compressed) ||
              compressed < 0
            )
              throw unsafeError("UNSAFE_ARCHIVE", "zip-entry-size", clean);
            if (!isXml && ++count > limits.maxEntries)
              throw unsafeError("UNSAFE_ARCHIVE", "zip-entry-count", clean);
            total += size;
            if (!Number.isSafeInteger(total) || total > limits.maxExpandedBytes)
              throw unsafeError("UNSAFE_ARCHIVE", "zip-expanded-limit", clean);
            if (benign || isUnsupported) {
              if (size > Math.max(1024, compressed * limits.maxRatio))
                throw unsafeError("UNSAFE_ARCHIVE", "zip-skipped-ratio", clean);
              if (GIF_IMAGE_RE.test(lower)) {
                if (
                  !base.startsWith(".") &&
                  !parts
                    .slice(0, -1)
                    .some(
                      (part) =>
                        part.startsWith(".") || part.toLowerCase() === "__macosx",
                    )
                ) {
                  if (size <= 0 || size > limits.maxEntryBytes)
                    throw unsafeError("UNSAFE_ARCHIVE", "zip-page-size-or-ratio", clean);
                  let cached: Promise<Buffer> | undefined;
                  const read = () => {
                    cached ??= extractBookEntry(zip, e);
                    return cached;
                  };
                  await onEntry({
                    name: clean,
                    base,
                    parts,
                    parent,
                    kind: "gif-image",
                    read,
                  });
                } else {
                  await onEntry({
                    name: clean,
                    base,
                    parts,
                    parent,
                    kind: "unsupported-image",
                    read: async () => {
                      throw Error("UNSAFE_ARCHIVE");
                    },
                  });
                }
                zip.readEntry();
                return;
              }
              if (isUnsupported) {
                await onEntry({
                  name: clean,
                  base,
                  parts,
                  parent,
                  kind: "unsupported-image",
                  read: async () => {
                    throw Error("UNSAFE_ARCHIVE");
                  },
                });
              }
              zip.readEntry();
              return;
            }
            if (!isImage && !isXml && !isNested)
              throw unsafeError(
                "UNSAFE_ARCHIVE",
                program ? "zip-program" : "zip-entry-type",
                clean,
              );
            if (isXml) {
              if (
                size <= 0 ||
                size > limits.maxXmlBytes ||
                size > Math.max(1024, compressed * limits.maxRatio)
              )
                throw Error("BAD_METADATA");
            } else if (isNested) {
              if (
                !Number.isSafeInteger(size) ||
                size <= 0 ||
                size > MAX_NESTED_ARCHIVE_BYTES ||
                size > Math.max(1024, compressed * limits.maxRatio)
              )
                throw unsafeError("UNSAFE_ARCHIVE", "zip-nested-size-or-ratio", clean);
            } else if (
              size <= 0 ||
              size > limits.maxEntryBytes ||
              size > Math.max(1024, compressed * limits.maxRatio)
            ) {
              throw unsafeError("UNSAFE_ARCHIVE", "zip-page-size-or-ratio", clean);
            }
            let cached: Promise<Buffer> | undefined;
            const read = () => {
              cached ??= extractBookEntry(zip, e);
              return cached;
            };
            await onEntry({
              name: clean,
              base,
              parts,
              parent,
              kind: isXml ? "xml" : isNested ? "nested" : "image",
              ...(isNested
                ? {
                    nestedType:
                      lower.endsWith(".cbz") || lower.endsWith(".zip")
                        ? ("cbz" as const)
                        : ("cbr" as const),
                  }
                : {}),
              read,
            });
            zip.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      try {
        zip.readEntry();
      } catch {
        fail(unsafeError("UNSAFE_ARCHIVE", "zip-read"));
      }
    });
  } finally {
    zip.close();
  }
}

type Candidate = {
  path: string;
  pages: number;
  info?: BookInfo;
  imageNames: string[];
  acceptedGifNames?: string[];
  unsupportedPages?: { rule: string; entry: string }[];
  side?: boolean;
  folder?: boolean;
  container?: string;
};

function contentIssue(unit: number, candidate: Candidate): ComicContentIssue {
  return {
    unit,
    path: candidate.path,
    pages: candidate.pages,
    ...(candidate.acceptedGifNames?.length
      ? { acceptedGifNames: [...candidate.acceptedGifNames] }
      : {}),
  };
}

function hasFolderStructureMarker(folderName: string) {
  return (
    /\d/.test(folderName) ||
    /#/.test(folderName) ||
    /\b(?:chapter|ch|part|pt|issue|vol(?:ume)?|book)\b/i.test(folderName)
  );
}

function markStructuralSide(candidates: Candidate[]) {
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = candidate.container ?? "";
    const list = groups.get(key) ?? [];
    list.push(candidate);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    const maxPages = Math.max(...group.map((candidate) => candidate.pages));
    if (maxPages < COMIC_CONTENT_MIN_ISSUE_PAGES) continue;
    for (const candidate of group) {
      if (!candidate.folder || candidate.info) continue;
      if (hasFolderStructureMarker(leafSegment(candidate.path))) continue;
      if (
        candidate.pages < maxPages &&
        candidate.pages <= Math.max(2, Math.floor(maxPages * 0.25))
      )
        candidate.side = true;
    }
  }
}

function declaredVolumeNumber(releaseName: string | undefined) {
  const text = releaseName ?? "";
  if (declaredRanges(text).volumeRange) return undefined;
  const match = text.match(
    /\b(?:vol(?:ume)?|book|tpb|trade\s*paperbacks?)\b\.?\s*#?0*(\d{1,4})(?!\d)/i,
  );
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function leafVolumeNumber(path: string) {
  const leaf = replaceFormatBrackets(stripExt(leafSegment(path)));
  const marker = volumeMarkers(leaf).find((item) => item.index >= 0);
  if (marker) return marker.value;
  const tpb = leaf.match(
    /\b(?:tpb|trade\s*paperbacks?)\b\.?\s*#?0*(\d{1,4})(?!\d)/i,
  );
  if (!tpb) return undefined;
  const value = Number(tpb[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function leafVolumeRange(path: string): [number, number] | undefined {
  const leaf = stripExt(leafSegment(path));
  const match = leaf.match(
    /\b(?:vol(?:ume)?|book)\b\.?\s*#?0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/i,
  );
  if (!match) return undefined;
  const first = Number(match[1]);
  const last = Number(match[2]);
  return Number.isSafeInteger(first) &&
    Number.isSafeInteger(last) &&
    first > 0 &&
    last >= first
    ? [first, last]
    : undefined;
}

function releaseNameAllowsEditionNumber(
  releaseName: string | undefined,
  wholeRun: boolean,
) {
  if (wholeRun) return true;
  if (!releaseName) return true;
  return (
    !/\b(?:vol(?:ume)?|book|tpb|trade\s*paperbacks?|deluxe|omnibus|compendium)\b\.?\s*#?\d+/i.test(
      releaseName,
    ) && !/#\s*\d+/.test(releaseName)
  );
}

function parseInfoBuffer(bytes: Buffer | undefined): BookInfo | undefined {
  if (!bytes) return undefined;
  try {
    const xml = bytes.toString("utf8");
    const info = parseComicInfo(xml, {
      allowUnusableNumber: true,
      allowMissingYear: true,
    });
    const rawNumber = xml.match(/<\s*Number(?:\s[^>]*)?>([\s\S]*?)<\s*\/\s*Number\s*>/i)?.[1]
      ?.replace(/<[^>]*>/g, "")
      .trim();
    if (rawNumber) (info as Record<string, unknown>).RawNumber = rawNumber;
    return info;
  } catch {
    throw Error("BAD_METADATA");
  }
}
function titleTokens(value: string) {
  return (value.replaceAll("&", " and ").match(/[\p{L}\p{N}]+/gu) ?? []).map(
    (token) => normalizeText(token) || token.toLowerCase(),
  );
}

function seriesKey(value: string) {
  const withoutBrackets = value.replace(/[\(\[\{][^)\]\}]*[\)\]\}]/g, " ");
  const text = withoutBrackets
    .replace(
      /\b(?:omnibus|deluxe\s+edition|deluxe|edition|tpb|trade\s*paperbacks?|compendium|hardcover|hc|collection|collected|complete|book\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty)|fan\s*made|extended)\b\.?\s*#?\d*(?:\s*[-\u2013\u2014~]\s*\d+)?/gi,
      " ",
    )
    .replace(
      /(?:\b(?:book|vol(?:ume)?)\b\.?\s*#?|\bv\.?\s*#?)\d+(?:\s*[-\u2013\u2014~]\s*\d+)?/gi,
      " ",
    );
  const tokens = titleTokens(text);
  const keyTokens = tokens.length ? tokens : titleTokens(withoutBrackets);
  if (keyTokens.length > 1 && keyTokens[0] === "the") keyTokens.shift();
  return keyTokens.join(" ");
}

const BOOK_NUMBER_WORDING =
  "book\\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|\\d{1,4})";
const COLLECTED_TITLE_RE = new RegExp(
  `\\b(?:tpb|trade\\s*paperbacks?|omnibus|compendium|collection|collected|complete|hardcover|hc|saga\\s+edition|edition|${BOOK_NUMBER_WORDING})\\b`,
  "i",
);
const COLLECTED_EDITION_WORDING_RE = new RegExp(
  `\\b(?:tpb|trade\\s*paperbacks?|omnibus|compendium|ultimate\\s+collection|epic\\s+collection|collection|collected|complete|deluxe|hardcover|hc|saga\\s+edition|edition|${BOOK_NUMBER_WORDING})\\b`,
  "i",
);
const COMIC_CONTENT_MIN_COLLECTED_PAGES = 60;

function isCollectedEditionTitle(title: Title) {
  return (
    COLLECTED_TITLE_RE.test(title.name) ||
    /\bvol(?:ume)?\.?\s*\d+\s*[-\u2013\u2014~]\s*\d+\b/i.test(title.name)
  );
}

function collectedSeriesKeys(title: Title) {
  const keys = new Set<string>();
  const add = (value: string) => {
    const key = seriesKey(value);
    if (key) keys.add(key);
  };
  const bases = [title.name, ...(title.aliases ?? [])];
  for (const base of bases) {
    add(base);
    const wording = base.match(COLLECTED_EDITION_WORDING_RE);
    const leading =
      wording && wording.index !== undefined ? base.slice(0, wording.index) : base;
    add(leading);
    for (const value of [base, leading]) {
      const withoutCreators = value.replace(
        /\s+\bby\b\s+[^:\u2013\u2014()]+/gi,
        " ",
      );
      add(withoutCreators);
      for (const text of [value, withoutCreators]) {
        for (const part of text.split(/\s*[:\u2013\u2014]\s*|\s+-\s+/)) {
          add(part);
          add(part.replace(/\s+\bby\b\s+[^:\u2013\u2014()]+/gi, " "));
        }
      }
    }
  }
  return [...keys];
}

function collectedVolumeRange(value: string) {
  const match = value.match(
    /\b(?:vol(?:ume)?|book|tpb|trade\s*paperbacks?)\b\.?\s*#?0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/i,
  );
  if (!match) return undefined;
  const first = Number(match[1]);
  const last = Number(match[2]);
  return Number.isSafeInteger(first) &&
    Number.isSafeInteger(last) &&
    first > 0 &&
    last >= first
    ? ([first, last] as const)
    : undefined;
}

function collectedVolumeNumber(value: string) {
  if (collectedVolumeRange(value)) return undefined;
  const wordBook = value.match(
    /\b(?:book|vol(?:ume)?)\s+([a-z]+|\d{1,4})\b/i,
  );
  if (wordBook) {
    const raw = wordBook[1]!.toLowerCase();
    const number = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw];
    if (Number.isSafeInteger(number) && number > 0) return number;
  }
  const match = value.match(
    /\b(?:vol(?:ume)?|book|tpb|trade\s*paperbacks?)\b\.?\s*#?0*(\d{1,4})(?!\d)/i,
  );
  if (match) {
    const number = Number(match[1]);
    if (Number.isSafeInteger(number) && number > 0) return number;
  }
  const editionNumber = value.match(
    /\b(?:compendium|omnibus|collection|collected|deluxe(?:\s+edition)?|edition|hardcover|hc|tpb|trade\s*paperbacks?)\s+#?0*(\d{1,4})(?!\d)/i,
  );
  if (!editionNumber) return undefined;
  const number = Number(editionNumber[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function volumeOnlyReleaseName(releaseName: string) {
  const tokens = titleTokens(releaseName.normalize("NFKC"));
  if (!tokens.length) return true;
  return tokens.every(
    (token) =>
      /^\d+$/.test(token) ||
      EDITION_EXTRA_TOKENS.has(token) ||
      token === "paperbacks" ||
      token === "tpb",
  );
}

function collectedVolumeConflict(title: Title, releaseName?: string) {
  if (!releaseName || !isCollectedEditionTitle(title)) return undefined;
  const titleRange = collectedVolumeRange(title.name);
  const releaseVolume = collectedVolumeNumber(releaseName);
  if (titleRange) {
    if (
      releaseVolume !== undefined &&
      (releaseVolume < titleRange[0] || releaseVolume > titleRange[1])
    )
      return "wrong issue" as const;
    return undefined;
  }
  const titleVolume = collectedVolumeNumber(title.name);
  if (releaseVolume === undefined)
    return titleVolume !== undefined && titleVolume >= 2
      ? ("wrong issue" as const)
      : undefined;
  if (titleVolume === undefined)
    return releaseVolume >= 2 ? ("missing volume 1" as const) : undefined;
  if (releaseVolume !== titleVolume) return "wrong issue" as const;
  return undefined;
}

function comparableKeyTokens(key: string) {
  return key.split(" ").filter((token) => token && token !== "the");
}

function sameKeyIgnoringThe(left: string, right: string) {
  const leftTokens = comparableKeyTokens(left);
  const rightTokens = comparableKeyTokens(right);
  return (
    leftTokens.length === rightTokens.length &&
    leftTokens.every((token, index) => rightTokens[index] === token)
  );
}

function collectedReleaseConflict(title: Title, releaseName?: string) {
  if (!releaseName || !isCollectedEditionTitle(title)) return undefined;
  if (volumeOnlyReleaseName(releaseName)) return undefined;
  const releaseKey = seriesKey(releaseName);
  if (!releaseKey) return undefined;
  const allowedKeys = collectedSeriesKeys(title);
  if (allowedKeys.some((key) => sameKeyIgnoringThe(key, releaseKey)))
    return undefined;
  const releaseTokens = comparableKeyTokens(releaseKey);
  for (const allowedKey of allowedKeys) {
    const allowedTokens = comparableKeyTokens(allowedKey);
    if (!allowedTokens.length || releaseTokens.length < allowedTokens.length)
      continue;
    if (!allowedTokens.every((token, index) => releaseTokens[index] === token))
      continue;
    if (
      releaseTokens
        .slice(allowedTokens.length)
        .every((token) => EDITION_EXTRA_TOKENS.has(token))
    )
      return undefined;
  }
  return "different work" as const;
}

function collectedPlanStoryConflict(
  candidate: Candidate,
  info: BookInfo | undefined,
  releaseName?: string,
) {
  if (!releaseName || !COLLECTED_TITLE_RE.test(releaseName))
    return undefined;
  const releaseText = releaseName
    .replace(/\u00e2\u20ac[\u2018-\u201d\u2022\u00a6]?/g, " ")
    .replace(
      /#\s*0*\d{1,4}\s*[-\u2013\u2014~]\s*#?0*\d{1,4}(?!\d)/g,
      " ",
    )
    .replace(/#\s*0*\d{1,4}(?!\d)/g, " ");
  const releaseKey = seriesKey(releaseText);
  if (!releaseKey) return undefined;
  if (candidate.path) {
    const normalizedPath = candidate.path.replace(
      /\s+[a-z0-9-]+\.(?:com|net|org|info|io|xyz)\b.*$/i,
      "",
    );
    const leaf = replaceFormatBrackets(
      stripExt(leafSegment(normalizedPath)),
    ).replace(/(?:#\s*|[\s._-]+)0*\d{1,4}$/u, "");
    const key = seriesKey(leaf);
    if (key && !sameKeyIgnoringThe(key, releaseKey))
      return "different work" as const;
  }
  const embedded =
    typeof info?.Title === "string" ? info.Title.trim() : "";
  if (embedded) {
    const key = seriesKey(embedded);
    if (key && !sameKeyIgnoringThe(key, releaseKey))
      return "different work" as const;
  }
  return undefined;
}

function infoMatchesTitle(title: Title, info: BookInfo | undefined) {
  if (!info) return undefined;
  const series = String(info.Series ?? "");
  if (!series) return undefined;
  const key = seriesKey(series);
  if (!key) return false;
  if (isCollectedEditionTitle(title)) return collectedSeriesKeys(title).includes(key);
  const aliases = [title.name, ...(title.aliases ?? [])].map(seriesKey).filter(Boolean);
  return aliases.includes(key);
}

function runConflict(
  title: Title,
  info: BookInfo | undefined,
  edition: boolean,
): string | undefined {
  if (!info) return undefined;
  const collected = isCollectedEditionTitle(title);
  const volume = info.Volume;
  if (volume !== undefined && volume !== null && volume !== "") {
    const value = Number(typeof volume === "string" ? volume.trim() : volume);
    if (Number.isSafeInteger(value) && value >= 1900 && value <= 2099) {
      if (collected) {
        if (value > title.year + 1) return "ComicInfo Volume states another run";
      } else if (Math.abs(value - title.year) > 1) {
        return "ComicInfo Volume states another run";
      }
    }
  }
  const year = Number(info.Year);
  const number = Number(info.Number);
  if (
    !edition &&
    !collected &&
    Number.isSafeInteger(year) &&
    year > 0 &&
    number === 1 &&
    Math.abs(year - title.year) > 1
  )
    return "issue 1 year does not match the run";
  return undefined;
}

const SIDE_RE =
  /\b(?:extras?|bonus|cover\s*gallery|covers?|gallery|artwork|art\s*book|metadata)\b/i;
const EXTRA_RE =
  /\b(?:extras?|bonus|cover\s*gallery|covers?|gallery|artwork|variant|promo|preview|sample)\b/i;
const COLLECTED_RE =
  /\b(?:tpb|trade\s*paperbacks?|omnibus|compendium|deluxe\s+edition|hardcover|hc|collection|collected)\b/i;
const EXPLICIT_ISSUE_RE =
  /(?:#\s*0*(\d{1,4})(?!\d)|\b(?:issue|iss|ch|chapter)\.?\s*#?0*(\d{1,4})(?!\d))/i;
const EXPLICIT_ISSUE_FOLDER_RE =
  /(?:#\s*0*(\d{1,4})(?!\d)|\bissue\s*#?0*(\d{1,4})(?!\d))/i;

function wholeRunEditionName(releaseName: string | undefined) {
  return (
    !!releaseName &&
    /\b(?:omnibus|compendium|complete|collection|fan[- ]?made(?:\s+edition)?)\b/i.test(
      releaseName,
    )
  );
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
};

function naturalOrderKey(path: string) {
  return path
    .split("/")
    .map((segment) =>
      segment.replace(/\b[a-z]+\b/gi, (word) => {
        const value = NUMBER_WORDS[word.toLowerCase()];
        return value === undefined ? word : String(value).padStart(6, "0");
      }),
    )
    .join("/");
}

function medianOf(values: number[]) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function stripExt(name: string) {
  return name.replace(/\.(?:cbz|cbr|zip|rar)$/i, "");
}

function declaredRanges(releaseName: string | undefined) {
  const text = releaseName ?? "";
  let issueRange: [number, number] | undefined;
  const issue = text.match(/#\s*0*(\d+)\s*[-\u2013\u2014~]\s*#?0*(\d+)/);
  if (issue) {
    const first = Number(issue[1]);
    const last = Number(issue[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      issueRange = [first, last];
  }
  let volumeRange: [number, number] | undefined;
  const volume = text.match(
    /\b(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe(?:\s+edition)?|omnibus|compendium)\b[^\d#]{0,16}#?0*(\d+)\s*[-\u2013\u2014~]\s*(?:(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe(?:\s+edition)?|omnibus|compendium)\b[^\d#]{0,16})?#?0*(\d+)/i,
  );
  if (volume) {
    const first = Number(volume[1]);
    const last = Number(volume[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      volumeRange = [first, last];
  }
  return { issueRange, volumeRange };
}

function leafSegment(name: string) {
  const parts = name.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function parseIssueFromText(name: string): number | undefined {
  const text = replaceFormatBrackets(stripExt(name));
  const masked = maskVolumeMarkers(text);
  const explicit = masked.match(EXPLICIT_ISSUE_RE);
  if (explicit) {
    const value = Number(explicit[1] ?? explicit[2]);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9999) return value;
  }
  const volume = volumeMarker(text);
  if (volume) {
    if (volume.kind !== "v") return undefined;
    const after = masked.slice(volume.index + volume.length);
    const afterCandidates = [
      ...after.matchAll(/(?<![\p{L}\p{N}])(\d{1,3})(?![\p{L}\p{N}])/gu),
    ]
      .map((match) => ({ value: Number(match[1]), index: match.index ?? 0 }))
      .filter((entry) => entry.value > 0 && entry.value <= 999)
      .filter(
        (entry) => !/\bof\s*#?$/i.test(after.slice(0, entry.index)),
      );
    const lastAfter = afterCandidates.at(-1);
    if (lastAfter) return lastAfter.value;
    return volume.value;
  }
  // A malformed volume marker must not fall through to trailing issue parsing.
  if (hasVolumeToken(text)) return undefined;
  // Trailing or standalone number, excluding years, release years and
  // "of N" total-count tags.
  const candidates = [...masked.matchAll(/(?<![\p{L}\p{N}])(\d{1,4})(?![\p{L}\p{N}])/gu)]
    .map((match) => ({ value: Number(match[1]), index: match.index ?? 0 }))
    .filter((entry) => entry.value > 0 && entry.value <= 9999)
    .filter((entry) => entry.value < 1900 || entry.value > 2099)
    .filter(
      (entry) =>
        !/\bof\s*#?$/i.test(masked.slice(0, entry.index)),
    );
  if (!candidates.length) return undefined;
  const last = candidates[candidates.length - 1]!;
  const before = text.slice(0, last.index).toLowerCase();
  if (/\b(?:part|pt|disc|disk|cd|season|year)\s*[._-]?\s*$/.test(before)) return undefined;
  return last.value;
}

function parseIssueNumber(name: string): number | undefined {
  const segments = name.split("/").filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index--) {
    const value = parseIssueFromText(segments[index]!);
    if (value !== undefined) return value;
    // Only fall back to a parent folder when the leaf itself is generic.
    if (index === segments.length - 1 && !/^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(stripExt(segments[index]!)))
      return undefined;
  }
  return undefined;
}

function parseIssueRange(name: string): [number, number] | undefined {
  const leaf = stripExt(leafSegment(name));
  const explicit =
    leaf.match(/#\s*0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/) ??
    leaf.match(/\b(?:issues?|chapters?)\s*#?0*(\d{1,4})\s*[-\u2013\u2014~]\s*#?0*(\d{1,4})(?!\d)/i);
  if (explicit) {
    const first = Number(explicit[1]);
    const last = Number(explicit[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      return [first, last];
  }
  for (const match of leaf.matchAll(
    /(?<![\p{L}\p{N}#])0*(\d{1,3})\s*[-\u2013\u2014~]\s*0*(\d{1,3})(?![\p{L}\p{N}])/gu,
  )) {
    const before = leaf.slice(0, match.index ?? 0);
    if (/\b(?:book|vol(?:ume)?|tpb|trade\s*paperbacks?|deluxe|omnibus|compendium)\b[^\d]{0,14}$/i.test(before))
      continue;
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first)
      return [first, last];
  }
  return undefined;
}

function parseVolumeFromText(name: string): number | undefined {
  const text = replaceFormatBrackets(stripExt(name));
  const volume = volumeMarker(text);
  if (volume) return volume.value;
  const explicit = maskVolumeMarkers(text).match(EXPLICIT_ISSUE_RE);
  if (explicit) return undefined;
  const candidates = [...text.matchAll(/(?<![\p{L}\p{N}])(\d{1,3})(?![\p{L}\p{N}])/gu)]
    .map((match) => Number(match[1]))
    .filter((value) => value > 0 && value <= 999);
  return candidates.at(-1);
}

function parseVolumeNumber(name: string): number | undefined {
  const segments = name.split("/").filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index--) {
    const value = parseVolumeFromText(segments[index]!);
    if (value !== undefined) return value;
    if (index === segments.length - 1 && !/^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(stripExt(segments[index]!)))
      return undefined;
  }
  return undefined;
}

function stripVariantCoverMetadata(value: string) {
  return value
    .replace(
      /[\(\[\{]\s*\d+\s+(?:covers?|variants?)\s*[\)\]\}]/gi,
      " ",
    )
    .replace(/[\(\[\{]([^)\]\}]*)[\)\]\}]/g, (whole, content: string) => {
      const text = content.trim();
      if (!text) return whole;
      if (/\bcover\s+gallery\b/i.test(text)) return whole;
      if (/\bcombined\s+covers?\b/i.test(text)) return " ";
      if (/\bvariants?\b/i.test(text)) return " ";
      if (/^\s*covers?\b/i.test(text)) return " ";
      return whole;
    })
    .replace(/\bcombined\s+covers?\b/gi, " ")
    .replace(
      /\b(?:variant\s+)?covers?\s+(?!gallery\b)[a-z]\b/gi,
      " ",
    )
    .replace(/\bvariant\s+covers?\b/gi, " ");
}

function isExtraName(name: string) {
  const leaf = stripVariantCoverMetadata(leafSegment(name));
  return SIDE_RE.test(leaf) || EXTRA_RE.test(leaf);
}

function isVariantCoverName(name: string) {
  const leaf = leafSegment(name);
  return stripVariantCoverMetadata(leaf) !== leaf;
}

function titleSeriesKeys(title: Title) {
  return [title.name, ...(title.aliases ?? [])].map(seriesKey).filter(Boolean);
}

function pathMentionsSeries(title: Title, path: string) {
  const parts = path.split("/").filter(Boolean);
  const titleKeys = titleSeriesKeys(title);
  const exactWrapper = parts.slice(0, -1).some((part) => {
    const key = seriesKey(replaceFormatBrackets(stripExt(part)));
    return (
      !!key && titleKeys.some((titleKey) => sameKeyIgnoringThe(titleKey, key))
    );
  });
  if (exactWrapper) return false;
  const pathTokens = new Set(titleTokens(path));
  return [title.name, ...(title.aliases ?? [])].some((name) => {
    const tokens = titleTokens(name);
    if (!tokens.length) return false;
    const matches = (candidateTokens: string[]) =>
      candidateTokens.every((token) => pathTokens.has(token));
    if (matches(tokens)) return true;
    return tokens[0] === "the" && matches(tokens.slice(1));
  });
}

function foreignFolderUnderSeries(title: Title, path: string) {
  const parts = path.split("/").filter(Boolean);
  const titleKeys = titleSeriesKeys(title);
  let inTitleFolder = false;
  for (const parent of parts.slice(0, -1)) {
    const key = seriesKey(replaceFormatBrackets(stripExt(parent)));
    if (!key) continue;
    if (titleKeys.some((titleKey) => sameKeyIgnoringThe(titleKey, key))) {
      inTitleFolder = true;
      continue;
    }
    if (inTitleFolder && !isPlaceholderSeriesKey(key)) return true;
  }
  return false;
}

function isShorthandSeriesKey(title: Title, key: string) {
  const keyTokens = key ? key.split(" ") : [];
  if (keyTokens.length !== 1) return false;
  const token = keyTokens[0]!;
  if (token.length > 2) return false;
  return titleSeriesKeys(title).some((titleKey) => {
    const titleTokens = titleKey.split(" ");
    return titleTokens.length > 1 && titleTokens[0] === token;
  });
}

const PLACEHOLDER_SERIES_TOKENS = new Set([
  "page",
  "pages",
  "scan",
  "scans",
  "image",
  "images",
  "comic",
  "comics",
  "cbz",
  "cbr",
  "zip",
  "rar",
  "release",
  "releases",
  "file",
  "files",
  "part",
  "chapter",
  "ch",
  "issue",
  "vol",
  "volume",
  "book",
  "tpb",
  "trade",
  "paperback",
  "deluxe",
  "edition",
  "omnibus",
  "compendium",
  "collection",
  "collected",
  "complete",
]);

function isPlaceholderSeriesKey(key: string) {
  const tokens = key ? key.split(" ") : [];
  return (
    tokens.length > 0 &&
    tokens.every(
      (token) =>
        token.length <= 2 ||
        /^\d+$/.test(token) ||
        PLACEHOLDER_SERIES_TOKENS.has(token),
    )
  );
}

function compactVLabel(path: string) {
  return volumeMarker(stripExt(leafSegment(path)))?.kind === "v";
}

function matchedSeriesPrefixEnd(title: Title, leaf: string) {
  let bestEnd = -1;
  for (const name of [title.name, ...(title.aliases ?? [])]) {
    const variants = [name];
    const withoutThe = name.replace(/^\s*the\b[\s:\-–—]*/i, "");
    if (withoutThe && withoutThe !== name) variants.push(withoutThe);
    for (const variant of variants) {
      const words = (variant.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) =>
        word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      if (!words.length) continue;
      const match = leaf.match(
        new RegExp("^\\s*" + words.join("[^\\p{L}\\p{N}]+"), "iu"),
      );
      if (match && match[0].length > bestEnd) bestEnd = match[0].length;
    }
  }
  return bestEnd;
}

function cleanIssueRemainder(text: string) {
  const remainder = replaceFormatBrackets(text).replace(
    /^[^\p{L}\p{N}#]+/u,
    "",
  );
  return /^(?:#\s*0*\d{1,4}(?!\d)|\b(?:issue|iss|ch|chapter)\.?\s*#?0*\d{1,4}(?!\d)|0*\d{1,4}(?!\d))/iu.test(
    remainder,
  );
}

function seriesIssueRemainder(title: Title, path: string) {
  let leaf = stripExt(leafSegment(path));
  leaf = leaf.replace(/^\s*\d{1,4}\s*[-\u2013\u2014._)]\s*/, "");
  const bestEnd = matchedSeriesPrefixEnd(title, leaf);
  const rawRemainder = bestEnd >= 0 ? leaf.slice(bestEnd) : leaf;
  const remainder = replaceFormatBrackets(rawRemainder).replace(/^[^\p{L}\p{N}#]+/u, "");
  const clean = cleanIssueRemainder(rawRemainder);
  return {
    matched: bestEnd >= 0,
    clean,
    empty: remainder.length === 0,
    remainder: rawRemainder,
  };
}

function hasVolumeLabelAfterSeries(title: Title, path: string) {
  return hasVolumeLabelToken(
    replaceFormatBrackets(seriesIssueRemainder(title, path).remainder),
  );
}

function hasBareIssueAfterVolume(leaf: string) {
  for (const marker of volumeMarkers(leaf)) {
    const after = leaf.slice(marker.index + marker.length);
    if (/(?<![\p{L}\p{N}])(?:#\s*)?0*\d{1,3}(?!\d)/u.test(after)) return true;
  }
  return false;
}

const SPECIAL_ISSUE_RE =
  /\b(?:annuals?|specials?|one[-\s]?shots?|holiday\s+specials?|giant[-\s]?size)\b/i;
const CHAPTER_ORDINAL_RE =
  /\b(?:chapter|ch|part|pt|episode|ep)\.?\s+(?:\d+|[a-z]+)\b/i;
const PURE_CHAPTER_ORDINAL_RE =
  /^\s*(?:chapter|ch|part|pt|episode|ep)\.?\s+(?:\d+|[a-z]+)\s*$/i;

function segmentHasSpecialIssue(title: Title, segment: string) {
  const leaf = stripExt(segment);
  const remainder = seriesIssueRemainder(title, leaf);
  if (remainder.matched)
    return SPECIAL_ISSUE_RE.test(replaceFormatBrackets(remainder.remainder));
  const key = seriesKey(leaf);
  if (key && titleSeriesKeys(title).includes(key)) return false;
  return SPECIAL_ISSUE_RE.test(replaceFormatBrackets(leaf));
}

function hasSpecialIssueMarker(title: Title, path: string) {
  return path
    .split("/")
    .filter(Boolean)
    .some((segment) => segmentHasSpecialIssue(title, segment));
}

function pageNumberSuffix(name: string) {
  const base = leafSegment(name).replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
  const match = base.match(/^(.*?)([\s._-]*)(0*\d{1,4})$/u);
  if (!match) return undefined;
  const prefix = (match[1] ?? "").replace(/[\s._-]+$/u, "").trim().toLowerCase();
  if (!prefix) return undefined;
  const value = Number(match[3]);
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  const suffix = (match[3] ?? "").length + (match[2] ?? "").length;
  return { prefix, value, stripped: base.slice(0, base.length - suffix) };
}

// A folder of scans often names pages "Series-Year-Tag-000.jpg", "...-001.jpg".
// Only a complete contiguous sequence with one shared prefix is a page
// sequence; issue-style labels (Saga 023 (2017) - 001) keep their leading issue.
function pageSequenceCandidate(names: string[]) {
  if (names.length < 4) return false;
  const entries = names
    .map((name) => ({ name, parsed: pageNumberSuffix(name) }))
    .filter(
      (entry): entry is { name: string; parsed: NonNullable<ReturnType<typeof pageNumberSuffix>> } =>
        !!entry.parsed,
    );
  if (entries.length < 4 || names.length - entries.length > 1) return false;
  const prefix = entries[0]!.parsed.prefix;
  if (!entries.every((entry) => entry.parsed.prefix === prefix)) return false;
  const values = entries.map((entry) => entry.parsed.value);
  if (new Set(values).size !== values.length) return false;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[sorted.length - 1]! - sorted[0]! === sorted.length - 1;
}

function directPageIssueText(rawRemainder: string) {
  return replaceFormatBrackets(rawRemainder).replace(/^[^\p{L}\p{N}#]+/u, "");
}

function pageIssueEvidence(title: Title, candidate: Candidate) {
  const issues = new Set<number>();
  if (!candidate.imageNames.length)
    return { issues: [] as number[], conflict: false };
  const sequenced = pageSequenceCandidate(candidate.imageNames);
  for (const rawName of candidate.imageNames) {
    const parsed = sequenced ? pageNumberSuffix(rawName) : undefined;
    const cleaned = parsed
      ? parsed.stripped
      : leafSegment(rawName).replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
    const remainder = seriesIssueRemainder(title, cleaned);
    if (!remainder.matched) continue;
    if (hasVolumeLabelAfterSeries(title, cleaned))
      return { issues: [] as number[], conflict: true };
    const direct = directPageIssueText(remainder.remainder);
    if (!/^(?:#\s*0*\d|\b(?:issue|iss|ch|chapter)\.?\s*#?0*\d|0*\d)/iu.test(direct))
      continue;
    const formatted = replaceFormatBrackets(direct);
    const masked = maskVolumeMarkers(formatted);
    const explicitMatch = masked.match(EXPLICIT_ISSUE_RE);
    let value = explicitMatch
      ? Number(explicitMatch[1] ?? explicitMatch[2])
      : NaN;
    if (!Number.isSafeInteger(value) || value <= 0) {
      const text = formatted.replace(/^[^\p{L}\p{N}#]+/u, "");
      const match = text.match(/^0*(\d{1,4})(?!\d)/u);
      value = match ? Number(match[1]) : NaN;
    }
    if (Number.isSafeInteger(value) && value > 0) issues.add(value);
  }
  return { issues: [...issues], conflict: false };
}

const GENERIC_PAGE_WORDS = new Set([
  "page",
  "pages",
  "scan",
  "scans",
  "scanned",
  "image",
  "images",
  "comic",
  "comics",
  "digital",
  "web",
  "webrip",
  "rip",
  "raw",
  "retail",
  "fixed",
  "repack",
  "cbz",
  "cbr",
  "zip",
  "rar",
  "cover",
  "front",
  "back",
  "inside",
]);

function rootPageProof(
  title: Title,
  names: string[],
  unit: number,
  info: BookInfo | undefined,
  releaseName?: string,
) {
  const issues = new Set<number>();
  let matchedPages = 0;
  const sequenced = pageSequenceCandidate(names);
  for (const name of names) {
    const original = name.replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
    const parsed = sequenced ? pageNumberSuffix(name) : undefined;
    const cleaned = parsed ? parsed.stripped : original;
    const remainder = seriesIssueRemainder(title, cleaned);
    if (!remainder.matched) {
      const words = (
        replaceFormatBrackets(original).match(/[\p{L}]+/gu) ?? []
      ).map((word) => word.toLowerCase());
      if (
        words.some(
          (word) => word.length > 2 && !GENERIC_PAGE_WORDS.has(word),
        )
      )
        return "wrong" as const;
      continue;
    }
    matchedPages++;
    if (hasVolumeLabelAfterSeries(title, cleaned)) return "volume" as const;
    if (!remainder.clean && !remainder.empty) return "wrong" as const;
    const direct = directPageIssueText(remainder.remainder);
    const rest = replaceFormatBrackets(direct);
    const match = rest.match(/^[^\p{L}\p{N}#]*(?:#\s*)?0*(\d{1,4})(?!\d)/u);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value > 0) issues.add(value);
    }
    const originalRemainder = seriesIssueRemainder(title, original).remainder;
    const year = statedYearEvidence(
      title,
      [original],
      originalRemainder,
      info,
      unit,
    );
    if (year.score === 0) return "year" as const;
    if (!year.stated) {
      const releaseYears = [
        ...(releaseName ?? "")
          .normalize("NFKC")
          .matchAll(/(?<![\p{L}\p{N}])((?:19|20)\d{2})(?![\p{L}\p{N}])/gu),
      ].map((match) => Number(match[1]));
      if (
        !releaseYears.some(
          (value) =>
            Number.isSafeInteger(value) &&
            acceptableYearForTitle(title, value, unit),
        )
      )
        return "year" as const;
    }
  }
  if (issues.size > 1) return "ambiguous" as const;
  if (issues.size === 1) return [...issues][0]!;
  if (releaseName) {
    const releaseRemainder = seriesIssueRemainder(title, releaseName);
    if (releaseRemainder.matched) {
      const releaseIssue = parseIssueFromText(
        replaceFormatBrackets(releaseRemainder.remainder).trim(),
      );
      if (releaseIssue === unit) {
        const releaseYear = statedYearEvidence(
          title,
          [releaseName],
          releaseName,
          info,
          unit,
        );
        if (releaseYear.score > 0) return unit;
      }
    }
  }
  if (matchedPages > 0) return unit === 1 ? 1 : ("unproven" as const);
  if (info && Number.isSafeInteger(info.Number) && info.Number > 0)
    return info.Number;
  return unit === 1 ? 1 : ("unproven" as const);
}

function candidateSeriesKey(path: string, unit: number, title: Title) {
  if (
    /^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(
      stripExt(leafSegment(path)),
    )
  ) {
    const parts = path.split("/").filter(Boolean);
    if (parts.length > 1)
      return candidateSeriesKey(parts.slice(0, -1).join("/"), unit, title);
  }
  let leaf = stripExt(leafSegment(path));
  leaf = leaf.replace(/^\s*\d{1,4}\s*[-\u2013\u2014._)]\s*/, "");
  leaf = replaceFormatBrackets(leaf);
  const prefixEnd = matchedSeriesPrefixEnd(title, leaf);
  const masked = maskVolumeMarkers(leaf);
  const explicit = masked.match(
    new RegExp(
      "(?:#\\s*0*" + unit + "(?!\\d)|\\b(?:issue|iss|ch|chapter)\\.?\\s*#?0*" + unit + "(?!\\d))",
      "i",
    ),
  );
  if (explicit && explicit.index !== undefined) {
    leaf = leaf.slice(0, explicit.index);
  } else {
    const marker = volumeMarkers(leaf).find((item) => item.index >= prefixEnd);
    if (marker) {
      leaf = leaf.slice(0, marker.index);
    } else {
      const matches = [...leaf.matchAll(new RegExp("\\b0*" + unit + "(?!\\d)", "gi"))].filter(
        (match) =>
          !/\bof\s*#?$/i.test(leaf.slice(0, match.index ?? 0)),
      );
      const last = matches.at(-1);
      if (last && last.index !== undefined) leaf = leaf.slice(0, last.index);
    }
  }
  if (!leaf.trim()) {
    const parts = path.split("/").filter(Boolean);
    if (parts.length > 1) leaf = stripExt(parts[parts.length - 2]!);
  }
  return seriesKey(leaf);
}

function bracketYearValues(text: string) {
  const years: number[] = [];
  for (const match of text.normalize("NFKC").matchAll(
    /[\(\[\{]\s*((?:19|20)\d{2})\s*[\)\]\}]/g,
  )) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value)) years.push(value);
  }
  return years;
}

function bracketYearRanges(text: string) {
  const ranges: [number, number][] = [];
  for (const match of text.normalize("NFKC").matchAll(
    /[\(\[\{]\s*((?:19|20)\d{2})\s*[-\u2013\u2014~]\s*((?:19|20)\d{2})\s*[\)\]\}]/g,
  )) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end)
      ranges.push([start, end]);
  }
  return ranges;
}

function bareYearValues(text: string) {
  const years: number[] = [];
  for (const match of replaceFormatBrackets(text).matchAll(
    /(?<![\p{L}\p{N}])((?:19|20)\d{2})(?![\p{L}\p{N}])/gu,
  )) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value)) years.push(value);
  }
  return years;
}

function acceptableYearForTitle(
  title: Title,
  year: number,
  issueNumber?: number,
) {
  if (year === title.year) return true;
  const status = titleBookStatus(title);
  if (status === "ongoing" || status === "finished") {
    const delta = year - title.year;
    if (delta <= 0) return false;
    if (delta === 1) return true;
    if (issueNumber === undefined) return false;
    const maxDrift = Math.max(5, Math.ceil(issueNumber / 5));
    return delta <= maxDrift && issueNumber > delta * 2;
  }
  return year > title.year && year <= title.year + 2;
}

function statedYearEvidence(
  title: Title,
  segments: string[],
  remainderText: string,
  info: BookInfo | undefined,
  issueNumber?: number,
) {
  const seriesYear = remainderText
    .normalize("NFKC")
    .match(/^\s*[\(\[\{]\s*((?:19|20)\d{2})\s*[\)\]\}]/)
    ?.[1];
  if (seriesYear !== undefined && Number(seriesYear) !== title.year)
    return { score: 0, stated: true };
  const matchedSeriesYear = seriesYear !== undefined;
  let matchedTitleYear = matchedSeriesYear;
  const years = new Set<number>();
  const ranges: [number, number][] = [];
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    for (const range of bracketYearRanges(segment)) ranges.push(range);
    let skipSeriesYear = index === segments.length - 1 && matchedSeriesYear;
    const isParent = index < segments.length - 1;
    for (const value of bracketYearValues(segment)) {
      if (skipSeriesYear && value === title.year) {
        skipSeriesYear = false;
        continue;
      }
      if (isParent && value === title.year) {
        matchedTitleYear = true;
        continue;
      }
      years.add(value);
    }
  }
  for (const value of bareYearValues(remainderText)) years.add(value);
  // All stated years (filename, ComicInfo Year and Volume) must agree.
  if (info) {
    for (const raw of [info.Year, info.Volume]) {
      const value = Number(raw);
      if (Number.isSafeInteger(value) && value >= 1900 && value <= 2099)
        years.add(value);
    }
  }
  const acceptableYear = (year: number) =>
    acceptableYearForTitle(title, year, issueNumber);
  if (!ranges.length) {
    if (!years.size) {
      if (matchedTitleYear) return { score: 2, stated: true };
      return { score: 1, stated: false };
    }
    if (years.size === 1 && [...years].every(acceptableYear))
      return { score: years.has(title.year) ? 2 : 1, stated: true };
    return { score: 0, stated: true };
  }
  const acceptableRange = ([start, end]: [number, number]) => {
    if (acceptableYear(start)) {
      if (end === start) return true;
      if (acceptableYear(end)) return true;
    }
    return start === title.year && end > start && end - start <= 10;
  };
  if (!ranges.every(acceptableRange)) return { score: 0, stated: true };
  if (
    years.size &&
    ![...years].every(
      (year) =>
        year === title.year ||
        ranges.some(([start, end]) => year >= start && year <= end),
    )
  )
    return { score: 0, stated: true };
  const exact =
    years.has(title.year) ||
    matchedTitleYear ||
    ranges.some(([start, end]) => title.year >= start && title.year <= end);
  return { score: exact ? 2 : 1, stated: true };
}

function statedYearScore(
  title: Title,
  segments: string[],
  remainderText: string,
  info: BookInfo | undefined,
  issueNumber?: number,
) {
  return statedYearEvidence(title, segments, remainderText, info, issueNumber)
    .score;
}

function pageNameConflict(
  title: Title,
  candidate: Candidate,
  issueNumber?: number,
) {
  if (!candidate.imageNames.length) return undefined;
  const titleWords = new Set<string>();
  for (const name of [title.name, ...(title.aliases ?? [])])
    for (const token of titleTokens(name)) titleWords.add(token);
  const pathYears = new Set<number>();
  for (const segment of (candidate.path ?? "").split("/").filter(Boolean)) {
    for (const year of bracketYearValues(segment)) pathYears.add(year);
    for (const year of bareYearValues(segment)) pathYears.add(year);
  }
  const pageYears = new Set<number>();
  for (const rawName of candidate.imageNames) {
    const cleaned = leafSegment(rawName).replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
    for (const year of bracketYearValues(cleaned)) pageYears.add(year);
    for (const year of bareYearValues(cleaned)) pageYears.add(year);
    const visible = replaceFormatBrackets(cleaned);
    const prefix = visible.match(
      /^([\p{L}][\p{L}'_ \-]*?)[^\p{L}\p{N}]+(?:#\s*)?0*\d{1,4}(?!\d)/u,
    )?.[1];
    if (prefix === undefined) continue;
    const words = (prefix.match(/[\p{L}]+/gu) ?? []).map(
      (word) => normalizeText(word) || word.toLowerCase(),
    );
    if (
      words.some(
        (word) =>
          word.length > 2 &&
          !GENERIC_PAGE_WORDS.has(word) &&
          !titleWords.has(word),
      )
    )
      return "different work" as const;
  }
  if (pageYears.size > 1) return "wrong issue" as const;
  if (pageYears.size === 1) {
    const year = [...pageYears][0]!;
    if (!acceptableYearForTitle(title, year, issueNumber))
      return "wrong issue" as const;
    if (
      pathYears.size &&
      !pathYears.has(year) &&
      !acceptableYearForTitle(title, year, issueNumber)
    )
      return "wrong issue" as const;
  }
  return undefined;
}

function issueCandidateRank(
  title: Title,
  path: string,
  unit: number,
  info: BookInfo | undefined,
) {
  const key = candidateSeriesKey(path, unit, title);
  const titleKeys = titleSeriesKeys(title);
  const infoProven = infoMatchesTitle(title, info) === true;
  const keyTokens = key ? key.split(" ") : [];
  const overlapsTitle = keyTokens.some((token) =>
    titleKeys.some((titleKey) => titleKey.split(" ").includes(token)),
  );
  const exactKey = !!key && titleKeys.includes(key);
  const shorthand = isShorthandSeriesKey(title, key);
  const leaf = leafSegment(path);
  const archiveNamed = /\.(?:cbz|cbr|zip|rar)$/i.test(leaf);
  const leafHasDigits = /\d/.test(stripExt(leaf));
  let seriesScore = 0;
  if (exactKey || shorthand) seriesScore = 2;
  else if (
    infoProven &&
    !overlapsTitle &&
    (key === "" ||
      isPlaceholderSeriesKey(key) ||
      (!archiveNamed && !leafHasDigits))
  )
    seriesScore = 2;
  const yearScore = statedYearScore(
    title,
    path.split("/").filter(Boolean),
    seriesIssueRemainder(title, path).remainder,
    info,
    unit,
  );
  return { key, seriesScore, yearScore };
}

const EDITION_EXTRA_TOKENS = new Set([
  "ultimate",
  "saga",
  "edition",
  "collection",
  "collected",
  "complete",
  "omnibus",
  "compendium",
  "deluxe",
  "hardcover",
  "hc",
  "tpb",
  "trade",
  "paperback",
  "book",
  "volume",
  "vol",
]);

function editionSeriesConflict(title: Title, candidate: Candidate, unit: number) {
  if (!candidate.path) return undefined;
  const path = candidate.path.replace(
    /\s+[a-z0-9-]+\.(?:com|net|org|info|io|xyz)\b.*$/i,
    "",
  );
  const leaf = replaceFormatBrackets(stripExt(leafSegment(path)));
  if (!/\p{L}/u.test(leaf)) return undefined;
  const rank = issueCandidateRank(title, path, unit, candidate.info);
  if (
    rank.seriesScore === 2 ||
    isShorthandSeriesKey(title, rank.key) ||
    !rank.key ||
    isPlaceholderSeriesKey(rank.key)
  )
    return undefined;
  const allowedKeys = isCollectedEditionTitle(title)
    ? collectedSeriesKeys(title)
    : titleSeriesKeys(title);
  if (allowedKeys.some((key) => sameKeyIgnoringThe(key, rank.key)))
    return undefined;
  const keyTokens = comparableKeyTokens(rank.key);
  for (const titleKey of allowedKeys) {
    const titleTokens = comparableKeyTokens(titleKey);
    if (!titleTokens.length || keyTokens.length < titleTokens.length) continue;
    if (!titleTokens.every((token, index) => keyTokens[index] === token))
      continue;
    if (keyTokens.slice(titleTokens.length).every((token) => EDITION_EXTRA_TOKENS.has(token)))
      return undefined;
  }
  return "different work" as const;
}

function editionPathYearConflict(title: Title, candidate: Candidate) {
  if (!candidate.path) return undefined;
  const years = new Set<number>();
  for (const segment of candidate.path.split("/").filter(Boolean)) {
    for (const year of bracketYearValues(segment)) years.add(year);
    for (const year of bareYearValues(segment)) years.add(year);
  }
  if (
    !isCollectedEditionTitle(title) &&
    [...years].some((year) => year < title.year)
  )
    return "wrong issue" as const;
  return undefined;
}

function issuePathConflict(title: Title, candidate: Candidate, unit: number) {
  if (!candidate.path) return undefined;
  const remainder = seriesIssueRemainder(title, candidate.path);
  const leaf = replaceFormatBrackets(stripExt(leafSegment(candidate.path)));
  const generic = /^(?:pages?|scans?|images?|comic|cbz|cbr)$/i.test(
    stripExt(leafSegment(candidate.path)),
  );
  const hasExplicitIssue =
    EXPLICIT_ISSUE_RE.test(maskVolumeMarkers(leaf)) ||
    hasBareIssueAfterVolume(leaf);
  if (hasVolumeLabelAfterSeries(title, candidate.path) && !hasExplicitIssue)
    return "wrong issue" as const;
  if (hasSpecialIssueMarker(title, candidate.path))
    return "wrong issue" as const;
  const rank = issueCandidateRank(title, candidate.path, unit, candidate.info);
  if (
    rank.seriesScore !== 2 &&
    !generic &&
    !isShorthandSeriesKey(title, rank.key)
  )
    return "different work" as const;
  if (rank.yearScore === 0) return "wrong issue" as const;
  if (
    remainder.matched &&
    !cleanIssueRemainder(maskVolumeMarkers(remainder.remainder)) &&
    !remainder.empty
  )
    return "wrong issue" as const;
  const pageIssue = pageIssueEvidence(title, candidate);
  if (pageIssue.conflict) return "wrong issue" as const;
  if (pageIssue.issues.length) {
    const range = parseIssueRange(candidate.path);
    if (range) {
      if (pageIssue.issues.some((value) => value < range[0] || value > range[1]))
        return "wrong issue" as const;
    } else if (
      pageIssue.issues.length > 1 ||
      pageIssue.issues[0] !== unit
    )
      return "wrong issue" as const;
  }
  return pageNameConflict(title, candidate, unit);
}

function isRarData(data: Buffer) {
  if (data.length < 8) return false;
  const head = data.subarray(0, 8).toString("hex");
  return head.startsWith("526172211a0700") || head === "526172211a070100";
}

function rarLimits(limits: ReturnType<typeof bookLimits>, processingDir: string) {
  return {
    maxEntries: limits.maxEntries,
    maxEntryBytes: limits.maxEntryBytes,
    maxExpandedBytes: limits.maxExpandedBytes,
    maxRatio: limits.maxRatio,
    maxXmlBytes: limits.maxXmlBytes,
    workDir: processingDir,
  };
}

function groupCandidates(
  prefix: string,
  imageGroups: Map<string, { pages: number; names: string[] }>,
  xmlByParent: Map<string, Buffer>,
  unsupportedByFolder: Map<string, string[]>,
): Candidate[] {
  const candidates: Candidate[] = [];
  const folders = new Set([...imageGroups.keys(), ...unsupportedByFolder.keys()]);
  if (!folders.size) return candidates;
  const rootXml = xmlByParent.get("");
  for (const parent of folders) {
    const group = imageGroups.get(parent) ?? { pages: 0, names: [] };
    const unsupported = unsupportedByFolder.get(parent) ?? [];
    if (!group.pages && !unsupported.length) continue;
    const path = [prefix, parent].filter(Boolean).join("/");
    const xml =
      xmlByParent.get(parent) ??
      (folders.size === 1 && parent !== "" ? rootXml : undefined);
    const info = parseInfoBuffer(xml);
    const acceptedGifNames = group.names.filter((name) => GIF_IMAGE_RE.test(name));
    candidates.push({
      path,
      pages: group.pages + unsupported.length,
      ...(info ? { info } : {}),
      imageNames: group.names,
      ...(acceptedGifNames.length ? { acceptedGifNames } : {}),
      ...(unsupported.length
        ? {
            unsupportedPages: unsupported.map((entry) => ({
              rule: "unsupported-image-page",
              entry: [prefix, entry].filter(Boolean).join("/"),
            })),
          }
        : {}),
      folder: true,
      container: prefix,
    });
  }
  return candidates;
}

type GifScanCandidate = {
  path: string;
  base: string;
  parent: string;
  bytes: Buffer;
};

async function includeGifPages(
  imageGroups: Map<string, { pages: number; names: string[] }>,
  unsupportedByFolder: Map<string, string[]>,
  gifCandidates: GifScanCandidate[],
) {
  if (!gifCandidates.length) return;
  const accepted = new Set<string>();
  for (const gif of gifCandidates) {
    const folder = gif.path.split("/").slice(0, -1).join("/");
    if (!unsupportedByFolder.get(folder)?.includes(gif.path)) continue;
    let frames: number;
    try {
      frames = await validateGifPage(gif.bytes);
    } catch {
      continue;
    }
    accepted.add(gif.path);
    const group = imageGroups.get(gif.parent) ?? { pages: 0, names: [] };
    group.pages += frames;
    group.names.push(gif.base);
    group.names.sort(
      (left, right) =>
        left.localeCompare(right, "en", { numeric: true }) ||
        (left < right ? -1 : left > right ? 1 : 0),
    );
    imageGroups.set(gif.parent, group);
  }
  if (!accepted.size) return;
  for (const [folder, paths] of [...unsupportedByFolder]) {
    const remaining = paths.filter((path) => !accepted.has(path));
    if (remaining.length) unsupportedByFolder.set(folder, remaining);
    else unsupportedByFolder.delete(folder);
  }
}

async function analyzeArchive(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  depth: number,
  prefix: string,
  processingDir?: string,
): Promise<Candidate[]> {
  if (isRarData(data)) {
    if (!processingDir) throw unsafeError("UNSAFE_PATH", "rar-workdir", prefix || undefined);
    const pages = await readRarPages(data, rarLimits(limits, processingDir));
    const candidates: Candidate[] = [];
    const imageGroups = new Map<string, { pages: number; names: string[] }>();
    const xmlByParent = new Map<string, Buffer>();
    const imageEntries: ImageScanEntry[] = [];
    const gifCandidates: GifScanCandidate[] = [];
    for (const page of pages) {
      const parts = page.path.split("/");
      const parent = parts.slice(0, -1).join("/");
      const lower = page.base.toLowerCase();
      if (lower === "comicinfo.xml") {
        if (!xmlByParent.has(parent)) xmlByParent.set(parent, page.bytes);
        continue;
      }
      if (GIF_IMAGE_RE.test(lower)) {
        imageEntries.push({
          path: page.path,
          base: page.base,
          supported: false,
          unsupported: true,
        });
        if (
          !page.base.startsWith(".") &&
          !parts
            .slice(0, -1)
            .some(
              (part) =>
                part.startsWith(".") || part.toLowerCase() === "__macosx",
            )
        )
          gifCandidates.push({
            path: page.path,
            base: page.base,
            parent,
            bytes: page.bytes,
          });
        continue;
      }
      if (SUPPORTED_IMAGE_RE.test(lower)) {
        const group = imageGroups.get(parent) ?? { pages: 0, names: [] };
        group.pages++;
        group.names.push(page.base);
        imageGroups.set(parent, group);
        imageEntries.push({
          path: page.path,
          base: page.base,
          supported: true,
          unsupported: false,
        });
        continue;
      }
      if (UNSUPPORTED_IMAGE_RE.test(lower)) {
        imageEntries.push({
          path: page.path,
          base: page.base,
          supported: false,
          unsupported: true,
        });
        continue;
      }
      if (/\.(?:cbz|cbr|zip|rar)$/.test(lower)) {
        if (depth >= MAX_DEPTH)
          throw unsafeError("UNSAFE_ARCHIVE", "nested-depth", page.path);
        const path = [prefix, page.path].filter(Boolean).join("/");
        const nested = await analyzeArchive(page.bytes, limits, depth + 1, path, processingDir);
        for (const candidate of nested) {
          if (candidate.path === path) candidate.container = prefix;
          candidates.push(candidate);
        }
      }
    }
    const unsupportedByFolder = unsupportedImagePages(imageEntries);
    await includeGifPages(imageGroups, unsupportedByFolder, gifCandidates);
    candidates.push(
      ...groupCandidates(
        prefix,
        imageGroups,
        xmlByParent,
        unsupportedByFolder,
      ),
    );
    markStructuralSide(candidates);
    return candidates;
  }
  const candidates: Candidate[] = [];
  const imageGroups = new Map<string, { pages: number; names: string[] }>();
  const xmlByParent = new Map<string, Buffer>();
  const imageEntries: ImageScanEntry[] = [];
  const gifCandidates: GifScanCandidate[] = [];
  await scanZip(data, limits, async (entry) => {
    if (entry.kind === "xml") {
      if (!xmlByParent.has(entry.parent)) xmlByParent.set(entry.parent, await entry.read());
      return;
    }
    if (entry.kind === "gif-image") {
      imageEntries.push({
        path: entry.name,
        base: entry.base,
        supported: false,
        unsupported: true,
      });
      gifCandidates.push({
        path: entry.name,
        base: entry.base,
        parent: entry.parent,
        bytes: await entry.read(),
      });
      return;
    }
    if (entry.kind === "unsupported-image") {
      imageEntries.push({
        path: entry.name,
        base: entry.base,
        supported: false,
        unsupported: true,
      });
      return;
    }
    if (entry.kind === "image") {
      const group = imageGroups.get(entry.parent) ?? { pages: 0, names: [] };
      group.pages++;
      group.names.push(entry.name);
      imageGroups.set(entry.parent, group);
      imageEntries.push({
        path: entry.name,
        base: entry.base,
        supported: true,
        unsupported: false,
      });
      return;
    }
    if (depth >= MAX_DEPTH)
      throw unsafeError("UNSAFE_ARCHIVE", "nested-depth", entry.name);
    const path = [prefix, entry.name].filter(Boolean).join("/");
    const bytes = await entry.read();
    const nested = await analyzeArchive(bytes, limits, depth + 1, path, processingDir);
    for (const candidate of nested) {
      if (candidate.path === path) candidate.container = prefix;
      candidates.push(candidate);
    }
  });
  const unsupportedByFolder = unsupportedImagePages(imageEntries);
  await includeGifPages(imageGroups, unsupportedByFolder, gifCandidates);
  candidates.push(
    ...groupCandidates(
      prefix,
      imageGroups,
      xmlByParent,
      unsupportedByFolder,
    ),
  );
  markStructuralSide(candidates);
  return candidates;
}

function targetRelevant(targets: Map<string, number[]>, path: string) {
  if (targets.has(path)) return true;
  for (const target of targets.keys()) if (target.startsWith(path + "/")) return true;
  return false;
}

function pushPages(
  result: Map<number, { name: string; bytes: Buffer }[]>,
  units: number[],
  page: { name: string; bytes: Buffer },
) {
  for (const unit of units) {
    const list = result.get(unit) ?? [];
    list.push(page);
    result.set(unit, list);
  }
}

function gifPageAccepted(
  acceptedGifs: Map<string, Set<string>>,
  groupPath: string,
  name: string,
  base: string,
) {
  const accepted = acceptedGifs.get(groupPath);
  return !!accepted && (accepted.has(name) || accepted.has(base));
}

async function extractFromArchive(
  data: Buffer,
  limits: ReturnType<typeof bookLimits>,
  targets: Map<string, number[]>,
  acceptedGifs: Map<string, Set<string>>,
  prefix: string,
  depth: number,
  processingDir: string | undefined,
  result: Map<number, { name: string; bytes: Buffer }[]>,
): Promise<void> {
  if (isRarData(data)) {
    if (!processingDir) throw unsafeError("UNSAFE_PATH", "rar-workdir", prefix || undefined);
    const pages = await readRarPages(data, rarLimits(limits, processingDir));
    for (const page of pages) {
      const parts = page.path.split("/");
      const parent = parts.slice(0, -1).join("/");
      const lower = page.base.toLowerCase();
      if (/\.(?:jpe?g|png|webp|gif)$/.test(lower)) {
        const groupPath = [prefix, parent].filter(Boolean).join("/");
        const units = targets.get(groupPath);
        if (!units) continue;
        if (
          GIF_IMAGE_RE.test(lower) &&
          !gifPageAccepted(acceptedGifs, groupPath, page.path, page.base)
        )
          continue;
        pushPages(result, units, { name: page.path, bytes: page.bytes });
        continue;
      }
      if (/\.(?:cbz|cbr|zip|rar)$/.test(lower)) {
        const path = [prefix, page.path].filter(Boolean).join("/");
        if (!targetRelevant(targets, path)) continue;
        if (depth >= MAX_DEPTH)
          throw unsafeError("UNSAFE_ARCHIVE", "nested-depth", page.path);
        await extractFromArchive(
          page.bytes,
          limits,
          targets,
          acceptedGifs,
          path,
          depth + 1,
          processingDir,
          result,
        );
      }
    }
    return;
  }
  await scanZip(data, limits, async (entry) => {
    if (entry.kind === "image" || entry.kind === "gif-image") {
      const groupPath = [prefix, entry.parent].filter(Boolean).join("/");
      const units = targets.get(groupPath);
      if (!units) return;
      if (
        entry.kind === "gif-image" &&
        !gifPageAccepted(acceptedGifs, groupPath, entry.name, entry.base)
      )
        return;
      const bytes = await entry.read();
      pushPages(result, units, { name: entry.name, bytes });
      return;
    }
    if (entry.kind !== "nested") return;
    const path = [prefix, entry.name].filter(Boolean).join("/");
    if (!targetRelevant(targets, path)) return;
    if (depth >= MAX_DEPTH)
      throw unsafeError("UNSAFE_ARCHIVE", "nested-depth", entry.name);
    const bytes = await entry.read();
    await extractFromArchive(
      bytes,
      limits,
      targets,
      acceptedGifs,
      path,
      depth + 1,
      processingDir,
      result,
    );
  });
}
function editionRange(units: number[]) {
  const sorted = [...new Set(units)].filter((unit) => Number.isSafeInteger(unit) && unit > 0).sort((a, b) => a - b);
  if (!sorted.length) return [];
  return Array.from({ length: sorted[sorted.length - 1]! - sorted[0]! + 1 }, (_, index) => sorted[0]! + index);
}

function comicInfoShowsIssueOfSeries(info: BookInfo | undefined) {
  if (!info) return false;
  const rawCount = info.Count;
  const count =
    typeof rawCount === "number"
      ? rawCount
      : typeof rawCount === "string" && /^\d+$/.test(rawCount.trim())
        ? Number(rawCount)
        : typeof rawCount === "string"
          ? Number(rawCount.match(/\d+/)?.[0] ?? "")
          : undefined;
  const number = typeof info.Number === "number" && Number.isSafeInteger(info.Number) ? info.Number : undefined;
  if (count !== undefined && Number.isSafeInteger(count) && count > 1) return true;
  if (number !== undefined && number > 1) return true;
  return false;
}

export async function inspectComicContent(
  data: Buffer,
  title: Title,
  options: { units: number[]; processingDir?: string; releaseName?: string; singleBook?: boolean },
): Promise<ComicContentReport> {
  const limits = bookLimits(data.length);
  const declared = declaredRanges(options.releaseName);
  const collectedTitle = isCollectedEditionTitle(title);
  const wholeRun = wholeRunEditionName(options.releaseName) || collectedTitle;
  const wanted = editionRange(options.units);
  if (!wanted.length)
    return { ok: false, reason: "no requested issues", mode: "single", completeByEdition: false, issues: [], pages: 0, candidates: [] };
  const candidates = await analyzeArchive(data, limits, 0, "", options.processingDir);
  if (!candidates.length)
    return { ok: false, reason: "archive has no readable comic pages", mode: "single", completeByEdition: false, issues: [], pages: 0, candidates: [] };

  const reject = (
    reason: string,
    mode: ComicContentReport["mode"],
    detail?: { rule?: string; entry?: string },
  ): ComicContentReport => ({
    ok: false,
    reason,
    ...(detail?.rule ? { rule: detail.rule } : {}),
    ...(detail?.entry ? { entry: detail.entry } : {}),
    mode,
    completeByEdition: false,
    issues: [],
    pages: candidates.reduce((sum, candidate) => sum + candidate.pages, 0),
    candidates: [],
  });
  const rejectUnsupported = (
    candidate: Candidate,
    mode: ComicContentReport["mode"],
  ): ComicContentReport | undefined => {
    const bad = candidate.unsupportedPages?.[0];
    return bad
      ? reject("unsupported image page: " + bad.entry, mode, bad)
      : undefined;
  };

  if (
    options.releaseName &&
    hasSpecialIssueMarker(title, options.releaseName)
  )
    return reject(
      "wrong issue",
      wanted.length > 1 ? "edition" : "single",
    );
  if (collectedTitle) {
    const volumeConflict = collectedVolumeConflict(title, options.releaseName);
    if (volumeConflict)
      return reject(
        volumeConflict,
        wanted.length > 1 ? "edition" : "single",
      );
    const releaseConflict = collectedReleaseConflict(
      title,
      options.releaseName,
    );
    if (releaseConflict)
      return reject(
        releaseConflict,
        wanted.length > 1 ? "edition" : "single",
      );
  }
  const collectedReleaseWording =
    !!options.releaseName && COLLECTED_TITLE_RE.test(options.releaseName);
  const realCandidates = candidates.filter(
    (candidate) => !candidate.side && !isExtraName(candidate.path),
  );
  if (!realCandidates.length) return reject("no requested issues", "issues");
  if (options.singleBook && realCandidates.length !== 1)
    return reject("not one complete book", "issues");
  let collectedSingleBook = false;
  if (wanted.length === 1 && !collectedTitle && collectedReleaseWording) {
    const candidate = realCandidates[0];
    const info = candidate?.info;
    const titleOk = infoMatchesTitle(title, info);
    const rawIssueNumber =
      info && typeof (info as { RawNumber?: unknown }).RawNumber === "string"
        ? String((info as { RawNumber?: unknown }).RawNumber).trim()
        : "";
    const infoNumber = Number(info?.Number);
    const hasIssueNumber =
      !!info &&
      (rawIssueNumber !== "" ||
        (typeof info.Number === "number" && Number.isFinite(infoNumber)));
    const infoYear = Number(info?.Year);
    const currentYear = new Date().getFullYear();
    const metadataVolumes = [info?.Series, info?.Title]
      .filter((value): value is string => typeof value === "string")
      .map((value) => collectedVolumeNumber(value))
      .filter((value): value is number => value !== undefined);
    const badMetadataVolume = metadataVolumes.some((value) => value !== 1);
    const releaseVolume = options.releaseName
      ? collectedVolumeNumber(options.releaseName)
      : undefined;
    const pageEvidence = candidate
      ? pageIssueEvidence(title, candidate)
      : { issues: [] as number[], conflict: false };
    const pageConflict = candidate ? pageNameConflict(title, candidate) : undefined;
    if (pageConflict) return reject(pageConflict, "single");
    const pageTitleProof =
      !!candidate &&
      !info &&
      candidate.imageNames.some((name) =>
        seriesIssueRemainder(
          title,
          leafSegment(name).replace(/\.(?:jpe?g|png|webp|gif)$/i, ""),
        ).matched,
      );
    collectedSingleBook =
      realCandidates.length === 1 &&
      !!candidate &&
      (titleOk === true || pageTitleProof) &&
      candidate.pages >= COMIC_CONTENT_MIN_COLLECTED_PAGES &&
      !hasIssueNumber &&
      !badMetadataVolume &&
      !pageEvidence.conflict &&
      (releaseVolume === undefined || releaseVolume === 1) &&
      (!Number.isSafeInteger(infoYear) ||
        infoYear <= 0 ||
        (infoYear >= title.year - 1 && infoYear <= currentYear)) &&
      !pageEvidence.issues.some((unit) => unit !== wanted[0]);
    if (!collectedSingleBook && titleOk !== false)
      return reject("wrong issue", "single");
  }

  // A single flat book (or a single folder/archive) is one work. If several
  // issues are requested it is judged as an edition/omnibus.
  if (realCandidates.length === 1) {
    const candidate = realCandidates[0]!;
    const info = candidate.info;
    const titleOk = infoMatchesTitle(title, info);
    if (titleOk === false) return reject("different work", wanted.length > 1 ? "edition" : "single");
    const folderRange = candidate.path ? parseIssueRange(candidate.path) : undefined;
    const conflict = runConflict(title, info, wanted.length > 1 || !!folderRange);
    if (conflict) return reject(conflict, wanted.length > 1 ? "edition" : "single");
    if (
      !folderRange &&
      wanted.length > 1 &&
      !collectedTitle &&
      info &&
      Number.isSafeInteger(Number(info.Number)) &&
      Number(info.Number) > 0 &&
      Number.isSafeInteger(Number(info.Year)) &&
      Number(info.Year) > 0 &&
      Math.abs(Number(info.Year) - title.year) > 1
    ) {
      const infoYear = Number(info.Year);
      let yearMismatch = infoYear < title.year;
      if (!yearMismatch) {
        const releaseYears = new Set<number>();
        for (const match of (options.releaseName ?? "")
          .normalize("NFKC")
          .matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)) {
          const value = Number(match[1]);
          if (Number.isSafeInteger(value)) releaseYears.add(value);
        }
        yearMismatch = !releaseYears.has(title.year);
      }
      if (yearMismatch)
        return reject("issue 1 year does not match the run", "edition");
    }
    const unsupported = rejectUnsupported(
      candidate,
      wanted.length > 1 || collectedTitle || collectedSingleBook ? "edition" : "single",
    );
    if (unsupported) return unsupported;
    if (collectedSingleBook) {
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: candidate.pages,
        candidates: [contentIssue(wanted[0]!, candidate)],
        volumes: [1],
      };
    }
    if (collectedTitle) {
      const embeddedTitle =
        typeof info?.Title === "string" ? info.Title.trim() : "";
      if (embeddedTitle) {
        const titleConflict = collectedReleaseConflict(title, embeddedTitle);
        if (titleConflict) return reject(titleConflict, "edition");
      }
      const expectedBookVolume = collectedVolumeNumber(title.name);
      for (const raw of [info?.Series, info?.Title]) {
        if (typeof raw !== "string") continue;
        const value = collectedVolumeNumber(raw);
        if (value === undefined) continue;
        if (expectedBookVolume === undefined) {
          if (value >= 2) return reject("wrong issue", "edition");
        } else if (value !== expectedBookVolume) {
          return reject("wrong issue", "edition");
        }
      }
      if (candidate.path) {
        const memberLeaf = replaceFormatBrackets(
          stripExt(leafSegment(candidate.path)),
        );
        const memberVolumeConflict = collectedVolumeConflict(
          title,
          memberLeaf,
        );
        if (memberVolumeConflict)
          return reject(memberVolumeConflict, "edition");
        const memberStoryConflict = collectedReleaseConflict(
          title,
          memberLeaf,
        );
        if (memberStoryConflict)
          return reject(memberStoryConflict, "edition");
      }
      const seriesConflict = editionSeriesConflict(title, candidate, wanted[0]!);
      if (seriesConflict) return reject(seriesConflict, "edition");
      const yearConflict = editionPathYearConflict(title, candidate);
      if (yearConflict) return reject(yearConflict, "edition");
      const titleVolume = collectedVolumeNumber(title.name);
      const declaredSingle = options.releaseName
        ? collectedVolumeNumber(options.releaseName)
        : undefined;
      if (
        declaredSingle !== undefined &&
        declaredSingle >= 2 &&
        declaredSingle !== titleVolume
      )
        return reject("missing volume 1", "edition");
      if (candidate.path) {
        const leafVolume = leafVolumeNumber(candidate.path);
        const leafRange = leafVolumeRange(candidate.path);
        if (
          leafVolume !== undefined &&
          leafVolume >= 2 &&
          leafVolume !== titleVolume
        )
          return reject("missing volume 1", "edition");
        const declaredRange = declaredRanges(options.releaseName).volumeRange;
        if (declaredRange && declaredRange[1] > declaredRange[0]) {
          const covered =
            !!leafRange &&
            leafRange[0] <= declaredRange[0] &&
            leafRange[1] >= declaredRange[1];
          if (!covered && leafVolume !== undefined) {
            const missing: number[] = [];
            for (let volume = declaredRange[0]; volume <= declaredRange[1]; volume++)
              if (volume !== leafVolume) missing.push(volume);
            if (missing.length)
              return reject("missing volume " + missing.join(", "), "edition");
          }
        }
      }
      const pageIssues = pageIssueEvidence(title, candidate).issues;
      if (pageIssues.length) {
        const missingPageIssues = wanted.filter(
          (unit) => !pageIssues.includes(unit),
        );
        if (missingPageIssues.length)
          return reject(
            "missing issues " + missingPageIssues.join(", "),
            "issues",
          );
      }
      const floor = Math.max(
        COMIC_CONTENT_MIN_COLLECTED_PAGES,
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length,
      );
      if (candidate.pages < floor) return reject("tiny page count", "edition");
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: candidate.pages,
        candidates: [contentIssue(wanted[0]!, candidate)],
        volumes: [1],
      };
    }
    if (folderRange) {
      const [first, last] = folderRange;
      const rangeConflict = issuePathConflict(title, candidate, first);
      if (rangeConflict) return reject(rangeConflict, "edition");
      const infoNumber = Number(info?.Number);
      if (
        info &&
        Number.isSafeInteger(infoNumber) &&
        infoNumber > 0 &&
        (infoNumber < first ||
          infoNumber > last ||
          !wanted.includes(infoNumber))
      )
        return reject("wrong issue", "edition");
      const pageIssues = pageIssueEvidence(title, candidate).issues;
      if (
        pageIssues.length &&
        wanted.some((unit) => !pageIssues.includes(unit))
      )
        return reject("wrong issue", "issues");
      const missing = wanted.filter((unit) => unit < first || unit > last);
      if (missing.length) return reject("missing issues " + missing.join(", "), "issues");
      const span = last - first + 1;
      const minimum =
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * Math.max(wanted.length, span);
      if (candidate.pages < minimum) return reject("tiny page count", "edition");
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: candidate.pages,
        candidates: [contentIssue(wanted[0]!, candidate)],
        volumes: [1],
      };
    }
    if (wanted.length === 1) {
      if (info && Number.isSafeInteger(info.Number) && info.Number !== wanted[0])
        return reject("wrong issue", "single");
      if (candidate.path) {
        const pathConflict = issuePathConflict(title, candidate, wanted[0]!);
        if (pathConflict)
          return reject(pathConflict, "single");
      } else {
        if (options.releaseName) {
          const releaseYear = statedYearEvidence(
            title,
            [options.releaseName],
            options.releaseName,
            info,
            wanted[0]!,
          );
          if (releaseYear.score === 0)
            return reject("wrong issue", "single");
          const releaseRemainder = seriesIssueRemainder(
            title,
            options.releaseName,
          );
          const releaseIssue = releaseRemainder.matched
            ? parseIssueFromText(
                replaceFormatBrackets(releaseRemainder.remainder).trim(),
              )
            : undefined;
          if (
            releaseIssue !== undefined &&
            releaseIssue !== wanted[0]
          )
            return reject("wrong issue", "single");
          if (releaseIssue === undefined) {
            const releaseVolume = collectedVolumeNumber(options.releaseName);
            if (releaseVolume !== undefined && releaseVolume >= 2)
              return reject("wrong issue", "single");
          }
        }
        if (info) {
          const rank = issueCandidateRank(title, "", wanted[0]!, info);
          if (rank.yearScore === 0) return reject("wrong issue", "single");
        }
        const rootIssue = rootPageProof(
          title,
          candidate.imageNames,
          wanted[0]!,
          info,
          options.releaseName,
        );
        if (
          rootIssue === "volume" ||
          rootIssue === "ambiguous" ||
          rootIssue === "wrong" ||
          rootIssue === "year" ||
          rootIssue === "unproven" ||
          rootIssue !== wanted[0]
        )
          return reject("wrong issue", "single");
      }
      if (candidate.path) {
        const remainder = seriesIssueRemainder(title, candidate.path);
        const formattedRemainder = replaceFormatBrackets(remainder.remainder);
        const parsedRemainder = remainder.matched
          ? parseIssueFromText(formattedRemainder.trim())
          : parseIssueNumber(candidate.path);
        const parsedAfterVolume =
          parsedRemainder === undefined &&
          remainder.matched &&
          volumeMarkers(formattedRemainder).length
            ? parseIssueFromText(
                replaceFormatBrackets(
                  maskVolumeMarkers(remainder.remainder),
                ).trim(),
              )
            : undefined;
        const pageIssues = pageIssueEvidence(title, candidate).issues;
        const namedIssue =
          parsedRemainder ??
          parsedAfterVolume ??
          (pageIssues.length === 1 ? pageIssues[0] : undefined);
        const leaf = replaceFormatBrackets(stripExt(leafSegment(candidate.path)));
        const prefixEnd = matchedSeriesPrefixEnd(title, leaf);
        const marker = volumeMarkers(leaf).find((item) => item.index >= prefixEnd);
        if (namedIssue === undefined && (marker !== undefined || hasVolumeToken(leaf)))
          return reject("wrong issue", "single");
        if (namedIssue === undefined && parseVolumeNumber(candidate.path) !== undefined)
          return reject("wrong issue", "single");
        const hasInfoNumber = !!info && Number.isSafeInteger(info.Number) && info.Number > 0;
        if (namedIssue === undefined && !hasInfoNumber && wanted[0] !== 1)
          return reject("wrong issue", "single");
        if (namedIssue !== undefined && namedIssue !== wanted[0])
          return reject("wrong issue", "single");
      }
      if (options.singleBook) {
        if (comicInfoShowsIssueOfSeries(info))
          return reject("single issue of a series", "single");
        if (candidate.pages < COMIC_CONTENT_MIN_COLLECTED_PAGES)
          return reject("tiny page count", "single");
      }
      const singleFloor = /\bdeluxe\b/i.test(title.name)
        ? COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE
        : COMIC_CONTENT_MIN_SPECIAL_PAGES;
      if (candidate.pages < singleFloor)
        return reject("tiny page count", "single");
      return {
        ok: true,
        mode: "single",
        completeByEdition: false,
        issues: wanted,
        pages: candidate.pages,
        candidates: [contentIssue(wanted[0]!, candidate)],
      };
    }
    {
      const seriesConflict = editionSeriesConflict(title, candidate, wanted[0]!);
      if (seriesConflict) return reject(seriesConflict, "edition");
      const yearConflict = editionPathYearConflict(title, candidate);
      if (yearConflict) return reject(yearConflict, "edition");
      const storyConflict = collectedPlanStoryConflict(
        candidate,
        info,
        options.releaseName,
      );
      if (storyConflict) return reject(storyConflict, "edition");
    }
    if (
      info &&
      Number.isSafeInteger(Number(info.Number)) &&
      Number(info.Number) > 0 &&
      !wanted.includes(Number(info.Number))
    )
      return reject("wrong issue", "edition");
    if (declared.issueRange) {
      const [first, last] = declared.issueRange;
      const missing = wanted.filter(
        (unit) => unit < first || unit > last,
      );
      if (missing.length)
        return reject("missing issues " + missing.join(", "), "edition");
    }
    const releaseVolume = options.releaseName
      ? collectedVolumeNumber(options.releaseName)
      : undefined;
    if (releaseVolume !== undefined) {
      const titleVolume = collectedVolumeNumber(title.name);
      if (titleVolume !== undefined) {
        if (releaseVolume !== titleVolume)
          return reject("wrong issue", "edition");
      } else if (releaseVolume >= 2) {
        return reject("missing volume 1", "edition");
      } else if (releaseVolume === 1 && wanted.length > 1) {
        const hasWholeRunMarker =
          /\b(?:tpb|trade\s*paperbacks?)\b/i.test(
            options.releaseName ?? "",
          ) || wholeRun;
        const enoughPages =
          candidate.pages >=
          COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length;
        if (!(hasWholeRunMarker && enoughPages)) {
          const missing = wanted
            .slice(1)
            .slice(0, 20)
            .map((_, index) => index + 2);
          return reject(
            "missing volume " + missing.join(", "),
            "edition",
          );
        }
      }
    }
    if (candidate.path) {
      const leaf = stripExt(leafSegment(candidate.path));
      const parsedIssue = parseIssueNumber(candidate.path);
      const withoutBrackets = leaf.replace(/[\(\[][^)\]]*[\)\]]/g, " ").trim();
      const issue =
        parsedIssue !== undefined &&
        (EXPLICIT_ISSUE_RE.test(leaf) ||
          /(?:^|[\s._-])0*\d{1,4}$/.test(withoutBrackets))
          ? parsedIssue
          : undefined;
      const minimumForRun =
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length;
      const editionNumber =
        !!info &&
        Number(info.Number) === 1 &&
        candidate.pages >= minimumForRun &&
        releaseNameAllowsEditionNumber(options.releaseName, wholeRun);
      if (issue !== undefined && !editionNumber) {
        const missing = wanted.filter((unit) => unit !== issue);
        return reject("missing issues " + missing.join(", "), "issues");
      }
      if (!editionNumber) {
        const leafVolume = leafVolumeNumber(candidate.path);
        const leafRange = leafVolumeRange(candidate.path);
        const declaredRange = declaredRanges(options.releaseName).volumeRange;
        const declaredSingle = declaredVolumeNumber(options.releaseName);
        if (declaredRange) {
          const covered =
            !!leafRange &&
            leafRange[0] <= declaredRange[0] &&
            leafRange[1] >= declaredRange[1];
          if (!covered) {
            const present = leafVolume ?? declaredRange[0];
            const missing: number[] = [];
            for (let volume = declaredRange[0]; volume <= declaredRange[1]; volume++)
              if (volume !== present) missing.push(volume);
            if (missing.length)
              return reject("missing volume " + missing.join(", "), "edition");
            if (wanted.length > 1 && declaredRange[1] === declaredRange[0])
              return reject("missing volume 2", "edition");
          }
        }
        const tpbRelease =
          !!options.releaseName &&
          /\b(?:tpb|trade\s*paperbacks?)\b/i.test(options.releaseName);
        const tpbVol1Coverage =
          tpbRelease &&
          declaredSingle === 1 &&
          candidate.pages >=
            COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length;
        if (
          declaredSingle !== undefined &&
          wanted.length > 1 &&
          !tpbVol1Coverage
        ) {
          const missing = wanted
            .slice(1)
            .slice(0, 20)
            .map((_, index) => index + 2);
          return reject("missing volume " + missing.join(", "), "edition");
        }
        if (leafVolume !== undefined && leafVolume >= 2)
          return reject("missing volume 1", "edition");
        // A wrapper folder/file name decides nothing beyond the release name;
        // the page floor below still rejects a short book.
      }
    }
    const pageIssues = pageIssueEvidence(title, candidate).issues;
    if (pageIssues.length) {
      const missingPageIssues = wanted.filter(
        (unit) => !pageIssues.includes(unit),
      );
      if (missingPageIssues.length)
        return reject(
          "missing issues " + missingPageIssues.join(", "),
          "issues",
        );
    }
    const coveredRange = candidate.path
      ? leafVolumeRange(candidate.path)
      : undefined;
    const declaredVolumeRange = declaredRanges(options.releaseName).volumeRange;
    const rangeVolumes =
      coveredRange &&
      (!declaredVolumeRange ||
        (coveredRange[0] <= declaredVolumeRange[0] &&
          coveredRange[1] >= declaredVolumeRange[1]))
        ? Array.from(
            { length: coveredRange[1] - coveredRange[0] + 1 },
            (_, index) => coveredRange[0] + index,
          )
        : undefined;
    const minimum = COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length;
    if (candidate.pages < minimum) return reject("tiny page count", "edition");
    return {
      ok: true,
      mode: "edition",
      completeByEdition: true,
      issues: wanted,
      pages: candidate.pages,
      candidates: [contentIssue(1, candidate)],
      volumes: rangeVolumes ?? [1],
    };
  }

  type Classified =
    | { kind: "extra"; candidate: Candidate }
    | { kind: "issue"; candidate: Candidate; unit: number; path: string }
    | { kind: "range"; candidate: Candidate; first: number; last: number }
    | { kind: "volume"; candidate: Candidate; volume: number }
    | { kind: "unknown"; candidate: Candidate };

  const classified: Classified[] = [];
  for (const candidate of candidates) {
    const name = candidate.path;
    if (isExtraName(name) || (candidate.side && !wholeRun)) {
      classified.push({ kind: "extra", candidate });
      continue;
    }
    if (hasSpecialIssueMarker(title, name)) {
      classified.push({ kind: "extra", candidate });
      continue;
    }
    const info = candidate.info;
    const infoTitle = infoMatchesTitle(title, info);
    if (infoTitle === false) return reject("different work", "issues");
    const rawLeaf = stripExt(leafSegment(name));
    const leaf = replaceFormatBrackets(rawLeaf);
    const issueRange = parseIssueRange(rawLeaf);
    const prefixEnd = matchedSeriesPrefixEnd(title, leaf);
    const marker = volumeMarkers(leaf).find((item) => item.index >= prefixEnd);
    const compactV = marker?.kind === "v";
    const volumeLabel =
      (!!marker && !compactV) || (!marker && hasVolumeLabelAfterSeries(title, name));
    const hasExplicitIssue =
      EXPLICIT_ISSUE_RE.test(maskVolumeMarkers(leaf)) ||
      hasBareIssueAfterVolume(leaf);
    const editionCandidate =
      wholeRun ||
      !!issueRange ||
      COLLECTED_RE.test(leaf) ||
      (volumeLabel && !hasExplicitIssue);
    const conflict = runConflict(title, info, editionCandidate);
    if (conflict) return reject(conflict, "issues");
    if (issueRange) {
      classified.push({
        kind: "range",
        candidate,
        first: issueRange[0],
        last: issueRange[1],
      });
      continue;
    }
    const collectedMarker = COLLECTED_RE.test(leaf);
    const numberedVolume = volumeLabel && !hasExplicitIssue;
    if (collectedMarker || numberedVolume) {
      const volume = parseVolumeNumber(name);
      classified.push({ kind: "volume", candidate, volume: volume ?? 0 });
      continue;
    }
    if (hasVolumeLabelAfterSeries(title, name) && !hasExplicitIssue) {
      const volume = parseVolumeNumber(name);
      classified.push({ kind: "volume", candidate, volume: volume ?? 0 });
      continue;
    }
    if (info && infoTitle === true && Number.isSafeInteger(info.Number) && info.Number > 0) {
      classified.push({ kind: "issue", candidate, unit: info.Number, path: candidate.path });
      continue;
    }
    const remainder = seriesIssueRemainder(title, name);
    const formattedRemainder = replaceFormatBrackets(remainder.remainder);
    let issue = remainder.matched
      ? parseIssueFromText(formattedRemainder.trim())
      : parseIssueNumber(name);
    if (
      issue === undefined &&
      remainder.matched &&
      volumeMarkers(formattedRemainder).length
    )
      issue = parseIssueFromText(
        replaceFormatBrackets(maskVolumeMarkers(remainder.remainder)).trim(),
      );
    if (issue === undefined) {
      const pageIssues = pageIssueEvidence(title, candidate).issues;
      if (pageIssues.length === 1) issue = pageIssues[0];
    }
    if (issue !== undefined) {
      if (!info && !collectedTitle && !wholeRun) {
        if (foreignFolderUnderSeries(title, name))
          return reject("different work", "issues");
        const rank = issueCandidateRank(title, name, issue, info);
        if (
          rank.seriesScore !== 2 &&
          rank.key !== "" &&
          !isShorthandSeriesKey(title, rank.key) &&
          !pathMentionsSeries(title, name)
        )
          return reject("different work", "issues");
      }
      classified.push({ kind: "issue", candidate, unit: issue, path: candidate.path });
      continue;
    }
    classified.push({ kind: "unknown", candidate });
  }

  const issueEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "issue" }> => entry.kind === "issue",
  );
  const requiredIssues = editionRange([
    ...wanted,
    ...(declared.issueRange
      ? Array.from(
          { length: declared.issueRange[1] - declared.issueRange[0] + 1 },
          (_, index) => declared.issueRange![0] + index,
        )
      : []),
  ]);
  let missingIssues: string | undefined;
  if (!collectedTitle && issueEntries.length) {
    const grouped = new Map<number, Extract<Classified, { kind: "issue" }>[]>();
    for (const entry of issueEntries) {
      const list = grouped.get(entry.unit) ?? [];
      list.push(entry);
      grouped.set(entry.unit, list);
    }
    const byUnit = new Map<number, Extract<Classified, { kind: "issue" }>>();
    const requiredSet = new Set(requiredIssues);
    for (const [unit, list] of grouped) {
      if (!requiredSet.has(unit)) continue;
      let chosen: Extract<Classified, { kind: "issue" }>;
      if (list.length === 1) {
        const entry = list[0]!;
        const rank = issueCandidateRank(
          title,
          entry.path,
          entry.unit,
          entry.candidate.info,
        );
        if (
          (rank.seriesScore !== 2 &&
            rank.key !== "" &&
            !isShorthandSeriesKey(title, rank.key)) ||
          rank.yearScore === 0
        )
          return reject("different work", "issues");
        chosen = entry;
      } else {
        const ranked = list.map((entry) => ({
          entry,
          ...issueCandidateRank(title, entry.path, entry.unit, entry.candidate.info),
        }));
        const eligible = ranked.filter(
          (item) => item.seriesScore === 2 && item.yearScore > 0,
        );
        if (!eligible.length) return reject("ambiguous series for issue " + unit, "issues");
        const bestSeries = Math.max(...eligible.map((item) => item.seriesScore));
        let pool = eligible.filter((item) => item.seriesScore === bestSeries);
        const bestYear = Math.max(...pool.map((item) => item.yearScore));
        pool = pool.filter((item) => item.yearScore === bestYear);
        if (new Set(pool.map((item) => item.key)).size > 1)
          return reject("ambiguous series for issue " + unit, "issues");
        if (pool.length > 1) {
          const nonVariants = pool.filter(
            (item) => !isVariantCoverName(item.entry.path),
          );
          if (nonVariants.length === 1) {
            pool = nonVariants;
          } else if (nonVariants.length === 0) {
            pool = [
              [...pool].sort((left, right) =>
                left.entry.path.localeCompare(right.entry.path, "en", {
                  numeric: true,
                }),
              )[0]!,
            ];
          } else {
            return reject("ambiguous issue copy for issue " + unit, "issues");
          }
        }
        let candidatesPool = pool.map((item) => item.entry);
        const explicit = candidatesPool.filter((entry) =>
          EXPLICIT_ISSUE_RE.test(leafSegment(entry.path)) ||
          compactVLabel(entry.path),
        );
        if (explicit.length === 1) {
          chosen = explicit[0]!;
        } else {
          if (explicit.length > 1) candidatesPool = explicit;
          if (candidatesPool.length > 1)
            return reject("ambiguous issue copy for issue " + unit, "issues");
          chosen = candidatesPool[0]!;
        }
      }
      const pageConflict = pageNameConflict(title, chosen.candidate, unit);
      if (pageConflict) return reject(pageConflict, "issues");
      const chosenPageIssue = pageIssueEvidence(title, chosen.candidate);
      if (
        chosenPageIssue.conflict ||
        chosenPageIssue.issues.length > 1 ||
        (chosenPageIssue.issues.length === 1 &&
          chosenPageIssue.issues[0] !== unit)
      )
        return reject("wrong issue", "issues");
      const unsupported = rejectUnsupported(chosen.candidate, "issues");
      if (unsupported) return unsupported;
      byUnit.set(unit, chosen);
    }
    const missing = requiredIssues.filter((unit) => !byUnit.has(unit));
    if (!missing.length) {
      const pageCounts = requiredIssues.map((unit) => byUnit.get(unit)!.candidate.pages);
      if (pageCounts.some((pages) => pages < COMIC_CONTENT_MIN_SPECIAL_PAGES))
        return reject("tiny page count", "issues");
      const short = pageCounts.filter((pages) => pages < COMIC_CONTENT_MIN_ISSUE_PAGES);
      const allowedShort = Math.max(1, Math.floor(requiredIssues.length * 0.05));
      const needed =
        COMIC_CONTENT_MIN_ISSUE_PAGES * (requiredIssues.length - short.length) +
        COMIC_CONTENT_MIN_SPECIAL_PAGES * short.length;
      if (short.length > allowedShort || pageCounts.reduce((sum, pages) => sum + pages, 0) < needed)
        return reject("tiny page count", "issues");
      const selected = requiredIssues.map((unit) => {
        const entry = byUnit.get(unit)!;
        return contentIssue(unit, entry.candidate);
      });
      return {
        ok: true,
        mode: "issues",
        completeByEdition: false,
        issues: requiredIssues,
        pages: selected.reduce((sum, entry) => sum + entry.pages, 0),
        candidates: selected,
      };
    }
    missingIssues = "missing issues " + missing.join(", ");
  }

  if (wholeRun && missingIssues) {
    const hard = issueEntries.some((entry) => {
      const leaf = stripExt(leafSegment(entry.path));
      if (EXPLICIT_ISSUE_FOLDER_RE.test(leaf)) return true;
      const info = entry.candidate.info;
      return (
        !!info &&
        Number.isSafeInteger(Number(info.Number)) &&
        Number(info.Number) > 0
      );
    });
    if (hard) return reject(missingIssues, "issues");
    const parts = new Set(issueEntries.map((entry) => entry.unit)).size;
    const median = medianOf(issueEntries.map((entry) => entry.candidate.pages)) ?? 0;
    if (parts < requiredIssues.length && median <= 40)
      return reject(missingIssues, "issues");
  }
  if (wholeRun) {
    const primary = classified.filter((entry) => entry.kind !== "extra");
    if (primary.length) {
      for (const entry of primary) {
        const unsupported = rejectUnsupported(entry.candidate, "edition");
        if (unsupported) return unsupported;
        const yearConflict = editionPathYearConflict(title, entry.candidate);
        if (yearConflict) return reject(yearConflict, "edition");
      }
      if (collectedTitle) {
        for (const entry of primary) {
          if (!entry.candidate.path) continue;
          const unit =
            entry.kind === "volume"
              ? entry.volume
              : entry.kind === "issue"
                ? entry.unit
                : entry.kind === "range"
                  ? entry.first
                  : 1;
          const conflict = editionSeriesConflict(
            title,
            entry.candidate,
            unit > 0 ? unit : 1,
          );
          if (conflict) return reject(conflict, "edition");
          const memberLeaf = replaceFormatBrackets(
            stripExt(leafSegment(entry.candidate.path)),
          );
          const memberVolume = collectedVolumeConflict(title, memberLeaf);
          if (memberVolume) return reject(memberVolume, "edition");
          const memberStory = collectedReleaseConflict(title, memberLeaf);
          if (memberStory) return reject(memberStory, "edition");
        }
      }
      const explicitUnits = new Set<number>();
      for (const entry of primary) {
        const leaf = stripExt(leafSegment(entry.candidate.path));
        const match = leaf.match(EXPLICIT_ISSUE_FOLDER_RE);
        if (!match) continue;
        const value = Number(match[1] ?? match[2]);
        if (Number.isSafeInteger(value) && value > 0) explicitUnits.add(value);
      }
      if (explicitUnits.size) {
        const missing = requiredIssues.filter((unit) => !explicitUnits.has(unit));
        if (missing.length) return reject("missing issues " + missing.join(", "), "issues");
      }
      const volumeEntries = classified.filter(
        (entry): entry is Extract<Classified, { kind: "volume" }> => entry.kind === "volume",
      );
      let volumes: number[] = [1];
      if (volumeEntries.length) {
        const found = [
          ...new Set(volumeEntries.map((entry) => entry.volume).filter((volume) => volume > 0)),
        ].sort((left, right) => left - right);
        if (found.length) {
          const expectedFirst = declared.volumeRange?.[0] ?? 1;
          const expectedLast = declared.volumeRange?.[1] ?? found[found.length - 1]!;
          const missing: number[] = [];
          for (let volume = expectedFirst; volume <= expectedLast; volume++)
            if (!found.includes(volume)) missing.push(volume);
          if (missing.length)
            return reject("missing volume " + missing.join(", "), "edition");
          volumes = found;
        }
      }
      if (collectedTitle && declared.volumeRange && !volumeEntries.length) {
        const present = new Set<number>();
        for (const entry of primary) {
          if (entry.kind === "issue") present.add(entry.unit);
          else if (entry.kind === "volume" && entry.volume > 0) present.add(entry.volume);
          else if (entry.kind === "range")
            for (let unit = entry.first; unit <= entry.last; unit++) present.add(unit);
        }
        if (present.size) {
          const missing: number[] = [];
          for (
            let volume = declared.volumeRange[0];
            volume <= declared.volumeRange[1];
            volume++
          )
            if (!present.has(volume)) missing.push(volume);
          if (missing.length)
            return reject("missing volume " + missing.join(", "), "edition");
        }
      }
      const totalPages = primary.reduce((sum, entry) => sum + entry.candidate.pages, 0);
      const pageFloor = Math.max(
        collectedTitle ? COMIC_CONTENT_MIN_COLLECTED_PAGES : 0,
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length,
      );
      if (totalPages < pageFloor) return reject("tiny page count", "edition");
      const ordered = [...primary].sort((left, right) =>
        naturalOrderKey(left.candidate.path).localeCompare(
          naturalOrderKey(right.candidate.path),
          "en",
          { numeric: true },
        ),
      );
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: totalPages,
        candidates: ordered.map((entry, index) => contentIssue(index + 1, entry.candidate)),
        volumes,
      };
    }
  }
  const rangeEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "range" }> => entry.kind === "range",
  );
  let missingRange: string | undefined;
  if (rangeEntries.length) {
    const rangeRequired = new Set(requiredIssues);
    for (const entry of rangeEntries) {
      const conflict = issuePathConflict(title, entry.candidate, entry.first);
      if (conflict) return reject(conflict, "edition");
      const entryInfo = entry.candidate.info;
      const infoNumber = Number(entryInfo?.Number);
      if (
        entryInfo &&
        Number.isSafeInteger(infoNumber) &&
        infoNumber > 0 &&
        (!rangeRequired.has(infoNumber) ||
          infoNumber < entry.first ||
          infoNumber > entry.last)
      )
        return reject("wrong issue", "edition");
      const pageIssues = pageIssueEvidence(title, entry.candidate).issues;
      if (
        pageIssues.length &&
        requiredIssues
          .filter((unit) => unit >= entry.first && unit <= entry.last)
          .some((unit) => !pageIssues.includes(unit))
      )
        return reject("wrong issue", "edition");
      const unsupported = rejectUnsupported(entry.candidate, "edition");
      if (unsupported) return unsupported;
    }
    const covered = new Set<number>();
    for (const entry of rangeEntries)
      for (let unit = entry.first; unit <= entry.last; unit++) covered.add(unit);
    const missing = requiredIssues.filter((unit) => !covered.has(unit));
    if (!missing.length) {
      const totalPages = rangeEntries.reduce((sum, entry) => sum + entry.candidate.pages, 0);
      const minimum =
        COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * Math.max(wanted.length, covered.size);
      if (totalPages < minimum) return reject("tiny page count", "edition");
      return {
        ok: true,
        mode: "edition",
        completeByEdition: true,
        issues: wanted,
        pages: totalPages,
        candidates: rangeEntries.map((entry, index) => contentIssue(index + 1, entry.candidate)),
        volumes: [1],
      };
    }
    missingRange = "missing issues " + missing.join(", ");
  }

  const volumeEntries = classified.filter(
    (entry): entry is Extract<Classified, { kind: "volume" }> => entry.kind === "volume",
  );
  if (volumeEntries.length) {
    const ordered = [...volumeEntries].sort(
      (left, right) =>
        left.volume - right.volume ||
        left.candidate.path.localeCompare(right.candidate.path, "en", { numeric: true }),
    );
    let assigned: { volume: number; candidate: Candidate }[];
    if (ordered.some((entry) => entry.volume === 0)) {
      const wholeRunSingle =
        ordered.length === 1 &&
        /\b(?:omnibus|compendium|collection|complete)\b/i.test(
          stripExt(leafSegment(ordered[0]!.candidate.path)),
        );
      const declaredCount = declared.volumeRange
        ? declared.volumeRange[1] - declared.volumeRange[0] + 1
        : undefined;
      const expectedCount = declaredCount ?? (ordered.length === wanted.length ? wanted.length : undefined);
      if (wholeRunSingle) {
        assigned = [{ volume: declared.volumeRange?.[0] ?? 1, candidate: ordered[0]!.candidate }];
      } else if (expectedCount === undefined || ordered.length !== expectedCount) {
        return reject(
          "cannot tell volumes apart: found " + ordered.length + " collected files",
          "edition",
        );
      } else {
        const start = declared.volumeRange?.[0] ?? 1;
        assigned = ordered.map((entry, index) => ({
          volume: start + index,
          candidate: entry.candidate,
        }));
      }
    } else {
      const seen = new Set<number>();
      for (const entry of ordered) {
        if (seen.has(entry.volume))
          return reject("duplicate volume " + entry.volume, "edition");
        seen.add(entry.volume);
      }
      assigned = ordered.map((entry) => ({ volume: entry.volume, candidate: entry.candidate }));
    }
    assigned.sort((left, right) => left.volume - right.volume);
    for (const entry of assigned) {
      const unsupported = rejectUnsupported(entry.candidate, "edition");
      if (unsupported) return unsupported;
      {
        const yearConflict = editionPathYearConflict(title, entry.candidate);
        if (yearConflict) return reject(yearConflict, "edition");
        const rank = issueCandidateRank(
          title,
          entry.candidate.path,
          entry.volume,
          entry.candidate.info,
        );
        if (
          rank.seriesScore !== 2 &&
          !isShorthandSeriesKey(title, rank.key)
        )
          return reject("different work", "edition");
        if (!collectedTitle && !wholeRun && rank.yearScore === 0)
          return reject("different work", "edition");
      }
    }
    const volumes = assigned.map((entry) => entry.volume);
    if (assigned.length === 1 && wanted.length > 1) {
      const leaf = stripExt(leafSegment(assigned[0]!.candidate.path));
      const wholeRun = /\b(?:omnibus|compendium|collection|complete)\b/i.test(leaf);
      const expectedFirst = declared.volumeRange?.[0] ?? 1;
      const expectedLast = declared.volumeRange?.[1] ?? (wholeRun ? assigned[0]!.volume : wanted.length);
      const missing: number[] = [];
      for (let volume = expectedFirst; volume <= expectedLast; volume++)
        if (volume !== assigned[0]!.volume) missing.push(volume);
      if (missing.length)
        return reject("missing volume " + missing.join(", "), "edition");
      if (!wholeRun) return reject("one volume cannot cover a run", "edition");
    }
    const expectedFirst = declared.volumeRange?.[0] ?? 1;
    const expectedLast = declared.volumeRange?.[1] ?? volumes[volumes.length - 1]!;
    const missingVolumes: number[] = [];
    for (let volume = expectedFirst; volume <= expectedLast; volume++) {
      if (!volumes.includes(volume)) missingVolumes.push(volume);
    }
    if (missingVolumes.length)
      return reject("missing volume " + missingVolumes.join(", "), "edition");
    if (
      assigned.some(
        (entry) => entry.candidate.pages < COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE,
      )
    )
      return reject("tiny page count", "edition");
    const totalPages = assigned.reduce((sum, entry) => sum + entry.candidate.pages, 0);
    if (totalPages < COMIC_CONTENT_MIN_EDITION_PAGES_PER_ISSUE * wanted.length)
      return reject("tiny page count", "edition");
    return {
      ok: true,
      mode: "edition",
      completeByEdition: true,
      issues: wanted,
      pages: totalPages,
      candidates: assigned.map((entry) => contentIssue(entry.volume, entry.candidate)),
      volumes,
    };
  }

  if (missingRange) return reject(missingRange, "issues");
  if (missingIssues) return reject(missingIssues, "issues");

  const unknowns = classified.filter(
    (entry): entry is Extract<Classified, { kind: "unknown" }> => entry.kind === "unknown",
  );
  if (unknowns.length) {
    // Oddly named files with no usable ComicInfo. Guess by order only when the
    // count is exactly equal; never cut a larger pack down to the first N.
    const usable = unknowns;
    if (usable.length !== wanted.length)
      return reject(
        "cannot tell issues apart: found " +
          usable.length +
          " files for " +
          wanted.length +
          " requested issues",
        "issues",
      );
    for (const entry of usable) {
      const leaf = replaceFormatBrackets(
        stripExt(leafSegment(entry.candidate.path)),
      );
      if (
        CHAPTER_ORDINAL_RE.test(leaf) &&
        matchedSeriesPrefixEnd(title, leaf) < 0
      ) {
        const parentProof =
          PURE_CHAPTER_ORDINAL_RE.test(leaf) &&
          entry.candidate.path
            .split("/")
            .filter(Boolean)
            .slice(0, -1)
            .some((parent) => {
              const key = seriesKey(replaceFormatBrackets(stripExt(parent)));
              return (
                titleSeriesKeys(title).includes(key) &&
                statedYearEvidence(title, [parent], "", undefined).score > 0
              );
            });
        if (!parentProof) return reject("different work", "issues");
      }
    }
    const tiny = usable.find(
      (entry) => entry.candidate.pages < COMIC_CONTENT_MIN_ISSUE_PAGES,
    );
    if (tiny) return reject("tiny page count", "issues");
    const chosen = [...usable].sort((left, right) =>
      left.candidate.path.localeCompare(right.candidate.path, "en", { numeric: true }),
    );
    for (const entry of chosen) {
      const unsupported = rejectUnsupported(entry.candidate, "issues");
      if (unsupported) return unsupported;
    }
    const selected = wanted.map((unit, index) =>
      contentIssue(unit, chosen[index]!.candidate),
    );
    return {
      ok: true,
      mode: "issues",
      completeByEdition: false,
      issues: wanted,
      pages: selected.reduce((sum, entry) => sum + entry.pages, 0),
      candidates: selected,
    };
  }

  // Only extras/TPB copies were found: no actual issue files.
  return reject("no requested issues", "issues");
}

export async function extractComicContentPages(
  data: Buffer,
  report: ComicContentReport,
  options: { processingDir?: string } = {},
): Promise<{ unit: number; pages: { name: string; bytes: Buffer }[] }[]> {
  if (!report.ok || !report.candidates.length) throw Error("BAD_MANIFEST");
  const limits = bookLimits(data.length);
  const targets = new Map<string, number[]>();
  const acceptedGifs = new Map<string, Set<string>>();
  for (const candidate of report.candidates) {
    const units = targets.get(candidate.path) ?? [];
    if (!units.includes(candidate.unit)) units.push(candidate.unit);
    targets.set(candidate.path, units);
    const names = acceptedGifs.get(candidate.path) ?? new Set<string>();
    for (const imageName of candidate.acceptedGifNames ?? []) {
      names.add(imageName);
      names.add(leafSegment(imageName));
    }
    acceptedGifs.set(candidate.path, names);
  }
  const collected = new Map<number, { name: string; bytes: Buffer }[]>();
  await extractFromArchive(
    data,
    limits,
    targets,
    acceptedGifs,
    "",
    0,
    options.processingDir,
    collected,
  );
  return report.candidates.map((candidate) => {
    const pages = collected.get(candidate.unit);
    if (!pages?.length) throw Error("BAD_MANIFEST");
    pages.sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }));
    return { unit: candidate.unit, pages };
  });
}

export function comicContentCode(report: ComicContentReport, single: boolean) {
  if (report.ok) return undefined;
  if (single && (report.reason === "wrong issue" || report.reason === "different work"))
    return "BAD_METADATA";
  if (report.reason?.startsWith("missing")) return "CONTENT_INCOMPLETE";
  if (report.reason === "different work") return "CONTENT_WRONG_WORK";
  if (report.reason === "tiny page count") return "CONTENT_TINY_PAGES";
  return "CONTENT_MISMATCH";
}

export const COMIC_CONTENT_REASONS: Record<string, string> = {
  CONTENT_INCOMPLETE: "the file is missing requested issues",
  CONTENT_WRONG_WORK: "the file contains another work",
  CONTENT_TINY_PAGES: "the file has too few pages for the requested issues",
  CONTENT_MISMATCH: "the file content does not match the requested run",
};

export { BOOK_LIMIT };
