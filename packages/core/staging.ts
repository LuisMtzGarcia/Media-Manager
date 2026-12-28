import { component, Storage } from "./storage";
import { admitDownload, releaseAdmission } from "./space";
import {
  APP_STOPPED,
  explicitPackSelection,
  OWNER_PAUSED,
  QBittorrent,
  qbitStoppedByClient,
  recordedPackSelections,
  rememberPackSelections,
} from "./transfer";
import type { State } from "./state";
import { log } from "./log";

export const STAGING = {
  preparing: "preparing",
  downloading: "predownloading",
  staged: "prestaged",
  stopping: "prestop",
  stopped: "prestopped",
  failed: "prefailed",
} as const;

export const stagingUsage =
  "Use /stage ID KEY CONFIRM to authorize once managed staging, verification, binding and publication of this exact stored, non-rejected movie torrent discovery. It downloads one unambiguous feature video to Downloads/Incomplete only; normal post-transfer checks still apply. It creates no standing trust, grant, pack consent, subtitle evidence or bypass. Progress appears here and in /results ID. /cancel ID or /revoke ID KEY stops managed staging.";

export const ACTIVE_STAGING_STATES = [
  STAGING.preparing,
  STAGING.downloading,
  STAGING.staged,
  STAGING.stopping,
] as const;
export const ACTIVE_TRANSFER_STATES = [
  "planned",
  "downloading",
  "checking",
  "staging",
  ...ACTIVE_STAGING_STATES,
] as const;
export const ACTIVE_TRANSFER_SQL = ACTIVE_TRANSFER_STATES.map((state) => `'${state}'`).join(",");

export function isStagingState(state: unknown) {
  return typeof state === "string" && Object.values(STAGING).some((value) => value === state);
}

export function isActiveStagingState(state: unknown) {
  return typeof state === "string" && (ACTIVE_STAGING_STATES as readonly string[]).includes(state);
}

export type StageFile = {
  name: string;
  index: number;
  priority: number;
  progress?: number;
  size: number;
};

const MAX_FILES = 200;
const MAX_PACK_FILES = 2000;
const VIDEO = /\.(?:mkv|mp4)$/i;
const SUBTITLE = /\.(?:srt|ass|ssa|vtt|sub|idx|sup)$/i;
const BENIGN_SIDE =
  /\.(?:txt|nfo|sfv|md5|sha1|sha256|url|m3u|cue|log|jpe?g|png|webp|gif|bmp|avif|tiff?|ttf|otf|woff2?|mka|flac|mp3|m4a|aac|ogg|opus|wav)$/i;
const SIDE_MARKER =
  /\b(?:trailer|teaser|featurette|sample|recap|bonus\s+only|deleted\s+scenes|behind\s+the\s+scenes|making\s+of)\b/i;
const SIDE_FOLDER =
  /^(?:extras?|bonus(?:es)?|specials?|featurettes?|special features|bonus features|extra features|bonus material|bonusmaterial|sondermaterial|extras? (?:&|and|y) bonus|contenido extra|material extra|contenidos especiales|suppléments?|supplements?|contenuti speciali|materiali extra|bônus|дополнительные материалы|бонусы|特典(?:映像)?|花絮|특별 영상|보너스|interviews?|trailers?|samples?)$/i;
const EPISODE_TOKEN =
  /(?<![A-Za-z0-9])(?:S(\d{1,3})E(\d{1,4})|(?:episode|ep|e)[\s._-]*(\d{1,4}))(?![0-9])/gi;
const EPISODE_RANGE =
  /(?<![A-Za-z0-9])(?:S\d{1,3}E\d{1,4}\s*[-~]\s*E?\d|(?:episode|ep|e)[\s._-]*\d{1,3}\s*(?:[-~]|to)\s*(?:(?:episode|ep|e)[\s._-]*)?\d{1,3}(?![0-9pPiI]))/i;
const EPISODE_MULTI =
  /(?<![A-Za-z0-9])(?:S\d{1,3}E\d{1,4}E\d{1,4}|(?:episode|ep|e)[\s._-]*\d{1,3}E\d{1,3})(?![0-9])/i;
const SEASON_CONTEXT = /(?<![A-Za-z0-9])(?:season[\s._-]*|s)(\d{1,3})(?![0-9])/gi;

function validatedPath(name: unknown) {
  if (typeof name !== "string" || !name || name.length > 480) throw Error("UNSAFE_PATH");
  const parts = name.split(/[\\/]/);
  if (!parts.length) throw Error("UNSAFE_PATH");
  for (const part of parts) {
    if (part === "." || part === "..") throw Error("UNSAFE_PATH");
    component(part);
  }
  return parts.join("/");
}

export function safeStagedPath(name: unknown) {
  return validatedPath(name);
}

type InspectedFile = {
  index: number;
  name: string;
  path: string;
  size: number;
  kind: "video" | "benign" | "subtitle";
};

function readFiles(files: readonly StageFile[], maxFiles: number, skipUnsafePaths: boolean) {
  if (!Array.isArray(files) || !files.length || files.length > maxFiles)
    throw Error("STAGING_UNEXPECTED_FILES");
  const indexes = new Set<number>();
  const paths = new Set<string>();
  const inspected: InspectedFile[] = [];
  const skipped: StageFile[] = [];
  for (const item of files) {
    if (!item || typeof item !== "object") throw Error("STAGING_UNSAFE_METADATA");
    if (
      !Number.isSafeInteger(item.index) ||
      item.index < 0 ||
      !Number.isSafeInteger(item.size) ||
      item.size <= 0 ||
      !Number.isSafeInteger(item.priority) ||
      item.priority < 0 ||
      (item.progress !== undefined &&
        (typeof item.progress !== "number" ||
          !Number.isFinite(item.progress) ||
          item.progress < 0 ||
          item.progress > 1))
    )
      throw Error("STAGING_UNSAFE_METADATA");
    if (indexes.has(item.index)) throw Error("STAGING_UNSAFE_METADATA");
    let path: string;
    try {
      path = validatedPath(item.name);
    } catch (e) {
      if (skipUnsafePaths && e instanceof Error && e.message === "UNSAFE_PATH") {
        indexes.add(item.index);
        skipped.push(item);
        continue;
      }
      throw e;
    }
    const lower = path.toLowerCase();
    if (paths.has(lower)) throw Error("STAGING_UNSAFE_METADATA");
    indexes.add(item.index);
    paths.add(lower);
    if (VIDEO.test(lower)) {
      inspected.push({ index: item.index, name: item.name, path, size: item.size, kind: "video" });
    } else if (BENIGN_SIDE.test(lower)) {
      inspected.push({ index: item.index, name: item.name, path, size: item.size, kind: "benign" });
    } else if (!SUBTITLE.test(lower)) {
      throw Error("STAGING_UNEXPECTED_FILES");
    } else {
      inspected.push({ index: item.index, name: item.name, path, size: item.size, kind: "subtitle" });
    }
  }
  return { inspected, skipped };
}

function inspectFiles(files: readonly StageFile[], maxFiles = MAX_FILES) {
  return readFiles(files, maxFiles, false).inspected;
}

export function selectFeature(files: readonly StageFile[]) {
  const inspected = inspectFiles(files);
  let video: { index: number; name: string; path: string; size: number } | undefined;
  for (const item of inspected) {
    if (item.kind !== "video") continue;
    if (video) throw Error("STAGING_AMBIGUOUS_VIDEO");
    if (SIDE_MARKER.test(item.path) || sidePath(item.path)) throw Error("STAGING_NOT_FEATURE");
    video = { index: item.index, name: item.name, path: item.path, size: item.size };
  }
  if (!video) throw Error("STAGING_NO_VIDEO");
  return video;
}

export type EpisodeFile = {
  index: number;
  name: string;
  path: string;
  size: number;
  season: number;
  episode: number;
};

function contextSeason(path: string) {
  const matches = [...path.matchAll(SEASON_CONTEXT)];
  if (!matches.length) return 1;
  const season = Number(matches[matches.length - 1][1]);
  return Number.isSafeInteger(season) && season >= 1 ? season : undefined;
}

function parseEpisode(path: string) {
  const leaf = path.split("/").pop() ?? path;
  if (EPISODE_RANGE.test(leaf) || EPISODE_MULTI.test(leaf)) throw Error("EPISODE_AMBIGUOUS");
  const tokens = [...leaf.matchAll(EPISODE_TOKEN)];
  if (tokens.length > 1) throw Error("EPISODE_AMBIGUOUS");
  if (!tokens.length) return undefined;
  const token = tokens[0];
  const season = token[1] !== undefined ? Number(token[1]) : contextSeason(path);
  const episode = Number(token[2] ?? token[3]);
  if (
    season === undefined ||
    !Number.isSafeInteger(season) ||
    season < 1 ||
    !Number.isSafeInteger(episode) ||
    episode < 1
  )
    return undefined;
  return { season, episode };
}

function sidePath(path: string) {
  const parts = path.split("/");
  return parts.slice(1, -1).some((part) => SIDE_FOLDER.test(part));
}

function sideVideo(path: string) {
  return SIDE_MARKER.test(path) || sidePath(path);
}

function packEpisodes(files: readonly StageFile[]) {
  const { inspected, skipped } = readFiles(files, MAX_PACK_FILES, true);
  const episodes: EpisodeFile[] = [];
  for (const item of inspected) {
    if (item.kind !== "video") continue;
    if (sideVideo(item.path)) continue;
    const parsed = parseEpisode(item.path);
    if (!parsed) continue;
    if (episodes.some((e) => e.season === parsed.season && e.episode === parsed.episode))
      throw Error("EPISODE_AMBIGUOUS");
    episodes.push({
      index: item.index,
      name: item.name,
      path: item.path,
      size: item.size,
      season: parsed.season,
      episode: parsed.episode,
    });
  }
  return { episodes, skipped };
}

export function seasonEpisodes(files: readonly StageFile[]): EpisodeFile[] | null {
  const { episodes } = packEpisodes(files);
  return episodes.length ? episodes : null;
}

function skippedRequestedEpisode(skipped: readonly StageFile[], season: number, unit: number) {
  return skipped.some((file) => {
    if (typeof file.name !== "string" || !file.name) return false;
    const path = file.name.replace(/\\/g, "/");
    if (!VIDEO.test(path) || sideVideo(path)) return false;
    let parsed: { season: number; episode: number } | undefined;
    try {
      parsed = parseEpisode(path);
    } catch {
      return false;
    }
    return parsed?.season === season && parsed.episode === unit;
  });
}

export function selectEpisodes(files: readonly StageFile[], season: number, units: readonly number[]) {
  const { episodes, skipped } = packEpisodes(files);
  const requestedUnsafe = () =>
    Number.isSafeInteger(season) &&
    season >= 1 &&
    Array.isArray(units) &&
    units.some(
      (unit) =>
        Number.isSafeInteger(unit) && unit >= 1 && skippedRequestedEpisode(skipped, season, unit),
    );
  if (!episodes.length) {
    if (requestedUnsafe()) throw Error("UNSAFE_PATH");
    throw Error("EPISODE_MISSING");
  }
  if (
    !Number.isSafeInteger(season) ||
    season < 1 ||
    !Array.isArray(units) ||
    !units.length ||
    units.some((unit) => !Number.isSafeInteger(unit) || unit < 1) ||
    new Set(units).size !== units.length
  )
    throw Error("EPISODE_MISSING");
  return units.map((unit) => {
    const matches = episodes.filter((e) => e.season === season && e.episode === unit);
    if (skippedRequestedEpisode(skipped, season, unit)) throw Error("UNSAFE_PATH");
    if (!matches.length) throw Error("EPISODE_MISSING");
    if (matches.length > 1) throw Error("EPISODE_AMBIGUOUS");
    return matches[0];
  });
}

function prioritised(files: readonly StageFile[], wanted: number | readonly number[]) {
  const set = new Set(typeof wanted === "number" ? [wanted] : wanted);
  return files.every((file) => set.has(file.index) === file.priority > 0);
}

export function selectionConfirmed(files: readonly StageFile[], wanted: number | readonly number[]) {
  return prioritised(files, wanted);
}

type StagingRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  progress: number | string;
  progress_at: Date | string | number;
  revision: number;
  error: string | null;
  changed: Date | string | number;
  phase: string;
  expired: boolean;
  attempt: number;
  srevision: number;
  units: number[];
  actor: string;
  title: string;
  season: number;
  unit: number;
  kind: string;
  retired: string | null;
  generated: string | null;
  hash: string;
  outcome: string | null;
  dattempt: number;
  rejected: boolean;
  accepted: boolean;
  asset_state: string;
};

const WAITING = /^(?:forced)?metaDL$|^checking|^allocating$|^moving$|^queuedForChecking$/i;
const RUNNING = /^(?:downloading|stalledDL|queuedDL|forcedDL|uploading|stalledUP|queuedUP|forcedUP)$/i;
const STOPPED = new Set(["stoppedDL", "stoppedUP", "pausedDL", "pausedUP"]);
const STALL_MS = 30 * 60 * 1000;
// Managed staging lives on the verified USB ExtHDD; checking and moving large
// files there can legitimately run for hours without byte progress.
export const LONG_STALL_MS = 6 * 60 * 60 * 1000;

export function stagingStalled(
  progressAt: Date | string | number,
  limitMs: number,
  now = Date.now(),
) {
  const since =
    progressAt instanceof Date
      ? progressAt.getTime()
      : typeof progressAt === "number"
        ? progressAt
        : Date.parse(progressAt);
  return Number.isFinite(since) && now - since >= limitMs;
}

function stagingDowntime(changed: Date | string | number, limitMs: number, now = Date.now()) {
  const since =
    changed instanceof Date
      ? changed.getTime()
      : typeof changed === "number"
        ? changed
        : Date.parse(changed);
  return Number.isFinite(since) && now - since >= limitMs;
}

function waitingProgress(files: readonly StageFile[]) {
  let bytes = 0;
  for (const file of files) {
    const progress =
      typeof file.progress === "number" && Number.isFinite(file.progress)
        ? Math.min(1, Math.max(0, file.progress))
        : 0;
    bytes += Math.floor(progress * file.size);
  }
  return bytes;
}

export function stagingError(error: unknown) {
  if (error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z_]{3,40}$/.test(code) ? code : "STAGING_FAILED";
}

export class Staging {
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
  ) {}

  private blocked(row: StagingRow) {
    if (row.phase === "cancelled") return "CANCELLED";
    if (row.phase === "expired" || row.expired) return "EXPIRED";
    if (row.phase === "complete" || row.phase === "processing") return "SEARCH_CHANGED";
    if (Number(row.srevision) < Number(row.revision)) return "SEARCH_CHANGED";
    if (!row.accepted) return "SEARCH_CHANGED";
    if (row.rejected || row.outcome === "reject") return "REJECTED";
    if (Number(row.dattempt) !== Number(row.attempt)) return "SEARCH_CHANGED";
    if (!["movie", "tv", "anime", "animeMovie"].includes(row.kind)) return "WRONG_KIND";
    if (row.retired === "true" || row.generated === "true") return "NOT_ELIGIBLE";
    if (row.asset_state !== "needs_source") return "SEARCH_CHANGED";
    if (
      !Array.isArray(row.units) ||
      !row.units.map(Number).includes(Number(row.unit))
    )
      return "WRONG_UNIT";
    if (typeof row.hash !== "string" || !/^[a-f0-9]{40}$/.test(row.hash)) return "BAD_MANIFEST";
    return undefined;
  }

  private async authorized(row: StagingRow, hash: string) {
    const result = await this.state.pool.query(
      `select 1 as ok
       from acquisition_steps a
       join searches s on s.request=a.request
       join requests r on r.id=s.request
       join titles t on t.id=r.title
       join assets ast on ast.id=a.asset
       join discoveries d on d.request=a.request and d.key=a.key
       where a.asset=$1 and a.request=$2 and a.key=$3 and a.revision=$4
         and a.state in ('preparing','predownloading')
         and s.revision>=$4
         and s.phase not in ('cancelled','expired','complete','processing')
         and s.expires>now()
         and d.attempt=s.attempt and not d.rejected and d.accepted
         and coalesce(d.decision->>'outcome','')<>'reject'
         and d.release->>'infoHash'=$5
         and t.data->>'kind' in ('movie','tv','anime','animeMovie')
         and (t.data->>'kind'='movie' or exists(select 1 from owner_channels oc where oc.actor=r.actor and oc.verified and oc.approval_rights and oc.revoked_at is null))
         and coalesce(t.data->>'retired','')<>'true'
         and coalesce(t.data->>'generated','')<>'true'
         and r.actor=$6
         and ast.title=r.title and ast.season=r.season and ast.unit=any(r.units)
         and ast.state='needs_source'`,
      [row.asset, row.request, row.key, row.revision, hash, row.actor],
    );
    return !!result.rowCount;
  }

  private async setActiveError(row: StagingRow, code: string | null) {
    await this.state.pool.query(
      "update acquisition_steps set error=$5,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state=$6",
      [row.asset, row.request, row.key, row.revision, code, row.state],
    );
  }

  private async markStopped(row: StagingRow, reason: string) {
    await this.state.pool.query(
      "update acquisition_steps set state='prestopped',error=case when state='prestop' and error is not null then error else $5 end,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state in ('preparing','predownloading','prestaged','prestop')",
      [row.asset, row.request, row.key, row.revision, reason],
    );
  }

  private async stopManaged(row: StagingRow, reason: string) {
    try {
      await this.qb.stop(this.storage, row.hash);
    } catch (e) {
      const code = stagingError(e);
      if (code === "TORRENT_MISSING") {
        // Nothing managed remains to stop.
      } else if (code === "UNMANAGED_TORRENT") {
        await this.markStopped(row, "UNMANAGED_TORRENT");
        return;
      } else {
        log("STAGING_STOP_FAILED", row.request, "staging");
        return;
      }
    }
    await this.markStopped(row, reason);
  }

  private async fail(row: StagingRow, code: string) {
    let stopError: string | undefined;
    try {
      await this.qb.stop(this.storage, row.hash);
    } catch (e) {
      stopError = stagingError(e);
    }
    if (stopError && !["TORRENT_MISSING", "UNMANAGED_TORRENT", "QBIT_CONFIG"].includes(stopError)) {
      await this.setActiveError(row, code);
      return;
    }
    await this.state.pool.query(
      "update acquisition_steps set state='prefailed',error=$5,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state in ('preparing','predownloading')",
      [row.asset, row.request, row.key, row.revision, code],
    );
  }

  private async transitionToDownload(row: StagingRow, progress: number) {
    const updated = await this.state.pool.query(
      "update acquisition_steps set state='predownloading',progress=$5,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='preparing'",
      [row.asset, row.request, row.key, row.revision, progress],
    );
    if (!updated.rowCount) await this.stopManaged(row, "SEARCH_CHANGED");
  }

  private async updateWaitingProgress(row: StagingRow, progress: number) {
    await this.state.pool.query(
      "update acquisition_steps set progress=$5,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state=$6",
      [row.asset, row.request, row.key, row.revision, progress, row.state],
    );
  }

  private async updateProgress(row: StagingRow, progress: number) {
    const updated = await this.state.pool.query(
      "update acquisition_steps set progress=$5,error=null,changed=now(),progress_at=case when $5>progress then now() else progress_at end where asset=$1 and request=$2 and key=$3 and revision=$4 and state='predownloading'",
      [row.asset, row.request, row.key, row.revision, progress],
    );
    if (!updated.rowCount) await this.stopManaged(row, "SEARCH_CHANGED");
  }

  private async advance(row: StagingRow) {
    const hash = row.hash;
    const active = () => this.authorized(row, hash);
    try {
      await this.storage.verify();
    } catch (e) {
      await this.setActiveError(row, stagingError(e));
      return;
    }
    const existing = await this.qb.managed(this.storage, hash).catch((e) => {
      if (stagingError(e) === "TORRENT_MISSING") return null;
      throw e;
    });
    if (!existing) {
      if (row.state !== STAGING.preparing) throw Error("TORRENT_MISSING");
      if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
      await this.qb.stage(this.storage, "magnet:?xt=urn:btih:" + hash, true);
      await this.setActiveError(row, null);
      return;
    }
    const tstate = String(existing.t?.state ?? "");
    const files = existing.files as StageFile[];
    if (!Array.isArray(files)) throw Error("STAGING_UNSAFE_METADATA");
    if (/^(?:error|missingFiles)$/i.test(tstate)) throw Error("STAGING_TORRENT_ERROR");
    if (WAITING.test(tstate)) {
      const observed = waitingProgress(files);
      if (observed > Number(row.progress)) {
        await this.updateWaitingProgress(row, observed);
        return;
      }
      const limit = /^(?:checking|moving)/i.test(tstate) ? LONG_STALL_MS : STALL_MS;
      if (stagingDowntime(row.changed, limit)) {
        await this.updateWaitingProgress(row, Number(row.progress));
        return;
      }
      if (stagingStalled(row.progress_at, limit)) throw Error("STALLED");
      await this.setActiveError(row, null);
      return;
    }
    if (!files.length) throw Error("STAGING_UNSAFE_METADATA");
    const episodeMode = row.kind === "tv" || row.kind === "anime";
    const episodes = episodeMode ? seasonEpisodes(files) : null;
    let chosen: { index: number; name: string; path: string; size: number }[];
    let wanted: number[];
    if (episodes) {
      chosen = selectEpisodes(files, Number(row.season), [Number(row.unit)]);
      const episodeIndexes = episodes.map((episode) => episode.index);
      const recorded = (await recordedPackSelections(this.state.pool, hash)).filter((index) =>
        episodeIndexes.includes(index),
      );
      const activeEpisodes = explicitPackSelection(
        files,
        episodeIndexes,
        recorded.length ? recorded : undefined,
      );
      wanted = [
        ...new Set([...recorded, ...activeEpisodes, ...chosen.map((file) => file.index)]),
      ].sort((a, b) => a - b);
    } else {
      const feature = selectFeature(files);
      chosen = [feature];
      wanted = [feature.index];
    }
    const selected = chosen.map(
      (file) => files.find((item) => item.index === file.index) as StageFile,
    );
    const totalSize = chosen.reduce((sum, file) => sum + file.size, 0);
    const bytesOf = () =>
      chosen.reduce(
        (sum, file, index) => sum + Math.floor((selected[index].progress ?? 0) * file.size),
        0,
      );
    const complete = selected.every((file) => file.progress === 1);
    if (row.state === STAGING.preparing) {
      if (tstate === "stoppedUP" || tstate === "pausedUP") {
        if (String(existing.t?.hash ?? "") !== hash) throw Error("UNMANAGED_TORRENT");
        if (chosen.some((file) => !file.path.toLowerCase().endsWith(".mkv")))
          throw Error("STAGING_UNSUPPORTED");
        if (!prioritised(files, wanted)) {
          if (!episodes) throw Error("SELECTION_NOT_CONFIRMED");
        } else if (!complete) {
          if (!episodes) throw Error("STAGING_INCOMPLETE");
        } else {
          try {
            await this.storage.verify();
          } catch (e) {
            await this.setActiveError(row, stagingError(e));
            return;
          }
          if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
          if (episodes) await rememberPackSelections(this.state.pool, hash, wanted);
          const updated = await this.state.pool.query(
            "update acquisition_steps set state='prestaged',progress=$5,error=null,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='preparing'",
            [row.asset, row.request, row.key, row.revision, totalSize],
          );
          if (!updated.rowCount) await this.stopManaged(row, "SEARCH_CHANGED");
          return;
        }
      }
      if (STOPPED.has(tstate)) {
        if (qbitStoppedByClient(existing.t)) throw Error("STALLED");
        if (!files.length && row.error !== APP_STOPPED) {
          if (row.error !== OWNER_PAUSED) await this.setActiveError(row, OWNER_PAUSED);
          return;
        }
        if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
        await admitDownload(this.storage, this.state, {
          asset: row.asset,
          kind: row.kind,
          bytes: totalSize,
          progress: bytesOf(),
        });
        if (episodes) await rememberPackSelections(this.state.pool, hash, wanted);
        if ((await this.qb.start(this.storage, hash, wanted, active)) === "pending") return;
        await this.transitionToDownload(row, bytesOf());
        return;
      }
      if (RUNNING.test(tstate)) {
        if (!prioritised(files, wanted)) throw Error("SELECTION_NOT_CONFIRMED");
        if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
        await this.transitionToDownload(row, bytesOf());
        return;
      }
      throw Error("STAGING_UNEXPECTED_STATE");
    }
    if (row.state === STAGING.downloading) {
      if (!prioritised(files, wanted)) throw Error("SELECTION_NOT_CONFIRMED");
      const bytes = bytesOf();
      if (complete) {
        if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
        const wantedComplete = wanted.every((index) => {
          const file = files.find((item) => item.index === index);
          return file?.progress === 1;
        });
        if (wantedComplete) {
          try {
            await this.qb.stop(this.storage, hash);
          } catch (e) {
            if (stagingError(e) !== "TORRENT_MISSING") throw e;
          }
        }
        if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
        if (episodes) await rememberPackSelections(this.state.pool, hash, wanted);
        const updated = await this.state.pool.query(
          "update acquisition_steps set state='prestaged',progress=$5,error=null,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='predownloading'",
          [row.asset, row.request, row.key, row.revision, totalSize],
        );
        if (!updated.rowCount) await this.stopManaged(row, "SEARCH_CHANGED");
        else await releaseAdmission(this.state, row.asset);
        return;
      }
      if (STOPPED.has(tstate)) {
        if (qbitStoppedByClient(existing.t)) throw Error("STALLED");
        if (row.error !== APP_STOPPED) {
          if (row.error !== OWNER_PAUSED) await this.setActiveError(row, OWNER_PAUSED);
          return;
        }
        if (!(await active())) return this.stopManaged(row, "SEARCH_CHANGED");
        await admitDownload(this.storage, this.state, {
          asset: row.asset,
          kind: row.kind,
          bytes: totalSize,
          progress: bytes,
        });
        if (episodes) await rememberPackSelections(this.state.pool, hash, wanted);
        if ((await this.qb.start(this.storage, hash, wanted, active)) === "pending") return;
        await this.updateProgress(row, bytes);
        return;
      }
      if (RUNNING.test(tstate)) {
        if (bytes > Number(row.progress)) {
          await this.updateProgress(row, bytes);
          return;
        }
        if (stagingDowntime(row.changed, STALL_MS)) {
          await this.updateWaitingProgress(row, Number(row.progress));
          return;
        }
        if (stagingStalled(row.progress_at, STALL_MS)) throw Error("STALLED");
        await this.updateProgress(row, bytes);
        return;
      }
      throw Error("STAGING_UNEXPECTED_STATE");
    }
    throw Error("STAGING_UNEXPECTED_STATE");
  }

  async reconcile() {
    const rows = (
      await this.state.pool.query(
        `select a.asset,a.request,a.key,a.state,a.progress,a.progress_at,a.revision,a.error,a.changed,
                s.phase,s.expires<=now() expired,s.attempt,s.revision as srevision,r.units,r.actor,
                r.title,r.season,ast.unit,t.data->>'kind' as kind,
                t.data->>'retired' as retired,t.data->>'generated' as generated,
                d.release->>'infoHash' as hash,d.decision->>'outcome' as outcome,
                d.attempt as dattempt,d.rejected,d.accepted,ast.state as asset_state
         from acquisition_steps a
         join searches s on s.request=a.request
         join requests r on r.id=s.request
         join titles t on t.id=r.title
         join assets ast on ast.id=a.asset
         join discoveries d on d.request=a.request and d.key=a.key
         where a.state in ('preparing','predownloading','prestop')
         order by a.changed,a.asset limit 25`,
      )
    ).rows as StagingRow[];
    for (const row of rows) {
      if (row.state === STAGING.stopping) {
        await this.stopManaged(row, row.error || "REVOKED");
        continue;
      }
      const reason = this.blocked(row);
      if (reason) {
        await this.stopManaged(row, reason);
        continue;
      }
      if (row.state === STAGING.staged) continue;
      try {
        await this.advance(row);
      } catch (e) {
        const code = stagingError(e);
        if (code === "SEARCH_CHANGED") await this.stopManaged(row, code);
        else if (code === "LOW_SPACE")
          await this.setActiveError(row, e instanceof Error ? e.message : code);
        else await this.fail(row, code);
      }
    }
    return rows.length;
  }
}
