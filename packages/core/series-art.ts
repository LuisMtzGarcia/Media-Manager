import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { open } from "yauzl";
import sharp from "sharp";
import { BOOK_LIMIT, bookPath, parseComicInfo, type BookInfo } from "./books";
import { normalize, type Title } from "./catalog";
import type { KomgaSeries, KomgaSeriesPoster, SeriesArtLibrary } from "./komga";
import type { Storage } from "./storage";
import { digest } from "./state";

const MAX_IMAGE_BYTES = 12 * 1024 ** 2;
const MAX_IMAGE_PIXELS = 32_000_000;
const MIN_IMAGE_EDGE = 64;
const FETCH_TIMEOUT_MS = 15000;
const PUBLISHER_ART_HOSTS = ["dw9to29mmj727.cloudfront.net"] as const;
const METADATA_ART_HOSTS = ["images.mangabaka.dev", "image.tmdb.org"] as const;

export type SeriesArtSource =
  | "local-vol1"
  | "local-issue1"
  | "trusted-official-vol1"
  | "series-art"
  | "earliest-collected";

export interface PosterImage {
  bytes: Buffer;
  sha256: string;
  mediaType: "image/jpeg";
  width: number;
  height: number;
}

export interface SeriesArtCandidate extends PosterImage {
  source: SeriesArtSource;
  provider: string;
  evidence: string;
  unit?: number;
}

export interface ManagedSeriesPoster {
  seriesId: string;
  posterId: string;
  sha256: string;
  source: SeriesArtSource;
  provider: string;
  evidence: string;
  titleId: string;
  updatedAt: string;
}

export interface SeriesArtLedger {
  get(seriesId: string): Promise<ManagedSeriesPoster | undefined>;
  set(record: ManagedSeriesPoster): Promise<void>;
  remove(seriesId: string): Promise<void>;
}

export class FileSeriesArtLedger implements SeriesArtLedger {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(readonly path = join(process.cwd(), ".runtime", "series-art.json")) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lock.then(work, work);
    this.lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async read(): Promise<Record<string, ManagedSeriesPoster>> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw Error("SERIES_ART_LEDGER");
      }
      return parsed as Record<string, ManagedSeriesPoster>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      if (error instanceof Error && error.message === "SERIES_ART_LEDGER") throw error;
      throw Error("SERIES_ART_LEDGER");
    }
  }

  private async write(records: Record<string, ManagedSeriesPoster>) {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(records, null, 2), "utf8");
    await rename(temp, this.path);
  }

  get(seriesId: string) {
    return this.serialize(async () => (await this.read())[seriesId]);
  }

  set(record: ManagedSeriesPoster) {
    return this.serialize(async () => {
      const records = await this.read();
      records[record.seriesId] = record;
      await this.write(records);
    });
  }

  remove(seriesId: string) {
    return this.serialize(async () => {
      const records = await this.read();
      if (!(seriesId in records)) return;
      delete records[seriesId];
      await this.write(records);
    });
  }
}

export interface SeriesArtDeps {
  storage: Pick<Storage, "verify" | "dir">;
  komga: SeriesArtLibrary;
  ledger?: SeriesArtLedger;
  fetch?: typeof fetch;
  now?: () => string;
}

export interface SeriesArtOptions {
  dryRun?: boolean;
  ledger?: SeriesArtLedger;
  fetch?: typeof fetch;
  now?: () => string;
}

export type SeriesArtStatus =
  | "selected"
  | "replaced"
  | "unchanged"
  | "preserved-manual"
  | "no-candidate"
  | "no-series"
  | "unverified"
  | "dry-run"
  | "error";

export interface SeriesArtResult {
  titleId: string;
  title: string;
  year: number;
  kind: "comic" | "manga";
  collection: "Comics" | "Manga";
  status: SeriesArtStatus;
  seriesId?: string;
  seriesName?: string;
  provider?: string;
  source?: SeriesArtSource;
  evidence?: string;
  candidateSha256?: string;
  previousPosterId?: string;
  previousPosterType?: string;
  posterId?: string;
  previousThumbnailSha256?: string;
  thumbnailSha256?: string;
  width?: number;
  height?: number;
  bytes?: number;
  notes?: string[];
  error?: string;
}

export interface TrustedSeriesCover {
  kind: "comic" | "manga";
  name: string;
  year: number;
  unit: 1;
  unitKind: "issue" | "volume";
  provider: string;
  pageUrl: string;
  imageUrl: string;
  evidence: string;
}

// Official publisher covers only when the exact volume/issue is not present locally.
// Each entry is pinned to a title, year, kind, unit and HTTPS image host.
export const TRUSTED_SERIES_COVERS: readonly TrustedSeriesCover[] = [
  {
    kind: "manga",
    name: "Kagurabachi",
    year: 2023,
    unit: 1,
    unitKind: "volume",
    provider: "VIZ",
    pageUrl: "https://www.viz.com/manga-books/manga/kagurabachi-volume-1/product/8072",
    imageUrl: "https://dw9to29mmj727.cloudfront.net/products/1974747247.jpg",
    evidence: "VIZ official product page og:image: Kagurabachi, Vol. 1 (ISBN 9781974752553)",
  },
];

function errorCode(error: unknown) {
  return error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)
    ? error.message
    : "SERIES_ART_FAILED";
}

async function preparePoster(bytes: Buffer): Promise<PosterImage> {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32 || bytes.length > MAX_IMAGE_BYTES) {
    throw Error("ART_SIZE");
  }
  const source = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" });
  let meta: sharp.Metadata;
  try {
    meta = await source.metadata();
  } catch {
    throw Error("ART_FORMAT");
  }
  if (!meta.format || !["jpeg", "png", "webp"].includes(meta.format)) throw Error("ART_FORMAT");
  if (
    !meta.width ||
    !meta.height ||
    meta.width < MIN_IMAGE_EDGE ||
    meta.height < MIN_IMAGE_EDGE ||
    meta.width * meta.height > MAX_IMAGE_PIXELS
  ) {
    throw Error("ART_DIMENSION");
  }
  try {
    await source.stats();
  } catch {
    throw Error("ART_FORMAT");
  }
  const preserveJpeg = meta.format === "jpeg" && (!meta.orientation || meta.orientation === 1);
  let output: Buffer;
  try {
    output = preserveJpeg
      ? bytes
      : await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" })
          .rotate()
          .jpeg({ quality: 92 })
          .toBuffer();
  } catch {
    throw Error("ART_FORMAT");
  }
  const finalMeta = await sharp(output, { limitInputPixels: MAX_IMAGE_PIXELS })
    .metadata()
    .catch(() => {
      throw Error("ART_FORMAT");
    });
  if (!finalMeta.width || !finalMeta.height) throw Error("ART_FORMAT");
  return {
    bytes: output,
    sha256: digest(output),
    mediaType: "image/jpeg",
    width: finalMeta.width,
    height: finalMeta.height,
  };
}

async function fetchPoster(
  http: typeof fetch,
  url: string,
  allowedHosts: readonly string[],
): Promise<PosterImage> {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    !allowedHosts.includes(parsed.host)
  ) {
    throw Error("ART_ORIGIN");
  }
  const response = await http(parsed.href, {
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: "image/*" },
  });
  if (!response.ok) throw Error("ART_HTTP");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw Error("ART_SIZE");
  const reader = response.body?.getReader();
  if (!reader) throw Error("ART_HTTP");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > MAX_IMAGE_BYTES) throw Error("ART_SIZE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return preparePoster(Buffer.concat(chunks));
}

async function readLocalPoster(
  storage: Pick<Storage, "dir">,
  folder: string,
  name: string,
): Promise<PosterImage | null> {
  try {
    const dir = await storage.dir(["Artwork", folder]);
    const path = join(dir, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      return null;
    }
    return await preparePoster(await readFile(path));
  } catch {
    return null;
  }
}

async function readComicInfo(path: string): Promise<BookInfo | null> {
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
  return await new Promise<BookInfo | null>((resolve) => {
    open(path, { lazyEntries: true, autoClose: true, strictFileNames: true }, (error, zip) => {
      if (error || !zip) return resolve(null);
      let settled = false;
      let entries = 0;
      const done = (value: BookInfo | null) => {
        if (settled) return;
        settled = true;
        try {
          zip.close();
        } catch {
          // Already closed after end/error.
        }
        resolve(value);
      };
      zip.on("error", () => done(null));
      zip.on("end", () => done(null));
      zip.on("entry", (entry) => {
        if (++entries > 500) return done(null);
        if (!/(^|\/)comicinfo\.xml$/i.test(entry.fileName)) {
          zip.readEntry();
          return;
        }
        if (entry.uncompressedSize <= 0 || entry.uncompressedSize > BOOK_LIMIT.maxXmlBytes) {
          return done(null);
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return done(null);
          const chunks: Buffer[] = [];
          let total = 0;
          stream.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > BOOK_LIMIT.maxXmlBytes) {
              stream.destroy();
              done(null);
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", () => done(null));
          stream.on("end", () => {
            try {
              done(parseComicInfo(Buffer.concat(chunks).toString("utf8")));
            } catch {
              done(null);
            }
          });
        });
      });
      zip.readEntry();
    });
  });
}

function infoMatches(info: BookInfo, title: Title, unit: number) {
  const names = new Set([title.name, ...(title.aliases ?? [])].map((name) => normalize(name)));
  const pageCount = Number(info.PageCount);
  return (
    names.has(normalize(info.Series)) &&
    info.Number === unit &&
    info.Year === title.year &&
    Number.isSafeInteger(pageCount) &&
    pageCount > 0
  );
}

function infoLanguageMatches(info: BookInfo, title: Title) {
  if (title.kind === "manga") return info.LanguageISO === "en";
  return info.LanguageISO === undefined || info.LanguageISO === "en";
}

async function localBookCandidate(
  storage: Pick<Storage, "dir">,
  title: Title,
  unit: number,
  volumesOnly: boolean,
): Promise<SeriesArtCandidate | null> {
  const pathInfo = bookPath({ ...title, volumesOnly }, unit);
  let bookDir: string;
  try {
    bookDir = await storage.dir(pathInfo.parts);
  } catch {
    return null;
  }
  const info = await readComicInfo(join(bookDir, pathInfo.name));
  if (!info || !infoMatches(info, title, unit) || !infoLanguageMatches(info, title)) return null;
  const poster = await readLocalPoster(storage, pathInfo.parts[2], pathInfo.stem + ".jpg");
  if (!poster) return null;
  return {
    ...poster,
    source: title.kind === "comic" ? "local-issue1" : "local-vol1",
    provider: "local-book",
    evidence: `${pathInfo.name} + Artwork/${pathInfo.parts[2]}/${pathInfo.stem}.jpg`,
    unit,
  };
}

async function earliestCollectedCandidate(
  storage: Pick<Storage, "dir">,
  title: Title,
): Promise<SeriesArtCandidate | null> {
  const collection = title.kind === "comic" ? "Comics" : "Manga";
  const folder = bookPath(title, 1).parts[2];
  let artworkDir: string;
  let bookDir: string;
  try {
    artworkDir = await storage.dir(["Artwork", folder]);
    bookDir = await storage.dir(["Library", collection, folder]);
  } catch {
    return null;
  }
  const names = await readdir(artworkDir);
  const prefix = folder + " ";
  const candidates: { unit: number; stem: string; name: string }[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.toLowerCase().endsWith(".jpg")) continue;
    const stem = name.slice(0, -4);
    const match = stem.slice(prefix.length).match(/^[#vc](\d+)$/i);
    if (!match) continue;
    const unit = Number(match[1]);
    if (!Number.isSafeInteger(unit) || unit <= 0) continue;
    candidates.push({ unit, stem, name });
  }
  candidates.sort((left, right) => left.unit - right.unit || left.stem.localeCompare(right.stem));
  for (const candidate of candidates) {
    const info = await readComicInfo(join(bookDir, candidate.stem + ".cbz"));
    if (!info || !infoMatches(info, title, candidate.unit) || !infoLanguageMatches(info, title)) {
      continue;
    }
    const poster = await readLocalPoster(storage, folder, candidate.name);
    if (!poster) continue;
    return {
      ...poster,
      source: "earliest-collected",
      provider: "local-book",
      evidence: `${candidate.stem}.cbz + Artwork/${folder}/${candidate.name}`,
      unit: candidate.unit,
    };
  }
  return null;
}

function trustedCoverFor(title: Title) {
  const name = normalize(title.name);
  return TRUSTED_SERIES_COVERS.find(
    (entry) =>
      entry.kind === title.kind && entry.year === title.year && normalize(entry.name) === name,
  );
}

export async function selectSeriesArtCandidate(
  deps: Pick<SeriesArtDeps, "storage" | "fetch">,
  title: Title,
): Promise<{ candidate: SeriesArtCandidate | null; notes: string[] }> {
  const notes: string[] = [];
  const http = deps.fetch ?? fetch;

  const localUnit1 = await localBookCandidate(deps.storage, title, 1, title.kind === "manga");
  if (localUnit1) return { candidate: localUnit1, notes };

  const trusted = trustedCoverFor(title);
  if (trusted) {
    try {
      const poster = await fetchPoster(http, trusted.imageUrl, PUBLISHER_ART_HOSTS);
      return {
        candidate: {
          ...poster,
          source: "trusted-official-vol1",
          provider: trusted.provider,
          evidence: trusted.evidence,
          unit: trusted.unit,
        },
        notes,
      };
    } catch (error) {
      notes.push(`trusted-cover:${errorCode(error)}`);
    }
  }

  for (const url of title.artwork ?? []) {
    try {
      const poster = await fetchPoster(http, url, METADATA_ART_HOSTS);
      return {
        candidate: {
          ...poster,
          source: "series-art",
          provider: new URL(url).host,
          evidence: `metadata artwork for ${title.id}`,
        },
        notes,
      };
    } catch (error) {
      notes.push(`metadata-art:${errorCode(error)}`);
    }
  }

  const earliest = await earliestCollectedCandidate(deps.storage, title);
  if (earliest) return { candidate: earliest, notes };
  return { candidate: null, notes };
}

function seriesMatchesTitle(series: KomgaSeries, title: Title) {
  const names = new Set([title.name, ...(title.aliases ?? [])].map((name) => normalize(name)));
  const metadataTitle = series.metadata?.title;
  if (metadataTitle && !names.has(normalize(metadataTitle))) return false;
  const releaseDate = series.metadata?.releaseDate;
  if (releaseDate) {
    const year = Number(String(releaseDate).slice(0, 4));
    if (Number.isSafeInteger(year) && year !== title.year) return false;
  }
  return true;
}

function isCustomPoster(poster: KomgaSeriesPoster, managed: ManagedSeriesPoster | undefined) {
  if (managed?.posterId === poster.id) return false;
  return poster.type === "USER_UPLOADED" || poster.type === "SIDECAR";
}

export async function ensureSeriesPoster(
  deps: SeriesArtDeps,
  title: Title,
  options: SeriesArtOptions = {},
): Promise<SeriesArtResult> {
  if (title.kind !== "comic" && title.kind !== "manga") {
    return {
      titleId: title.id,
      title: title.name,
      year: title.year,
      kind: title.kind as "comic" | "manga",
      collection: "Comics",
      status: "error",
      error: "WRONG_KIND",
    };
  }
  const collection = title.kind === "comic" ? "Comics" : "Manga";
  const base: SeriesArtResult = {
    titleId: title.id,
    title: title.name,
    year: title.year,
    kind: title.kind,
    collection,
    status: "error",
  };
  const ledger = options.ledger ?? deps.ledger ?? new FileSeriesArtLedger();
  const now = options.now ?? deps.now ?? (() => new Date().toISOString());
  try {
    await deps.storage.verify();
    const folder = bookPath(title, 1).parts[2];
    const series = await deps.komga.seriesFor(collection, folder);
    if (!series) return { ...base, status: "no-series" };
    if (!seriesMatchesTitle(series, title)) {
      return { ...base, status: "unverified", seriesId: series.id, seriesName: series.name };
    }
    const posters = await deps.komga.listSeriesPosters(series.id);
    const selected = posters.find((poster) => poster.selected);
    const managed = await ledger.get(series.id);
    if (posters.some((poster) => isCustomPoster(poster, managed))) {
      return {
        ...base,
        status: "preserved-manual",
        seriesId: series.id,
        seriesName: series.name,
        previousPosterId: selected?.id,
        previousPosterType: selected?.type ?? "GENERATED",
      };
    }
    const previousThumbnailSha256 = await deps.komga
      .readSeriesThumbnail(series.id)
      .then((bytes) => digest(bytes))
      .catch(() => undefined);
    const selection = await selectSeriesArtCandidate(
      { storage: deps.storage, fetch: options.fetch ?? deps.fetch },
      title,
    );
    const candidate = selection.candidate;
    if (!candidate) {
      return {
        ...base,
        status: "no-candidate",
        seriesId: series.id,
        seriesName: series.name,
        previousPosterId: selected?.id,
        previousPosterType: selected?.type ?? "GENERATED",
        previousThumbnailSha256,
        notes: selection.notes,
      };
    }
    const replacingManaged = !!selected && managed?.posterId === selected.id;
    if (previousThumbnailSha256 === candidate.sha256) {
      return {
        ...base,
        status: "unchanged",
        seriesId: series.id,
        seriesName: series.name,
        provider: candidate.provider,
        source: candidate.source,
        evidence: candidate.evidence,
        candidateSha256: candidate.sha256,
        previousPosterId: selected?.id,
        previousPosterType: selected?.type ?? "GENERATED",
        posterId: selected?.id,
        previousThumbnailSha256,
        thumbnailSha256: previousThumbnailSha256,
        width: candidate.width,
        height: candidate.height,
        bytes: candidate.bytes.length,
        notes: selection.notes,
      };
    }
    if (options.dryRun) {
      return {
        ...base,
        status: "dry-run",
        seriesId: series.id,
        seriesName: series.name,
        provider: candidate.provider,
        source: candidate.source,
        evidence: candidate.evidence,
        candidateSha256: candidate.sha256,
        previousPosterId: selected?.id,
        previousPosterType: selected?.type ?? "GENERATED",
        previousThumbnailSha256,
        width: candidate.width,
        height: candidate.height,
        bytes: candidate.bytes.length,
        notes: selection.notes,
      };
    }
    const uploaded = await deps.komga.addSeriesPoster(series.id, candidate.bytes, true);
    if (managed && managed.posterId !== uploaded.id) {
      await deps.komga.deleteSeriesPoster(series.id, managed.posterId).catch(() => undefined);
    }
    const after = await deps.komga.readSeriesThumbnail(series.id);
    const afterSha256 = digest(after);
    if (afterSha256 !== candidate.sha256) throw Error("SERIES_ART_VERIFY");
    try {
      await ledger.set({
        seriesId: series.id,
        posterId: uploaded.id,
        sha256: candidate.sha256,
        source: candidate.source,
        provider: candidate.provider,
        evidence: candidate.evidence,
        titleId: title.id,
        updatedAt: now(),
      });
    } catch {
      // The poster is live and selected; a missing ledger entry preserves it on the next run.
    }
    return {
      ...base,
      status: replacingManaged ? "replaced" : "selected",
      seriesId: series.id,
      seriesName: series.name,
      provider: candidate.provider,
      source: candidate.source,
      evidence: candidate.evidence,
      candidateSha256: candidate.sha256,
      previousPosterId: selected?.id,
      previousPosterType: selected?.type ?? "GENERATED",
      posterId: uploaded.id,
      previousThumbnailSha256,
      thumbnailSha256: afterSha256,
      width: candidate.width,
      height: candidate.height,
      bytes: candidate.bytes.length,
      notes: selection.notes,
    };
  } catch (error) {
    return { ...base, status: "error", error: errorCode(error) };
  }
}

export async function backfillSeriesPosters(
  deps: SeriesArtDeps,
  titles: Title[],
  options: SeriesArtOptions = {},
): Promise<SeriesArtResult[]> {
  await deps.storage.verify();
  const results: SeriesArtResult[] = [];
  for (const title of titles) {
    results.push(await ensureSeriesPoster(deps, title, options));
  }
  return results;
}
