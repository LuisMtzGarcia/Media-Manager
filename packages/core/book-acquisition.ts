import { lstat, open, realpath, unlink } from "node:fs/promises";
import { join, win32 } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { strToU8 } from "fflate";
import type { Entry } from "yauzl";
import {
  comicContentCode,
  extractComicContentPages,
  inspectComicContent,
} from "./comic-content";
import {
  classifyBookUrl,
  downloadBookMirrorLink,
  getComicsDetailMirrors,
  parseBookMirrors,
  ProviderError,
  providerRetryAfter,
  type BookMirror,
} from "./book-providers";
import {
  OPM_WEBCOMIC_ISSUER,
  OPM_WEBCOMIC_SOURCE,
  fetchOpmChapterCbz,
  isOpmWebcomicReleaseName,
  isOpmWebcomicTitle,
  opmChapterRef,
  opmWebcomicChapterForHit,
} from "./book-feed-opm";
import {
  bookFileParts,
  canonicalBookFile,
  isMangaNonComicForTitle,
  isMultiUnitTail,
  matchSeriesPrefix,
  nyaaMixedPack,
  packChapters,
  cutSubtitleText,
  parseMangaFile,
  specialChapterMarker,
  stripLeadingTags,
  stripTrailingRevision,
  untagTitleName,
  validMangaYear,
  validUnit,
  wrongLanguage,
} from "./book-feed-match";
import { normalizeBook } from "./book-normalize";
import {
  inspectBook,
  openBookZip,
  packBook,
  sanitizeLogValue,
  unsafeError,
  validateImagePage,
} from "./books";
import { catalog, normalize, type Title } from "./catalog";
import { discoveryDailyBudget, isMangaAnthology } from "./discovery";
import { log } from "./log";
import { bind, validateIdentity } from "./intake";
import { megaClient } from "./mega";
import { mangaFileEvidence, type Hit, type Target, type Verdict } from "./selection";
import {
  isMangaEditionAssetUnit,
  mangaEditionAssetUnit,
  selectMangaCollection,
  type MangaWholeEdition,
} from "./manga";
import { bounded } from "./providers";
import {
  component,
  MAX_BUFFERED_FILE_BYTES,
  readBoundedFile,
  Storage,
  verifiedFileHash,
} from "./storage";
import { admitDownload, releaseAdmission } from "./space";
import { DbMoveJournal } from "./import-move";
import { digest, type State } from "./state";
import {
  APP_STOPPED,
  OWNER_PAUSED,
  PixelDrain,
  QBittorrent,
  pixelDrainFetch,
  qbitStoppedByClient,
  resume,
  selectPack,
} from "./transfer";
import { ACTIVE_TRANSFER_STATES, LONG_STALL_MS } from "./staging";
import {
  comicListingFit,
  comicListingRejected,
  markerlessSingleBookWork,
  parseListingName,
  type ComicListingFit,
  type ComicListingFitContext,
} from "./comic-intake";

let collectGarbage: (() => void) | undefined;
function releaseDiscardedVolume() {
  if (!collectGarbage) {
    try {
      setFlagsFromString("--expose_gc");
      collectGarbage = runInNewContext("gc") as () => void;
    } catch {
      return;
    }
  }
  collectGarbage();
}
const BOOK_ACTIVE_TRANSFER_STATES = ACTIVE_TRANSFER_STATES.filter((state) => state !== "planned");
const BOOK_ACTIVE_TRANSFER_SQL = BOOK_ACTIVE_TRANSFER_STATES.map((state) => `'${state}'`).join(",");
import { finalizePixelDrainBudget, reservePixelDrainBudget } from "./pixeldrain-budget";
import type { Job } from "./search";
import {
  loadVerifiedEditionCatalogSync,
  parseComicCollectionRelease,
  verifiedComicCollection,
  type VerifiedEditionCatalog,
} from "./verified-editions";

export type BookKind = "comic" | "manga";

export type BookPlan = {
  book: true;
  title: string;
  year: number;
  kind: BookKind;
  season: number;
  unit: number;
  name: string;
  issuer?: string;
  quality?: number;
  source: "nyaa" | "pixeldrain" | "getcomics" | "opmwc";
  provider: string;
  identity?: string;
  infoHash?: string;
  // GetComics article path and provider hints for non-PixelDrain hosts.
  ref?: string;
  mirrors?: string[];
  sha256?: string;
  // Exact individual CBZ path selected from a multi-file Nyaa pack. When
  // absent, a single-file Nyaa torrent is expected instead.
  file?: string;
  ids?: string[];
  english?: true;
  // Verified collected-volume plan. The file covers the mapped chapter range
  // and binds through the same edition mapping.
  volume?: { number: number; first: number; last: number; edition: string };
  coverage?: number[];
  // A complete release of the right work can be selected without asking.
  complete?: boolean;
  // A markerless exact-title/year listing must prove it is one real book.
  markerless?: true;
  collectionRank?: number;
  // A finished manga edition whose complete volume file list fulfils the whole
  // request without inventing a volume-to-chapter mapping.
  wholeEdition?: MangaWholeEdition;
};

export type BookPlanFile = {
  file?: string;
  kind: "volume" | "chapter";
  number: number;
  coverage: number[];
  quality: number;
  editionId?: string;
  editionFirst?: number;
  editionLast?: number;
  editionQuality?: number;
};

export type BookOffer = { plan: BookPlan; unit: number };

type BookDecision = {
  units?: unknown;
  reasons?: unknown;
  outcome?: unknown;
  planFiles?: unknown;
  wholeEdition?: MangaWholeEdition;
};

type BookHit = Hit & { english?: unknown };

export function isBookPlan(value: unknown): value is BookPlan {
  return !!value && typeof value === "object" && (value as { book?: unknown }).book === true;
}

const MAX_PACK_BYTES = 64 * 1024 ** 3;
const MAX_PACK_DEPTH = 3;
const MAX_MIRROR_ATTEMPTS = 20;
const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const PIXEL_ID = /^[a-z0-9_-]{4,32}$/i;
const STOPPED = new Set(["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"]);
const WAITING = /^(?:forced)?metaDL$|^checking|^allocating$|^moving$|^queuedForChecking$/i;
const RUNNING = /^(?:downloading|stalledDL|queuedDL|forcedDL|uploading|stalledUP|queuedUP|forcedUP)$/i;
const ERROR_STATE = /^(?:error|missingFiles)$/i;
const NORMALIZE_ERRORS = new Set([
  "BAD_METADATA",
  "BAD_PAGE",
  "UNSAFE_ARCHIVE",
  "UNSAFE_IMAGE",
  "UNSAFE_PATH",
  "ARCHIVE_LIMIT",
  "BAD_MANIFEST",
  "CONTENT_INCOMPLETE",
  "CONTENT_WRONG_WORK",
  "CONTENT_TINY_PAGES",
  "CONTENT_MISMATCH",
]);

const validatedComicPage = new Map<string, Promise<string>>();

async function comicPackBook(
  title: Title,
  number: number,
  extracted: { unit: number; pages: { name: string; bytes: Buffer }[] }[],
): Promise<Buffer> {
  const files: Record<string, Uint8Array> = {};
  let index = 0;
  for (const issue of extracted) {
    for (const page of issue.pages) {
      const lowerName = page.name.toLowerCase();
      const cacheKey = digest(page.bytes);
      let pending = validatedComicPage.get(cacheKey);
      if (!pending) {
        pending = validateImagePage(page.bytes, lowerName);
        if (validatedComicPage.size >= 4000) validatedComicPage.clear();
        validatedComicPage.set(cacheKey, pending);
        pending.catch(() => validatedComicPage.delete(cacheKey));
      }
      const ext = await pending;
      if (
        !lowerName.endsWith("." + ext) &&
        !(ext === "jpeg" && lowerName.endsWith(".jpg"))
      )
        throw Error("BAD_PAGE");
      files[String(++index).padStart(4, "0") + "." + (ext === "jpeg" ? "jpg" : ext)] =
        page.bytes;
    }
  }
  const escapeXml = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  files["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>" +
      escapeXml(title.name) +
      "</Series><Number>" +
      number +
      "</Number><Year>" +
      title.year +
      "</Year><PageCount>" +
      index +
      "</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  return packBook(files);
}
const REJECT_REASONS = new Set([
  "different title",
  "special or unrelated edition",
  "ineligible video source",
  "episodic release",
  "wrong season",
  "no requested episodes",
  "collection instead of issues",
  "volume one missing",
  "not English",
  "possible spin-off",
  "spin-off or different title",
  "no requested units",
  "ambiguous alternate cut",
]);

function stalled(progress: number, previous: number, since: Date, now = Date.now()) {
  return progress <= previous && now - since.getTime() >= 1800000;
}

export const BOOK_RETRY_BASE_SECONDS = 300;
export const BOOK_RETRY_MAX_SECONDS = 4 * 3600;
export const BOOK_RETRY_LIMIT = 8;
const TEMPORARY_CODES = new Set([
  "PROVIDER_HTTP_5XX",
  "PROVIDER_TIMEOUT",
  "PROVIDER_TEMPORARY",
  "RATE_LIMIT",
  "PROVIDER_DNS",
  "COOLDOWN",
  "BUDGET",
]);
function temporaryProviderError(error: unknown): error is Error {
  return error instanceof Error && TEMPORARY_CODES.has(error.message);
}
export function providerRetryDelaySeconds(failures: number, retryAfterSeconds?: number) {
  const exponent = Math.max(0, Math.min(10, failures - 1));
  const backoff = Math.min(BOOK_RETRY_MAX_SECONDS, BOOK_RETRY_BASE_SECONDS * 2 ** exponent);
  const retryAfter =
    typeof retryAfterSeconds === "number" &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : 0;
  return Math.max(backoff, retryAfter);
}
function hostKeyForUrl(raw: string): string | undefined {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (
      host === "getcomics.org" ||
      host === "www.getcomics.org" ||
      host === "light.getcomics.info" ||
      host === "shadow.getcomics.info"
    )
      return "getcomics";
    if (host === "nyaa.si" || host === "www.nyaa.si") return "nyaa";
    if (host === "pixeldrain.com" || host === "www.pixeldrain.com") return "pixeldrain";
    return host;
  } catch {
    return undefined;
  }
}
function hostKeyForMirror(mirror: BookMirror): string | undefined {
  if (mirror.kind === "pixeldrain") return "pixeldrain";
  return hostKeyForUrl(mirror.url);
}
function secondsUntilNextDay(now = Date.now()) {
  const date = new Date(now);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function releaseName(name: string) {
  return name
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .normalize("NFKC")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
    .trim();
}

function cleanReleaseName(name: string) {
  return releaseName(name)
    .replace(/\s+(?:cbz|cbr|zip|rar)$/i, "")
    .trim();
}

function multipleRuns(title: Title) {
  const names = new Set([title.name, ...title.aliases].map(normalize).filter(Boolean));
  return catalog.some(
    (other) =>
      other.kind === title.kind &&
      other.year !== title.year &&
      [other.name, ...other.aliases].some((name) => names.has(normalize(name))),
  );
}

function ongoingComic(title: Title, year: number) {
  if (title.kind !== "comic" || title.retired || year <= title.year || multipleRuns(title)) return false;
  const meta = title as Title & { finished?: boolean; ongoing?: boolean; status?: string };
  if (typeof meta.finished === "boolean") return meta.finished === false;
  if (meta.ongoing !== undefined) return meta.ongoing === true;
  if (typeof meta.status === "string")
    return /^(?:ongoing|continuing|running|present)$/i.test(meta.status.trim());
  // Match discovery policy for built-in catalog titles without explicit status:
  // only a recent known unique run is considered ongoing.
  return (
    year - title.year <= 2 &&
    catalog.some(
      (other) => other.id === title.id && other.year === title.year && other.kind === title.kind,
    )
  );
}

function releaseYear(cleaned: string) {
  const match = cleaned.match(/\b((?:19|20)\d{2})\b/);
  return match ? Number(match[1]) : undefined;
}

function yearAllowed(target: Target, cleaned: string) {
  if (target.data.kind !== "comic") return true;
  const year = releaseYear(cleaned);
  if (!year || year === target.data.year) return true;
  if (year < target.data.year) return false;
  return ongoingComic(target.data, year);
}

function titleBoundary(kind: Title["kind"], series: string, alias: string) {
  if (!series.startsWith(alias)) return false;
  const rest = series.slice(alias.length);
  if (!rest) return true;
  if (/^\d/.test(rest)) return true;
  if (kind === "comic")
    return (
      /^(?:digital|edition|colored)(?:\d|$)/.test(rest) ||
      /^(?:digital|edition|colored)(?:issue|part|no|number|\d)/.test(rest)
    );
  return (
    /^(?:c|ch|chap|chaps|chapter|chapters|v|vol|volume|digital|edition|colored)(?:\d|$)/.test(rest) ||
    /^(?:digital|edition|colored)(?:c|ch|chap|chaps|chapter|chapters|v|vol|volume|issue|part|no|number|\d)/.test(rest)
  );
}

const BARE_MANGA_CHAPTER = /(?<![\p{L}\p{N}])#?\s*(\d+(?:\.\d+)?)(?![\p{L}\p{N}])/gu;
const MANGA_CHAPTER_MARKER = /\b(?:chapters?|chaps?|ch\.?|c)\.?\s*#?\s*(\d+(?:\.\d+)?)/i;
const MANGA_YEAR_NUMBER = /^(?:19|20)\d{2}$/;
const MANGA_NON_SINGLE =
  /\b(?:batch|pack|packs|complete|compilation|collection|collected|omnibus|tankobon|all[-\s]?in[-\s]?one|vol(?:ume)?\.?\s*\d)\b/i;

function bareMangaTail(rest: string, allowedYear?: number) {
  if (/^(?:[A-Za-z0-9._]|[-_][A-Za-z])/.test(rest)) return false;
  const cleanRest = stripTrailingRevision(rest);
  if (specialChapterMarker(cleanRest)) return false;
  const metadataRest = cutSubtitleText(cleanRest);
  if (/\bv\d+\b/i.test(metadataRest)) return false;
  if (isMultiUnitTail(metadataRest, allowedYear) || MANGA_CHAPTER_MARKER.test(metadataRest))
    return false;
  const stripped = metadataRest
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ");
  return !/\d/.test(stripped);
}

function bareMangaChapter(target: Target, raw: string) {
  const title = target.data;
  if (title.kind !== "manga") return;
  const cleaned = cleanReleaseName(raw);
  if (!cleaned || wrongLanguage(raw, title) || wrongLanguage(cleaned, title)) return;
  if (MANGA_NON_SINGLE.test(cleaned)) return;
  for (const token of cleaned.matchAll(BARE_MANGA_CHAPTER)) {
    if (token.index === undefined) continue;
    const prefix = cleaned
      .slice(0, token.index)
      .replace(/[\s,;:#-]+$/g, "")
      .trim();
    if (!prefix) continue;
    const series = matchSeriesPrefix(prefix, title);
    if (!series) continue;
    if (series.year !== undefined && !validMangaYear(series.year, title.year)) return;
    const digits = token[1].replace(/^0+(?=\d)/, "");
    if (MANGA_YEAR_NUMBER.test(digits)) continue;
    const unit = validUnit(digits);
    if (unit === undefined) return;
    const rest = cleaned.slice(token.index + token[0].length);
    if (!bareMangaTail(rest, title.year)) return;
    return { unit, name: `${prefix} ${token[1]}${rest}`.trim() };
  }
  return;
}

function matchesTitle(target: Target, name: string) {
  // Known weekly anthologies never carry the series title. Acceptance is
  // deferred to exact chapter-file evidence for the requested units.
  if (target.data.kind === "manga" && isMangaAnthology(name)) return true;
  const effective =
    target.data.kind === "manga" ? (name.split(/[\\/]/).at(-1) ?? name) : name;
  const tagged =
    target.data.kind === "manga"
      ? (untagTitleName(target.data, effective) ?? stripLeadingTags(effective))
      : undefined;
  const cleaned = cleanReleaseName(tagged ?? effective);
  const series = normalize(cleaned);
  const aliases = [target.data.name, ...target.data.aliases]
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!aliases.some((alias) => titleBoundary(target.data.kind, series, alias))) return false;
  if (target.data.kind === "manga") {
    if (bareMangaChapter(target, tagged ?? effective)) return true;
    const prefix = cleaned.split(/\b(?:v(?:ol(?:ume)?)?|c(?:h(?:ap(?:ter)?)?)?s?)\s*\d|\(\d{4}\)|\[/i)[0];
    if (!aliases.includes(normalize(prefix)) && !/digital|edition|colored/i.test(prefix)) return false;
  }
  if (target.data.kind === "comic" && !yearAllowed(target, cleaned)) return false;
  return true;
}

function exactIssueUnit(target: Target, name: string): number | undefined {
  const kind = target.data.kind;
  const leafName = kind === "manga" ? (name.split(/[\\/]/).at(-1) ?? name) : name;
  const tagged = kind === "manga" ? untagTitleName(target.data, leafName) : undefined;
  const effective =
    tagged ?? (kind === "manga" ? stripLeadingTags(leafName) : leafName);
  const cleaned = cleanReleaseName(effective);
  if (kind === "manga") {
    if (/\b(?:c|ch|chap|chaps|chapter|chapters)\.?\s*#?\s*0*\d+\s*\.\s*\d+/i.test(effective))
      return;
    const pattern = /\b(?:c|ch|chap|chaps|chapter|chapters)\.?\s*#?\s*0*(\d+)(\.\d+)?/gi;
    const matches = [...cleaned.matchAll(pattern)];
    if (matches.length > 1) return;
    if (!matches.length) return bareMangaChapter(target, effective)?.unit;
    const match = matches[0];
    if (match[2] !== undefined) return;
    const unit = Number(match[1]);
    if (!Number.isSafeInteger(unit) || unit <= 0) return;
    const end = (match.index ?? 0) + match[0].length;
    if (
      /^\s*(?:[-~+&,/]|\band\b)\s*(?:(?:c|ch|chap|chaps|chapter|chapters)\.?\s*)?#?\s*\d/i.test(
        cleaned.slice(end),
      )
    )
      return;
    return unit;
  }
  if (/(?:^|[^\p{L}\p{N}])\d{1,4}\s*-\s*\d{1,4}(?=$|[^\p{L}\p{N}])/u.test(cleaned)) return;
  const explicit = [...cleaned.matchAll(/#\s*0*(\d{1,5})(?!\d)/g)];
  if (explicit.length) {
    if (explicit.length !== 1) return;
    const unit = Number(explicit[0][1]);
    return Number.isSafeInteger(unit) && unit > 0 ? unit : undefined;
  }
  const labeled = [...cleaned.matchAll(/\b(?:issue|no|number)\.?\s*#?\s*0*(\d{1,5})(?!\d)/gi)];
  if (labeled.length) {
    if (labeled.length !== 1) return;
    const unit = Number(labeled[0][1]);
    return Number.isSafeInteger(unit) && unit > 0 ? unit : undefined;
  }
  const issues: number[] = [];
  for (const token of cleaned.matchAll(/(?<![\p{L}\p{N}])0*(\d{1,5})(?![\p{L}\p{N}])/gu)) {
    const raw = token[0];
    if (raw.length === 4 && /^(?:19|20)\d{2}$/.test(raw)) continue;
    const unit = Number(raw);
    if (Number.isSafeInteger(unit) && unit > 0) issues.push(unit);
  }
  return issues.length === 1 ? issues[0] : undefined;
}

export function bookEnglishEvidence(release: Hit) {
  return release.language === "en" || (release as BookHit).english === true;
}

function bookPath(value: unknown) {
  return bookFileParts(value);
}

function pixelIds(hit: Hit) {
  const mirrors = Array.isArray(hit.mirrors) ? hit.mirrors : [];
  const ids: string[] = [];
  for (const mirror of mirrors) {
    if (typeof mirror !== "string" || !mirror.startsWith("pixeldrain:")) continue;
    const id = mirror.slice("pixeldrain:".length);
    if (!PIXEL_ID.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === 3) break;
  }
  return ids;
}

function getComicsMirrorHints(release: Hit) {
  if (!Array.isArray(release.mirrors)) return [];
  const mirrors: string[] = [];
  for (const raw of release.mirrors.slice(0, 20)) {
    if (typeof raw !== "string" || !raw || raw.length > 2048) continue;
    if (/[\p{Cc}\p{Cf}]/u.test(raw)) continue;
    if (!mirrors.includes(raw)) mirrors.push(raw);
  }
  return mirrors;
}

type GetComicsSource =
  | { source: "pixeldrain"; ids: string[]; ref?: string; mirrors?: string[] }
  | { source: "getcomics"; ref: string; mirrors: string[] };

function getComicsSource(
  release: Hit,
  options: { allowMissingMirrors?: boolean } = {},
): GetComicsSource | undefined {
  if (release.provider !== "getcomics") return;
  const mirrors = getComicsMirrorHints(release);
  const pixel = pixelIds(release);
  const ref =
    typeof release.ref === "string" &&
    /^\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(release.ref) &&
    !/^\/dls\//i.test(release.ref)
      ? release.ref
      : undefined;
  if (pixel.length) {
    return {
      source: "pixeldrain",
      ids: pixel,
      ...(ref ? { ref } : {}),
      ...(mirrors.length ? { mirrors } : {}),
    };
  }
  if (!ref) return;
  if (!mirrors.length) {
    // Detail enrichment can leave a valid article reference without stored
    // mirror hints. Collection offers may resolve that article page at
    // transfer time, but only when explicitly allowed by the caller.
    if (!options.allowMissingMirrors) return;
    return { source: "getcomics", ref, mirrors };
  }
  // At least one hint or resolvable article path must exist. "intermediate page"
  // and "mega (manual)" hints are resolved to real host links at transfer time.
  const hasHint =
    mirrors.length > 0 &&
    (mirrors.some((mirror) => mirror !== "intermediate page") ||
      mirrors.includes("intermediate page"));
  if (!hasHint) return;
  return { source: "getcomics", ref, mirrors };
}

function isNyaa(hit: Hit) {
  return (
    hit.provider === "nyaa" || (hit.provider === "prowlarr" && /^nyaa(?:\.si)?$/i.test(hit.origin ?? ""))
  );
}

function canonicalReleaseFiles(release: Hit) {
  if (!Array.isArray(release.files)) return [];
  return release.files.flatMap((file) => {
    const canonical = canonicalBookFile(file);
    return canonical && bookPath(canonical) ? [canonical] : [];
  });
}

function releaseFileLeaf(file: string) {
  return file.split("/").at(-1) ?? file;
}

function matchReleaseFile(canonicalFiles: readonly string[], requested: string) {
  const wanted = requested.toLowerCase();
  const exact = canonicalFiles.filter((file) => file.toLowerCase() === wanted);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return;
  const leaf = releaseFileLeaf(requested).toLowerCase();
  const matches = canonicalFiles.filter(
    (file) => releaseFileLeaf(file).toLowerCase() === leaf,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function explicitYearList(value: string) {
  return [...value.matchAll(/\b((?:19|20)\d{2})\b/g)].map((match) => Number(match[1]));
}

// Weekly anthology packs name their year; an individual chapter file that also
// states a year must agree with the pack's year. Files without a year remain
// acceptable (many real files omit it).
function anthologyFileYearConsistent(releaseName: string, file: string) {
  const releaseYears = explicitYearList(releaseName);
  if (!releaseYears.length) return true;
  const fileYears = explicitYearList(file.split("/").at(-1) ?? file);
  if (!fileYears.length) return true;
  return fileYears.some((year) => releaseYears.includes(year));
}

function positiveUnitList(value: unknown, max = 500) {
  if (!Array.isArray(value) || !value.length || value.length > max) return;
  const units: number[] = [];
  for (const unit of value) {
    if (!Number.isSafeInteger(unit) || (unit as number) < 1 || (unit as number) > 100000)
      return;
    if (!units.includes(unit as number)) units.push(unit as number);
  }
  return units.sort((a, b) => a - b);
}

function decisionPlanFiles(decision: BookDecision | null | undefined): BookPlanFile[] | undefined {
  if (!decision || !Array.isArray(decision.planFiles) || !decision.planFiles.length) return;
  const files: BookPlanFile[] = [];
  for (const raw of decision.planFiles.slice(0, 300)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const kind = entry.kind === "volume" || entry.kind === "chapter" ? entry.kind : undefined;
    const number = entry.number;
    const coverage = positiveUnitList(entry.coverage, 500);
    const quality = entry.quality;
    const file = typeof entry.file === "string" ? canonicalBookFile(entry.file) : undefined;
    if (
      !kind ||
      !Number.isSafeInteger(number) ||
      (number as number) < 1 ||
      (number as number) > 100000 ||
      !coverage ||
      typeof quality !== "number" ||
      !Number.isFinite(quality) ||
      (file && !bookPath(file))
    )
      continue;
    const editionId =
      typeof entry.editionId === "string" && /^[A-Za-z0-9._-]{1,90}$/.test(entry.editionId)
        ? entry.editionId
        : undefined;
    const editionFirst = Number.isSafeInteger(entry.editionFirst)
      ? (entry.editionFirst as number)
      : undefined;
    const editionLast = Number.isSafeInteger(entry.editionLast)
      ? (entry.editionLast as number)
      : undefined;
    const editionQuality =
      Number.isSafeInteger(entry.editionQuality) &&
      (entry.editionQuality as number) >= 0 &&
      (entry.editionQuality as number) <= 100
        ? (entry.editionQuality as number)
        : undefined;
    if (
      kind === "volume" &&
      (!editionId ||
        !editionFirst ||
        !editionLast ||
        editionFirst < 1 ||
        editionLast < editionFirst ||
        editionLast - editionFirst > 500 ||
        !coverage.every((unit) => unit >= editionFirst && unit <= editionLast))
    )
      continue;
    files.push({
      ...(file ? { file } : {}),
      kind,
      number: number as number,
      coverage,
      quality,
      ...(editionId ? { editionId } : {}),
      ...(editionFirst ? { editionFirst } : {}),
      ...(editionLast ? { editionLast } : {}),
      ...(editionQuality !== undefined ? { editionQuality } : {}),
    });
  }
  return files.length ? files.slice(0, 300) : undefined;
}

function collectionPlan(
  target: Target,
  release: Hit,
  entry: BookPlanFile,
): BookOffer | undefined {
  if (!isNyaa(release)) return;
  if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
  if (release.seeds === 0) return;
  const evidence = bookEnglishEvidence(release);
  if (!evidence) return;
  const canonicalFiles = canonicalReleaseFiles(release);
  const filesPresent = Array.isArray(release.files) && release.files.length > 0;
  let selectedFile: string | undefined;
  if (filesPresent) {
    if (!entry.file) return;
    const matched = matchReleaseFile(canonicalFiles, entry.file);
    if (!matched) return;
    selectedFile = releaseFileLeaf(matched);
  }
  const available = new Set(target.availableUnits ?? []);
  const anchors = target.units
    .filter((unit) => entry.coverage.includes(unit) && !available.has(unit))
    .sort((a, b) => a - b);
  const unit =
    anchors[0] ??
    entry.coverage
      .filter((unit) => target.units.includes(unit))
      .sort((a, b) => a - b)[0];
  if (!unit) return;
  if (filesPresent && canonicalFiles.length === 0) return;
  const anthology = isMangaAnthology(release.name);
  if (
    anthology &&
    entry.file &&
    entry.kind === "chapter" &&
    !anthologyFileYearConsistent(release.name, entry.file)
  )
    return;
  const verifiedChapter =
    anthology &&
    entry.kind === "chapter" &&
    entry.number === unit &&
    entry.coverage.length === 1 &&
    entry.coverage[0] === unit &&
    !!entry.file &&
    !available.has(unit) &&
    target.units.includes(unit) &&
    bookEnglishEvidence(release) &&
    !wrongLanguage(entry.file, target.data);
  const plan: BookPlan = {
    book: true,
    title: target.data.id,
    year: target.data.year,
    kind: target.data.kind as BookKind,
    season: target.season,
    unit,
    name: release.name,
    ...(release.issuer ? { issuer: release.issuer } : {}),
    quality: entry.quality,
    source: "nyaa",
    provider: release.provider,
    ...(release.issuer ? { identity: release.provider + "/" + release.issuer } : {}),
    infoHash: release.infoHash,
    ...(filesPresent && selectedFile ? { file: selectedFile } : {}),
    english: true,
    coverage: entry.coverage,
    ...(verifiedChapter ? { complete: true } : {}),
    ...(entry.kind === "volume" && entry.editionId && entry.editionFirst && entry.editionLast
      ? {
          volume: {
            number: entry.number,
            first: entry.editionFirst,
            last: entry.editionLast,
            edition: entry.editionId,
          },
        }
      : {}),
  };
  return { plan, unit };
}

function defaultVerifiedCatalog(): VerifiedEditionCatalog | undefined {
  try {
    return loadVerifiedEditionCatalogSync();
  } catch {
    return undefined;
  }
}

const GRAPHIC_NOVEL_MARKER = /\b(?:gn|graphic\s+novels?)\b/i;

function comicCollectionOffer(
  target: Target,
  release: Hit,
  catalog?: VerifiedEditionCatalog,
  fit?: ComicListingFit,
  parsedOverride?: ReturnType<typeof parseComicCollectionRelease>,
  context?: ComicListingFitContext,
): BookOffer | undefined {
  if (target.data.kind !== "comic") return;
  const parsed = parsedOverride ?? parseComicCollectionRelease(target.data, release.name);
  if (!parsed) return;
  if (fit && (!fit.workMatch || !fit.yearOk)) return;
  const verified = catalog ? verifiedComicCollection(catalog, target.data, parsed) : undefined;
  const listingIssues = verified
    ? undefined
    : parsed.issues?.length
      ? parsed.issues
      : fit?.range
        ? Array.from(
            { length: fit.range[1] - fit.range[0] + 1 },
            (_, index) => fit.range![0] + index,
          )
        : undefined;
  // Owner directive 1a: an explicit one-shot graphic-novel marker with no
  // listed issues or volume maps to a single book unit without a catalog entry.
  // A markerless exact-title/year GetComics listing (e.g. "Arkham Asylum –
  // A Serious House on Serious Earth (1989)") is also that single work when
  // the catalog records a finished single released unit; serialized or
  // still-ongoing runs stay out.
  const markerless =
    !verified &&
    !listingIssues?.length &&
    parsed.volume === undefined &&
    parsed.kind === undefined &&
    markerlessSingleBookWork(target.data, release.name, target.units, context);
  const oneShotGraphicNovel =
    !verified &&
    !listingIssues?.length &&
    parsed.volume === undefined &&
    ((parsed.kind === "collection" && GRAPHIC_NOVEL_MARKER.test(release.name)) ||
      (parsed.kind === undefined &&
        (markerless ||
          (target.data.finished === true && target.data.released === 1))));
  // Owner directive 2a: a GetComics listing that states a run covering the
  // requested units is trusted as verified contents even without a catalog
  // entry, including when multiple catalog collections conflict. Extra listed
  // issues (e.g. #0, or the sibling split request's units in #1-4) are allowed;
  // a listing missing any requested unit is rejected.
  const trustedIssues = verified
    ? undefined
    : listingIssues?.length
      ? listingIssues
      : oneShotGraphicNovel
        ? [1]
        : undefined;
  if (!verified && !trustedIssues?.length) return;
  const stated = trustedIssues
    ? [...new Set(trustedIssues)].sort((a, b) => a - b)
    : undefined;
  const requested = [...new Set(target.units)].sort((a, b) => a - b);
  if (!requested.length) return;
  if (stated && !requested.every((unit) => stated.includes(unit))) return;
  const listed = stated?.filter((unit) => unit >= 1);
  if (stated && !listed?.length) return;
  const year = releaseYear(cleanReleaseName(release.name));
  const editionYear = verified ? Number(verified.edition.released.slice(0, 4)) : undefined;
  // An unverified stated-run collection may carry its first collected edition
  // year (series year + 1); unrelated later years remain wrong-run rejections.
  const listedCollectionYear =
    !verified &&
    !!listingIssues?.length &&
    year !== undefined &&
    year === target.data.year + 1;
  if (
    fit
      ? !fit.yearOk
      : year !== undefined &&
        year !== target.data.year &&
        year !== editionYear &&
        !listedCollectionYear &&
        !ongoingComic(target.data, year)
  )
    return;
  const units = verified ? verified.units : (listed as number[]);
  const first = verified ? verified.edition.start : (units[0] as number);
  const last = verified ? verified.edition.end : (units[units.length - 1] as number);
  const volumeNumber = parsed.volume ?? (verified ? verified.edition.volume : 1);
  if (
    typeof volumeNumber !== "number" ||
    !Number.isSafeInteger(volumeNumber) ||
    volumeNumber < 1
  )
    return;
  const editionId = verified
    ? verified.edition.id
    : "listing-" + (parsed.kind ?? "collection") + "-" + first + "-" + last;
  const quality = verified ? verified.edition.quality : (release.quality ?? 0);
  let source: "nyaa" | "pixeldrain" | "getcomics";
  let infoHash: string | undefined;
  let ids: string[] | undefined;
  let ref: string | undefined;
  let mirrors: string[] | undefined;
  if (isNyaa(release)) {
    if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
    if (release.files !== undefined) {
      if (!Array.isArray(release.files) || release.files.length !== 1) return;
      const canonical = canonicalBookFile(release.files[0]);
      if (!canonical || !bookPath(canonical)) return;
    }
    source = "nyaa";
    infoHash = release.infoHash;
  } else if (release.provider === "getcomics") {
    const provider = getComicsSource(release, { allowMissingMirrors: true });
    if (!provider) return;
    if (release.files !== undefined) {
      if (!Array.isArray(release.files) || release.files.length !== 1) return;
      const canonical = canonicalBookFile(release.files[0]);
      if (!canonical || !bookPath(canonical)) return;
    }
    source = provider.source;
    if (provider.source === "pixeldrain") {
      ids = provider.ids;
      ref = provider.ref;
      mirrors = provider.mirrors;
    } else {
      ref = provider.ref;
      mirrors = provider.mirrors.length ? provider.mirrors : undefined;
    }
  } else return;
  const coverage = units.filter((unit) => target.units.includes(unit));
  if (!coverage.length) return;
  const available = new Set(target.availableUnits ?? []);
  const unit = coverage.find((candidate) => !available.has(candidate)) ?? coverage[0];
  const plan: BookPlan = {
    book: true,
    title: target.data.id,
    year: target.data.year,
    kind: "comic",
    season: target.season,
    unit,
    name: release.name,
    ...(release.issuer ? { issuer: release.issuer } : {}),
    quality,
    source,
    provider: release.provider,
    ...(release.issuer ? { identity: release.provider + "/" + release.issuer } : {}),
    ...(infoHash ? { infoHash } : {}),
    ...(ids ? { ids } : {}),
    ...(ref ? { ref } : {}),
    ...(mirrors ? { mirrors } : {}),
    ...(release.sha256 && HEX64.test(release.sha256.toLowerCase())
      ? { sha256: release.sha256.toLowerCase() }
      : {}),
    english: true,
    coverage,
    ...(markerless ? { markerless: true as const } : {}),
    volume: {
      number: volumeNumber,
      first,
      last,
      edition: editionId,
    },
    complete: requested.every((unit) => coverage.includes(unit)),
    collectionRank:
      /\b(?:extras?|tpbs?|trade\s+paperback)\b/i.test(release.name) ||
      /\+\s*(?:tpb|vol|book|omnibus|extras)/i.test(release.name)
        ? 1
        : /\b(?:book|vol(?:ume)?)\.?\s*\d+\s*[-\u2013\u2014]\s*\d+/i.test(release.name) &&
            !/\bomnibus\b/i.test(release.name)
          ? 2
          : 0,
  };
  return { plan, unit };
}

function completeComicOffer(
  target: Target,
  release: Hit,
  fit?: ComicListingFit,
): BookOffer | undefined {
  if (target.data.kind !== "comic" || release.provider !== "getcomics") return;
  if (release.seeds === 0) return;
  const cleaned = releaseName(release.name)
    .replace(/\.(?:cbz|cbr|zip|rar|7z)$/i, "")
    .trim();
  if (!cleaned || /\bS\d{1,3}E\d{1,4}\b/i.test(cleaned)) return;
  const requested = [...new Set(target.units)].filter(
    (unit) => Number.isSafeInteger(unit) && unit > 0,
  );
  if (!requested.length) return;
  const f = fit ?? comicListingFit(target.data, release, requested);
  if (!f.workMatch || !f.yearOk) return;
  if (
    release.bytes !== undefined &&
    (!Number.isSafeInteger(release.bytes) || release.bytes < 1)
  )
    return;
  const provider = getComicsSource(release, { allowMissingMirrors: true });
  if (!provider) return;
  const base = {
    book: true as const,
    title: target.data.id,
    year: target.data.year,
    kind: "comic" as const,
    season: target.season,
    unit: requested[0] as number,
    name: release.name,
    ...(release.issuer ? { issuer: release.issuer } : {}),
    ...(release.issuer
      ? { identity: release.provider + "/" + release.issuer }
      : {}),
    quality: 0,
    provider: release.provider,
    ...(release.sha256 && HEX64.test(release.sha256.toLowerCase())
      ? { sha256: release.sha256.toLowerCase() }
      : {}),
    ...(provider.source === "pixeldrain"
      ? { source: "pixeldrain" as const, ids: provider.ids, ...(provider.ref ? { ref: provider.ref } : {}), ...(provider.mirrors ? { mirrors: provider.mirrors } : {}) }
      : { source: "getcomics" as const, ref: provider.ref, ...(provider.mirrors.length ? { mirrors: provider.mirrors } : {}) }),
    english: true as const,
    coverage: requested,
    complete: true,
  };
  if (f.range) {
    if (!f.full) return;
    const first = f.range[0];
    const last = f.range[1];
    const extras =
      /\b(?:extras?|tpbs?|trade\s+paperback)\b/i.test(cleaned) ||
      /\+\s*(?:tpb|vol|book|omnibus|extras)/i.test(cleaned) ||
      last - first + 1 > requested.length;
    return {
      plan: {
        ...base,
        coverage: requested,
        complete: true,
        volume: {
          number: 1,
          first,
          last,
          edition: "listing-collection-" + first + "-" + last,
        },
        collectionRank: extras ? 1 : 0,
      },
      unit: requested[0] as number,
    };
  }
  if (f.bookSet) {
    if (!f.full) return;
    const workEnd = Number.isSafeInteger(target.data.released)
      ? (target.data.released as number)
      : Math.max(...requested);
    if (workEnd < Math.max(...requested)) return;
    return {
      plan: {
        ...base,
        coverage: requested,
        complete: true,
        volume: {
          number: 1,
          first: 1,
          last: workEnd,
          edition: "listing-edition-" + f.bookSet.kind + "-1-" + f.bookSet.last,
        },
        collectionRank: 3,
      },
      unit: requested[0] as number,
    };
  }
  if (f.whole) {
    if (!f.full) return;
    const workEnd = Number.isSafeInteger(target.data.released)
      ? (target.data.released as number)
      : Math.max(...requested);
    if (workEnd < Math.max(...requested)) return;
    const kindLabel = /\bomnibus\b/i.test(cleaned)
      ? "omnibus"
      : /\bcompendium\b/i.test(cleaned)
        ? "compendium"
        : /\b(?:tpb|trade\s+paperback)\b/i.test(cleaned)
          ? "tpb"
          : /\b(?:hardcover|hc)\b/i.test(cleaned)
            ? "hardcover"
            : "collection";
    const extras =
      /\b(?:extras?|tpbs?|trade\s+paperback)\b/i.test(cleaned) ||
      /\+\s*(?:tpb|vol|book|omnibus|extras)/i.test(cleaned);
    return {
      plan: {
        ...base,
        coverage: requested,
        complete: true,
        volume: {
          number: 1,
          first: 1,
          last: workEnd,
          edition: "listing-" + kindLabel + "-1-" + workEnd,
        },
        collectionRank: extras ? 1 : 0,
      },
      unit: requested[0] as number,
    };
  }
  return;
}

function collectionBookOffer(
  target: Target,
  release: Hit,
  decision: BookDecision,
): BookOffer | undefined {
  const stored = decisionPlanFiles(decision);
  if (stored?.length) {
    const available = new Set(target.availableUnits ?? []);
    const missing = new Set(
      target.units.filter((unit) => Number.isSafeInteger(unit) && unit > 0 && !available.has(unit)),
    );
    const ordered = [...stored].sort(
      (a, b) => a.coverage[0] - b.coverage[0] || b.quality - a.quality || b.coverage.length - a.coverage.length,
    );
    for (const entry of ordered) {
      if (!entry.coverage.some((unit) => missing.has(unit))) continue;
      const offer = collectionPlan(target, release, entry);
      if (offer) return offer;
    }
    return;
  }
  let evidence = mangaFileEvidence(target, release);
  if (!evidence.candidates.length) {
    const bare = bareMangaChapter(target, release.name);
    if (!bare) return;
    const files = Array.isArray(release.files) ? release.files : [];
    if (files.length > 1) return;
    if (files.length === 1) {
      const canonical = canonicalBookFile(files[0]);
      if (!canonical || !bookPath(canonical)) return;
      const named = mangaFileEvidence(target, { ...release, name: bare.name, files: undefined });
      const candidate = named.candidates.find(
        (entry) =>
          entry.kind === "chapter" &&
          entry.number === bare.unit &&
          entry.coverage.length === 1 &&
          entry.coverage[0] === bare.unit,
      );
      if (!candidate) return;
      return collectionPlan(target, release, {
        file: canonical,
        kind: candidate.kind,
        number: candidate.number,
        coverage: candidate.coverage,
        quality: candidate.quality,
      });
    }
    evidence = mangaFileEvidence(target, { ...release, name: bare.name });
  }
  if (!evidence.candidates.length) return;
  const plan = selectMangaCollection({
    desiredUnits: target.units,
    availableUnits: target.availableUnits ?? [],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
    limit: Math.max(1, Math.min(500, target.units.length || 500)),
  });
  for (const selected of plan.selected) {
    const offer = collectionPlan(target, release, {
      ...(selected.file ? { file: selected.file } : {}),
      kind: selected.kind,
      number: selected.number,
      coverage: selected.coverage,
      quality: selected.quality,
      ...(selected.editionId ? { editionId: selected.editionId } : {}),
      ...(selected.editionFirst ? { editionFirst: selected.editionFirst } : {}),
      ...(selected.editionLast ? { editionLast: selected.editionLast } : {}),
      ...(selected.editionQuality !== undefined
        ? { editionQuality: selected.editionQuality }
        : {}),
    });
    if (offer && selected.adds.some((unit) => target.units.includes(unit))) return offer;
  }
  return;
}

export function bookOffer(
  target: Target,
  release: Hit,
  decision: BookDecision | null | undefined,
  pack = false,
  verifiedCatalog?: VerifiedEditionCatalog,
  fitContext?: ComicListingFitContext,
): BookOffer | undefined {
  if (target.data.kind !== "comic" && target.data.kind !== "manga") return;
  if (target.data.generated || target.data.retired) return;
  if (release.grant || release.extra || pack) return;
  if (release.seeds === 0) return;
  if (
    release.provider !== OPM_WEBCOMIC_SOURCE &&
    isOpmWebcomicReleaseName(release.name) &&
    !isOpmWebcomicTitle(target.data)
  )
    return;
  if (
    release.provider !== OPM_WEBCOMIC_SOURCE &&
    isOpmWebcomicTitle(target.data) &&
    !isOpmWebcomicReleaseName(release.name)
  )
    return;
  const anthology = target.data.kind === "manga" && isMangaAnthology(release.name);
  const mixedPack =
    target.data.kind === "manga" && (nyaaMixedPack(release.name, target.data) || anthology);
  const collection =
    target.data.kind === "manga" &&
    (!!target.mangaCollection || !!decisionPlanFiles(decision)?.length);
  // No book size ceiling. Malformed sizes are still rejected; actual transfer
  // sizes are validated by the downloader and archive checks.
  if (
    release.bytes !== undefined &&
    (!Number.isSafeInteger(release.bytes) || release.bytes < 1)
  )
    return;
  if (target.data.kind === "manga" && isMangaNonComicForTitle(target.data, release.name)) return;
  if (
    target.data.kind === "manga" &&
    ((release.language !== undefined && release.language !== "en") ||
      wrongLanguage(release.name, target.data))
  )
    return;
  if (
    target.data.kind === "comic" &&
    comicListingRejected(release.name, target.data)
  )
    return;
  if (
    /\b(trailer|teaser|featurette|sample|recap|creditless|ncop|nced|ova|oad|bonus only|annual|variant|team[- ]up|raws? only)\b/i.test(
      release.name,
    )
  )
    return;
  if (!decision) return;
  if (release.provider === OPM_WEBCOMIC_SOURCE) {
    if (target.data.kind !== "manga" || !isOpmWebcomicTitle(target.data)) return;
    const chapter = opmWebcomicChapterForHit(release);
    if (chapter === undefined) return;
    if (!target.units.includes(chapter)) return;
    if ((target.availableUnits ?? []).includes(chapter)) return;
    const issuer =
      typeof release.issuer === "string" && release.issuer
        ? release.issuer
        : OPM_WEBCOMIC_ISSUER;
    return {
      plan: {
        book: true,
        title: target.data.id,
        year: target.data.year,
        kind: "manga",
        season: target.season,
        unit: chapter,
        name: release.name,
        issuer,
        source: "opmwc",
        provider: release.provider,
        identity: release.provider + "/" + issuer,
        ref: opmChapterRef(chapter),
        english: true,
      },
      unit: chapter,
    };
  }
  if (target.data.kind === "manga" && decision.wholeEdition) {
    const whole = decision.wholeEdition;
    const owned = new Set(
      (target.availableUnits ?? []).filter(
        (unit) => Number.isSafeInteger(unit) && unit > 0 && unit <= 100000,
      ),
    );
    if (Array.isArray(target.requested))
      for (const unit of target.requested)
        if (Number.isSafeInteger(unit) && unit > 0 && unit <= 100000 && !target.units.includes(unit))
          owned.add(unit);
    if (owned.size) return;
    if (!isNyaa(release)) return;
    if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
    if (whole.id !== "whole-" + release.infoHash.slice(0, 12).toLowerCase()) return;
    if (!bookEnglishEvidence(release)) return;
    const canonical = canonicalReleaseFiles(release);
    if (
      whole.files.length !== whole.volumes ||
      whole.files.some((entry) => !matchReleaseFile(canonical, entry.file))
    )
      return;
    const requested = [...new Set(target.units)].filter(
      (unit) => Number.isSafeInteger(unit) && unit > 0,
    );
    if (!requested.length) return;
    const available = new Set(target.availableUnits ?? []);
    const unit = requested.find((value) => !available.has(value)) ?? requested[0];
    const quality = whole.measuredQuality ?? whole.quality;
    const plan: BookPlan = {
      book: true,
      title: target.data.id,
      year: target.data.year,
      kind: "manga",
      season: target.season,
      unit,
      name: release.name,
      ...(release.issuer ? { issuer: release.issuer } : {}),
      quality,
      source: "nyaa",
      provider: release.provider,
      ...(release.issuer ? { identity: release.provider + "/" + release.issuer } : {}),
      infoHash: release.infoHash,
      english: true,
      coverage: requested,
      complete: true,
      wholeEdition: whole,
    };
    return { plan, unit };
  }
  const reasons = Array.isArray(decision.reasons) ? decision.reasons.map(String) : [];
  // A verified comic collection (TPB/omnibus/etc.) binds its exact verified
  // issue range. Uploader collection claims are ignored; unverified or
  // wrong-edition collections never fall through to single-issue matching.
  let comicFit: ComicListingFit | undefined;
  if (target.data.kind === "comic") {
    const fit = comicListingFit(target.data, release, target.units, fitContext);
    comicFit = fit;
    if (fit.rejected || !fit.workMatch || !fit.yearOk) return;
    const markerlessListing =
      fit.markerless ||
      markerlessSingleBookWork(target.data, release.name, target.units, fitContext);
    const withMarkerless = (offer: BookOffer | undefined) =>
      offer && markerlessListing && !offer.plan.markerless
        ? { plan: { ...offer.plan, markerless: true as const }, unit: offer.unit }
        : offer;
    const parsed = parseComicCollectionRelease(target.data, release.name);
    if (parsed) {
      const catalog = verifiedCatalog ?? defaultVerifiedCatalog();
      const offer = comicCollectionOffer(target, release, catalog, fit, undefined, fitContext);
      // The verified offer already validates release year against either the
      // series year or the collected edition's verified release year.
      const blocked = reasons.some(
        (reason) =>
          REJECT_REASONS.has(reason) &&
          reason !== "collection instead of issues" &&
          reason !== "spin-off or different title",
      );
      if (offer && !blocked) return offer;
      if (!offer && !blocked) {
        const generic = completeComicOffer(target, release, fit);
        if (generic) return withMarkerless(generic);
      }
      return;
    }
    const listing = parseListingName({
      provider: release.provider,
      ref: release.ref,
      name: release.name,
    });
    if (
      listing?.kind === "edition" &&
      listing.collected &&
      listing.volumeFrom === 1 &&
      (listing.volumeTo ?? 1) > 1
    ) {
      const catalog = verifiedCatalog ?? defaultVerifiedCatalog();
      const format = (listing.format ?? "").toLowerCase();
      const kind = /omnibus/.test(format)
        ? "omnibus"
        : /compendium/.test(format)
          ? "compendium"
          : /tpb|trade/.test(format)
            ? "tpb"
            : /hardcover|hc/.test(format)
              ? "hardcover"
              : "collection";
      const offer = comicCollectionOffer(
        target,
        release,
        catalog,
        fit,
        { kind, volume: 1 },
        fitContext,
      );
      if (offer) return offer;
    }
    const complete = completeComicOffer(target, release, fit);
    if (complete) return withMarkerless(complete);
  }
  if (
    target.data.kind === "comic" &&
    /\b(?:tpb|trade paperback|omnibus|collected (?:edition|volume)|graphic novel|deluxe edition)\b/i.test(
      release.name,
    )
  )
    return;
  if (reasons.some((reason) => /alternate edition/i.test(reason))) return;
  if (decision.outcome === "reject") {
    if (anthology) {
      const titleOnly = new Set([
        "different title",
        "possible spin-off",
        "spin-off or different title",
      ]);
      if (reasons.some((reason) => REJECT_REASONS.has(reason) && !titleOnly.has(reason))) return;
    } else {
      if (!reasons.includes("wrong year or run")) return;
      if (reasons.some((reason) => REJECT_REASONS.has(reason))) return;
    }
  }
  if (!matchesTitle(target, release.name)) return;
  if (collection) return collectionBookOffer(target, release, decision);
  let unit = mixedPack ? undefined : exactIssueUnit(target, release.name);
  let selectedFile: string | undefined;
  if (mixedPack) {
    // A mixed volume/chapter pack is selectable only through one unambiguous
    // individual chapter file. Volume files, ranges, unrelated files and
    // duplicate chapter files never become candidates.
    if (!isNyaa(release)) return;
    if (!Array.isArray(release.files) || release.files.length < (anthology ? 1 : 2)) return;
    const requested = [...new Set(target.units.map(Number))]
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .sort((a, b) => a - b);
    const available = new Set(target.availableUnits ?? []);
    if (anthology) {
      if (!bookEnglishEvidence(release)) return;
      const chapters = new Map<number, string[]>();
      for (const raw of release.files) {
        const canonical = canonicalBookFile(raw);
        if (!canonical || !bookPath(canonical) || wrongLanguage(canonical, target.data)) continue;
        if (!anthologyFileYearConsistent(release.name, canonical)) continue;
        const parsed = parseMangaFile(target.data, canonical);
        if (!parsed || parsed.kind !== "chapter") continue;
        const list = chapters.get(parsed.number) ?? [];
        if (!list.includes(canonical)) list.push(canonical);
        chapters.set(parsed.number, list);
      }
      for (const n of requested) {
        if (available.has(n)) continue;
        const files = chapters.get(n);
        if (!files || files.length !== 1) continue;
        unit = n;
        selectedFile = files[0];
        break;
      }
    } else {
      const chapters = packChapters(target.data, release.files);
      for (const n of requested) {
        if (available.has(n)) continue;
        const files = chapters.get(n);
        if (!files || files.length !== 1) continue;
        if (!bookPath(files[0])) continue;
        unit = n;
        selectedFile = files[0];
        break;
      }
    }
    if (!unit || !selectedFile) return;
  } else if (!unit || !target.units.includes(unit)) return;
  const base = {
    book: true as const,
    title: target.data.id,
    year: target.data.year,
    kind: target.data.kind,
    season: target.season,
    unit,
    name: release.name,
    ...(release.issuer ? { issuer: release.issuer } : {}),
    ...(release.quality !== undefined ? { quality: release.quality } : {}),
    ...(bookEnglishEvidence(release) ? { english: true as const } : {}),
    provider: release.provider,
    ...(release.issuer ? { identity: release.provider + "/" + release.issuer } : {}),
    ...(comicFit ? { complete: comicFit.full } : {}),
  };
  if (isNyaa(release)) {
    if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
    if (release.files !== undefined && !mixedPack) {
      if (!Array.isArray(release.files) || release.files.length !== 1) return;
      if (!bookPath(release.files[0])) return;
      if (target.data.kind === "manga" && wrongLanguage(release.files[0], target.data)) return;
    }
    if (
      selectedFile &&
      target.data.kind === "manga" &&
      wrongLanguage(selectedFile, target.data)
    )
      return;
    return {
      plan: {
        ...base,
        source: "nyaa",
        infoHash: release.infoHash,
        ...(selectedFile ? { file: selectedFile } : {}),
        ...(anthology && selectedFile && bookEnglishEvidence(release)
          ? { coverage: [unit], complete: true }
          : {}),
      },
      unit,
    };
  }
  if (release.provider === "getcomics") {
    // A validated detail article reference resolves mirrors from that page at
    // transfer time, so missing stored mirror hints do not disqualify a single
    // issue offer (same rule as verified collections).
    const provider = getComicsSource(release, { allowMissingMirrors: true });
    if (!provider) return;
    const sha =
      release.sha256 && HEX64.test(release.sha256.toLowerCase())
        ? { sha256: release.sha256.toLowerCase() }
        : {};
    if (provider.source === "pixeldrain") {
      return {
        plan: {
          ...base,
          ...sha,
          ...(provider.ref ? { ref: provider.ref } : {}),
          ...(provider.mirrors ? { mirrors: provider.mirrors } : {}),
          source: "pixeldrain",
          ids: provider.ids,
        },
        unit,
      };
    }
    return {
      plan: {
        ...base,
        ...sha,
        source: "getcomics",
        ref: provider.ref,
        ...(provider.mirrors.length ? { mirrors: provider.mirrors } : {}),
      },
      unit,
    };
  }
}

function comicCoverageQuestion(target: Target, release: Hit): { units: number[]; reason: string } | undefined {
  if (target.data.kind !== "comic" || target.data.finished === false) return;
  if (comicListingRejected(release.name, target.data)) return;
  const cleaned = releaseName(release.name).replace(/\.(?:cbz|cbr|zip|rar|7z)$/i, "").trim();
  if (!cleaned || /\bS\d{1,3}E\d{1,4}\b/i.test(cleaned)) return;
  const series = normalize(cleaned);
  const aliases = [target.data.name, ...target.data.aliases]
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!aliases.some((alias) => series.startsWith(alias))) return;
  const yearMatch = cleaned.match(/\b((?:19|20)\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : undefined;
  const editionLike =
    /\b(?:tpb|trade\s+paperback|omnibus|deluxe|book|vol(?:ume)?|complete|collection|extras?|bonus|compendium|hardcover|library)\b/i.test(
      cleaned,
    );
  if (year !== undefined && year < target.data.year) return;
  if (year !== undefined && year !== target.data.year && !editionLike) return;
  const requested = [...new Set(target.units)].filter(
    (unit) => Number.isSafeInteger(unit) && unit > 0,
  );
  if (!requested.length) return;
  const ranges: [number, number][] = [];
  for (const match of cleaned.matchAll(/#\s*(\d+)(?:\s*[-\u2013~\u2014]\s*#?(\d+))?/g)) {
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first)
      ranges.push([first, last]);
  }
  if (ranges.length) {
    if (year !== undefined && year > target.data.year + 1) return;
    const covered = requested.filter((unit) =>
      ranges.some(([first, last]) => unit >= first && unit <= last),
    );
    if (covered.length === requested.length) {
      const extras =
        /\b(?:extras?|bonus|tpb|trade\s+paperback|omnibus|deluxe|collection|complete)\b/i.test(
          cleaned,
        ) || ranges.some(([first, last]) => last - first + 1 > requested.length);
      return {
        units: requested,
        reason: extras
          ? "complete pack includes extras or editions; confirmation required before download"
          : "complete collection confirmation required before download",
      };
    }
  }
  const volumeRange = cleaned.match(
    /\b(?:book|vol(?:ume)?|deluxe|tpb)\s*#?0*(\d+)\s*[-\u2013~\u2014]\s*(?:book|vol(?:ume)?)?\s*#?0*(\d+)\b/i,
  );
  if (volumeRange) {
    const first = Number(volumeRange[1]);
    const last = Number(volumeRange[2]);
    if (first === 1 && last >= 2 && last <= 500)
      return {
        units: [],
        reason: "edition/volume mapping uncertain; confirmation required before download",
      };
  }
  return;
}
export function bookDecision(
  target: Target,
  verdict: Verdict,
  verifiedCatalog?: VerifiedEditionCatalog,
  fitContext?: ComicListingFitContext,
): Verdict {
  if (target.data.kind !== "comic" && target.data.kind !== "manga") return verdict;
  const offer = bookOffer(target, verdict.hit, verdict, false, verifiedCatalog, fitContext);
  const anthologyOffer = !!offer && target.data.kind === "manga" && isMangaAnthology(offer.plan.name);
  const titleOnly = (reason: string) =>
    anthologyOffer &&
    (reason === "different title" ||
      reason === "possible spin-off" ||
      reason === "spin-off or different title");
  if (target.mangaCollection) {
    if (!offer) return verdict;
    return {
      ...verdict,
      outcome: "review",
      units: verdict.units.length ? verdict.units : [offer.unit],
      ...(offer.plan.wholeEdition ? { wholeEdition: offer.plan.wholeEdition } : {}),
      reasons: verdict.reasons.filter(
        (reason) =>
          reason !== "wrong year or run" &&
          reason !== "unit mapping required" &&
          reason !== "unknown coverage" &&
          !titleOnly(reason),
      ),
    };
  }
  if (!offer) {
    if (target.data.kind === "comic") {
      const question = comicCoverageQuestion(target, verdict.hit);
      if (question)
        return {
          ...verdict,
          outcome: "review",
          units: question.units,
          reasons: [...verdict.reasons, question.reason],
        };
    }
    return verdict;
  }
  const collection = target.data.kind === "comic" && !!offer.plan.volume;
  if (!collection && verdict.outcome === "review" && verdict.units.length === 1 && verdict.units[0] === offer.unit)
    return verdict;
  return {
    ...verdict,
    outcome: "review",
    units: collection ? (offer.plan.coverage ?? [offer.unit]) : [offer.unit],
    reasons: verdict.reasons.filter(
      (reason) =>
        reason !== "wrong year or run" &&
        reason !== "unit mapping required" &&
        reason !== "unknown coverage" &&
        !titleOnly(reason) &&
        !(collection && reason === "collection instead of issues") &&
        !(collection && reason === "spin-off or different title") &&
        !(collection && /alternate edition/i.test(reason)),
    ),
  };
}

function hasSelection(files: { index: number; priority?: number }[], wanted: number) {
  return files.every((file) => (file.index === wanted) === (file.priority ?? 0) > 0);
}

async function hasComicInfo(data: Buffer) {
  const zip = await openBookZip(data);
  let found = false;
  let count = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      zip.on("error", finish).once("end", () => finish());
      zip.on("entry", (entry: Entry) => {
        try {
          if (++count > 1000) return finish(Error("UNSAFE_ARCHIVE"));
          if (entry.fileName.toLowerCase().split("/").at(-1) === "comicinfo.xml") found = true;
          zip.readEntry();
        } catch (error) {
          finish(error);
        }
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return found;
}

type Download = {
  data: Buffer;
  bytes: number;
  path?: string;
  cbr?: boolean;
  torrentHash?: string;
  otherSelectedPaths?: string[];
};
type PixelInfo = { name: string; bytes: number; sha256: string };

const packQueues = new Map<string, Promise<void>>();

async function serialPack<T>(hash: string, run: () => Promise<T>): Promise<T> {
  const previous = packQueues.get(hash) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  packQueues.set(hash, tail);
  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
    if (packQueues.get(hash) === tail) packQueues.delete(hash);
  }
}

type ManagedFile = {
  name: string;
  index: number;
  size: number;
  priority?: number;
  progress?: number;
};

function managedTorrentRoot(torrent: unknown) {
  if (!torrent || typeof torrent !== "object") return undefined;
  const name = (torrent as { name?: unknown }).name;
  if (typeof name !== "string") return undefined;
  const root = canonicalBookFile(name);
  if (!root || root.length > 480 || root.includes("/")) return undefined;
  try {
    component(root);
  } catch {
    return undefined;
  }
  return root;
}

function managedPackFile(
  files: unknown,
  expected: string,
  rootName?: string,
  maxFileBytes?: number,
): ManagedFile {
  if (!Array.isArray(files) || !files.length || files.length > 5000) throw Error("UNSUPPORTED_PACK");
  const indexes = new Set<number>();
  const paths = new Set<string>();
  const leaves = new Set<string>();
  const entries: { file: ManagedFile; canonical: string; parts: string[] }[] = [];
  for (const raw of files) {
    if (!raw || typeof raw !== "object") throw Error("BAD_MANIFEST");
    const file = raw as Record<string, unknown>;
    if (typeof file.name !== "string") throw Error("BAD_MANIFEST");
    const canonical = canonicalBookFile(file.name);
    if (!canonical || canonical.length > 480) throw Error("BAD_MANIFEST");
    const parts = canonical.split("/");
    if (!parts.length || parts.some((part) => !part) || parts.length > MAX_PACK_DEPTH)
      throw Error("BAD_MANIFEST");
    try {
      for (const part of parts) component(part);
    } catch {
      throw Error("BAD_MANIFEST");
    }
    if (
      !Number.isSafeInteger(file.index) ||
      (file.index as number) < 0 ||
      (file.index as number) > 2147483647 ||
      !Number.isSafeInteger(file.size) ||
      (file.size as number) < 1 ||
      (file.size as number) > MAX_PACK_BYTES
    )
      throw Error("BAD_MANIFEST");
    const index = file.index as number;
    if (indexes.has(index)) throw Error("BAD_MANIFEST");
    indexes.add(index);
    const key = canonical.toLowerCase();
    if (paths.has(key)) throw Error("BAD_MANIFEST");
    paths.add(key);
    const leaf = (parts.at(-1) as string).toLowerCase();
    if (leaves.has(leaf)) throw Error("BAD_MANIFEST");
    leaves.add(leaf);
    entries.push({
      file: {
        name: file.name,
        index,
        size: file.size as number,
        ...(typeof file.priority === "number" ? { priority: file.priority } : {}),
        ...(typeof file.progress === "number" ? { progress: file.progress } : {}),
      },
      canonical,
      parts,
    });
  }
  const flat = entries.every((entry) => entry.parts.length === 1);
  const rooted =
    !!rootName &&
    entries.every(
      (entry) =>
        entry.parts.length >= 2 &&
        entry.parts.length <= MAX_PACK_DEPTH &&
        entry.parts[0] === rootName,
    );
  if (!flat && !rooted) throw Error("BAD_MANIFEST");
  const expectedParts = expected.split("/");
  let matches: typeof entries;
  if (flat) {
    matches = entries.filter((entry) => entry.canonical === expected);
  } else {
    if (expectedParts.length !== 1 || expectedParts.some((part) => !part))
      throw Error("BAD_MANIFEST");
    matches = entries.filter((entry) => entry.parts.at(-1) === expected);
  }
  if (matches.length !== 1) throw Error("BAD_MANIFEST");
  const selected = matches[0].file;
  if (
    !bookPath(selected.name) ||
    (maxFileBytes !== undefined && selected.size > maxFileBytes)
  )
    throw Error("BAD_MANIFEST");
  return selected;
}

export class BookAcquisition {
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
    private http: typeof fetch = fetch,
    private resolver?: (host: string) => Promise<string[]>,
  ) {}

  private async retryGate(job: Job) {
    const row = (
      await this.state.pool.query(
        "select failures,changed from acquisition_steps where asset=$1 and request=$2 and key=$3 and revision=$4",
        [job.asset, job.request, job.key, job.revision],
      )
    ).rows[0] as { failures?: unknown; changed?: Date | string } | undefined;
    if (!row) return false;
    const failures = Number(row.failures ?? 0);
    if (failures <= 0) return false;
    const changed =
      row.changed instanceof Date ? row.changed.getTime() : Date.parse(String(row.changed ?? ""));
    return Number.isFinite(changed) && changed > Date.now();
  }

  private async opmPausedSeconds() {
    const row = (
      await this.state.pool.query(
        "select greatest(0, ceil(extract(epoch from (max(paused_until)-now()))))::int seconds from discovery_health where provider=$1 and paused_until>now()",
        [OPM_WEBCOMIC_SOURCE],
      )
    ).rows[0] as { seconds?: unknown } | undefined;
    const seconds = Number(row?.seconds ?? 0);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  private async reserveHost(request: string, host: string) {
    const slot = await this.state.tx(async (db) => {
      const state = await db.query(
        "select greatest(0, ceil(extract(epoch from (max(paused_until)-now()))))::int seconds from discovery_health where (provider=$1 or (split_part(provider,'-',1)=$2 and last_error in ('RATE_LIMIT','ACCESS_REQUIRED'))) and paused_until>now()",
        [host, host],
      );
      const paused = Number((state.rows[0] as { seconds?: unknown } | undefined)?.seconds ?? 0);
      if (paused > 0) throw new ProviderError("COOLDOWN", paused);
      const quota = await db.query(
        "insert into acquisition_budget values($1,$2,current_date,1) on conflict(provider,request,day) do update set used=acquisition_budget.used+1 where acquisition_budget.used<$3 returning used",
        [host, request, discoveryDailyBudget(host)],
      );
      if (!quota.rowCount) throw new ProviderError("BUDGET", secondsUntilNextDay());
      return (
        await db.query(
          "insert into discovery_clock values($1,clock_timestamp()+$2*interval '1 millisecond') on conflict(host) do update set next_at=greatest(discovery_clock.next_at,clock_timestamp())+$2*interval '1 millisecond' returning extract(epoch from (next_at-clock_timestamp()))*1000-$2 delay",
          [host, host === "nyaa" ? 5500 : 1000],
        )
      ).rows[0].delay;
    });
    if (slot > 0) await wait(Math.ceil(Number(slot)));
  }

  private async handleTemporary(job: Job, error: Error): Promise<"pending"> {
    const host = (error as ProviderError).host;
    const retryAfter = providerRetryAfter(error);
    const current = await this.state.pool.query(
      "select failures from acquisition_steps where asset=$1 and request=$2 and key=$3 and revision=$4",
      [job.asset, job.request, job.key, job.revision],
    );
    const failures =
      Number((current.rows[0] as { failures?: unknown } | undefined)?.failures ?? 0) + 1;
    const delay = providerRetryDelaySeconds(failures, retryAfter);
    if (host && !["COOLDOWN", "BUDGET"].includes(error.message)) {
      await this.state.pool.query(
        "insert into discovery_health(provider,last_error,failures,paused_until) values($1,$2,1,now()+$3*interval '1 second') on conflict(provider) do update set failures=discovery_health.failures+1,last_error=$2,paused_until=greatest(coalesce(discovery_health.paused_until,now()),now()+$3*interval '1 second') returning failures",
        [host, error.message, delay],
      );
    }
    if (typeof this.state.event === "function") {
      try {
        await this.state.event(error.message, job.asset, "book");
      } catch {
        // Recording the safe status class must not hide the retry.
      }
    }
    const exhausted = failures >= BOOK_RETRY_LIMIT;
    await this.state.pool.query(
      "update acquisition_steps set failures=$2,error=$3,changed=now()+$4*interval '1 second' where asset=$1 and request=$5 and key=$6 and revision=$7",
      [
        job.asset,
        failures,
        exhausted ? "PROVIDER_TEMPORARY" : error.message,
        delay,
        job.request,
        job.key,
        job.revision,
      ],
    );
    if (failures === BOOK_RETRY_LIMIT) {
      // Demote this listing once so search can try another source without rejecting it.
      await this.state.pool
        .query("update discoveries set priority=priority+1000 where request=$1 and key=$2", [
          job.request,
          job.key,
        ])
        .catch(() => undefined);
    }
    return "pending";
  }

  private async stopHash(hash: string) {
    try {
      await this.qb.stop(this.storage, hash);
    } catch (e) {
      if (!(e instanceof Error && e.message === "TORRENT_MISSING")) throw e;
    }
  }

  async stop(job: Job) {
    const plan = job.rule;
    if (!isBookPlan(plan)) return;
    if (plan.source === "nyaa" && plan.infoHash) {
      const row = (
        await this.state.pool.query(
          `select a.state,exists(select 1 from acquisition_steps o join discoveries d on d.request=o.request and d.key=o.key where o.asset<>a.asset and o.state in (${BOOK_ACTIVE_TRANSFER_SQL}) and d.release->>'infoHash'=$4) other from acquisition_steps a where a.asset=$1 and a.request=$2 and a.key=$3 and a.revision=$5`,
          [job.asset, job.request, job.key, plan.infoHash, job.revision],
        )
      ).rows[0];
      if (
        !row ||
        !(BOOK_ACTIVE_TRANSFER_STATES as readonly string[]).includes(String(row.state)) ||
        row.other
      )
        return;
      await this.stopHash(plan.infoHash);
    }
  }

  private async mark(
    job: Job,
    state: string,
    bytes: number,
    db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } = this.state.pool,
  ) {
    await db.query(
      "update acquisition_steps set state=$2,changed=now(),progress=$3,error=null,progress_at=case when $3>progress then now() else progress_at end where asset=$1 and request=$4 and key=$5 and revision=$6 and state not in ('stopped','failed','bound')",
      [job.asset, state, bytes, job.request, job.key, job.revision],
    );
  }

  private async refreshActivity(job: Job) {
    await this.state.pool
      .query(
        "update acquisition_steps set changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state not in ('stopped','failed','bound')",
        [job.asset, job.request, job.key, job.revision],
      )
      .catch(() => undefined);
  }

  // Checking a large archive or importing it can outlast a single heartbeat.
  // Keep changed fresh while the worker is alive so another request never
  // mistakes quiet disk work for a dead step.
  private async withActivityHeartbeat<T>(job: Job, work: () => Promise<T>): Promise<T> {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void this.refreshActivity(job).finally(() => {
        running = false;
      });
    }, 30_000);
    timer.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  private async markError(job: Job, code: string) {
    await this.state.pool.query(
      "update acquisition_steps set error=$2,changed=now() where asset=$1 and request=$3 and key=$4 and revision=$5 and state not in ('stopped','failed','bound')",
      [job.asset, code, job.request, job.key, job.revision],
    );
  }
  private async space(job: Job, needed: number, bytes?: number, progress?: number) {
    const kind = isBookPlan(job.rule) ? job.rule.kind : job.rule.kind;
    try {
      await admitDownload(this.storage, this.state, {
        asset: job.asset,
        kind,
        bytes: bytes ?? needed,
        progress: progress ?? 0,
      });
    } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === "LOW_SPACE")
        await this.markError(job, error.message);
      throw error;
    }
  }

  private async wait(job: Job, bytes: number, reset: boolean) {
    await this.state.pool.query(
      reset
        ? "update acquisition_steps set progress=$2,progress_at=now(),changed=now(),error=null where asset=$1 and request=$3 and key=$4 and revision=$5 and state not in ('stopped','failed','bound')"
        : "update acquisition_steps set changed=now(),error=null where asset=$1 and request=$2 and key=$3 and revision=$4 and state not in ('stopped','failed','bound')",
      reset
        ? [job.asset, bytes, job.request, job.key, job.revision]
        : [job.asset, job.request, job.key, job.revision],
    );
  }

  private async claimNyaa(job: Job, hash: string) {
    return this.state.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(hashtextextended($1,56))", [hash]);
      const busy = await db.query(
        `select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and d.release->>'infoHash'=$2 and (a.state in (${BOOK_ACTIVE_TRANSFER_SQL}) or (a.state='planned' and a.asset<$1 and a.changed>now()-interval '1 hour')) limit 1`,
        [job.asset, hash],
      );
      return !busy.rowCount;
    });
  }

  private async nyaa(
    job: Job,
    plan: BookPlan,
    active: () => Promise<boolean>,
  ): Promise<Download | undefined> {
    if (!plan.infoHash || !HEX40.test(plan.infoHash)) throw Error("BAD_MANIFEST");
    const hash = plan.infoHash;
    const expected = plan.file === undefined ? undefined : canonicalBookFile(plan.file);
    if (plan.file !== undefined && (!expected || !bookPath(expected))) throw Error("BAD_MANIFEST");
    return serialPack(hash, async () => {
      if (!(await this.claimNyaa(job, hash))) return undefined;
      return this.nyaaManaged(job, hash, expected, active);
    });
  }

  private async nyaaManaged(
    job: Job,
    hash: string,
    expected: string | undefined,
    active: () => Promise<boolean>,
    maxFileBytes?: number,
  ): Promise<Download | undefined> {
    const existing = await this.qb.managed(this.storage, hash).catch((e) => {
      if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (job.state !== "planned" && stalled(0, job.progress, job.started)) throw Error("STALLED");
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.mark(job, "staging", 0);
      return;
    }
    const { files, t } = existing;
    if ((t as { hash?: unknown } | undefined)?.hash !== hash) throw Error("BAD_MANIFEST");
    const torrentRoot = expected === undefined ? undefined : managedTorrentRoot(t);
    const state = String((t as { state?: unknown } | undefined)?.state ?? "");
    if (/^(?:checking|moving)/i.test(state)) {
      let target: Record<string, unknown> | undefined;
      if (expected !== undefined) {
        try {
          target = managedPackFile(files, expected, torrentRoot, maxFileBytes) as unknown as Record<
            string,
            unknown
          >;
        } catch {
          target = undefined;
        }
      } else target = files[0] as unknown as Record<string, unknown> | undefined;
      const observed = Math.floor(Number(target?.progress ?? 0) * Number(target?.size ?? 0));
      const started = new Date(job.started).getTime();
      const changed = job.changed ? new Date(job.changed).getTime() : started;
      const now = Date.now();
      if (observed > job.progress) {
        await this.wait(job, observed, true);
        return;
      }
      if (now - changed >= LONG_STALL_MS) {
        await this.wait(job, job.progress, true);
        return;
      }
      if (now - started >= LONG_STALL_MS) throw Error("CHECKING_TIMEOUT");
      await this.wait(job, job.progress, false);
      return;
    }
    if (WAITING.test(state)) {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, job.progress, true);
        if (job.state === "planned") await this.mark(job, "staging", job.progress);
        return;
      }
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      await this.wait(job, job.progress, false);
      return;
    }
    if (ERROR_STATE.test(state)) throw Error("TORRENT_INVALID");
    if (!Array.isArray(files) || !files.length) {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, job.progress, true);
        if (job.state === "planned") await this.mark(job, "staging", job.progress);
        return;
      }
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      await this.wait(job, job.progress, false);
      return;
    }
    let file: ManagedFile;
    if (expected !== undefined) {
      file = managedPackFile(files, expected, torrentRoot, maxFileBytes);
    } else {
      if (files.length !== 1) throw Error("UNSUPPORTED_PACK");
      const only = files[0] as Record<string, unknown> | undefined;
      const parts = bookPath(only?.name);
      if (!parts) throw Error("BAD_MANIFEST");
      if (
        !Number.isSafeInteger(only?.index) ||
        (only?.index as number) < 0 ||
        !Number.isSafeInteger(only?.size) ||
        (only?.size as number) < 1 ||
        (maxFileBytes !== undefined && (only?.size as number) > maxFileBytes)
      )
        throw Error("BAD_MANIFEST");
      file = {
        name: only?.name as string,
        index: only?.index as number,
        size: only?.size as number,
        ...(typeof only?.priority === "number" ? { priority: only.priority } : {}),
        ...(typeof only?.progress === "number" ? { progress: only.progress } : {}),
      };
    }
    const parts = bookPath(file.name);
    if (!parts) throw Error("BAD_MANIFEST");
    selectPack(files as { name: string; index: number; size: number }[], [file.index]);
    const progress =
      typeof file.progress === "number" && Number.isFinite(file.progress)
        ? Math.min(1, Math.max(0, file.progress))
        : 0;
    const confirmed = hasSelection(files as { index: number; priority?: number }[], file.index);
    if (progress === 1 && confirmed) {
      if (expected !== undefined && job.state === "planned")
        await this.mark(job, "downloading", Math.floor(progress * file.size));
      const otherSelectedIncomplete = files.some(
        (item) =>
          item.index !== file.index &&
          (item as { priority?: number }).priority !== undefined &&
          ((item as { priority?: number }).priority ?? 0) > 0 &&
          (item.progress ?? 0) < 1,
      );
      if (otherSelectedIncomplete) {
        if (
          ["stoppedDL", "stoppedUP", "pausedDL", "pausedUP", "stalledDL"].includes(state) ||
          qbitStoppedByClient(t)
        )
          throw Error("STALLED");
        await this.markError(job, "TORRENT_PACK_PENDING");
        return undefined;
      }
      await this.stopHash(hash);
      const stopped = await this.qb
        .managed(this.storage, hash)
        .catch((e) => {
          if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
          throw e;
        });
      if (stopped) {
        const stoppedState = String(stopped.t?.state ?? "");
        if (
          !["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(stoppedState) ||
          /^(?:uploading|stalledUP|queuedUP|forcedUP)$/i.test(stoppedState)
        ) {
          await this.markError(job, "TORRENT_SEEDING");
          return undefined;
        }
      }
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      const path = join(dir, ...parts);
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size !== file.size ||
        (maxFileBytes !== undefined && stat.size > maxFileBytes)
      )
        throw Error("BAD_MANIFEST");
      const safe = await this.managedFilePath(path, [["Downloads", "Incomplete"]], {
        size: file.size,
      });
      if (!safe || (maxFileBytes !== undefined && safe.stat.size > maxFileBytes))
        throw Error("BAD_MANIFEST");
      const data = await readBoundedFile(safe.path, maxFileBytes ?? MAX_BUFFERED_FILE_BYTES);
      if (
        data.length !== file.size ||
        (maxFileBytes !== undefined && data.length > maxFileBytes)
      )
        throw Error("BAD_MANIFEST");
      const otherSelectedPaths: string[] = [];
      for (const item of files) {
        if (item.index === file.index) continue;
        const priority = (item as { priority?: number }).priority ?? 0;
        if (priority <= 0) continue;
        const name = (item as { name?: unknown }).name;
        if (typeof name !== "string") continue;
        const otherParts = bookPath(name);
        if (otherParts) otherSelectedPaths.push(join(dir, ...otherParts));
      }
      return { data, bytes: data.length, path: safe.path, torrentHash: hash, otherSelectedPaths };
    }
    if (STOPPED.has(state)) {
      if (qbitStoppedByClient(t)) throw Error("STALLED");
      const appStartable =
        job.error === APP_STOPPED ||
        job.state === "planned" ||
        (job.state === "staging" && files.length > 0);
      if (!appStartable) {
        if (job.error !== OWNER_PAUSED) await this.markError(job, OWNER_PAUSED);
        return;
      }
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.space(
        job,
        Math.max(0, file.size - Math.floor(progress * file.size)),
        file.size,
        Math.floor(progress * file.size),
      );
      if (expected !== undefined && job.state === "planned")
        await this.mark(job, "staging", Math.floor(progress * file.size));
      if ((await this.qb.start(this.storage, hash, [file.index], active)) === "pending") return;
      await this.mark(job, "downloading", Math.floor(progress * file.size));
      return;
    }
    if (RUNNING.test(state)) {
      if (!confirmed) throw Error("SELECTION_NOT_CONFIRMED");
      const bytes = Math.floor(progress * file.size);
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, bytes, true);
        await this.mark(job, "downloading", bytes);
        return;
      }
      if (job.error !== OWNER_PAUSED && stalled(bytes, job.progress, job.started))
        throw Error("STALLED");
      await this.mark(job, "downloading", bytes);
      return;
    }
    if (stalled(Math.floor(progress * file.size), job.progress, job.started)) throw Error("STALLED");
  }

  private async nyaaWhole(
    job: Job,
    plan: BookPlan,
    pendingVolumes: Set<number>,
    active: () => Promise<boolean>,
  ): Promise<
    | { targets: { volume: number; file: string; path: string; size: number }[]; otherSelectedPaths: string[] }
    | undefined
  > {
    const whole = plan.wholeEdition;
    if (!whole || !plan.infoHash || !HEX40.test(plan.infoHash)) throw Error("BAD_MANIFEST");
    if (!Array.isArray(whole.files) || whole.files.length !== whole.volumes || whole.volumes < 1)
      throw Error("BAD_MANIFEST");
    const expected = whole.files.map((entry, index) => {
      if (entry.volume !== index + 1) throw Error("BAD_MANIFEST");
      const file = canonicalBookFile(entry.file);
      if (!file || !bookPath(file)) throw Error("BAD_MANIFEST");
      return { volume: entry.volume, file };
    });
    const hash = plan.infoHash;
    return serialPack(hash, async () => {
      if (!(await this.claimNyaa(job, hash))) return undefined;
      return this.nyaaWholeManaged(job, hash, expected, pendingVolumes, active);
    });
  }

  private async managedFilePath(
    path: string,
    roots: string[][],
    options: { size?: number } = {},
  ) {
    try {
      await this.storage.verify();
      const resolved = win32.resolve(path);
      for (const rootParts of roots) {
        const root = await this.storage.dir(rootParts);
        const rootResolved = win32.resolve(root);
        const relative = win32.relative(rootResolved, resolved);
        if (
          !relative ||
          relative.startsWith("..") ||
          win32.isAbsolute(relative)
        )
          continue;
        const segments = relative.split(win32.sep);
        if (segments.some((part) => !part || part === "." || part === "..")) continue;
        let realRoot: string | undefined;
        try {
          realRoot = await realpath(rootResolved);
        } catch {
          realRoot = undefined;
        }
        const rootStat = await lstat(rootResolved).catch(() => null);
        if (realRoot && rootStat) {
          if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue;
        } else if (realRoot) {
          continue;
        }
        if (!realRoot || !rootStat) {
          // Virtual test filesystems have no real parent directories.
          const stat = await lstat(path).catch(() => null);
          if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
          if (options.size !== undefined && stat.size !== options.size) continue;
          return { path, stat };
        }
        const walkRoot = win32.resolve(realRoot);
        let current = walkRoot;
        let valid = true;
        for (let index = 0; index < segments.length; index++) {
          current = win32.join(current, segments[index]);
          const stat = await lstat(current).catch(() => null);
          if (!stat || stat.isSymbolicLink()) {
            valid = false;
            break;
          }
          if (index < segments.length - 1 && !stat.isDirectory()) {
            valid = false;
            break;
          }
          const real = await realpath(current).catch(() => null);
          if (!real || win32.resolve(real).toLowerCase() !== current.toLowerCase()) {
            valid = false;
            break;
          }
        }
        if (!valid) continue;
        const stat = await lstat(current);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.nlink !== 1 ||
          rootStat.dev !== stat.dev
        )
          continue;
        if (options.size !== undefined && stat.size !== options.size) continue;
        return { path: current, stat };
      }
    } catch {
      // Unsafe or unavailable paths are refused.
    }
    return undefined;
  }

  private async safeUnlink(path: string, roots: string[][]) {
    const safe = await this.managedFilePath(path, roots);
    if (!safe) return false;
    try {
      await unlink(safe.path);
      return true;
    } catch {
      return false;
    }
  }

  private async forgetTorrent(hash: string) {
    if (typeof this.qb.forget !== "function") return;
    try {
      await this.qb.forget(this.storage, hash);
    } catch (error) {
      if (!(error instanceof Error && error.message === "TORRENT_MISSING")) throw error;
    }
  }

  private async nyaaWholeManaged(
    job: Job,
    hash: string,
    expected: { volume: number; file: string }[],
    pendingVolumes: Set<number>,
    active: () => Promise<boolean>,
  ): Promise<
    | { targets: { volume: number; file: string; path: string; size: number }[]; otherSelectedPaths: string[] }
    | undefined
  > {
    const existing = await this.qb.managed(this.storage, hash).catch((e) => {
      if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (job.state !== "planned" && stalled(0, job.progress, job.started)) throw Error("STALLED");
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.mark(job, "staging", 0);
      return;
    }
    const { files, t } = existing;
    if ((t as { hash?: unknown } | undefined)?.hash !== hash) throw Error("BAD_MANIFEST");
    const torrentRoot = managedTorrentRoot(t);
    const state = String((t as { state?: unknown } | undefined)?.state ?? "");
    if (/^(?:checking|moving)/i.test(state)) {
      let observed = 0;
      try {
        observed = expected.reduce((sum, entry) => {
          const file = managedPackFile(files, entry.file, torrentRoot) as unknown as {
            progress?: unknown;
            size?: unknown;
          };
          return (
            sum +
            Math.floor(Number(file.progress ?? 0) * Number(file.size ?? 0))
          );
        }, 0);
      } catch {
        observed = 0;
      }
      const started = new Date(job.started).getTime();
      const changed = job.changed ? new Date(job.changed).getTime() : started;
      const now = Date.now();
      if (observed > job.progress) {
        await this.wait(job, observed, true);
        return;
      }
      if (now - changed >= LONG_STALL_MS) {
        await this.wait(job, job.progress, true);
        return;
      }
      if (now - started >= LONG_STALL_MS) throw Error("CHECKING_TIMEOUT");
      await this.wait(job, job.progress, false);
      return;
    }
    if (WAITING.test(state)) {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, job.progress, true);
        if (job.state === "planned") await this.mark(job, "staging", job.progress);
        return;
      }
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      await this.wait(job, job.progress, false);
      return;
    }
    if (
      state === "missingFiles" ||
      ERROR_STATE.test(state) ||
      (job.state === "planned" && STOPPED.has(state))
    ) {
      // Add the same torrent on the existing folder so qBittorrent verifies
      // pieces and downloads only missing or damaged pieces. Name and size are
      // never proof of content.
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.forgetTorrent(hash);
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.mark(job, "staging", 0);
      return;
    }
    if (!Array.isArray(files) || !files.length) {
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, job.progress, true);
        if (job.state === "planned") await this.mark(job, "staging", job.progress);
        return;
      }
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      await this.wait(job, job.progress, false);
      return;
    }
    let allTargets: ManagedFile[];
    try {
      allTargets = expected.map((entry) => managedPackFile(files, entry.file, torrentRoot));
    } catch {
      throw Error("BAD_MANIFEST");
    }
    const allIndexes = allTargets.map((file) => file.index);
    const indexes = allTargets
      .filter((_, index) => pendingVolumes.has(expected[index].volume))
      .map((file) => file.index);
    if (
      new Set(allIndexes).size !== allIndexes.length ||
      new Set(indexes).size !== indexes.length ||
      !indexes.length
    )
      throw Error("BAD_MANIFEST");
    const targets = allTargets.filter((_, index) => pendingVolumes.has(expected[index].volume));
    selectPack(files as { name: string; index: number; size: number }[], indexes);
    const selected = (wanted: number[]) =>
      files.every(
        (file) =>
          wanted.includes(file.index) === (((file as { priority?: number }).priority ?? 0) > 0),
      );
    const confirmed = selected(indexes) || selected(allIndexes);
    const progressBytes = targets.reduce(
      (sum, file) => sum + Math.floor((file.progress ?? 0) * file.size),
      0,
    );
    const totalBytes = targets.reduce((sum, file) => sum + file.size, 0);
    const allDone = targets.every((file) => (file.progress ?? 0) === 1);
    if (allDone && confirmed) {
      if (job.state === "planned") await this.mark(job, "downloading", progressBytes);
      const otherSelectedIncomplete = files.some((item) => {
        const file = item as unknown as { index: number; priority?: number; progress?: number };
        return (
          !indexes.includes(file.index) &&
          (file.priority ?? 0) > 0 &&
          (file.progress ?? 0) < 1
        );
      });
      if (otherSelectedIncomplete) {
        if (
          ["stoppedDL", "stoppedUP", "pausedDL", "pausedUP", "stalledDL"].includes(state) ||
          qbitStoppedByClient(t)
        )
          throw Error("STALLED");
        await this.markError(job, "TORRENT_PACK_PENDING");
        return;
      }
      await this.stopHash(hash);
      const stopped = await this.qb
        .managed(this.storage, hash)
        .catch((e) => {
          if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
          throw e;
        });
      if (stopped) {
        const stoppedState = String(stopped.t?.state ?? "");
        if (
          !["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"].includes(stoppedState) ||
          /^(?:uploading|stalledUP|queuedUP|forcedUP)$/i.test(stoppedState)
        ) {
          await this.markError(job, "TORRENT_SEEDING");
          return;
        }
      }
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      const wholeTargets: { volume: number; file: string; path: string; size: number }[] = [];
      for (let index = 0; index < allTargets.length; index++) {
        const entry = expected[index];
        if (!pendingVolumes.has(entry.volume)) continue;
        const target = allTargets[index];
        const parts = bookPath(target.name);
        if (!parts) throw Error("BAD_MANIFEST");
        const path = join(dir, ...parts);
        const safe = await this.managedFilePath(path, [["Downloads", "Incomplete"]], {
          size: target.size,
        });
        if (!safe) throw Error("BAD_MANIFEST");
        wholeTargets.push({
          volume: entry.volume,
          file: entry.file,
          path: safe.path,
          size: target.size,
        });
      }
      const otherSelectedPaths: string[] = [];
      for (const item of files) {
        const file = item as unknown as {
          name?: unknown;
          index: number;
          priority?: number;
          progress?: number;
        };
        if (indexes.includes(file.index)) continue;
        if ((file.priority ?? 0) <= 0) continue;
        if (typeof file.name !== "string") continue;
        const otherParts = bookPath(file.name);
        if (otherParts) otherSelectedPaths.push(join(dir, ...otherParts));
      }
      return { targets: wholeTargets, otherSelectedPaths };
    }
    if (STOPPED.has(state)) {
      if (qbitStoppedByClient(t)) throw Error("STALLED");
      const appStartable =
        job.error === APP_STOPPED ||
        job.state === "planned" ||
        (job.state === "staging" && files.length > 0);
      if (!appStartable) {
        if (job.error !== OWNER_PAUSED) await this.markError(job, OWNER_PAUSED);
        return;
      }
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.space(job, Math.max(0, totalBytes - progressBytes), totalBytes, progressBytes);
      if (job.state === "planned") await this.mark(job, "staging", progressBytes);
      if ((await this.qb.start(this.storage, hash, indexes, active)) === "pending") return;
      await this.mark(job, "downloading", progressBytes);
      return;
    }
    if (RUNNING.test(state)) {
      if (!confirmed) throw Error("SELECTION_NOT_CONFIRMED");
      const changed = job.changed ? new Date(job.changed).getTime() : Number.NaN;
      if (
        job.state === "planned" ||
        (Number.isFinite(changed) && Date.now() - changed >= 30 * 60 * 1000)
      ) {
        await this.wait(job, progressBytes, true);
        await this.mark(job, "downloading", progressBytes);
        return;
      }
      if (job.error !== OWNER_PAUSED && stalled(progressBytes, job.progress, job.started))
        throw Error("STALLED");
      await this.mark(job, "downloading", progressBytes);
      return;
    }
    if (stalled(progressBytes, job.progress, job.started)) throw Error("STALLED");
  }

  private async transferWholeEdition(
    job: Job,
    plan: BookPlan,
    active: () => Promise<boolean>,
  ): Promise<"pending" | "bound"> {
    const whole = plan.wholeEdition;
    if (!whole || plan.source !== "nyaa" || !plan.infoHash || !HEX40.test(plan.infoHash))
      throw Error("BAD_MANIFEST");
    if (!Array.isArray(whole.files) || whole.files.length !== whole.volumes || whole.volumes < 1)
      throw Error("BAD_MANIFEST");
    const entries = whole.files.map((entry, index) => {
      if (entry.volume !== index + 1) throw Error("BAD_MANIFEST");
      const unit = mangaEditionAssetUnit(plan.infoHash as string, entry.volume);
      const file = canonicalBookFile(entry.file);
      if (!unit || !isMangaEditionAssetUnit(unit) || !file || !bookPath(file))
        throw Error("BAD_MANIFEST");
      return { volume: entry.volume, unit, file };
    });
    await this.state.tx(async (db) => {
      for (const entry of entries)
        await db.query(
          "insert into assets(title,season,unit,state) values($1,$2,$3,'needs_source') on conflict(title,season,unit) do nothing",
          [plan.title, plan.season, entry.unit],
        );
    });
    const rows = (
      await this.state.pool.query(
        "select a.id,a.unit,a.state,s.hash as source_hash,s.volume_number,s.source_name,s.evidence,s.moved_to from assets a left join sources s on s.asset=a.id where a.title=$1 and a.season=$2 and a.unit=any($3::int[])",
        [plan.title, plan.season, entries.map((entry) => entry.unit)],
      )
    ).rows as {
      id: string;
      unit: number;
      state: string;
      source_hash: string | null;
      volume_number: number | null;
      source_name: string | null;
      evidence: Record<string, unknown> | null;
      moved_to: string | null;
    }[];
    const bound = new Map<number, (typeof rows)[number]>();
    for (const entry of entries) {
      const row = rows.find((candidate) => candidate.unit === entry.unit);
      if (
        row &&
        ["queued", "running", "published", "available"].includes(row.state) &&
        row.source_hash &&
        Number(row.volume_number) === entry.volume
      )
        bound.set(entry.volume, row);
    }
    const completeDir = await this.storage.dir(["Downloads", "Complete"]);
    const verifiedBound = new Set<number>();
    for (const [volume, row] of bound) {
      if (!row.source_hash || !row.source_name) throw Error("CHECKSUM");
      const stored = row.moved_to ?? join(completeDir, row.source_name);
      const verified = await verifiedFileHash(stored)
        .then((hash) => hash === row.source_hash)
        .catch(() => false);
      if (!verified) throw Error("CHECKSUM");
      verifiedBound.add(volume);
    }
    if (bound.size === entries.length) {
      await this.forgetTorrent(plan.infoHash);
      const cleanup = new Map<number, { rawHash: string; rawRelative?: string }>();
      for (const entry of entries) {
        if (!verifiedBound.has(entry.volume)) continue;
        const wholeEvidence = (bound.get(entry.volume)?.evidence?.wholeEdition ?? null) as
          | { rawHash?: unknown; rawRelative?: unknown }
          | null;
        if (
          typeof wholeEvidence?.rawHash === "string" &&
          HEX64.test(wholeEvidence.rawHash)
        )
          cleanup.set(entry.volume, {
            rawHash: wholeEvidence.rawHash,
            ...(typeof wholeEvidence.rawRelative === "string"
              ? { rawRelative: wholeEvidence.rawRelative }
              : {}),
          });
      }
      await this.cleanupWholeEdition(job.request, entries, cleanup);
      return "bound";
    }
    const pending = new Set(entries.filter((entry) => !bound.has(entry.volume)).map((entry) => entry.volume));
    const wholeDownload = await this.nyaaWhole(job, plan, pending, active);
    if (!wholeDownload) return "pending";
    const targets = new Map(wholeDownload.targets.map((target) => [target.volume, target]));
    if (targets.size !== pending.size) throw Error("BAD_MANIFEST");
    const pendingEntries = entries.filter((entry) => pending.has(entry.volume));
    const readTarget = async (target: { path: string; size: number }) => {
      const safe = await this.managedFilePath(target.path, [["Downloads", "Incomplete"]], {
        size: target.size,
      });
      if (!safe) throw Error("BAD_MANIFEST");
      const data = await readBoundedFile(safe.path);
      if (data.length !== target.size) throw Error("BAD_MANIFEST");
      return data;
    };
    // Validate every pending volume through the same normalizing step used to
    // bind it so raw archive layouts are accepted exactly when they can become
    // good volumes, while a damaged later volume still cannot leave a mix of
    // two editions. Only the raw archive and one discarded result are held;
    // no normalized copy is allocated until the sequential bind.
    for (const entry of pendingEntries) {
      const target = targets.get(entry.volume);
      if (!target) throw Error("BAD_MANIFEST");
      let raw: Buffer | undefined = await readTarget(target);
      const originalHash = digest(raw);
      let probe: { data: Buffer } | undefined;
      try {
        probe = await this.normalizeDownload(
          plan,
          { data: raw, bytes: raw.length, path: target.path },
          originalHash,
          job,
          entry.volume,
        );
        if (!probe.data.length) throw Error("BAD_MANIFEST");
      } catch (error) {
        const code =
          (error instanceof Error ? error.message : "") ||
          String((error as { code?: unknown } | null)?.code ?? "");
        if (code === "VOLUME_OFFLINE" || code === "LOW_SPACE") throw error;
        throw Error(NORMALIZE_ERRORS.has(code) || code === "BAD_METADATA" ? code : "QUARANTINED");
      } finally {
        raw = undefined;
        probe = undefined;
        releaseDiscardedVolume();
      }
    }
    const incompleteDir = await this.storage.dir(["Downloads", "Incomplete"]);
    const cleanup = new Map<number, { rawHash: string; rawRelative?: string }>();
    for (const entry of pendingEntries) {
      const target = targets.get(entry.volume);
      if (!target) throw Error("BAD_MANIFEST");
      let raw: Buffer | undefined;
      let result: { data: Buffer; hash: string } | undefined;
      try {
        raw = await readTarget(target);
        const originalHash = digest(raw);
        const relative = win32
          .relative(win32.resolve(incompleteDir), win32.resolve(target.path))
          .replaceAll("\\", "/");
        const rawRelative =
          relative && !relative.startsWith("..") && !win32.isAbsolute(relative)
            ? relative
            : undefined;
        result = await this.normalizeDownload(
          plan,
          { data: raw, bytes: raw.length, path: target.path },
          originalHash,
          job,
          entry.volume,
        );
        raw = undefined;
        if (!result.data.length) throw Error("BAD_MANIFEST");
        const name = result.hash + ".cbz";
        await this.storage.publish(["Downloads", "Complete"], name, result.data);
        const row = (
          await this.state.pool.query(
            "select id,state from assets where title=$1 and season=$2 and unit=$3 for update",
            [plan.title, plan.season, entry.unit],
          )
        ).rows[0] as { id: string; state: string } | undefined;
        if (!row) throw Error("BAD_MANIFEST");
        if (["queued", "running", "published", "available"].includes(row.state)) {
          const source = (
            await this.state.pool.query(
              "select volume_number from sources where asset=$1 and hash=$2",
              [row.id, result.hash],
            )
          ).rows[0] as { volume_number?: number } | undefined;
          if (source && Number(source.volume_number) === entry.volume) {
            if ((await verifiedFileHash(join(completeDir, name))) !== result.hash)
              throw Error("CHECKSUM");
            cleanup.set(entry.volume, {
              rawHash: originalHash,
              ...(rawRelative ? { rawRelative } : {}),
            });
            continue;
          }
          throw Error("BAD_MANIFEST");
        }
        await bind(this.state, this.storage, row.id, name, result.hash, undefined, {
          request: job.request,
          key: job.key,
          revision: job.revision,
          actor: job.actor,
          kind: plan.kind,
          identity: plan.identity,
          hash: plan.infoHash,
          file: entry.file,
          wholeEdition: {
            id: whole.id,
            volume: entry.volume,
            volumes: whole.volumes,
            rawHash: originalHash,
            ...(rawRelative ? { rawRelative } : {}),
          },
        });
        if ((await verifiedFileHash(join(completeDir, name))) !== result.hash)
          throw Error("CHECKSUM");
        cleanup.set(entry.volume, {
          rawHash: originalHash,
          ...(rawRelative ? { rawRelative } : {}),
        });
      } finally {
        raw = undefined;
        result = undefined;
        releaseDiscardedVolume();
      }
    }
    for (const entry of entries) {
      if (!verifiedBound.has(entry.volume)) continue;
      const row = bound.get(entry.volume);
      const wholeEvidence = (row?.evidence?.wholeEdition ?? null) as
        | { rawHash?: unknown; rawRelative?: unknown }
        | null;
      if (
        !cleanup.has(entry.volume) &&
        typeof wholeEvidence?.rawHash === "string" &&
        HEX64.test(wholeEvidence.rawHash)
      )
        cleanup.set(entry.volume, {
          rawHash: wholeEvidence.rawHash,
          ...(typeof wholeEvidence.rawRelative === "string"
            ? { rawRelative: wholeEvidence.rawRelative }
            : {}),
        });
    }
    await this.forgetTorrent(plan.infoHash);
    await this.cleanupWholeEdition(job.request, entries, cleanup);
    await releaseAdmission(this.state, job.asset);
    return "bound";
  }

  private async cleanupWholeEdition(
    request: string,
    entries: { volume: number }[],
    cleanup: Map<number, { rawHash: string; rawRelative?: string }>,
  ) {
    const incompleteDir = await this.storage.dir(["Downloads", "Incomplete"]).catch(() => undefined);
    for (const entry of entries) {
      const item = cleanup.get(entry.volume);
      if (!item || !HEX64.test(item.rawHash)) continue;
      if (incompleteDir && item.rawRelative) {
        const segments = item.rawRelative.split("/");
        if (
          segments.length &&
          segments.every(
            (part) => part && part !== "." && part !== ".." && !part.includes("\\"),
          )
        ) {
          const path = join(incompleteDir, ...segments);
          const safe = await this.managedFilePath(path, [["Downloads", "Incomplete"]]);
          if (safe) {
            try {
              if ((await verifiedFileHash(safe.path)) === item.rawHash)
                await this.safeUnlink(safe.path, [["Downloads", "Incomplete"]]);
            } catch {
              // Keep anything uncertain.
            }
          }
        }
      }
      await this.discardQuarantine(request, item.rawHash);
    }
  }

  private async pixelInfo(id: string): Promise<PixelInfo> {
    const response = await pixelDrainFetch(
      this.http,
      "https://pixeldrain.com/api/file/" + id + "/info",
      { signal: AbortSignal.timeout(10000) },
    );
    const info = JSON.parse((await bounded(response, 65536)).toString()) as Record<string, unknown>;
    if (info.abuse_type || info.availability === "unavailable") throw Error("PROVIDER_REFUSED");
    const sha256 = typeof info.hash_sha256 === "string" ? info.hash_sha256.toLowerCase() : "";
    if (!HEX64.test(sha256)) throw Error("BAD_MANIFEST");
    return { name: String(info.name), bytes: Number(info.size), sha256 };
  }

  private async downloadPixelDrain(
    plan: BookPlan,
    signal: AbortSignal,
    onProgress: (n: number) => void,
    asset?: string,
    request?: string,
  ): Promise<Download> {
    if (
      !Array.isArray(plan.ids) ||
      !plan.ids.length ||
      plan.ids.length > 3 ||
      plan.ids.some((id) => typeof id !== "string" || !PIXEL_ID.test(id))
    )
      throw Error("BAD_MANIFEST");
    const db = await this.state.pool.connect();
    try {
      if (!(await db.query("select pg_try_advisory_lock(772088) ok")).rows[0]?.ok)
        throw Error("TRANSFER_BUSY");
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      let last: unknown;
      let invalid = false;
      for (const id of plan.ids) {
        signal.throwIfAborted();
        const source = new PixelDrain(id, this.http);
        let info: PixelInfo;
        try {
          info = await this.pixelInfo(id);
        } catch (e) {
          if (
            (e instanceof Error &&
              [
                "PIXELDRAIN_AUTH",
                "PIXELDRAIN_QUOTA",
                "PIXELDRAIN_REDIRECT",
                "RATE_LIMIT",
                "PIXELDRAIN_BUDGET",
                "LOW_SPACE",
              ].includes(e.message)) ||
            (e as { code?: string }).code === "LOW_SPACE"
          ) {
            if ((e as { code?: string }).code === "LOW_SPACE")
              await releaseAdmission(this.state, asset);
            throw e;
          }
          if (e instanceof Error && e.message === "BAD_MANIFEST") invalid = true;
          last = e;
          continue;
        }
        let leaf: string;
        try {
          leaf = component(String(info?.name ?? ""));
        } catch {
          invalid = true;
          continue;
        }
        const leafLower = leaf.toLowerCase();
        const cbr = leafLower.endsWith(".cbr");
        if (!leafLower.endsWith(".cbz") && !(cbr && plan.kind === "comic")) {
          invalid = true;
          continue;
        }
        const total = Number(info?.bytes);
        if (!Number.isSafeInteger(total) || total < 1) {
          invalid = true;
          continue;
        }
        if (total > MAX_BUFFERED_FILE_BYTES) throw Error("SIZE_LIMIT");
        const rejectedInfo = request
          ? await this.rejectedContent(plan, request, info.sha256)
          : undefined;
        if (rejectedInfo) {
          await this.recordContentRejection(
            plan,
            request ?? "",
            info.sha256,
            rejectedInfo.code,
            rejectedInfo.reason,
          );
          throw this.contentRejectionError(rejectedInfo);
        }
        const key = digest(["book-pixeldrain", id, leaf, String(total)].join("/")).slice(0, 40);
        const part = join(dir, key + ".part");
        const st = await lstat(part).catch((e) => {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          return null;
        });
        if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > total))
          throw Error("UNSAFE_PATH");
        await admitDownload(this.storage, this.state, {
          ...(asset ? { asset } : {}),
          kind: plan.kind,
          bytes: total,
          progress: st?.size ?? 0,
        });
        const budgetKey = "pixeldrain:book:" + key;
        let budgetHeld = false;
        try {
          await reservePixelDrainBudget(this.state, { key: budgetKey, bytes: total });
          budgetHeld = true;
          const fd = await open(part, "a+");
          try {
            await resume(
              source,
              {
                length: async () => (await fd.stat()).size,
                append: async (data) => {
                  await this.storage.verify();
                  await fd.writeFile(data);
                },
              },
              total,
              signal,
              onProgress,
            );
            await fd.sync();
          } finally {
            await fd.close();
          }
          await this.storage.verify();
          const data = await readBoundedFile(part, total);
          if (data.length !== total) throw Error("INTERRUPTED");
          const sha256 = digest(data);
          if (sha256 !== info.sha256) {
            await this.quarantine(sha256, data, request);
            await this.safeUnlink(part, [["Downloads", "Incomplete"]]);
            throw Error("CHECKSUM");
          }
          await finalizePixelDrainBudget(this.state, { key: budgetKey, usedBytes: total }).catch(
            () => undefined,
          );
          budgetHeld = false;
          return {
            data,
            bytes: data.length,
            path: part,
            ...(cbr ? { cbr: true } : {}),
          };
        } catch (e) {
          if (budgetHeld) {
            const usedBytes = Math.min(
              total,
              await lstat(part)
                .then((value) => value.size)
                .catch(() => 0),
            );
            await finalizePixelDrainBudget(this.state, { key: budgetKey, usedBytes }).catch(
              () => undefined,
            );
            budgetHeld = false;
          }
          if (
            signal.aborted ||
            e === undefined ||
            (e instanceof Error &&
              [
                "RATE_LIMIT",
                "SIZE_LIMIT",
                "UNSAFE_PATH",
                "PIXELDRAIN_AUTH",
                "PIXELDRAIN_REDIRECT",
                "PIXELDRAIN_QUOTA",
                "PIXELDRAIN_BUDGET",
                "LOW_SPACE",
              ].includes(e.message)) ||
            (e as { code?: string }).code === "LOW_SPACE"
          ) {
            if ((e as { code?: string }).code === "LOW_SPACE")
              await releaseAdmission(this.state, asset);
            throw e;
          }
          last = e;
        }
      }
      if (invalid && !last) throw Error("BAD_MANIFEST");
      if (
        last instanceof Error &&
        [
          "BAD_MANIFEST",
          "CHECKSUM",
          "QUARANTINED",
          "PIXELDRAIN_AUTH",
          "PIXELDRAIN_REDIRECT",
          "PIXELDRAIN_QUOTA",
          "RATE_LIMIT",
          "PIXELDRAIN_BUDGET",
          "LOW_SPACE",
          "PROVIDER_HTTP_4XX",
          "PROVIDER_HTTP_5XX",
          "PROVIDER_TIMEOUT",
          "PROVIDER_DNS",
        ].includes(last.message)
      )
        throw last;
      throw Error("TRANSFER_INTERRUPTED");
    } finally {
      db.release(true);
    }
  }

  private async resolveGetComicsMirror(
    mirror: BookMirror,
    signal: AbortSignal,
  ): Promise<BookMirror | undefined> {
    if (mirror.kind !== "link" || mirror.provider !== "getcomics") return mirror;
    let url: URL;
    try {
      url = new URL(mirror.url);
    } catch {
      return undefined;
    }
    if (url.hostname !== "getcomics.org" || !url.pathname.startsWith("/dls/")) return mirror;
    const response = await this.http(mirror.url, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw Error("RATE_LIMIT");
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return mirror;
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) return undefined;
    let target: URL;
    try {
      target = new URL(location, mirror.url);
    } catch {
      return undefined;
    }
    if (target.protocol !== "https:") return undefined;
    return classifyBookUrl(target.href);
  }

  private async downloadGetComics(
    plan: BookPlan,
    signal: AbortSignal,
    onProgress: (n: number) => void,
    request: string,
    asset?: string,
  ): Promise<Download> {
    if (
      typeof plan.ref !== "string" ||
      !/^\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(plan.ref) ||
      /^\/dls\//i.test(plan.ref) ||
      (plan.mirrors !== undefined && !Array.isArray(plan.mirrors))
    )
      throw Error("BAD_MANIFEST");
    let mirrors: BookMirror[] = parseBookMirrors(plan.mirrors);
    let megaReady: boolean | undefined;
    const megaAvailable = async () => {
      if (megaReady === undefined) megaReady = (await megaClient()) !== undefined;
      return megaReady;
    };
    const mergeDetailMirrors = async () => {
      const extra = await getComicsDetailMirrors(this.http, plan.ref as string, signal);
      const seen = new Set(
        mirrors.map((mirror) =>
          mirror.kind === "pixeldrain" ? "pixeldrain:" + mirror.id : mirror.url,
        ),
      );
      mirrors = [
        ...mirrors,
        ...extra.filter((mirror) => {
          const key = mirror.kind === "pixeldrain" ? "pixeldrain:" + mirror.id : mirror.url;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
      ];
    };
    const needsDetail = !mirrors.some((mirror) => mirror.kind === "link");
    const hasMega = mirrors.some(
      (mirror) => mirror.kind === "link" && mirror.provider === "mega",
    );
    const hasOther = mirrors.some(
      (mirror) => mirror.kind === "pixeldrain" || (mirror.kind === "link" && mirror.provider !== "mega"),
    );
    // A stored MEGA-only hint must not hide other mirrors on the article page.
    const megaOnlyUnconfigured =
      !needsDetail && hasMega && !hasOther && !(await megaAvailable());
    if (needsDetail || megaOnlyUnconfigured) {
      try {
        await mergeDetailMirrors();
      } catch (error) {
        if (
          !megaOnlyUnconfigured ||
          signal.aborted ||
          temporaryProviderError(error) ||
          (error instanceof Error && error.message === "SEARCH_CHANGED")
        )
          throw error;
      }
    }
    if (!mirrors.length) throw Error("PROVIDER_REFUSED");
    const available: BookMirror[] = [];
    let skippedMega = false;
    for (const mirror of mirrors.slice(0, MAX_MIRROR_ATTEMPTS)) {
      if (
        mirror.kind === "link" &&
        mirror.provider === "mega" &&
        !(await megaAvailable())
      ) {
        skippedMega = true;
        continue;
      }
      available.push(mirror);
    }
    const ordered = [
      ...available.filter(
        (mirror) => mirror.kind !== "link" || mirror.provider !== "mega",
      ),
      ...available.filter(
        (mirror) => mirror.kind === "link" && mirror.provider === "mega",
      ),
    ];
    if (!ordered.length) throw Error(skippedMega ? "MEGA_CONFIG" : "PROVIDER_REFUSED");
    let last: unknown;
    let temporary: Error | undefined;
    const skippedHosts = new Set<string>();
    const rememberTemporary = (error: Error) => {
      if (
        !temporary ||
        (providerRetryAfter(error) ?? 0) > (providerRetryAfter(temporary) ?? 0)
      )
        temporary = error;
    };
    const failHost = (host: string | undefined, error: Error) => {
      if (host) (error as ProviderError).host = host;
      if (temporaryProviderError(error)) {
        if (host) skippedHosts.add(host);
        rememberTemporary(error);
      }
      last = error;
    };
    for (const raw of ordered) {
      signal.throwIfAborted();
      const rawHost = hostKeyForMirror(raw);
      if (rawHost && skippedHosts.has(rawHost)) {
        last = temporary ?? last;
        continue;
      }
      let mirror: BookMirror | undefined;
      try {
        if (rawHost) await this.reserveHost(request, rawHost);
        mirror = await this.resolveGetComicsMirror(raw, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof Error) failHost(rawHost, error);
        else last = error;
        continue;
      }
      if (!mirror) {
        last = Error("PROVIDER_REFUSED");
        continue;
      }
      const mirrorHost = hostKeyForMirror(mirror);
      if (mirrorHost && skippedHosts.has(mirrorHost)) {
        last = temporary ?? last;
        continue;
      }
      try {
        if (mirrorHost && mirrorHost !== rawHost) await this.reserveHost(request, mirrorHost);
        if (mirror.kind === "pixeldrain") {
          return await this.downloadPixelDrain(
            { ...plan, source: "pixeldrain", ids: [mirror.id] },
            signal,
            onProgress,
            asset,
            request,
          );
        }
        const downloaded = await downloadBookMirrorLink(this.http, this.storage, mirror, {
          signal,
          onProgress,
          ...(plan.sha256 ? { expectedSha256: plan.sha256 } : {}),
          ...(this.resolver ? { resolver: this.resolver } : {}),
          state: this.state,
          kind: plan.kind,
          ...(asset ? { asset } : {}),
        });
        return downloaded;
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof Error) {
          if (
            [
              "UNSAFE_URL",
              "CHECKSUM",
              "UNSAFE_PATH",
              "QUARANTINED",
              "PIXELDRAIN_AUTH",
              "PIXELDRAIN_QUOTA",
              "PIXELDRAIN_BUDGET",
              "PIXELDRAIN_REDIRECT",
              "SEARCH_CHANGED",
              "LOW_SPACE",
            ].includes(error.message) ||
            (error as { code?: string }).code === "LOW_SPACE" ||
            (error as { contentRejected?: boolean }).contentRejected
          ) {
            if ((error as { code?: string }).code === "LOW_SPACE")
              await releaseAdmission(this.state, asset);
            throw error;
          }
          failHost(mirrorHost ?? rawHost, error);
        } else last = error;
      }
    }
    throw temporary ?? (last instanceof Error ? last : Error("TRANSFER_INTERRUPTED"));
  }

  private contentRejectionError(rejection: {
    code: string;
    reason?: string | null;
    contentHash?: string | null;
  }) {
    const error = Error(rejection.code || "CONTENT_MISMATCH") as Error & {
      contentReason?: string;
      contentRejected?: boolean;
      contentHash?: string;
    };
    if (rejection.reason) error.contentReason = rejection.reason;
    if (rejection.contentHash) error.contentHash = rejection.contentHash;
    error.contentRejected = true;
    return error;
  }

  private async rejectedContent(
    plan: BookPlan,
    request: string,
    contentHash?: string,
  ): Promise<{
    code: string;
    reason: string;
    contentHash?: string;
    ownerRequest?: string;
  } | undefined> {
    if (!request) return undefined;
    const infoHash = plan.infoHash ?? "";
    const provider = plan.provider ?? "";
    const ref = plan.ref ?? "";
    const releaseName = plan.name ?? "";
    const hash = contentHash ?? "";
    try {
      const row = (
        await this.state.pool.query(
          `select request::text as request,code,reason,coalesce(content_hash,'') as content_hash from content_rejections
           where (
             request=$1
             or (
               title_id=$2 and season=$3 and (
                 ($6::text<>'' and coalesce(content_hash,'')=$6)
                 or ($4::text<>'' and provider=$5 and coalesce(info_hash,'')=$4)
                 or ($7::text<>'' and provider=$5 and coalesce(ref,'')=$7)
               )
             )
           )
           and (
             ($6::text<>'' and coalesce(content_hash,'')=$6)
             or ($4::text<>'' and provider=$5 and coalesce(info_hash,'')=$4)
             or ($7::text<>'' and provider=$5 and coalesce(ref,'')=$7)
             or (
               request=$1 and $7::text='' and $4::text='' and provider=$5
               and release_name=$8 and release_name<>''
               and coalesce(ref,'')='' and coalesce(info_hash,'')=''
             )
           )
           order by id desc limit 1`,
          [
            request,
            plan.title,
            plan.season,
            infoHash,
            provider,
            hash,
            ref,
            releaseName,
          ],
        )
      ).rows[0] as
        | { request?: string; code?: string; reason?: string; content_hash?: string }
        | undefined;
      return row?.code
        ? {
            code: row.code,
            reason: row.reason ?? "",
            ...(row.content_hash ? { contentHash: row.content_hash } : {}),
            ...(row.request ? { ownerRequest: row.request } : {}),
          }
        : undefined;
    } catch (error) {
      log("CONTENT_REJECTION_LOOKUP_FAILED", undefined, "book");
      throw error;
    }
  }

  private async recordContentRejection(
    plan: BookPlan,
    request: string,
    contentHash: string | undefined,
    code: string,
    reason: string,
  ) {
    if (!request) return;
    await this.state.pool
      .query(
        `insert into content_rejections
           (request,title_id,season,provider,ref,release_name,info_hash,content_hash,code,reason)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          request,
          plan.title,
          plan.season,
          plan.provider ?? "",
          plan.ref ?? "",
          plan.name ?? "",
          plan.infoHash ?? "",
          contentHash && HEX64.test(contentHash) ? contentHash : null,
          code,
          sanitizeLogValue(reason, 400),
        ],
      )
      .catch(() => log("CONTENT_REJECTION_RECORD_FAILED", undefined, "book"));
  }

  private async quarantine(hash: string, data: Buffer, request?: string) {
    const dir = await this.storage.dir(["Quarantine"], true).catch(() => undefined);
    const existed = dir
      ? !!(await lstat(join(dir, hash + ".blocked")).catch(() => null))
      : false;
    await this.storage.publish(["Quarantine"], hash + ".blocked", data);
    if (request && !existed && HEX64.test(hash)) {
      await this.state.pool
        .query("insert into search_log(request,code,detail) values($1,$2,$3)", [
          request,
          "QUARANTINE",
          hash,
        ])
        .catch(() => undefined);
    }
  }

  private async quarantineOwnedBy(request: string, hash: string) {
    try {
      const row = (
        await this.state.pool.query(
          `select
             exists(select 1 from search_log where request=$1 and code='QUARANTINE' and detail=$2) as owned,
             exists(select 1 from search_log where request<>$1 and code='QUARANTINE' and detail=$2) as other`,
          [request, hash],
        )
      ).rows[0] as { owned?: unknown; other?: unknown } | undefined;
      return row?.owned === true && row?.other !== true;
    } catch {
      return false;
    }
  }

  private async discardQuarantine(request: string, hash: string) {
    if (!HEX64.test(hash)) return false;
    if (!(await this.quarantineOwnedBy(request, hash))) return false;
    const dir = await this.storage.dir(["Quarantine"]).catch(() => undefined);
    if (!dir) return false;
    return await this.safeUnlink(join(dir, hash + ".blocked"), [["Quarantine"]]);
  }

  private async titleFor(plan: BookPlan, hash: string, data: Buffer, request: string) {
    const row = (await this.state.pool.query("select data from titles where id=$1", [plan.title]))
      .rows[0];
    const title = row?.data as Title | undefined;
    if (
      !title ||
      title.id !== plan.title ||
      title.kind !== plan.kind ||
      title.generated ||
      title.retired
    ) {
      await this.quarantine(hash, data, request);
      await this.recordContentRejection(plan, request, hash, "BAD_METADATA", "title metadata mismatch");
      throw this.contentRejectionError({
        code: "BAD_METADATA",
        reason: "title metadata mismatch",
        contentHash: hash,
      });
    }
    return title;
  }

  private async normalizeDownload(
    plan: BookPlan,
    downloaded: Download,
    originalHash: string,
    job: Job,
    wholeVolume?: number,
  ) {
    const data = downloaded.data;
    const title = await this.titleFor(plan, originalHash, data, job.request);
    let english = plan.english === true;
    if (title.kind === "manga" && !english) {
      let comicInfo: boolean;
      try {
        comicInfo = await hasComicInfo(data);
      } catch {
        await this.quarantine(originalHash, data, job.request);
        throw Error("QUARANTINED");
      }
      if (!comicInfo) {
        await this.quarantine(originalHash, data, job.request);
        await this.recordContentRejection(
          plan,
          job.request,
          originalHash,
          "BAD_METADATA",
          "ComicInfo metadata missing",
        );
        throw this.contentRejectionError({
          code: "BAD_METADATA",
          reason: "ComicInfo metadata missing",
          contentHash: originalHash,
        });
      }
      english = true;
    } else if (title.kind === "comic") {
      english = true;
    }
    const number = wholeVolume ?? plan.volume?.number ?? plan.unit;
    const collection = plan.volume !== undefined || wholeVolume !== undefined;
    const oneShot =
      wholeVolume === undefined &&
      plan.volume !== undefined &&
      plan.volume.first === plan.volume.last &&
      plan.volume.number === 1;
    const processingDir = await this.storage.dir(["Processing"]);
    let normalized: Buffer;
    let completeByEdition = false;
    let contentReason: string | undefined;
    let contentRule: string | undefined;
    let contentEntry: string | undefined;
    try {
      let input = data;
      let report: Awaited<ReturnType<typeof inspectComicContent>> | undefined;
      const wantedUnits = plan.volume
        ? Array.from(
            { length: Math.min(501, plan.volume.last - plan.volume.first + 1) },
            (_, index) => plan.volume!.first + index,
          ).filter((unit) => unit > 0)
        : (plan.coverage?.length ? plan.coverage : [plan.unit]);
      if (downloaded.cbr) {
        if (
          plan.kind !== "comic" ||
          title.kind !== "comic" ||
          !downloaded.path
        )
          throw Error("BAD_MANIFEST");
        const rar4 = Buffer.from("526172211a0700", "hex");
        const rar5 = Buffer.from("526172211a070100", "hex");
        if (!data.subarray(0, 7).equals(rar4) && !data.subarray(0, 8).equals(rar5))
          throw unsafeError("UNSAFE_ARCHIVE", "rar-magic");
        report = await inspectComicContent(data, title, {
          units: wantedUnits,
          processingDir,
          releaseName: plan.name,
          singleBook: plan.markerless === true,
        });
        input = data;
      }
      if (title.kind === "comic") {
        report ??= await inspectComicContent(input, title, {
          units: wantedUnits,
          processingDir,
          releaseName: plan.name,
          singleBook: plan.markerless === true,
        });
        if (!report.ok) {
          contentReason = report.reason;
          contentRule = report.rule;
          contentEntry = report.entry;
          throw Error(
            comicContentCode(report, report.mode === "single") ?? "CONTENT_MISMATCH",
          );
        }
        completeByEdition = report.completeByEdition;
        const extracted = await extractComicContentPages(input, report, { processingDir });
        normalized = await comicPackBook(title, number, extracted);
      } else {
        const sourceName =
          wholeVolume !== undefined
            ? plan.wholeEdition?.files.find((entry) => entry.volume === wholeVolume)?.file
            : plan.file;
        normalized = await normalizeBook(input, title, number, english, {
          oneShot,
          collection,
          processingDir,
          ...(sourceName ? { sourceName } : {}),
        });
      }
    } catch (e) {
      const code =
        (e instanceof Error ? e.message : "") ||
        String((e as { code?: unknown } | null)?.code ?? "");
      const errorCode =
        (e as { code?: unknown } | null)?.code === "LOW_SPACE" ? "LOW_SPACE" : code;
      if (errorCode === "VOLUME_OFFLINE" || errorCode === "LOW_SPACE") throw e;
      const mapped = NORMALIZE_ERRORS.has(errorCode) ? errorCode : "QUARANTINED";
      const unsafe = e as { rule?: unknown; entry?: unknown };
      const rawRule =
        typeof unsafe?.rule === "string"
          ? unsafe.rule
          : typeof contentRule === "string"
            ? contentRule
            : undefined;
      const rawEntry =
        typeof unsafe?.entry === "string"
          ? unsafe.entry
          : typeof contentEntry === "string"
            ? contentEntry
            : undefined;
      const rule = rawRule === undefined ? undefined : sanitizeLogValue(rawRule, 80);
      const entry = rawEntry === undefined ? undefined : sanitizeLogValue(rawEntry, 240);
      const contentDetail =
        "Content rejected for \"" +
        sanitizeLogValue(plan.name, 100) +
        "\": sha256=" +
        originalHash +
        " size=" +
        data.length +
        " reason=" +
        sanitizeLogValue(contentReason ?? rule ?? mapped, 400) +
        (rule ? " rule=" + rule : "") +
        (entry ? " entry=" + entry : "");
      if (mapped.startsWith("CONTENT_")) {
        await this.state.pool
          .query("insert into search_log(request,code,detail) values($1,$2,$3)", [
            job.request,
            mapped,
            contentDetail.slice(0, 600),
          ])
          .catch(() => undefined);
      } else {
        await this.quarantine(originalHash, data, job.request);
        if (mapped === "UNSAFE_ARCHIVE" || mapped === "UNSAFE_PATH" || rule) {
          await this.state.pool
            .query("insert into search_log(request,code,detail) values($1,$2,$3)", [
              job.request,
              mapped,
              (
                "Refused for \"" +
                sanitizeLogValue(plan.name, 100) +
                "\": sha256=" +
                originalHash +
                " size=" +
                data.length +
                " rule=" +
                (rule ?? "unknown") +
                " entry=" +
                (entry ?? "unknown")
              ).slice(0, 600),
            ])
            .catch(() => undefined);
        }
        if (mapped === "BAD_METADATA") {
          await this.state.pool
            .query("insert into search_log(request,code,detail) values($1,$2,$3)", [
              job.request,
              mapped,
              contentDetail.slice(0, 600),
            ])
            .catch(() => undefined);
        }
      }
      if (mapped.startsWith("CONTENT_") || mapped === "BAD_METADATA") {
        await this.recordContentRejection(
          plan,
          job.request,
          originalHash,
          mapped,
          contentReason ?? rule ?? mapped,
        );
      }
      if (mapped.startsWith("CONTENT_") || mapped === "BAD_METADATA") {
        const error = this.contentRejectionError({
          code: mapped,
          reason: contentReason ?? rule,
          contentHash: originalHash,
        });
        throw error;
      }
      const failure = Error(mapped) as Error & {
        rule?: string;
        entry?: string;
        contentReason?: string;
        contentHash?: string;
        file?: string;
        unit?: number;
      };
      if (rule) failure.rule = rule;
      if (entry) failure.entry = entry;
      if (contentReason ?? rule) failure.contentReason = String(contentReason ?? rule);
      failure.contentHash = originalHash;
      if (typeof plan.file === "string" && plan.file) failure.file = plan.file;
      if (Number.isSafeInteger(number)) failure.unit = number;
      throw failure;
    }
    if (normalized.length < 1) {
      await this.quarantine(originalHash, data, job.request);
      throw Error("BAD_MANIFEST");
    }
    try {
      const { info } = await inspectBook(normalized, {
        mangaVolume: !!plan.volume || wholeVolume !== undefined,
      });
      validateIdentity(title, number, info);
    } catch {
      await this.quarantine(originalHash, data, job.request);
      await this.recordContentRejection(
        plan,
        job.request,
        originalHash,
        "BAD_METADATA",
        "post-normalize metadata mismatch",
      );
      throw this.contentRejectionError({
        code: "BAD_METADATA",
        reason: "post-normalize metadata mismatch",
        contentHash: originalHash,
      });
    }
    return {
      data: normalized,
      hash: digest(normalized),
      ...(completeByEdition ? { completeByEdition: true } : {}),
    };
  }

  async transfer(job: Job, active: () => Promise<boolean>): Promise<"pending" | "bound"> {
    const plan = job.rule;
    if (!isBookPlan(plan)) throw Error("BAD_MANIFEST");
    if (
      (plan.kind !== "comic" && plan.kind !== "manga") ||
      typeof plan.title !== "string" ||
      !plan.title ||
      !Number.isSafeInteger(plan.unit) ||
      plan.unit < 1 ||
      typeof plan.name !== "string" ||
      !plan.name
    )
      throw Error("BAD_MANIFEST");
    await this.storage.verify();
    if (!(await active())) throw Error("SEARCH_CHANGED");
    const priorRejection =
      (await this.rejectedContent(plan, job.request)) ??
      (plan.sha256
        ? await this.rejectedContent(plan, job.request, plan.sha256.toLowerCase())
        : undefined);
    if (priorRejection) {
      if (priorRejection.ownerRequest && priorRejection.ownerRequest !== job.request) {
        await this.recordContentRejection(
          plan,
          job.request,
          priorRejection.contentHash,
          priorRejection.code,
          priorRejection.reason,
        );
      }
      throw this.contentRejectionError(priorRejection);
    }
    if (plan.source === "nyaa" && plan.wholeEdition)
      return await this.withActivityHeartbeat(job, () =>
        this.transferWholeEdition(job, plan, active),
      );
    let downloaded: Download | undefined;
    if (plan.source === "nyaa") {
      downloaded = await this.nyaa(job, plan, active);
    } else if (plan.source === "opmwc") {
      if (await this.retryGate(job)) return "pending";
      const chapter = opmWebcomicChapterForHit({
        provider: plan.provider,
        ref: plan.ref,
        name: plan.name,
        language: "en",
      });
      if (chapter === undefined || chapter !== plan.unit)
        throw Error("BAD_MANIFEST");
      const row = (
        await this.state.pool.query("select data from titles where id=$1", [plan.title])
      ).rows[0] as { data?: Title } | undefined;
      const title = row?.data;
      if (
        !title ||
        title.id !== plan.title ||
        title.kind !== plan.kind ||
        !isOpmWebcomicTitle(title)
      )
        throw Error("BAD_METADATA");
      try {
        const paused = await this.opmPausedSeconds();
        if (paused > 0) throw new ProviderError("COOLDOWN", paused);
        const data = await this.withActivityHeartbeat(job, async () => {
          if (!(await active())) throw Error("SEARCH_CHANGED");
          await this.mark(job, "downloading", 0);
          return await fetchOpmChapterCbz({
            title,
            chapter,
            http: this.http,
          });
        });
        await this.state.pool
          .query(
            "insert into discovery_health(provider,last_success) values($1,now()) on conflict(provider) do update set failures=0,last_error=null,paused_until=null,last_success=now()",
            [OPM_WEBCOMIC_SOURCE],
          )
          .catch(() => undefined);
        if (!(await active())) throw Error("SEARCH_CHANGED");
        downloaded = { data, bytes: data.length };
      } catch (error) {
        if (error instanceof Error && temporaryProviderError(error)) {
          if (!(error as ProviderError).host)
            (error as ProviderError).host = OPM_WEBCOMIC_SOURCE;
          return await this.handleTemporary(job, error);
        }
        throw error;
      }
    } else if (plan.source === "pixeldrain" || plan.source === "getcomics") {
      if (await this.retryGate(job)) return "pending";
      const cancel = new AbortController();
      let running = false;
      let received = 0;
      const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
          if (!(await active())) cancel.abort(Error("SEARCH_CHANGED"));
          else await this.mark(job, "downloading", received);
        } catch {
          cancel.abort(Error("SEARCH_CHANGED"));
        } finally {
          running = false;
        }
      }, 1500);
      try {
        if (plan.source === "getcomics") {
          downloaded = await this.downloadGetComics(
            plan,
            cancel.signal,
            (n) => {
              received = n;
            },
            job.request,
            job.asset,
          );
        } else {
          try {
            await this.reserveHost(job.request, "pixeldrain");
            downloaded = await this.downloadPixelDrain(
              plan,
              cancel.signal,
              (n) => {
                received = n;
              },
              job.asset,
              job.request,
            );
          } catch (e) {
            if (cancel.signal.aborted && cancel.signal.reason instanceof Error)
              throw cancel.signal.reason;
            if ((e as { contentRejected?: boolean } | null)?.contentRejected) throw e;
            const fallback =
              plan.ref &&
              (parseBookMirrors(plan.mirrors).some((mirror) => mirror.kind === "link") ||
                getComicsMirrorHints({ provider: "getcomics", ref: plan.ref, name: plan.name, ...(plan.mirrors ? { mirrors: plan.mirrors } : {}) }).some(
                  (hint) => !hint.startsWith("pixeldrain:"),
                ));
            if (!fallback) throw e;
            downloaded = await this.downloadGetComics(
              { ...plan, source: "getcomics" },
              cancel.signal,
              (n) => {
                received = n;
              },
              job.request,
              job.asset,
            );
          }
        }
      } catch (e) {
        clearInterval(timer);
        if (cancel.signal.aborted && cancel.signal.reason instanceof Error) throw cancel.signal.reason;
        if (temporaryProviderError(e)) {
          if (!(e as ProviderError).host)
            (e as ProviderError).host = plan.source === "pixeldrain" ? "pixeldrain" : "getcomics";
          return await this.handleTemporary(job, e);
        }
        throw e;
      } finally {
        clearInterval(timer);
      }
    } else {
      throw Error("BAD_MANIFEST");
    }
    if (!downloaded) return "pending";
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await this.mark(job, "checking", downloaded.bytes);
    const originalBytes = downloaded.data.length;
    const originalHash = digest(downloaded.data);
    const rejectedHash = await this.rejectedContent(plan, job.request, originalHash);
    if (rejectedHash) {
      await this.recordContentRejection(
        plan,
        job.request,
        originalHash,
        rejectedHash.code,
        rejectedHash.reason,
      );
      if (downloaded.path && plan.source !== "nyaa")
        await this.safeUnlink(downloaded.path, [
          ["Downloads", "Incomplete"],
          ["Downloads", "Complete"],
        ]);
      throw this.contentRejectionError(rejectedHash);
    }
    let prepared: { data: Buffer; hash: string; completeByEdition?: boolean };
    try {
      prepared = await this.withActivityHeartbeat(job, () =>
        this.normalizeDownload(plan, downloaded, originalHash, job),
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("CONTENT_") && downloaded.path && plan.source !== "nyaa") {
        await this.safeUnlink(downloaded.path, [
          ["Downloads", "Incomplete"],
          ["Downloads", "Complete"],
        ]);
      }
      throw error;
    }
    downloaded.data = Buffer.alloc(0);
    if (prepared.completeByEdition) {
      await this.state
        .tx((db) =>
          db.query("insert into search_log(request,code,detail) values($1,$2,$3)", [
            job.request,
            "CONTENT_CHECK",
            "complete by edition",
          ]),
        )
        .catch(() => undefined);
    }
    const name = prepared.hash + ".cbz";
    let stagedPath = downloaded.path;
    await this.refreshActivity(job);
    await this.withActivityHeartbeat(job, async () => {
      if (
        stagedPath &&
        prepared.hash === originalHash &&
        prepared.data.length === originalBytes &&
        typeof this.storage.moveFileTo === "function"
      ) {
        await this.storage.moveFileTo(
          ["Downloads", "Complete"],
          name,
          stagedPath,
          prepared.data.length,
          prepared.hash,
          { journal: new DbMoveJournal(this.state), asset: job.asset },
        );
        stagedPath = undefined;
      } else {
        await this.storage.publish(["Downloads", "Complete"], name, prepared.data);
      }
      prepared.data = Buffer.alloc(0);
      if (!(await active())) throw Error("SEARCH_CHANGED");
      const sidecar = plan.volume ? "volume-" + plan.volume.edition : undefined;
      await bind(this.state, this.storage, job.asset, name, prepared.hash, sidecar, {
        request: job.request,
        key: job.key,
        revision: job.revision,
        actor: job.actor,
        kind: plan.kind,
        identity: plan.identity,
        hash: plan.source === "nyaa" ? plan.infoHash : undefined,
        ...(plan.file ? { file: plan.file } : {}),
        ...(plan.volume ? { volume: plan.volume } : {}),
      });
    });
    if (downloaded.torrentHash) {
      let otherSelectedRemain = false;
      for (const other of downloaded.otherSelectedPaths ?? []) {
        if (await lstat(other).then((st) => st.isFile()).catch(() => false)) {
          otherSelectedRemain = true;
          break;
        }
      }
      if (!otherSelectedRemain) await this.forgetTorrent(downloaded.torrentHash);
    }
    if (stagedPath) {
      await this.safeUnlink(stagedPath, [
        ["Downloads", "Incomplete"],
        ["Downloads", "Complete"],
      ]);
    }
    await this.discardQuarantine(job.request, originalHash);
    await releaseAdmission(this.state, job.asset);
    return "bound";
  }
}
