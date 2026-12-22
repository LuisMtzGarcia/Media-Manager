import { createHash } from "node:crypto";

/**
 * Deterministic manga scan quality policy `manga-quality/1`.
 *
 * This module is pure: it never reads/writes files, the database, the network
 * or environment variables. Fresh pixel measurements and hashes are produced
 * by `manga-quality-measure.ts` from authorized in-memory bytes and passed to
 * `assessMangaQuality()`.
 *
 * Provisional-heuristic limitations (all anchors/weights are engineering
 * hypotheses until calibrated on authorized real manga pages):
 * - No-reference metrics cannot prove perceptual quality and can be gamed by
 *   sharpening, hallucinated AI upscaling or destructive contrast stretching.
 * - Edge-width upscale suspicion also catches out-of-focus/anti-aliased scans
 *   and can miss AI upscalers that add sharp edges.
 * - FFT moire can false-positive on hatching/panel lines; tone/denoise can miss
 *   line-art-only pages where T falls back to the neutral 0.10 value.
 * - Clipping thresholds cannot tell legitimate white paper/solid ink from lost
 *   highlights/shadows; crop/bleed detection cannot prove lost art without a
 *   reference.
 * - Sampling can miss a single bad/cropped page and never auto-upgrades.
 * - Page order cannot be proven from pixels alone unless ComicInfo/page
 *   metadata or a verified incumbent fingerprint alignment supports it.
 * - Claims (Digital/v2/v03/lossless/AI upscale/denoise/language tags) are
 *   untrusted listing text: they are never measured quality and never trigger
 *   automatic replacement.
 *
 * Installed files are never deleted, overwritten, renamed or truncated here.
 * Comparison is advisory: `preservesInstalled` is always true and automatic
 * decisions require complete gates + high confidence + gain/no-regression/
 * no-new-critical-flag checks plus existing authorization/storage gates.
 */

export const MANGA_QUALITY_POLICY = "manga-quality/1" as const;

export const MANGA_QUALITY_CRITERIA = [
  { name: "detail", weight: 25 },
  { name: "native", weight: 15 },
  { name: "tone", weight: 15 },
  { name: "clean", weight: 15 },
  { name: "codec", weight: 15 },
  { name: "range", weight: 10 },
  { name: "framing", weight: 5 },
] as const;

export type MangaQualityCriterionName = (typeof MANGA_QUALITY_CRITERIA)[number]["name"];

export const MANGA_QUALITY_CRITICAL_FLAGS = [
  "upscale-suspect",
  "halo",
  "denoise-suspect",
  "moire",
  "compression-artifacts",
  "clipping",
  "crop-risk",
] as const;

export type MangaQualityCriticalFlag = (typeof MANGA_QUALITY_CRITICAL_FLAGS)[number];

export const MANGA_QUALITY_GATE_NAMES = [
  "identity",
  "languageEnglish",
  "editionEquivalent",
  "coverageComplete",
  "pagesComplete",
  "integrityValid",
  "pageOrderVerified",
  "provenanceHash",
] as const;

export type MangaQualityGateName = (typeof MANGA_QUALITY_GATE_NAMES)[number];
export type MangaQualityGates = Record<MangaQualityGateName, boolean>;

export const UPGRADE_DELTA = 300;
export const REGRESSION_MAX = 12;

/** Provisional anchors/constants of `manga-quality/1`, exported for calibration. */
export const MANGA_QUALITY_ANCHORS = {
  acutanceZero: 0.12,
  acutanceFull: 0.48,
  edgeWidthNeutral: 1.8,
  edgeWidthBlurred: 4.0,
  resolutionLow: 720,
  resolutionHigh: 2160,
  toneNeutral: 0.1,
  toneLossSpan: 0.07,
  moireStart: 0.1,
  moireSpan: 0.2,
  noiseStart: 2.5,
  noiseSpan: 12.5,
  denoiseLowNoise: 1.2,
  haloStart: 0.04,
  haloSpan: 0.12,
  blockStart: 0.06,
  blockSpan: 0.14,
  ringingStart: 0.04,
  ringingSpan: 0.12,
  rangeStart: 120,
  rangeSpan: 100,
  midContrastStart: 40,
  midContrastSpan: 100,
  whiteClipStart: 0.55,
  blackClipStart: 0.6,
  cropRiskFlag: 0.5,
  sampleMaxPerChapter: 24,
  sampleMinRequired: 12,
} as const;

export function clamp(value: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, value));
}

export function round4(value: number) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round((value + Number.EPSILON) * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function quantizeMetrics<T extends Record<string, number | boolean>>(metrics: T): T {
  const out: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(metrics)) {
    out[key] = typeof value === "number" ? round4(value) : value;
  }
  return out as T;
}

/** Deterministic linear-interpolated quantile over an already sorted array. */
export function percentile(sorted: readonly number[], p: number) {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const clamped = clamp(p, 0, 1);
  const rank = clamped * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function sortedMedian(values: readonly number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 0.5);
}

export function percentileOf(values: readonly number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, p);
}

function sha256Hex(input: string | Uint8Array) {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw Error("MANGA_QUALITY_NON_FINITE");
      return Object.is(value, -0) ? 0 : value;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item !== undefined) out[key] = canonicalize(item);
  }
  return out;
}

/** Stable JSON with lexicographically sorted object keys (undefined keys omitted). */
export function mangaQualityCanonicalJson(value: unknown) {
  return JSON.stringify(canonicalize(value));
}

export function mangaQualityCanonicalHash(value: unknown) {
  return sha256Hex(mangaQualityCanonicalJson(value));
}

// ---------------------------------------------------------------------------
// Listing claims and claim-only preselection
// ---------------------------------------------------------------------------

export type MangaListingInput = {
  name: string;
  provider: string;
  id?: string;
  ref?: string;
  infoHash?: string;
  issuer?: string;
  uploader?: string;
  language?: string;
  bytes?: number;
  seeders?: number;
  description?: string;
};

export type MangaClaimRange = { first: number; last: number };

export type MangaClaimLanguage = "english" | "non-english" | "conflict" | "unknown";

export type MangaQualityClaimEvidence = {
  policy: typeof MANGA_QUALITY_POLICY;
  evidenceLevel: "claim";
  measured: false;
  score?: undefined;
  name: string;
  provider: string;
  listingId: string;
  claimedSeries?: string;
  claimedYear?: number;
  digital: boolean;
  volume: boolean;
  batch: boolean;
  lossless: boolean;
  aiUpscale: boolean;
  denoised: boolean;
  revisions: number[];
  volumeNumbers: number[];
  volumeRanges: MangaClaimRange[];
  chapterNumbers: number[];
  chapterRanges: MangaClaimRange[];
  claimedUnits: number[];
  specialUnits: number[];
  language: MangaClaimLanguage;
  languageTags: string[];
  raw: boolean;
  englishClaim: boolean;
  warnings: string[];
  reasons: string[];
};

const NON_ENGLISH_TAGS = new Set([
  "spanish",
  "french",
  "german",
  "italian",
  "portuguese",
  "russian",
  "japanese",
  "korean",
  "chinese",
  "thai",
  "vietnamese",
  "indonesian",
  "polish",
  "turkish",
  "arabic",
  "hindi",
  "multi",
  "es",
  "fr",
  "de",
  "it",
  "pt",
  "ru",
  "jp",
  "jpn",
  "kr",
  "kor",
  "cn",
  "zh",
]);

function normalizeSeriesText(value: string) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function listingIdOf(listing: MangaListingInput) {
  return listing.id ?? listing.ref ?? "";
}

function languageTagsOf(name: string) {
  const tags = new Set<string>();
  const groups = name.matchAll(/[\[(]([^\])]{1,120})[\])]/g);
  for (const match of groups) {
    for (const part of match[1].split(/[,;/|]/)) {
      const token = part.trim().toLowerCase();
      if (token === "english" || token === "eng" || token === "en") tags.add("english");
      else if (token === "raw") tags.add("raw");
      else if (NON_ENGLISH_TAGS.has(token)) tags.add(token);
    }
  }
  const standalone = name.match(/\b(english|spanish|french|german|italian|portuguese|russian|raw)\b/gi);
  for (const word of standalone ?? []) {
    const token = word.toLowerCase();
    tags.add(token === "english" ? "english" : token === "raw" ? "raw" : token);
  }
  return [...tags].sort();
}

function parseSeriesAndYear(name: string) {
  const withoutLeadingGroups = name.replace(/^(?:\s*\[[^\]]{1,100}\])+\s*/, "").trim();
  const markers = [
    /\bchapters?\b/i,
    /\bch\.?\s*\d/i,
    /\bc\s*\d/i,
    /\bvol(?:ume)?\.?\s*\d/i,
    /\bv\d{1,3}\b/i,
    /\[batch\]/i,
  ];
  let markerIndex = withoutLeadingGroups.length;
  for (const marker of markers) {
    const match = marker.exec(withoutLeadingGroups);
    if (match && match.index < markerIndex) markerIndex = match.index;
  }
  let head = withoutLeadingGroups.slice(0, markerIndex);
  head = head.replace(/\[[^\]]*\]/g, " ");
  const yearMatch = /\((\d{4})\)/.exec(head);
  const claimedYear = yearMatch ? Number(yearMatch[1]) : undefined;
  if (yearMatch) head = head.slice(0, yearMatch.index) + head.slice(yearMatch.index + yearMatch[0].length);
  head = head
    .replace(/[\s\-–—:]+$/g, "")
    .replace(/^[\s\-–—:]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { claimedSeries: head || undefined, claimedYear };
}

/**
 * Extract only listing-name claims. Never returns a measured score. `v2` after
 * a chapter token is a revision claim, never a volume claim.
 */
export function extractMangaClaims(listing: MangaListingInput): MangaQualityClaimEvidence {
  const originalName = listing.name.normalize("NFKC");
  const name = originalName.replace(/[–—−]/g, "-");
  const reasons: string[] = [];
  const warnings: string[] = [];

  const tags = languageTagsOf(name);
  const englishTag = tags.includes("english");
  const raw = tags.includes("raw");
  const nonEnglishTags = tags.filter((tag) => tag !== "english" && tag !== "raw");
  const hasNonEnglish = raw || nonEnglishTags.length > 0;
  const language: MangaClaimLanguage =
    englishTag && hasNonEnglish ? "conflict" : englishTag ? "english" : hasNonEnglish ? "non-english" : "unknown";
  if (language === "conflict") warnings.push("conflicting-language-tags");
  if (raw) warnings.push("raw-claim");

  const digital = /\bdigital\b/i.test(name);
  const batch = /\[batch\]|\bbatch\b/i.test(name);
  const lossless = /\blossless\b/i.test(name);
  const aiUpscale = /\bai[\s_-]*upscal(?:e|ed|ing)\b|\bai\b[^\]]{0,24}\bupscal/i.test(name);
  const denoised = /\bdenois(?:e|ed|er|ing)\b/i.test(name);
  if (lossless) warnings.push("lossless-claim");
  if (aiUpscale) warnings.push("ai-upscale-claim");
  if (denoised) warnings.push("denoised-claim");

  const chapterNumbers = new Set<number>();
  const chapterRanges: MangaClaimRange[] = [];
  const revisions = new Set<number>();
  const occupied: { start: number; end: number }[] = [];
  const chapterPattern =
    /\b(?:chapters?|ch\.?|c)(?:\s*#?\s*)(\d{1,5}(?:\.\d+)?)(?:\s*(?:-|~|to)\s*(\d{1,5}(?:\.\d+)?))?/gi;
  for (const match of name.matchAll(chapterPattern)) {
    const first = Number(match[1]);
    const last = match[2] !== undefined ? Number(match[2]) : undefined;
    if (!Number.isFinite(first)) continue;
    const start = match.index ?? 0;
    let end = start + match[0].length;
    chapterNumbers.add(first);
    if (last !== undefined && Number.isFinite(last)) {
      chapterNumbers.add(last);
      if (last >= first) chapterRanges.push({ first, last });
    }
    const trailingRevision = /^\s*v(\d{1,3})\b/i.exec(name.slice(end));
    if (trailingRevision) {
      revisions.add(Number(trailingRevision[1]));
      end += trailingRevision[0].length;
      occupied.push({ start: end - trailingRevision[0].length + trailingRevision[0].indexOf("v"), end });
    }
    occupied.push({ start, end: start + match[0].length });
    // Use the tight span around chapter + trailing revision for overlap checks.
    occupied.push({ start, end });
  }

  const overlapsOccupied = (start: number, end: number) =>
    occupied.some((span) => start < span.end && end > span.start);

  const volumeNumbers = new Set<number>();
  const volumeRanges: MangaClaimRange[] = [];
  const addVolume = (first: number, last?: number) => {
    if (!Number.isFinite(first) || first <= 0) return;
    volumeNumbers.add(first);
    if (last !== undefined && Number.isFinite(last) && last >= first && last > first) {
      volumeNumbers.add(last);
      volumeRanges.push({ first, last });
    }
  };
  for (const match of name.matchAll(/\bvol(?:ume)?\.?\s*(\d{1,3})(?:\s*(?:-|~|to)\s*(\d{1,3}))?/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsOccupied(start, end)) continue;
    addVolume(Number(match[1]), match[2] !== undefined ? Number(match[2]) : undefined);
  }
  for (const match of name.matchAll(/\bv(\d{1,3})(?:\s*-\s*v?(\d{1,3}))?\b/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsOccupied(start, end)) continue;
    // A trailing vN immediately after a chapter/cN token is a revision, not a volume.
    if (/\b(?:chapters?|ch\.?|c)\s*#?\s*\d+(?:\.\d+)?\s*$/i.test(name.slice(0, start))) {
      revisions.add(Number(match[1]));
      continue;
    }
    addVolume(Number(match[1]), match[2] !== undefined ? Number(match[2]) : undefined);
  }

  const claimedUnitsSet = new Set<number>();
  for (const unit of chapterNumbers) if (Number.isFinite(unit)) claimedUnitsSet.add(unit);
  for (const range of chapterRanges) {
    if (!Number.isInteger(range.first) || !Number.isInteger(range.last)) {
      warnings.push("fractional-chapter-range-claim");
      continue;
    }
    if (range.last - range.first > 500) {
      warnings.push("chapter-range-too-wide-to-expand");
      continue;
    }
    for (let unit = range.first; unit <= range.last; unit++) claimedUnitsSet.add(unit);
  }
  const claimedUnits = [...claimedUnitsSet].sort((a, b) => a - b);
  const specialUnits = claimedUnits.filter((unit) => unit === 0 || !Number.isInteger(unit));
  if (specialUnits.length) warnings.push("special-unit-claim");

  const { claimedSeries, claimedYear } = parseSeriesAndYear(name);
  const listingId = listingIdOf(listing);
  const volume = volumeNumbers.size > 0 || volumeRanges.length > 0;

  if (digital) reasons.push("digital tag is a listing claim, not measured native detail");
  if (volume) {
    reasons.push(
      "volume tag is a listing claim; volume-to-chapter equivalence requires verified edition mapping",
    );
  }
  if (batch) reasons.push("batch tag is a listing claim, not quality evidence");
  if (lossless) reasons.push("lossless claim is unverified provenance text, not a measured bonus");
  if (aiUpscale) reasons.push("AI upscale claim is unverified provenance text");
  if (denoised) reasons.push("denoised claim is unverified provenance text");
  if (revisions.size) {
    reasons.push("revision tag (for example v2 after a chapter) is not a volume or quality score");
  }
  if (language === "conflict") reasons.push("conflicting language/RAW tags require review");
  else if (language === "non-english") reasons.push("explicit non-English/RAW claim");
  else if (language === "unknown") reasons.push("no English language claim present");
  else reasons.push("English tag is a listing claim pending artifact verification");

  return {
    policy: MANGA_QUALITY_POLICY,
    evidenceLevel: "claim",
    measured: false,
    score: undefined,
    name: originalName,
    provider: listing.provider,
    listingId,
    claimedSeries,
    claimedYear,
    digital,
    volume,
    batch,
    lossless,
    aiUpscale,
    denoised,
    revisions: [...revisions].sort((a, b) => a - b),
    volumeNumbers: [...volumeNumbers].sort((a, b) => a - b),
    volumeRanges,
    chapterNumbers: [...chapterNumbers].sort((a, b) => a - b),
    chapterRanges,
    claimedUnits,
    specialUnits,
    language,
    languageTags: tags,
    raw,
    englishClaim: englishTag,
    warnings: [...new Set(warnings)],
    reasons,
  };
}

export type MangaListingRankOptions = {
  /** Expected chapter units. Claims are only checked for presence, never measured. */
  requestedUnits?: number[];
  targetSeries?: string;
  targetAliases?: string[];
  targetYear?: number;
  /** Defaults to true: this policy preselects English listings. */
  english?: boolean;
};

export type MangaListingRank = {
  policy: typeof MANGA_QUALITY_POLICY;
  status: "claim-only";
  evidenceLevel: "claim";
  measured: false;
  score: undefined;
  canAutoUpgrade: false;
  disposition: "eligible-claim" | "review" | "reject";
  eligibleForAttemptOrdering: boolean;
  claims: MangaQualityClaimEvidence;
  claimedUnits: number[];
  unit?: number;
  canonicalKey: string;
  attemptHash: string;
  orderKey: string;
  reasons: string[];
  warnings: string[];
};

/**
 * Claim-only preselection. Tags such as Digital/v2/v03 never become a measured
 * score; equal claim-only candidates are ordered only by a canonical listing
 * key. `v2` after a chapter is never treated as a volume.
 */
export function rankMangaListing(
  listing: MangaListingInput,
  options: MangaListingRankOptions = {},
): MangaListingRank {
  const claims = extractMangaClaims(listing);
  const reasons = [...claims.reasons];
  const warnings = [...claims.warnings];
  let disposition: MangaListingRank["disposition"] = "eligible-claim";

  if (claims.language === "conflict") {
    disposition = "review";
    reasons.push("conflicting language tags route to verification");
  } else if (claims.language === "non-english") {
    disposition = "reject";
    reasons.push("not an English edition claim");
  } else if (claims.language === "unknown") {
    disposition = "review";
    reasons.push("language not claimed; verify artifact language");
  }

  if (options.targetSeries || options.targetAliases?.length) {
    const targets = [options.targetSeries ?? "", ...(options.targetAliases ?? [])]
      .map(normalizeSeriesText)
      .filter(Boolean);
    if (!claims.claimedSeries) {
      if (disposition === "eligible-claim") disposition = "review";
      reasons.push("series/run identity could not be parsed from listing text");
    } else {
      const series = normalizeSeriesText(claims.claimedSeries);
      if (targets.length && !targets.includes(series)) {
        disposition = "reject";
        reasons.push("series/run mismatch: listing series does not match target");
      }
    }
  }

  if (options.targetYear !== undefined && claims.claimedYear !== undefined) {
    if (claims.claimedYear !== options.targetYear) {
      disposition = "reject";
      reasons.push("run-year mismatch: " + claims.claimedYear + " != " + options.targetYear);
    }
  }

  const requested = [...new Set(options.requestedUnits ?? [])].sort((a, b) => a - b);
  if (requested.length) {
    if (!claims.claimedUnits.length) {
      if (disposition === "eligible-claim") disposition = "review";
      reasons.push("claimed units unknown; manifest verification required after acquisition");
    } else {
      const missing = requested.filter((unit) => !claims.claimedUnits.includes(unit));
      if (missing.length) {
        if (disposition === "eligible-claim") disposition = "review";
        reasons.push("claimed units incomplete: missing " + missing.join(","));
      }
      const extra = claims.claimedUnits.filter((unit) => !requested.includes(unit));
      if (extra.length) reasons.push("listing claims additional units; manifest must verify coverage");
      if (
        !missing.length &&
        claims.specialUnits.length &&
        claims.specialUnits.some((unit) => !requested.includes(unit))
      ) {
        if (disposition === "eligible-claim") disposition = "review";
        reasons.push("special chapter claims require explicit edition mapping");
      }
    }
  } else if (claims.specialUnits.length && disposition === "eligible-claim") {
    disposition = "review";
    reasons.push("special chapter claim requires explicit edition mapping");
  }

  if (claims.volume && !claims.claimedUnits.length) {
    reasons.push("volume-only listing; chapter coverage is unknown until verified mapping");
  }

  const listingId = listingIdOf(listing);
  const canonicalKey = [
    MANGA_QUALITY_POLICY,
    "claim",
    listing.provider,
    listingId,
    listing.infoHash ?? "",
    claims.name,
  ].join("\n");
  const attemptHash = sha256Hex(canonicalKey);
  const priority = disposition === "eligible-claim" ? "0" : disposition === "review" ? "1" : "2";
  const orderKey = priority + ":" + attemptHash;
  const eligibleForAttemptOrdering = disposition === "eligible-claim";
  const unit =
    requested.length === 1
      ? requested[0]
      : claims.claimedUnits.length === 1
        ? claims.claimedUnits[0]
        : undefined;

  return {
    policy: MANGA_QUALITY_POLICY,
    status: "claim-only",
    evidenceLevel: "claim",
    measured: false,
    score: undefined,
    canAutoUpgrade: false,
    disposition,
    eligibleForAttemptOrdering,
    claims,
    claimedUnits: claims.claimedUnits,
    unit,
    canonicalKey,
    attemptHash,
    orderKey,
    reasons,
    warnings,
  };
}

/** Deterministic preselection ordering of claim-only ranks (no quality assertion). */
export function compareMangaListingRanks(a: MangaListingRank, b: MangaListingRank) {
  if (a.orderKey < b.orderKey) return -1;
  if (a.orderKey > b.orderKey) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Page geometry: paper trim and double-page spread splitting
// ---------------------------------------------------------------------------

export type DecodedPageGeometry = {
  width: number;
  height: number;
  /** Row-major luma [0..255], length width*height. */
  luma: ArrayLike<number>;
  /** Optional row-major Cb proxy [0..255], neutral 128. */
  cb?: ArrayLike<number>;
  cr?: ArrayLike<number>;
  pageIndex?: number;
  orientation?: number;
};

export type PageSide = "left" | "right" | "top" | "bottom";

export type PageBox = { x: number; y: number; width: number; height: number };

export type PageEquivalentGeometry = {
  sourcePageIndex: number;
  pageEquivalentIndex: number;
  half: "full" | "left" | "right";
  split: boolean;
  spreadGutterX?: number;
  /** Content box in decoded page coordinates. */
  box: PageBox;
  /** Region before trimming (full page or split half). */
  fullRegion: PageBox;
  contentWidth: number;
  contentHeight: number;
  /** Content height native pixels; same as contentHeight. */
  hEq: number;
  area: number;
  aspect: number;
  trimmed: boolean;
  trimSides: { left: number; top: number; right: number; bottom: number };
  paperLikeBorder: boolean;
  borderUniform: boolean;
  borderLuma: number;
  borderMad: number;
  touchedOriginalSides: PageSide[];
  bleed: boolean;
};

type FrameStats = {
  medianLuma: number;
  mad: number;
  uniform: boolean;
  paperLike: boolean;
  medianCb: number;
  medianCr: number;
  hasChroma: boolean;
};

function readPixel(page: DecodedPageGeometry, x: number, y: number) {
  const i = y * page.width + x;
  return {
    y: Number(page.luma[i]),
    cb: page.cb ? Number(page.cb[i]) : 128,
    cr: page.cr ? Number(page.cr[i]) : 128,
  };
}

function frameStats(page: DecodedPageGeometry, region: PageBox): FrameStats {
  const lumas: number[] = [];
  const cbs: number[] = [];
  const crs: number[] = [];
  const x1 = region.x + region.width;
  const y1 = region.y + region.height;
  for (let y = region.y; y < y1; y++) {
    for (let x = region.x; x < x1; x++) {
      if (x - region.x < 2 || x1 - 1 - x < 2 || y - region.y < 2 || y1 - 1 - y < 2) {
        const p = readPixel(page, x, y);
        lumas.push(p.y);
        if (page.cb) cbs.push(p.cb);
        if (page.cr) crs.push(p.cr);
      }
    }
  }
  const medianLuma = sortedMedian(lumas);
  const deviations = lumas.map((value) => Math.abs(value - medianLuma));
  const mad = sortedMedian(deviations);
  const uniform = mad <= 4;
  const paperLike = uniform && medianLuma >= 200;
  return {
    medianLuma,
    mad,
    uniform,
    paperLike,
    medianCb: cbs.length ? sortedMedian(cbs) : 128,
    medianCr: crs.length ? sortedMedian(crs) : 128,
    hasChroma: cbs.length > 0 || crs.length > 0,
  };
}

function isContentPixel(page: DecodedPageGeometry, x: number, y: number, stats: FrameStats) {
  const i = y * page.width + x;
  if (Math.abs(Number(page.luma[i]) - stats.medianLuma) > 24) return true;
  if (stats.hasChroma) {
    const cb = page.cb ? Number(page.cb[i]) : 128;
    const cr = page.cr ? Number(page.cr[i]) : 128;
    if (Math.abs(cb - stats.medianCb) > 16 || Math.abs(cr - stats.medianCr) > 16) return true;
  }
  return false;
}

type TrimResult = {
  box: PageBox;
  trimmed: boolean;
  trimSides: { left: number; top: number; right: number; bottom: number };
  stats: FrameStats;
};

function trimRegion(page: DecodedPageGeometry, region: PageBox): TrimResult {
  const stats = frameStats(page, region);
  const zeroTrims = { left: 0, top: 0, right: 0, bottom: 0 };
  if (!stats.paperLike) {
    return { box: { ...region }, trimmed: false, trimSides: zeroTrims, stats };
  }
  let minX = region.x + region.width;
  let minY = region.y + region.height;
  let maxX = -1;
  let maxY = -1;
  const x1 = region.x + region.width;
  const y1 = region.y + region.height;
  for (let y = region.y; y < y1; y++) {
    for (let x = region.x; x < x1; x++) {
      if (isContentPixel(page, x, y, stats)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { box: { ...region }, trimmed: false, trimSides: zeroTrims, stats };
  }
  const left = minX - region.x;
  const top = minY - region.y;
  const right = x1 - 1 - maxX;
  const bottom = y1 - 1 - maxY;
  const maxTrimX = 0.2 * region.width;
  const maxTrimY = 0.2 * region.height;
  if (left > maxTrimX || right > maxTrimX || top > maxTrimY || bottom > maxTrimY) {
    return { box: { ...region }, trimmed: false, trimSides: zeroTrims, stats };
  }
  return {
    box: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    trimmed: true,
    trimSides: { left, top, right, bottom },
    stats,
  };
}

type GutterResult = { gutterX: number } | undefined;

function findSpreadGutter(page: DecodedPageGeometry, contentBox: PageBox, stats: FrameStats): GutterResult {
  if (contentBox.width / contentBox.height < 1.1) return undefined;
  if (contentBox.width < 32) return undefined;
  const yStart = contentBox.y + Math.floor(contentBox.height * 0.05);
  const yEnd = Math.max(yStart + 1, contentBox.y + Math.ceil(contentBox.height * 0.95));
  const middleHeight = yEnd - yStart;
  const colCounts = new Array<number>(contentBox.width).fill(0);
  for (let relX = 0; relX < contentBox.width; relX++) {
    const x = contentBox.x + relX;
    let count = 0;
    for (let y = yStart; y < yEnd; y++) {
      if (isContentPixel(page, x, y, stats)) count++;
    }
    colCounts[relX] = count;
  }
  const flankCounts: number[] = [];
  for (let relX = 0; relX < contentBox.width; relX++) {
    const rel = relX / (contentBox.width - 1 || 1);
    if ((rel >= 0.26 && rel <= 0.38) || (rel >= 0.62 && rel <= 0.74)) {
      flankCounts.push(colCounts[relX]);
    }
  }
  if (!flankCounts.length) return undefined;
  const medianFlank = sortedMedian(flankCounts);
  if (medianFlank <= 0) return undefined;
  const searchStart = Math.ceil(contentBox.width * 0.42);
  const searchEnd = Math.floor(contentBox.width * 0.58);
  let best: { relX: number; count: number; distance: number } | undefined;
  for (let relX = searchStart; relX <= searchEnd; relX++) {
    const count = colCounts[relX];
    if (count > 0.05 * middleHeight || count >= 0.25 * medianFlank) continue;
    const leftStart = 0;
    const leftEnd = relX - 1;
    const rightStart = relX + 1;
    const rightEnd = contentBox.width - 1;
    if (leftEnd < leftStart || rightEnd < rightStart) continue;
    let leftContent = 0;
    let rightContent = 0;
    for (let x = leftStart; x <= leftEnd; x++) leftContent += colCounts[x];
    for (let x = rightStart; x <= rightEnd; x++) rightContent += colCounts[x];
    const leftFraction = leftContent / Math.max(1, (leftEnd - leftStart + 1) * middleHeight);
    const rightFraction = rightContent / Math.max(1, (rightEnd - rightStart + 1) * middleHeight);
    if (leftFraction < 0.05 || rightFraction < 0.05) continue;
    const distance = Math.abs(relX - (contentBox.width - 1) / 2);
    if (
      !best ||
      count < best.count ||
      (count === best.count && distance < best.distance) ||
      (count === best.count && distance === best.distance && relX < best.relX)
    ) {
      best = { relX, count, distance };
    }
  }
  if (!best) return undefined;
  return { gutterX: contentBox.x + best.relX };
}

function touchedSides(page: DecodedPageGeometry, box: PageBox): PageSide[] {
  const sides: PageSide[] = [];
  if (box.x === 0) sides.push("left");
  if (box.x + box.width === page.width) sides.push("right");
  if (box.y === 0) sides.push("top");
  if (box.y + box.height === page.height) sides.push("bottom");
  return sides;
}

function makeEquivalent(
  page: DecodedPageGeometry,
  sourcePageIndex: number,
  pageEquivalentIndex: number,
  half: "full" | "left" | "right",
  split: boolean,
  fullRegion: PageBox,
  trimmed: TrimResult,
  option?: { gutterX?: number; relevantSides?: PageSide[] },
): PageEquivalentGeometry {
  const box = { ...trimmed.box };
  const touched = touchedSides(page, box);
  const relevantSides: PageSide[] =
    option?.relevantSides ?? (split ? ["left", "right", "top", "bottom"] : ["left", "right", "top", "bottom"]);
  const bleed = relevantSides.length > 0 && relevantSides.every((side) => touched.includes(side));
  return {
    sourcePageIndex,
    pageEquivalentIndex,
    half,
    split,
    ...(option?.gutterX !== undefined ? { spreadGutterX: option.gutterX } : {}),
    box,
    fullRegion: { ...fullRegion },
    contentWidth: box.width,
    contentHeight: box.height,
    hEq: box.height,
    area: box.width * box.height,
    aspect: round4(box.width / box.height),
    trimmed: trimmed.trimmed,
    trimSides: { ...trimmed.trimSides },
    paperLikeBorder: trimmed.stats.paperLike,
    borderUniform: trimmed.stats.uniform,
    borderLuma: round4(trimmed.stats.medianLuma),
    borderMad: round4(trimmed.stats.mad),
    touchedOriginalSides: touched,
    bleed,
  };
}

/**
 * Pure deterministic page geometry normalization: paper-margin trim and
 * two-page spread splitting. Margins never count as resolution; spreads
 * contribute two page-equivalents with a 12-pixel gutter band excluded and
 * each half trimmed independently.
 */
export function normalizeMangaPageGeometry(page: DecodedPageGeometry): PageEquivalentGeometry[] {
  if (
    !Number.isInteger(page.width) ||
    !Number.isInteger(page.height) ||
    page.width <= 0 ||
    page.height <= 0 ||
    page.luma.length !== page.width * page.height ||
    (page.cb !== undefined && page.cb.length !== page.width * page.height) ||
    (page.cr !== undefined && page.cr.length !== page.width * page.height)
  ) {
    throw Error("BAD_PAGE_GEOMETRY");
  }
  const sourcePageIndex = page.pageIndex ?? 0;
  const full: PageBox = { x: 0, y: 0, width: page.width, height: page.height };
  const fullTrim = trimRegion(page, full);
  const gutter = findSpreadGutter(page, fullTrim.box, fullTrim.stats);
  if (!gutter) {
    return [makeEquivalent(page, sourcePageIndex, 0, "full", false, full, fullTrim)];
  }
  // Exclude a 12-pixel band centred on the gutter: left ends at g-6, right starts at g+6.
  const leftWidth = gutter.gutterX - 6;
  const rightStart = gutter.gutterX + 6;
  if (leftWidth <= 0 || rightStart >= page.width) {
    return [makeEquivalent(page, sourcePageIndex, 0, "full", false, full, fullTrim)];
  }
  const leftRegion: PageBox = { x: 0, y: 0, width: leftWidth, height: page.height };
  const rightRegion: PageBox = {
    x: rightStart,
    y: 0,
    width: page.width - rightStart,
    height: page.height,
  };
  // If the gutter candidate disappears once the full page is split, keep one page-equivalent.
  const leftTrim = trimRegion(page, leftRegion);
  const rightTrim = trimRegion(page, rightRegion);
  if (leftTrim.box.width <= 1 || rightTrim.box.width <= 1 || leftTrim.box.height <= 1 || rightTrim.box.height <= 1) {
    return [makeEquivalent(page, sourcePageIndex, 0, "full", false, full, fullTrim)];
  }
  return [
    makeEquivalent(page, sourcePageIndex, 0, "left", true, leftRegion, leftTrim, {
      gutterX: gutter.gutterX,
      relevantSides: ["left", "top", "bottom"],
    }),
    makeEquivalent(page, sourcePageIndex, 1, "right", true, rightRegion, rightTrim, {
      gutterX: gutter.gutterX,
      relevantSides: ["right", "top", "bottom"],
    }),
  ];
}

// ---------------------------------------------------------------------------
// Measurement evidence types
// ---------------------------------------------------------------------------

export type MangaQualityToolVersions = {
  policy: typeof MANGA_QUALITY_POLICY;
  node: string;
  sharp: string;
  vips: string;
  fft: string;
  decoder: "sharp/libvips";
};

export type MangaQualityAggregateMetrics = {
  acutance: number;
  hEq: number;
  edgeWidth: number;
  toneT: number;
  moireM: number;
  chromaMoireC: number;
  noiseN: number;
  noiseFallback: boolean;
  haloH: number;
  blockinessB: number;
  ringingR: number;
  chromaEdgeLagRatio: number;
  contrastRange: number;
  /** Midtone P95-P5; -1 is the explicit "fewer than 2% midtones" sentinel (sMid = 1). */
  midContrast: number;
  whiteClip: number;
  blackClip: number;
  cropRisk: number;
};

export type MangaQualityPageMetrics = {
  acutance: number;
  edgeWidth: number;
  toneT: number;
  moireM: number;
  chromaMoireC: number;
  noiseN: number;
  noiseFallback: boolean;
  haloH: number;
  blockinessB: number;
  ringingR: number;
  chromaEdgeLagRatio: number;
  contrastRange: number;
  midContrast: number;
  whiteClip: number;
  blackClip: number;
};

export type MangaQualityDecodedPageInfo = {
  width: number;
  height: number;
  format: string;
  space?: string;
  channels: number;
  depth?: string;
  hasAlpha: boolean;
  chromaSubsampling?: string;
  orientation: number;
  rotated: boolean;
};

export type MangaQualitySourcePageEvidence = {
  unit: number;
  pageIndex: number;
  name: string;
  sha256: string;
  bytes: number;
  error?: string;
  decoded?: MangaQualityDecodedPageInfo;
  pageEquivalents: PageEquivalentGeometry[];
  /** 32x32 grayscale fingerprints aligned with pageEquivalents. */
  fingerprints: number[][];
};

export type MangaQualityPageMeasurement = {
  unit: number;
  /** 0-based page-equivalent index within the chapter/unit. */
  index: number;
  pageIndex: number;
  pageEquivalentIndex: number;
  entryName: string;
  entrySha256: string;
  geometry: PageEquivalentGeometry;
  normalized: { width: number; height: number };
  metrics: MangaQualityPageMetrics;
  fingerprint: number[];
};

export type MangaQualityUnitMeasurement = {
  unit: number;
  pageCount: number;
  pageEquivalents: number;
  measuredPageEquivalents: number;
  metrics: MangaQualityAggregateMetrics | null;
};

export type MangaQualitySelectedPageEquivalent = {
  unit: number;
  /** 0-based page-equivalent index within the chapter/unit. */
  index: number;
  pageIndex: number;
  pageEquivalentIndex: number;
  entryName: string;
};

export type MangaQualityMeasurement = {
  scope: "full" | "sample";
  pageCount: number;
  validPageCount: number;
  pageEquivalents: number;
  measuredPageEquivalents: number;
  selectedPageEquivalents: MangaQualitySelectedPageEquivalent[];
  sample?: { seedHash: string; minRequired: number; maxPerChapter: number };
  units: MangaQualityUnitMeasurement[];
  metrics?: MangaQualityAggregateMetrics;
  sourcePages: MangaQualitySourcePageEvidence[];
  pages: MangaQualityPageMeasurement[];
  toolVersions: MangaQualityToolVersions;
  errors: string[];
};

export type MangaQualityEntryEvidence = {
  name: string;
  role: "page" | "metadata";
  unit?: number;
  bytes: number;
  sha256: string;
};

export type MangaQualityVerification = {
  identity: { verified: boolean; reason?: string; series?: string; run?: string; year?: number };
  language: {
    verified: boolean;
    language: string;
    method: string;
    reason?: string;
  };
  edition: {
    equivalent: boolean;
    editionId: string;
    targetEditionId?: string;
    mappingVerified?: boolean;
    reason?: string;
  };
  coverage: {
    complete: boolean;
    targetUnits: number[];
    presentUnits: number[];
    manifest?: { unit: number; pageCount: number }[];
    reason?: string;
  };
  pages: {
    complete: boolean;
    pageCount: number;
    validPageCount: number;
    reason?: string;
  };
  integrity: {
    valid: boolean;
    archiveOpened?: boolean;
    crcVerified?: boolean;
    allPagesDecoded: boolean;
    hashesRecorded: boolean;
    reason?: string;
  };
  pageOrder: {
    verified: boolean;
    method: "comicinfo" | "page-metadata" | "fingerprint-alignment" | "archive-order";
    reason?: string;
  };
  provenance: {
    hashPresent: boolean;
    fileSha256?: string;
    source?: string;
    infoHash?: string;
    offerId?: string;
    requestId?: string;
    acquiredAt?: string;
    reason?: string;
  };
};

export type MangaQualityEvidence = {
  policy: typeof MANGA_QUALITY_POLICY;
  claims?: MangaQualityClaimEvidence;
  fileSha256?: string;
  editionId?: string;
  targetEditionId?: string;
  targetUnits: number[];
  entries: MangaQualityEntryEvidence[];
  verification: MangaQualityVerification;
  measurement?: MangaQualityMeasurement;
  fingerprintAlignment?: MangaFingerprintAlignment;
  provenance: {
    provider?: string;
    listingId?: string;
    source?: string;
    uploader?: string;
    publisher?: string;
    infoHash?: string;
    offerId?: string;
    requestId?: string;
    acquiredAt?: string;
    listingName?: string;
    fileSha256?: string;
  };
};

export type MangaQualityCriterion = {
  name: MangaQualityCriterionName;
  weight: number;
  value: number;
};

export type MangaQualityAssessment = {
  policy: typeof MANGA_QUALITY_POLICY;
  status: "claim-only" | "ineligible" | "measured";
  confidence: "claim" | "none" | "low" | "medium" | "high";
  gates: MangaQualityGates;
  failedGates: MangaQualityGateName[];
  evidenceLevel: "claim" | "measured" | "ineligible";
  scope?: "full" | "sample";
  sample?: { selectedPageEquivalents: { unit: number; index: number }[]; seedHash: string };
  criteria?: MangaQualityCriterion[];
  /** Integer 0..10000, only when status === "measured". */
  score?: number;
  flags: string[];
  reasons: string[];
  profileHash?: string;
  editionId?: string;
  units?: number[];
  claims?: MangaQualityClaimEvidence;
  tools?: MangaQualityToolVersions;
  metrics?: MangaQualityAggregateMetrics;
  tieBreakKey?: string;
  tieBreakHash?: string;
};

export type MangaQualityComparison = {
  decision: "upgrade" | "keep" | "review" | "reject" | "install" | "not-comparable";
  gain?: number;
  regressions?: { name: string; delta: number }[];
  reasons: string[];
  automatic: boolean;
  preservesInstalled: true;
};

function emptyGates(): MangaQualityGates {
  return {
    identity: false,
    languageEnglish: false,
    editionEquivalent: false,
    coverageComplete: false,
    pagesComplete: false,
    integrityValid: false,
    pageOrderVerified: false,
    provenanceHash: false,
  };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateMetrics(metrics: MangaQualityAggregateMetrics | undefined): metrics is MangaQualityAggregateMetrics {
  if (!metrics) return false;
  const numericKeys: (keyof MangaQualityAggregateMetrics)[] = [
    "acutance",
    "hEq",
    "edgeWidth",
    "toneT",
    "moireM",
    "chromaMoireC",
    "noiseN",
    "haloH",
    "blockinessB",
    "ringingR",
    "chromaEdgeLagRatio",
    "contrastRange",
    "midContrast",
    "whiteClip",
    "blackClip",
    "cropRisk",
  ];
  return numericKeys.every((key) => finiteNumber(metrics[key]));
}

type DerivedCriteriaContext = {
  criteria: MangaQualityCriterion[];
  score: number;
  flags: MangaQualityCriticalFlag[];
};

function deriveCriteria(metrics: MangaQualityAggregateMetrics): DerivedCriteriaContext {
  const A = metrics.acutance;
  const W = metrics.edgeWidth;
  const hEq = metrics.hEq;
  const T = metrics.toneT;
  const M = metrics.moireM;
  const C = clamp(metrics.chromaMoireC, 0, 1);
  const N = metrics.noiseN;
  const H = metrics.haloH;
  const B = metrics.blockinessB;
  const R = metrics.ringingR;
  const chromaLag = clamp(metrics.chromaEdgeLagRatio, 0, 1);
  const range = metrics.contrastRange;
  const midContrast = metrics.midContrast;
  const whiteClip = metrics.whiteClip;
  const blackClip = metrics.blackClip;
  const cropRisk = clamp(metrics.cropRisk, 0, 1);

  const anchors = MANGA_QUALITY_ANCHORS;
  const rawDetail = clamp((A - anchors.acutanceZero) / (anchors.acutanceFull - anchors.acutanceZero), 0, 1);
  const pInterp = clamp(
    (W - anchors.edgeWidthNeutral) / (anchors.edgeWidthBlurred - anchors.edgeWidthNeutral),
    0,
    1,
  );
  const sRes = clamp(
    Math.log2(Math.max(hEq, 1) / anchors.resolutionLow) /
      Math.log2(anchors.resolutionHigh / anchors.resolutionLow),
    0,
    1,
  );
  const pToneLoss = clamp((anchors.toneNeutral - T) / anchors.toneLossSpan, 0, 1);
  const pMoire = clamp((M - anchors.moireStart) / anchors.moireSpan, 0, 1);
  const pNoise = clamp((N - anchors.noiseStart) / anchors.noiseSpan, 0, 1);
  const pHalo = clamp((H - anchors.haloStart) / anchors.haloSpan, 0, 1);
  const pDenoise = clamp((anchors.denoiseLowNoise - N) / anchors.denoiseLowNoise, 0, 1) * pToneLoss;
  const pBlock = clamp((B - anchors.blockStart) / anchors.blockSpan, 0, 1);
  const pRing = clamp((R - anchors.ringingStart) / anchors.ringingSpan, 0, 1);
  const pChroma = chromaLag;
  const sRangeSpan = clamp((range - anchors.rangeStart) / anchors.rangeSpan, 0, 1);
  // The measurement adapter uses midContrast = -1 when fewer than 2% of pixels are midtone;
  // sMid is then 1 per policy. Any non-negative value uses the normal formula.
  const sMid =
    midContrast < 0
      ? 1
      : clamp((midContrast - anchors.midContrastStart) / anchors.midContrastSpan, 0, 1);
  const whiteP = 0.5 * clamp((whiteClip - anchors.whiteClipStart) / 0.25, 0, 1);
  const blackP = 0.5 * clamp((blackClip - anchors.blackClipStart) / 0.25, 0, 1);
  const pClip = whiteP + blackP;

  const detail = 100 * rawDetail * (1 - 0.6 * pHalo);
  const native = 100 * sRes * (1 - 0.75 * pInterp);
  const tone = 100 * clamp(1 - 0.55 * pMoire - 0.45 * pToneLoss - 0.15 * C, 0, 1);
  const clean = 100 * clamp(1 - 0.35 * pNoise - 0.4 * pHalo - 0.35 * pDenoise, 0, 1);
  const codec = 100 * clamp(1 - 0.55 * pBlock - 0.35 * pRing - 0.1 * pChroma, 0, 1);
  const rangeScore =
    100 * clamp(0.55 * sRangeSpan + 0.45 * sMid, 0, 1) * (1 - 0.5 * clamp(pClip, 0, 1));
  const framing = 100 * (1 - cropRisk);

  const rawValues: Record<MangaQualityCriterionName, number> = {
    detail,
    native,
    tone,
    clean,
    codec,
    range: rangeScore,
    framing,
  };
  const criteria: MangaQualityCriterion[] = MANGA_QUALITY_CRITERIA.map((criterion) => ({
    name: criterion.name,
    weight: criterion.weight,
    value: round4(rawValues[criterion.name]),
  }));
  let weighted = 0;
  for (const criterion of MANGA_QUALITY_CRITERIA) {
    weighted += criterion.weight * rawValues[criterion.name];
  }
  const score = clamp(Math.round(weighted), 0, 10000);

  const flags: MangaQualityCriticalFlag[] = [];
  if (pInterp >= 0.5) flags.push("upscale-suspect");
  if (pHalo >= 0.5) flags.push("halo");
  if (pDenoise >= 0.5) flags.push("denoise-suspect");
  if (pMoire >= 0.5) flags.push("moire");
  if (pBlock >= 0.5 || pRing >= 0.5) flags.push("compression-artifacts");
  if (pClip >= 0.5) flags.push("clipping");
  if (cropRisk >= anchors.cropRiskFlag) flags.push("crop-risk");
  flags.sort();
  return { criteria, score, flags };
}

function claimOnlyAssessment(claims?: MangaQualityClaimEvidence): MangaQualityAssessment {
  const gates = emptyGates();
  const reasons = claims
    ? ["claim-only: listing text is not measured quality", ...claims.reasons]
    : ["claim-only: no measured evidence"];
  const assessment: MangaQualityAssessment = {
    policy: MANGA_QUALITY_POLICY,
    status: "claim-only",
    confidence: "claim",
    gates,
    failedGates: [],
    evidenceLevel: "claim",
    flags: [],
    reasons: [...new Set(reasons)],
  };
  if (claims) assessment.claims = claims;
  return assessment;
}

/** Pure gate evaluation from explicit verification facts plus measured coverage. */
function evaluateGates(evidence: MangaQualityEvidence): {
  gates: MangaQualityGates;
  failures: Partial<Record<MangaQualityGateName, string>>;
} {
  const v = evidence.verification;
  const failures: Partial<Record<MangaQualityGateName, string>> = {};
  const gates = emptyGates();

  gates.identity = v.identity?.verified === true;
  if (!gates.identity) failures.identity = v.identity?.reason ?? "series/run identity not verified";

  const language = (v.language?.language ?? "").toLowerCase();
  gates.languageEnglish =
    v.language?.verified === true && (language === "en" || language.startsWith("en-"));
  if (!gates.languageEnglish) failures.languageEnglish = v.language?.reason ?? "English pages not verified";

  gates.editionEquivalent =
    v.edition?.equivalent === true &&
    (!evidence.editionId ||
      !evidence.targetEditionId ||
      evidence.editionId === evidence.targetEditionId ||
      Boolean((v.edition as { mappingVerified?: boolean }).mappingVerified));
  if (!gates.editionEquivalent) failures.editionEquivalent = v.edition?.reason ?? "edition equivalence not verified";

  const targetUnits = [...new Set(evidence.targetUnits ?? [])].sort((a, b) => a - b);
  const presentUnits = [...new Set(v.coverage?.presentUnits ?? [])].sort((a, b) => a - b);
  const manifest = v.coverage?.manifest;
  const manifestMap = new Map<number, number>();
  let manifestValid = Array.isArray(manifest) && manifest.length > 0;
  if (Array.isArray(manifest)) {
    for (const row of manifest) {
      if (
        !Number.isFinite(row.unit) ||
        !Number.isInteger(row.pageCount) ||
        row.pageCount <= 0 ||
        manifestMap.has(row.unit)
      ) {
        manifestValid = false;
      } else {
        manifestMap.set(row.unit, row.pageCount);
      }
    }
  }
  const manifestUnits = [...manifestMap.keys()].sort((a, b) => a - b);
  const unitsMatch =
    targetUnits.length > 0 &&
    manifestValid &&
    targetUnits.length === manifestUnits.length &&
    targetUnits.every((unit, i) => unit === manifestUnits[i]) &&
    targetUnits.length === presentUnits.length &&
    targetUnits.every((unit, i) => unit === presentUnits[i]);
  gates.coverageComplete = v.coverage?.complete === true && unitsMatch;
  if (!gates.coverageComplete) {
    failures.coverageComplete = v.coverage?.reason ?? "verified unit/page manifest coverage not proven";
  }

  const measurement = evidence.measurement;
  const measuredPageCount = measurement?.pageCount;
  const validPageCount = measurement?.validPageCount;
  const pagesGatesMatch =
    measurement === undefined ||
    (measuredPageCount !== undefined &&
      validPageCount !== undefined &&
      measuredPageCount === validPageCount &&
      measurement.errors.length === 0);
  gates.pagesComplete = v.pages?.complete === true && pagesGatesMatch;
  if (!gates.pagesComplete) failures.pagesComplete = v.pages?.reason ?? "page set incomplete or decode failed";

  gates.integrityValid = v.integrity?.valid === true && v.integrity?.allPagesDecoded === true;
  if (!gates.integrityValid) failures.integrityValid = v.integrity?.reason ?? "artifact integrity not verified";

  const orderMethod = v.pageOrder?.method;
  gates.pageOrderVerified =
    v.pageOrder?.verified === true &&
    ["comicinfo", "page-metadata", "fingerprint-alignment", "archive-order"].includes(orderMethod ?? "");
  if (!gates.pageOrderVerified) failures.pageOrderVerified = v.pageOrder?.reason ?? "page order not verified";

  const fileSha = evidence.fileSha256 ?? evidence.provenance?.fileSha256 ?? "";
  const tools = measurement?.toolVersions;
  const toolsPresent =
    tools !== undefined &&
    tools.policy === MANGA_QUALITY_POLICY &&
    Boolean(tools.sharp) &&
    Boolean(tools.vips) &&
    Boolean(tools.fft) &&
    tools.decoder === "sharp/libvips";
  gates.provenanceHash =
    v.provenance?.hashPresent === true &&
    /^[0-9a-f]{64}$/.test(fileSha) &&
    toolsPresent;
  if (!gates.provenanceHash) {
    failures.provenanceHash = v.provenance?.reason ?? "provenance hashes/tool versions not recorded";
  }

  return { gates, failures };
}

/**
 * Apply hard gates, confidence and deterministic formulas to measured evidence.
 * With `measurement === undefined` returns claim-only without a score. Failed
 * gates return ineligible without a score. No filesystem/network/DB is touched.
 */
export function assessMangaQuality(evidence: MangaQualityEvidence): MangaQualityAssessment {
  if (evidence?.policy !== undefined && evidence.policy !== MANGA_QUALITY_POLICY) {
    throw Error("MANGA_QUALITY_POLICY_MISMATCH");
  }
  if (!evidence?.measurement) {
    return claimOnlyAssessment(evidence?.claims);
  }

  const measurement = evidence.measurement;
  const { gates, failures } = evaluateGates(evidence);
  const failedGates = MANGA_QUALITY_GATE_NAMES.filter((name) => !gates[name]);
  const base = {
    policy: MANGA_QUALITY_POLICY,
    gates,
    failedGates,
    scope: measurement.scope,
    ...(measurement.sample
      ? {
          sample: {
            selectedPageEquivalents: measurement.selectedPageEquivalents.map((item) => ({
              unit: item.unit,
              index: item.index,
            })),
            seedHash: measurement.sample.seedHash,
          },
        }
      : {}),
    ...(evidence.editionId ? { editionId: evidence.editionId } : {}),
    units: measurement.units.map((unit) => unit.unit).sort((a, b) => a - b),
    ...(evidence.claims ? { claims: evidence.claims } : {}),
    tools: measurement.toolVersions,
  };

  if (failedGates.length || !validateMetrics(measurement.metrics)) {
    const reasons = MANGA_QUALITY_GATE_NAMES.filter((name) => !gates[name]).map(
      (name) => name + ": " + (failures[name] ?? "failed"),
    );
    if (!validateMetrics(measurement.metrics)) {
      reasons.push("measurement: aggregate metrics unavailable or non-finite");
    }
    const hashable = { ...evidence };
    delete hashable.claims;
    const assessment: MangaQualityAssessment = {
      ...base,
      status: "ineligible",
      confidence: "none",
      evidenceLevel: "ineligible",
      flags: [],
      reasons: [...new Set(reasons)],
      profileHash: mangaQualityCanonicalHash(hashable),
    };
    return assessment;
  }

  const metrics = measurement.metrics;
  const derived = deriveCriteria(metrics);
  const orderMethod = evidence.verification.pageOrder.method;
  const reasons: string[] = [];
  let confidence: MangaQualityAssessment["confidence"] = "high";
  if (orderMethod === "archive-order") {
    confidence = "low";
    reasons.push("confidence capped at low: page order verified only by archive order");
  }
  const totalPageEquivalents = measurement.pageEquivalents;
  const measuredPageEquivalents = measurement.measuredPageEquivalents;
  if (measurement.scope === "sample") {
    if (confidence === "high") confidence = "medium";
    reasons.push("confidence capped at medium: deterministic sample, not full measurement");
    const minRequired = Math.min(
      MANGA_QUALITY_ANCHORS.sampleMinRequired,
      Math.max(1, totalPageEquivalents),
    );
    if (
      !measurement.sample ||
      measurement.selectedPageEquivalents.length < minRequired ||
      measuredPageEquivalents < minRequired
    ) {
      confidence = "low";
      reasons.push("confidence capped at low: sample smaller than required minimum");
    }
  } else if (measuredPageEquivalents !== totalPageEquivalents) {
    if (confidence === "high") confidence = "medium";
    reasons.push("confidence capped at medium: full scope did not measure every page-equivalent");
  }
  if (measurement.errors.length) {
    confidence = "low";
    reasons.push("confidence capped at low: measurement errors recorded");
  }
  if (derived.flags.length) reasons.push("flags: " + derived.flags.join(", "));

  const hashable = { ...evidence };
  delete hashable.claims;
  const keyInput = {
    provider: evidence.provenance.provider ?? "",
    id: evidence.provenance.listingId ?? "",
    infoHash: evidence.provenance.infoHash ?? "",
    editionId: evidence.editionId ?? "",
    fileSha256: evidence.fileSha256 ?? "",
    units: base.units ?? [],
  };
  const tie = mangaQualityTieBreakKey(keyInput);
  const assessment: MangaQualityAssessment = {
    ...base,
    status: "measured",
    confidence,
    evidenceLevel: "measured",
    criteria: derived.criteria,
    score: derived.score,
    flags: derived.flags,
    reasons: [...new Set(reasons)],
    profileHash: mangaQualityCanonicalHash(hashable),
    metrics,
    tieBreakKey: tie.key,
    tieBreakHash: tie.hash,
  };
  if (measurement.scope === "full") delete assessment.sample;
  return assessment;
}

// ---------------------------------------------------------------------------
// Stable canonical key, candidate ordering, and comparison decisions
// ---------------------------------------------------------------------------

export type MangaTieBreakKeyInput = {
  provider: string;
  id?: string;
  infoHash?: string;
  editionId?: string;
  fileSha256?: string;
  units?: number[];
};

export function mangaQualityTieBreakKey(input: MangaTieBreakKeyInput) {
  const units = [...new Set(input.units ?? [])].sort((a, b) => a - b).join(",");
  const key = [
    MANGA_QUALITY_POLICY,
    input.provider ?? "",
    input.id ?? "",
    input.infoHash ?? "",
    input.editionId ?? "",
    input.fileSha256 ?? "",
    units,
  ].join("\n");
  return { key, hash: sha256Hex(key) };
}

const CONFIDENCE_RANK: Record<MangaQualityAssessment["confidence"], number> = {
  high: 0,
  medium: 1,
  low: 2,
  none: 3,
  claim: 4,
};

function criticalFlagsOf(assessment: MangaQualityAssessment) {
  return assessment.flags.filter((flag) =>
    (MANGA_QUALITY_CRITICAL_FLAGS as readonly string[]).includes(flag),
  );
}

/**
 * Deterministic ordering for new measured candidates without an incumbent:
 * score desc, confidence high>medium>low, fewer critical flags, then ascending
 * tie-break SHA-256. Claim-only/ineligible candidates never enter measured ranking.
 */
export function compareMangaCandidates(a: MangaQualityAssessment, b: MangaQualityAssessment) {
  const aMeasured = a.status === "measured" && typeof a.score === "number";
  const bMeasured = b.status === "measured" && typeof b.score === "number";
  if (aMeasured !== bMeasured) return aMeasured ? -1 : 1;
  if (aMeasured && bMeasured && a.score !== b.score) return (b.score as number) - (a.score as number);
  const conf = CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];
  if (conf !== 0) return conf;
  const flagDelta = criticalFlagsOf(a).length - criticalFlagsOf(b).length;
  if (flagDelta !== 0) return flagDelta;
  const aKey = a.tieBreakHash ?? "";
  const bKey = b.tieBreakHash ?? "";
  if (aKey < bKey) return -1;
  if (aKey > bKey) return 1;
  return 0;
}

export function rankMangaAssessments(candidates: readonly MangaQualityAssessment[]) {
  return [...candidates].sort(compareMangaCandidates);
}

/**
 * Compare an installed measured profile with a candidate. Never permits
 * deletion/overwrite; `preservesInstalled` is always true. `automatic` is true
 * only for high-confidence measured install/upgrade decisions; callers must
 * still enforce existing authorization/storage/quarantine gates before any
 * staged publication.
 */
export function compareMangaQuality(
  installed: MangaQualityAssessment | undefined,
  candidate: MangaQualityAssessment,
): MangaQualityComparison {
  const result = (partial: Omit<MangaQualityComparison, "preservesInstalled">): MangaQualityComparison => ({
    ...partial,
    preservesInstalled: true,
  });

  if (!candidate || typeof candidate !== "object") {
    return result({
      decision: "review",
      reasons: ["candidate assessment missing"],
      automatic: false,
    });
  }
  if (installed && installed.policy !== candidate.policy) {
    return result({
      decision: "not-comparable",
      reasons: ["policy-version-mismatch: " + String(installed.policy) + " vs " + String(candidate.policy)],
      automatic: false,
    });
  }
  if (candidate.policy !== MANGA_QUALITY_POLICY) {
    return result({
      decision: "not-comparable",
      reasons: ["unsupported candidate policy: " + String(candidate.policy)],
      automatic: false,
    });
  }

  // 1. Candidate failed hard gates -> reject (no score invented).
  if (
    candidate.status === "ineligible" ||
    (candidate.status !== "claim-only" && candidate.failedGates.length > 0)
  ) {
    return result({
      decision: "reject",
      reasons: [
        "candidate failed hard gates: " +
          (candidate.failedGates.join(", ") || candidate.reasons.join("; ") || "ineligible"),
      ],
      automatic: false,
    });
  }

  // 2. Candidate has no measured profile (claim-only/unknown) -> review; never upgrade.
  if (candidate.status !== "measured" || typeof candidate.score !== "number") {
    return result({
      decision: "review",
      reasons: ["candidate has no measured profile (claim-only/unknown); never upgrade from claims"],
      automatic: false,
    });
  }

  // 3. Installed absent -> install only if measured, complete, high confidence; else review.
  if (!installed) {
    if (candidate.confidence === "high" && candidate.status === "measured") {
      return result({
        decision: "install",
        reasons: ["no installed profile; high-confidence complete measured candidate eligible for install"],
        automatic: true,
      });
    }
    return result({
      decision: "review",
      reasons: ["no installed profile; candidate confidence is " + candidate.confidence + " (high required for install)"],
      automatic: false,
    });
  }

  if (installed.policy !== MANGA_QUALITY_POLICY) {
    return result({
      decision: "not-comparable",
      reasons: ["policy-version-mismatch: installed profile uses " + String(installed.policy)],
      automatic: false,
    });
  }

  // 4. Installed has no measured profile -> review; cannot prove upgrade.
  if (installed.status !== "measured" || typeof installed.score !== "number") {
    return result({
      decision: "review",
      reasons: ["installed has no measured profile (" + installed.status + "); measure verified local bytes first"],
      automatic: false,
    });
  }

  // 5. Coverage/edition equivalence.
  const installedUnits = [...new Set(installed.units ?? [])].sort((a, b) => a - b);
  const candidateUnits = [...new Set(candidate.units ?? [])].sort((a, b) => a - b);
  if (
    (installedUnits.length || candidateUnits.length) &&
    (installedUnits.length !== candidateUnits.length ||
      installedUnits.some((unit, i) => unit !== candidateUnits[i]))
  ) {
    return result({
      decision: "not-comparable",
      reasons: ["coverage-mismatch: units " + installedUnits.join(",") + " vs " + candidateUnits.join(",")],
      automatic: false,
    });
  }
  if (installed.editionId && candidate.editionId && installed.editionId !== candidate.editionId) {
    return result({
      decision: "not-comparable",
      reasons: ["edition-mismatch: distinct editions are not compared or replaced automatically"],
      automatic: false,
    });
  }

  const gain = candidate.score - installed.score;
  if (gain <= 0) {
    return result({
      decision: "keep",
      gain,
      reasons: ["incumbent wins exact/negative tie (gain " + gain + ")"],
      automatic: false,
    });
  }
  if (gain < UPGRADE_DELTA) {
    return result({
      decision: "keep",
      gain,
      reasons: ["gain " + gain + " below UPGRADE_DELTA " + UPGRADE_DELTA + "; no churn"],
      automatic: false,
    });
  }

  // 7. Criterion regression guard.
  const installedCriteria = new Map((installed.criteria ?? []).map((item) => [item.name, item.value]));
  const candidateCriteria = new Map((candidate.criteria ?? []).map((item) => [item.name, item.value]));
  if (!installedCriteria.size || !candidateCriteria.size) {
    return result({
      decision: "review",
      gain,
      reasons: ["criterion breakdown missing; cannot verify regression guard"],
      automatic: false,
    });
  }
  const regressions: { name: string; delta: number }[] = [];
  for (const criterion of MANGA_QUALITY_CRITERIA) {
    const before = installedCriteria.get(criterion.name);
    const after = candidateCriteria.get(criterion.name);
    if (before === undefined || after === undefined) {
      return result({
        decision: "review",
        gain,
        reasons: ["criterion missing: " + criterion.name],
        automatic: false,
      });
    }
    const delta = round4(after - before);
    if (delta < -REGRESSION_MAX) regressions.push({ name: criterion.name, delta });
  }
  if (regressions.length) {
    return result({
      decision: "review",
      gain,
      regressions,
      reasons: [
        "conflicting metrics: " + regressions.map((item) => item.name + " " + item.delta).join(", "),
        "criterion regression below -" + REGRESSION_MAX + " blocks automatic upgrade",
      ],
      automatic: false,
    });
  }

  // 8. New critical flags on candidate that installed does not have.
  const installedCritical = new Set(criticalFlagsOf(installed));
  const newCritical = criticalFlagsOf(candidate).filter((flag) => !installedCritical.has(flag));
  if (newCritical.length) {
    return result({
      decision: "review",
      gain,
      reasons: ["new critical flag(s) on candidate: " + newCritical.join(", ")],
      automatic: false,
    });
  }

  // 9. Confidence must be high for automatic upgrade.
  if (candidate.confidence !== "high" || installed.confidence !== "high") {
    const parts: string[] = [];
    if (candidate.confidence !== "high") parts.push("candidate confidence " + candidate.confidence);
    if (installed.confidence !== "high") parts.push("installed confidence " + installed.confidence);
    return result({
      decision: "review",
      gain,
      reasons: [
        "confidence not acceptable for automatic upgrade: " + parts.join(", "),
        "auto-upgrade requires high confidence and full measurement",
      ],
      automatic: false,
    });
  }
  if (candidate.scope !== "full" || installed.scope !== "full") {
    return result({
      decision: "review",
      gain,
      reasons: ["auto-upgrade requires full measurement scope on both profiles"],
      automatic: false,
    });
  }

  return result({
    decision: "upgrade",
    gain,
    reasons: [
      "measured gain " + gain + " >= " + UPGRADE_DELTA,
      "no criterion regression below -" + REGRESSION_MAX,
      "no new critical flags and both profiles high confidence",
      "eligible for staged automatic installation under existing authorization; installed bytes/progress preserved",
    ],
    automatic: true,
  });
}

// ---------------------------------------------------------------------------
// Page fingerprint alignment helper (comparison against installed pages)
// ---------------------------------------------------------------------------

export type MangaPageFingerprint = {
  unit: number;
  /** 0-based page-equivalent index within the unit. */
  index: number;
  /** 32x32 row-major grayscale fingerprint values [0..255]. */
  fingerprint: number[];
};

export type MangaFingerprintAlignment = {
  aligned: boolean;
  minCorrelation: number;
  correlations: { unit: number; index: number; correlation: number }[];
  mismatches: { unit: number; index: number; correlation: number }[];
  reasons: string[];
};

export function mangaFingerprintCorrelation(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length || a.length === 0) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < a.length; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= a.length;
  meanB /= b.length;
  let numerator = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    numerator += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA === 0 && varB === 0) return 1;
  if (varA === 0 || varB === 0) return 0;
  return clamp(numerator / Math.sqrt(varA * varB), -1, 1);
}

/**
 * Align candidate page-equivalents against incumbent fingerprints with
 * normalized 32x32 correlation and a 0.90 threshold. Same count and monotonic
 * unit/page order are required; insert/delete/reorder mismatches fail.
 */
export function alignMangaPageFingerprints(
  reference: readonly MangaPageFingerprint[],
  candidate: readonly MangaPageFingerprint[],
  threshold = 0.9,
): MangaFingerprintAlignment {
  const sortPages = (pages: readonly MangaPageFingerprint[]) =>
    [...pages].sort((a, b) => a.unit - b.unit || a.index - b.index);
  const ref = sortPages(reference);
  const cand = sortPages(candidate);
  const reasons: string[] = [];
  const correlations: { unit: number; index: number; correlation: number }[] = [];
  const mismatches: { unit: number; index: number; correlation: number }[] = [];
  const keyOf = (page: MangaPageFingerprint) => page.unit + ":" + page.index;
  const refKeys = ref.map(keyOf).join(",");
  const candKeys = cand.map(keyOf).join(",");
  if (ref.length !== cand.length) reasons.push("page count mismatch for fingerprint alignment");
  if (refKeys !== candKeys) reasons.push("unit/page order mismatch for fingerprint alignment");
  let minCorrelation = ref.length && ref.length === cand.length ? 1 : 0;
  const pairs = Math.min(ref.length, cand.length);
  for (let i = 0; i < pairs; i++) {
    const correlation = round4(mangaFingerprintCorrelation(ref[i].fingerprint, cand[i].fingerprint));
    const entry = { unit: ref[i].unit, index: ref[i].index, correlation };
    correlations.push(entry);
    if (correlation < minCorrelation) minCorrelation = correlation;
    if (correlation < threshold) mismatches.push(entry);
  }
  if (mismatches.length) {
    reasons.push(
      "page fingerprint correlation below " +
        threshold +
        " at " +
        mismatches.map((item) => item.unit + ":" + item.index).join(","),
    );
  }
  const aligned = reasons.length === 0 && mismatches.length === 0 && ref.length > 0;
  if (!ref.length) reasons.push("no pages supplied for fingerprint alignment");
  return { aligned, minCorrelation, correlations, mismatches, reasons };
}

/** Sample-selection hash input helper: policy|editionId|unit|pageIndex|fileSha256. */
export function mangaSampleHashInput(
  editionId: string,
  unit: number,
  pageIndex: number,
  fileSha256: string,
) {
  return [MANGA_QUALITY_POLICY, editionId, String(unit), String(pageIndex), fileSha256].join("|");
}
