import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import sharp from "sharp";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import {
  assessMangaQuality,
  alignMangaPageFingerprints,
  clamp,
  extractMangaClaims,
  MANGA_QUALITY_ANCHORS,
  MANGA_QUALITY_POLICY,
  mangaQualityCanonicalHash,
  mangaSampleHashInput,
  normalizeMangaPageGeometry,
  percentileOf,
  round4,
  sortedMedian,
  type MangaFingerprintAlignment,
  type MangaListingInput,
  type MangaPageFingerprint,
  type MangaQualityAggregateMetrics,
  type MangaQualityAssessment,
  type MangaQualityClaimEvidence,
  type MangaQualityDecodedPageInfo,
  type MangaQualityEntryEvidence,
  type MangaQualityEvidence,
  type MangaQualityMeasurement,
  type MangaQualityPageMeasurement,
  type MangaQualityPageMetrics,
  type MangaQualitySourcePageEvidence,
  type MangaQualityToolVersions,
  type MangaQualityUnitMeasurement,
  type MangaQualityVerification,
  type PageBox,
  type PageEquivalentGeometry,
} from "./manga-quality";

/**
 * Measurement adapter for `manga-quality/1`.
 *
 * Consumes only authorized, integrity-checked in-memory bytes (from the
 * existing quarantine/checking path). It never reads files, downloads, writes
 * media, publishes, deletes, or decides authorization. Decoding uses the
 * project's pinned local `sharp`/libvips (JPEG/PNG/WebP) with a bounded pixel
 * limit; CBZ archives are read in memory with CRC and size bounds. Results are
 * plain data containing metrics/hashes/fingerprints only — no page images are
 * returned or emitted. Aggregate metrics are passed to the pure
 * `assessMangaQuality()` before returning.
 */

export const MANGA_QUALITY_LIMITS = {
  maxEntries: 500,
  maxEntryBytes: 16 * 1024 * 1024,
  maxExpandedBytes: 480 * 1024 * 1024,
  maxRatio: 150,
  maxXmlBytes: 256 * 1024,
  maxXmlChars: 65536,
  maxDecodePixels: 24_000_000,
  /** Aggregate decoded pixels across all decode passes (full and sample modes). */
  maxTotalDecodedPixels: 240_000_000,
  /** Bound normalized 1600-px-height output before allocating/resizing. */
  maxNormalizedPixels: 16_000_000,
  /** Bound decoded image aspect ratio before full pixel decode. */
  maxAspectRatio: 20,
} as const;

export const MAX_DECODE_PIXELS = MANGA_QUALITY_LIMITS.maxDecodePixels;
export const MANGA_QUALITY_FFT_VERSION = "manga-quality-fft/1";

const ARCHIVE_LIMITS = MANGA_QUALITY_LIMITS;

export type MangaQualityArchiveInput = {
  bytes: Uint8Array;
  fileSha256?: string;
  /** Single-unit convenience; otherwise supply entryUnits or a one-unit target. */
  unit?: number;
  entryUnits?: Record<string, number>;
  /** Explicit verified logical page counts per entry (overrides filename label evidence). */
  logicalPageCounts?: Record<string, number>;
};

export type MangaQualityPageInput = {
  unit: number;
  name: string;
  bytes: Uint8Array;
  sha256?: string;
  /** Optional explicit verified logical page count for this entry (e.g. spread=2). */
  logicalPages?: number;
};

export type MangaQualityMeasureInput = {
  listing?: MangaListingInput;
  archive?: MangaQualityArchiveInput;
  pages?: MangaQualityPageInput[];
  /** Required for verified provenance in page-array mode (actual artifact hash). */
  fileSha256?: string;
  edition: {
    editionId: string;
    targetEditionId?: string;
    language: string;
    languageVerified: boolean;
    languageVerificationMethod?: string;
    equivalentToTarget: boolean;
    mappingVerified?: boolean;
    /** Explicit contradiction (e.g. distinct edition content) rather than merely unverified. */
    contradiction?: boolean;
  };
  identity: {
    verified: boolean;
    series?: string;
    run?: string;
    year?: number;
    note?: string;
    contradiction?: boolean;
  };
  target: {
    units: number[];
    manifest?: { unit: number; pageCount: number; logicalPageCount?: number }[];
  };
  pageOrder?: {
    verified: boolean;
    method?: "comicinfo" | "page-metadata" | "fingerprint-alignment" | "archive-order";
    reason?: string;
    contradiction?: boolean;
  };
  provenance?: {
    provider?: string;
    source?: string;
    uploader?: string;
    publisher?: string;
    infoHash?: string;
    offerId?: string;
    requestId?: string;
    acquiredAt?: string;
  };
  /** Incumbent fingerprints: when supplied, candidate order must align >= 0.90. */
  fingerprintReference?: MangaPageFingerprint[];
  /** Defaults to "full" (all page-equivalents). "sample" can never auto-upgrade. */
  scope?: "full" | "sample";
};

export type MangaQualityMeasureResult = {
  assessment: MangaQualityAssessment;
  evidence: MangaQualityEvidence;
};

export function naturalCompareMangaPath(a: string, b: string) {
  const pa = a.match(/\d+|\D+/g) ?? [];
  const pb = b.match(/\d+|\D+/g) ?? [];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const dx = /^\d/.test(x);
    const dy = /^\d/.test(y);
    if (dx && dy) {
      const nx = BigInt(x);
      const ny = BigInt(y);
      if (nx < ny) return -1;
      if (nx > ny) return 1;
      if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    } else {
      const lx = x.toLowerCase();
      const ly = y.toLowerCase();
      if (lx < ly) return -1;
      if (lx > ly) return 1;
    }
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256Hex(input: string | Uint8Array) {
  return createHash("sha256").update(input).digest("hex");
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message.split("\n")[0].slice(0, 200);
  return String(error).slice(0, 200);
}

function magicImageFormat(bytes: Uint8Array) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "RIFF" &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === "WEBP"
  ) {
    return "webp";
  }
  return undefined;
}

function safeArchiveName(name: string) {
  // In-memory reading only: reject traversal/control/Windows-unsafe characters
  // but accept real-world release labels such as [web] (VIZ){LQ}.
  if (!name || name.length > 512 || /[<>:"\\|?*]/.test(name)) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  const segments = name.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !segment.endsWith(" ") &&
      !segment.endsWith("."),
  );
}

function isImageEntryName(name: string) {
  return /\.(?:jpe?g|png|webp)$/i.test(name);
}

function isComicInfoName(name: string) {
  return name.toLowerCase() === "comicinfo.xml";
}

/** Explicit page-label spread evidence (e.g. p002-003, 002-003.jpg); never aspect guessing. */
export function parseMangaPageLabelRange(name: string) {
  const base = name.split("/").pop() ?? name;
  const withoutExt = base.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  for (const match of withoutExt.matchAll(/(?:^|[^0-9])p?(\d{1,4})-(\d{1,4})(?=$|[^0-9])/gi)) {
    const first = Number(match[1]);
    const last = Number(match[2]);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last <= first) continue;
    if (first >= 1900 && first <= 2099 && last >= 1900 && last <= 2099) continue;
    if (last - first > 3) continue;
    return { first, last, count: last - first + 1 };
  }
  return undefined;
}

function readZipEntryBytes(zip: ZipFile, entry: Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        fail(err ?? Error("ZIP_STREAM_OPEN"));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (
          bytes > entry.uncompressedSize ||
          bytes > ARCHIVE_LIMITS.maxEntryBytes ||
          bytes > ARCHIVE_LIMITS.maxExpandedBytes
        ) {
          fail(Error("ARCHIVE_LIMIT"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", (streamError) => fail(Error(errorText(streamError))));
      stream.on("end", () => {
        if (settled) return;
        const data = Buffer.concat(chunks, bytes);
        if (data.length !== entry.uncompressedSize) {
          fail(Error("ENTRY_SIZE_MISMATCH"));
          return;
        }
        if ((crc32(data) >>> 0) !== (entry.crc32 >>> 0)) {
          fail(Error("ENTRY_CRC_MISMATCH"));
          return;
        }
        settled = true;
        resolve(data);
      });
    });
  });
}

type LoadedEntry = {
  name: string;
  bytes: Buffer;
  sha256: string;
  role: "page" | "metadata";
  unit?: number;
  /** Explicit verified logical page count override for this physical entry. */
  logicalPages?: number;
};

type LoadedArtifact = {
  fileSha256?: string;
  fileHashVerified: boolean;
  fileHashReason?: string;
  archiveOpened?: boolean;
  crcVerified?: boolean;
  entries: LoadedEntry[];
  errors: string[];
  comicInfoPageCount?: number;
  suppliedFileShaMismatch?: boolean;
};

function parseComicInfoPageCount(xml: string) {
  if (!xml || xml.length > ARCHIVE_LIMITS.maxXmlChars || xml.includes("<!")) return undefined;
  if (XMLValidator.validate(xml) !== true) return undefined;
  try {
    const parsed = new XMLParser({ processEntities: false }).parse(xml) as {
      ComicInfo?: { PageCount?: unknown };
    };
    const info = parsed.ComicInfo;
    if (!info || typeof info !== "object" || Array.isArray(info)) return undefined;
    const pageCount = Number(info.PageCount);
    return Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : undefined;
  } catch {
    return undefined;
  }
}

async function loadArchive(input: MangaQualityMeasureInput): Promise<LoadedArtifact> {
  const archive = input.archive;
  if (!archive) throw Error("MANGA_QUALITY_ARCHIVE_MISSING");
  const bytes = Buffer.isBuffer(archive.bytes)
    ? archive.bytes
    : Buffer.from(archive.bytes.buffer, archive.bytes.byteOffset, archive.bytes.byteLength);
  const computedSha = sha256Hex(bytes);
  const errors: string[] = [];
  const entries: LoadedEntry[] = [];
  const result: LoadedArtifact = {
    fileSha256: computedSha,
    fileHashVerified: true,
    archiveOpened: false,
    crcVerified: false,
    entries,
    errors,
  };
  if (archive.fileSha256 && archive.fileSha256.toLowerCase() !== computedSha) {
    result.suppliedFileShaMismatch = true;
    result.fileHashVerified = false;
    result.fileHashReason = "supplied file SHA-256 does not match archive bytes";
    errors.push("file-sha-mismatch");
  }
  let zip: ZipFile;
  try {
    zip = await new Promise<ZipFile>((resolve, reject) =>
      fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (err, opened) =>
        err || !opened ? reject(err ?? Error("ZIP_OPEN")) : resolve(opened),
      ),
    );
  } catch (error) {
    errors.push("archive-open: " + errorText(error));
    return result;
  }
  result.archiveOpened = true;
  let xml: string | undefined;
  let expanded = 0;
  const seen = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => {
      let failed = false;
      const fail = (error: unknown) => {
        if (failed) return;
        failed = true;
        reject(error instanceof Error ? error : Error(errorText(error)));
      };
      zip.on("error", fail);
      zip.once("end", () => {
        if (!failed) resolve();
      });
      zip.on("entry", (entry: Entry) => {
        if (failed) return;
        void (async () => {
          try {
            const name = entry.fileName;
            if (name.endsWith("/")) {
              zip.readEntry();
              return;
            }
            if (
              entries.length >= ARCHIVE_LIMITS.maxEntries ||
              !safeArchiveName(name) ||
              entry.uncompressedSize > ARCHIVE_LIMITS.maxEntryBytes ||
              entry.uncompressedSize > Math.max(1024, entry.compressedSize * ARCHIVE_LIMITS.maxRatio) ||
              entry.generalPurposeBitFlag & 1 ||
              ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
              seen.has(name.toLowerCase())
            ) {
              throw Error("UNSAFE_ARCHIVE");
            }
            expanded += entry.uncompressedSize;
            if (expanded > ARCHIVE_LIMITS.maxExpandedBytes) throw Error("ARCHIVE_LIMIT");
            seen.add(name.toLowerCase());
            const role = isComicInfoName(name) ? "metadata" : isImageEntryName(name) ? "page" : undefined;
            if (!role) throw Error("UNSAFE_ARCHIVE");
            const data = await readZipEntryBytes(zip, entry);
            const sha256 = sha256Hex(data);
            if (role === "metadata") {
              if (data.length > ARCHIVE_LIMITS.maxXmlBytes) throw Error("BAD_METADATA");
              xml = data.toString("utf8");
            }
            entries.push({ name, bytes: data, sha256, role });
            zip.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      zip.readEntry();
    });
  } catch (error) {
    errors.push("archive: " + errorText(error));
    result.crcVerified = false;
  } finally {
    zip.close();
  }
  if (!errors.some((item) => item.startsWith("archive:"))) {
    result.crcVerified = entries.length > 0;
  }
  if (xml !== undefined) result.comicInfoPageCount = parseComicInfoPageCount(xml);
  return result;
}

function loadPages(input: MangaQualityMeasureInput): LoadedArtifact {
  const pages = Array.isArray(input.pages) ? input.pages : [];
  const errors: string[] = [];
  const entries: LoadedEntry[] = [];
  if (pages.length > ARCHIVE_LIMITS.maxEntries) {
    return {
      fileSha256: undefined,
      fileHashVerified: false,
      fileHashReason: "page array entry count exceeds limit",
      entries,
      errors: ["pages: entry count limit exceeded"],
      comicInfoPageCount: undefined,
    };
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const page of pages) {
    if (!page || typeof page.name !== "string" || !safeArchiveName(page.name)) {
      errors.push("page: unsafe or invalid name");
      continue;
    }
    if (!(page.bytes instanceof Uint8Array) || page.bytes.byteLength === 0) {
      errors.push("page: missing/invalid bytes for " + page.name);
      continue;
    }
    if (page.bytes.byteLength > ARCHIVE_LIMITS.maxEntryBytes) {
      errors.push("page: entry byte limit exceeded for " + page.name);
      continue;
    }
    totalBytes += page.bytes.byteLength;
    if (totalBytes > ARCHIVE_LIMITS.maxExpandedBytes) {
      errors.push("pages: aggregate byte limit exceeded");
      break;
    }
    if (
      page.logicalPages !== undefined &&
      (!Number.isInteger(page.logicalPages) || page.logicalPages <= 0 || page.logicalPages > 8)
    ) {
      errors.push("page: invalid logicalPages for " + page.name);
      continue;
    }
    const key = page.name.toLowerCase();
    if (seen.has(key)) {
      errors.push("page: duplicate entry name " + page.name);
      continue;
    }
    seen.add(key);
    const bytes = Buffer.isBuffer(page.bytes)
      ? page.bytes
      : Buffer.from(page.bytes.buffer, page.bytes.byteOffset, page.bytes.byteLength);
    const sha256 = sha256Hex(bytes);
    if (page.sha256 && page.sha256.toLowerCase() !== sha256) {
      errors.push("page: supplied sha256 mismatch for " + page.name);
    }
    if (!Number.isFinite(page.unit)) {
      errors.push("page: invalid unit for " + page.name);
      continue;
    }
    entries.push({
      name: page.name,
      bytes,
      sha256,
      role: "page",
      unit: page.unit,
      ...(page.logicalPages !== undefined ? { logicalPages: page.logicalPages } : {}),
    });
  }
  let fileSha256: string | undefined;
  let fileHashVerified = false;
  let fileHashReason: string | undefined;
  if (input.fileSha256 && /^[0-9a-f]{64}$/i.test(input.fileSha256)) {
    fileSha256 = input.fileSha256.toLowerCase();
    fileHashVerified = true;
  } else {
    const bundle = entries
      .map((entry) => entry.name + "\0" + entry.sha256)
      .sort()
      .join("\n");
    fileSha256 = sha256Hex(MANGA_QUALITY_POLICY + "|page-bundle|" + bundle);
    fileHashReason = "artifact file SHA-256 not supplied for page-array input";
  }
  return {
    fileSha256,
    fileHashVerified,
    fileHashReason,
    entries,
    errors,
    comicInfoPageCount: undefined,
  };
}

export type MangaSamplePageEquivalentInput = {
  unit: number;
  index: number;
  pageIndex: number;
  pageEquivalentIndex: number;
  entryName: string;
};

/**
 * Deterministic bounded sample selector: first/last page-equivalent per
 * chapter always included; up to 24 per chapter (6 per page-position quartile
 * in ascending SHA-256 order of policy|editionId|unit|index|fileSha256); at
 * least 12 total (or all pages when fewer exist).
 */
export function selectMangaSamplePageEquivalents(input: {
  editionId: string;
  fileSha256: string;
  chapters: MangaSamplePageEquivalentInput[];
}) {
  const maxPerChapter = MANGA_QUALITY_ANCHORS.sampleMaxPerChapter;
  const minRequired = MANGA_QUALITY_ANCHORS.sampleMinRequired;
  const byUnit = new Map<number, MangaSamplePageEquivalentInput[]>();
  for (const item of input.chapters) {
    const list = byUnit.get(item.unit) ?? [];
    list.push(item);
    byUnit.set(item.unit, list);
  }
  const selected: MangaSamplePageEquivalentInput[] = [];
  for (const unit of [...byUnit.keys()].sort((a, b) => a - b)) {
    const all = [...(byUnit.get(unit) ?? [])].sort((a, b) => a.index - b.index);
    if (all.length <= maxPerChapter) {
      selected.push(...all);
      continue;
    }
    const quartiles: MangaSamplePageEquivalentInput[][] = [[], [], [], []];
    for (let i = 0; i < all.length; i++) {
      const q = Math.min(3, Math.floor((i * 4) / all.length));
      quartiles[q].push(all[i]);
    }
    for (let q = 0; q < 4; q++) {
      const group = quartiles[q];
      const forced: MangaSamplePageEquivalentInput[] = [];
      if (q === 0) forced.push(all[0]);
      if (q === 3) forced.push(all[all.length - 1]);
      const forcedIndices = new Set(forced.map((item) => item.index));
      const orderedRemaining = group
        .filter((item) => !forcedIndices.has(item.index))
        .sort((a, b) => {
          const ha = sha256Hex(
            mangaSampleHashInput(input.editionId, unit, a.index, input.fileSha256),
          );
          const hb = sha256Hex(
            mangaSampleHashInput(input.editionId, unit, b.index, input.fileSha256),
          );
          if (ha < hb) return -1;
          if (ha > hb) return 1;
          return a.index - b.index;
        });
      selected.push(...forced, ...orderedRemaining.slice(0, maxPerChapter / 4 - forced.length));
    }
  }
  selected.sort((a, b) => a.unit - b.unit || a.index - b.index);
  const total = input.chapters.length;
  const minimum = Math.min(minRequired, Math.max(1, total));
  if (selected.length < minimum) {
    throw Error("MANGA_QUALITY_SAMPLE_MIN_REQUIRED");
  }
  const seedHash = sha256Hex(
    [MANGA_QUALITY_POLICY, "sample-seed", input.editionId, input.fileSha256].join("|"),
  );
  return { selected, seedHash, minRequired: minimum, maxPerChapter };
}

// ---------------------------------------------------------------------------
// Decoding and pixel metrics
// ---------------------------------------------------------------------------

type DecodedPage = {
  info: MangaQualityDecodedPageInfo;
  width: number;
  height: number;
  y: Float32Array;
  cb: Uint8Array;
  cr: Uint8Array;
};

function reflectIndex(i: number, n: number) {
  if (n <= 1) return 0;
  let x = i;
  if (x < 0) x = -x;
  if (x >= n) x = 2 * n - 2 - x;
  if (x < 0) x = 0;
  if (x >= n) x = n - 1;
  return x;
}

function sampleBilinear(data: ArrayLike<number>, width: number, height: number, x: number, y: number) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const xa = reflectIndex(x0, width);
  const xb = reflectIndex(x0 + 1, width);
  const ya = reflectIndex(y0, height);
  const yb = reflectIndex(y0 + 1, height);
  const a = Number(data[ya * width + xa]);
  const b = Number(data[ya * width + xb]);
  const c = Number(data[yb * width + xa]);
  const d = Number(data[yb * width + xb]);
  const top = a + (b - a) * fx;
  const bottom = c + (d - c) * fx;
  return top + (bottom - top) * fy;
}

function median3x3(data: ArrayLike<number>, width: number, height: number, withRange: boolean) {
  const count = width * height;
  const median = new Float32Array(count);
  const range = withRange ? new Uint8Array(count) : undefined;
  const buffer = new Float64Array(9);
  for (let y = 0; y < height; y++) {
    const ym = reflectIndex(y - 1, height) * width;
    const y0 = y * width;
    const yp = reflectIndex(y + 1, height) * width;
    for (let x = 0; x < width; x++) {
      const xm = reflectIndex(x - 1, width);
      const xp = reflectIndex(x + 1, width);
      let k = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const row of [ym, y0, yp]) {
        for (const col of [xm, x, xp]) {
          const v = Number(data[row + col]);
          buffer[k++] = v;
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      // Insertion sort of 9 values; deterministic and allocation-free.
      for (let i = 1; i < 9; i++) {
        const v = buffer[i];
        let j = i - 1;
        while (j >= 0 && buffer[j] > v) {
          buffer[j + 1] = buffer[j];
          j--;
        }
        buffer[j + 1] = v;
      }
      const idx = y0 + x;
      median[idx] = buffer[4];
      if (range) range[idx] = Math.round(max - min);
    }
  }
  return { median, range };
}

function sobel(data: ArrayLike<number>, width: number, height: number) {
  const count = width * height;
  const gx = new Float32Array(count);
  const gy = new Float32Array(count);
  const g = new Float32Array(count);
  for (let y = 0; y < height; y++) {
    const ym = reflectIndex(y - 1, height) * width;
    const y0 = y * width;
    const yp = reflectIndex(y + 1, height) * width;
    for (let x = 0; x < width; x++) {
      const xm = reflectIndex(x - 1, width);
      const xp = reflectIndex(x + 1, width);
      const tl = Number(data[ym + xm]);
      const tc = Number(data[ym + x]);
      const tr = Number(data[ym + xp]);
      const ml = Number(data[y0 + xm]);
      const mr = Number(data[y0 + xp]);
      const bl = Number(data[yp + xm]);
      const bc = Number(data[yp + x]);
      const br = Number(data[yp + xp]);
      const dx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const dy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const idx = y0 + x;
      gx[idx] = dx;
      gy[idx] = dy;
      g[idx] = Math.sqrt(dx * dx + dy * dy) / 8;
    }
  }
  return { gx, gy, g };
}

function percentileSortedTyped(sorted: Float32Array, p: number) {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const rank = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function stdDev(values: readonly number[]) {
  if (!values.length) return 0;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  let variance = 0;
  for (const v of values) variance += (v - mean) * (v - mean);
  return Math.sqrt(variance / values.length);
}

const FFT_N = 64;
const FFT_BITREV = (() => {
  const out = new Uint8Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    let x = i;
    let rev = 0;
    for (let bit = 0; bit < 6; bit++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    out[i] = rev;
  }
  return out;
})();
const FFT_TW_COS = (() => {
  const out = new Float64Array(FFT_N / 2);
  for (let k = 0; k < FFT_N / 2; k++) out[k] = Math.cos((-2 * Math.PI * k) / FFT_N);
  return out;
})();
const FFT_TW_SIN = (() => {
  const out = new Float64Array(FFT_N / 2);
  for (let k = 0; k < FFT_N / 2; k++) out[k] = Math.sin((-2 * Math.PI * k) / FFT_N);
  return out;
})();
const HANN64 = (() => {
  const out = new Float64Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) out[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_N);
  return out;
})();

function fftStrided(re: Float64Array, im: Float64Array, offset: number, stride: number) {
  for (let i = 0; i < FFT_N; i++) {
    const j = FFT_BITREV[i];
    if (j > i) {
      const a = offset + i * stride;
      const b = offset + j * stride;
      const tr = re[a];
      re[a] = re[b];
      re[b] = tr;
      const ti = im[a];
      im[a] = im[b];
      im[b] = ti;
    }
  }
  for (let len = 2; len <= FFT_N; len <<= 1) {
    const half = len >> 1;
    const step = FFT_N / len;
    for (let start = 0; start < FFT_N; start += len) {
      for (let k = 0; k < half; k++) {
        const tw = k * step;
        const wr = FFT_TW_COS[tw];
        const wi = FFT_TW_SIN[tw];
        const a = offset + (start + k) * stride;
        const b = offset + (start + k + half) * stride;
        const br = re[b];
        const bi = im[b];
        const tr = br * wr - bi * wi;
        const ti = br * wi + bi * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

function moireTileRatio(
  values: ArrayLike<number>,
  width: number,
  tileX: number,
  tileY: number,
  re: Float64Array,
  im: Float64Array,
) {
  let sum = 0;
  for (let y = 0; y < FFT_N; y++) {
    for (let x = 0; x < FFT_N; x++) {
      sum += Number(values[(tileY + y) * width + tileX + x]);
    }
  }
  const mean = sum / (FFT_N * FFT_N);
  for (let y = 0; y < FFT_N; y++) {
    const wy = HANN64[y];
    for (let x = 0; x < FFT_N; x++) {
      const idx = y * FFT_N + x;
      re[idx] = (Number(values[(tileY + y) * width + tileX + x]) - mean) * HANN64[x] * wy;
      im[idx] = 0;
    }
  }
  for (let y = 0; y < FFT_N; y++) fftStrided(re, im, y * FFT_N, 1);
  for (let x = 0; x < FFT_N; x++) fftStrided(re, im, x, FFT_N);
  const power = (kx: number, ky: number) => {
    const k = ((ky + FFT_N) % FFT_N) * FFT_N + ((kx + FFT_N) % FFT_N);
    return re[k] * re[k] + im[k] * im[k];
  };
  let bestPower = -1;
  let bestFx = 0;
  let bestFy = 0;
  const peaks: { fx: number; fy: number; power: number }[] = [];
  for (let ky = 0; ky < FFT_N; ky++) {
    const sfy = ky <= FFT_N / 2 ? ky : ky - FFT_N;
    for (let kx = 0; kx < FFT_N; kx++) {
      const sfx = kx <= FFT_N / 2 ? kx : kx - FFT_N;
      if (!(sfy > 0 || (sfy === 0 && sfx > 0))) continue;
      const fx = sfx / FFT_N;
      const fy = sfy / FFT_N;
      const freq = Math.hypot(fx, fy);
      if (freq < 1 / 12 - 1e-12 || freq > 0.5 + 1e-12) continue;
      const p = power(kx, ky);
      if (p > bestPower) {
        bestPower = p;
        bestFx = fx;
        bestFy = fy;
      }
      let isLocalMax = true;
      for (let oy = -1; oy <= 1 && isLocalMax; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          if (p < power(kx + ox, ky + oy)) {
            isLocalMax = false;
            break;
          }
        }
      }
      if (isLocalMax) peaks.push({ fx, fy, power: p });
    }
  }
  if (bestPower <= 0) return 0;
  let spurious = 0;
  for (const peak of peaks) {
    // Ignore noise-floor local maxima; a "peak" must be a prominent secondary
    // spectral component (>= 5% of the dominant peak power).
    if (peak.power < 0.05 * bestPower) continue;
    let harmonic = false;
    for (let multiple = 1; multiple <= 32; multiple++) {
      const hx = multiple * bestFx;
      const hy = multiple * bestFy;
      if (Math.abs(peak.fx - hx) <= 1 / FFT_N + 1e-9 && Math.abs(peak.fy - hy) <= 1 / FFT_N + 1e-9) {
        harmonic = true;
        break;
      }
    }
    if (!harmonic) spurious += peak.power;
  }
  return spurious / (bestPower + 1e-9);
}

type NativeMetricsResult = {
  edgeWidth: number;
  blockinessB: number;
  ringingR: number;
  chromaEdgeLagRatio: number;
  haloH: number;
};

function computeNativeMetrics(
  y: Float32Array,
  cb: Float32Array,
  cr: Float32Array,
  width: number,
  height: number,
  chromaSubsampling: string | undefined,
): NativeMetricsResult {
  const count = width * height;
  const sobelResult = sobel(y, width, height);
  const { gx, gy, g } = sobelResult;

  // Edge width W: median 10-90% luma transition distance along gradient normals.
  const edgeWidths: number[] = [];
  const profile = new Float64Array(49);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const idx = py * width + px;
      if (g[idx] < 48) continue;
      const gx0 = gx[idx];
      const gy0 = gy[idx];
      const mag = Math.hypot(gx0, gy0);
      if (mag < 1e-6) continue;
      let nx = gx0 / mag;
      let ny = gy0 / mag;
      for (let s = 0; s < 49; s++) {
        const offset = -6 + s * 0.25;
        profile[s] = sampleBilinear(y, width, height, px + offset * nx, py + offset * ny);
      }
      if (profile[0] > profile[48]) {
        nx = -nx;
        ny = -ny;
        for (let i = 0; i < 49; i++) profile[i] = profile[48 - i];
        for (let s = 0; s < 49; s++) {
          const offset = -6 + s * 0.25;
          profile[s] = sampleBilinear(y, width, height, px + offset * nx, py + offset * ny);
        }
      }
      let low = Infinity;
      let high = -Infinity;
      for (let s = 0; s < 49; s++) {
        if (profile[s] < low) low = profile[s];
        if (profile[s] > high) high = profile[s];
      }
      const span = high - low;
      if (span < 8) continue;
      // A single step edge has distinct low/high plateau ends. Symmetric thin
      // ink lines have two close edges and similar paper plateaus on both ends;
      // they carry no 10-90% single-edge transition width.
      if (Math.abs(profile[0] - profile[48]) < span * 0.35) continue;
      const lowLevel = low + 0.1 * span;
      const highLevel = low + 0.9 * span;
      let lowIndex = -1;
      for (let s = 0; s < 49; s++) {
        if (profile[s] >= lowLevel) {
          lowIndex = s;
          break;
        }
      }
      let highIndex = -1;
      if (lowIndex >= 0) {
        for (let s = lowIndex + 1; s < 49; s++) {
          if (profile[s] >= highLevel) {
            highIndex = s;
            break;
          }
        }
      }
      if (lowIndex < 0 || highIndex < 0) continue;
      const interp = (i: number, level: number) => {
        const prev = profile[i - 1];
        const curr = profile[i];
        const denom = curr - prev;
        const fraction = Math.abs(denom) < 1e-9 ? 0 : clamp((level - prev) / denom, 0, 1);
        return -6 + (i - 1 + fraction) * 0.25;
      };
      const pos10 = interp(lowIndex, lowLevel);
      const pos90 = interp(highIndex, highLevel);
      const widthPx = pos90 - pos10;
      if (widthPx > 0 && widthPx <= 12) edgeWidths.push(widthPx);
    }
  }
  const edgeWidth = edgeWidths.length ? sortedMedian(edgeWidths) : MANGA_QUALITY_ANCHORS.edgeWidthNeutral;

  // Blockiness on the native grid with phase search over all 8 phases/axes.
  const colDiff = new Float64Array(width);
  for (let x = 1; x < width; x++) {
    let sum = 0;
    for (let yy = 0; yy < height; yy++) sum += Math.abs(y[yy * width + x] - y[yy * width + x - 1]);
    colDiff[x] = sum / height;
  }
  const rowDiff = new Float64Array(height);
  for (let yy = 1; yy < height; yy++) {
    let sum = 0;
    for (let x = 0; x < width; x++) sum += Math.abs(y[yy * width + x] - y[(yy - 1) * width + x]);
    rowDiff[yy] = sum / width;
  }
  let blockinessB = 0;
  for (let phase = 0; phase < 8; phase++) {
    if (width > 1) {
      let boundarySum = 0;
      let boundaryCount = 0;
      let interiorSum = 0;
      let interiorCount = 0;
      for (let x = 1; x < width; x++) {
        if (x % 8 === phase) {
          boundarySum += colDiff[x];
          boundaryCount++;
        } else {
          interiorSum += colDiff[x];
          interiorCount++;
        }
      }
      if (boundaryCount && interiorCount) {
        const db = boundarySum / boundaryCount;
        const di = interiorSum / interiorCount;
        blockinessB = Math.max(blockinessB, Math.max(0, db / (di + 0.5) - 1));
      }
    }
    if (height > 1) {
      let boundarySum = 0;
      let boundaryCount = 0;
      let interiorSum = 0;
      let interiorCount = 0;
      for (let yy = 1; yy < height; yy++) {
        if (yy % 8 === phase) {
          boundarySum += rowDiff[yy];
          boundaryCount++;
        } else {
          interiorSum += rowDiff[yy];
          interiorCount++;
        }
      }
      if (boundaryCount && interiorCount) {
        const db = boundarySum / boundaryCount;
        const di = interiorSum / interiorCount;
        blockinessB = Math.max(blockinessB, Math.max(0, db / (di + 0.5) - 1));
      }
    }
  }

  // Ringing around native strong edges and strong-edge mean G.
  let strongCount = 0;
  let strongGSum = 0;
  const band = new Uint8Array(count);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const idx = py * width + px;
      if (g[idx] < 48) continue;
      strongCount++;
      strongGSum += g[idx];
      for (let dy = -3; dy <= 3; dy++) {
        const yy = py + dy;
        if (yy < 0 || yy >= height) continue;
        const row = yy * width;
        for (let dx = -3; dx <= 3; dx++) {
          const xx = px + dx;
          if (xx < 0 || xx >= width) continue;
          band[row + xx] = 1;
        }
      }
    }
  }
  let ringingR = 0;
  if (strongCount > 0) {
    const nativeMedian = median3x3(y, width, height, false).median;
    let bandSum = 0;
    let bandCount = 0;
    for (let i = 0; i < count; i++) {
      if (band[i]) {
        bandSum += Math.abs(y[i] - nativeMedian[i]);
        bandCount++;
      }
    }
    const meanBand = bandCount ? bandSum / bandCount : 0;
    const meanStrongG = strongGSum / strongCount;
    ringingR = meanBand / (meanStrongG + 1);
  }

  // Measured chroma-edge lag ratio for subsampled color JPEGs; grayscale/non-subsampled = 0.
  let chromaEdgeLagRatio = 0;
  if (chromaSubsampling && /4:2:0|4:2:2/i.test(chromaSubsampling) && width > 4 && height > 4) {
    let cbVar = 0;
    let crVar = 0;
    for (let i = 0; i < count; i += Math.max(1, Math.floor(count / 5000))) {
      cbVar += Math.abs(cb[i] - 128);
      crVar += Math.abs(cr[i] - 128);
    }
    if (cbVar + crVar > 1e-6) {
      const lx = new Float32Array(count);
      const ly = new Float32Array(count);
      const cx = new Float32Array(count);
      const cy = new Float32Array(count);
      for (let yy = 0; yy < height; yy++) {
        for (let x = 1; x < width; x++) {
          const idx = yy * width + x;
          const dxL = Math.abs(y[idx] - y[idx - 1]);
          if (dxL >= 12) lx[idx] = dxL;
          cx[idx] = Math.hypot(cb[idx] - cb[idx - 1], cr[idx] - cr[idx - 1]);
        }
      }
      for (let yy = 1; yy < height; yy++) {
        for (let x = 0; x < width; x++) {
          const idx = yy * width + x;
          const dyL = Math.abs(y[idx] - y[idx - width]);
          if (dyL >= 12) ly[idx] = dyL;
          cy[idx] = Math.hypot(cb[idx] - cb[idx - width], cr[idx] - cr[idx - width]);
        }
      }
      const bestShift = (luma: Float32Array, chroma: Float32Array, horizontal: boolean) => {
        let best = 0;
        let bestCorr = -Infinity;
        for (let shift = -2; shift <= 2; shift++) {
          let dot = 0;
          let l2 = 0;
          let c2 = 0;
          for (let yy = 1; yy < height - 1; yy++) {
            const xStart = horizontal ? Math.max(1, 1 - shift) : 1;
            const xEnd = horizontal ? Math.min(width, width - shift) : width - 1;
            for (let x = xStart; x < xEnd; x++) {
              const base = yy * width + x;
              const other = horizontal ? base + shift : base + shift * width;
              const lv = luma[base];
              if (lv === 0) continue;
              const cv = chroma[other];
              dot += lv * cv;
              l2 += lv * lv;
              c2 += cv * cv;
            }
          }
          const corr = dot / (Math.sqrt(l2 * c2) + 1e-9);
          if (corr > bestCorr + 1e-12 || (Math.abs(corr - bestCorr) <= 1e-12 && Math.abs(shift) < Math.abs(best))) {
            bestCorr = corr;
            best = shift;
          }
        }
        return Math.abs(best);
      };
      const lagX = bestShift(lx, cx, true);
      const lagY = bestShift(ly, cy, false);
      chromaEdgeLagRatio = clamp((lagX + lagY) / 4, 0, 1);
    }
  }

  // Halo H on the native content grid (before the mandatory Lanczos
  // normalization), so normalization overshoot is not mistaken for source halo.
  const haloSamples: number[] = [];
  const haloProfile = new Float64Array(9);
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const idx = py * width + px;
      if (g[idx] < 48) continue;
      const mag = Math.hypot(gx[idx], gy[idx]);
      if (mag < 1e-6) continue;
      const nx = gx[idx] / mag;
      const ny = gy[idx] / mag;
      for (let s = -4; s <= 4; s++) {
        haloProfile[s + 4] = sampleBilinear(y, width, height, px + s * nx, py + s * ny);
      }
      const a = (haloProfile[0] + haloProfile[1]) / 2;
      const b = (haloProfile[7] + haloProfile[8]) / 2;
      const high = Math.max(a, b);
      const low = Math.min(a, b);
      const edgeSpan = high - low;
      if (edgeSpan < 24) continue;
      if (Math.abs(haloProfile[0] - haloProfile[1]) > edgeSpan * 0.05) continue;
      if (Math.abs(haloProfile[7] - haloProfile[8]) > edgeSpan * 0.05) continue;
      let midMax = -Infinity;
      let midMin = Infinity;
      for (let s = 2; s <= 6; s++) {
        if (haloProfile[s] > midMax) midMax = haloProfile[s];
        if (haloProfile[s] < midMin) midMin = haloProfile[s];
      }
      if (midMax - high > edgeSpan * 0.35 || low - midMin > edgeSpan * 0.35) continue;
      const h = Math.max(0, midMax - high, low - midMin) / (edgeSpan + 1);
      if (Number.isFinite(h)) haloSamples.push(h);
    }
  }
  const haloH = haloSamples.length ? percentileOf(haloSamples, 0.9) : 0;

  return { edgeWidth, blockinessB, ringingR, chromaEdgeLagRatio, haloH };
}

type NormalizedMetricsResult = {
  acutance: number;
  toneT: number;
  moireM: number;
  chromaMoireC: number;
  noiseN: number;
  noiseFallback: boolean;
  contrastRange: number;
  midContrast: number;
  whiteClip: number;
  blackClip: number;
  normalizedWidth: number;
  normalizedHeight: number;
};

function histValueAtRank(hist: Uint32Array, rank: number) {
  let cumulative = 0;
  for (let value = 0; value < hist.length; value++) {
    cumulative += hist[value];
    if (cumulative > rank) return value;
  }
  return hist.length - 1;
}

function histPercentile(hist: Uint32Array, total: number, p: number) {
  if (total <= 0) return 0;
  const rank = clamp(p, 0, 1) * (total - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const vlo = histValueAtRank(hist, lo);
  if (lo === hi) return vlo;
  const vhi = histValueAtRank(hist, hi);
  return vlo + (vhi - vlo) * (rank - lo);
}

function computeNormalizedMetrics(
  y: Uint8Array,
  cb: Uint8Array,
  cr: Uint8Array,
  width: number,
  height: number,
): NormalizedMetricsResult {
  const count = width * height;
  const { g } = sobel(y, width, height);
  const { median: normalizedMedian, range: localRange } = median3x3(y, width, height, true);

  // Acutance A on normalized page-equivalent.
  const sortedG = new Float32Array(g);
  sortedG.sort();
  const p80 = percentileSortedTyped(sortedG, 0.8);
  const gThreshold = Math.max(4, p80);
  let sumL = 0;
  let sumG = 0;
  let edgePixels = 0;
  for (let py = 0; py < height; py++) {
    const ym = reflectIndex(py - 1, height) * width;
    const y0 = py * width;
    const yp = reflectIndex(py + 1, height) * width;
    for (let px = 0; px < width; px++) {
      const idx = y0 + px;
      if (g[idx] < gThreshold) continue;
      const xm = reflectIndex(px - 1, width);
      const xp = reflectIndex(px + 1, width);
      const laplacian = Math.abs(
        4 * Number(y[idx]) -
          Number(y[ym + px]) -
          Number(y[yp + px]) -
          Number(y[y0 + xm]) -
          Number(y[y0 + xp]),
      ) / 4;
      sumL += laplacian;
      sumG += g[idx];
      edgePixels++;
    }
  }
  const acutance = edgePixels
    ? sumL / edgePixels / (sumG / edgePixels + 1e-6)
    : 0;

  // Tone T from qualifying 32x32 midtone tiles.
  const toneRatios: number[] = [];
  for (let ty = 0; ty + 32 <= height; ty += 32) {
    for (let tx = 0; tx + 32 <= width; tx += 32) {
      let sum = 0;
      let min = 255;
      let max = 0;
      const sortedTile = new Float64Array(32 * 32);
      for (let dy = 0; dy < 32; dy++) {
        for (let dx = 0; dx < 32; dx++) {
          const idx = (ty + dy) * width + tx + dx;
          const v = Number(y[idx]);
          sum += v;
          if (v < min) min = v;
          if (v > max) max = v;
          sortedTile[dy * 32 + dx] = v;
        }
      }
      const mean = sum / (32 * 32);
      if (mean < 48 || mean > 215 || max - min < 20) continue;
      for (let i = 1; i < sortedTile.length; i++) {
        const v = sortedTile[i];
        let j = i - 1;
        while (j >= 0 && sortedTile[j] > v) {
          sortedTile[j + 1] = sortedTile[j];
          j--;
        }
        sortedTile[j + 1] = v;
      }
      const p5 = percentileSortedTyped(new Float32Array(sortedTile), 0.05);
      const p95 = percentileSortedTyped(new Float32Array(sortedTile), 0.95);
      let residualSum = 0;
      for (let dy = 0; dy < 32; dy++) {
        for (let dx = 0; dx < 32; dx++) {
          const idx = (ty + dy) * width + tx + dx;
          residualSum += Number(y[idx]) - normalizedMedian[idx];
        }
      }
      const residualMean = residualSum / (32 * 32);
      let residualVar = 0;
      for (let dy = 0; dy < 32; dy++) {
        for (let dx = 0; dx < 32; dx++) {
          const idx = (ty + dy) * width + tx + dx;
          const diff = Number(y[idx]) - normalizedMedian[idx] - residualMean;
          residualVar += diff * diff;
        }
      }
      const residualStd = Math.sqrt(residualVar / (32 * 32));
      toneRatios.push(residualStd / (p95 - p5 + 1));
    }
  }
  const toneT = toneRatios.length < 2 ? MANGA_QUALITY_ANCHORS.toneNeutral : sortedMedian(toneRatios);

  // Moire M and chroma moire C from 64x64 midtone tiles.
  const moireRatios: number[] = [];
  const cbMeans: number[] = [];
  const crMeans: number[] = [];
  const re = new Float64Array(FFT_N * FFT_N);
  const im = new Float64Array(FFT_N * FFT_N);
  for (let ty = 0; ty + FFT_N <= height; ty += FFT_N) {
    for (let tx = 0; tx + FFT_N <= width; tx += FFT_N) {
      let sum = 0;
      for (let dy = 0; dy < FFT_N; dy++) {
        for (let dx = 0; dx < FFT_N; dx++) {
          sum += Number(y[(ty + dy) * width + tx + dx]);
        }
      }
      const mean = sum / (FFT_N * FFT_N);
      if (mean < 48 || mean > 215) continue;
      let variance = 0;
      for (let dy = 0; dy < FFT_N; dy++) {
        for (let dx = 0; dx < FFT_N; dx++) {
          const diff = Number(y[(ty + dy) * width + tx + dx]) - mean;
          variance += diff * diff;
        }
      }
      if (Math.sqrt(variance / (FFT_N * FFT_N)) < 8) continue;
      moireRatios.push(moireTileRatio(y, width, tx, ty, re, im));
      for (let by = 0; by < 8; by++) {
        for (let bx = 0; bx < 8; bx++) {
          let cbSum = 0;
          let crSum = 0;
          for (let dy = 0; dy < 8; dy++) {
            for (let dx = 0; dx < 8; dx++) {
              const idx = (ty + by * 8 + dy) * width + tx + bx * 8 + dx;
              cbSum += Number(cb[idx]);
              crSum += Number(cr[idx]);
            }
          }
          cbMeans.push(cbSum / 64);
          crMeans.push(crSum / 64);
        }
      }
    }
  }
  const moireM = moireRatios.length ? percentileOf(moireRatios, 0.9) : 0;
  const chromaMoireC =
    cbMeans.length || crMeans.length
      ? clamp((stdDev(cbMeans) + stdDev(crMeans)) / 2 / 4, 0, 1)
      : 0;

  // Noise N with lowest-range-quartile fallback if <5% qualify.
  let qualifying = 0;
  for (let i = 0; i < count; i++) if ((localRange?.[i] ?? 0) <= 12) qualifying++;
  let noiseFallback = false;
  if (qualifying < 0.05 * count) {
    noiseFallback = true;
    const histogram = new Uint32Array(256);
    for (let i = 0; i < count; i++) histogram[localRange?.[i] ?? 0]++;
    let threshold = 255;
    let running = 0;
    const target = 0.25 * count;
    for (let value = 0; value < 256; value++) {
      running += histogram[value];
      if (running >= target) {
        threshold = value;
        break;
      }
    }
    qualifying = 0;
    for (let i = 0; i < count; i++) if ((localRange?.[i] ?? 0) <= threshold) qualifying++;
  }
  let noiseN = 0;
  if (qualifying > 0) {
    let threshold = 12;
    if (noiseFallback) {
      const histogram = new Uint32Array(256);
      for (let i = 0; i < count; i++) histogram[localRange?.[i] ?? 0]++;
      let running = 0;
      const target = 0.25 * count;
      for (let value = 0; value < 256; value++) {
        running += histogram[value];
        if (running >= target) {
          threshold = value;
          break;
        }
      }
    }
    const diffs = new Float32Array(qualifying);
    let k = 0;
    for (let i = 0; i < count; i++) {
      if ((localRange?.[i] ?? 0) <= threshold) {
        diffs[k++] = Math.abs(Number(y[i]) - normalizedMedian[i]);
      }
    }
    diffs.sort();
    noiseN = 1.4826 * percentileSortedTyped(diffs, 0.5);
  }

  // Contrast and clipping from normalized luma histogram.
  const histogram = new Uint32Array(256);
  for (let i = 0; i < count; i++) histogram[y[i]]++;
  const p01 = histPercentile(histogram, count, 0.01);
  const p99 = histPercentile(histogram, count, 0.99);
  const contrastRange = p99 - p01;
  const midHistogram = new Uint32Array(256);
  let midCount = 0;
  for (let value = 25; value < 231; value++) {
    midHistogram[value] = histogram[value];
    midCount += histogram[value];
  }
  const midContrast =
    midCount >= 0.02 * count && midCount > 0
      ? histPercentile(midHistogram, midCount, 0.95) - histPercentile(midHistogram, midCount, 0.05)
      : -1;
  let white = 0;
  let black = 0;
  for (let value = 252; value < 256; value++) white += histogram[value];
  for (let value = 0; value <= 3; value++) black += histogram[value];
  const whiteClip = count ? white / count : 0;
  const blackClip = count ? black / count : 0;

  return {
    acutance,
    toneT,
    moireM,
    chromaMoireC,
    noiseN,
    noiseFallback,
    contrastRange,
    midContrast,
    whiteClip,
    blackClip,
    normalizedWidth: width,
    normalizedHeight: height,
  };
}

type DecodePixelBudget = { decodedPixels: number; max: number };

async function decodePage(
  bytes: Uint8Array,
  budget: DecodePixelBudget,
): Promise<{ ok: true; page: DecodedPage } | { ok: false; error: string }> {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = magicImageFormat(buf);
  if (!magic) return { ok: false, error: "unsupported-or-invalid-image-magic" };
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buf, { limitInputPixels: MAX_DECODE_PIXELS, failOn: "warning" }).metadata();
  } catch (error) {
    return { ok: false, error: "metadata: " + errorText(error) };
  }
  if (!meta.format || !["jpeg", "png", "webp"].includes(meta.format) || meta.format !== magic) {
    return { ok: false, error: "UNSUPPORTED_IMAGE_FORMAT" };
  }
  if (
    typeof meta.width !== "number" ||
    typeof meta.height !== "number" ||
    meta.width <= 0 ||
    meta.height <= 0
  ) {
    return { ok: false, error: "PIXEL_LIMIT" };
  }
  const orientation = typeof meta.orientation === "number" ? meta.orientation : 1;
  const swapped = orientation >= 5 && orientation <= 8;
  const orientedWidth = swapped ? meta.height : meta.width;
  const orientedHeight = swapped ? meta.width : meta.height;
  const orientedPixels = orientedWidth * orientedHeight;
  if (orientedPixels > MAX_DECODE_PIXELS) return { ok: false, error: "PIXEL_LIMIT" };
  const aspect =
    Math.max(orientedWidth, orientedHeight) / Math.max(1, Math.min(orientedWidth, orientedHeight));
  if (aspect > MANGA_QUALITY_LIMITS.maxAspectRatio) {
    return { ok: false, error: "ASPECT_LIMIT" };
  }
  if (budget.decodedPixels + orientedPixels > budget.max) {
    return { ok: false, error: "TOTAL_PIXEL_LIMIT" };
  }
  budget.decodedPixels += orientedPixels;
  try {
    let pipeline = sharp(buf, { limitInputPixels: MAX_DECODE_PIXELS, failOn: "warning" });
    if (orientation !== 1) pipeline = pipeline.rotate();
    const output = await pipeline
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .toColourspace("srgb")
      .raw({ depth: "uchar" })
      .toBuffer({ resolveWithObject: true });
    if (output.info.channels !== 3) return { ok: false, error: "UNSUPPORTED_CHANNELS" };
    const width = output.info.width;
    const height = output.info.height;
    if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) {
      return { ok: false, error: "PIXEL_LIMIT" };
    }
    const rgb = output.data;
    const count = width * height;
    const y = new Float32Array(count);
    const cb = new Uint8Array(count);
    const cr = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const r = rgb[i * 3];
      const g = rgb[i * 3 + 1];
      const b = rgb[i * 3 + 2];
      y[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      cb[i] = Math.round(clamp(128 - 0.168736 * r - 0.331264 * g + 0.5 * b, 0, 255));
      cr[i] = Math.round(clamp(128 + 0.5 * r - 0.418688 * g - 0.081312 * b, 0, 255));
    }
    return {
      ok: true,
      page: {
        info: {
          width,
          height,
          format: meta.format,
          ...(meta.space ? { space: meta.space } : {}),
          channels: meta.channels ?? output.info.channels,
          ...(meta.depth ? { depth: meta.depth } : {}),
          hasAlpha: Boolean(meta.hasAlpha),
          ...(meta.chromaSubsampling ? { chromaSubsampling: meta.chromaSubsampling } : {}),
          orientation,
          rotated: orientation !== 1,
        },
        width,
        height,
        y,
        cb,
        cr,
      },
    };
  } catch (error) {
    return { ok: false, error: "decode: " + errorText(error) };
  }
}

function cropNative(
  source: ArrayLike<number>,
  pageWidth: number,
  box: PageBox,
  _asFloat: true,
): Float32Array {
  const out = new Float32Array(box.width * box.height);
  for (let y = 0; y < box.height; y++) {
    const srcRow = (box.y + y) * pageWidth + box.x;
    const dstRow = y * box.width;
    for (let x = 0; x < box.width; x++) out[dstRow + x] = Number(source[srcRow + x]);
  }
  return out;
}

function computeFingerprint(page: DecodedPage, box: PageBox) {
  const out: number[] = new Array(32 * 32);
  for (let by = 0; by < 32; by++) {
    const y0 = box.y + Math.min(box.height - 1, Math.floor((box.height * by) / 32));
    const y1 = Math.max(
      y0 + 1,
      box.y + Math.min(box.height, Math.ceil((box.height * (by + 1)) / 32)),
    );
    for (let bx = 0; bx < 32; bx++) {
      const x0 = box.x + Math.min(box.width - 1, Math.floor((box.width * bx) / 32));
      const x1 = Math.max(
        x0 + 1,
        box.x + Math.min(box.width, Math.ceil((box.width * (bx + 1)) / 32)),
      );
      let sum = 0;
      let count = 0;
      for (let y = Math.min(y0, box.y + box.height - 1); y < y1 && y < box.y + box.height; y++) {
        const row = y * page.width;
        for (let x = Math.min(x0, box.x + box.width - 1); x < x1 && x < box.x + box.width; x++) {
          sum += page.y[row + x];
          count++;
        }
      }
      out[by * 32 + bx] = Math.round(count ? sum / count : 0);
    }
  }
  return out;
}

type ComputedPageMetrics = {
  normalized: { width: number; height: number };
  metrics: MangaQualityPageMetrics;
};

async function computePageEquivalentMetrics(
  page: DecodedPage,
  geometry: PageEquivalentGeometry,
): Promise<ComputedPageMetrics> {
  const box = geometry.box;
  // Bound normalized output pixels BEFORE allocating native/crop buffers or resizing.
  const estimatedNormalizedWidth = Math.max(1, Math.round((box.width * 1600) / box.height));
  if (estimatedNormalizedWidth * 1600 > MANGA_QUALITY_LIMITS.maxNormalizedPixels) {
    throw Error("NORMALIZED_PIXEL_LIMIT");
  }
  const nativeY = cropNative(page.y, page.width, box, true);
  const nativeCb = cropNative(page.cb, page.width, box, true);
  const nativeCr = cropNative(page.cr, page.width, box, true);
  const native = computeNativeMetrics(
    nativeY,
    nativeCb,
    nativeCr,
    box.width,
    box.height,
    page.info.chromaSubsampling,
  );

  // Build 3-channel raw (Y, Cb, Cr) bytes and normalize content height to 1600 px with lanczos3.
  const raw = Buffer.allocUnsafe(box.width * box.height * 3);
  for (let i = 0; i < box.width * box.height; i++) {
    raw[i * 3] = Math.round(clamp(nativeY[i], 0, 255));
    raw[i * 3 + 1] = Math.round(clamp(nativeCb[i], 0, 255));
    raw[i * 3 + 2] = Math.round(clamp(nativeCr[i], 0, 255));
  }
  const resized = await sharp(raw, {
    raw: { width: box.width, height: box.height, channels: 3 },
  })
    .resize({ height: 1600, kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const nw = resized.info.width;
  const nh = resized.info.height;
  if (resized.info.channels !== 3 || nw <= 0 || nh <= 0) throw Error("NORMALIZED_RESIZE_FAILED");
  if (nw * nh > MANGA_QUALITY_LIMITS.maxNormalizedPixels) throw Error("NORMALIZED_PIXEL_LIMIT");
  const nCount = nw * nh;
  const normY = new Uint8Array(nCount);
  const normCb = new Uint8Array(nCount);
  const normCr = new Uint8Array(nCount);
  const data = resized.data;
  for (let i = 0; i < nCount; i++) {
    normY[i] = data[i * 3];
    normCb[i] = data[i * 3 + 1];
    normCr[i] = data[i * 3 + 2];
  }
  const normalized = computeNormalizedMetrics(normY, normCb, normCr, nw, nh);
  const metrics: MangaQualityPageMetrics = {
    acutance: round4(normalized.acutance),
    edgeWidth: round4(native.edgeWidth),
    toneT: round4(normalized.toneT),
    moireM: round4(normalized.moireM),
    chromaMoireC: round4(normalized.chromaMoireC),
    noiseN: round4(normalized.noiseN),
    noiseFallback: normalized.noiseFallback,
    blockinessB: round4(native.blockinessB),
    ringingR: round4(native.ringingR),
    chromaEdgeLagRatio: round4(native.chromaEdgeLagRatio),
    haloH: round4(native.haloH),
    contrastRange: round4(normalized.contrastRange),
    midContrast: round4(normalized.midContrast),
    whiteClip: round4(normalized.whiteClip),
    blackClip: round4(normalized.blackClip),
  };
  return { normalized: { width: nw, height: nh }, metrics };
}

function medianField(
  pages: readonly MangaQualityPageMeasurement[],
  key: keyof MangaQualityPageMetrics,
): number {
  const values: number[] = [];
  for (const page of pages) {
    const value = page.metrics[key];
    if (typeof value === "number") values.push(value);
  }
  if (key === "midContrast") {
    const real = values.filter((value) => value >= 0);
    if (!values.length) return 0;
    return real.length ? sortedMedian(real) : -1;
  }
  return values.length ? sortedMedian(values) : 0;
}

function aggregateUnitMetrics(
  unit: number,
  pages: readonly MangaQualityPageMeasurement[],
): MangaQualityUnitMeasurement {
  if (!pages.length) {
    return {
      unit,
      pageCount: 0,
      logicalPageCount: 0,
      pageEquivalents: 0,
      measuredPageEquivalents: 0,
      metrics: null,
    };
  }
  const anyPaperMargin = pages.some((page) => page.geometry.paperLikeBorder);
  let cropSum = 0;
  for (const page of pages) {
    if (!anyPaperMargin) continue;
    const touched = page.geometry.touchedOriginalSides.length;
    if (page.geometry.bleed) continue;
    if (touched >= 1 && touched <= 3) cropSum += touched / 3;
  }
  const cropRisk = anyPaperMargin ? clamp(cropSum / pages.length, 0, 1) : 0;
  const metrics: MangaQualityAggregateMetrics = {
    acutance: round4(medianField(pages, "acutance")),
    hEq: round4(sortedMedian(pages.map((page) => page.geometry.hEq))),
    edgeWidth: round4(medianField(pages, "edgeWidth")),
    toneT: round4(medianField(pages, "toneT")),
    moireM: round4(medianField(pages, "moireM")),
    chromaMoireC: round4(medianField(pages, "chromaMoireC")),
    noiseN: round4(medianField(pages, "noiseN")),
    noiseFallback: pages.some((page) => page.metrics.noiseFallback === true),
    haloH: round4(medianField(pages, "haloH")),
    blockinessB: round4(medianField(pages, "blockinessB")),
    ringingR: round4(medianField(pages, "ringingR")),
    chromaEdgeLagRatio: round4(medianField(pages, "chromaEdgeLagRatio")),
    contrastRange: round4(medianField(pages, "contrastRange")),
    midContrast: round4(medianField(pages, "midContrast")),
    whiteClip: round4(medianField(pages, "whiteClip")),
    blackClip: round4(medianField(pages, "blackClip")),
    cropRisk: round4(cropRisk),
  };
  return {
    unit,
    pageCount: 0,
    logicalPageCount: 0,
    pageEquivalents: 0,
    measuredPageEquivalents: pages.length,
    metrics,
  };
}

function aggregateOverallMetrics(
  units: readonly MangaQualityUnitMeasurement[],
): MangaQualityAggregateMetrics | undefined {
  const present = units.filter((unit) => unit.metrics !== null);
  if (!present.length || present.length !== units.length) return undefined;
  const med = (key: keyof MangaQualityAggregateMetrics) => {
    const values: number[] = [];
    for (const unit of present) {
      const value = unit.metrics?.[key];
      if (typeof value === "number") values.push(value);
    }
    if (key === "midContrast") {
      const real = values.filter((value) => value >= 0);
      if (!values.length) return 0;
      return real.length ? round4(sortedMedian(real)) : -1;
    }
    return round4(values.length ? sortedMedian(values) : 0);
  };
  return {
    acutance: med("acutance"),
    hEq: med("hEq"),
    edgeWidth: med("edgeWidth"),
    toneT: med("toneT"),
    moireM: med("moireM"),
    chromaMoireC: med("chromaMoireC"),
    noiseN: med("noiseN"),
    noiseFallback: present.some((unit) => unit.metrics?.noiseFallback === true),
    haloH: med("haloH"),
    blockinessB: med("blockinessB"),
    ringingR: med("ringingR"),
    chromaEdgeLagRatio: med("chromaEdgeLagRatio"),
    contrastRange: med("contrastRange"),
    midContrast: med("midContrast"),
    whiteClip: med("whiteClip"),
    blackClip: med("blackClip"),
    cropRisk: med("cropRisk"),
  };
}

function toolVersions(): MangaQualityToolVersions {
  const versions = (sharp as unknown as { versions?: Record<string, string> }).versions ?? {};
  return {
    policy: MANGA_QUALITY_POLICY,
    node: process.version,
    sharp: versions.sharp ?? "unknown",
    vips: versions.vips ?? "unknown",
    fft: MANGA_QUALITY_FFT_VERSION,
    decoder: "sharp/libvips",
  };
}

function evidenceBase(
  input: MangaQualityMeasureInput,
  loaded: LoadedArtifact,
  claims: MangaQualityClaimEvidence | undefined,
  targetUnits: number[],
) {
  const listingId = input.listing?.id ?? input.listing?.ref ?? "";
  const provider = input.listing?.provider ?? input.provenance?.provider;
  const source = input.provenance?.source ?? input.provenance?.provider ?? provider;
  const infoHash = input.provenance?.infoHash;
  const offerId = input.provenance?.offerId;
  const requestId = input.provenance?.requestId;
  const acquiredAt = input.provenance?.acquiredAt;
  const entries: MangaQualityEntryEvidence[] = loaded.entries
    .map((entry) => ({
      name: entry.name,
      role: entry.role,
      ...(entry.role === "page" ? { unit: entry.unit } : {}),
      bytes: entry.bytes.length,
      sha256: entry.sha256,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    policy: MANGA_QUALITY_POLICY as typeof MANGA_QUALITY_POLICY,
    ...(claims ? { claims } : {}),
    ...(loaded.fileSha256 ? { fileSha256: loaded.fileSha256 } : {}),
    editionId: input.edition?.editionId,
    ...(input.edition?.targetEditionId ? { targetEditionId: input.edition.targetEditionId } : {}),
    targetUnits,
    entries,
    provenance: {
      provider,
      listingId,
      source,
      uploader: input.provenance?.uploader,
      publisher: input.provenance?.publisher,
      infoHash,
      offerId,
      requestId,
      acquiredAt,
      listingName: input.listing?.name,
      fileSha256: loaded.fileSha256,
    },
  };
}

/**
 * Measure an authorized in-memory CBZ (`archive`) or page array (`pages`),
 * apply gates/scoring, and return plain evidence + assessment. No page images
 * are returned, written or logged; only metrics/hashes/fingerprints are saved.
 */
export async function measureMangaQuality(
  input: MangaQualityMeasureInput,
): Promise<MangaQualityMeasureResult> {
  if (!input?.target || !Array.isArray(input.target.units)) {
    throw Error("MANGA_QUALITY_TARGET_UNITS_REQUIRED");
  }
  if ((input.archive ? 1 : 0) + (input.pages ? 1 : 0) !== 1) {
    throw Error("MANGA_QUALITY_SINGLE_SOURCE_REQUIRED");
  }
  if (
    input.target.units.length > MANGA_QUALITY_LIMITS.maxEntries ||
    (input.target.manifest && input.target.manifest.length > MANGA_QUALITY_LIMITS.maxEntries) ||
    (input.fingerprintReference &&
      input.fingerprintReference.length > MANGA_QUALITY_LIMITS.maxEntries * 2) ||
    (input.archive?.logicalPageCounts &&
      Object.keys(input.archive.logicalPageCounts).length > MANGA_QUALITY_LIMITS.maxEntries)
  ) {
    throw Error("MANGA_QUALITY_LIMIT");
  }
  const targetUnits = [
    ...new Set(
      input.target.units.filter((unit) => typeof unit === "number" && Number.isFinite(unit)),
    ),
  ].sort((a, b) => a - b);
  const scope = input.scope === "sample" ? "sample" : "full";
  const claims = input.listing ? extractMangaClaims(input.listing) : undefined;

  // Load in-memory bytes; archive errors are recorded and become ineligible gates.
  const loaded = input.archive ? await loadArchive(input) : loadPages(input);
  const pageEntries = loaded.entries.filter((entry) => entry.role === "page");

  const inputErrors: string[] = [];
  // Map archive entries to chapter/unit; page-array inputs already carry unit.
  if (input.archive) {
    const logicalMap = input.archive.logicalPageCounts;
    for (const entry of pageEntries) {
      const mapping = input.archive.entryUnits;
      const mapped =
        mapping?.[entry.name] ??
        mapping?.[entry.name.toLowerCase()] ??
        input.archive.unit ??
        (targetUnits.length === 1 ? targetUnits[0] : undefined);
      if (mapped === undefined || !Number.isFinite(mapped)) {
        throw Error("MANGA_QUALITY_UNIT_MAPPING_REQUIRED");
      }
      entry.unit = mapped;
      const explicitLogical = logicalMap?.[entry.name] ?? logicalMap?.[entry.name.toLowerCase()];
      if (explicitLogical !== undefined) {
        if (
          !Number.isInteger(explicitLogical) ||
          explicitLogical <= 0 ||
          explicitLogical > 8
        ) {
          inputErrors.push("archive: invalid logicalPageCounts value for " + entry.name);
        } else {
          entry.logicalPages = explicitLogical;
        }
      }
    }
  }

  const unitsPresent = [...new Set(pageEntries.map((entry) => entry.unit as number))].sort(
    (a, b) => a - b,
  );
  const entriesByUnit = new Map<number, LoadedEntry[]>();
  for (const entry of pageEntries) {
    const unit = entry.unit as number;
    const list = entriesByUnit.get(unit) ?? [];
    list.push(entry);
    entriesByUnit.set(unit, list);
  }
  for (const list of entriesByUnit.values()) {
    list.sort((a, b) => naturalCompareMangaPath(a.name, b.name));
  }

  const manifest = input.target.manifest
    ? [...input.target.manifest]
        .map((row) => ({
          unit: row.unit,
          pageCount: row.pageCount,
          ...(row.logicalPageCount !== undefined ? { logicalPageCount: row.logicalPageCount } : {}),
        }))
        .sort((a, b) => a.unit - b.unit)
    : undefined;
  const manifestValid = (() => {
    if (!manifest?.length) return false;
    const seen = new Set<number>();
    for (const row of manifest) {
      if (
        !Number.isFinite(row.unit) ||
        !Number.isInteger(row.pageCount) ||
        row.pageCount <= 0 ||
        seen.has(row.unit) ||
        (row.logicalPageCount !== undefined &&
          (!Number.isInteger(row.logicalPageCount) ||
            row.logicalPageCount < row.pageCount ||
            row.logicalPageCount > row.pageCount * 8))
      ) {
        return false;
      }
      seen.add(row.unit);
    }
    return true;
  })();
  const manifestMap = new Map<number, number>();
  const manifestLogicalMap = new Map<number, number>();
  for (const row of manifest ?? []) {
    manifestMap.set(row.unit, row.pageCount);
    if (row.logicalPageCount !== undefined) manifestLogicalMap.set(row.unit, row.logicalPageCount);
  }
  const manifestUnits = [...manifestMap.keys()].sort((a, b) => a - b);
  const unitsMatchManifest =
    manifestValid &&
    targetUnits.length > 0 &&
    targetUnits.length === manifestUnits.length &&
    targetUnits.every((unit, i) => unit === manifestUnits[i]) &&
    targetUnits.length === unitsPresent.length &&
    targetUnits.every((unit, i) => unit === unitsPresent[i]);
  let countsMatchManifest = unitsMatchManifest;
  let logicalCountsMatchManifest = unitsMatchManifest;
  if (unitsMatchManifest) {
    for (const unit of targetUnits) {
      if ((entriesByUnit.get(unit)?.length ?? 0) !== manifestMap.get(unit)) {
        countsMatchManifest = false;
        break;
      }
    }
  }

  const errors: string[] = [...loaded.errors, ...inputErrors];
  const sourcePages: MangaQualitySourcePageEvidence[] = [];
  const processed = new Map<number, ProcessedPage[]>();
  const fingerprintCache = new Map<string, number[]>();
  const metricsCache = new Map<string, ComputedPageMetrics>();
  const pixelBudget: DecodePixelBudget = {
    decodedPixels: 0,
    max: MANGA_QUALITY_LIMITS.maxTotalDecodedPixels,
  };
  let validPageCount = 0;

  for (const unit of unitsPresent) {
    const list = entriesByUnit.get(unit) ?? [];
    const unitProcessed: ProcessedPage[] = [];
    for (let pageIndex = 0; pageIndex < list.length; pageIndex++) {
      const entry = list[pageIndex];
      const explicitLogical = entry.logicalPages;
      const labelRange = parseMangaPageLabelRange(entry.name);
      const labelLogical = labelRange?.count ?? 1;
      const logicalFor = (geometryCount: number, pageName: string) => {
        if (explicitLogical !== undefined) {
          if (geometryCount === 2 && explicitLogical < 2) {
            errors.push("logical-page-count-conflict: " + pageName);
          }
          const logicalPages =
            geometryCount === 2 ? Math.max(2, explicitLogical) : explicitLogical;
          if (geometryCount === 2) {
            return {
              logicalPages,
              logicalPageEvidence: "gutter-split" as const,
              spreadStatus: "gutter-split" as const,
              fullBleed: false,
            };
          }
          if (logicalPages > 1) {
            return {
              logicalPages,
              logicalPageEvidence: "verified-override" as const,
              spreadStatus: "verified-spread-full-bleed" as const,
              fullBleed: true,
            };
          }
          return {
            logicalPages: 1,
            logicalPageEvidence: "verified-override" as const,
            spreadStatus: "single" as const,
            fullBleed: false,
          };
        }
        if (geometryCount === 2) {
          return {
            logicalPages: 2,
            logicalPageEvidence: "gutter-split" as const,
            spreadStatus: "gutter-split" as const,
            fullBleed: false,
          };
        }
        if (labelLogical > 1) {
          return {
            logicalPages: labelLogical,
            logicalPageEvidence: "page-label-range" as const,
            spreadStatus: "label-spread-full-bleed" as const,
            fullBleed: true,
          };
        }
        return {
          logicalPages: 1,
          logicalPageEvidence: "physical-entry" as const,
          spreadStatus: "single" as const,
          fullBleed: false,
        };
      };
      const decoded = await decodePage(entry.bytes, pixelBudget);
      if (!decoded.ok) {
        const error = unit + "/" + entry.name + ": " + decoded.error;
        errors.push(error);
        const logical = logicalFor(0, entry.name);
        sourcePages.push({
          unit,
          pageIndex,
          name: entry.name,
          sha256: entry.sha256,
          bytes: entry.bytes.length,
          error: decoded.error,
          pageEquivalents: [],
          fingerprints: [],
          logicalPages: logical.logicalPages,
          logicalPageEvidence: logical.logicalPageEvidence,
          spreadStatus: logical.spreadStatus,
        });
        unitProcessed.push({
          unit,
          pageIndex,
          name: entry.name,
          sha256: entry.sha256,
          bytes: entry.bytes,
          error: decoded.error,
          pageEquivalents: [],
          fingerprints: [],
        });
        continue;
      }
      validPageCount++;
      const page = decoded.page;
      const pageEquivalents = normalizeMangaPageGeometry({
        width: page.width,
        height: page.height,
        luma: page.y,
        cb: page.cb,
        cr: page.cr,
        pageIndex,
        orientation: page.info.orientation,
      });
      const logical = logicalFor(pageEquivalents.length, entry.name);
      const fingerprints = pageEquivalents.map((geometry) => computeFingerprint(page, geometry.box));
      for (let i = 0; i < pageEquivalents.length; i++) {
        fingerprintCache.set(unit + "|" + pageIndex + "|" + pageEquivalents[i].pageEquivalentIndex, fingerprints[i]);
      }
      sourcePages.push({
        unit,
        pageIndex,
        name: entry.name,
        sha256: entry.sha256,
        bytes: entry.bytes.length,
        decoded: page.info,
        pageEquivalents,
        fingerprints,
        logicalPages: logical.logicalPages,
        logicalPageEvidence: logical.logicalPageEvidence,
        spreadStatus: logical.spreadStatus,
      });
      const processedPage: ProcessedPage = {
        unit,
        pageIndex,
        name: entry.name,
        sha256: entry.sha256,
        bytes: entry.bytes,
        pageEquivalents,
        fingerprints,
      };
      unitProcessed.push(processedPage);
      if (scope === "full" && errors.length === 0) {
        for (const geometry of pageEquivalents) {
          try {
            const computed = await computePageEquivalentMetrics(page, geometry);
            metricsCache.set(
              unit + "|" + pageIndex + "|" + geometry.pageEquivalentIndex,
              computed,
            );
          } catch (error) {
            errors.push(unit + "/" + entry.name + ": metrics: " + errorText(error));
          }
        }
      }
    }
    processed.set(unit, unitProcessed);
  }

  const logicalPageByUnit = new Map<number, number>();
  for (const page of sourcePages) {
    logicalPageByUnit.set(page.unit, (logicalPageByUnit.get(page.unit) ?? 0) + page.logicalPages);
  }
  if (unitsMatchManifest) {
    for (const unit of targetUnits) {
      if (
        manifestLogicalMap.has(unit) &&
        (logicalPageByUnit.get(unit) ?? 0) !== manifestLogicalMap.get(unit)
      ) {
        logicalCountsMatchManifest = false;
        break;
      }
    }
  }

  // Build page-equivalent selection list (per-chapter 0-based index).
  const selectionInputs: MangaSamplePageEquivalentInput[] = [];
  for (const unit of unitsPresent) {
    let index = 0;
    for (const page of processed.get(unit) ?? []) {
      for (const geometry of page.pageEquivalents) {
        selectionInputs.push({
          unit,
          index,
          pageIndex: page.pageIndex,
          pageEquivalentIndex: geometry.pageEquivalentIndex,
          entryName: page.name,
        });
        index++;
      }
    }
  }
  const totalPageEquivalents = selectionInputs.length;
  let selectedInputs: MangaSamplePageEquivalentInput[] = [];
  let sampleInfo:
    | { seedHash: string; minRequired: number; maxPerChapter: number }
    | undefined;
  if (scope === "sample" && totalPageEquivalents > 0) {
    const selection = selectMangaSamplePageEquivalents({
      editionId: input.edition?.editionId ?? "",
      fileSha256: loaded.fileSha256 ?? "",
      chapters: selectionInputs,
    });
    selectedInputs = selection.selected;
    sampleInfo = {
      seedHash: selection.seedHash,
      minRequired: selection.minRequired,
      maxPerChapter: selection.maxPerChapter,
    };
  } else {
    selectedInputs = selectionInputs;
  }

  // Sample second pass: decode only source pages that contain selected page-equivalents.
  const pagesHaveErrors = errors.length > 0 || validPageCount !== pageEntries.length;
  if (!pagesHaveErrors && scope === "sample") {
    const selectedPages = new Map<string, MangaSamplePageEquivalentInput[]>();
    for (const selected of selectedInputs) {
      const key = selected.unit + "|" + selected.pageIndex;
      const group = selectedPages.get(key) ?? [];
      group.push(selected);
      selectedPages.set(key, group);
    }
    for (const [key, group] of selectedPages) {
      const [unitText, pageIndexText] = key.split("|");
      const unit = Number(unitText);
      const pageIndex = Number(pageIndexText);
      const entry = entriesByUnit.get(unit)?.[pageIndex];
      const processedPage = (processed.get(unit) ?? []).find((page) => page.pageIndex === pageIndex);
      if (!entry || !processedPage) {
        errors.push(unit + "/" + key + ": sample source missing");
        continue;
      }
      const decoded = await decodePage(entry.bytes, pixelBudget);
      if (!decoded.ok) {
        errors.push(unit + "/" + entry.name + ": " + decoded.error);
        continue;
      }
      for (const selected of group) {
        const geometry = processedPage.pageEquivalents.find(
          (item) => item.pageEquivalentIndex === selected.pageEquivalentIndex,
        );
        if (!geometry) {
          errors.push(unit + "/" + entry.name + ": sample geometry missing");
          continue;
        }
        try {
          const computed = await computePageEquivalentMetrics(decoded.page, geometry);
          metricsCache.set(key + "|" + selected.pageEquivalentIndex, computed);
        } catch (error) {
          errors.push(unit + "/" + entry.name + ": metrics: " + errorText(error));
        }
      }
    }
  }

  const completeMetrics =
    totalPageEquivalents > 0 &&
    pageEntries.length > 0 &&
    errors.length === 0 &&
    validPageCount === pageEntries.length &&
    selectedInputs.every((selected) =>
      metricsCache.has(selected.unit + "|" + selected.pageIndex + "|" + selected.pageEquivalentIndex),
    );
  const sourcePageByKey = new Map<string, MangaQualitySourcePageEvidence>();
  for (const page of sourcePages) sourcePageByKey.set(page.unit + "|" + page.pageIndex, page);

  const pageMeasurements: MangaQualityPageMeasurement[] = [];
  if (completeMetrics) {
    for (const selected of [...selectedInputs].sort((a, b) => a.unit - b.unit || a.index - b.index)) {
      const computed = metricsCache.get(
        selected.unit + "|" + selected.pageIndex + "|" + selected.pageEquivalentIndex,
      );
      if (!computed) continue;
      const sourcePage = sourcePageByKey.get(selected.unit + "|" + selected.pageIndex);
      const geometry = sourcePage?.pageEquivalents.find(
        (item) => item.pageEquivalentIndex === selected.pageEquivalentIndex,
      );
      if (!sourcePage || !geometry) continue;
      const fingerprint =
        fingerprintCache.get(
          selected.unit + "|" + selected.pageIndex + "|" + selected.pageEquivalentIndex,
        ) ?? new Array(32 * 32).fill(0);
      pageMeasurements.push({
        unit: selected.unit,
        index: selected.index,
        pageIndex: selected.pageIndex,
        pageEquivalentIndex: selected.pageEquivalentIndex,
        entryName: selected.entryName,
        entrySha256: sourcePage.sha256,
        geometry,
        normalized: computed.normalized,
        metrics: computed.metrics,
        fingerprint,
      });
    }
  }

  const unitMeasurements: MangaQualityUnitMeasurement[] = [];
  for (const unit of unitsPresent) {
    const unitPages = pageMeasurements.filter((page) => page.unit === unit);
    const aggregated = aggregateUnitMetrics(unit, unitPages);
    const geometryCount = (processed.get(unit) ?? []).reduce(
      (sum, page) => sum + page.pageEquivalents.length,
      0,
    );
    unitMeasurements.push({
      unit,
      pageCount: entriesByUnit.get(unit)?.length ?? 0,
      logicalPageCount: logicalPageByUnit.get(unit) ?? 0,
      pageEquivalents: geometryCount,
      measuredPageEquivalents: unitPages.length,
      metrics: aggregated.metrics,
    });
  }
  const overallMetrics = completeMetrics ? aggregateOverallMetrics(unitMeasurements) : undefined;
  const logicalPageCount = sourcePages.reduce((sum, page) => sum + page.logicalPages, 0);
  const fullBleedSpreadEntries = sourcePages.filter(
    (page) =>
      page.spreadStatus === "label-spread-full-bleed" ||
      page.spreadStatus === "verified-spread-full-bleed",
  ).length;

  const measurement: MangaQualityMeasurement = {
    scope,
    pageCount: pageEntries.length,
    physicalEntryCount: pageEntries.length,
    validPageCount,
    logicalPageCount,
    fullBleedSpreadEntries,
    decodedPixels: pixelBudget.decodedPixels,
    pageEquivalents: totalPageEquivalents,
    measuredPageEquivalents: pageMeasurements.length,
    selectedPageEquivalents: selectedInputs
      .slice()
      .sort((a, b) => a.unit - b.unit || a.index - b.index)
      .map((item) => ({
        unit: item.unit,
        index: item.index,
        pageIndex: item.pageIndex,
        pageEquivalentIndex: item.pageEquivalentIndex,
        entryName: item.entryName,
      })),
    ...(sampleInfo ? { sample: sampleInfo } : {}),
    units: unitMeasurements,
    ...(overallMetrics ? { metrics: overallMetrics } : {}),
    sourcePages,
    pages: pageMeasurements,
    toolVersions: toolVersions(),
    errors: [...new Set(errors)],
  };

  // Verification facts: explicit inputs are not trusted unless marked verified.
  const edition = input.edition ?? {
    editionId: "",
    language: "",
    languageVerified: false,
    equivalentToTarget: false,
  };
  const editionId = edition.editionId ?? "";
  const targetEditionId = edition.targetEditionId;
  const idMapped =
    !targetEditionId ||
    editionId === targetEditionId ||
    edition.mappingVerified === true;
  const editionEquivalent =
    Boolean(editionId) && edition.equivalentToTarget === true && idMapped;
  const editionContradiction =
    edition.contradiction === true ||
    (edition.equivalentToTarget === false &&
      Boolean(editionId) &&
      Boolean(targetEditionId) &&
      editionId !== targetEditionId);
  const editionReason = !editionId
    ? "edition id missing"
    : editionContradiction
      ? "explicit distinct edition contradiction"
      : edition.equivalentToTarget !== true
        ? "edition equivalence not verified"
        : !idMapped
          ? "distinct edition mapping not verified"
          : undefined;

  const languageValue = (edition.language ?? "").toLowerCase();
  const languageEnglish =
    edition.languageVerified === true &&
    (languageValue === "en" || languageValue.startsWith("en-"));
  const languageContradiction = edition.languageVerified === true && !languageEnglish;
  const languageReason = languageEnglish
    ? undefined
    : languageContradiction
      ? "verified artifact language is not English"
      : "English artifact language not verified (listing tags are claims)";

  const identityVerified = input.identity?.verified === true;
  const identityReason = identityVerified
    ? undefined
    : input.identity?.contradiction === true
      ? "explicit identity contradiction"
      : input.identity?.note ?? "series/run identity not verified";

  const archiveMode = Boolean(input.archive);
  const archiveIntegrityOk =
    !archiveMode || (loaded.archiveOpened === true && loaded.crcVerified === true);
  const allPagesDecoded =
    pageEntries.length > 0 && validPageCount === pageEntries.length && errors.length === 0;
  const hashesRecorded =
    loaded.entries.length > 0 &&
    loaded.entries.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256)) &&
    Boolean(loaded.fileSha256 && /^[0-9a-f]{64}$/i.test(loaded.fileSha256));
  const integrityValid = archiveIntegrityOk && allPagesDecoded && hashesRecorded && errors.length === 0;
  const integrityReason = !archiveIntegrityOk
    ? "archive open/CRC verification failed"
    : !allPagesDecoded
      ? errors.length
        ? errors.slice(0, 3).join("; ")
        : "not every page decoded"
      : !hashesRecorded
        ? "entry/file hashes not recorded"
        : errors.length
          ? errors.slice(0, 3).join("; ")
          : undefined;

  const pagesComplete =
    allPagesDecoded &&
    pageEntries.length > 0 &&
    unitsMatchManifest &&
    countsMatchManifest &&
    logicalCountsMatchManifest;
  const pagesReason = !allPagesDecoded
    ? errors.length
      ? errors.slice(0, 3).join("; ")
      : "not every page decoded"
    : !manifestValid
      ? "verified unit/page manifest missing"
      : !unitsMatchManifest || !countsMatchManifest || !logicalCountsMatchManifest
        ? "physical/logical page count does not match verified unit manifest"
        : undefined;

  const coverageComplete =
    manifestValid &&
    unitsMatchManifest &&
    countsMatchManifest &&
    logicalCountsMatchManifest &&
    unitsPresent.length > 0 &&
    targetUnits.length > 0;
  const coverageReason = !manifestValid
    ? "verified unit/page manifest missing"
    : !unitsMatchManifest
      ? "units do not match requested/manifest coverage"
      : !countsMatchManifest || !logicalCountsMatchManifest
        ? "physical/logical page count does not match verified unit manifest"
        : undefined;

  // Provenance facts.
  const source = input.provenance?.source ?? input.provenance?.provider ?? input.listing?.provider;
  const identifier = input.provenance?.infoHash || input.provenance?.offerId || input.provenance?.requestId;
  const hashPresent = Boolean(
    loaded.fileHashVerified &&
      loaded.fileSha256 &&
      /^[0-9a-f]{64}$/i.test(loaded.fileSha256) &&
      source &&
      identifier &&
      archiveIntegrityOk,
  );
  const provenanceReason = !loaded.fileHashVerified
    ? loaded.fileHashReason ?? "file hash not verified"
    : !loaded.fileSha256
      ? "file SHA-256 missing"
      : !source
        ? "provenance source missing"
        : !identifier
          ? "info hash/offer/request id missing"
          : !archiveIntegrityOk
            ? "archive integrity failed"
            : undefined;

  // Page order: input fact, valid ComicInfo metadata, or archive order (low confidence).
  let pageOrder: MangaQualityVerification["pageOrder"];
  if (input.pageOrder) {
    const orderContradiction =
      input.pageOrder.contradiction === true ||
      (input.pageOrder.verified === false &&
        ((input.pageOrder.method ?? "archive-order") !== "archive-order" ||
          /mismatch|misalign|reorder|insert|delete|conflict/i.test(input.pageOrder.reason ?? "")));
    pageOrder = {
      verified: input.pageOrder.verified === true,
      method: input.pageOrder.method ?? "archive-order",
      ...(input.pageOrder.verified !== true
        ? {
            reason:
              input.pageOrder.reason ??
              (orderContradiction ? "explicit page-order contradiction" : "page order not verified"),
          }
        : input.pageOrder.reason
          ? { reason: input.pageOrder.reason }
          : {}),
    };
  } else if (
    loaded.comicInfoPageCount !== undefined &&
    loaded.comicInfoPageCount === pageEntries.length &&
    pageEntries.length > 0
  ) {
    pageOrder = { verified: true, method: "comicinfo" };
  } else {
    pageOrder = {
      verified: pageEntries.length > 0,
      method: "archive-order",
      reason:
        pageEntries.length > 0
          ? "only archive order available (no verified ComicInfo/page metadata)"
          : "no pages available for order verification",
    };
  }

  let fingerprintAlignment: MangaFingerprintAlignment | undefined;
  if (input.fingerprintReference?.length) {
    const candidateFingerprints: MangaPageFingerprint[] = [];
    for (const unit of unitsPresent) {
      let index = 0;
      for (const page of processed.get(unit) ?? []) {
        for (let i = 0; i < page.pageEquivalents.length; i++) {
          candidateFingerprints.push({
            unit,
            index,
            fingerprint: page.fingerprints[i] ?? new Array(32 * 32).fill(0),
          });
          index++;
        }
      }
    }
    fingerprintAlignment = alignMangaPageFingerprints(
      input.fingerprintReference,
      candidateFingerprints,
      0.9,
    );
    pageOrder = {
      verified: fingerprintAlignment.aligned,
      method: "fingerprint-alignment",
      ...(fingerprintAlignment.aligned
        ? {}
        : { reason: fingerprintAlignment.reasons.join("; ") || "page-fingerprint-mismatch" }),
    };
  }

  const pageOrderVerified =
    pageOrder.verified === true &&
    ["comicinfo", "page-metadata", "fingerprint-alignment", "archive-order"].includes(
      pageOrder.method,
    );
  const pageOrderContradiction =
    (input.pageOrder?.contradiction === true) ||
    (pageOrder.verified === false &&
      (pageOrder.method !== "archive-order" ||
        /mismatch|misalign|reorder|insert|delete|conflict/i.test(pageOrder.reason ?? ""))) ||
    Boolean(fingerprintAlignment && !fingerprintAlignment.aligned);
  const pageContradiction =
    errors.length > 0 ||
    (pageEntries.length > 0 && validPageCount !== pageEntries.length) ||
    (manifestValid && (!countsMatchManifest || !logicalCountsMatchManifest)) ||
    (loaded.suppliedFileShaMismatch === true);
  const integrityContradiction =
    errors.length > 0 ||
    loaded.archiveOpened === false ||
    loaded.suppliedFileShaMismatch === true ||
    (archiveMode && loaded.crcVerified !== true) ||
    (pageEntries.length > 0 && validPageCount !== pageEntries.length);
  const provenanceContradiction =
    loaded.suppliedFileShaMismatch === true ||
    loaded.errors.some((item) => /sha256 mismatch|file-sha-mismatch/i.test(item));
  const gateStates: NonNullable<MangaQualityVerification["gateStates"]> = {
    identity: identityVerified
      ? "pass"
      : input.identity?.contradiction === true
        ? "contradiction"
        : "unknown",
    languageEnglish: languageEnglish
      ? "pass"
      : languageContradiction
        ? "contradiction"
        : "unknown",
    editionEquivalent: editionEquivalent
      ? "pass"
      : editionContradiction
        ? "contradiction"
        : "unknown",
    coverageComplete: coverageComplete
      ? "pass"
      : manifestValid &&
          (!unitsMatchManifest || !countsMatchManifest || !logicalCountsMatchManifest)
        ? "contradiction"
        : "unknown",
    pagesComplete: pagesComplete ? "pass" : pageContradiction ? "contradiction" : "unknown",
    integrityValid: integrityValid
      ? "pass"
      : integrityContradiction
        ? "contradiction"
        : "unknown",
    pageOrderVerified: pageOrderVerified
      ? "pass"
      : pageOrderContradiction
        ? "contradiction"
        : "unknown",
    provenanceHash: hashPresent ? "pass" : provenanceContradiction ? "contradiction" : "unknown",
  };

  const verification: MangaQualityVerification = {
    identity: {
      verified: identityVerified,
      ...(identityReason ? { reason: identityReason } : {}),
      ...(input.identity?.series ? { series: input.identity.series } : {}),
      ...(input.identity?.run ? { run: input.identity.run } : {}),
      ...(input.identity?.year !== undefined ? { year: input.identity.year } : {}),
    },
    language: {
      verified: languageEnglish,
      language: edition.language ?? "",
      method: edition.languageVerificationMethod ?? "not-verified",
      ...(languageReason ? { reason: languageReason } : {}),
    },
    edition: {
      equivalent: editionEquivalent,
      editionId,
      ...(targetEditionId ? { targetEditionId } : {}),
      ...(edition.mappingVerified !== undefined ? { mappingVerified: edition.mappingVerified } : {}),
      ...(editionReason ? { reason: editionReason } : {}),
    },
    coverage: {
      complete: coverageComplete,
      targetUnits,
      presentUnits: unitsPresent,
      ...(manifest ? { manifest } : {}),
      ...(coverageReason ? { reason: coverageReason } : {}),
    },
    pages: {
      complete: pagesComplete,
      pageCount: pageEntries.length,
      validPageCount,
      logicalPageCount,
      ...(pagesReason ? { reason: pagesReason } : {}),
    },
    integrity: {
      valid: integrityValid,
      ...(archiveMode ? { archiveOpened: loaded.archiveOpened === true, crcVerified: loaded.crcVerified === true } : {}),
      allPagesDecoded,
      hashesRecorded,
      ...(integrityReason ? { reason: integrityReason } : {}),
    },
    pageOrder,
    provenance: {
      hashPresent,
      ...(loaded.fileSha256 ? { fileSha256: loaded.fileSha256 } : {}),
      ...(source ? { source } : {}),
      ...(input.provenance?.infoHash ? { infoHash: input.provenance.infoHash } : {}),
      ...(input.provenance?.offerId ? { offerId: input.provenance.offerId } : {}),
      ...(input.provenance?.requestId ? { requestId: input.provenance.requestId } : {}),
      ...(input.provenance?.acquiredAt ? { acquiredAt: input.provenance.acquiredAt } : {}),
      ...(provenanceReason ? { reason: provenanceReason } : {}),
    },
    gateStates,
  };

  const evidence: MangaQualityEvidence = {
    ...evidenceBase(input, loaded, claims, targetUnits),
    verification,
    measurement,
    ...(fingerprintAlignment ? { fingerprintAlignment } : {}),
  };

  const assessment = assessMangaQuality(evidence);
  return { assessment, evidence };
}

type ProcessedPage = {
  unit: number;
  pageIndex: number;
  name: string;
  sha256: string;
  bytes: Buffer;
  error?: string;
  pageEquivalents: PageEquivalentGeometry[];
  fingerprints: number[][];
};

// Keep the canonical hash helper referenced in this module for callers/tests that import it here.
export { mangaQualityCanonicalHash };
