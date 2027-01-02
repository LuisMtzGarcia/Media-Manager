import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { normalize, type Title } from "./catalog";
import {
  bind,
  evidence,
  movieSubtitleRule,
  type RequiredLanguage,
  verifiedTracks,
} from "./intake";
import {
  evaluateMovieAudioPreference,
  normalizeMovieAudio,
  requiredSubtitleLanguages,
  subtitleLanguagesPresent,
  type AudioPreferenceResult,
} from "./movie-preferences";
import { log } from "./log";
import { dismissPostAlerts, insertPostAlert, suppressStalePostAlerts } from "./post-alerts";
import { inspectVideo } from "./video";
import {
  safeStagedPath,
  seasonEpisodes,
  selectEpisodes,
  selectFeature,
  selectionConfirmed,
  stagingError,
  type StageFile,
} from "./staging";
import type { Hit } from "./selection";
import { type State } from "./state";
import { component, Storage, verifiedFileHash } from "./storage";
import { QBittorrent } from "./transfer";
import { DbMoveJournal, reconcileImportMoves } from "./import-move";

export const POST_TRANSFER = {
  pending: "pending",
  working: "working",
  held: "held",
  handed: "handed",
  stopped: "stopped",
} as const;

export type PostTransferState = (typeof POST_TRANSFER)[keyof typeof POST_TRANSFER];

type Release = Partial<Hit> & {
  provider?: string;
  issuer?: string;
  name?: string;
  infoHash?: string;
  extra?: boolean;
};

type Row = {
  asset: string;
  request: string;
  key: string;
  revision: number | string;
  step_state: string;
  progress: number | string;
  step_error: string | null;
  phase: string;
  expired: boolean;
  attempt: number;
  srevision: number;
  enabled: boolean;
  actor: string;
  title_id: string;
  season: number;
  units: number[];
  unit: number;
  asset_title: string;
  asset_season: number;
  asset_state: string;
  title_data: Title & { retired?: boolean; generated?: boolean };
  release: Release;
  decision: { outcome?: string } | null;
  dattempt: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
  trusted: boolean;
  audio_preference?: string | null;
  subtitle_preference?: string | null;
  post_state: string | null;
  post_path: string | null;
  post_index: number | string | null;
  post_bytes: number | string | null;
  post_hash: string | null;
  post_evidence: Partial<EvidenceDoc> | null;
  post_error: string | null;
  post_revision: number | string | null;
  post_request: string | null;
  post_key: string | null;
  post_subtitle_probe: string | null;
  post_moved_to: string | null;
};

type SweepRow = {
  asset: string;
  post_state: string;
  step_state: string;
  step_error: string | null;
  phase: string;
  expired: boolean;
  attempt: number;
  srevision: number;
  revision: number | string;
  dattempt: number;
  rejected: boolean;
  decision: { outcome?: string } | null;
  title_data: Title & { retired?: boolean; generated?: boolean };
  release: Release;
  units: number[];
  unit: number;
};

type Post = {
  state: string | null;
  request: string | null;
  key: string | null;
  revision: number | null;
  path: string | null;
  index: number | null;
  bytes: number | null;
  hash: string | null;
  evidence: Partial<EvidenceDoc> | null;
  subtitleProbe: string | null;
  movedTo: string | null;
};

type Technical = {
  action: string;
  profile: string;
  duration: number;
  width: number;
  height: number;
  codec: string;
  pq: boolean;
  audio: { language?: string; codec: string; delivery: string }[];
  embedded: { language?: string; forced: boolean; codec: string }[];
  mediaInfo: string[];
  mkvTracks?: number;
  hardwareVerified: false;
};

type SubtitleTrack = {
  name: string;
  hash: string;
  language: string;
  full: true;
  forced: false;
  verifiedDriftMs: number;
};

export type EvidenceDoc = {
  version: 1;
  sha256: string;
  bytes: number;
  selection: { path: string; index: number; infoHash: string; releaseName: string };
  identity: { ok: boolean; detail: string; title: string; year: number } | null;
  technical: Technical | null;
  claims: { height: number; minWidth: number } | null;
  quality: { ok: boolean; code: string | null; detail: string | null } | null;
  subtitle: {
    sidecar: string;
    status: "verified" | "pending";
    detail?: string;
    languages?: RequiredLanguage[];
    tracks?: SubtitleTrack[];
  } | null;
  audioPreference?: AudioPreferenceResult;
};

function subtitlesPending(evidence: Partial<EvidenceDoc> | null | undefined) {
  return evidence?.subtitle?.status === "pending";
}

function audioPreferenceNote(evidence: Partial<EvidenceDoc> | null | undefined) {
  return evidence?.audioPreference?.label || undefined;
}

function pendingSubtitleLanguages(evidence: Partial<EvidenceDoc> | null | undefined) {
  return evidence?.subtitle?.status === "pending" ? evidence.subtitle.languages : undefined;
}

type Selection = {
  path: string;
  index: number;
  bytes: number;
  infoHash: string;
  releaseName: string;
  torrentState: string | null;
  files: StageFile[] | null;
};

const STOPPED_TORRENT = /^(?:stoppedDL|stoppedUP|pausedDL|pausedUP)$/;
// Deterministic compatibility holds cannot heal on their own. Wait for the owner
// to choose another release or explicitly /retry instead of retrying hourly.
const TERMINAL_OWNER_REVIEW = new Set(["DV_REVIEW", "AUDIO_REVIEW"]);
const VIDEO_KINDS = new Set(["movie", "tv", "anime", "animeMovie"]);
const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const SIDE_MARKER =
  /\b(?:trailer|teaser|featurette|sample|recap|bonus\s+only|deleted\s+scenes|behind\s+the\s+scenes|making\s+of)\b/i;
const NAMED_EPISODE =
  /(?<![A-Za-z0-9])(?:episode|ep|e)[\s._-]*(\d{1,4})(?:\s*[-~]\s*(?:(?:episode|ep|e)[\s._-]*)?(\d{1,4}))?(?![0-9])/i;
const SELECT_FIELDS = `select a.asset as asset,a.request as request,a.key as key,a.revision as revision,
  a.state as step_state,a.progress as progress,a.error as step_error,
  s.phase as phase,s.expires<=now() as expired,s.attempt as attempt,
  s.revision as srevision,s.enabled as enabled,
  r.actor as actor,r.title as title_id,r.season as season,r.units as units,
  r.audio_preference as audio_preference,r.subtitle_preference as subtitle_preference,
  ast.unit as unit,ast.title as asset_title,ast.season as asset_season,ast.state as asset_state,
  t.data as title_data,d.release as release,d.decision as decision,d.attempt as dattempt,
  d.rejected as rejected,d.accepted as accepted,d.pack as pack,
  exists(select 1 from trusted_sources ts where ts.actor=r.actor and ts.kind=t.data->>'kind'
    and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer')) as trusted,
  pt.state as post_state,pt.path as post_path,pt.file_index as post_index,
  pt.bytes as post_bytes,pt.hash as post_hash,pt.evidence as post_evidence,
  pt.error as post_error,pt.revision as post_revision,pt.request as post_request,
  pt.key as post_key,pt.subtitle_probe as post_subtitle_probe,pt.moved_to as post_moved_to
from acquisition_steps a
join searches s on s.request=a.request
join requests r on r.id=s.request
join titles t on t.id=r.title
join assets ast on ast.id=a.asset
join discoveries d on d.request=a.request and d.key=a.key
left join post_transfers pt on pt.asset=a.asset`;

const SELECT_ROWS = `${SELECT_FIELDS} where a.state='prestaged'
  and (pt.state is null or pt.state<>'held' or pt.next_attempt_at is null or pt.next_attempt_at<=now()
    or pt.revision<>a.revision or s.revision<>a.revision
    or s.phase in ('cancelled','expired','complete','processing')
    or d.rejected or d.decision->>'outcome'='reject'
    or (pt.state='held' and pt.error='RIGHTS_REVIEW' and (
      (d.accepted or (s.enabled and exists(select 1 from trusted_sources ts where ts.actor=r.actor
        and ts.kind=t.data->>'kind' and ts.identity=(d.release->>'provider')||'/'||(d.release->>'issuer'))))
      and (coalesce((d.release->>'extra')::boolean,false)=false or d.pack)))
    or (pt.state='held' and pt.error='SELECTION_REVIEW'
      and pt.evidence->'selection'->>'infoHash'=d.release->>'infoHash'))
  order by coalesce(pt.changed,a.changed),a.asset limit 25`;

const SELECT_ONE = `${SELECT_FIELDS} where a.asset=$1`;

const SWEEP_ROWS = `select pt.asset as asset,pt.state as post_state,a.state as step_state,
  a.error as step_error,s.phase as phase,s.expires<=now() as expired,
  s.attempt as attempt,s.revision as srevision,a.revision as revision,
  d.attempt as dattempt,d.rejected as rejected,d.decision as decision,
  t.data as title_data,d.release as release,r.units as units,ast.unit as unit
from post_transfers pt
join acquisition_steps a on a.asset=pt.asset
join searches s on s.request=a.request
join requests r on r.id=s.request
join titles t on t.id=r.title
join assets ast on ast.id=a.asset
join discoveries d on d.request=a.request and d.key=a.key
where pt.state in ('pending','working','held')`;

class HoldError extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string,
    readonly clear = false,
  ) {
    super(code);
  }
}

function errorCode(error: unknown, fallback = "POST_TRANSFER_FAILED") {
  const message = error instanceof Error ? error.message : "";
  if (/^[A-Z_]{3,40}$/.test(message)) return message;
  const raw = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof raw === "string" && /^[A-Z_]{3,40}$/.test(raw)) return raw;
  return fallback;
}

function probeDetail(error: unknown) {
  const code = errorCode(error, "PROBE_FAILED");
  return code.length <= 40 ? code : "PROBE_FAILED";
}

function text(value: unknown, max: number) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export function claimedVideoWidth(name: string) {
  const low = name.toLowerCase();
  const height =
    /\b2160p\b/.test(low) || (/\b4k\b/.test(low) && !/\b4k\b[\s._-]*(?:restor|remaster)/.test(low))
      ? 2160
      : /\b1080p\b/.test(low)
        ? 1080
        : /\b720p\b/.test(low)
          ? 720
          : /\b480p\b/.test(low)
            ? 480
            : null;
  if (!height) return null;
  const minWidth = height === 2160 ? 3840 : height === 1080 ? 1920 : height === 720 ? 1280 : 854;
  return { height, minWidth };
}

export function summarizeVideo(report: unknown): Technical {
  const r = (report ?? {}) as Record<string, unknown>;
  const audio = Array.isArray(r.audio)
    ? (r.audio as Record<string, unknown>[]).slice(0, 20).map((item) => ({
        ...(typeof item.language === "string" ? { language: text(item.language, 20) } : {}),
        codec: text(item.codec, 30),
        delivery: text(item.delivery, 60),
      }))
    : [];
  const embedded = Array.isArray(r.embedded)
    ? (r.embedded as Record<string, unknown>[]).slice(0, 20).map((item) => ({
        ...(typeof item.language === "string" ? { language: text(item.language, 20) } : {}),
        forced: !!item.forced,
        codec: text(item.codec, 30),
      }))
    : [];
  const mediaInfo = Array.isArray(r.mediaInfo)
    ? r.mediaInfo.slice(0, 20).map((item) => text(item, 60))
    : [];
  const duration = Number(r.duration);
  const width = Number(r.width);
  const height = Number(r.height);
  const mkvTracks = Number(r.mkvTracks);
  return {
    action: text(r.action, 60),
    profile: text(r.profile, 20),
    duration: Number.isFinite(duration) ? duration : 0,
    width: Number.isFinite(width) && width > 0 ? width : 0,
    height: Number.isFinite(height) && height > 0 ? height : 0,
    codec: text(r.codec, 40),
    pq: !!r.pq,
    audio,
    embedded,
    mediaInfo,
    ...(Number.isSafeInteger(mkvTracks) ? { mkvTracks } : {}),
    hardwareVerified: false,
  };
}

export function assessQuality(releaseName: string, technical: Technical | null) {
  if (
    !technical ||
    !(technical.duration > 0) ||
    !(technical.width > 0) ||
    !(technical.height > 0) ||
    !technical.codec ||
    !Array.isArray(technical.audio) ||
    technical.audio.length === 0
  )
    return { ok: false, code: "QUALITY_REVIEW", detail: "incomplete technical metadata" };
  if (technical.action !== "preserve")
    return {
      ok: false,
      code: "DV_REVIEW",
      detail: "video compatibility: " + (technical.action || "review"),
    };
  const claim = claimedVideoWidth(releaseName);
  if (claim && technical.width < claim.minWidth)
    return {
      ok: false,
      code: "QUALITY_REVIEW",
      detail:
        "release claims " + claim.height + "p but measured " + technical.width + "x" + technical.height,
    };
  return { ok: true, code: null as string | null, detail: null as string | null };
}

function releaseIdentity(release: Release) {
  return release.provider && release.issuer ? release.provider + "/" + release.issuer : undefined;
}

export class PostTransfer {
  constructor(
    readonly state: State,
    readonly storage = new Storage(),
    readonly qb = new QBittorrent(),
  ) {}

  private post(row: Row): Post {
    return {
      state: row.post_state,
      request: row.post_request,
      key: row.post_key,
      revision: row.post_revision === null ? null : Number(row.post_revision),
      path: row.post_path,
      index: row.post_index === null ? null : Number(row.post_index),
      bytes: row.post_bytes === null ? null : Number(row.post_bytes),
      hash: row.post_hash,
      evidence: row.post_evidence,
      subtitleProbe: row.post_subtitle_probe,
      movedTo: row.post_moved_to ?? null,
    };
  }

  private stopReason(
    row: Pick<
      Row,
      | "step_state"
      | "step_error"
      | "phase"
      | "expired"
      | "revision"
      | "srevision"
      | "rejected"
      | "decision"
      | "dattempt"
      | "attempt"
      | "title_data"
      | "units"
      | "unit"
      | "release"
    >,
  ) {
    if (["prestop", "prestopped", "prefailed"].includes(row.step_state))
      return row.step_error || "STOPPED";
    if (row.phase === "cancelled") return "CANCELLED";
    if (row.phase === "expired" || row.expired) return "EXPIRED";
    if (row.phase === "complete" || row.phase === "processing") return "SEARCH_CHANGED";
    if (row.rejected || row.decision?.outcome === "reject") return "REJECTED";
    // Owner /retry resets searches.attempt to 0 for a fresh search while the exact
    // staged discovery still carries its previous attempt. Keep that discovery
    // eligible for the held-row retry path; a genuine newer attempt still stops.
    if (Number(row.dattempt) !== Number(row.attempt) && Number(row.attempt) !== 0)
      return "SEARCH_CHANGED";
    if (!VIDEO_KINDS.has(row.title_data.kind)) return "WRONG_KIND";
    if (row.title_data.retired || row.title_data.generated) return "NOT_ELIGIBLE";
    if (!Array.isArray(row.units) || !row.units.map(Number).includes(Number(row.unit)))
      return "WRONG_UNIT";
    const hash = row.release?.infoHash;
    if (typeof hash !== "string" || !HEX40.test(hash)) return "BAD_MANIFEST";
    return undefined;
  }

  private identityIssue(row: Row, selection: Selection) {
    if (
      row.asset_title !== row.title_id ||
      Number(row.asset_season) !== Number(row.season) ||
      !Array.isArray(row.units) ||
      !row.units.map(Number).includes(Number(row.unit))
    )
      return "asset does not match the requested video unit";
    if (!selection.path.toLowerCase().endsWith(".mkv"))
      return "unsupported container for verified ingestion";
    const clean = selection.releaseName
      .normalize("NFKC")
      .replace(/[–—−]/g, "-")
      .replace(/[._]/g, " ")
      .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (SIDE_MARKER.test(clean)) return "side feature is not the selected release";
    const title = row.title_data;
    const haystack = normalize(clean);
    const names = [title.name, ...(title.aliases ?? [])]
      .map((name) => normalize(name))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    if (!names.some((name) => haystack.startsWith(name)))
      return "release title does not match the catalog title";
    if (title.kind === "movie" || title.kind === "animeMovie") {
      const years = [...clean.matchAll(/\b((?:19|20)\d{2})\b/g)].map((match) => Number(match[1]));
      if (!years.length) return "release year is missing";
      if (!years.includes(Number(title.year))) return "release year does not match the catalog year";
      return undefined;
    }
    const season = Number(row.season);
    const unit = Number(row.unit);
    let episode = clean.match(/\bS(\d{1,3})E(\d{1,4})(?:\s*-\s*E?(\d+))?\b/i);
    const leaf = (selection.path.split("/").pop() ?? "")
      .normalize("NFKC")
      .replace(/[._]/g, " ");
    if (!episode) {
      // Season packs name the season on the release and the episode in each file.
      episode = leaf.match(/\bS(\d{1,3})E(\d{1,4})(?:\s*-\s*E?(\d+))?\b/i);
    }
    if (episode) {
      if (Number(episode[1]) !== season) return "release season does not match the requested season";
      const first = Number(episode[2]);
      const last = Number(episode[3] ?? episode[2]);
      if (unit < first || unit > last) return "release episode does not match the requested episode";
      return undefined;
    }
    const namedSeason = clean.match(/\bS(\d{1,3})\b/i) ?? clean.match(/\bseason\s*(\d{1,3})\b/i);
    const namedEpisode = leaf.match(NAMED_EPISODE) ?? clean.match(NAMED_EPISODE);
    if (namedEpisode) {
      if (!namedSeason || Number(namedSeason[1]) !== season)
        return "release season does not match the requested season";
      const first = Number(namedEpisode[1]);
      const last = Number(namedEpisode[2] ?? namedEpisode[1]);
      if (unit < first || unit > last) return "release episode does not match the requested episode";
      return undefined;
    }
    if (namedSeason && Number(namedSeason[1]) !== season)
      return "release season does not match the requested season";
    const absolute = clean.match(/\s-\s*(\d{1,4})(?:v\d)?(?:\s|\[|$)/i);
    const offset = title.absoluteOffsets?.[season - 1] ?? (season === 1 ? 0 : undefined);
    if (
      title.kind === "anime" &&
      absolute &&
      offset !== undefined &&
      unit + offset === Number(absolute[1])
    )
      return undefined;
    return "release season or episode does not match the catalog request";
  }

  private rightsIssue(row: Pick<Row, "enabled" | "accepted" | "trusted" | "pack" | "release">) {
    const release = row.release ?? {};
    const trusted = !!row.trusted;
    if (!row.accepted && !row.enabled) return "acquisition is not enabled for this search";
    if (!row.accepted && !trusted) return "source is not approved or trusted";
    if (release.extra && !row.pack) return "pack consent is required for extras";
    return undefined;
  }

  private evidenceOf(post: Post): EvidenceDoc | null {
    const e = post.evidence;
    if (!e || typeof e !== "object" || e.version !== 1 || typeof e.sha256 !== "string") return null;
    if (!HEX64.test(e.sha256)) return null;
    return e as EvidenceDoc;
  }

  private async selection(row: Row, post: Post): Promise<Selection> {
    const infoHash = String(row.release?.infoHash ?? "");
    if (!HEX40.test(infoHash)) throw new HoldError("BAD_MANIFEST");
    const releaseName = String(row.release?.name ?? "");
    const stepBytes = Number(row.progress);
    if (!Number.isSafeInteger(stepBytes) || stepBytes <= 0)
      throw new HoldError("IDENTITY_REVIEW", "staged size missing");
    let managed: { t?: { state?: string }; files?: StageFile[] } | null = null;
    try {
      managed = await this.qb.managed(this.storage, infoHash);
    } catch (error) {
      const code = stagingError(error);
      if (code === "TORRENT_MISSING") managed = null;
      else if (code === "VOLUME_OFFLINE" || code === "QBIT_CONFIG")
        throw new HoldError(code, "selection verification unavailable");
      else throw new HoldError("SELECTION_REVIEW", code);
    }
    let selected: { path: string; index: number; bytes: number };
    let torrentState: string | null = null;
    let torrentFiles: StageFile[] | null = null;
    if (managed) {
      const state = String(managed.t?.state ?? "");
      if (!STOPPED_TORRENT.test(state))
        throw new HoldError("SELECTION_REVIEW", "torrent is not stopped");
      const files = managed.files;
      torrentState = state;
      torrentFiles = Array.isArray(files) ? files : null;
      if (!Array.isArray(files)) throw new HoldError("IDENTITY_REVIEW", "unsafe file metadata");
      const episodic = row.title_data.kind === "tv" || row.title_data.kind === "anime";
      let episodes: ReturnType<typeof seasonEpisodes> = null;
      if (episodic) {
        try {
          episodes = seasonEpisodes(files);
        } catch (error) {
          throw new HoldError("IDENTITY_REVIEW", stagingError(error));
        }
      }
      if (episodes) {
        let chosen: ReturnType<typeof selectEpisodes>[number];
        try {
          chosen = selectEpisodes(files, Number(row.season), [Number(row.unit)])[0];
        } catch (error) {
          throw new HoldError("IDENTITY_REVIEW", stagingError(error));
        }
        const episode = files.find((file) => file.index === chosen.index);
        if (!episode || episode.progress !== 1)
          throw new HoldError("SELECTION_REVIEW", "selected episode is incomplete");
        if (episode.priority <= 0) throw new HoldError("SELECTION_REVIEW", "selection is not confirmed");
        // Earlier requested episodes may remain enabled on the same torrent hash.
        // Every enabled file must still be a completed episode of this pack.
        const episodeIndexes = new Set(episodes.map((file) => file.index));
        if (
          files.some(
            (file) => file.priority > 0 && (!episodeIndexes.has(file.index) || file.progress !== 1),
          )
        )
          throw new HoldError("SELECTION_REVIEW", "selection is not confirmed");
        if (chosen.size !== stepBytes) throw new HoldError("IDENTITY_REVIEW", "selected size changed");
        selected = { path: chosen.path, index: chosen.index, bytes: chosen.size };
      } else {
        let feature: ReturnType<typeof selectFeature>;
        try {
          feature = selectFeature(files);
        } catch (error) {
          throw new HoldError("IDENTITY_REVIEW", stagingError(error));
        }
        if (!selectionConfirmed(files, feature.index))
          throw new HoldError("SELECTION_REVIEW", "selection is not confirmed");
        const chosen = files.find((file) => file.index === feature.index);
        if (!chosen || chosen.progress !== 1)
          throw new HoldError("SELECTION_REVIEW", "selected feature is incomplete");
        if (feature.size !== stepBytes) throw new HoldError("IDENTITY_REVIEW", "selected size changed");
        selected = { path: feature.path, index: feature.index, bytes: feature.size };
      }
      if (post.path !== null) {
        let path: string;
        try {
          path = safeStagedPath(post.path);
        } catch {
          throw new HoldError("IDENTITY_REVIEW", "unsafe staged path");
        }
        if (
          path !== selected.path ||
          Number(post.index) !== selected.index ||
          Number(post.bytes) !== selected.bytes
        )
          throw new HoldError("SELECTION_REVIEW", "selection or path drifted");
      }
    } else {
      if (post.path === null || post.index === null || post.bytes === null)
        throw new HoldError("SELECTION_REVIEW", "torrent selection is unavailable");
      let path: string;
      try {
        path = safeStagedPath(post.path);
      } catch {
        throw new HoldError("IDENTITY_REVIEW", "unsafe staged path");
      }
      if (!Number.isSafeInteger(Number(post.index)) || Number(post.index) < 0)
        throw new HoldError("IDENTITY_REVIEW", "unsafe file index");
      if (Number(post.bytes) !== stepBytes)
        throw new HoldError("IDENTITY_REVIEW", "selected size changed");
      selected = { path, index: Number(post.index), bytes: Number(post.bytes) };
    }
    if (
      post.path !== selected.path ||
      Number(post.index) !== selected.index ||
      Number(post.bytes) !== selected.bytes
    ) {
      await this.state.pool.query(
        "update post_transfers set path=$2,file_index=$3,bytes=$4,state='working',error=null,next_attempt_at=null,changed=now() where asset=$1",
        [row.asset, selected.path, selected.index, selected.bytes],
      );
      post.path = selected.path;
      post.index = selected.index;
      post.bytes = selected.bytes;
      post.state = POST_TRANSFER.working;
    }
    return { ...selected, infoHash, releaseName, torrentState, files: torrentFiles };
  }

  private async otherTorrentWorkRemains(selection: Selection, row: Row) {
    const files = selection.files;
    if (!files) return false;
    const episodic = row.title_data.kind === "tv" || row.title_data.kind === "anime";
    let episodeIndexes = new Set<number>();
    if (episodic) {
      try {
        episodeIndexes = new Set((seasonEpisodes(files) ?? []).map((episode) => episode.index));
      } catch {
        return true;
      }
    }
    for (const file of files) {
      if (file.index === selection.index) continue;
      const wanted = file.priority > 0;
      const packEpisode = episodic && episodeIndexes.has(file.index);
      if (!wanted && !packEpisode) continue;
      if ((file.progress ?? 0) < 1) return true;
      const parts = file.name.replaceAll("\\", "/").split("/");
      const leaf = parts.pop();
      if (!leaf) continue;
      try {
        await this.storage.staged(["Downloads", "Incomplete", ...parts], leaf);
        return true;
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "VOLUME_OFFLINE") return true;
      }
    }
    return false;
  }

  private async forgetTorrent(selection: Selection, row: Row) {
    if (typeof this.qb.forget !== "function") return;
    if (!selection.files || !selection.torrentState) return;
    if (
      !STOPPED_TORRENT.test(selection.torrentState) ||
      /^(?:uploading|stalledUP|queuedUP|forcedUP)$/i.test(selection.torrentState)
    )
      return;
    if (await this.otherTorrentWorkRemains(selection, row)) return;
    try {
      await this.qb.forget(this.storage, selection.infoHash);
    } catch (error) {
      if (!(error instanceof Error && error.message === "TORRENT_MISSING")) {
        // A failed forget must not fail or repeat the import.
      }
    }
  }

  private async staged(selection: Selection) {
    const parts = selection.path.split("/");
    const leaf = parts.pop();
    if (!leaf) throw new HoldError("IDENTITY_REVIEW", "unsafe staged path");
    try {
      return await this.storage.staged(["Downloads", "Incomplete", ...parts], leaf);
    } catch (error) {
      const code = errorCode(error, "IDENTITY_REVIEW");
      if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
      if (code === "UNSAFE_FILE" || code === "UNSAFE_PATH" || code === "ENOENT")
        throw new HoldError("IDENTITY_REVIEW", "staged file unavailable");
      throw new HoldError(code === "POST_TRANSFER_FAILED" ? "IDENTITY_REVIEW" : code);
    }
  }

  private async stagedOrComplete(selection: Selection, post: Post, asset?: string) {
    try {
      return await this.staged(selection);
    } catch (error) {
      if (
        !(error instanceof HoldError) ||
        error.code !== "IDENTITY_REVIEW" ||
        error.detail !== "staged file unavailable"
      )
        throw error;
      const stored = this.evidenceOf(post);
      const recorded = post.hash;
      if (
        !recorded ||
        !HEX64.test(recorded) ||
        !stored ||
        stored.sha256 !== recorded ||
        Number(stored.bytes) !== selection.bytes ||
        Number(post.bytes) !== selection.bytes ||
        post.path !== selection.path ||
        stored.selection?.infoHash !== selection.infoHash ||
        stored.selection?.path !== selection.path ||
        Number(stored.selection?.index) !== selection.index
      )
        throw error;
      const completeName = recorded + ".mkv";
      let complete: { path: string; bytes: number };
      try {
        complete = await this.storage.intake(completeName);
      } catch (e) {
        const code = errorCode(e, "IDENTITY_REVIEW");
        if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
        if (code === "ENOENT" && post.movedTo) {
          try {
            complete = await this.storage.existing(post.movedTo);
          } catch (movedError) {
            const movedCode = errorCode(movedError, "IDENTITY_REVIEW");
            if (movedCode === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
            throw error;
          }
        } else if (code === "ENOENT") {
          let resolved: string | undefined;
          try {
            const row = (
              await this.state.pool.query(
                "select filename from assets where (id=$1 or hash=$2) and state='available' and filename is not null limit 1",
                [asset ?? null, recorded],
              )
            ).rows[0] as { filename?: string } | undefined;
            if (row?.filename) resolved = row.filename;
          } catch {
            resolved = undefined;
          }
          if (!resolved) throw error;
          try {
            complete = await this.storage.existing(resolved);
          } catch (movedError) {
            const movedCode = errorCode(movedError, "IDENTITY_REVIEW");
            if (movedCode === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
            throw error;
          }
        } else throw new HoldError("IDENTITY_REVIEW", "published copy unavailable");
      }
      if (complete.bytes !== selection.bytes)
        throw new HoldError("CHECKSUM", "published copy size differs from recorded evidence");
      let actual: string;
      try {
        actual = await verifiedFileHash(complete.path);
      } catch (e) {
        const code = errorCode(e, "CHECKSUM");
        if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
        throw new HoldError("CHECKSUM", "cannot read published copy");
      }
      if (actual !== recorded)
        throw new HoldError("CHECKSUM", "published copy checksum differs from recorded evidence");
      return complete;
    }
  }

  private async refreshRevision(row: Row, post: Post) {
    if (Number(row.revision) === Number(row.srevision)) return true;
    if (!["transferring", "review"].includes(row.phase)) return false;
    const refreshed = await this.state.tx(async (db) => {
      const step = await db.query(
        "update acquisition_steps set revision=$2,changed=now() where asset=$1 and request=$3 and key=$4 and state='prestaged'",
        [row.asset, row.srevision, row.request, row.key],
      );
      if (!step.rowCount) return false;
      await db.query(
        "update post_transfers set revision=$2,changed=now() where asset=$1 and request=$3 and key=$4 and state not in ('handed','stopped')",
        [row.asset, row.srevision, row.request, row.key],
      );
      return true;
    });
    if (!refreshed) return false;
    row.revision = row.srevision;
    post.revision = Number(row.srevision);
    return true;
  }

  private async assetState(asset: string) {
    const row = (
      await this.state.pool.query(
        "select a.state as state,a.hash as hash,s.hash as source_hash from assets a left join sources s on s.asset=a.id where a.id=$1",
        [asset],
      )
    ).rows[0] as { state: string; hash: string | null; source_hash: string | null } | undefined;
    if (!row) throw new HoldError("NOT_REQUESTED");
    return row;
  }

  private async duplicate(hash: string, asset: string) {
    const result = await this.state.pool.query(
      "select id from assets where hash=$1 and id<>$2 union all select asset as id from sources where hash=$1 and asset<>$2 limit 1",
      [hash, asset],
    );
    return !!result.rowCount;
  }

  private async setEvidence(asset: string, post: Post, next: EvidenceDoc) {
    const before = post.evidence ? JSON.stringify(post.evidence) : "";
    const after = JSON.stringify(next);
    post.evidence = next;
    if (before !== after)
      await this.state.pool.query("update post_transfers set evidence=$2,changed=now() where asset=$1", [
        asset,
        next,
      ]);
  }

  private async held(asset: string, request: string, code: string, clear = false) {
    const schedule = TERMINAL_OWNER_REVIEW.has(code)
      ? "next_attempt_at='infinity'"
      : "next_attempt_at=now()+interval '30 seconds'*least(120,power(2,least(attempts,7)))";
    await this.state.pool.query(
      `update post_transfers set state='held',error=$2,${clear ? "hash=null,evidence=null," : ""}attempts=attempts+1,${schedule},changed=now() where asset=$1 and state not in ('handed','stopped')`,
      [asset, code],
    );
    await dismissPostAlerts(this.state, asset, { state: "held", code });
    await insertPostAlert(this.state, asset, request, "held", code);
  }

  private async handed(
    asset: string,
    request: string,
    subtitlesArePending = false,
    audioPreference?: string,
    subtitleLanguages?: readonly string[],
  ) {
    await this.state.pool.query(
      "update post_transfers set state='handed',error=null,next_attempt_at=null,handed_at=now(),changed=now() where asset=$1",
      [asset],
    );
    await this.state.pool.query(
      "update acquisition_steps set state='bound',error=null,failures=0,changed=now() where asset=$1 and state='prestaged'",
      [asset],
    );
    await dismissPostAlerts(this.state, asset, { state: "handed", code: null });
    await insertPostAlert(
      this.state,
      asset,
      request,
      "handed",
      null,
      subtitlesArePending,
      audioPreference,
      subtitleLanguages,
    );
  }

  private async stopped(asset: string, code: string, touchStep: boolean) {
    const normalized = /^[A-Z_]{3,40}$/.test(code) ? code : "STOPPED";
    const updated = await this.state.pool.query(
      "update post_transfers set state='stopped',error=$2,next_attempt_at=null,changed=now() where asset=$1 and state not in ('handed','stopped')",
      [asset, normalized],
    );
    if (updated.rowCount) await dismissPostAlerts(this.state, asset);
    if (touchStep)
      await this.state.pool.query(
        "update acquisition_steps set state='prestopped',error=$2,changed=now() where asset=$1 and state='prestaged'",
        [asset, normalized],
      );
  }

  private async reset(row: Row, post: Post) {
    await dismissPostAlerts(this.state, row.asset);
    await this.state.pool.query(
      "update post_transfers set request=$2,key=$3,revision=$4,state='pending',path=null,file_index=null,bytes=null,hash=null,evidence=null,error=null,attempts=0,next_attempt_at=null,subtitle_probe=null,moved_to=null,changed=now(),measured_at=null,handed_at=null where asset=$1",
      [row.asset, row.request, row.key, row.revision],
    );
    Object.assign(post, {
      state: POST_TRANSFER.pending,
      request: row.request,
      key: row.key,
      revision: Number(row.revision),
      path: null,
      index: null,
      bytes: null,
      hash: null,
      evidence: null,
      subtitleProbe: null,
      movedTo: null,
    });
  }

  private async ownerRetry(row: Row, post: Post) {
    await dismissPostAlerts(this.state, row.asset);
    const updated = await this.state.tx(async (db) => {
      const step = await db.query(
        "update acquisition_steps set revision=$2,changed=now() where asset=$1 and request=$3 and key=$4 and state='prestaged'",
        [row.asset, row.srevision, row.request, row.key],
      );
      if (!step.rowCount) return false;
      await db.query(
        "update post_transfers set revision=$2,state='pending',path=null,file_index=null,bytes=null,hash=null,evidence=null,error=null,attempts=0,next_attempt_at=null,subtitle_probe=null,moved_to=null,changed=now(),measured_at=null,handed_at=null where asset=$1 and request=$3 and key=$4 and state not in ('handed','stopped')",
        [row.asset, row.srevision, row.request, row.key],
      );
      return true;
    });
    if (!updated) throw new HoldError("SEARCH_CHANGED");
    row.revision = row.srevision;
    Object.assign(post, {
      state: POST_TRANSFER.pending,
      revision: Number(row.srevision),
      path: null,
      index: null,
      bytes: null,
      hash: null,
      evidence: null,
      subtitleProbe: null,
      movedTo: null,
    });
  }

  private async subtitleFingerprint() {
    try {
      const dir = await this.storage.dir(["Downloads", "Complete"]);
      const entries = await readdir(dir, { withFileTypes: true });
      const parts: string[] = [];
      for (const entry of entries) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".json") ||
          entry.name.length > 120 ||
          component(entry.name) !== entry.name
        )
          continue;
        const st = await lstat(join(dir, entry.name)).catch(() => null);
        if (st?.isFile() && !st.isSymbolicLink())
          parts.push(entry.name + ":" + st.size + ":" + st.mtimeMs);
      }
      return createHash("sha256").update(parts.sort().join("|")).digest("hex");
    } catch (error) {
      if (errorCode(error, "") === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
      return "";
    }
  }

  private async subtitle(hash: string, duration: number, subtitlePreference?: unknown) {
    const required = requiredSubtitleLanguages(subtitlePreference);
    const canonical = hash + ".json";
    const candidates = [
      canonical,
      hash + ".evidence.json",
      "proof-" + hash + ".json",
      "proof.json",
      "subtitle-proof.json",
    ];
    try {
      const dir = await this.storage.dir(["Downloads", "Complete"]);
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (
          candidates.length < 205 &&
          entry.isFile() &&
          entry.name.endsWith(".json") &&
          entry.name.length <= 120 &&
          component(entry.name) === entry.name &&
          !candidates.includes(entry.name)
        )
          candidates.push(entry.name);
      }
      candidates.splice(1, candidates.length - 1, ...candidates.slice(1).sort());
    } catch (error) {
      if (errorCode(error, "") === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
    }
    let skipped: { sidecar: string; code: string } | undefined;
    for (const sidecar of candidates) {
      let file: { path: string; bytes: number };
      try {
        file = await this.storage.intake(sidecar);
      } catch (error) {
        const code = errorCode(error, "SUBTITLE_REVIEW");
        if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
        skipped ??= { sidecar, code: code === "ENOENT" ? "missing" : "unavailable" };
        continue;
      }
      if (file.bytes > 16384) {
        skipped ??= { sidecar, code: "too_large" };
        continue;
      }
      let parsed: ReturnType<typeof evidence.parse>;
      try {
        parsed = evidence.parse(JSON.parse(await readFile(file.path, "utf8")));
      } catch {
        skipped ??= { sidecar, code: "invalid" };
        continue;
      }
      if (parsed.verifiedFor !== hash) {
        skipped ??= { sidecar, code: "stale" };
        continue;
      }
      let tracks: Awaited<ReturnType<typeof verifiedTracks>>;
      try {
        tracks = await verifiedTracks(this.storage, parsed, hash, duration);
      } catch (error) {
        const code = errorCode(error, "SUBTITLE_REVIEW");
        if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
        skipped ??= { sidecar, code: code === "STALE_EVIDENCE" ? "stale" : "unverified" };
        continue;
      }
      const languages = new Set(tracks.map((track) => track.tag));
      if (!subtitleLanguagesPresent(languages, required)) {
        skipped ??= { sidecar, code: "incomplete" };
        continue;
      }
      return {
        status: "verified" as const,
        sidecar,
        evidence: {
          sidecar,
          status: "verified" as const,
          tracks: parsed.tracks.map((track) => ({ ...track })),
        },
      };
    }
    const recorded = skipped ?? { sidecar: canonical, code: "missing" };
    return {
      status: "pending" as const,
      evidence: {
        sidecar: recorded.sidecar,
        status: "pending" as const,
        languages: [...required],
        detail: "subtitle evidence skipped: " + recorded.code,
      },
    };
  }

  private async loadOne(asset: string) {
    return (await this.state.pool.query(SELECT_ONE, [asset])).rows[0] as Row | undefined;
  }

  private async process(row: Row) {
    let post = this.post(row);
    if (!post.state) {
      await this.state.pool.query(
        "insert into post_transfers(asset,request,key,revision,state,changed) values($1,$2,$3,$4,'pending',now()) on conflict(asset) do nothing",
        [row.asset, row.request, row.key, row.revision],
      );
      post = {
        ...post,
        state: POST_TRANSFER.pending,
        request: row.request,
        key: row.key,
        revision: Number(row.revision),
      };
    }
    const stale =
      post.request !== row.request ||
      post.key !== row.key ||
      Number(post.revision) !== Number(row.revision);
    if (stale || post.state === POST_TRANSFER.stopped) await this.reset(row, post);

    const asset = await this.assetState(row.asset);
    if (asset.state !== "needs_source") {
      if (
        post.hash &&
        HEX64.test(post.hash) &&
        (asset.source_hash === post.hash || asset.hash === post.hash)
      ) {
        await this.handed(
          row.asset,
          row.request,
          subtitlesPending(post.evidence),
          audioPreferenceNote(post.evidence),
          pendingSubtitleLanguages(post.evidence),
        );
        return;
      }
      const reason = this.stopReason(row);
      if (reason) {
        await this.stopped(row.asset, reason, true);
        return;
      }
      throw new HoldError("CONFLICT", "asset no longer awaits a source");
    }
    if (asset.source_hash) {
      if (post.hash && HEX64.test(post.hash) && asset.source_hash === post.hash) {
        await this.handed(
          row.asset,
          row.request,
          subtitlesPending(post.evidence),
          audioPreferenceNote(post.evidence),
          pendingSubtitleLanguages(post.evidence),
        );
        return;
      }
      throw new HoldError("CONFLICT", "existing source differs");
    }
    if (post.state === POST_TRANSFER.handed) await this.reset(row, post);
    const terminal = this.stopReason(row);
    if (terminal) {
      await this.stopped(row.asset, terminal, true);
      return;
    }
    if (Number(row.revision) !== Number(row.srevision)) {
      // Approval, trust and acquisition refresh the search revision without changing the
      // exact staged selection. An explicit owner /retry on a held row resets its durable
      // backoff and evidence. Cancellation, revocation and refreshed discovery still stop.
      if (post.state === POST_TRANSFER.held && row.phase === "searching") {
        await this.ownerRetry(row, post);
      } else if (!(await this.refreshRevision(row, post))) {
        await this.stopped(row.asset, "SEARCH_CHANGED", true);
        return;
      }
    }

    let selection = await this.selection(row, post);
    if (post.state === POST_TRANSFER.working) {
      await dismissPostAlerts(this.state, row.asset, { state: "working", code: null });
      await insertPostAlert(this.state, row.asset, row.request, "working", null);
    }
    const identityFailure = this.identityIssue(row, selection);
    const rightsFailure = this.rightsIssue(row);
    const file = await this.stagedOrComplete(selection, post, row.asset);
    if (file.bytes !== selection.bytes)
      throw new HoldError("CHECKSUM", "staged bytes differ from selected size", true);

    let hash: string;
    let stored = this.evidenceOf(post);
    if (
      stored?.selection &&
      (stored.selection.infoHash !== selection.infoHash ||
        stored.selection.path !== selection.path ||
        Number(stored.selection.index) !== selection.index)
    )
      throw new HoldError("SELECTION_REVIEW", "staged evidence selection changed");
    if (
      post.hash &&
      HEX64.test(post.hash) &&
      Number(post.bytes) === selection.bytes &&
      post.path === selection.path &&
      stored &&
      stored.sha256 === post.hash &&
      Number(stored.bytes) === selection.bytes &&
      stored.selection?.infoHash === selection.infoHash &&
      stored.selection?.path === selection.path &&
      Number(stored.selection?.index) === selection.index
    ) {
      hash = post.hash;
    } else {
      try {
        hash = await verifiedFileHash(file.path);
      } catch (error) {
        const code = errorCode(error, "CHECKSUM");
        if (code === "VOLUME_OFFLINE") throw new HoldError("VOLUME_OFFLINE");
        throw new HoldError("CHECKSUM", "cannot read staged bytes");
      }
      stored = {
        version: 1,
        sha256: hash,
        bytes: selection.bytes,
        selection: {
          path: selection.path,
          index: selection.index,
          infoHash: selection.infoHash,
          releaseName: selection.releaseName,
        },
        identity: null,
        technical: null,
        claims: null,
        quality: null,
        subtitle: null,
      };
      await this.state.pool.query(
        "update post_transfers set hash=$2,bytes=$3,evidence=$4,changed=now(),measured_at=case when measured_at is null then now() else measured_at end where asset=$1",
        [row.asset, hash, selection.bytes, stored],
      );
      post.hash = hash;
      post.bytes = selection.bytes;
      post.evidence = stored;
    }
    let evidenceDoc: EvidenceDoc = {
      ...stored,
      selection: {
        path: selection.path,
        index: selection.index,
        infoHash: selection.infoHash,
        releaseName: selection.releaseName,
      },
      identity: stored.identity ?? null,
      technical: stored.technical ?? null,
      claims: stored.claims ?? null,
      quality: stored.quality ?? null,
      subtitle: stored.subtitle ?? null,
    };
    await this.setEvidence(row.asset, post, evidenceDoc);

    if (await this.duplicate(hash, row.asset))
      throw new HoldError("DUPLICATE", "identical content already exists");

    if (identityFailure) {
      evidenceDoc = {
        ...evidenceDoc,
        identity: {
          ok: false,
          detail: identityFailure,
          title: row.title_data.id,
          year: row.title_data.year,
        },
      };
      await this.setEvidence(row.asset, post, evidenceDoc);
      throw new HoldError("IDENTITY_REVIEW", identityFailure);
    }
    if (rightsFailure) throw new HoldError("RIGHTS_REVIEW", rightsFailure);
    evidenceDoc = {
      ...evidenceDoc,
      identity: {
        ok: true,
        detail:
          row.title_data.kind === "movie" || row.title_data.kind === "animeMovie"
            ? "catalog title and year matched release name"
            : "catalog title and episode matched release name",
        title: row.title_data.id,
        year: row.title_data.year,
      },
    };
    await this.setEvidence(row.asset, post, evidenceDoc);

    if (!evidenceDoc.technical) {
      let report: unknown;
      try {
        report = await inspectVideo(file.path, []);
      } catch (error) {
        const detail = probeDetail(error);
        evidenceDoc = {
          ...evidenceDoc,
          quality: { ok: false, code: "QUALITY_REVIEW", detail },
        };
        await this.setEvidence(row.asset, post, evidenceDoc);
        throw new HoldError("QUALITY_REVIEW", detail);
      }
      evidenceDoc = { ...evidenceDoc, technical: summarizeVideo(report) };
      await this.setEvidence(row.asset, post, evidenceDoc);
    }
    const technical = evidenceDoc.technical;
    if (!technical) throw new HoldError("QUALITY_REVIEW", "incomplete technical metadata");
    const quality = assessQuality(selection.releaseName, technical);
    evidenceDoc = {
      ...evidenceDoc,
      claims: claimedVideoWidth(selection.releaseName),
      quality,
    };
    await this.setEvidence(row.asset, post, evidenceDoc);
    if (!quality.ok) throw new HoldError(quality.code ?? "QUALITY_REVIEW", quality.detail ?? undefined);
    const requestedAudio = normalizeMovieAudio(row.audio_preference);
    if (requestedAudio) {
      const audioPreference = evaluateMovieAudioPreference(requestedAudio, {
        name: row.release?.name,
        description: row.release?.description,
        probed: technical.audio,
      });
      if (
        audioPreference.state !== "none" &&
        JSON.stringify(evidenceDoc.audioPreference ?? null) !== JSON.stringify(audioPreference)
      ) {
        evidenceDoc = { ...evidenceDoc, audioPreference };
        await this.setEvidence(row.asset, post, evidenceDoc);
      }
    }

    const subtitle = await this.subtitle(hash, technical.duration, row.subtitle_preference);
    if (JSON.stringify(evidenceDoc.subtitle ?? null) !== JSON.stringify(subtitle.evidence ?? null)) {
      evidenceDoc = { ...evidenceDoc, subtitle: subtitle.evidence };
      await this.setEvidence(row.asset, post, evidenceDoc);
    }
    const probe = await this.subtitleFingerprint();
    if (probe !== (post.subtitleProbe ?? "")) {
      await this.state.pool.query("update post_transfers set subtitle_probe=$2 where asset=$1", [
        row.asset,
        probe,
      ]);
      post.subtitleProbe = probe;
    }
    if (subtitle.status === "pending" && !movieSubtitleRule(row.title_data.kind))
      throw new HoldError("SUBTITLE_REVIEW", subtitle.evidence.detail ?? "subtitle evidence required");
    const pendingSubtitles = subtitle.status === "pending";
    const subtitleSidecar = subtitle.status === "verified" ? subtitle.sidecar : undefined;

    const fresh = await this.loadOne(row.asset);
    if (!fresh) return;
    if (fresh.step_state !== "prestaged") {
      await this.stopped(row.asset, fresh.step_error || this.stopReason(fresh) || "STOPPED", false);
      return;
    }
    const changed = this.stopReason(fresh);
    if (changed) {
      await this.stopped(row.asset, changed, true);
      return;
    }
    if (Number(fresh.revision) !== Number(fresh.srevision)) {
      if (!(await this.refreshRevision(fresh, post))) {
        await this.stopped(row.asset, "SEARCH_CHANGED", true);
        return;
      }
      row.revision = fresh.revision;
    }
    const rightsAgain = this.rightsIssue(fresh);
    if (rightsAgain) throw new HoldError("RIGHTS_REVIEW", rightsAgain);
    selection = await this.selection(fresh, post);
    const identityAgain = this.identityIssue(fresh, selection);
    if (identityAgain) throw new HoldError("IDENTITY_REVIEW", identityAgain);
    const currentAsset = await this.assetState(row.asset);
    if (currentAsset.state !== "needs_source") {
      if (currentAsset.source_hash === hash) {
        await this.handed(
          row.asset,
          row.request,
          subtitlesPending(post.evidence),
          audioPreferenceNote(post.evidence),
          pendingSubtitleLanguages(post.evidence),
        );
        return;
      }
      throw new HoldError("CONFLICT", "asset no longer awaits a source");
    }
    if (await this.duplicate(hash, row.asset))
      throw new HoldError("DUPLICATE", "identical content already exists");

    const parts = selection.path.split("/");
    const leaf = parts.pop();
    if (!leaf) throw new HoldError("IDENTITY_REVIEW", "unsafe staged path");
    const completeName = hash + ".mkv";
    try {
      await this.storage.publishLarge(
        ["Downloads", "Complete"],
        completeName,
        leaf,
        selection.bytes,
        hash,
        parts,
        { journal: new DbMoveJournal(this.state), asset: row.asset },
      );
    } catch (error) {
      const code = errorCode(error, "HANDOFF_FAILED");
      if (
        code === "VOLUME_OFFLINE" ||
        code === "LOW_SPACE" ||
        code === "CROSS_VOLUME" ||
        code === "MOVE_BOTH_EXIST" ||
        code === "MOVE_MISSING" ||
        code === "MOVE_TARGET_MISMATCH"
      )
        throw new HoldError(code);
      if (code === "CONFLICT") throw new HoldError("CONFLICT", "publication destination conflicts");
      if (code === "CHECKSUM") throw new HoldError("CHECKSUM", "staged copy checksum failed", true);
      if (code === "UNSAFE_FILE" || code === "UNSAFE_PATH" || code === "ENOENT")
        throw new HoldError("IDENTITY_REVIEW", "staged path unavailable");
      throw new HoldError(code);
    }
    await this.forgetTorrent(selection, row);

    try {
      await bind(this.state, this.storage, row.asset, completeName, hash, subtitleSidecar, {
        request: row.request,
        key: row.key,
        revision: Number(row.revision),
        actor: row.actor,
        kind: row.title_data.kind,
        identity: releaseIdentity(row.release ?? {}),
        hash: selection.infoHash,
        subtitlePreference: row.subtitle_preference,
      });
    } catch (error) {
      const code = errorCode(error, "HANDOFF_FAILED");
      const current = await this.assetState(row.asset);
      if (current.state !== "needs_source" && current.source_hash === hash) {
        await this.handed(
          row.asset,
          row.request,
          subtitlesPending(post.evidence),
          audioPreferenceNote(post.evidence),
          pendingSubtitleLanguages(post.evidence),
        );
        return;
      }
      if (code === "SEARCH_CHANGED") {
        const latest = await this.loadOne(row.asset);
        const reason = latest ? this.stopReason(latest) : undefined;
        if (reason) {
          await this.stopped(row.asset, reason, true);
          return;
        }
        if (latest && Number(latest.revision) !== Number(latest.srevision)) {
          await this.stopped(row.asset, "SEARCH_CHANGED", true);
          return;
        }
        const rights = latest ? this.rightsIssue(latest) : undefined;
        if (rights) throw new HoldError("RIGHTS_REVIEW", rights);
        throw new HoldError("SEARCH_CHANGED", "authorization changed");
      }
      if (code === "NOT_REQUESTED" || code === "DUPLICATE")
        throw new HoldError(code === "DUPLICATE" ? "DUPLICATE" : "CONFLICT");
      if (code === "CHECKSUM")
        throw new HoldError("CHECKSUM", "verified ingestion checksum failed", true);
      if (code === "ENOENT" || code === "BAD_MANIFEST")
        throw new HoldError("SUBTITLE_REVIEW", "evidence or source unavailable");
      if (
        code === "VOLUME_OFFLINE" ||
        code === "LOW_SPACE" ||
        code === "LOST" ||
        code === "CROSS_VOLUME" ||
        code === "MOVE_BOTH_EXIST" ||
        code === "MOVE_MISSING" ||
        code === "MOVE_TARGET_MISMATCH"
      )
        throw new HoldError(code);
      if (code === "HANDOFF_FAILED") throw new HoldError("HANDOFF_FAILED");
      if (
        [
          "SUBTITLE_REVIEW",
          "STALE_EVIDENCE",
          "DV_REVIEW",
          "AUDIO_REVIEW",
          "BAD_MANIFEST",
          "CONFLICT",
          "DUPLICATE",
        ].includes(code)
      )
        throw new HoldError(code);
      throw new HoldError("HANDOFF_FAILED", code);
    }
    await this.handed(
      row.asset,
      row.request,
      pendingSubtitles,
      audioPreferenceNote(post.evidence),
      pendingSubtitleLanguages(post.evidence),
    );
  }

  private async release(lock: { db?: PoolClient } | null) {
    if (!lock?.db) return;
    const db = lock.db as PoolClient & { release: (destroy?: boolean | Error) => void };
    // A session advisory lock must not be returned to a shared pool.
    db.release(true);
  }

  private async acquire(asset: string) {
    const pool = this.state.pool as unknown as {
      connect?: () => Promise<PoolClient>;
    };
    if (typeof pool.connect !== "function") return { db: undefined };
    const db = await pool.connect();
    try {
      const result = await db.query("select pg_try_advisory_lock(hashtextextended($1,58)) ok", [asset]);
      if (!result.rows[0]?.ok) {
        db.release();
        return null;
      }
      return { db };
    } catch (error) {
      db.release();
      if (errorCode(error, "") === "") {
        // Test doubles without advisory-lock support fall back to sequential reconciliation.
        if (error instanceof Error && error.message.startsWith("UNEXPECTED_SQL"))
          return { db: undefined };
      }
      throw error;
    }
  }

  private async releaseSubtitleEvidence() {
    const rows = (
      await this.state.pool.query(
        "select pt.asset as asset,pt.hash as hash,pt.subtitle_probe as probe from post_transfers pt join acquisition_steps a on a.asset=pt.asset where pt.state='held' and pt.error in ('SUBTITLE_REVIEW','STALE_EVIDENCE') and pt.next_attempt_at>now() and a.state='prestaged'",
      )
    ).rows as { asset: string; hash: string | null; probe: string | null }[];
    for (const row of rows) {
      if (!row.hash || !HEX64.test(row.hash)) continue;
      let probe: string;
      try {
        probe = await this.subtitleFingerprint();
      } catch {
        continue;
      }
      if (probe !== (row.probe ?? "")) {
        await this.state.pool.query(
          "update post_transfers set next_attempt_at=now(),attempts=0,changed=now() where asset=$1 and state='held'",
          [row.asset],
        );
      }
    }
  }

  async reconcile() {
    await reconcileImportMoves(this.state, this.storage);
    await this.releaseSubtitleEvidence();
    const rows = (await this.state.pool.query(SELECT_ROWS)).rows as Row[];
    for (const candidate of rows) {
      const lock = await this.acquire(candidate.asset);
      if (!lock) continue;
      try {
        const fresh = await this.loadOne(candidate.asset);
        if (!fresh) continue;
        try {
          await this.process(fresh);
        } catch (error) {
          const code = errorCode(error, "POST_TRANSFER_FAILED");
          if (error instanceof HoldError) await this.held(fresh.asset, fresh.request, code, error.clear);
          else {
            log("POST_TRANSFER_FAILED", fresh.asset, "acquisition");
            await this.held(fresh.asset, fresh.request, code);
          }
        }
      } finally {
        await this.release(lock);
      }
    }
    const open = (await this.state.pool.query(SWEEP_ROWS)).rows as SweepRow[];
    for (const row of open) {
      if (row.step_state === "prestaged") continue;
      const reason =
        this.stopReason(row) ||
        row.step_error ||
        (row.phase === "cancelled"
          ? "CANCELLED"
          : row.phase === "expired" || row.expired
            ? "EXPIRED"
            : row.rejected || row.decision?.outcome === "reject"
              ? "REJECTED"
              : "STOPPED");
      await this.stopped(row.asset, reason, false);
    }
    await suppressStalePostAlerts(this.state);
    return rows.length;
  }
}
