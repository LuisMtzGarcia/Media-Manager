import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { State } from "./state";
import { isXkcd, normalize, sample, titleBookStatus, type Title } from "./catalog";
import { AnimeMetadata } from "./anime";
import { getcomicsQueries } from "./discovery";
import { bounded } from "./providers";
import { coverage } from "./books";
import { log } from "./log";
import { parseStoredMoviePreferences, type MoviePreferences } from "./movie-preferences";
import { syncVerifiedEditions } from "./verified-editions";
const number = z.number().int().positive().max(100000);
const edition = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,90}$/),
    format: z.enum(["issue", "chapter", "volume", "variant", "annual", "collection"]),
    language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
    quality: z.number().int().min(0).max(100),
    start: number,
    end: number,
    released: z.iso.date(),
    volume: number.optional(),
  })
  .strict()
  .refine(
    (x) =>
      (x.format !== "volume" || !!x.volume) &&
      x.end >= x.start &&
      x.end - x.start <= 500 &&
      (x.format === "volume" || x.format === "collection" || x.start === x.end),
  );
const feed = z
  .array(
    z
      .object({
        title: z.string().min(1).max(100),
        editions: z.array(edition).max(2500),
      })
      .strict(),
  )
  .max(100);
export type EditionInput = z.infer<typeof edition>;
const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
export const BOOK_FEED_HOURLY_BUDGET = 60;
export function bookFeedHourlyBudget(env: NodeJS.ProcessEnv = process.env) {
  const raw = typeof env.BOOK_FEED_BUDGET === "string" ? env.BOOK_FEED_BUDGET.trim() : "";
  if (!/^\d{1,6}$/.test(raw)) return BOOK_FEED_HOURLY_BUDGET;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 100000 ? value : BOOK_FEED_HOURLY_BUDGET;
}
function bookFeedKey(title: Title) {
  if (title.kind === "comic") return "comic:" + getcomicsQueries(title).join("|").toLowerCase();
  const names = [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]
    .filter((name): name is string => typeof name === "string")
    .map((name) => normalize(name))
    .filter(Boolean);
  return "manga:" + names.join("|");
}
export function episodeList(input: unknown, day = today()) {
  const rows = z
    .array(z.object({ episode_number: z.number().int(), air_date: z.iso.date().nullish() }))
    .parse(input)
    .filter((x) => x.episode_number > 0);
  return {
    total: rows.length,
    released: rows.filter((x) => x.air_date && x.air_date <= day).length,
    units: rows
      .filter((x) => x.air_date && x.air_date <= day)
      .map((x) => x.episode_number)
      .sort((a, b) => a - b),
  };
}
export function chooseEditions(items: EditionInput[], manga: boolean, day = today()) {
  const eligible = items.filter(
    (x) =>
      x.released <= day &&
      (manga
        ? ["chapter", "volume"].includes(x.format) && /^en(-|$)/.test(x.language)
        : x.format === "issue"),
  );
  const list = eligible.map((x) => ({ ...x, volume: x.format === "volume", language: "en" }));
  return coverage(list, []).chosen;
}
export type BookPackSnapshot = {
  key: string;
  units: number[];
  complete: boolean;
};
export type BookFeedSnapshot = {
  units: number[];
  standalone: number[];
  pack: number[];
  pack_complete?: boolean;
  packs?: BookPackSnapshot[];
  pack_next_cursor?: number;
  pack_inventory?: string[];
};
export type BookFeedOptions = { pack_cursor?: number };
export type BookUnitDiscovery = (
  title: Title,
  http: typeof fetch,
  options?: BookFeedOptions,
) => Promise<number[] | BookFeedSnapshot>;
export type ScheduledAsset = {
  unit: number;
  state: string;
  last_error?: string | null;
};
export type ScheduledUnits = {
  request?: string;
  units: number[];
  available: number[];
  discover: boolean;
  status: "queued" | "needs_source";
  assets?: ScheduledAsset[];
  preferences?: MoviePreferences;
  preferenceUpdated?: boolean;
  installed?: boolean;
};
const holdReasons: Record<string, string> = {
  LOW_SPACE: "not enough free disk space",
  CROSS_VOLUME: "source and library are on different volumes",
  MOVE_BOTH_EXIST: "both source and target files exist",
  MOVE_MISSING: "source and target files are both missing",
  MOVE_TARGET_MISMATCH: "target file does not match the verified source",
  TORRENT_SEEDING: "torrent is still seeding",
  TORRENT_PACK_PENDING: "another selected file in the torrent pack is still downloading",
  VOLUME_OFFLINE: "the storage drive is offline",
  CHECKSUM: "the file checksum did not match",
  CONFLICT: "a conflicting file already exists",
  BAD_METADATA: "the file metadata is invalid",
  SUBTITLE_REVIEW: "subtitles need review",
  STALE_EVIDENCE: "subtitle evidence is out of date",
  DV_REVIEW: "Dolby Vision needs review",
  AUDIO_REVIEW: "audio needs review",
  NEEDS_SOURCE: "no permitted source is available",
  RETIRED: "the title is retired",
  UNSAFE_ARCHIVE: "the archive is unsafe",
  UNSUPPORTED_IMAGE_PAGE: "the file has an unsupported image page",
  SCAN_PENDING: "the library scan is pending",
  KOMGA_HTTP: "the comic library did not respond",
  JELLY_HTTP: "the video library did not respond",
  PROCESS_FAILED: "processing failed",
};
export function holdReason(code?: string | null) {
  return (code && holdReasons[code]) || "processing stopped and needs attention";
}
export function assetStateLabel(asset: ScheduledAsset) {
  switch (asset.state) {
    case "available":
      return "already in library";
    case "needs_source":
      return asset.last_error === "UNSUPPORTED_IMAGE_PAGE"
        ? "unavailable: " + holdReason(asset.last_error)
        : "searching";
    case "queued":
    case "running":
    case "retry":
      return "downloading";
    case "published":
    case "prestaged":
    case "covered":
      return "being added to the library";
    case "held":
      return "on hold: " + holdReason(asset.last_error);
    default:
      return "being processed";
  }
}
export function assetSummary(assets: ScheduledAsset[] | undefined) {
  if (!assets?.length) return undefined;
  const groups = new Map<string, number[]>();
  for (const asset of assets) {
    const label = assetStateLabel(asset);
    groups.set(label, [...(groups.get(label) ?? []), asset.unit]);
  }
  return [...groups.entries()]
    .map(([label, units]) =>
      units.length === assets.length
        ? label
        : `unit${units.length === 1 ? "" : "s"} ${units.join(", ")} ${label}`,
    )
    .join("; ");
}
export function nextStep(summary: string) {
  if (summary.includes("on hold")) return "Fix that and retry.";
  if (summary.includes("searching")) return "Use /searches for progress.";
  if (
    summary.includes("downloading") ||
    summary.includes("being added") ||
    summary.includes("being processed")
  )
    return "I'll tell you when it's ready.";
  if (summary.includes("already in library")) return "It's ready to open.";
  return "Use /status for progress.";
}
// Shared by confirmed chat requests and book monitor releases. Normal acquisition
// still decides every source permission, approval and transfer.
export async function scheduleUnits(
  db: PoolClient,
  t: Title,
  actor: string,
  season: number,
  candidates: number[],
  follow: boolean,
  enableSearch = false,
  preference?: MoviePreferences,
): Promise<ScheduledUnits> {
  const key = [actor, t.id, season];
  await db.query(
    "insert into follows(actor,title,season) values($1,$2,$3) on conflict do nothing",
    key,
  );
  const progress = (
    await db.query(
      "select requested from follows where actor=$1 and title=$2 and season=$3 for update",
      key,
    )
  ).rows[0];
  const units = candidates.filter((n) => !progress.requested.includes(n));
  await db.query(
    "update follows set requested=requested||$4::int[],enabled=enabled or $5,checked=now() where actor=$1 and title=$2 and season=$3",
    [...key, units, follow],
  );
  const status = t.generated || isXkcd(t) ? "queued" : "needs_source";
  const audio = t.kind === "movie" ? preference?.audio : undefined;
  const subtitles = t.kind === "movie" ? preference?.subtitles : undefined;
  if (!units.length) {
    let preferenceUpdated = false;
    let storedPreferences: MoviePreferences | undefined;
    if (t.kind === "movie" && (audio || subtitles)) {
      const updated = await db.query(
        "update requests set audio_preference=coalesce($4,audio_preference),subtitle_preference=coalesce($5,subtitle_preference) where id=(select id from requests where actor=$1 and title=$2 and season=$3 order by created desc, id desc limit 1) and (audio_preference is distinct from coalesce($4,audio_preference) or subtitle_preference is distinct from coalesce($5,subtitle_preference)) returning id,audio_preference,subtitle_preference",
        [actor, t.id, season, audio ?? null, subtitles ?? null],
      );
      if (updated.rowCount) {
        preferenceUpdated = true;
        storedPreferences = parseStoredMoviePreferences(
          updated.rows[0]?.audio_preference,
          updated.rows[0]?.subtitle_preference,
        );
      }
    }
    const known = await db.query(
      "select unit,state,last_error from assets where title=$1 and season=$2 and unit=any($3::int[]) order by unit",
      [t.id, season, candidates],
    );
    const assets = known.rows as ScheduledAsset[];
    const available = assets
      .filter((x) => x.state === "available")
      .map((x) => x.unit);
    const installed =
      candidates.length > 0 && candidates.every((n) => available.includes(n));
    return {
      units,
      available,
      discover: false,
      status,
      assets,
      ...(storedPreferences ? { preferences: storedPreferences } : {}),
      ...(preferenceUpdated ? { preferenceUpdated: true } : {}),
      ...(installed ? { installed: true } : {}),
    };
  }
  const request = (
    await db.query(
      audio || subtitles
        ? "insert into requests(actor,title,season,units,audio_preference,subtitle_preference) values($1,$2,$3,$4,$5,$6) returning id"
        : "insert into requests(actor,title,season,units) values($1,$2,$3,$4) returning id",
      audio || subtitles ? [...key, units, audio ?? null, subtitles ?? null] : [...key, units],
    )
  ).rows[0].id as string;
  await db.query(
    "insert into assets(title,season,unit,state) select $1,$2,n,$4 from unnest($3::int[]) n on conflict do nothing",
    [t.id, season, units, status],
  );
  const known = await db.query(
    "select unit,state,last_error from assets where title=$1 and season=$2 and unit=any($3::int[]) order by unit",
    [t.id, season, units],
  );
  const assets = known.rows as ScheduledAsset[];
  const available = assets
    .filter((x) => x.state === "available")
    .map((x) => x.unit);
  if (available.length)
    await db.query(
      "update follows set downloaded=array(select distinct unnest(downloaded||$4::int[])) where actor=$1 and title=$2 and season=$3",
      [...key, available],
    );
  const discover =
    status === "needs_source" && assets.some((a) => a.state === "needs_source");
  if (discover) {
    await db.query("insert into searches(request) values($1)", [request]);
    if (enableSearch) await db.query("update searches set enabled=true where request=$1", [request]);
  }
  await db.query("insert into events(trace,code) values($1,'CONFIRMED')", [request]);
  const preferences =
    audio || subtitles ? parseStoredMoviePreferences(audio, subtitles) : undefined;
  return {
    request,
    units,
    available,
    discover,
    status,
    assets,
    ...(preferences ? { preferences } : {}),
  };
}
type BookDiscoveryModule = {
  discoverBookUnits?: BookUnitDiscovery;
  discoverBookFeed?: BookUnitDiscovery;
};
async function loadBookDiscovery(): Promise<BookUnitDiscovery | undefined> {
  const specifier = "./book-feed.js";
  try {
    const module = (await import(specifier)) as BookDiscoveryModule;
    if (typeof module.discoverBookFeed === "function") return module.discoverBookFeed;
    return typeof module.discoverBookUnits === "function" ? module.discoverBookUnits : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}
function unitSet(input: unknown) {
  if (!Array.isArray(input)) throw Error("BAD_BOOK_FEED");
  const units = new Set<number>();
  for (const value of input) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > 100000
    )
      throw Error("BAD_BOOK_FEED");
    units.add(value);
  }
  return [...units].sort((a, b) => a - b);
}
function discoveredFeed(input: unknown): BookFeedSnapshot {
  if (Array.isArray(input)) {
    const units = unitSet(input);
    return { units, standalone: units, pack: [], pack_complete: true };
  }
  if (!input || typeof input !== "object") throw Error("BAD_BOOK_FEED");
  const value = input as Record<string, unknown>;
  const units = unitSet(value.units);
  const standalone = value.standalone === undefined ? units : unitSet(value.standalone);
  const pack = value.pack === undefined ? [] : unitSet(value.pack);
  if (value.pack_complete !== undefined && typeof value.pack_complete !== "boolean")
    throw Error("BAD_BOOK_FEED");
  let packs: BookPackSnapshot[] | undefined;
  if (value.packs !== undefined) {
    if (!Array.isArray(value.packs) || value.packs.length > 50) throw Error("BAD_BOOK_FEED");
    packs = value.packs.map((entry) => {
      if (!entry || typeof entry !== "object") throw Error("BAD_BOOK_FEED");
      const pack = entry as Record<string, unknown>;
      if (typeof pack.key !== "string" || !pack.key || pack.key.length > 300)
        throw Error("BAD_BOOK_FEED");
      if (typeof pack.complete !== "boolean") throw Error("BAD_BOOK_FEED");
      return { key: pack.key, units: unitSet(pack.units ?? []), complete: pack.complete };
    });
  }
  let pack_next_cursor: number | undefined;
  if (value.pack_next_cursor !== undefined) {
    if (
      typeof value.pack_next_cursor !== "number" ||
      !Number.isSafeInteger(value.pack_next_cursor) ||
      value.pack_next_cursor < 0 ||
      value.pack_next_cursor > 1_000_000
    )
      throw Error("BAD_BOOK_FEED");
    pack_next_cursor = value.pack_next_cursor;
  }
  let pack_inventory: string[] | undefined;
  if (value.pack_inventory !== undefined) {
    if (!Array.isArray(value.pack_inventory) || value.pack_inventory.length > 100)
      throw Error("BAD_BOOK_FEED");
    pack_inventory = [
      ...new Set(
        value.pack_inventory.map((key) => {
          if (typeof key !== "string" || !key || key.length > 300) throw Error("BAD_BOOK_FEED");
          return key;
        }),
      ),
    ];
  }
  return {
    units,
    standalone,
    pack,
    pack_complete: value.pack_complete !== false,
    ...(packs ? { packs } : {}),
    ...(pack_next_cursor !== undefined ? { pack_next_cursor } : {}),
    ...(pack_inventory !== undefined ? { pack_inventory } : {}),
  };
}
// Only explicit exact catalog units or a finite released count are reliable.
// Gaps are never inferred and empty/unknown metadata falls back to a safe scan baseline.
export function knownBookBaseline(t: Title) {
  if (Array.isArray(t.units)) {
    const units = new Set<number>();
    for (const unit of t.units) {
      if (
        typeof unit !== "number" ||
        !Number.isSafeInteger(unit) ||
        unit < 1 ||
        unit > 100000
      )
        return undefined;
      units.add(unit);
    }
    return units.size ? [...units].sort((a, b) => a - b) : undefined;
  }
  if (typeof t.released === "number") {
    if (!Number.isSafeInteger(t.released) || t.released < 1 || t.released > 100000) return undefined;
    return Array.from({ length: t.released }, (_, index) => index + 1);
  }
  return undefined;
}
type BookDueRow = {
  actor: string;
  title: string;
  season: number;
  data: Title;
  pack_state?: unknown;
};
type BookMonitorRow = {
  state: string;
  seen: number[] | null;
  complete: boolean;
  auto_acquire: boolean;
  pack_state: unknown;
  publication_floor?: number | null;
  future_only?: boolean;
};
type PackProgress = {
  membership: Map<string, Set<number>>;
  inventory?: Set<string>;
  mode?: "follow" | "upgrade";
  cutoff?: number;
  cursor: number;
  observed?: boolean;
};
function parsePackState(value: unknown): PackProgress {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = {};
    }
  }
  const membership = new Map<string, Set<number>>();
  let inventory: Set<string> | undefined;
  let mode: "follow" | "upgrade" | undefined;
  let cutoff: number | undefined;
  let cursor = 0;
  let observed = false;
  if (raw && typeof raw === "object") {
    const state = raw as {
      packs?: unknown;
      inventory?: unknown;
      mode?: unknown;
      cutoff?: unknown;
      cursor?: unknown;
      observed?: unknown;
    };
    if (state.observed === true) observed = true;
    if (
      typeof state.cursor === "number" &&
      Number.isSafeInteger(state.cursor) &&
      state.cursor >= 0 &&
      state.cursor <= 1_000_000
    )
      cursor = state.cursor;
    if (state.mode === "follow" || state.mode === "upgrade") mode = state.mode;
    if (
      typeof state.cutoff === "number" &&
      Number.isSafeInteger(state.cutoff) &&
      state.cutoff >= 0 &&
      state.cutoff <= 100000
    )
      cutoff = state.cutoff;
    if (Array.isArray(state.inventory)) {
      inventory = new Set<string>();
      for (const key of state.inventory)
        if (typeof key === "string" && key && key.length <= 300) inventory.add(key);
    }
    if (state.packs && typeof state.packs === "object" && !Array.isArray(state.packs)) {
      for (const [key, units] of Object.entries(state.packs as Record<string, unknown>)) {
        if (!key || key.length > 300 || !Array.isArray(units)) continue;
        const set = new Set<number>();
        for (const unit of units)
          if (typeof unit === "number" && Number.isSafeInteger(unit) && unit > 0 && unit <= 100000)
            set.add(unit);
        membership.set(key, set);
      }
    }
  }
  return {
    membership,
    ...(inventory ? { inventory } : {}),
    ...(mode ? { mode } : {}),
    ...(cutoff !== undefined ? { cutoff } : {}),
    cursor,
    observed,
  };
}
function packCursor(value: unknown) {
  return parsePackState(value).cursor;
}
export async function recordProgress(
  state: State,
  id: string,
  position: number,
  finish: boolean,
  actor = "local",
) {
  if (!Number.isSafeInteger(position) || position < 0 || position > 2e9) throw Error("BAD_POSITION");
  return state.tx(async (db) => {
    const row = (
      await db.query(
        "select a.title,a.season,a.unit from assets a join follows f on f.title=a.title and f.season=a.season and (a.unit=any(f.requested) or exists(select 1 from assets p where p.id=a.covered_by and p.unit=any(f.requested))) where a.id=$1 and f.actor=$2 and a.state='available'",
        [id, actor],
      )
    ).rows[0];
    if (!row) throw Error("NOT_AVAILABLE");
    const params = [actor, row.title, row.season, row.unit];
    await db.query(
      "insert into progress values($1,$2,$3,$4,$5,$6) on conflict(actor,title,season,unit) do update set position=excluded.position,completed=progress.completed or excluded.completed",
      [...params, position, finish],
    );
    if (finish)
      await db.query(
        "update follows set watched=array_append(watched,$4) where actor=$1 and title=$2 and season=$3 and not ($4=any(watched))",
        params,
      );
    return { id, position };
  });
}
export class Releases {
  constructor(
    private state: State,
    private http: typeof fetch = fetch,
    private bookDiscovery?: BookUnitDiscovery,
  ) {}
  async importFeed(input: unknown) {
    const entries = feed.parse(input);
    await this.state.tx(async (db) => {
      for (const entry of entries) {
        const title: Title | undefined = (
          await db.query("select data from titles where id=$1 for update", [entry.title])
        ).rows[0]?.data;
        if (!title || title.generated || !["comic", "manga"].includes(title.kind))
          throw Error("INVALID_SERIES");
        await syncVerifiedEditions(db, title);
        for (const e of entry.editions) {
          const updated = await db.query(
            "insert into editions values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(title,id) do update set quality=excluded.quality,released=excluded.released where editions.first_unit=excluded.first_unit and editions.last_unit=excluded.last_unit and editions.format=excluded.format and editions.language=excluded.language and editions.volume_number is not distinct from excluded.volume_number",
            [title.id, e.id, e.format, e.language, e.quality, e.start, e.end, e.released, e.volume],
          );
          if (!updated.rowCount) throw Error("EDITION_CONFLICT");
        }
        const all = (
          await db.query<EditionInput>(
            "select id,format,language,quality,volume_number as volume,first_unit as start,last_unit as end,to_char(released,'YYYY-MM-DD') as released from editions where title=$1 order by first_unit,id",
            [title.id],
          )
        ).rows;
        if (entry.editions.some((e) => e.released > today())) {
          await db.query(
            "delete from reading_order where title=$1 and edition in (select id from editions where title=$1 and released>$2)",
            [title.id, today()],
          );
        }
        const choice = chooseEditions(all, title.kind === "manga");
        const units = [...choice.keys()].sort((a, b) => a - b);
        for (const [unit, id] of choice)
          await db.query(
            "insert into reading_order values($1,$2,$3) on conflict(title,unit) do update set edition=excluded.edition where reading_order.edition<>excluded.edition",
            [title.id, unit, id],
          );
        title.units = units;
        title.released = units.length;
        const hasEnglishChapter = all.some(
          (e) =>
            e.format === "chapter" &&
            /^en(-|$)/i.test(e.language) &&
            e.released <= today(),
        );
        const hasEnglishVolume = all.some(
          (e) =>
            e.format === "volume" &&
            /^en(-|$)/i.test(e.language) &&
            e.released <= today(),
        );
        const ongoing =
          title.finished === false || title.publication?.finished === false;
        const explicitVolumesOnly = title.volumesOnly === true;
        title.volumesOnly =
          title.kind === "manga" &&
          (explicitVolumesOnly || (!ongoing && !hasEnglishChapter && hasEnglishVolume));
        if (title.volumesOnly)
          title.firstVolume = units.filter((x) => choice.get(x) === choice.get(units[0]));
        else delete title.firstVolume;
        await this.state.put(db, title);
      }
    });
    return entries.length;
  }
  async local() {
    const text = await readFile(".runtime/releases.json", "utf8").catch((e) => {
      if (e.code === "ENOENT") return "[]";
      throw e;
    });
    if (text.length > 2 ** 20) throw Error("FEED_TOO_LARGE");
    return this.importFeed(JSON.parse(text.replace(/^\uFEFF/, "")));
  }
  async refresh(id: string, season: number) {
    if (!Number.isSafeInteger(season) || season < 1 || season > 200) throw Error("BAD_SEASON");
    const token = process.env.TMDB_TOKEN;
    const parts = id.match(/^tmdb-tv:(\d+)$/);
    if (!parts || !token) throw Error("TMDB_CONFIG");
    const url = "https://api.themoviedb.org/3/tv/" + parts[1] + "/season/" + season;
    const response = await this.http(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const data = JSON.parse((await bounded(response, 4 * 1024 ** 2)).toString());
    if (
      data?.season_number !== season ||
      !Array.isArray(data.episodes) ||
      data.episodes.some(
        (ep: { season_number?: number; show_id?: number }) =>
          ep?.season_number !== season || (ep.show_id !== undefined && ep.show_id !== Number(parts[1])),
      )
    )
      throw Error("BAD_SEASON");
    const result = episodeList(data.episodes);
    await this.state.tx(async (db) => {
      const t: Title | undefined = (
        await db.query("select data from titles where id=$1 for update", [id])
      ).rows[0]?.data;
      if (t?.kind !== "tv") throw Error("BAD_SERIES");
      t.seasons ??= [];
      t.seasons[season - 1] = result;
      await this.state.put(db, t);
    });
    return result;
  }
  private async applyBookCheck(
    db: PoolClient,
    row: BookDueRow,
    snapshot: BookFeedSnapshot | undefined,
    failure?: string,
  ) {
    const key = [row.actor, row.title, row.season];
    const follow = (
      await db.query(
        "select enabled,requested,downloaded from follows where actor=$1 and title=$2 and season=$3 for update",
        key,
      )
    ).rows[0];
    if (!follow?.enabled) return;
    await db.query(
      "insert into book_monitors(actor,title,season,state) values($1,$2,$3,'pending') on conflict(actor,title,season) do nothing",
      key,
    );
    const monitor: BookMonitorRow | undefined = (
      await db.query(
        "select state,seen,complete,auto_acquire,pack_state,publication_floor,future_only from book_monitors where actor=$1 and title=$2 and season=$3 for update",
        key,
      )
    ).rows[0];
    if (!monitor || !["pending", "active"].includes(monitor.state)) return;
    const t = row.data;
    const status = titleBookStatus(t);
    if (failure || ((status !== "finished" && status !== "cancelled") && snapshot === undefined)) {
      await db.query(
        "update book_monitors set checked=now(),error=$4 where actor=$1 and title=$2 and season=$3",
        [...key, failure ?? "BOOK_FEED_UNAVAILABLE"],
      );
      await db.query(
        "update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3",
        [...key, status],
      );
      await db.query("update follows set checked=now() where actor=$1 and title=$2 and season=$3", key);
      return;
    }
    const seen = (monitor.seen ?? []).map(Number);
    if (status === "finished") {
      // Finished series are finite. Only an explicit complete request expands known units.
      const complete = monitor.complete ? sample(t, row.season, true) : [];
      if (complete.length)
        await scheduleUnits(db, t, row.actor, row.season, complete, false, monitor.auto_acquire);
      await db.query(
        "update follows set enabled=false,checked=now() where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "update book_monitors set state='finished',complete=false,seen=$4,checked=now(),error=null where actor=$1 and title=$2 and season=$3",
        [...key, [...new Set([...seen, ...complete])].sort((a, b) => a - b)],
      );
      await db.query(
        "update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3",
        [...key, "finished"],
      );
      return;
    }
    if (status === "cancelled") {
      // Cancelled series are terminal for monitoring but are not complete runs.
      await db.query(
        "update follows set enabled=false,checked=now() where actor=$1 and title=$2 and season=$3",
        key,
      );
      await db.query(
        "update book_monitors set state='stopped',complete=false,auto_acquire=false,seen=$4,checked=now(),error=null where actor=$1 and title=$2 and season=$3",
        [...key, seen],
      );
      await db.query(
        "update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3",
        [...key, "cancelled"],
      );
      return;
    }
    const feed = [...new Set((snapshot?.units ?? []).filter((unit) => unit > 0 && unit <= 100000))].sort(
      (a, b) => a - b,
    );
    const standalone = new Set(snapshot?.standalone ?? feed);
    const progress = parsePackState(monitor.pack_state);
    const reactivateMissing = async (units: number[]) => {
      const observedUnits = [...new Set(units)]
        .filter((unit) => unit > 0 && unit <= 100000)
        .sort((a, b) => a - b)
        .slice(0, 1000);
      if (!observedUnits.length) return;
      const expired = await db.query(
        "select s.request id from searches s join requests r on r.id=s.request where s.phase='expired' and r.actor=$1 and r.title=$2 and r.season=$3 and exists(select 1 from assets a where a.title=r.title and a.season=r.season and a.state='needs_source' and a.unit=any(r.units) and a.unit=any($4::int[])) order by s.request limit 20 for update of s skip locked",
        [row.actor, row.title, row.season, observedUnits],
      );
      for (const expiredRow of expired.rows) {
        const updated = await db.query(
          "update searches set phase='searching',due=now(),changed=now(),revision=revision+1,summary=$2,expires=now()+interval '30 days' where request=$1 and phase='expired'",
          [expiredRow.id, "New feed evidence for uncovered chapters. Search re-queued."],
        );
        if (updated.rowCount) {
          await db.query(
            "delete from content_rejections where request=$1 or (title_id=(select title from requests where id=$1) and season=(select season from requests where id=$1))",
            [expiredRow.id],
          );
          await db.query(
            "insert into search_log(request,code,detail) values($1,'RETRY',$2)",
            [expiredRow.id, "New feed evidence for uncovered chapters re-queued."],
          );
        }
      }
    };
    if (monitor.future_only) {
      const floor =
        typeof monitor.publication_floor === "number" &&
        Number.isSafeInteger(monitor.publication_floor) &&
        monitor.publication_floor > 0
          ? monitor.publication_floor
          : undefined;
      const seenSet = new Set(seen);
      let observed = floor !== undefined || progress.observed === true || seenSet.size > 0;
      let candidates: number[] = [];
      if (!observed) {
        if (feed.length) observed = true;
      } else {
        const lower = Math.max(progress.cutoff ?? 0, floor ?? 0);
        candidates = feed.filter((unit) => !seenSet.has(unit) && unit > lower);
      }
      let request: string | undefined;
      if (candidates.length) {
        request = (
          await scheduleUnits(
            db,
            t,
            row.actor,
            row.season,
            candidates,
            true,
            monitor.auto_acquire,
          )
        ).request;
      }
      await reactivateMissing(feed);
      for (const unit of feed) seenSet.add(unit);
      const merged = [...seenSet].sort((a, b) => a - b);
      const cutoff = Math.max(
        progress.cutoff ?? 0,
        floor ?? 0,
        ...(observed ? merged.slice(-1) : []),
      );
      const nextPackState = JSON.stringify({
        packs: Object.fromEntries(
          [...progress.membership.entries()].map(([packKey, units]) => [
            packKey,
            [...units].sort((a, b) => a - b),
          ]),
        ),
        inventory: [...(progress.inventory ?? [])].sort(),
        mode: progress.mode ?? "follow",
        cutoff,
        cursor: snapshot?.pack_next_cursor ?? progress.cursor,
        observed,
      });
      await db.query(
        "update book_monitors set state='active',seen=$4,complete=false,pack_state=$5::jsonb,checked=now(),error=null where actor=$1 and title=$2 and season=$3",
        [...key, merged, nextPackState],
      );
      await db.query(
        "update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3",
        [...key, status],
      );
      if (!request)
        await db.query("update follows set checked=now() where actor=$1 and title=$2 and season=$3", key);
      return;
    }
    const packSnapshots: BookPackSnapshot[] =
      snapshot?.packs !== undefined
        ? snapshot.packs
        : snapshot
          ? [
              {
                key: "feed",
                units: [...new Set(snapshot.pack ?? [])].sort((a, b) => a - b),
                complete: snapshot.pack_complete !== false,
              },
            ]
          : [];
    if (!progress.mode) progress.mode = monitor.state === "pending" ? "follow" : "upgrade";
    if (progress.cutoff === undefined) {
      let cutoff = 0;
      for (const unit of seen)
        if (Number.isSafeInteger(unit) && unit > cutoff && unit <= 100000) cutoff = unit;
      progress.cutoff = cutoff;
    }
    let cutoff = progress.cutoff;
    let inventory = progress.inventory;
    if (!inventory) {
      // Existing membership (from an earlier schema revision) defines the
      // initial inventory. Otherwise the first scan's complete candidate list
      // is the initial inventory, including rotating or incomplete packs.
      if (progress.membership.size) inventory = new Set(progress.membership.keys());
      else if (snapshot?.pack_inventory !== undefined)
        inventory = new Set(snapshot.pack_inventory);
      else inventory = new Set(packSnapshots.map((pack) => pack.key));
      progress.inventory = inventory;
    }
    const newEvidence = new Set<number>();
    const completePackUnits = new Set<number>();
    const failedPackUnits = new Set<number>();
    const freshBaselineKeys = new Set<string>();
    // A new follow's initial inventory is baselined once per pack, including
    // rotating or failed packs that recover later. Its historical cutoff is
    // raised only by those initial baseline pack contents.
    if (progress.mode === "follow") {
      for (const pack of packSnapshots) {
        if (!pack.complete || !inventory.has(pack.key) || progress.membership.has(pack.key))
          continue;
        const current = [...new Set(pack.units)].filter((unit) => unit > 0 && unit <= 100000);
        progress.membership.set(pack.key, new Set(current));
        for (const unit of current) cutoff = Math.max(cutoff, unit);
        freshBaselineKeys.add(pack.key);
      }
      progress.cutoff = cutoff;
    }
    for (const pack of packSnapshots) {
      const current = [...new Set(pack.units)].filter((unit) => unit > 0 && unit <= 100000);
      if (!pack.complete) {
        // Incomplete details are never recorded as seen or complete membership.
        for (const unit of current) failedPackUnits.add(unit);
        continue;
      }
      if (freshBaselineKeys.has(pack.key)) {
        for (const unit of current) completePackUnits.add(unit);
        continue;
      }
      const known = progress.membership.get(pack.key);
      if (known === undefined) {
        progress.membership.set(pack.key, new Set(current));
      } else {
        for (const unit of current) known.add(unit);
      }
      // Pack-only evidence is compared deterministically against the
      // persisted historical cutoff. Suppressed historical units are not
      // added to seen, so a later standalone gap can still be discovered.
      for (const unit of current) {
        if (!standalone.has(unit) && unit > cutoff) newEvidence.add(unit);
      }
      for (const unit of current) completePackUnits.add(unit);
    }
    const coveredByPack = new Set([...completePackUnits, ...failedPackUnits]);
    for (const unit of feed) {
      if (!coveredByPack.has(unit)) newEvidence.add(unit);
    }
    const pending = monitor.state === "pending";
    const known = new Set([
      ...((follow.requested as number[] | null) ?? []).map(Number),
      ...((follow.downloaded as number[] | null) ?? []).map(Number),
    ]);
    const catalog = knownBookBaseline(t);
    const baseline = new Set(seen);
    if (pending) {
      for (const unit of known) baseline.add(unit);
      if (catalog) for (const unit of catalog) baseline.add(unit);
      else for (const unit of feed) baseline.add(unit);
    }
    const evidence = new Set([...standalone, ...newEvidence]);
    const candidates = monitor.complete
      ? feed
      : pending && !catalog
        ? []
        : feed.filter((unit) => !baseline.has(unit) && evidence.has(unit));
    let request: string | undefined;
    if (candidates.length) {
      request = (
        await scheduleUnits(
          db,
          t,
          row.actor,
          row.season,
          candidates,
          true,
          monitor.auto_acquire,
        )
      ).request;
    }
    await reactivateMissing([...feed, ...standalone]);
    const additions = new Set<number>();
    for (const unit of standalone) additions.add(unit);
    if (!(pending && !catalog)) {
      for (const unit of newEvidence) additions.add(unit);
    }
    const merged = [...new Set([...baseline, ...additions])].sort((a, b) => a - b);
    const nextPackState = JSON.stringify({
      packs: Object.fromEntries(
        [...progress.membership.entries()].map(([packKey, units]) => [
          packKey,
          [...units].sort((a, b) => a - b),
        ]),
      ),
      inventory: [...(progress.inventory ?? [])].sort(),
      mode: progress.mode,
      cutoff: progress.cutoff,
      cursor: snapshot?.pack_next_cursor ?? progress.cursor,
      observed: progress.observed === true,
    });
    await db.query(
      "update book_monitors set state='active',seen=$4,complete=false,pack_state=$5::jsonb,checked=now(),error=null where actor=$1 and title=$2 and season=$3",
      [...key, merged, nextPackState],
    );
    await db.query(
      "update book_monitors set status=$4 where actor=$1 and title=$2 and season=$3",
      [...key, status],
    );
    if (!request)
      await db.query("update follows set checked=now() where actor=$1 and title=$2 and season=$3", key);
  }
  async checkBooks() {
    const due = await this.state.pool.query<BookDueRow>(`
      select f.actor,f.title,f.season,t.data,m.pack_state from follows f join titles t on t.id=f.title
        left join book_monitors m on m.actor=f.actor and m.title=f.title and m.season=f.season
      where f.enabled and t.data->>'kind' in ('comic','manga')
        and t.data->>'retired' is null
        and (f.checked is null or f.checked<now()-interval '1 hour')
        and exists(select 1 from book_monitors m where m.actor=f.actor and m.title=f.title and m.season=f.season and m.state in ('pending','active'))
      order by f.checked nulls first,f.title,f.actor limit 50`);
    if (!due.rowCount) return 0;
    const discover = this.bookDiscovery ?? (await loadBookDiscovery());
    if (!discover) {
      for (const row of due.rows) {
        await this.state.pool.query(
          "update follows set checked=now() where actor=$1 and title=$2 and season=$3",
          [row.actor, row.title, row.season],
        );
        await this.state.pool.query(
          "update book_monitors set checked=now(),error='BOOK_FEED_UNAVAILABLE' where actor=$1 and title=$2 and season=$3",
          [row.actor, row.title, row.season],
        );
      }
      return 0;
    }
    const hourlyBudget = bookFeedHourlyBudget();
    const reserve = async (url: string) => {
      let host = "unknown";
      try {
        host = new URL(url).hostname;
      } catch {
        host = "unknown";
      }
      const result = await this.state.pool.query(
        `insert into book_feed_budget(host,window_start,used) values($1,date_trunc('hour',now()),1)
         on conflict(host,window_start) do update set used=book_feed_budget.used+1 where book_feed_budget.used<$2
         returning used`,
        [host, hourlyBudget],
      );
      if (!result.rowCount) throw Error("BUDGET");
    };
    const responseCache = new Map<string, Response>();
    const budgetHttp: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const cacheable = method === "GET";
      const cached = cacheable ? responseCache.get(url) : undefined;
      if (cached) return cached.clone();
      await reserve(url);
      const response = await this.http(input, init);
      if (cacheable && response.ok) responseCache.set(url, response.clone());
      return response;
    };
    const groups = new Map<string, { title: Title; rows: BookDueRow[] }>();
    for (const row of due.rows) {
      const group = groups.get(row.title) ?? { title: row.data, rows: [] };
      group.rows.push(row);
      groups.set(row.title, group);
    }
    const feedCache = new Map<string, { snapshot?: BookFeedSnapshot; failure?: string }>();
    let checked = 0;
    let budgetExhausted = false;
    for (const group of groups.values()) {
      if (budgetExhausted) break;
      let snapshot: BookFeedSnapshot | undefined;
      let failure: string | undefined;
      const status = titleBookStatus(group.title);
      if (status !== "finished" && status !== "cancelled") {
        const key = bookFeedKey(group.title);
        const cached = feedCache.get(key);
        if (cached) {
          snapshot = cached.snapshot;
          failure = cached.failure;
        } else {
          try {
            const cursor = Math.min(...group.rows.map((row) => packCursor(row.pack_state)));
            snapshot = discoveredFeed(
              await discover(group.title, budgetHttp, { pack_cursor: cursor }),
            );
          } catch (error) {
            if (error instanceof Error && error.message === "BUDGET") {
              budgetExhausted = true;
              break;
            }
            failure =
              error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)
                ? error.message
                : "BOOK_FEED_FAILED";
            await this.state.event("METADATA_FAILED", undefined, "book-feed");
          }
          feedCache.set(key, { snapshot, failure });
        }
      }
      for (const row of group.rows) {
        try {
          await this.state.tx(async (db) => this.applyBookCheck(db, row, snapshot, failure));
          checked++;
        } catch {
          await this.state.event("METADATA_FAILED", undefined, "book-feed");
        }
      }
    }
    return checked;
  }
  async checkAnime() {
    const due = await this.state.pool.query<{ title: string }>(`
      select distinct f.title,c.checked from follows f
        join titles t on t.id=f.title left join release_checks c using(title,season)
      where f.enabled and f.season=1 and f.title ~ '^anilist:[1-9][0-9]{0,8}$'
        and t.data->>'kind'='anime' and t.data->>'retired' is null
        and (c.checked is null or (c.state<>'finished' and c.checked<now()-interval '1 hour'))
      order by c.checked nulls first,f.title limit 30`);
    if (!due.rowCount) return;
    const data = await new AnimeMetadata(this.http).episodes(due.rows.map((r) => r.title));
    await this.state.tx(async (db) => {
      for (const { title: id } of due.rows) {
        const episode = data.get(id);
        const t: Title | undefined = (
          await db.query("select data from titles where id=$1 for update", [id])
        ).rows[0]?.data;
        const old = t?.seasons?.[0];
        let status = "failed";
        // One AniList entry maps to a single series. Do not cross over into related entries.
        if (
          episode &&
          t?.kind === "anime" &&
          !t.retired &&
          t.year === episode.year &&
          t.seasons?.length === 1 &&
          old &&
          !old.units &&
          episode.released >= old.released &&
          (!old.total || episode.total !== undefined || episode.released <= old.total)
        ) {
          t.seasons[0] = { released: episode.released, total: episode.total ?? old.total };
          await this.state.put(db, t);
          status = episode.finished ? "finished" : "ok";
        }
        await db.query(
          "insert into release_checks values($1,1,now(),$2) on conflict(title,season) do update set checked=now(),state=excluded.state",
          [id, status],
        );
      }
    });
  }
  async check() {
    try {
      await this.local();
    } catch {
      log("FEED_FAILED", undefined, "worker");
    }
    try {
      await this.checkAnime();
    } catch {
      await this.state.event("METADATA_FAILED", undefined, "anilist");
    }
    try {
      await this.checkBooks();
    } catch {
      await this.state.event("METADATA_FAILED", undefined, "book-feed");
    }
    if (!process.env.TMDB_TOKEN) return;
    const rows = await this.state.pool.query(
      "select distinct f.title,f.season from follows f left join release_checks c using(title,season) where f.enabled and f.title like 'tmdb-tv:%' and (c.checked is null or c.checked<now()-interval '1 hour') limit 30",
    );
    for (const r of rows.rows) {
      let status = "ok";
      try {
        await this.refresh(r.title, r.season);
      } catch {
        status = "failed";
        await this.state.event("METADATA_FAILED", undefined, "tmdb");
      }
      await this.state.pool.query(
        "insert into release_checks values($1,$2,now(),$3) on conflict(title,season) do update set checked=now(),state=excluded.state",
        [r.title, r.season, status],
      );
      await wait(500);
    }
  }
}
export async function readingList(state: State, id: string) {
  return (
    await state.pool.query(
      "select ro.unit,e.id,e.format,e.quality,e.volume_number,e.first_unit,e.last_unit,p.position,p.completed,s.edition_id as installed_edition,case when installed.id is not null then e.quality>installed.quality else null end as upgrade_available,null::int as annual_number,null::int as year,null::boolean as required,ro.unit::float8 as sort_key,null::text as source,'issue'::text as kind,null::text as annual_id,null::text as label,null::text as filename,null::text as state from reading_order ro join editions e on e.title=ro.title and e.id=ro.edition left join assets a on a.title=ro.title and a.season=1 and a.unit=ro.unit and a.state='available' left join sources s on s.asset=coalesce(a.covered_by,a.id) left join editions installed on installed.title=a.title and installed.id=s.edition_id left join progress p on p.actor='local' and p.title=ro.title and p.unit=ro.unit and p.season=1 where ro.title=$1 union all select ar.sort_key::float8 as unit,ar.annual_id as id,'annual'::text as format,null::int as quality,null::int as volume_number,null::int as first_unit,null::int as last_unit,null::int as position,null::boolean as completed,case when e.id is not null then ar.edition_id else null end as installed_edition,null::boolean as upgrade_available,ar.annual_number,ar.year,ar.required,ar.sort_key::float8 as sort_key,ar.source,'annual'::text as kind,ar.annual_id,coalesce(ar.label,'Annual #'||ar.annual_number) as label,ar.filename,ar.state from book_annuals ar left join editions e on e.title=ar.parent_title and e.id=ar.edition_id where ar.parent_title=$1 and ar.state='active' and ar.sort_key is not null and (ar.after_issue is null or exists(select 1 from reading_order ro2 where ro2.title=ar.parent_title and ro2.unit=ar.after_issue)) and (ar.before_issue is null or exists(select 1 from reading_order ro3 where ro3.title=ar.parent_title and ro3.unit=ar.before_issue)) order by sort_key nulls last,unit,id limit 500",
      [id],
    )
  ).rows;
}
