import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Entry } from "yauzl";
import {
  bookFileParts,
  canonicalBookFile,
  nyaaMixedPack,
  packChapters,
} from "./book-feed-match";
import { normalizeBook } from "./book-normalize";
import { inspectBook, openBookZip } from "./books";
import { catalog, normalize, type Title } from "./catalog";
import { bind, validateIdentity } from "./intake";
import { bounded } from "./providers";
import { capacity, component, Storage } from "./storage";
import { digest, type State } from "./state";
import { PixelDrain, QBittorrent, resume, selectPack } from "./transfer";
import type { Hit, Target, Verdict } from "./selection";
import type { Job } from "./search";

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
  source: "nyaa" | "pixeldrain";
  provider: string;
  identity?: string;
  infoHash?: string;
  // Exact individual CBZ path selected from a multi-file Nyaa pack. When
  // absent, a single-file Nyaa torrent is expected instead.
  file?: string;
  ids?: string[];
  english?: true;
};

export type BookOffer = { plan: BookPlan; unit: number };

type BookDecision = {
  units?: unknown;
  reasons?: unknown;
  outcome?: unknown;
};

type BookHit = Hit & { english?: unknown };

export function isBookPlan(value: unknown): value is BookPlan {
  return !!value && typeof value === "object" && (value as { book?: unknown }).book === true;
}

const MAX_BYTES = 128 * 1024 ** 2;
const MAX_PACK_BYTES = 64 * 1024 ** 3;
const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const PIXEL_ID = /^[a-z0-9_-]{4,32}$/i;
const STOPPED = new Set(["stoppedDL", "stoppedUP"]);
const WAITING = /^(?:forced)?metaDL$|^checking|^allocating$|^moving$|^queuedForChecking$/i;
const RUNNING = /^(?:downloading|stalledDL|queuedDL|forcedDL|uploading|stalledUP|queuedUP|forcedUP)$/i;
const ERROR_STATE = /^(?:error|missingFiles)$/i;
const NORMALIZE_ERRORS = new Set([
  "BAD_METADATA",
  "BAD_PAGE",
  "UNSAFE_ARCHIVE",
  "UNSAFE_IMAGE",
  "ARCHIVE_LIMIT",
  "BAD_MANIFEST",
]);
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

function releaseName(name: string) {
  return name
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
    /^(?:c|ch|chapter|v|vol|volume|digital|edition|colored)(?:\d|$)/.test(rest) ||
    /^(?:digital|edition|colored)(?:c|ch|chapter|v|vol|volume|issue|part|no|number|\d)/.test(rest)
  );
}

function matchesTitle(target: Target, name: string) {
  const cleaned = cleanReleaseName(name);
  const series = normalize(cleaned);
  const aliases = [target.data.name, ...target.data.aliases]
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!aliases.some((alias) => titleBoundary(target.data.kind, series, alias))) return false;
  if (target.data.kind === "manga") {
    const prefix = cleaned.split(/\b(?:v(?:ol(?:ume)?)?|c(?:h(?:apter)?)?)\s*\d|\(\d{4}\)|\[/i)[0];
    if (!aliases.includes(normalize(prefix)) && !/digital|edition|colored/i.test(prefix)) return false;
  }
  if (target.data.kind === "comic" && !yearAllowed(target, cleaned)) return false;
  return true;
}

function exactIssueUnit(kind: BookKind, name: string): number | undefined {
  const cleaned = cleanReleaseName(name);
  if (kind === "manga") {
    const pattern = /\b(?:c|ch|chapter)\.?\s*(\d+)(?:\s*-\s*(?:c|ch|chapter)?\.?\s*(\d+))?/gi;
    const matches = [...cleaned.matchAll(pattern)];
    if (matches.length !== 1) return;
    const match = matches[0];
    if (match[2] !== undefined) return;
    const unit = Number(match[1]);
    return Number.isSafeInteger(unit) && unit > 0 ? unit : undefined;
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

function isNyaa(hit: Hit) {
  return (
    hit.provider === "nyaa" || (hit.provider === "prowlarr" && /^nyaa(?:\.si)?$/i.test(hit.origin ?? ""))
  );
}

export function bookOffer(
  target: Target,
  release: Hit,
  decision: BookDecision | null | undefined,
  pack = false,
): BookOffer | undefined {
  if (target.data.kind !== "comic" && target.data.kind !== "manga") return;
  if (target.data.generated || target.data.retired) return;
  if (release.grant || release.extra || pack) return;
  if (release.seeds === 0) return;
  const mixedPack = target.data.kind === "manga" && nyaaMixedPack(release.name, target.data);
  if (
    release.bytes !== undefined &&
    (!Number.isSafeInteger(release.bytes) ||
      release.bytes < 1 ||
      release.bytes > (mixedPack ? MAX_PACK_BYTES : MAX_BYTES))
  )
    return;
  if (
    target.data.kind === "manga" &&
    ((release.language !== undefined && release.language !== "en") ||
      /(?:\(|\[)[^)\]]*\b(?:japanese|jpn|raws?|spanish|french|german|italian|portuguese|russian|chinese|korean)\b[^)\]]*(?:\)|\])/i.test(
        release.name,
      ))
  )
    return;
  if (
    /\b(trailer|teaser|featurette|sample|recap|creditless|ncop|nced|ova|oad|bonus only|annual|variant|team[- ]up|raws? only)\b/i.test(
      release.name,
    )
  )
    return;
  if (
    target.data.kind === "comic" &&
    /\b(?:tpb|trade paperback|omnibus|collected (?:edition|volume)|graphic novel|deluxe edition)\b/i.test(
      release.name,
    )
  )
    return;
  if (!decision) return;
  const reasons = Array.isArray(decision.reasons) ? decision.reasons.map(String) : [];
  if (reasons.some((reason) => /alternate edition/i.test(reason))) return;
  if (decision.outcome === "reject") {
    if (!reasons.includes("wrong year or run")) return;
    if (reasons.some((reason) => REJECT_REASONS.has(reason))) return;
  }
  if (!matchesTitle(target, release.name)) return;
  let unit = mixedPack ? undefined : exactIssueUnit(target.data.kind, release.name);
  let selectedFile: string | undefined;
  if (mixedPack) {
    // A mixed volume/chapter pack is selectable only through one unambiguous
    // individual chapter file. Volume files, ranges, unrelated files and
    // duplicate chapter files never become candidates.
    if (!isNyaa(release)) return;
    if (!Array.isArray(release.files) || release.files.length < 2) return;
    const chapters = packChapters(target.data, release.files);
    const requested = [...new Set(target.units.map(Number))]
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .sort((a, b) => a - b);
    for (const n of requested) {
      const files = chapters.get(n);
      if (!files || files.length !== 1) continue;
      if (!bookPath(files[0])) continue;
      unit = n;
      selectedFile = files[0];
      break;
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
  };
  if (isNyaa(release)) {
    if (typeof release.infoHash !== "string" || !HEX40.test(release.infoHash)) return;
    if (release.files !== undefined && !mixedPack) {
      if (!Array.isArray(release.files) || release.files.length !== 1) return;
      if (!bookPath(release.files[0])) return;
    }
    return {
      plan: {
        ...base,
        source: "nyaa",
        infoHash: release.infoHash,
        ...(selectedFile ? { file: selectedFile } : {}),
      },
      unit,
    };
  }
  if (release.provider === "getcomics") {
    const ids = pixelIds(release);
    if (!ids.length) return;
    return { plan: { ...base, source: "pixeldrain", ids }, unit };
  }
}

export function bookDecision(target: Target, verdict: Verdict): Verdict {
  if (target.data.kind !== "comic" && target.data.kind !== "manga") return verdict;
  const offer = bookOffer(target, verdict.hit, verdict);
  if (!offer) return verdict;
  if (verdict.outcome === "review" && verdict.units.length === 1 && verdict.units[0] === offer.unit)
    return verdict;
  return {
    ...verdict,
    outcome: "review",
    units: [offer.unit],
    reasons: verdict.reasons.filter(
      (reason) =>
        reason !== "wrong year or run" &&
        reason !== "unit mapping required" &&
        reason !== "unknown coverage",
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

type Download = { data: Buffer; bytes: number };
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

function managedPackFile(files: unknown, expected: string, rootName?: string): ManagedFile {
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
    if (!parts.length || parts.some((part) => !part) || parts.length > 2) throw Error("BAD_MANIFEST");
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
    entries.every((entry) => entry.parts.length === 2 && entry.parts[0] === rootName);
  if (!flat && !rooted) throw Error("BAD_MANIFEST");
  const expectedParts = expected.split("/");
  let matches: typeof entries;
  if (flat) {
    matches = entries.filter((entry) => entry.canonical === expected);
  } else {
    if (expectedParts.length !== 1 || expectedParts.some((part) => !part)) throw Error("BAD_MANIFEST");
    matches = entries.filter((entry) => entry.parts[1] === expected);
  }
  if (matches.length !== 1) throw Error("BAD_MANIFEST");
  const selected = matches[0].file;
  if (!bookPath(selected.name) || selected.size > MAX_BYTES) throw Error("BAD_MANIFEST");
  return selected;
}

export class BookAcquisition {
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
    private http: typeof fetch = fetch,
  ) {}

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
      if (plan.file !== undefined) {
        const row = (
          await this.state.pool.query(
            "select a.state,exists(select 1 from acquisition_steps o join discoveries d on d.request=o.request and d.key=o.key where o.asset<>a.asset and o.state in ('staging','downloading','checking') and d.release->>'infoHash'=$4) other from acquisition_steps a where a.asset=$1 and a.request=$2 and a.key=$3 and a.revision=$5",
            [job.asset, job.request, job.key, plan.infoHash, job.revision],
          )
        ).rows[0];
        if (
          !row ||
          !["staging", "downloading", "checking"].includes(String(row.state)) ||
          row.other
        )
          return;
      }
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
      "update acquisition_steps set state=$2,changed=now(),progress=$3,progress_at=case when $3>progress then now() else progress_at end where asset=$1 and request=$4 and key=$5 and revision=$6 and state not in ('stopped','failed','bound')",
      [job.asset, state, bytes, job.request, job.key, job.revision],
    );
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
    type MarkDb = { query: (sql: string, params?: unknown[]) => Promise<unknown> };
    const run = (db?: MarkDb) => this.nyaaManaged(job, hash, expected, active, db);
    if (expected === undefined) return run();
    return serialPack(hash, () =>
      this.state.tx(async (db) => {
        await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
          "book-pack:" + hash,
        ]);
        const busy = await db.query(
          "select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and a.state in ('staging','downloading','checking') and d.release->>'infoHash'=$2 limit 1",
          [job.asset, hash],
        );
        if (busy.rowCount) return undefined;
        return run(db);
      }),
    );
  }

  private async nyaaManaged(
    job: Job,
    hash: string,
    expected: string | undefined,
    active: () => Promise<boolean>,
    db?: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  ): Promise<Download | undefined> {
    const existing = await this.qb.managed(this.storage, hash).catch((e) => {
      if (e instanceof Error && e.message === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (job.state !== "planned" && stalled(0, job.progress, job.started)) throw Error("STALLED");
      if (!(await active())) throw Error("SEARCH_CHANGED");
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.mark(job, "staging", 0, db);
      return;
    }
    const { files, t } = existing;
    if ((t as { hash?: unknown } | undefined)?.hash !== hash) throw Error("BAD_MANIFEST");
    const torrentRoot = expected === undefined ? undefined : managedTorrentRoot(t);
    const state = String((t as { state?: unknown } | undefined)?.state ?? "");
    if (WAITING.test(state)) {
      if (expected !== undefined && job.state === "planned") await this.mark(job, "staging", 0, db);
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      return;
    }
    if (ERROR_STATE.test(state)) throw Error("TORRENT_INVALID");
    if (!Array.isArray(files) || !files.length) {
      if (expected !== undefined && job.state === "planned") await this.mark(job, "staging", 0, db);
      if (stalled(0, job.progress, job.started)) throw Error("STALLED");
      return;
    }
    let file: ManagedFile;
    if (expected !== undefined) {
      file = managedPackFile(files, expected, torrentRoot);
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
        (only?.size as number) > MAX_BYTES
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
        await this.mark(job, "downloading", Math.floor(progress * file.size), db);
      await this.stopHash(hash);
      const dir = await this.storage.dir(["Downloads", "Incomplete"]);
      const path = join(dir, ...parts);
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size !== file.size ||
        stat.size > MAX_BYTES
      )
        throw Error("BAD_MANIFEST");
      const data = await readFile(path);
      if (data.length !== file.size || data.length > MAX_BYTES) throw Error("BAD_MANIFEST");
      return { data, bytes: data.length };
    }
    if (STOPPED.has(state)) {
      if (!(await active())) throw Error("SEARCH_CHANGED");
      const disk = await this.storage.verify();
      capacity(disk.free, file.size * 3);
      if (expected !== undefined && job.state === "planned")
        await this.mark(job, "staging", Math.floor(progress * file.size), db);
      await this.qb.start(this.storage, hash, [file.index], active);
      await this.mark(job, "downloading", Math.floor(progress * file.size), db);
      return;
    }
    if (RUNNING.test(state)) {
      if (!confirmed) throw Error("SELECTION_NOT_CONFIRMED");
      const bytes = Math.floor(progress * file.size);
      if (stalled(bytes, job.progress, job.started)) throw Error("STALLED");
      await this.mark(job, "downloading", bytes, db);
      return;
    }
    if (stalled(Math.floor(progress * file.size), job.progress, job.started)) throw Error("STALLED");
  }

  private async pixelInfo(id: string): Promise<PixelInfo> {
    const response = await this.http("https://pixeldrain.com/api/file/" + id + "/info", {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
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
        if (!leaf.toLowerCase().endsWith(".cbz")) {
          invalid = true;
          continue;
        }
        const total = Number(info?.bytes);
        if (!Number.isSafeInteger(total) || total < 1 || total > MAX_BYTES) {
          invalid = true;
          continue;
        }
        capacity((await this.storage.verify()).free, total * 3);
        const key = digest(["book-pixeldrain", id, leaf, String(total)].join("/")).slice(0, 40);
        const part = join(dir, key + ".part");
        const st = await lstat(part).catch((e) => {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          return null;
        });
        if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > total))
          throw Error("UNSAFE_PATH");
        try {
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
          const data = await readFile(part);
          if (data.length !== total) throw Error("INTERRUPTED");
          const sha256 = digest(data);
          if (sha256 !== info.sha256) {
            await this.quarantine(sha256, data);
            throw Error("CHECKSUM");
          }
          return { data, bytes: data.length };
        } catch (e) {
          if (
            signal.aborted ||
            e === undefined ||
            (e instanceof Error && ["RATE_LIMIT", "SIZE_LIMIT", "UNSAFE_PATH"].includes(e.message))
          )
            throw e;
          last = e;
        }
      }
      if (invalid && !last) throw Error("BAD_MANIFEST");
      if (last instanceof Error && ["BAD_MANIFEST", "CHECKSUM", "QUARANTINED"].includes(last.message))
        throw last;
      throw Error("TRANSFER_INTERRUPTED");
    } finally {
      db.release(true);
    }
  }

  private async quarantine(hash: string, data: Buffer) {
    await this.storage.publish(["Quarantine"], hash + ".blocked", data);
  }

  private async titleFor(plan: BookPlan, hash: string, data: Buffer) {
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
      await this.quarantine(hash, data);
      throw Error("BAD_METADATA");
    }
    return title;
  }

  private async normalizeDownload(plan: BookPlan, data: Buffer, originalHash: string) {
    const title = await this.titleFor(plan, originalHash, data);
    let english = plan.english === true;
    if (title.kind === "manga" && !english) {
      let comicInfo: boolean;
      try {
        comicInfo = await hasComicInfo(data);
      } catch {
        await this.quarantine(originalHash, data);
        throw Error("QUARANTINED");
      }
      if (!comicInfo) {
        await this.quarantine(originalHash, data);
        throw Error("BAD_METADATA");
      }
      english = true;
    } else if (title.kind === "comic") {
      english = true;
    }
    let normalized: Buffer;
    try {
      normalized = await normalizeBook(data, title, plan.unit, english);
    } catch (e) {
      await this.quarantine(originalHash, data);
      const code = e instanceof Error ? e.message : "";
      throw Error(NORMALIZE_ERRORS.has(code) ? code : "QUARANTINED");
    }
    if (normalized.length < 1 || normalized.length > MAX_BYTES) {
      await this.quarantine(originalHash, data);
      throw Error("BAD_MANIFEST");
    }
    try {
      const { info } = await inspectBook(normalized);
      validateIdentity(title, plan.unit, info);
    } catch {
      await this.quarantine(originalHash, data);
      throw Error("BAD_METADATA");
    }
    return { data: normalized, hash: digest(normalized) };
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
    let downloaded: Download | undefined;
    if (plan.source === "nyaa") {
      downloaded = await this.nyaa(job, plan, active);
    } else if (plan.source === "pixeldrain") {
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
        downloaded = await this.downloadPixelDrain(plan, cancel.signal, (n) => {
          received = n;
        });
      } catch (e) {
        if (cancel.signal.aborted && cancel.signal.reason instanceof Error) throw cancel.signal.reason;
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
    const originalHash = digest(downloaded.data);
    const prepared = await this.normalizeDownload(plan, downloaded.data, originalHash);
    const name = prepared.hash + ".cbz";
    await this.storage.publish(["Downloads", "Complete"], name, prepared.data);
    if (!(await active())) throw Error("SEARCH_CHANGED");
    await bind(this.state, this.storage, job.asset, name, prepared.hash, undefined, {
      request: job.request,
      key: job.key,
      revision: job.revision,
      actor: job.actor,
      kind: plan.kind,
      identity: plan.identity,
      hash: plan.source === "nyaa" ? plan.infoHash : undefined,
    });
    return "bound";
  }
}
