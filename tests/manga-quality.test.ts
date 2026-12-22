import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import {
  alignMangaPageFingerprints,
  assessMangaQuality,
  compareMangaListingRanks,
  compareMangaCandidates,
  compareMangaQuality,
  extractMangaClaims,
  MANGA_QUALITY_ADVISORY_FLAGS,
  MANGA_QUALITY_CRITICAL_FLAGS,
  MANGA_QUALITY_CRITERIA,
  MANGA_QUALITY_POLICY,
  mangaQualityCanonicalJson,
  mangaQualityTieBreakKey,
  normalizeMangaPageGeometry,
  rankMangaAssessments,
  rankMangaListing,
  UPGRADE_DELTA,
  type MangaListingInput,
  type MangaQualityAssessment,
  type MangaQualityEvidence,
} from "../packages/core/manga-quality";
import {
  MANGA_QUALITY_LIMITS,
  measureMangaQuality,
  naturalCompareMangaPath,
  parseMangaPageLabelRange,
  selectMangaSamplePageEquivalents,
  type MangaQualityMeasureInput,
  type MangaQualityMeasureResult,
} from "../packages/core/manga-quality-measure";

// ---------------------------------------------------------------------------
// Deterministic in-memory pixel fixtures (no external media, network or DB)
// ---------------------------------------------------------------------------

function sha256(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

type Raster = { data: Buffer; width: number; height: number };

type LineArtOptions = {
  paper?: number;
  ink?: number;
  seed?: number;
  margin?: number;
  thickness?: number;
  strokes?: number;
  minDist?: number;
  tone?: boolean;
  colorPatch?: boolean;
};

function lineArtRaw(width: number, height: number, options: LineArtOptions = {}): Raster {
  const paper = options.paper ?? 242;
  const ink = options.ink ?? 20;
  const data = Buffer.alloc(width * height * 3, paper);
  const rand = rng(options.seed ?? 42);
  const setPx = (x: number, y: number, value: number, color?: [number, number, number]) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    if (xi < 0 || yi < 0 || xi >= width || yi >= height) return;
    const index = (yi * width + xi) * 3;
    if (color) {
      data[index] = color[0];
      data[index + 1] = color[1];
      data[index + 2] = color[2];
    } else {
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
    }
  };
  const line = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    thickness: number,
    value = ink,
    color?: [number, number, number],
  ) => {
    const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2);
    const radius = thickness / 2;
    for (let step = 0; step <= steps; step++) {
      const fraction = step / steps;
      const cx = x1 + (x2 - x1) * fraction;
      const cy = y1 + (y2 - y1) * fraction;
      for (let dy = -Math.ceil(radius); dy <= Math.ceil(radius); dy++) {
        for (let dx = -Math.ceil(radius); dx <= Math.ceil(radius); dx++) {
          if (dx * dx + dy * dy <= radius * radius) setPx(cx + dx, cy + dy, value, color);
        }
      }
    }
  };
  const margin = options.margin ?? Math.round(width * 0.07);
  const x0 = margin;
  const y0 = margin;
  const cw = width - margin * 2;
  const ch = height - margin * 2;
  const strokes = options.strokes ?? Math.round((width * height) / 7500);
  const minDist = options.minDist ?? 32;
  const placed: [number, number][] = [];
  let attempts = 0;
  while (placed.length < strokes && attempts < strokes * 60) {
    attempts++;
    const len = ch * (0.025 + rand() * 0.025);
    const angle = (Math.PI / 4) * (rand() > 0.5 ? 1 : -1) + (rand() - 0.5) * 1.2;
    const x1 = x0 + 10 + rand() * (cw - 20);
    const y1 = y0 + 10 + rand() * Math.max(10, ch - len * 1.6 - 20);
    const x2 = x1 + Math.cos(angle) * len;
    const y2 = y1 + Math.sin(angle) * len * 1.6;
    if (x2 < x0 + 8 || x2 > x0 + cw - 8 || y2 < y0 + 8 || y2 > y0 + ch - 8) continue;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    if (placed.some(([px, py]) => Math.hypot(px - midX, py - midY) < minDist + len * 0.5)) continue;
    placed.push([midX, midY]);
    line(x1, y1, x2, y2, options.thickness ?? 2);
  }
  if (options.tone) {
    const tx = x0 + cw * 0.55;
    const ty = y0 + ch * 0.72;
    for (let y = ty; y < ty + ch * 0.12; y++) {
      for (let x = tx; x < tx + cw * 0.25; x++) {
        const dx = ((x - tx) % 4) - 1.5;
        const dy = ((y - ty) % 4) - 1.5;
        if (dx * dx + dy * dy <= 2.1) setPx(x, y, 70);
      }
    }
  }
  if (options.colorPatch) {
    const px = x0 + cw * 0.5;
    const py = y0 + ch * 0.5;
    for (let y = py; y < py + ch * 0.15; y++) {
      for (let x = px; x < px + cw * 0.25; x++) setPx(x, y, 0, [210, 70, 70]);
    }
  }
  return { data, width, height };
}

/** Supersampled (2x) then linear-downsampled real pixels: anti-aliased without Lanczos ringing. */
async function antialiasedRaw(width: number, height: number, options: LineArtOptions = {}): Promise<Raster> {
  const scale = 2;
  const hi = lineArtRaw(width * scale, height * scale, {
    ...options,
    margin: (options.margin ?? Math.round(width * 0.07)) * scale,
    thickness: (options.thickness ?? 2) * scale,
    minDist: (options.minDist ?? 32) * scale,
    strokes: options.strokes,
  });
  const output = await sharp(hi.data, {
    raw: { width: width * scale, height: height * scale, channels: 3 },
  })
    .resize({ width, height, kernel: "linear" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: output.data, width, height };
}

async function encodeRaster(raster: Raster, format: "png" | "jpeg" | "webp" = "png", options: { quality?: number } = {}) {
  const image = sharp(raster.data, {
    raw: { width: raster.width, height: raster.height, channels: 3 },
  });
  if (format === "png") return image.png().toBuffer();
  if (format === "jpeg") return image.jpeg({ quality: options.quality ?? 85, chromaSubsampling: "4:2:0" }).toBuffer();
  return image.webp({ quality: options.quality ?? 80 }).toBuffer();
}

function makeArchive(pages: Buffer[], withComicInfo = true, names?: string[]) {
  const files: Record<string, Uint8Array> = {};
  pages.forEach((page, index) => {
    files[names?.[index] ?? String(index + 1).padStart(3, "0") + ".png"] = page;
  });
  if (withComicInfo) {
    files["ComicInfo.xml"] = strToU8(
      `<ComicInfo><Series>Kagurabachi</Series><Number>120</Number><Year>2023</Year><LanguageISO>en</LanguageISO><PageCount>${pages.length}</PageCount></ComicInfo>`,
    );
  }
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function inputFor(archive: Buffer, overrides: Partial<MangaQualityMeasureInput> = {}): MangaQualityMeasureInput {
  const manifest = overrides.target
    ? overrides.target.manifest
    : [{ unit: 120, pageCount: 1 }];
  return {
    listing: {
      name: "[Test] Kagurabachi - Chapter 120 [English]",
      provider: "synthetic",
      id: "kagurabachi-120",
    },
    archive: { bytes: archive, unit: 120 },
    edition: {
      editionId: "viz:en:120",
      targetEditionId: "viz:en:120",
      language: "en",
      languageVerified: true,
      languageVerificationMethod: "publisher-edition-metadata",
      equivalentToTarget: true,
    },
    identity: { verified: true, series: "Kagurabachi", run: "2023", year: 2023 },
    target: { units: [120], ...(manifest ? { manifest } : {}), ...overrides.target },
    provenance: {
      provider: "synthetic",
      source: "synthetic",
      infoHash: "abc123",
      requestId: "req-1",
    },
    ...overrides,
    ...(overrides.target
      ? {
          target: {
            units: overrides.target.units ?? [120],
            ...(manifest ? { manifest } : {}),
          },
        }
      : {}),
  };
}

const memo = new Map<string, Promise<unknown>>();
function cached<T>(key: string, factory: () => Promise<T>): Promise<T> {
  let pending = memo.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = factory();
    memo.set(key, pending);
  }
  return pending;
}

async function measureArchive(archive: Buffer, overrides: Partial<MangaQualityMeasureInput> = {}) {
  return measureMangaQuality(inputFor(archive, overrides));
}

function cleanArt() {
  return cached("clean-art", () =>
    antialiasedRaw(1400, 2100, { thickness: 2, strokes: 400, minDist: 64, seed: 42 }),
  );
}

function cleanResult() {
  return cached("clean-result", async () => {
    const art = await cleanArt();
    const png = await encodeRaster(art);
    const result = await measureArchive(makeArchive([png]));
    return { ...result, png };
  });
}

function jpegResult(quality: number) {
  return cached("jpeg-" + quality, async () => {
    const art = await cleanArt();
    const jpeg = await encodeRaster(art, "jpeg", { quality });
    return { ...(await measureArchive(makeArchive([jpeg]))), jpeg };
  });
}

function downscaledCleanResult(width: number) {
  return cached("downscaled-" + width, async () => {
    const art = await cleanArt();
    const height = Math.round(width * 1.5);
    const raw = await sharp(art.data, {
      raw: { width: art.width, height: art.height, channels: 3 },
    })
      .resize({ width, height, kernel: "linear" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const png = await encodeRaster({ data: raw.data, width, height });
    return measureArchive(makeArchive([png]));
  });
}

function upscaleResult() {
  return cached("upscale", async () => {
    const low = await antialiasedRaw(700, 1050, {
      thickness: 4,
      strokes: 160,
      minDist: 28,
      seed: 321,
    });
    const raw = await sharp(low.data, {
      raw: { width: 700, height: 1050, channels: 3 },
    })
      .resize({ width: 1400, height: 2100, kernel: "linear" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const png = await encodeRaster({ data: raw.data, width: 1400, height: 2100 });
    return measureArchive(makeArchive([png]));
  });
}

function haloRaw(withHalo: boolean): Raster {
  const width = 1400;
  const height = 2100;
  const paper = 220;
  const ink = 40;
  const data = Buffer.alloc(width * height * 3, paper);
  const rand = rng(99);
  const setPx = (x: number, y: number, value: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    if (xi < 0 || yi < 0 || xi >= width || yi >= height) return;
    const index = (yi * width + xi) * 3;
    data[index] = value;
    data[index + 1] = value;
    data[index + 2] = value;
  };
  const line = (x1: number, y1: number, x2: number, y2: number, thickness: number, value: number) => {
    const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2);
    const radius = thickness / 2;
    for (let step = 0; step <= steps; step++) {
      const fraction = step / steps;
      const cx = x1 + (x2 - x1) * fraction;
      const cy = y1 + (y2 - y1) * fraction;
      for (let dy = -Math.ceil(radius); dy <= Math.ceil(radius); dy++) {
        for (let dx = -Math.ceil(radius); dx <= Math.ceil(radius); dx++) {
          if (dx * dx + dy * dy <= radius * radius) setPx(cx + dx, cy + dy, value);
        }
      }
    }
  };
  const margin = Math.round(width * 0.07);
  const x0 = margin;
  const y0 = margin;
  const cw = width - margin * 2;
  const ch = height - margin * 2;
  const placed: [number, number][] = [];
  let attempts = 0;
  while (placed.length < 300 && attempts < 24000) {
    attempts++;
    const len = ch * (0.025 + rand() * 0.025);
    const angle = (Math.PI / 4) * (rand() > 0.5 ? 1 : -1) + (rand() - 0.5) * 1.2;
    const x1 = x0 + 10 + rand() * (cw - 20);
    const y1 = y0 + 10 + rand() * Math.max(10, ch - len * 1.6 - 20);
    const x2 = x1 + Math.cos(angle) * len;
    const y2 = y1 + Math.sin(angle) * len * 1.6;
    if (x2 < x0 + 8 || x2 > x0 + cw - 8 || y2 < y0 + 8 || y2 > y0 + ch - 8) continue;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    if (placed.some(([px, py]) => Math.hypot(px - midX, py - midY) < 50 + len * 0.5)) continue;
    placed.push([midX, midY]);
    if (withHalo) line(x1, y1, x2, y2, 16, 255);
    line(x1, y1, x2, y2, 8, ink);
  }
  return { data, width, height };
}

function haloResult(withHalo: boolean) {
  return cached("halo-" + withHalo, async () => {
    const raw = haloRaw(withHalo);
    const png = await encodeRaster(raw);
    return { ...(await measureArchive(makeArchive([png]))), png };
  });
}

function denoiseResult() {
  return cached("denoise-gradient", async () => {
    const art = await cleanArt();
    const data = Buffer.from(art.data);
    for (let y = 300; y < 1100; y++) {
      for (let x = 200; x < 900; x++) {
        const value = Math.round(120 + ((x - 200) / 700) * 60 + ((y - 300) / 800) * 30);
        const index = (y * art.width + x) * 3;
        data[index] = value;
        data[index + 1] = value;
        data[index + 2] = value;
      }
    }
    const png = await encodeRaster({ data, width: art.width, height: art.height });
    return { ...(await measureArchive(makeArchive([png]))), png };
  });
}

function clipResult() {
  return cached("clipping", async () => {
    const width = 800;
    const height = 1200;
    const data = Buffer.alloc(width * height * 3, 255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if ((x + y) % 97 < 4 || (x - y + 5000) % 113 < 4) {
          const index = (y * width + x) * 3;
          data[index] = 200;
          data[index + 1] = 200;
          data[index + 2] = 200;
        }
      }
    }
    const png = await encodeRaster({ data, width, height });
    return { ...(await measureArchive(makeArchive([png]))), png };
  });
}

function spreadPageRaw(width: number, height: number): Raster {
  const paper = 242;
  const data = Buffer.alloc(width * height * 3, paper);
  const margin = 60;
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const index = (y * width + x) * 3;
      const value = 128 + ((x + y) % 16);
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
    }
  }
  return { data, width, height };
}

function spreadResult() {
  return cached("spread", async () => {
    const page = spreadPageRaw(700, 1000);
    const pagePng = await encodeRaster(page);
    const spread = await sharp({
      create: { width: 1520, height: 1100, channels: 3, background: { r: 242, g: 242, b: 242 } },
    })
      .composite([
        { input: pagePng, left: 40, top: 50 },
        { input: pagePng, left: 780, top: 50 },
      ])
      .png()
      .toBuffer();
    const single = await sharp({
      create: { width: 800, height: 1100, channels: 3, background: { r: 242, g: 242, b: 242 } },
    })
      .composite([{ input: pagePng, left: 50, top: 50 }])
      .png()
      .toBuffer();
    const landscapePng = await encodeRaster(spreadPageRaw(1400, 700));
    return {
      spread: await measureArchive(makeArchive([spread])),
      single: await measureArchive(makeArchive([single])),
      landscape: await measureArchive(makeArchive([landscapePng])),
    };
  });
}

async function tinyRasterPage(seed = 1, withGutter = false): Promise<Buffer> {
  const width = withGutter ? 640 : 180;
  const height = withGutter ? 400 : 540;
  const raw = lineArtRaw(width, height, {
    margin: withGutter ? 30 : 40,
    thickness: 3,
    strokes: withGutter ? 60 : 12,
    minDist: withGutter ? 10 : 20,
    seed,
  });
  return encodeRaster(raw);
}

function tinyResult() {
  return cached("tiny", async () => {
    const page = await tinyRasterPage(7);
    return measureArchive(makeArchive([page]));
  });
}

function sampleResult() {
  return cached("sample-clean", async () => {
    const { png } = await cleanResult();
    return measureArchive(makeArchive([png]), { scope: "sample" });
  });
}

function midContrastFixture() {
  return cached("midcontrast-fixture", async () => {
    const width = 120;
    const height = 180;
    const blank = await sharp({
      create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();
    const gradient = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = Math.round(70 + (x / (width - 1)) * 110 + (y / (height - 1)) * 20);
        const index = (y * width + x) * 3;
        gradient[index] = value;
        gradient[index + 1] = value;
        gradient[index + 2] = value;
      }
    }
    const gradientPng = await encodeRaster({ data: gradient, width, height });
    const mixed = await measureArchive(makeArchive([blank, gradientPng]), {
      target: { units: [120], manifest: [{ unit: 120, pageCount: 2 }] },
    });
    const allBlank = await measureArchive(makeArchive([blank]));
    return { mixed, allBlank };
  });
}

function fullBleedSpreadFixture() {
  return cached("fullbleed-spread", async () => {
    const width = 300;
    const height = 200;
    const data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = (x * 7 + y * 11) % 2 === 0 ? 35 : 215;
        const index = (y * width + x) * 3;
        data[index] = value;
        data[index + 1] = value;
        data[index + 2] = value;
      }
    }
    const png = await encodeRaster({ data, width, height });
    const labelArchive = makeArchive([png], true, ["p002-003.png"]);
    const pageResult = await measureArchive(labelArchive, {
      target: {
        units: [120],
        manifest: [{ unit: 120, pageCount: 1, logicalPageCount: 2 }],
      },
    });
    const verifiedOverride = await measureMangaQuality({
      listing: {
        name: "[Test] Kagurabachi - Chapter 120 [English]",
        provider: "synthetic",
        id: "kagurabachi-120",
      },
      pages: [{ unit: 120, name: "page.png", bytes: png, logicalPages: 2 }],
      fileSha256: "d".repeat(64),
      edition: {
        editionId: "viz:en:120",
        targetEditionId: "viz:en:120",
        language: "en",
        languageVerified: true,
        equivalentToTarget: true,
      },
      identity: { verified: true, series: "Kagurabachi", year: 2023 },
      target: {
        units: [120],
        manifest: [{ unit: 120, pageCount: 1, logicalPageCount: 2 }],
      },
      pageOrder: { verified: true, method: "page-metadata" },
      provenance: { provider: "synthetic", source: "synthetic", offerId: "offer-1" },
    });
    return { png, labelArchive, labelResult: pageResult, verifiedOverride };
  });
}

function archiveOrderResult() {
  return cached("archive-order-clean", async () => {
    const { png } = await cleanResult();
    const archive = makeArchive([png], false);
    return measureArchive(archive, {
      pageOrder: undefined,
    });
  });
}

function criterion(assessment: MangaQualityAssessment, name: string) {
  return assessment.criteria?.find((item) => item.name === name)?.value;
}

// ---------------------------------------------------------------------------
// 1. Claims and claim-only preselection (Kagurabachi-style fixtures)
// ---------------------------------------------------------------------------

const kagurabachiListings = [
  "[Vitreous] Kagurabachi - Chapter 120 [English]",
  "[TitanScans] Kagurabachi - Chapter 101 [English]",
  "[Viz Media] Kagurabachi - Ch. 100 [English] [Digital]",
  "[ScanGroup] Kagurabachi - Chapter 98 v2 [English]",
  "[ScanGroup] Kagurabachi - Chapter 098 [English]",
  "[ScanGroup] Kagurabachi - Chapter 097-099 [English]",
  "[ScanGroup] Kagurabachi v03 [English]",
  "[ScanGroup] Kagurabachi v04 (Chapters 20-30) [English]",
  "[ScanGroup] Kagurabachi - Chapters 001-050 [English]",
  "[ScanGroup] Kagurabachi [Batch] Chapters 1-50 [English]",
  "[Spanish] Kagurabachi - Chapter 95 [English]",
  "[ScanGroup] Kagurabachi - Chapter 95 [Spanish]",
  "[RAW] Kagurabachi - Chapter 94 [English]",
  "[ScanGroup] Kagurabachi - Chapter 94 [RAW]",
];

function listing(name: string, provider = "nyaa"): MangaListingInput {
  return { name, provider, id: "listing-" + sha256(name).slice(0, 8) };
}

test("claims: v2 after a chapter is a revision never a volume; tags never produce a measured score", () => {
  const v2 = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 98 v2 [English]"));
  assert.equal(v2.volume, false);
  assert.deepEqual(v2.volumeNumbers, []);
  assert.deepEqual(v2.volumeRanges, []);
  assert.deepEqual(v2.revisions, [2]);
  assert.deepEqual(v2.chapterNumbers, [98]);
  assert.deepEqual(v2.claimedUnits, [98]);
  assert.equal(v2.measured, false);
  assert.equal(v2.score, undefined);

  const v2Attached = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 85v2 [English]"));
  assert.equal(v2Attached.volume, false);
  assert.deepEqual(v2Attached.revisions, [2]);
  assert.deepEqual(v2Attached.claimedUnits, [85]);

  const plain = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 098 [English]"));
  assert.equal(plain.volume, false);
  assert.deepEqual(plain.claimedUnits, [98]);

  const digital = extractMangaClaims(
    listing("[Viz Media] Kagurabachi - Ch. 100 [English] [Digital]"),
  );
  assert.equal(digital.digital, true);
  assert.equal(digital.volume, false);
  assert.deepEqual(digital.claimedUnits, [100]);
  assert.equal(digital.score, undefined);
  assert.ok(digital.reasons.some((reason) => reason.includes("digital tag")));

  const v03 = extractMangaClaims(listing("[ScanGroup] Kagurabachi v03 [English]"));
  assert.equal(v03.volume, true);
  assert.deepEqual(v03.volumeNumbers, [3]);
  assert.deepEqual(v03.claimedUnits, []);
  const v04 = extractMangaClaims(listing("[ScanGroup] Kagurabachi v04 (Chapters 20-30) [English]"));
  assert.equal(v04.volume, true);
  assert.deepEqual(v04.volumeNumbers, [4]);
  assert.deepEqual(v04.chapterRanges, [{ first: 20, last: 30 }]);
  assert.equal(v04.claimedUnits.length, 11);

  const range = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 097-099 [English]"));
  assert.deepEqual(range.claimedUnits, [97, 98, 99]);
  assert.deepEqual(range.chapterRanges, [{ first: 97, last: 99 }]);

  const batch = extractMangaClaims(listing("[ScanGroup] Kagurabachi [Batch] Chapters 1-50 [English]"));
  const plainRange = extractMangaClaims(
    listing("[ScanGroup] Kagurabachi - Chapters 001-050 [English]"),
  );
  assert.equal(batch.batch, true);
  assert.equal(plainRange.batch, false);
  assert.deepEqual(batch.claimedUnits, plainRange.claimedUnits);
  assert.equal(batch.measured, false);
  assert.equal(plainRange.measured, false);
});

test("claims: language conflicts, non-English, specials and provenance-text warnings are surfaced", () => {
  const conflict = extractMangaClaims(
    listing("[Spanish] Kagurabachi - Chapter 95 [English]"),
  );
  assert.equal(conflict.language, "conflict");
  assert.ok(conflict.warnings.includes("conflicting-language-tags"));

  const spanish = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 95 [Spanish]"));
  assert.equal(spanish.language, "non-english");

  const rawConflict = extractMangaClaims(
    listing("[RAW] Kagurabachi - Chapter 94 [English]"),
  );
  assert.equal(rawConflict.language, "conflict");
  assert.equal(rawConflict.raw, true);

  const rawOnly = extractMangaClaims(listing("[ScanGroup] Kagurabachi - Chapter 94 [RAW]"));
  assert.equal(rawOnly.language, "non-english");

  const special = extractMangaClaims(
    listing("[ScanGroup] Kagurabachi - Chapter 096.5 [English]"),
  );
  assert.deepEqual(special.claimedUnits, [96.5]);
  assert.deepEqual(special.specialUnits, [96.5]);
  assert.ok(special.warnings.includes("special-unit-claim"));

  const provenance = extractMangaClaims(
    listing("[ScanGroup] Kagurabachi - Chapter 90 [English] [AI upscale] [denoised] [lossless]"),
  );
  assert.equal(provenance.aiUpscale, true);
  assert.equal(provenance.denoised, true);
  assert.equal(provenance.lossless, true);
  assert.ok(provenance.warnings.includes("ai-upscale-claim"));
  assert.ok(provenance.warnings.includes("denoised-claim"));
  assert.ok(provenance.warnings.includes("lossless-claim"));
  assert.equal(provenance.score, undefined);
});

test("Kagurabachi-style claim-only preselection: no score, deterministic order, v2 not above 098", () => {
  const ranks = kagurabachiListings.map((name) => rankMangaListing(listing(name)));
  for (const rank of ranks) {
    assert.equal(rank.policy, MANGA_QUALITY_POLICY);
    assert.equal(rank.status, "claim-only");
    assert.equal(rank.evidenceLevel, "claim");
    assert.equal(rank.measured, false);
    assert.equal(rank.score, undefined);
    assert.equal(rank.canAutoUpgrade, false);
  }
  const v2 = rankMangaListing(listing("[ScanGroup] Kagurabachi - Chapter 98 v2 [English]"));
  const plain = rankMangaListing(listing("[ScanGroup] Kagurabachi - Chapter 098 [English]"));
  assert.equal(v2.claims.volume, false);
  assert.equal(v2.claims.digital, false);
  assert.equal(v2.unit, 98);
  assert.equal(plain.unit, 98);
  assert.equal(v2.disposition, "eligible-claim");
  assert.equal(plain.disposition, "eligible-claim");
  // Equal claim-only candidates are ordered only by canonical listing key, independent of input order.
  const forward = [v2, plain].sort(compareMangaListingRanks).map((item) => item.attemptHash);
  const reverse = [plain, v2].sort(compareMangaListingRanks).map((item) => item.attemptHash);
  assert.deepEqual(forward, reverse);
  assert.notEqual(v2.attemptHash, plain.attemptHash);

  const digital = rankMangaListing(
    listing("[Viz Media] Kagurabachi - Ch. 100 [English] [Digital]"),
  );
  assert.equal(digital.claims.digital, true);
  assert.equal(digital.score, undefined);
  assert.equal(digital.claims.volume, false);

  const volumeOnly = rankMangaListing(listing("[ScanGroup] Kagurabachi v03 [English]"), {
    requestedUnits: [120],
  });
  assert.equal(volumeOnly.disposition, "review");
  assert.ok(volumeOnly.reasons.some((reason) => reason.includes("claimed units unknown")));

  const range = rankMangaListing(
    listing("[ScanGroup] Kagurabachi - Chapter 097-099 [English]"),
    { requestedUnits: [98] },
  );
  assert.equal(range.disposition, "eligible-claim");
  assert.ok(range.reasons.some((reason) => reason.includes("additional units")));

  const conflicting = rankMangaListing(listing("[Spanish] Kagurabachi - Chapter 95 [English]"));
  assert.equal(conflicting.disposition, "review");
  const nonEnglish = rankMangaListing(listing("[ScanGroup] Kagurabachi - Chapter 95 [Spanish]"));
  assert.equal(nonEnglish.disposition, "reject");

  const nearMisses: [string, string][] = [
    ["[ScanGroup] Kagurabachi: Samurai Curse - Chapter 1 [English]", "reject"],
    ["[ScanGroup] Kagurabachi Gaiden - Chapter 1 [English]", "reject"],
    ["[ScanGroup] Other Manga - Chapter 50 [English]", "reject"],
    ["[ScanGroup] Kagurabachi (2020) - Chapter 88 [English]", "reject"],
    ["[ScanGroup] Kagurabachi - Chapter 0 [English]", "review"],
    ["[ScanGroup] Kagurabachi - Chapter 096.5 [English]", "review"],
  ];
  for (const [name, disposition] of nearMisses) {
    const rank = rankMangaListing(listing(name), {
      targetSeries: "Kagurabachi",
      targetAliases: ["カグラバチ"],
      targetYear: 2023,
    });
    assert.equal(rank.disposition, disposition, name);
    assert.equal(rank.score, undefined);
  }
  const runMatch = rankMangaListing(listing("[ScanGroup] Kagurabachi (2023) - Chapter 87 [English]"), {
    targetSeries: "Kagurabachi",
    targetYear: 2023,
    requestedUnits: [87],
  });
  assert.equal(runMatch.disposition, "eligible-claim");
  assert.equal(runMatch.unit, 87);

  const claimAssessment = assessMangaQuality({
    policy: MANGA_QUALITY_POLICY,
    targetUnits: [120],
    entries: [],
    verification: {} as MangaQualityEvidence["verification"],
    provenance: {},
    claims: extractMangaClaims(listing("[Viz Media] Kagurabachi - Ch. 120 [Digital]")),
  });
  assert.equal(claimAssessment.status, "claim-only");
  assert.equal(claimAssessment.confidence, "claim");
  assert.equal(claimAssessment.score, undefined);
  assert.equal(claimAssessment.failedGates.length, 0);
});

test("claims: real Nyaa filename parses series/unit, separates publication year from series year, and honors language/category conflicts", () => {
  const real: MangaListingInput = {
    name: "Kagurabachi 100 (2025) (Digital) (LuCaZ).cbz",
    provider: "nyaa",
    id: "2106254",
    language: "English",
    category: "Literature - English-translated",
  };
  const claims = extractMangaClaims(real);
  assert.equal(claims.claimedSeries, "Kagurabachi");
  assert.deepEqual(claims.claimedUnits, [100]);
  assert.deepEqual(claims.chapterNumbers, [100]);
  assert.equal(claims.volume, false);
  assert.equal(claims.publicationYear, 2025);
  assert.equal(claims.seriesYear, undefined);
  assert.equal(claims.claimedYear, undefined);
  assert.equal(claims.digital, true);
  assert.equal(claims.language, "english");
  assert.deepEqual(claims.languageTags, ["english"]);
  assert.equal(claims.score, undefined);

  const selected = rankMangaListing(real, {
    targetSeries: "Kagurabachi",
    targetYear: 2023,
    targetPublicationYear: 2025,
    requestedUnits: [100],
  });
  assert.equal(selected.disposition, "eligible-claim");
  assert.equal(selected.unit, 100);
  assert.equal(selected.score, undefined);
  assert.equal(selected.canAutoUpgrade, false);
  const wrongPublication = rankMangaListing(real, {
    targetSeries: "Kagurabachi",
    targetPublicationYear: 2024,
    requestedUnits: [100],
  });
  assert.equal(wrongPublication.disposition, "reject");
  assert.ok(wrongPublication.reasons.some((reason) => reason.includes("publication-year")));

  // Listing language/category conflicts with name or each other route to review.
  const languageConflict = extractMangaClaims({
    ...real,
    language: "Spanish",
    category: "Literature - English-translated",
  });
  assert.equal(languageConflict.language, "conflict");
  assert.ok(languageConflict.warnings.includes("conflicting-language-tags"));
  assert.equal(rankMangaListing({ ...real, language: "Spanish" }).disposition, "review");
  const nameConflict = extractMangaClaims({
    name: "[Spanish] Kagurabachi 100 (2025) (Digital).cbz",
    provider: "nyaa",
    id: "x",
    language: "English",
    category: "Literature - English-translated",
  });
  assert.equal(nameConflict.language, "conflict");
  const nonEnglishCategory = extractMangaClaims({
    ...real,
    language: "",
    category: "Literature - Non-English-translated",
  });
  assert.equal(nonEnglishCategory.language, "non-english");
  const categoryOnly = extractMangaClaims({
    ...real,
    language: "",
    category: "Literature - English-translated",
  });
  assert.equal(categoryOnly.language, "english");

  const seriesYear = extractMangaClaims(listing("[ScanGroup] Kagurabachi (2023) - Chapter 87 [English]"));
  assert.equal(seriesYear.claimedSeries, "Kagurabachi");
  assert.equal(seriesYear.seriesYear, 2023);
  assert.equal(seriesYear.publicationYear, undefined);
  const wrongSeriesYear = rankMangaListing(
    listing("[ScanGroup] Kagurabachi (2020) - Chapter 88 [English]"),
    { targetSeries: "Kagurabachi", targetYear: 2023, requestedUnits: [88] },
  );
  assert.equal(wrongSeriesYear.disposition, "reject");

  const revisions = [
    "[ScanGroup] Kagurabachi - Chapter 98 - v2 [English]",
    "[ScanGroup] Kagurabachi - Chapter 98 (v2) [English]",
    "[ScanGroup] Kagurabachi - v2 Chapter 98 [English]",
    "[ScanGroup] Kagurabachi - (v2) Chapter 98 [English]",
    "[ScanGroup] Kagurabachi - Chapter 98 v2 [English]",
  ];
  for (const name of revisions) {
    const parsed = extractMangaClaims(listing(name));
    assert.equal(parsed.volume, false, name);
    assert.deepEqual(parsed.volumeNumbers, [], name);
    assert.deepEqual(parsed.revisions, [2], name);
    assert.deepEqual(parsed.claimedUnits, [98], name);
    assert.equal(parsed.claimedSeries, "Kagurabachi", name);
  }
  const volume3 = extractMangaClaims(listing("[ScanGroup] Kagurabachi v03 [English]"));
  assert.equal(volume3.volume, true);
  assert.deepEqual(volume3.volumeNumbers, [3]);
  assert.equal(volume3.claimedSeries, "Kagurabachi");
  const volume4 = extractMangaClaims(listing("[ScanGroup] Kagurabachi v04 (Chapters 20-30) [English]"));
  assert.equal(volume4.volume, true);
  assert.deepEqual(volume4.volumeNumbers, [4]);
  assert.deepEqual(volume4.chapterRanges, [{ first: 20, last: 30 }]);
  assert.equal(volume4.claimedSeries, "Kagurabachi");
  const volumeRange = extractMangaClaims(
    listing("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)"),
  );
  assert.equal(volumeRange.claimedSeries, "Kagurabachi");
  assert.equal(volumeRange.volume, true);
  assert.deepEqual(volumeRange.volumeRanges, [{ first: 1, last: 7 }]);
  assert.equal(volumeRange.publicationYear, 2024);
  assert.equal(volumeRange.publicationYearEnd, 2026);
  assert.equal(volumeRange.seriesYear, undefined);
});

// ---------------------------------------------------------------------------
// 2. Real pixel pipeline: clean line art, spreads, clipping, noise/denoise/halo
// ---------------------------------------------------------------------------

test("real pixels: clean line art is measured high-confidence with complete gates and no invented score", async () => {
  const { assessment, evidence } = await cleanResult();
  assert.equal(MANGA_QUALITY_POLICY, "manga-quality/1");
  assert.equal(assessment.status, "measured");
  assert.equal(assessment.evidenceLevel, "measured");
  assert.equal(assessment.confidence, "high");
  assert.deepEqual(assessment.failedGates, []);
  assert.equal(assessment.scope, "full");
  assert.deepEqual(assessment.flags, []);
  assert.ok(typeof assessment.score === "number" && assessment.score > 7000 && assessment.score <= 10000);
  assert.deepEqual(
    assessment.criteria?.map((item) => [item.name, item.weight]),
    MANGA_QUALITY_CRITERIA.map((item) => [item.name, item.weight]),
  );
  assert.equal(assessment.criteria?.reduce((sum, item) => sum + item.weight, 0), 100);
  assert.equal(assessment.tools?.policy, MANGA_QUALITY_POLICY);
  assert.equal(assessment.tools?.decoder, "sharp/libvips");
  assert.equal(evidence.measurement?.validPageCount, 1);
  assert.equal(evidence.measurement?.pageEquivalents, 1);
  assert.equal(evidence.measurement?.selectedPageEquivalents.length, 1);
  assert.equal(evidence.measurement?.pages.length, 1);
  assert.ok(evidence.measurement?.pages[0].fingerprint.length === 1024);
  assert.equal(evidence.measurement?.sourcePages[0].decoded?.format, "png");
  assert.ok((evidence.measurement?.metrics?.hEq ?? 0) > 1000);
  assert.ok(evidence.measurement?.metrics?.acutance && evidence.measurement.metrics.acutance > 0.3);
  assert.equal(evidence.measurement?.metrics?.toneT, 0.1);
  assert.ok(assessment.profileHash && /^[0-9a-f]{64}$/.test(assessment.profileHash));
  assert.equal(evidence.measurement?.pages[0].entryName, "001.png");
  // Evidence contains hashes/metrics/fingerprints only, never page image bytes or data URLs.
  const serial = JSON.stringify(evidence);
  assert.ok(!serial.includes("data:image"));
  assert.ok(!serial.includes(Buffer.from(evidence.measurement?.pages[0].fingerprint ?? []).toString("base64")));
  assert.ok(evidence.entries.every((entry) => !("bytes" in entry) || typeof entry.bytes === "number"));
});

test("real pixels: spread splits into two page-equivalents, trims margins and does not double resolution", async () => {
  const { spread, single, landscape } = await spreadResult();
  assert.equal(spread.assessment.status, "measured");
  assert.equal(evidencePageCount(spread), 2);
  const spreadGeoms = spread.evidence.measurement?.sourcePages[0].pageEquivalents ?? [];
  const singleGeom = single.evidence.measurement?.sourcePages[0].pageEquivalents ?? [];
  assert.equal(spreadGeoms.length, 2);
  assert.equal(singleGeom.length, 1);
  assert.deepEqual(
    spreadGeoms.map((item) => [item.half, item.split]),
    [
      ["left", true],
      ["right", true],
    ],
  );
  assert.ok((spreadGeoms[0].spreadGutterX ?? 0) > 700 && (spreadGeoms[0].spreadGutterX ?? 0) < 850);
  for (const geom of spreadGeoms) {
    assert.equal(geom.trimmed, true);
    assert.deepEqual(geom.touchedOriginalSides, []);
    assert.equal(geom.hEq, singleGeom[0].hEq);
    assert.equal(geom.area, singleGeom[0].area);
    assert.ok(geom.box.width < 700);
  }
  assert.equal(singleGeom[0].half, "full");
  assert.equal(singleGeom[0].trimmed, true);
  assert.equal(singleGeom[0].hEq, 880);
  assert.equal(singleGeom[0].area, 580 * 880);
  assert.equal(
    spread.assessment.metrics?.hEq,
    single.assessment.metrics?.hEq,
    "per-page-equivalent hEq must not use the doubled spread width",
  );
  const spreadPages = spread.evidence.measurement?.pages ?? [];
  const singlePage = single.evidence.measurement?.pages?.[0];
  assert.equal(spreadPages.length, 2);
  for (const page of spreadPages) {
    assert.equal(page.normalized.height, 1600);
    assert.ok(page.normalized.width <= (singlePage?.normalized.width ?? 0) * 1.1);
  }
  // Landscape single page without a paper gutter stays one page-equivalent.
  const landscapeGeom = landscape.evidence.measurement?.sourcePages[0].pageEquivalents ?? [];
  assert.equal(landscapeGeom.length, 1);
  assert.equal(landscapeGeom[0].half, "full");
  assert.equal(landscapeGeom[0].split, false);
  assert.equal(evidencePageCount(landscape), 1);
  assert.equal(spread.evidence.measurement?.physicalEntryCount, 1);
  assert.equal(spread.evidence.measurement?.logicalPageCount, 2);
  assert.equal(spread.evidence.measurement?.fullBleedSpreadEntries, 0);
  assert.equal(spread.evidence.measurement?.sourcePages[0].spreadStatus, "gutter-split");

  // Pure geometry API: landscape content with no gutter is never split just for aspect.
  const width = 320;
  const height = 200;
  const luma = new Float32Array(width * height).fill(242);
  for (let y = 20; y < height - 20; y++) {
    for (let x = 20; x < width - 20; x++) luma[y * width + x] = 20 + ((x + y) % 40);
  }
  const pure = normalizeMangaPageGeometry({ width, height, luma, pageIndex: 2 });
  assert.equal(pure.length, 1);
  assert.equal(pure[0].split, false);
  assert.equal(pure[0].sourcePageIndex, 2);
  assert.equal(pure[0].trimmed, true);
  assert.ok(pure[0].hEq < height);
});

function evidencePageCount(result: MangaQualityMeasureResult) {
  return result.evidence.measurement?.pageEquivalents ?? 0;
}

test("real pixels: full-bleed double-page labels or verified logical counts count logical pages without splitting art", async () => {
  assert.deepEqual(parseMangaPageLabelRange("p002-003.png"), { first: 2, last: 3, count: 2 });
  assert.deepEqual(parseMangaPageLabelRange("Kagurabachi - p016-017 [web].png"), {
    first: 16,
    last: 17,
    count: 2,
  });
  assert.equal(parseMangaPageLabelRange("0004.png"), undefined);
  assert.equal(parseMangaPageLabelRange("Kagurabachi (2024-2026).png"), undefined);
  const { labelResult, verifiedOverride } = await fullBleedSpreadFixture();
  for (const [result, evidence, status] of [
    [labelResult, "page-label-range", "label-spread-full-bleed"],
    [verifiedOverride, "verified-override", "verified-spread-full-bleed"],
  ] as const) {
    assert.equal(result.assessment.status, "measured");
    assert.equal(result.assessment.confidence, "medium");
    assert.ok(result.assessment.reasons.some((reason) => reason.includes("full-bleed spread")));
    const measurement = result.evidence.measurement;
    assert.ok(measurement);
    assert.equal(measurement.physicalEntryCount, 1);
    assert.equal(measurement.pageCount, 1);
    assert.equal(measurement.logicalPageCount, 2);
    assert.equal(measurement.fullBleedSpreadEntries, 1);
    assert.equal(measurement.pageEquivalents, 1);
    const source = measurement.sourcePages[0];
    assert.equal(source.pageEquivalents.length, 1);
    assert.equal(source.pageEquivalents[0].split, false);
    assert.equal(source.pageEquivalents[0].aspect > 1.1, true);
    assert.equal(source.logicalPages, 2);
    assert.equal(source.logicalPageEvidence, evidence);
    assert.equal(source.spreadStatus, status);
  }
  assert.equal(compareMangaQuality(undefined, labelResult.assessment).decision, "review");
  // Manifest logical count mismatch is an explicit contradiction on the same real evidence.
  const mismatchEvidence: MangaQualityEvidence = {
    ...labelResult.evidence,
    verification: {
      ...labelResult.evidence.verification,
      coverage: {
        ...labelResult.evidence.verification.coverage,
        complete: false,
        manifest: [{ unit: 120, pageCount: 1, logicalPageCount: 3 }],
        reason: "logical page count mismatch",
      },
      pages: {
        ...labelResult.evidence.verification.pages,
        complete: false,
        reason: "logical page count mismatch",
      },
    },
  };
  const mismatch = assessMangaQuality(mismatchEvidence);
  assert.equal(mismatch.status, "ineligible");
  assert.ok(mismatch.contradictionGates?.includes("coverageComplete"));
  assert.ok(mismatch.contradictionGates?.includes("pagesComplete"));
  assert.equal(compareMangaQuality(undefined, mismatch).decision, "reject");
});

test("real pixels: midContrast sentinel -1 is excluded from aggregation unless all pages are sentinel", async () => {
  const { mixed, allBlank } = await midContrastFixture();
  const mixedPages = mixed.evidence.measurement?.pages ?? [];
  assert.equal(mixedPages.length, 2);
  const blankPage = mixedPages.find((page) => page.entryName === "001.png");
  const gradientPage = mixedPages.find((page) => page.entryName === "002.png");
  assert.equal(blankPage?.metrics.midContrast, -1);
  assert.ok((gradientPage?.metrics.midContrast ?? 0) >= 0);
  assert.equal(
    mixed.evidence.measurement?.metrics?.midContrast,
    gradientPage?.metrics.midContrast,
    "aggregate must use real midContrast values and ignore -1 when real values exist",
  );
  assert.equal(allBlank.evidence.measurement?.metrics?.midContrast, -1);
});

test("real pixels: clipping is flagged on washed white page while line art is not automatically clipped", async () => {
  const clipped = await clipResult();
  const clean = await cleanResult();
  assert.equal(clipped.assessment.status, "measured");
  assert.ok(clipped.assessment.flags.includes("clipping"));
  assert.ok((clipped.assessment.metrics?.whiteClip ?? 0) >= 0.8);
  assert.equal(criterion(clipped.assessment, "range"), 0);
  assert.ok((criterion(clean.assessment, "range") ?? 0) > (criterion(clipped.assessment, "range") ?? 0));
  assert.ok(!clean.assessment.flags.includes("clipping"));
  assert.ok((clean.assessment.metrics?.whiteClip ?? 1) < 0.1);
});

test("real pixels: destructive denoise (smooth midtone patch) gives low T/N, denoise flag and lower score", async () => {
  const clean = await cleanResult();
  const denoised = await denoiseResult();
  assert.equal(denoised.assessment.status, "measured");
  assert.ok(denoised.assessment.flags.includes("denoise-suspect"));
  assert.ok((denoised.assessment.metrics?.noiseN ?? 1) < 1.2);
  assert.ok((denoised.assessment.metrics?.toneT ?? 1) < 0.1);
  assert.ok((criterion(denoised.assessment, "tone") ?? 100) < (criterion(clean.assessment, "tone") ?? 0));
  assert.ok((criterion(denoised.assessment, "clean") ?? 100) < (criterion(clean.assessment, "clean") ?? 0));
  assert.ok((denoised.assessment.score ?? 10000) < (clean.assessment.score ?? 0));
  const comparison = compareMangaQuality(clean.assessment, denoised.assessment);
  assert.equal(comparison.decision, "keep");
  assert.equal(comparison.automatic, false);
  assert.equal(comparison.preservesInstalled, true);
});

test("real pixels: oversharpening halo fixture is flagged, penalized and does not replace installed", async () => {
  const soft = await haloResult(false);
  const sharpened = await haloResult(true);
  assert.equal(soft.assessment.status, "measured");
  assert.equal(sharpened.assessment.status, "measured");
  assert.ok(!soft.assessment.flags.includes("halo"));
  assert.ok(sharpened.assessment.flags.includes("halo"));
  assert.ok((sharpened.assessment.metrics?.haloH ?? 0) >= 0.1);
  assert.ok((criterion(sharpened.assessment, "detail") ?? 100) < (criterion(soft.assessment, "detail") ?? 0));
  assert.ok((criterion(sharpened.assessment, "clean") ?? 100) < (criterion(soft.assessment, "clean") ?? 0));
  assert.ok((sharpened.assessment.score ?? 10000) < (soft.assessment.score ?? 0));
  const comparison = compareMangaQuality(soft.assessment, sharpened.assessment);
  assert.equal(comparison.decision, "keep");
  assert.equal(comparison.automatic, false);
  assert.equal(comparison.preservesInstalled, true);
});

// ---------------------------------------------------------------------------
// 3. Resolution/upscale, compression/container neutrality, upgrade and conflicts
// ---------------------------------------------------------------------------

test("real pixels: native clean scan beats a real 2x resized/upscaled page; upscale is flagged", async () => {
  const native = await cleanResult();
  const upscale = await upscaleResult();
  assert.equal(upscale.assessment.status, "measured");
  assert.ok(upscale.assessment.flags.includes("upscale-suspect"));
  assert.ok((upscale.assessment.metrics?.edgeWidth ?? 0) >= 2.9);
  assert.ok((native.assessment.score ?? 0) > (upscale.assessment.score ?? 10000));
  assert.ok((criterion(native.assessment, "native") ?? 0) > (criterion(upscale.assessment, "native") ?? 0));
  const comparison = compareMangaQuality(native.assessment, upscale.assessment);
  assert.equal(comparison.decision, "keep");
  assert.equal(comparison.automatic, false);
  assert.equal(comparison.preservesInstalled, true);

  // Listing claims cannot displace a measured native profile.
  const claimed = rankMangaListing(
    listing("[Viz Media] Kagurabachi - Chapter 120 [English] [Digital] [v2]"),
  );
  const claimAssessment = assessMangaQuality({
    policy: MANGA_QUALITY_POLICY,
    targetUnits: [120],
    entries: [],
    verification: {} as MangaQualityEvidence["verification"],
    provenance: {},
    claims: claimed.claims,
  });
  const claimedComparison = compareMangaQuality(claimAssessment, upscale.assessment);
  assert.equal(claimedComparison.decision, "review");
  assert.equal(claimedComparison.automatic, false);
});

test("real pixels: low-quality JPEG and the same pixels wrapped in PNG have equal codec penalty (container is not a score)", async () => {
  const clean = await cleanResult();
  const lowJpeg = await jpegResult(12);
  const wrapped = Buffer.from(await sharp(lowJpeg.jpeg).png().toBuffer());
  const wrappedResult = await measureArchive(makeArchive([wrapped]));
  assert.ok(lowJpeg.assessment.flags.includes("compression-artifacts"));
  assert.ok(wrappedResult.assessment.flags.includes("compression-artifacts"));
  assert.equal(criterion(lowJpeg.assessment, "codec"), criterion(wrappedResult.assessment, "codec"));
  assert.equal(lowJpeg.assessment.score, wrappedResult.assessment.score);
  assert.deepEqual(lowJpeg.assessment.metrics, wrappedResult.assessment.metrics);
  assert.ok((criterion(lowJpeg.assessment, "codec") ?? 100) < (criterion(clean.assessment, "codec") ?? 0));
  assert.ok((lowJpeg.assessment.score ?? 10000) < (clean.assessment.score ?? 0));
  assert.equal(lowJpeg.evidence.measurement?.sourcePages[0].decoded?.format, "jpeg");
  assert.equal(wrappedResult.evidence.measurement?.sourcePages[0].decoded?.format, "png");
});

test("real pixels: genuine high-confidence upgrade requires measured gain and no regression; sample/medium is review", async () => {
  const installed = await jpegResult(60);
  const candidate = await cleanResult();
  assert.equal(installed.assessment.status, "measured");
  assert.equal(installed.assessment.confidence, "high");
  assert.equal(candidate.assessment.confidence, "high");
  const gain = (candidate.assessment.score ?? 0) - (installed.assessment.score ?? 0);
  assert.ok(gain >= UPGRADE_DELTA);
  const decision = compareMangaQuality(installed.assessment, candidate.assessment);
  assert.equal(decision.decision, "upgrade");
  assert.equal(decision.automatic, true);
  assert.equal(decision.gain, gain);
  assert.equal(decision.regressions, undefined);
  assert.equal(decision.preservesInstalled, true);
  assert.ok(decision.reasons.some((reason) => reason.includes("staged automatic installation")));

  // Real pixel measurement with sample scope: all pages happen to be selected, still capped at medium.
  const sample = await sampleResult();
  assert.equal(sample.assessment.status, "measured");
  assert.equal(sample.assessment.scope, "sample");
  assert.equal(sample.assessment.confidence, "medium");
  assert.ok(sample.assessment.sample?.seedHash);
  assert.equal(sample.assessment.score, candidate.assessment.score);
  const sampleDecision = compareMangaQuality(installed.assessment, sample.assessment);
  assert.equal(sampleDecision.decision, "review");
  assert.equal(sampleDecision.automatic, false);
  assert.ok(sampleDecision.reasons.some((reason) => reason.includes("candidate confidence medium")));

  // Archive-order-only profile is capped at low confidence and cannot auto-upgrade.
  const archiveOrder = await archiveOrderResult();
  assert.equal(archiveOrder.assessment.confidence, "low");
  assert.equal(archiveOrder.assessment.scope, "full");
  assert.equal(archiveOrder.assessment.score, candidate.assessment.score);
  const archiveDecision = compareMangaQuality(installed.assessment, archiveOrder.assessment);
  assert.equal(archiveDecision.decision, "review");
  assert.equal(archiveDecision.automatic, false);
  assert.ok(archiveDecision.reasons.some((reason) => reason.includes("confidence low")));

  // Install without incumbent only for high-confidence measured candidate.
  const install = compareMangaQuality(undefined, candidate.assessment);
  assert.equal(install.decision, "install");
  assert.equal(install.automatic, true);
  assert.ok(install.reasons.some((reason) => reason.includes("first intake")));
  assert.equal(install.preservesInstalled, true);
  const reviewInstall = compareMangaQuality(undefined, sample.assessment);
  assert.equal(reviewInstall.decision, "review");
  assert.equal(reviewInstall.automatic, false);

  // Authorized first intake is not blocked by missing comparison evidence, but
  // critical flags block automatic install; advisory-only flags stay advisory.
  const halo = await haloResult(true);
  assert.ok(halo.assessment.flags.includes("halo"));
  assert.ok(halo.assessment.criticalFlags?.includes("halo"));
  const blockedInstall = compareMangaQuality(undefined, halo.assessment);
  assert.equal(blockedInstall.decision, "review");
  assert.equal(blockedInstall.automatic, false);
  assert.ok(blockedInstall.reasons.some((reason) => reason.includes("critical flag")));
  const advisoryOnly = {
    ...candidate.assessment,
    flags: ["moire", "crop-risk", "ringing-suspect", "denoise-suspect"],
    criticalFlags: [],
    advisoryFlags: ["crop-risk", "denoise-suspect", "moire", "ringing-suspect"],
  };
  const advisoryInstall = compareMangaQuality(undefined, advisoryOnly);
  assert.equal(advisoryInstall.decision, "install");
  assert.equal(advisoryInstall.automatic, true);
  assert.ok(advisoryInstall.reasons.some((reason) => reason.includes("advisory flags only")));
  assert.ok(!(MANGA_QUALITY_CRITICAL_FLAGS as readonly string[]).includes("moire"));
  assert.ok(MANGA_QUALITY_ADVISORY_FLAGS.includes("moire"));
  assert.ok(MANGA_QUALITY_ADVISORY_FLAGS.includes("crop-risk"));
  assert.ok(MANGA_QUALITY_ADVISORY_FLAGS.includes("ringing-suspect"));
  assert.ok(MANGA_QUALITY_ADVISORY_FLAGS.includes("denoise-suspect"));
});

test("real pixels: conflicting metrics and near-ties block automatic upgrade; tie keeps incumbent", async () => {
  const installed800 = await downscaledCleanResult(800);
  const candidate25 = await jpegResult(25);
  const conflict = compareMangaQuality(installed800.assessment, candidate25.assessment);
  assert.ok((conflict.gain ?? 0) >= UPGRADE_DELTA);
  assert.equal(conflict.decision, "review");
  assert.equal(conflict.automatic, false);
  assert.equal(conflict.preservesInstalled, true);
  assert.ok(conflict.regressions?.some((item) => item.name === "codec" && item.delta <= -12));
  assert.ok(conflict.reasons.some((reason) => reason.includes("conflicting metrics: codec")));

  const installed1000 = await downscaledCleanResult(1000);
  const nearTie = compareMangaQuality(installed1000.assessment, candidate25.assessment);
  assert.ok((nearTie.gain ?? 0) > 0 && (nearTie.gain ?? 0) < UPGRADE_DELTA);
  assert.equal(nearTie.decision, "keep");
  assert.equal(nearTie.automatic, false);
  assert.ok(nearTie.reasons.some((reason) => reason.includes("below UPGRADE_DELTA")));

  // Exact tie: incumbent wins, with no churn.
  const clean = await cleanResult();
  const equal = compareMangaQuality(clean.assessment, clean.assessment);
  assert.equal(equal.decision, "keep");
  assert.equal(equal.gain, 0);
  assert.equal(equal.automatic, false);
});

test("rule: a new critical flag on a real measured candidate routes to review without automatic replacement", async () => {
  const installed = await downscaledCleanResult(800);
  const clean = await cleanResult();
  const forgedFlag: MangaQualityAssessment = {
    ...clean.assessment,
    flags: [...clean.assessment.flags, "clipping"],
  };
  const comparison = compareMangaQuality(installed.assessment, forgedFlag);
  assert.ok((comparison.gain ?? 0) >= UPGRADE_DELTA);
  assert.equal(comparison.decision, "review");
  assert.equal(comparison.automatic, false);
  assert.ok(comparison.reasons.some((reason) => reason.includes("new critical flag")));
});

// ---------------------------------------------------------------------------
// 4. Stable tie-break ordering, canonical keys, policy mismatch, claims baseline
// ---------------------------------------------------------------------------

test("stable tie ordering is independent of input order; canonical key matches policy format", async () => {
  const { png } = await cleanResult();
  const archive = makeArchive([png]);
  const a = await measureArchive(archive, {
    listing: { name: "[A] Kagurabachi - Chapter 120 [English]", provider: "provider-a", id: "same-file" },
  });
  const b = await measureArchive(archive, {
    listing: { name: "[B] Kagurabachi - Chapter 120 [English]", provider: "provider-b", id: "same-file" },
  });
  assert.equal(a.assessment.score, b.assessment.score);
  assert.notEqual(a.assessment.tieBreakHash, b.assessment.tieBreakHash);
  const forward = rankMangaAssessments([a.assessment, b.assessment]).map((item) => item.tieBreakHash);
  const reverse = rankMangaAssessments([b.assessment, a.assessment]).map((item) => item.tieBreakHash);
  assert.deepEqual(forward, reverse);
  assert.equal(forward[0], [a.assessment.tieBreakHash, b.assessment.tieBreakHash].sort()[0]);
  const tie = mangaQualityTieBreakKey({
    provider: "provider-a",
    id: "same-file",
    infoHash: "",
    editionId: "viz:en:120",
    fileSha256: a.evidence.fileSha256,
    units: [120],
  });
  assert.equal(
    tie.key,
    [
      "manga-quality/1",
      "provider-a",
      "same-file",
      "",
      "viz:en:120",
      a.evidence.fileSha256,
      "120",
    ].join("\n"),
  );
  assert.match(tie.hash, /^[0-9a-f]{64}$/);
  assert.ok(compareMangaCandidates(a.assessment, b.assessment) !== 0);

  // Claim-only cannot displace a measured incumbent and cannot be installed automatically.
  const claimAssessment = assessMangaQuality({
    policy: MANGA_QUALITY_POLICY,
    targetUnits: [120],
    entries: [],
    verification: {} as MangaQualityEvidence["verification"],
    provenance: {},
    claims: extractMangaClaims(listing("[Viz Media] Kagurabachi - Chapter 120 [English] [Digital]")),
  });
  const vsClaim = compareMangaQuality(claimAssessment, a.assessment);
  assert.equal(vsClaim.decision, "review");
  assert.equal(vsClaim.automatic, false);
  const claimCandidate = compareMangaQuality(a.assessment, claimAssessment);
  assert.equal(claimCandidate.decision, "review");
  assert.equal(claimCandidate.automatic, false);
  assert.match(claimAssessment.tieBreakKey ?? "", /^manga-quality\/1\n/);
  assert.match(claimAssessment.tieBreakHash ?? "", /^[0-9a-f]{64}$/);
  const claimEvidence = {
    policy: MANGA_QUALITY_POLICY,
    targetUnits: [120],
    entries: [],
    verification: {} as MangaQualityEvidence["verification"],
    provenance: { provider: "nyaa", listingId: "2106254", infoHash: "h1" },
    claims: extractMangaClaims(listing("[Viz Media] Kagurabachi - Chapter 120 [English] [Digital]")),
  } as MangaQualityEvidence;
  const claimOne = assessMangaQuality(claimEvidence);
  const claimTwo = assessMangaQuality({ ...claimEvidence, provenance: { ...claimEvidence.provenance, infoHash: "h2" } });
  const forwardClaims = rankMangaAssessments([claimOne, claimTwo]).map((item) => item.tieBreakHash);
  const reverseClaims = rankMangaAssessments([claimTwo, claimOne]).map((item) => item.tieBreakHash);
  assert.deepEqual(forwardClaims, reverseClaims);
  assert.ok(compareMangaCandidates(claimOne, claimTwo) !== 0);
  // Non-measured assessments without a stored hash still have a canonical deterministic fallback.
  const strippedA = { ...claimOne, tieBreakHash: undefined } as MangaQualityAssessment;
  const strippedB = { ...claimTwo, tieBreakHash: undefined } as MangaQualityAssessment;
  assert.equal(
    compareMangaCandidates(strippedA, strippedB),
    -compareMangaCandidates(strippedB, strippedA),
  );
});

test("policy-version mismatch is never compared", async () => {
  const clean = await cleanResult();
  const mismatch = { ...clean.assessment, policy: "manga-quality/2" } as unknown as MangaQualityAssessment;
  const copied = compareMangaQuality(mismatch, clean.assessment);
  assert.equal(copied.decision, "not-comparable");
  assert.equal(copied.automatic, false);
  assert.ok(copied.reasons.some((reason) => reason.includes("policy-version-mismatch")));
  const reverse = compareMangaQuality(clean.assessment, mismatch);
  assert.equal(reverse.decision, "not-comparable");
});

// ---------------------------------------------------------------------------
// 5. Gates: missing page, corrupt image/CRC, language, edition, coverage, provenance, order
// ---------------------------------------------------------------------------

test("gates: missing page, corrupt image, CRC mismatch, non-English, distinct edition, incomplete coverage and missing provenance are ineligible/reject", async () => {
  const tiny = await tinyResult();
  assert.equal(tiny.assessment.status, "measured");
  const tinyArchive = makeArchive([Buffer.from(await sharp(Buffer.from(await tinyRasterPage(7))).png().toBuffer())]);

  // Missing page vs verified manifest (2 expected, 1 present).
  const missing = await measureArchive(tinyArchive, {
    target: { units: [120], manifest: [{ unit: 120, pageCount: 2 }] },
  });
  assert.equal(missing.assessment.status, "ineligible");
  assert.equal(missing.assessment.score, undefined);
  assert.equal(missing.assessment.confidence, "none");
  assert.ok(missing.assessment.failedGates.includes("coverageComplete"));
  assert.ok(missing.assessment.failedGates.includes("pagesComplete"));
  assert.equal(compareMangaQuality(undefined, missing.assessment).decision, "reject");

  // Corrupt image magic/decode.
  const badArchive = makeArchive([Buffer.from("not an image")]);
  const bad = await measureArchive(badArchive);
  assert.equal(bad.assessment.status, "ineligible");
  assert.equal(bad.assessment.score, undefined);
  assert.ok(bad.assessment.failedGates.includes("integrityValid"));
  assert.ok(bad.assessment.failedGates.includes("pagesComplete"));
  assert.equal(compareMangaQuality(tiny.assessment, bad.assessment).decision, "reject");

  // Archive CRC failure: flip one byte in stored PNG data without changing the zip directory.
  const original = makeArchive([await tinyRasterPage(3)]);
  const corrupted = Buffer.from(original);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngIndex = corrupted.indexOf(pngSig);
  assert.ok(pngIndex > 0);
  corrupted[pngIndex + 24] ^= 0xff;
  const crc = await measureMangaQuality(inputFor(corrupted));
  assert.equal(crc.assessment.status, "ineligible");
  assert.ok(crc.assessment.failedGates.includes("integrityValid"));
  assert.ok(crc.evidence.verification.integrity.crcVerified === false || crc.evidence.measurement?.errors.length);

  // Non-English artifact metadata cannot be accepted as English.
  const nonEnglish = await measureMangaQuality(
    inputFor(tinyArchive, {
      edition: {
        editionId: "viz:es:120",
        targetEditionId: "viz:es:120",
        language: "es",
        languageVerified: true,
        languageVerificationMethod: "publisher-edition-metadata",
        equivalentToTarget: true,
      },
    }),
  );
  assert.equal(nonEnglish.assessment.status, "ineligible");
  assert.ok(nonEnglish.assessment.failedGates.includes("languageEnglish"));
  assert.ok(nonEnglish.assessment.contradictionGates?.includes("languageEnglish"));
  assert.equal(nonEnglish.assessment.score, undefined);

  // Distinct edition (explicit contradiction) rejects; unmapped edition is unknown -> review.
  const distinct = await measureMangaQuality(
    inputFor(tinyArchive, {
      edition: {
        editionId: "omnibus:en:120",
        targetEditionId: "viz:en:120",
        language: "en",
        languageVerified: true,
        equivalentToTarget: false,
      },
    }),
  );
  assert.equal(distinct.assessment.status, "ineligible");
  assert.ok(distinct.assessment.failedGates.includes("editionEquivalent"));
  assert.ok(distinct.assessment.contradictionGates?.includes("editionEquivalent"));
  const unmapped = await measureMangaQuality(
    inputFor(tinyArchive, {
      edition: {
        editionId: "omnibus:en:120",
        targetEditionId: "viz:en:120",
        language: "en",
        languageVerified: true,
        equivalentToTarget: true,
      },
    }),
  );
  assert.equal(unmapped.assessment.status, "unverified");
  assert.ok(unmapped.assessment.failedGates.includes("editionEquivalent"));
  assert.ok(unmapped.assessment.unknownGates?.includes("editionEquivalent"));
  assert.equal(compareMangaQuality(tiny.assessment, unmapped.assessment).decision, "review");

  // Incomplete target coverage (requested 121 missing from archive/manifest) is explicit contradiction.
  const incomplete = await measureMangaQuality(
    inputFor(tinyArchive, {
      target: {
        units: [120, 121],
        manifest: [
          { unit: 120, pageCount: 1 },
          { unit: 121, pageCount: 1 },
        ],
      },
    }),
  );
  assert.equal(incomplete.assessment.status, "ineligible");
  assert.ok(incomplete.assessment.failedGates.includes("coverageComplete"));
  assert.ok(incomplete.assessment.failedGates.includes("pagesComplete"));
  assert.ok(incomplete.assessment.contradictionGates?.includes("coverageComplete"));

  // Missing provenance identifier/hash is unknown/unverified -> review, not reject.
  const noProvenance = await measureMangaQuality(
    inputFor(tinyArchive, {
      provenance: { provider: "synthetic", source: "synthetic" },
    }),
  );
  assert.equal(noProvenance.assessment.status, "unverified");
  assert.ok(noProvenance.assessment.failedGates.includes("provenanceHash"));
  assert.ok(noProvenance.assessment.unknownGates?.includes("provenanceHash"));
  assert.equal(noProvenance.assessment.score, undefined);
  const noProvenanceComparison = compareMangaQuality(tiny.assessment, noProvenance.assessment);
  assert.equal(noProvenanceComparison.decision, "review");
  assert.equal(noProvenanceComparison.automatic, false);

  // Unverified language and missing manifest coverage are unknown -> review.
  const unverifiedLanguage = await measureMangaQuality(
    inputFor(tinyArchive, {
      edition: {
        editionId: "viz:en:120",
        targetEditionId: "viz:en:120",
        language: "en",
        languageVerified: false,
        equivalentToTarget: true,
      },
    }),
  );
  assert.equal(unverifiedLanguage.assessment.status, "unverified");
  assert.ok(unverifiedLanguage.assessment.unknownGates?.includes("languageEnglish"));
  assert.equal(compareMangaQuality(tiny.assessment, unverifiedLanguage.assessment).decision, "review");
  const missingManifest = await measureMangaQuality(
    inputFor(tinyArchive, {
      target: { units: [120] },
    }),
  );
  assert.equal(missingManifest.assessment.status, "unverified");
  assert.ok(missingManifest.assessment.unknownGates?.includes("coverageComplete"));
  assert.ok(missingManifest.assessment.unknownGates?.includes("pagesComplete"));
  assert.equal(compareMangaQuality(tiny.assessment, missingManifest.assessment).decision, "review");

  // Explicitly unverified page order fails gate (reordered contradiction -> reject).
  const badOrder = await measureMangaQuality(
    inputFor(tinyArchive, {
      pageOrder: { verified: false, method: "comicinfo", reason: "reordered pages" },
    }),
  );
  assert.equal(badOrder.assessment.status, "ineligible");
  assert.ok(badOrder.assessment.failedGates.includes("pageOrderVerified"));
  assert.ok(badOrder.assessment.contradictionGates?.includes("pageOrderVerified"));
});

// ---------------------------------------------------------------------------
// 6. Fingerprint alignment, deterministic sampling and reproducibility
// ---------------------------------------------------------------------------

test("page fingerprints align monotonic pages at >=0.90 and reject reorder/insert/delete", async () => {
  const clean = await cleanResult();
  const fingerprint = clean.evidence.measurement?.pages[0].fingerprint ?? [];
  assert.equal(fingerprint.length, 1024);
  const reference = [{ unit: 120, index: 0, fingerprint }];
  const same = alignMangaPageFingerprints(reference, reference, 0.9);
  assert.equal(same.aligned, true);
  assert.equal(same.minCorrelation, 1);

  const other = fingerprint.map((_, index) => (index % 2 === 0 ? 0 : 255));
  const changed = alignMangaPageFingerprints(reference, [{ unit: 120, index: 0, fingerprint: other }], 0.9);
  assert.equal(changed.aligned, false);
  assert.ok(changed.mismatches.length === 1);

  const twoPages = [
    { unit: 120, index: 0, fingerprint },
    { unit: 120, index: 1, fingerprint: other },
  ];
  const swapped = alignMangaPageFingerprints(
    twoPages,
    [
      { ...twoPages[1], index: 0 },
      { ...twoPages[0], index: 1 },
    ],
    0.9,
  );
  assert.equal(swapped.aligned, false);
  const inserted = alignMangaPageFingerprints(
    twoPages,
    [...twoPages, { unit: 120, index: 2, fingerprint }],
    0.9,
  );
  assert.equal(inserted.aligned, false);

  // Real measurement with incumbent fingerprint reference marks fingerprint-aligned order.
  const tiny = await tinyResult();
  const tinyFingerprints = (tiny.evidence.measurement?.pages ?? []).map((page) => ({
    unit: page.unit,
    index: page.index,
    fingerprint: page.fingerprint,
  }));
  const tinyArchive = makeArchive([await tinyRasterPage(7)]);
  const aligned = await measureArchive(tinyArchive, {
    fingerprintReference: tinyFingerprints,
    pageOrder: undefined,
  });
  assert.equal(aligned.assessment.status, "measured");
  assert.equal(aligned.evidence.verification.pageOrder.method, "fingerprint-alignment");
  assert.equal(aligned.evidence.verification.pageOrder.verified, true);
  const misaligned = await measureArchive(tinyArchive, {
    fingerprintReference: tinyFingerprints.map((item) => ({
      ...item,
      fingerprint: item.fingerprint.map((value) => 255 - value),
    })),
  });
  assert.equal(misaligned.assessment.status, "ineligible");
  assert.ok(misaligned.assessment.failedGates.includes("pageOrderVerified"));
});

test("sampling: deterministic first/last plus 24 per chapter with seed hash and minimum size", () => {
  const chapters = Array.from({ length: 60 }, (_, index) => ({
    unit: 120,
    index,
    pageIndex: index,
    pageEquivalentIndex: 0,
    entryName: String(index + 1).padStart(3, "0") + ".png",
  }));
  const first = selectMangaSamplePageEquivalents({
    editionId: "viz:en:120",
    fileSha256: "a".repeat(64),
    chapters,
  });
  const second = selectMangaSamplePageEquivalents({
    editionId: "viz:en:120",
    fileSha256: "a".repeat(64),
    chapters: [...chapters].reverse(),
  });
  assert.equal(first.selected.length, 24);
  assert.equal(first.maxPerChapter, 24);
  assert.equal(first.minRequired, 12);
  assert.equal(first.seedHash, second.seedHash);
  assert.deepEqual(first.selected, second.selected);
  assert.ok(first.selected.some((item) => item.index === 0));
  assert.ok(first.selected.some((item) => item.index === 59));
  assert.deepEqual(
    first.selected.map((item) => item.index),
    [...first.selected.map((item) => item.index)].sort((a, b) => a - b),
  );
  const few = selectMangaSamplePageEquivalents({
    editionId: "viz:en:120",
    fileSha256: "a".repeat(64),
    chapters: chapters.slice(0, 3),
  });
  assert.equal(few.selected.length, 3);
  assert.equal(few.minRequired, 3);
  const twoChapters = selectMangaSamplePageEquivalents({
    editionId: "viz:en:120",
    fileSha256: "a".repeat(64),
    chapters: [
      ...chapters.slice(0, 2).map((item) => ({ ...item, unit: 119, index: item.index })),
      ...chapters.slice(0, 2).map((item) => ({ ...item, unit: 120 })),
    ],
  });
  assert.deepEqual(
    twoChapters.selected.map((item) => [item.unit, item.index]),
    [
      [119, 0],
      [119, 1],
      [120, 0],
      [120, 1],
    ],
  );
});

test("reproducibility: same bytes/tool/policy/sample hash identically; page array order is irrelevant", async () => {
  const clean = await cleanResult();
  const png = clean.png;
  const archive = makeArchive([png]);
  const one = await measureArchive(archive);
  const two = await measureArchive(archive);
  assert.equal(mangaQualityCanonicalJson(one.evidence), mangaQualityCanonicalJson(two.evidence));
  assert.equal(one.assessment.profileHash, two.assessment.profileHash);
  assert.equal(one.assessment.score, two.assessment.score);
  assert.equal(one.assessment.profileHash, clean.assessment.profileHash);

  const pageOne = await tinyRasterPage(11);
  const pageTwo = await tinyRasterPage(12);
  const fileSha = "b".repeat(64);
  const pagesInput = (pages: { unit: number; name: string; bytes: Uint8Array }[]) =>
    measureMangaQuality({
      listing: { name: "[Test] Kagurabachi - Chapter 120 [English]", provider: "synthetic", id: "p" },
      pages,
      fileSha256: fileSha,
      edition: {
        editionId: "viz:en:120",
        targetEditionId: "viz:en:120",
        language: "en",
        languageVerified: true,
        equivalentToTarget: true,
      },
      identity: { verified: true, series: "Kagurabachi", year: 2023 },
      target: { units: [120], manifest: [{ unit: 120, pageCount: 2 }] },
      pageOrder: { verified: true, method: "page-metadata" },
      provenance: { provider: "synthetic", source: "synthetic", offerId: "offer-1" },
    });
  const forward = await pagesInput([
    { unit: 120, name: "001.png", bytes: pageOne },
    { unit: 120, name: "002.png", bytes: pageTwo },
  ]);
  const reversed = await pagesInput([
    { unit: 120, name: "002.png", bytes: pageTwo },
    { unit: 120, name: "001.png", bytes: pageOne },
  ]);
  assert.equal(forward.assessment.status, "measured");
  assert.equal(forward.assessment.confidence, "high");
  assert.equal(
    mangaQualityCanonicalJson(forward.evidence),
    mangaQualityCanonicalJson(reversed.evidence),
  );
  assert.equal(forward.assessment.profileHash, reversed.assessment.profileHash);
  assert.equal(naturalCompareMangaPath("Chapter 2/010.png", "Chapter 2/9.png") > 0, true);
  assert.equal(naturalCompareMangaPath("002.png", "010.png") < 0, true);
});

test("bounds: array count/bytes, aspect, normalized pixels and aggregate decoded pixels are bounded", async () => {
  const base = inputFor(Buffer.alloc(0));
  const tooManyPages = await measureMangaQuality({
    ...base,
    archive: undefined,
    fileSha256: "e".repeat(64),
    pages: Array.from({ length: MANGA_QUALITY_LIMITS.maxEntries + 1 }, (_, index) => ({
      unit: 120,
      name: String(index + 1).padStart(4, "0") + ".png",
      bytes: Buffer.from([1]),
    })),
  });
  assert.equal(tooManyPages.assessment.status, "ineligible");
  assert.ok(
    tooManyPages.evidence.measurement?.errors.some((error) => error.includes("entry count limit")),
  );
  assert.equal(tooManyPages.evidence.measurement?.decodedPixels, 0);
  assert.equal(compareMangaQuality(undefined, tooManyPages.assessment).decision, "reject");

  const oversizedPage = await measureMangaQuality({
    ...base,
    archive: undefined,
    fileSha256: "e".repeat(64),
    pages: [
      {
        unit: 120,
        name: "001.png",
        bytes: Buffer.alloc(MANGA_QUALITY_LIMITS.maxEntryBytes + 1, 1),
      },
    ],
  });
  assert.equal(oversizedPage.assessment.status, "ineligible");
  assert.ok(
    oversizedPage.evidence.measurement?.errors.some((error) => error.includes("entry byte limit")),
  );

  await assert.rejects(
    measureMangaQuality(
      inputFor(Buffer.alloc(0), {
        target: {
          units: Array.from({ length: MANGA_QUALITY_LIMITS.maxEntries + 1 }, (_, index) => index + 1),
        },
      }),
    ),
    /MANGA_QUALITY_LIMIT/,
  );
  await assert.rejects(
    measureMangaQuality(
      inputFor(Buffer.alloc(0), {
        target: {
          units: [120],
          manifest: Array.from({ length: MANGA_QUALITY_LIMITS.maxEntries + 1 }, () => ({
            unit: 120,
            pageCount: 1,
          })),
        },
      }),
    ),
    /MANGA_QUALITY_LIMIT/,
  );

  const widePng = await sharp({
    create: { width: 400, height: 10, channels: 3, background: { r: 180, g: 180, b: 180 } },
  })
    .png()
    .toBuffer();
  const aspectRejected = await measureArchive(makeArchive([widePng]));
  assert.equal(aspectRejected.assessment.status, "ineligible");
  assert.ok(aspectRejected.evidence.measurement?.errors.some((error) => error.includes("ASPECT_LIMIT")));

  const normWidth = 1200;
  const normHeight = 100;
  const normRaw = Buffer.alloc(normWidth * normHeight * 3);
  for (let y = 0; y < normHeight; y++) {
    for (let x = 0; x < normWidth; x++) {
      const value = (x * 7 + y * 11) % 2 === 0 ? 35 : 215;
      const index = (y * normWidth + x) * 3;
      normRaw[index] = value;
      normRaw[index + 1] = value;
      normRaw[index + 2] = value;
    }
  }
  const normPng = await encodeRaster({ data: normRaw, width: normWidth, height: normHeight });
  const normalizedRejected = await measureArchive(makeArchive([normPng]));
  assert.equal(normalizedRejected.assessment.status, "ineligible");
  assert.ok(
    normalizedRejected.evidence.measurement?.errors.some((error) =>
      error.includes("NORMALIZED_PIXEL_LIMIT"),
    ),
  );

  const full = await cleanResult();
  const sample = await sampleResult();
  const fullDecoded = full.evidence.measurement?.decodedPixels ?? 0;
  const sampleDecoded = sample.evidence.measurement?.decodedPixels ?? 0;
  assert.ok(fullDecoded > 0);
  assert.ok(sampleDecoded > fullDecoded, "sample mode charges both geometry and metric decode passes");
  assert.ok(sampleDecoded <= MANGA_QUALITY_LIMITS.maxTotalDecodedPixels);
  assert.ok(fullDecoded <= MANGA_QUALITY_LIMITS.maxTotalDecodedPixels);
});

test("sanitized Kagurabachi fixture records claim-only listings and reviewed local read-only findings", () => {
  const raw = readFileSync("tests/fixtures/kagurabachi-quality.json", "utf8");
  const fixture = JSON.parse(raw) as {
    policy: string;
    sanitization: Record<string, boolean>;
    listings: { title: string; provider: string; id: string; infoHash?: string }[];
    localChapter100ArtifactComparison: {
      policy: string;
      authorizedStagedArtifacts: {
        lucaz: { physicalImageEntries: number; logicalPagesFromLabels: number };
        oneR0n: { physicalImageEntries: number; logicalPagesFromLabels: number };
      };
      independentAlignment: { matchedEntries: number; monotonic: boolean; unmatchedOneR0n: unknown[] };
      fullUnmodifiedArchives: {
        lucaz: {
          status: string;
          score: number | null;
          failedGates: string[];
          unknownGates: string[];
          contradictionGates: string[];
          physicalEntryCount: number;
          logicalPageCount: number;
          fullBleedSpreadEntries: number;
        };
        oneR0n: {
          status: string;
          score: number | null;
          extraBlankPageIncludedInMetrics: boolean;
          physicalEntryCount: number;
          logicalPageCount: number;
          fullBleedSpreadEntries: number;
        };
        decision: { installedLuCaZvsCandidateOneR0n: { decision: string; automatic: boolean; preservesInstalled: boolean } };
      };
      chapter120EqualityControl: {
        payloadHashesIdenticalSameOrder: boolean;
        measurementMetricsEqual: boolean;
        pageMetricsEqualIgnoringEntryNames: boolean;
        fingerprintsEqual: boolean;
        rawLogicalPageCounts: number[];
        verifiedOverrideLogicalPageCounts: number[];
        verifiedOverrideMetricsEqual: boolean;
        verifiedOverrideFingerprintsEqual: boolean;
      };
    };
  };
  assert.equal(fixture.policy, MANGA_QUALITY_POLICY);
  assert.equal(fixture.sanitization.noLocalPathsOrPrivateData, true);
  assert.equal(fixture.sanitization.noMediaOrPageContent, true);
  assert.ok(fixture.listings.length >= 3);
  for (const item of fixture.listings) {
    const rank = rankMangaListing({ name: item.title, provider: item.provider, id: item.id, infoHash: item.infoHash });
    assert.equal(rank.status, "claim-only");
    assert.equal(rank.score, undefined);
    assert.equal(rank.canAutoUpgrade, false);
  }
  const section = fixture.localChapter100ArtifactComparison;
  assert.equal(section.policy, MANGA_QUALITY_POLICY);
  assert.equal(section.authorizedStagedArtifacts.lucaz.physicalImageEntries, 17);
  assert.equal(section.authorizedStagedArtifacts.lucaz.logicalPagesFromLabels, 19);
  assert.equal(section.authorizedStagedArtifacts.oneR0n.physicalImageEntries, 18);
  assert.equal(section.authorizedStagedArtifacts.oneR0n.logicalPagesFromLabels, 20);
  assert.equal(section.independentAlignment.matchedEntries, 17);
  assert.equal(section.independentAlignment.monotonic, true);
  assert.equal(section.independentAlignment.unmatchedOneR0n.length, 1);
  assert.equal(section.fullUnmodifiedArchives.lucaz.status, "unverified");
  assert.equal(section.fullUnmodifiedArchives.lucaz.score, null);
  assert.equal(section.fullUnmodifiedArchives.oneR0n.status, "unverified");
  assert.equal(section.fullUnmodifiedArchives.oneR0n.score, null);
  assert.equal(section.fullUnmodifiedArchives.oneR0n.extraBlankPageIncludedInMetrics, true);
  assert.equal(section.fullUnmodifiedArchives.lucaz.physicalEntryCount, 17);
  assert.equal(section.fullUnmodifiedArchives.lucaz.logicalPageCount, 19);
  assert.equal(section.fullUnmodifiedArchives.lucaz.fullBleedSpreadEntries, 2);
  assert.equal(section.fullUnmodifiedArchives.oneR0n.physicalEntryCount, 18);
  assert.equal(section.fullUnmodifiedArchives.oneR0n.logicalPageCount, 20);
  assert.equal(section.fullUnmodifiedArchives.oneR0n.fullBleedSpreadEntries, 2);
  assert.ok(section.fullUnmodifiedArchives.lucaz.failedGates.includes("languageEnglish"));
  assert.ok(section.fullUnmodifiedArchives.lucaz.failedGates.includes("editionEquivalent"));
  assert.ok(section.fullUnmodifiedArchives.lucaz.unknownGates.includes("coverageComplete"));
  assert.equal(section.fullUnmodifiedArchives.lucaz.contradictionGates.length, 0);
  assert.equal(section.fullUnmodifiedArchives.decision.installedLuCaZvsCandidateOneR0n.decision, "review");
  assert.equal(section.fullUnmodifiedArchives.decision.installedLuCaZvsCandidateOneR0n.automatic, false);
  assert.equal(section.fullUnmodifiedArchives.decision.installedLuCaZvsCandidateOneR0n.preservesInstalled, true);
  assert.equal(section.chapter120EqualityControl.payloadHashesIdenticalSameOrder, true);
  assert.equal(section.chapter120EqualityControl.measurementMetricsEqual, true);
  assert.equal(section.chapter120EqualityControl.pageMetricsEqualIgnoringEntryNames, true);
  assert.equal(section.chapter120EqualityControl.fingerprintsEqual, true);
  assert.deepEqual(section.chapter120EqualityControl.rawLogicalPageCounts, [19, 16]);
  assert.deepEqual(section.chapter120EqualityControl.verifiedOverrideLogicalPageCounts, [19, 19]);
  assert.equal(section.chapter120EqualityControl.verifiedOverrideMetricsEqual, true);
  assert.equal(section.chapter120EqualityControl.verifiedOverrideFingerprintsEqual, true);
  assert.ok(!raw.includes("D:\\\\MediaManager"));
  assert.ok(!raw.includes("C:\\\\Users"));
  assert.ok(!raw.includes(".runtime"));
  assert.ok(!raw.includes("data:image"));
});

test("installed preservation: comparison is recommendation only and never mutates input bytes or returns page images", async () => {
  const installed = await jpegResult(60);
  const candidate = await cleanResult();
  const installedBefore = sha256(installed.evidence.fileSha256 + installed.jpeg.toString("base64"));
  const candidateBefore = sha256(candidate.png);
  const decision = compareMangaQuality(installed.assessment, candidate.assessment);
  assert.equal(decision.decision, "upgrade");
  assert.equal(decision.preservesInstalled, true);
  assert.equal(sha256(installed.evidence.fileSha256 + installed.jpeg.toString("base64")), installedBefore);
  assert.equal(sha256(candidate.png), candidateBefore);
  assert.equal(candidate.evidence.measurement?.pages.length, 1);
  assert.equal(
    Object.keys(candidate.evidence.measurement?.pages[0] ?? {}).some((key) => key === "bytes" || key === "buffer"),
    false,
  );
  // Same candidate hash reuses the same canonical profile identity.
  const again = await measureArchive(makeArchive([candidate.png]));
  assert.equal(again.evidence.fileSha256, candidate.evidence.fileSha256);
  assert.equal(again.assessment.profileHash, candidate.assessment.profileHash);
});
