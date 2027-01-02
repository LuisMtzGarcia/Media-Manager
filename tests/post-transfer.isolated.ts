import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import videoModule = require("../packages/core/video");
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import {
  PostTransfer,
  assessQuality,
  claimedVideoWidth,
  summarizeVideo,
} from "../packages/core/post-transfer";
import { postAlertBody, suppressStalePostAlerts } from "../packages/core/post-alerts";
import { Staging, STAGING, type StageFile } from "../packages/core/staging";
import { Searches, type Transport } from "../packages/core/search";
import { fingerprint, type Hit } from "../packages/core/selection";
import { digest, type State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
import { withSchema } from "./helpers/pg";

const HASH = "c".repeat(40);
const KEY = "abcdef012345" + "6789abcdef01";
const REQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ASSET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TITLE = "wikidata:Q900001";
const ACTOR = "telegram:42";
const STAGED = "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv";
const INCOMPLETE = "virtual/Downloads/Incomplete/" + STAGED;
const MOVIE = Buffer.from("synthetic movie bytes for autonomous post transfer verification");
const MOVIE_HASH = digest(MOVIE);
const SEARCH_REVISION = 3;
const SHORT = REQ.slice(0, 8);
const KEY_SHORT = KEY.slice(0, 12);

const EN_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nFirst line\n\n2\n00:00:45,000 --> 00:00:50,000\nLast line\n";
const ES_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nPrimera linea\n\n2\n00:00:45,000 --> 00:00:50,000\nUltima linea\n";

function replaceProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
  const old = target[key];
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => Object.defineProperty(target, key, { value: old, configurable: true, writable: true });
}


type JsonObject = Record<string, any>;

function syncMap<T extends object>(map: Map<string, T>, rows: T[], key: (row: T) => string) {
  const seen = new Set<string>();
  for (const row of rows) {
    const id = key(row);
    seen.add(id);
    const existing = map.get(id);
    if (existing) Object.assign(existing, row);
    else map.set(id, row);
  }
  for (const id of [...map.keys()]) if (!seen.has(id)) map.delete(id);
}

function timestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    if (value === "infinity") return Number.POSITIVE_INFINITY;
    if (value === "-infinity") return Number.NEGATIVE_INFINITY;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

class FixtureDb {
  time = 0;
  titles = new Map<string, any>();
  requests = new Map<string, any>();
  searches = new Map<string, any>();
  assets = new Map<string, any>();
  discoveries = new Map<string, any>();
  steps = new Map<string, any>();
  post = new Map<string, any>();
  trusted = new Set<string>();
  sources: any[] = [];
  logs: any[] = [];
  alerts: any[] = [];
  selections = new Map<string, Set<number>>();

  constructor(readonly state: State) {}

  asState() {
    return this.state;
  }

  async refresh() {
    const pool = this.state.pool;
    const [
      titles,
      requests,
      searches,
      assets,
      discoveries,
      steps,
      post,
      trusted,
      sources,
      logs,
      alerts,
      selections,
      clock,
    ] = await Promise.all([
      pool.query("select id,data from titles"),
      pool.query(
        "select id,actor,title,season,units,audio_preference,subtitle_preference from requests",
      ),
      pool.query(
        "select request,phase,attempt,revision,changed,expires,summary,enabled from searches",
      ),
      pool.query("select id,title,season,unit,state,hash,filename,last_error from assets"),
      pool.query(
        "select request,key,release,decision,attempt,rejected,reject_source,accepted,pack,priority from discoveries",
      ),
      pool.query(
        "select asset,request,key,state,progress,revision,error,changed,progress_at,failures from acquisition_steps",
      ),
      pool.query(
        "select asset,request,key,revision,state,path,file_index,bytes,hash,evidence,error,attempts,changed,measured_at,handed_at,next_attempt_at,subtitle_probe from post_transfers",
      ),
      pool.query("select actor,kind,identity from trusted_sources"),
      pool.query(
        "select asset,hash,source_name,size_bytes,evidence,volume_number,edition_id from sources",
      ),
      pool.query("select id,request,code,detail from search_log order by id"),
      pool.query(
        "select id,request,body,asset,post_revision,post_state,error_code,due,sent from search_alerts order by id",
      ),
      pool.query("select hash,file_index from season_pack_selections order by hash,file_index"),
      pool.query("select extract(epoch from clock_timestamp())*1000 as now"),
    ]);
    this.time = Number(clock.rows[0]?.now ?? Date.now());
    syncMap(
      this.titles,
      titles.rows.map((row) => structuredClone(row.data) as JsonObject),
      (row) => row.id,
    );
    syncMap(
      this.requests,
      requests.rows.map((row) => ({
        id: row.id,
        actor: row.actor,
        title: row.title,
        season: Number(row.season),
        units: (row.units ?? []).map(Number),
        audio_preference: row.audio_preference ?? null,
        subtitle_preference: row.subtitle_preference ?? null,
      })),
      (row) => row.id,
    );
    syncMap(
      this.searches,
      searches.rows.map((row) => ({
        request: row.request,
        phase: row.phase,
        attempt: Number(row.attempt),
        revision: Number(row.revision),
        changed: timestamp(row.changed),
        expires: timestamp(row.expires),
        summary: row.summary,
        enabled: row.enabled,
      })),
      (row) => row.request,
    );
    syncMap(
      this.assets,
      assets.rows.map((row) => ({
        id: row.id,
        title: row.title,
        season: Number(row.season),
        unit: Number(row.unit),
        state: row.state,
        hash: row.hash ?? null,
        filename: row.filename ?? null,
        last_error: row.last_error ?? null,
      })),
      (row) => row.id,
    );
    syncMap(
      this.discoveries,
      discoveries.rows.map((row) => ({
        request: row.request,
        key: row.key,
        release: structuredClone(row.release) as JsonObject,
        decision: structuredClone(row.decision) as JsonObject,
        attempt: Number(row.attempt),
        rejected: row.rejected,
        reject_source: row.reject_source ?? null,
        accepted: row.accepted,
        pack: row.pack,
        priority: Number(row.priority),
      })),
      (row) => row.request + "|" + row.key,
    );
    syncMap(
      this.steps,
      steps.rows.map((row) => ({
        asset: row.asset,
        request: row.request,
        key: row.key,
        state: row.state,
        progress: Number(row.progress),
        revision: Number(row.revision),
        error: row.error ?? null,
        changed: timestamp(row.changed),
        progress_at: timestamp(row.progress_at),
        failures: Number(row.failures),
      })),
      (row) => row.asset,
    );
    syncMap(
      this.post,
      post.rows.map((row) => ({
        asset: row.asset,
        request: row.request,
        key: row.key,
        revision: Number(row.revision),
        state: row.state,
        path: row.path ?? null,
        file_index: row.file_index === null ? null : Number(row.file_index),
        bytes: row.bytes === null ? null : Number(row.bytes),
        hash: row.hash ?? null,
        evidence: row.evidence === null ? null : (structuredClone(row.evidence) as JsonObject),
        error: row.error ?? null,
        attempts: Number(row.attempts),
        changed: timestamp(row.changed),
        measured_at: timestamp(row.measured_at),
        handed_at: timestamp(row.handed_at),
        next_attempt_at: timestamp(row.next_attempt_at),
        subtitle_probe: row.subtitle_probe ?? null,
      })),
      (row) => row.asset,
    );
    this.trusted = new Set(
      trusted.rows.map((row) => [row.actor, row.kind, row.identity].join("|")),
    );
    this.sources = sources.rows.map((row) => ({
      asset: row.asset,
      hash: row.hash,
      source_name: row.source_name,
      size_bytes: String(row.size_bytes),
      evidence: row.evidence === null ? null : structuredClone(row.evidence),
      volume_number: row.volume_number === null ? null : Number(row.volume_number),
      edition_id: row.edition_id ?? null,
    }));
    this.logs = logs.rows.map((row) => ({
      id: Number(row.id),
      request: row.request,
      code: row.code,
      detail: row.detail,
    }));
    this.alerts = alerts.rows.map((row) => ({
      id: Number(row.id),
      request: row.request,
      body: row.body,
      asset: row.asset ?? null,
      post_revision: row.post_revision === null ? null : Number(row.post_revision),
      post_state: row.post_state ?? null,
      error_code: row.error_code ?? null,
      due: timestamp(row.due),
      sent: timestamp(row.sent),
    }));
    this.selections = new Map();
    for (const row of selections.rows) {
      const set = this.selections.get(row.hash) ?? new Set<number>();
      set.add(Number(row.file_index));
      this.selections.set(row.hash, set);
    }
  }

  async reset() {
    await this.state.pool.query(
      "truncate table post_transfers, acquisition_steps, sources, search_alerts, search_log, discoveries, searches, assets, requests, titles, trusted_sources, owner_channels, season_pack_selections, import_moves restart identity cascade",
    );
  }

  async control(actor: string, command: string) {
    const reply = await this.state.tx((db) => control(db, actor, command));
    await this.refresh();
    return reply;
  }

  // Tests advance simulated time by moving held rows' durable due time into the past.
  async advance(deltaMs: number) {
    await this.state.pool.query(
      "update post_transfers set next_attempt_at=next_attempt_at-($1::bigint * interval '1 millisecond') where state='held' and next_attempt_at is not null and next_attempt_at<>'infinity'",
      [BigInt(Math.max(0, Math.trunc(deltaMs)))],
    );
    await this.refresh();
  }

  async seedOwner(actor = ACTOR) {
    await this.state.pool.query(
      "insert into owner_channels(actor,channel,verified,approval_rights,verified_at) values($1,'telegram',true,true,now()) on conflict(actor) do update set verified=true,approval_rights=true,revoked_at=null",
      [actor],
    );
  }

  async seedTitle(title: Title) {
    await this.state.tx((db) => this.state.put(db, title));
  }

  async setTitle(title: Title) {
    await this.seedTitle(title);
    await this.refresh();
  }

  async seedRequest(row: {
    id: string;
    actor?: string;
    title: string;
    season?: number;
    units: number[];
    audio_preference?: string | null;
    subtitle_preference?: string | null;
  }) {
    await this.state.pool.query(
      "insert into requests(id,actor,title,season,units,audio_preference,subtitle_preference) values($1,$2,$3,$4,$5,$6,$7)",
      [
        row.id,
        row.actor ?? ACTOR,
        row.title,
        row.season ?? 1,
        row.units,
        row.audio_preference ?? null,
        row.subtitle_preference ?? null,
      ],
    );
  }

  async seedSearch(row: {
    request: string;
    phase?: string;
    attempt?: number;
    revision?: number;
    changed?: Date | string;
    expires?: Date | string;
    summary?: string;
    enabled?: boolean;
  }) {
    await this.state.pool.query(
      "insert into searches(request,phase,attempt,revision,changed,expires,summary,enabled) values($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        row.request,
        row.phase ?? "review",
        row.attempt ?? 1,
        row.revision ?? SEARCH_REVISION,
        row.changed ?? new Date(),
        row.expires ?? new Date(Date.now() + 86_400_000),
        row.summary ?? "Review source",
        row.enabled ?? true,
      ],
    );
  }

  async seedAsset(row: {
    id: string;
    title: string;
    season?: number;
    unit?: number;
    state?: string;
    hash?: string | null;
  }) {
    await this.state.pool.query(
      "insert into assets(id,title,season,unit,state,hash) values($1,$2,$3,$4,$5,$6)",
      [
        row.id,
        row.title,
        row.season ?? 1,
        row.unit ?? 1,
        row.state ?? "needs_source",
        row.hash ?? null,
      ],
    );
  }

  async seedDiscovery(row: {
    request: string;
    key: string;
    release: JsonObject;
    decision: JsonObject;
    attempt?: number;
    rejected?: boolean;
    accepted?: boolean;
    pack?: boolean;
    priority?: number;
    reject_source?: string | null;
  }) {
    await this.state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source,accepted,pack,priority) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        row.request,
        row.key,
        row.release,
        row.decision,
        row.attempt ?? 1,
        row.rejected ?? false,
        row.reject_source ?? null,
        row.accepted ?? true,
        row.pack ?? false,
        row.priority ?? 0,
      ],
    );
  }

  async seedStep(row: {
    asset: string;
    request: string;
    key: string;
    state?: string;
    progress?: number;
    revision?: number;
    error?: string | null;
    changed?: Date | string;
    progress_at?: Date | string;
    failures?: number;
  }) {
    await this.state.pool.query(
      "insert into acquisition_steps(asset,request,key,state,progress,revision,error,changed,progress_at,failures) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        row.asset,
        row.request,
        row.key,
        row.state ?? STAGING.staged,
        row.progress ?? MOVIE.length,
        row.revision ?? SEARCH_REVISION,
        row.error ?? null,
        row.changed ?? new Date(),
        row.progress_at ?? new Date(),
        row.failures ?? 0,
      ],
    );
  }

  async seedPost(row: {
    asset: string;
    request: string;
    key: string;
    revision?: number;
    state?: string;
    path?: string | null;
    file_index?: number | null;
    bytes?: number | null;
    hash?: string | null;
    evidence?: JsonObject | null;
    error?: string | null;
    attempts?: number;
    changed?: Date | string;
    measured_at?: Date | string | null;
    handed_at?: Date | string | null;
    next_attempt_at?: Date | string | null;
    subtitle_probe?: string | null;
  }) {
    await this.state.pool.query(
      "insert into post_transfers(asset,request,key,revision,state,path,file_index,bytes,hash,evidence,error,attempts,changed,measured_at,handed_at,next_attempt_at,subtitle_probe) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
      [
        row.asset,
        row.request,
        row.key,
        row.revision ?? SEARCH_REVISION,
        row.state ?? "pending",
        row.path ?? null,
        row.file_index ?? null,
        row.bytes ?? null,
        row.hash ?? null,
        row.evidence ?? null,
        row.error ?? null,
        row.attempts ?? 0,
        row.changed ?? new Date(),
        row.measured_at ?? null,
        row.handed_at ?? null,
        row.next_attempt_at ?? null,
        row.subtitle_probe ?? null,
      ],
    );
  }

  async seedSource(row: {
    asset: string;
    hash: string;
    source_name: string;
    size_bytes: string | number;
    evidence: unknown;
    volume_number?: number | null;
    edition_id?: string | null;
  }) {
    await this.state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,$3,$4,$5,$6,$7)",
      [
        row.asset,
        row.hash,
        row.source_name,
        row.size_bytes,
        row.evidence,
        row.volume_number ?? null,
        row.edition_id ?? null,
      ],
    );
  }

  async setSearch(
    request: string,
    patch: {
      phase?: string;
      enabled?: boolean;
      attempt?: number;
      revision?: number;
      summary?: string;
      changed?: Date | string;
    },
  ) {
    const allowed = new Set(["phase", "enabled", "attempt", "revision", "summary", "changed"]);
    const entries = Object.entries(patch).filter(
      ([key, value]) => allowed.has(key) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([key], index) => `${key}=$${index + 2}`).join(",");
    await this.state.pool.query(`update searches set ${sets} where request=$1`, [
      request,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async bumpSearchRevision(request: string) {
    await this.state.pool.query(
      "update searches set revision=revision+1 where request=$1",
      [request],
    );
    await this.refresh();
  }

  async dueSearch(request: string) {
    await this.state.pool.query("update searches set due=now() where request=$1", [request]);
    await this.refresh();
  }

  async setRequest(
    request: string,
    patch: { audio_preference?: string | null; subtitle_preference?: string | null },
  ) {
    const allowed = new Set(["audio_preference", "subtitle_preference"]);
    const entries = Object.entries(patch).filter(
      ([key, value]) => allowed.has(key) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([key], index) => `${key}=$${index + 2}`).join(",");
    await this.state.pool.query(`update requests set ${sets} where id=$1`, [
      request,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async setDiscovery(
    request: string,
    key: string,
    patch: {
      accepted?: boolean;
      pack?: boolean;
      rejected?: boolean;
      reject_source?: string | null;
      attempt?: number;
    },
  ) {
    const allowed = new Set(["accepted", "pack", "rejected", "reject_source", "attempt"]);
    const entries = Object.entries(patch).filter(
      ([field, value]) => allowed.has(field) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([field], index) => `${field}=$${index + 3}`).join(",");
    await this.state.pool.query(
      `update discoveries set ${sets} where request=$1 and key=$2`,
      [request, key, ...entries.map(([, value]) => value)],
    );
    await this.refresh();
  }

  async patchRelease(request: string, key: string, changes: Record<string, unknown>) {
    const current = (
      await this.state.pool.query(
        "select release from discoveries where request=$1 and key=$2",
        [request, key],
      )
    ).rows[0];
    if (!current) throw Error("DISCOVERY_MISSING");
    const release = { ...(current.release as JsonObject) };
    for (const [field, value] of Object.entries(changes)) {
      if (value === undefined) delete release[field];
      else release[field] = value;
    }
    await this.state.pool.query(
      "update discoveries set release=$3 where request=$1 and key=$2",
      [request, key, release],
    );
    await this.refresh();
  }

  async setAsset(id: string, patch: { state?: string; hash?: string | null }) {
    const allowed = new Set(["state", "hash"]);
    const entries = Object.entries(patch).filter(
      ([field, value]) => allowed.has(field) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([field], index) => `${field}=$${index + 2}`).join(",");
    await this.state.pool.query(`update assets set ${sets} where id=$1`, [
      id,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async deleteAsset(id: string) {
    await this.state.pool.query("delete from assets where id=$1", [id]);
    await this.refresh();
  }

  async setStep(
    asset: string,
    patch: {
      state?: string;
      progress?: number;
      revision?: number;
      error?: string | null;
      changed?: Date | string;
    },
  ) {
    const allowed = new Set(["state", "progress", "revision", "error", "changed"]);
    const entries = Object.entries(patch).filter(
      ([field, value]) => allowed.has(field) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([field], index) => `${field}=$${index + 2}`).join(",");
    await this.state.pool.query(`update acquisition_steps set ${sets} where asset=$1`, [
      asset,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async deleteStep(asset: string) {
    await this.state.pool.query("delete from acquisition_steps where asset=$1", [asset]);
    await this.refresh();
  }

  async setPost(
    asset: string,
    patch: {
      state?: string;
      handed_at?: Date | string | null;
      error?: string | null;
      hash?: string | null;
      evidence?: JsonObject | null;
      revision?: number;
      attempts?: number;
      next_attempt_at?: Date | string | null;
      changed?: Date | string;
      path?: string | null;
      file_index?: number | null;
      bytes?: number | null;
      measured_at?: Date | string | null;
      subtitle_probe?: string | null;
    },
  ) {
    const allowed = new Set([
      "state",
      "handed_at",
      "error",
      "hash",
      "evidence",
      "revision",
      "attempts",
      "next_attempt_at",
      "changed",
      "path",
      "file_index",
      "bytes",
      "measured_at",
      "subtitle_probe",
    ]);
    const entries = Object.entries(patch).filter(
      ([field, value]) => allowed.has(field) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([field], index) => `${field}=$${index + 2}`).join(",");
    await this.state.pool.query(`update post_transfers set ${sets} where asset=$1`, [
      asset,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async clearPost() {
    await this.state.pool.query("delete from post_transfers");
    await this.refresh();
  }

  async clearSources() {
    await this.state.pool.query("delete from sources");
    await this.refresh();
  }

  async setSource(asset: string, patch: { hash?: string; evidence?: unknown }) {
    const allowed = new Set(["hash", "evidence"]);
    const entries = Object.entries(patch).filter(
      ([field, value]) => allowed.has(field) && value !== undefined,
    );
    if (!entries.length) return;
    const sets = entries.map(([field], index) => `${field}=$${index + 2}`).join(",");
    await this.state.pool.query(`update sources set ${sets} where asset=$1`, [
      asset,
      ...entries.map(([, value]) => value),
    ]);
    await this.refresh();
  }

  async trust(key: string) {
    const [actor, kind, identity] = key.split("|");
    await this.state.pool.query(
      "insert into trusted_sources values($1,$2,$3) on conflict do nothing",
      [actor, kind, identity],
    );
    await this.refresh();
  }

  async clearTrusted() {
    await this.state.pool.query("delete from trusted_sources");
    await this.refresh();
  }

  async rowIdentity(table: "post_transfers" | "acquisition_steps" | "assets", asset: string) {
    const result = await this.state.pool.query(
      `select xmin::text as xmin from ${table} where ${table === "assets" ? "id" : "asset"}=$1`,
      [asset],
    );
    return result.rows[0]?.xmin as string | undefined;
  }
}

type StorageEnv = ReturnType<typeof fakeStorage>;
type QbEnv = ReturnType<typeof fakeQb>;

function wrappedPost(state: State, db: FixtureDb, storage: Storage, qb: QBittorrent) {
  const real = new PostTransfer(state, storage, qb);
  const wrapper = {
    reconcile: async () => {
      const count = await real.reconcile();
      await db.refresh();
      return count;
    },
  } as unknown as PostTransfer;
  return { post: wrapper, postReal: real };
}

function wrappedStaging(state: State, db: FixtureDb, storage: Storage, qb: QBittorrent) {
  const real = new Staging(state, storage, qb);
  const wrapper = {
    reconcile: async () => {
      const count = await real.reconcile();
      await db.refresh();
      return count;
    },
  } as unknown as Staging;
  return { staging: wrapper, stagingReal: real };
}

function runtimeEnvironment(
  t: test.TestContext,
  state: State,
  db: FixtureDb,
  files: Map<string, Buffer>,
  options: {
    qbFiles?: StageFile[];
    qbState?: string;
    qbPresent?: boolean;
    offline?: boolean;
    probe?: () => unknown;
    audioLanguage?: string;
  } = {},
) {
  const runtimeEnv = runtime(t, {
    files,
    report: options.probe,
    audioLanguage: options.audioLanguage,
  });
  const storageEnv = fakeStorage(files);
  if (options.offline) storageEnv.setOffline(true);
  const qbEnv = fakeQb();
  qbEnv.set(
    options.qbFiles ?? [videoFile(), subtitleFile()],
    options.qbState ?? "stoppedDL",
    options.qbPresent ?? true,
  );
  const { post, postReal } = wrappedPost(state, db, storageEnv.storage, qbEnv.qb);
  const { staging, stagingReal } = wrappedStaging(state, db, storageEnv.storage, qbEnv.qb);
  return {
    runtime: runtimeEnv,
    storage: storageEnv,
    qb: qbEnv,
    staging,
    stagingReal,
    post,
    postReal,
  };
}

async function runFreshPost(env: {
  state: State;
  db: FixtureDb;
  storage: StorageEnv;
  qb: QbEnv;
}) {
  const count = await new PostTransfer(env.state, env.storage.storage, env.qb.qb).reconcile();
  await env.db.refresh();
  return count;
}

async function runFreshStaging(env: {
  state: State;
  db: FixtureDb;
  storage: StorageEnv;
  qb: QbEnv;
}) {
  const count = await new Staging(env.state, env.storage.storage, env.qb.qb).reconcile();
  await env.db.refresh();
  return count;
}


function fakeQb() {
  let present = false;
  let state = "metaDL";
  let files: StageFile[] = [];
  let pendingStart = false;
  let forgetError: Error | null = null;
  const calls: string[] = [];
  const forgetCalls: string[] = [];
  const qb = {
    managed: async () => {
      calls.push("managed");
      if (!present) throw Error("TORRENT_MISSING");
      return { t: { state }, files: structuredClone(files) };
    },
    forget: async (_storage: unknown, hash: string) => {
      calls.push("forget");
      forgetCalls.push(hash);
      if (!present) throw Error("TORRENT_MISSING");
      if (forgetError) throw forgetError;
      present = false;
    },
    stage: async () => {
      calls.push("stage");
      present = true;
      state = "metaDL";
      files = [];
    },
    start: async (_storage: unknown, _hash: string, wanted: number[]) => {
      calls.push("start");
      files = files.map((file) => ({ ...file, priority: wanted.includes(file.index) ? 1 : 0 }));
      if (pendingStart) {
        state = "checkingResumeData";
        return "pending";
      }
      state = "downloading";
      return "started";
    },
    stop: async () => {
      calls.push("stop");
      if (!present) throw Error("TORRENT_MISSING");
      state = "stoppedDL";
    },
  } as unknown as QBittorrent;
  return {
    qb,
    calls,
    forgetCalls,
    get state() {
      return state;
    },
    get files() {
      return files;
    },
    get present() {
      return present;
    },
    set(filesNext: StageFile[], stateNext = "stoppedDL", presentNext = true) {
      present = presentNext;
      state = stateNext;
      files = structuredClone(filesNext);
    },
    setStartPending(value: boolean) {
      pendingStart = value;
    },
    setForgetError(value: Error | null) {
      forgetError = value;
    },
  };
}

const videoFile = (overrides: Partial<StageFile> = {}): StageFile => ({
  name: STAGED,
  index: 0,
  priority: 1,
  progress: 1,
  size: MOVIE.length,
  ...overrides,
});
const subtitleFile = (overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/en.srt",
  index: 1,
  priority: 0,
  progress: 0,
  size: 50,
  ...overrides,
});

type RuntimeOptions = {
  files: Map<string, Buffer>;
  report?: () => unknown;
  audioLanguage?: string;
};

function runtime(t: test.TestContext, options: RuntimeOptions) {
  const inspectCalls: { file: string; tracks: unknown[] }[] = [];
  const reads = { calls: 0, bytes: 0 };
  const restoreReaddir = replaceProperty(fspModule, "readdir", (async (path: unknown) => {
    const prefix = String(path).replace(/[\\/]+$/, "") + "/";
    return [...options.files.keys()]
      .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map((key) => ({
        name: key.slice(prefix.length),
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      }));
  }) as unknown as typeof fspModule.readdir);
  const restoreRead = replaceProperty(fspModule, "readFile", (async (
    path: unknown,
    encoding?: unknown,
  ) => {
    const data = options.files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const enc =
      typeof encoding === "string" ? encoding : (encoding as { encoding?: BufferEncoding })?.encoding;
    return enc ? data.toString(enc as BufferEncoding) : Buffer.from(data);
  }) as typeof fspModule.readFile);
  const restoreLstat = replaceProperty(fspModule, "lstat", (async (path: unknown) => {
    const key = String(path);
    const data = options.files.get(key) ?? options.files.get(key.replaceAll("\\", "/"));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const mtimeMs = data.reduce((acc, byte) => (acc * 31 + byte) >>> 0, 7);
    return {
      isFile: () => true,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      nlink: 1,
      size: data.length,
      dev: 1,
      ino: 1,
      birthtimeMs: 1,
      mtimeMs,
    };
  }) as unknown as typeof fspModule.lstat);
  const restoreStream = replaceProperty(fsModule, "createReadStream", ((path: unknown) => {
    const data = options.files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from(
      (async function* () {
        reads.calls++;
        reads.bytes += data.length;
        yield Buffer.from(data);
      })(),
    );
  }) as unknown as typeof fsModule.createReadStream);
  const defaultReport = () => ({
    action: "preserve",
    profile: "none",
    duration: 60,
    width: 1920,
    height: 1080,
    codec: "h264",
    pq: false,
    audio: [{ language: options.audioLanguage ?? "eng", codec: "aac", delivery: "no verified Atmos" }],
    embedded: [{ language: "eng", forced: false, codec: "subrip" }],
    subtitles: { ready: false },
    mediaInfo: ["AVC", "AAC"],
    mkvTracks: 3,
    ready: false,
  });
  const restoreInspect = replaceProperty(videoModule, "inspectVideo", (async (
    file: string,
    tracks: unknown[],
  ) => {
    inspectCalls.push({ file, tracks: structuredClone(tracks) });
    const report = structuredClone({
      ...defaultReport(),
      ...((options.report?.() ?? {}) as Record<string, unknown>),
    });
    report.ready = tracks.length === 2;
    return report;
  }) as unknown as typeof videoModule.inspectVideo);
  t.after(() => {
    restoreInspect();
    restoreStream();
    restoreLstat();
    restoreReaddir();
    restoreRead();
  });
  return {
    inspectCalls,
    reads,
    restoreInspect,
    restoreStream,
    restoreLstat,
    restoreReaddir,
    restoreRead,
  };
}

function fakeStorage(files: Map<string, Buffer>) {
  let offline = false;
  let moveOnPublish = false;
  let onCopy: ((dest: string) => void | Promise<void>) | undefined;
  const copies: { name: string; source: string; hash: string; bytes: number }[] = [];
  const intakes: string[] = [];
  const verifyCalls: number[] = [];
  const storage = {
    verify: async () => {
      verifyCalls.push(1);
      if (offline) throw Error("VOLUME_OFFLINE");
      return { free: 100 * 2 ** 30, total: 200 * 2 ** 30 };
    },
    dir: async (parts: string[]) => {
      if (offline) throw Error("VOLUME_OFFLINE");
      for (const part of parts) {
        if (!part || part === "." || part === ".." || /[\\/:*?"<>|]/.test(part))
          throw Error("UNSAFE_PATH");
      }
      return ["virtual", ...parts].join("/");
    },
    staged: async (parts: string[], name: string) => {
      if (offline) throw Error("VOLUME_OFFLINE");
      await storage.verify();
      const path = ["virtual", ...parts, name].join("/");
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
    intake: async (name: string) => {
      if (offline) throw Error("VOLUME_OFFLINE");
      await storage.verify();
      intakes.push(name);
      const path = ["virtual", "Downloads", "Complete", name].join("/");
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
    publishLarge: async (
      parts: string[],
      name: string,
      source: string,
      bytes: number,
      hash: string,
      subfolder?: string[],
    ) => {
      if (offline) throw Error("VOLUME_OFFLINE");
      await storage.verify();
      const target = ["virtual", ...parts, name].join("/");
      const existing = files.get(target);
      const valid = () => {
        if (!existing) return false;
        if (existing.length !== bytes || digest(existing) !== hash) throw Error("CONFLICT");
        return true;
      };
      if (valid()) return target;
      const from = subfolder
        ? ["virtual", "Downloads", "Incomplete", ...subfolder, source].join("/")
        : ["virtual", "Downloads", "Complete", source].join("/");
      const data = files.get(from);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      if (data.length !== bytes) throw Error("CHECKSUM");
      await onCopy?.(target);
      if (digest(data) !== hash) throw Error("CHECKSUM");
      copies.push({ name, source: from, hash, bytes });
      files.set(target, Buffer.from(data));
      if (moveOnPublish) files.delete(from);
      return target;
    },
  } as unknown as Storage;
  return {
    storage,
    copies,
    intakes,
    verifyCalls,
    setOffline(value: boolean) {
      offline = value;
    },
    setMoveOnPublish(value: boolean) {
      moveOnPublish = value;
    },
    setOnCopy(fn: ((dest: string) => void | Promise<void>) | undefined) {
      onCopy = fn;
    },
  };
}

function addSubtitles(
  files: Map<string, Buffer>,
  options: { name?: string; sidecarHash?: string; en?: string; es?: string; spanish?: boolean } = {},
) {
  const en = Buffer.from(options.en ?? EN_SRT);
  const es = Buffer.from(options.es ?? ES_SRT);
  const complete = ["virtual", "Downloads", "Complete"];
  files.set([...complete, "en.srt"].join("/"), en);
  const tracks = [
    {
      name: "en.srt",
      hash: digest(en),
      language: "en",
      full: true,
      forced: false,
      verifiedDriftMs: 0,
    },
  ];
  if (options.spanish !== false) {
    files.set([...complete, "es-419.srt"].join("/"), es);
    tracks.push({
      name: "es-419.srt",
      hash: digest(es),
      language: "es-MX",
      full: true,
      forced: false,
      verifiedDriftMs: 0,
    });
  }
  const sidecar = {
    verifiedFor: options.sidecarHash ?? MOVIE_HASH,
    tracks,
  };
  files.set(
    [...complete, (options.name ?? MOVIE_HASH) + ".json"].join("/"),
    Buffer.from(JSON.stringify(sidecar)),
  );
  return sidecar;
}


async function fixture(
  t: test.TestContext,
  state: State,
  options: {
    authorized?: boolean;
    enabled?: boolean;
    accepted?: boolean;
    releaseName?: string;
    subtitles?: boolean;
    probe?: () => unknown;
    stagedBytes?: Buffer;
    qbFiles?: StageFile[];
    stepState?: string;
    offline?: boolean;
    existingFiles?: Map<string, Buffer>;
    audioLanguage?: string;
  } = {},
) {
  const db = new FixtureDb(state);
  await db.reset();
  const files = options.existingFiles ?? new Map<string, Buffer>();
  const movie = options.stagedBytes ?? MOVIE;
  files.set(INCOMPLETE, movie);
  if (options.subtitles !== false) addSubtitles(files);
  const title: Title = {
    id: TITLE,
    name: "Synthetic Feature",
    year: 2021,
    kind: "movie",
    aliases: [],
  };
  const release: JsonObject = {
    provider: "prowlarr",
    ref: "1:hash",
    name: options.releaseName ?? "Synthetic Feature 2021 1080p",
    origin: "1337x",
    infoHash: HASH,
    bytes: MOVIE.length,
    seeds: 5,
    issuer: "SyntheticSource",
    grant: "f".repeat(64),
  };
  const enabled = options.authorized === false ? false : options.enabled !== false;
  const accepted = options.authorized === false ? false : options.accepted !== false;
  const stepState = options.stepState ?? STAGING.staged;
  await db.seedTitle(title);
  await db.seedOwner(ACTOR);
  await db.seedRequest({
    id: REQ,
    actor: ACTOR,
    title: TITLE,
    season: 1,
    units: [1],
  });
  await db.seedSearch({
    request: REQ,
    phase: "review",
    attempt: 1,
    revision: SEARCH_REVISION,
    changed: new Date(),
    expires: new Date(Date.now() + 86_400_000),
    summary: "Review source",
    enabled,
  });
  await db.seedAsset({
    id: ASSET,
    title: TITLE,
    season: 1,
    unit: 1,
    state: "needs_source",
    hash: null,
  });
  await db.seedDiscovery({
    request: REQ,
    key: KEY,
    release,
    decision: { key: KEY, outcome: "review", reasons: ["needs authorized file manifest"] },
    attempt: 1,
    rejected: false,
    accepted,
    pack: false,
    priority: 0,
  });
  await db.seedStep({
    asset: ASSET,
    request: REQ,
    key: KEY,
    state: stepState,
    progress: stepState === STAGING.preparing ? 0 : MOVIE.length,
    revision: SEARCH_REVISION,
    error: null,
    changed: new Date(),
    progress_at: new Date(),
    failures: 0,
  });
  await db.refresh();
  const env = runtimeEnvironment(t, state, db, files, options);
  return { db, state, files, ...env };
}


test("pure quality evidence compares release claims with measured video metadata", () => {
  const technical = summarizeVideo({
    action: "preserve",
    profile: "none",
    duration: 120,
    width: 1920,
    height: 800,
    codec: "hevc",
    pq: false,
    audio: [{ language: "eng", codec: "eac3", delivery: "native Atmos candidate" }],
    embedded: [{ language: "eng", forced: false, codec: "subrip" }],
    mediaInfo: ["HEVC"],
    mkvTracks: 2,
  });
  assert.deepEqual(claimedVideoWidth("Synthetic Feature 2021 1080p"), {
    height: 1080,
    minWidth: 1920,
  });
  assert.equal(claimedVideoWidth("Synthetic Feature 2021 4K Restoration"), null);
  assert.equal(assessQuality("Synthetic Feature 2021 1080p", technical).ok, true);
  const mismatch = assessQuality("Synthetic Feature 2021 2160p", technical);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "QUALITY_REVIEW");
  assert.match(mismatch.detail ?? "", /claims 2160p/);
  const missing = assessQuality("Synthetic Feature 2021 1080p", summarizeVideo({}));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "QUALITY_REVIEW");
  const dv = assessQuality("Synthetic Feature 2021 1080p", {
    ...technical,
    action: "review enhancement-layer loss",
  });
  assert.equal(dv.ok, false);
  assert.equal(dv.code, "DV_REVIEW");
});

test("season pack Episode NN leaf naming matches release season and requested unit", () => {
  const title: Title = { id: TITLE, name: "Frieren", year: 2023, kind: "tv", aliases: [] };
  const post = new PostTransfer({} as State, {} as Storage, {} as QBittorrent);
  const identity = (
    releaseName: string,
    leaf: string,
    season = 1,
    unit = 1,
    titleData: Title = title,
  ) =>
    (
      post as unknown as {
        identityIssue(
          row: {
            asset_title: string;
            title_id: string;
            asset_season: number;
            season: number;
            units: number[];
            unit: number;
            title_data: Title;
          },
          selection: { path: string; releaseName: string },
        ): string | undefined;
      }
    ).identityIssue(
      {
        asset_title: TITLE,
        title_id: TITLE,
        asset_season: season,
        season,
        units: [unit],
        unit,
        title_data: titleData,
      },
      { path: `Season ${String(season).padStart(2, "0")}/${leaf}`, releaseName },
    );
  const seasonOne = "Frieren Beyond Journey's End Season 01 S01 1080p";
  assert.equal(identity(seasonOne, "Frieren.Episode.01.1080p.mkv"), undefined);
  assert.equal(identity(seasonOne, "Frieren.Ep.01.1080p.mkv"), undefined);
  assert.equal(identity(seasonOne, "Frieren.E.01.1080p.mkv"), undefined);
  assert.equal(
    identity(seasonOne, "Frieren.Episode.02.1080p.mkv"),
    "release episode does not match the requested episode",
  );
  assert.equal(
    identity("Frieren Beyond Journey's End Season 02 S02 1080p", "Frieren.Episode.01.1080p.mkv"),
    "release season does not match the requested season",
  );
  assert.equal(
    identity("Frieren S01E01 1080p", "Frieren.S01E01.1080p.mkv"),
    undefined,
  );
  assert.equal(
    identity("Frieren S02E01 1080p", "Frieren.S01E01.1080p.mkv"),
    "release season does not match the requested season",
  );
  assert.equal(
    identity("Frieren S01E02 1080p", "Frieren.S01E01.1080p.mkv"),
    "release episode does not match the requested episode",
  );
  assert.equal(
    identity("Frieren - 01 1080p", "Frieren - 01.mkv", 1, 1, {
      ...title,
      kind: "anime",
    }),
    undefined,
  );
  assert.equal(
    identity("Another Show Season 01 S01 1080p", "Another.Show.Episode.01.mkv"),
    "release title does not match the catalog title",
  );
  assert.equal(
    identity("Frieren Beyond Journey's End Season 01 S01 1080p", "Frieren.Episode.01.mkv", 1, 1, {
      ...title,
      kind: "movie",
    }),
    "release year is missing",
  );
  assert.equal(
    identity("Frieren 2024 1080p", "Frieren.mkv", 1, 1, { ...title, kind: "movie" }),
    "release year does not match the catalog year",
  );
});

test("real staging reaches prestaged then autonomous post-transfer measures evidence and binds verified ingestion", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { stepState: STAGING.preparing });
  const { db, files, storage: storageEnv, qb: qbEnv, staging, post } = env;
  qbEnv.set([], "metaDL", false);

  await staging.reconcile();
  qbEnv.set([videoFile({ progress: 0, priority: 1 }), subtitleFile()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  qbEnv.set([videoFile({ progress: 1, priority: 1 }), subtitleFile()], "downloading");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.staged);
  assert.equal(db.steps.get(ASSET)!.progress, MOVIE.length);
  assert.equal(db.post.size, 0);

  await post.reconcile();
  const row = db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(row.bytes, MOVIE.length);
  assert.equal(row.path, STAGED);
  assert.equal(row.file_index, 0);
  assert.equal(row.handed_at !== null, true);
  const evidence = row.evidence as Record<string, unknown>;
  assert.equal(evidence.sha256, MOVIE_HASH);
  assert.equal(evidence.bytes, MOVIE.length);
  assert.equal((evidence.selection as Record<string, unknown>).path, STAGED);
  assert.equal((evidence.technical as Record<string, unknown>).width, 1920);
  assert.equal((evidence.technical as Record<string, unknown>).codec, "h264");
  assert.equal((evidence.quality as Record<string, unknown>).ok, true);
  assert.equal((evidence.identity as Record<string, unknown>).ok, true);
  assert.equal((evidence.subtitle as Record<string, unknown>).status, "verified");
  assert.equal(db.assets.get(ASSET)!.state, "queued");
  assert.equal(db.sources.length, 1);
  assert.equal(db.sources[0].asset, ASSET);
  assert.equal(db.sources[0].hash, MOVIE_HASH);
  assert.equal(db.sources[0].source_name, MOVIE_HASH + ".mkv");
  assert.equal(db.steps.get(ASSET)!.state, "bound");
  assert.ok(files.has("virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv"));
  assert.equal(storageEnv.copies.length, 1);
  assert.equal(storageEnv.copies[0].source, INCOMPLETE);
  // The staged original is preserved.
  assert.deepEqual(files.get(INCOMPLETE), MOVIE);

  const copies = storageEnv.copies.length;
  const verifyBefore = storageEnv.verifyCalls.length;
  assert.equal(await post.reconcile(), 0);
  assert.equal(db.sources.length, 1);
  assert.equal(storageEnv.copies.length, copies);
  assert.equal(storageEnv.verifyCalls.length, verifyBefore);
  assert.equal(db.post.get(ASSET)!.state, "handed");
  });
});

test("missing rights holds without implicit trust and repeated stage confirmation repairs without retransfer", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { authorized: false });
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "RIGHTS_REVIEW");
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(row.bytes, MOVIE.length);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(env.db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  assert.equal(env.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.storage.copies.length, 0);
  assert.equal(env.runtime.inspectCalls.length, 0);

  // A recognized issuer is not trusted by name alone.
  env.runtime.inspectCalls.length = 0;
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.error, "RIGHTS_REVIEW");
  assert.equal(env.db.trusted.size, 0);

  const repaired = await env.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(repaired, /Pre-verification staging authorized once/);
  assert.match(
    repaired,
    /No standing trust, other source, pack, subtitle, checksum, identity or quality bypass/,
  );
  assert.equal(env.db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  assert.equal(env.db.discoveries.get(REQ + "|" + KEY)!.pack, false);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(env.db.searches.get(REQ)!.enabled, false);
  assert.equal(env.db.searches.get(REQ)!.revision, SEARCH_REVISION);
  assert.equal(env.db.steps.get(ASSET)!.state, STAGING.staged);
  assert.equal(env.db.steps.get(ASSET)!.progress, MOVIE.length);
  const journalCount = env.db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length;
  assert.equal(journalCount, 1);
  const replay = await env.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(replay, /already authorized/);
  assert.equal(env.db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length, journalCount);
  assert.equal(env.db.steps.get(ASSET)!.state, STAGING.staged);

  const callsBefore = env.qb.calls.filter((call) => call === "managed").length;
  const streams = env.runtime.inspectCalls.length;
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.runtime.inspectCalls.length, streams + 3);
  assert.equal(env.qb.calls.filter((call) => call === "managed").length, callsBefore + 2);
  assert.equal(
    env.qb.calls.some((call) => call === "stage" || call === "start"),
    false,
  );
  assert.equal(env.storage.copies.length, 1);
  assert.equal(env.storage.copies[0].source, INCOMPLETE);
  assert.equal(env.storage.copies[0].hash, MOVIE_HASH);
  });
});

test("single explicit stage confirmation carries the exact movie through staging, post-transfer, bind and publication", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { authorized: false });
  await env.db.deleteStep(ASSET);
  await env.db.clearPost();
  const discovery = env.db.discoveries.get(REQ + "|" + KEY)!;
  await env.db.patchRelease(REQ, KEY, { grant: undefined });
  env.qb.set(
    [videoFile({ progress: 0, priority: 1 }), subtitleFile({ progress: 0, priority: 0 })],
    "stoppedDL",
  );
  const reply = await env.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(reply, /Pre-verification staging authorized once/);
  assert.match(
    reply,
    /No standing trust, other source, pack, subtitle, checksum, identity or quality bypass/,
  );
  assert.equal(env.db.steps.get(ASSET)!.state, STAGING.preparing);
  assert.equal(env.db.steps.get(ASSET)!.revision, SEARCH_REVISION);
  assert.equal(env.db.steps.get(ASSET)!.key, KEY);
  assert.equal(discovery.accepted, true);
  assert.equal(discovery.pack, false);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(env.db.searches.get(REQ)!.enabled, false);
  assert.equal(env.db.searches.get(REQ)!.revision, SEARCH_REVISION);
  assert.equal(env.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(env.db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length, 1);

  await env.staging.reconcile();
  assert.equal(env.db.steps.get(ASSET)!.state, STAGING.downloading);
  env.qb.set(
    [videoFile({ progress: 1, priority: 1 }), subtitleFile({ progress: 0, priority: 0 })],
    "downloading",
  );
  await env.staging.reconcile();
  assert.equal(env.db.steps.get(ASSET)!.state, STAGING.staged);
  assert.equal(env.db.steps.get(ASSET)!.progress, MOVIE.length);
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.storage.copies.length, 0);

  await env.post.reconcile();
  const row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");
  assert.equal(env.db.steps.get(ASSET)!.state, "bound");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.db.sources[0].hash, MOVIE_HASH);
  assert.equal(env.storage.copies.length, 1);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(discovery.pack, false);
  assert.equal(env.db.searches.get(REQ)!.enabled, false);
  assert.equal(
    env.db.logs.some((entry) => /APPROV|TRUST|ACQUIRE/.test(entry.code)),
    false,
  );
  });
});

test("stage authorization denies changed hash, revision, identity and pack without bypass", async (t) => {
  await withSchema(async (state) => {
  const changed = await fixture(t, state, { authorized: false });
  await changed.post.reconcile();
  const stale = changed.db.post.get(ASSET)!;
  assert.equal(stale.error, "RIGHTS_REVIEW");
  assert.equal(stale.hash, MOVIE_HASH);
  await changed.db.patchRelease(REQ, KEY, { infoHash: "d".repeat(40) });
  const denied = await changed.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(denied, /Staged evidence belongs to another release/);
  assert.equal(changed.db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  assert.equal(changed.db.trusted.size, 0);
  await changed.db.advance(60_000);
  await changed.post.reconcile();
  assert.equal(changed.db.post.get(ASSET)!.error, "SELECTION_REVIEW");
  assert.equal(changed.db.sources.length, 0);
  assert.equal(changed.storage.copies.length, 0);
  await changed.db.patchRelease(REQ, KEY, { infoHash: HASH });
  const restored = await changed.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(restored, /Pre-verification staging authorized once/);
  assert.equal(changed.db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  await changed.post.reconcile();
  assert.equal(changed.db.post.get(ASSET)!.state, "handed");
  assert.equal(changed.db.sources.length, 1);
  assert.equal(changed.storage.copies.length, 1);

  const approved = await fixture(t, state, { authorized: false });
  await approved.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  const approvedRevision = approved.db.searches.get(REQ)!.revision;
  assert.match(await approved.db.control(ACTOR, `/approve ${SHORT} ${KEY_SHORT}`), /Approved/);
  assert.equal(approved.db.searches.get(REQ)!.revision, approvedRevision + 1);
  await approved.post.reconcile();
  assert.equal(approved.db.post.get(ASSET)!.state, "handed");
  assert.equal(approved.db.post.get(ASSET)!.error, null);
  assert.equal(approved.db.post.get(ASSET)!.revision, approvedRevision + 1);
  assert.equal(approved.db.steps.get(ASSET)!.state, "bound");
  assert.equal(approved.db.steps.get(ASSET)!.key, KEY);
  assert.equal(approved.db.steps.get(ASSET)!.revision, approvedRevision + 1);
  assert.equal(approved.db.sources.length, 1);
  assert.equal(approved.storage.copies.length, 1);

  const retried = await fixture(t, state, { authorized: false });
  await retried.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  const retryRevision = retried.db.searches.get(REQ)!.revision;
  assert.match(await retried.db.control(ACTOR, `/retry ${SHORT}`), /Search queued again/);
  assert.equal(retried.db.searches.get(REQ)!.revision, retryRevision + 1);
  await retried.post.reconcile();
  assert.equal(retried.db.post.get(ASSET)!.state, "stopped");
  assert.equal(retried.db.post.get(ASSET)!.error, "SEARCH_CHANGED");
  assert.equal(retried.db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(retried.db.steps.get(ASSET)!.error, "SEARCH_CHANGED");
  assert.equal(retried.db.sources.length, 0);
  assert.equal(retried.storage.copies.length, 0);

  const refreshed = await fixture(t, state, {
    authorized: false,
    subtitles: false,
    probe: () => ({ width: 1280, height: 720 }),
  });
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  await refreshed.db.trust(ACTOR + "|movie|prowlarr/SyntheticSource");
  await refreshed.db.setSearch(REQ, { enabled: true });
  await refreshed.db.setSearch(REQ, { phase: "transferring" });
  await refreshed.db.setSearch(REQ, { revision: SEARCH_REVISION + 1 });
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.state, "held");
  assert.equal(refreshed.db.post.get(ASSET)!.error, "QUALITY_REVIEW");
  assert.equal(refreshed.db.steps.get(ASSET)!.revision, SEARCH_REVISION + 1);
  assert.equal(refreshed.db.post.get(ASSET)!.revision, SEARCH_REVISION + 1);
  assert.equal(refreshed.db.sources.length, 0);
  await refreshed.db.clearTrusted();
  await refreshed.db.setDiscovery(REQ, KEY, { accepted: false });
  await refreshed.db.setSearch(REQ, { revision: SEARCH_REVISION + 2 });
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.state, "held");
  assert.equal(refreshed.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(refreshed.db.steps.get(ASSET)!.revision, SEARCH_REVISION + 2);
  assert.equal(refreshed.db.post.get(ASSET)!.revision, SEARCH_REVISION + 2);
  assert.equal(refreshed.db.sources.length, 0);
  assert.equal(refreshed.storage.copies.length, 0);

  const identity = await fixture(t, state, {
    authorized: false,
    releaseName: "Synthetic Feature 2020 1080p",
  });
  await identity.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  await identity.post.reconcile();
  assert.equal(identity.db.post.get(ASSET)!.state, "held");
  assert.equal(identity.db.post.get(ASSET)!.error, "IDENTITY_REVIEW");
  assert.equal(identity.db.sources.length, 0);
  assert.equal(identity.storage.copies.length, 0);
  await identity.db.patchRelease(REQ, KEY, { name: "Synthetic Feature 2021 1080p" });
  await identity.db.advance(60_000);
  await identity.post.reconcile();
  assert.equal(identity.db.post.get(ASSET)!.state, "handed");
  assert.equal(identity.db.sources.length, 1);

  const pack = await fixture(t, state, { authorized: false });
  await pack.db.patchRelease(REQ, KEY, { extra: true });
  await pack.db.setDiscovery(REQ, KEY, { pack: false });
  await pack.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  await pack.post.reconcile();
  assert.equal(pack.db.post.get(ASSET)!.state, "held");
  assert.equal(pack.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(pack.db.discoveries.get(REQ + "|" + KEY)!.pack, false);
  assert.equal(pack.db.sources.length, 0);
  assert.equal(pack.storage.copies.length, 0);
  const replay = await pack.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(replay, /already authorized/);
  assert.equal(pack.db.discoveries.get(REQ + "|" + KEY)!.pack, false);
  await pack.post.reconcile();
  assert.equal(pack.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(pack.db.sources.length, 0);
  });
});

test("cancellation and revocation clear stage authorization without requiring standing trust", async (t) => {
  await withSchema(async (state) => {
  const cancelled = await fixture(t, state, { authorized: false });
  const cancelledDiscovery = cancelled.db.discoveries.get(REQ + "|" + KEY)!;
  await cancelled.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.equal(cancelledDiscovery.accepted, true);
  const cancel = await cancelled.db.control(ACTOR, `/cancel ${SHORT}`);
  assert.match(cancel, /Search cancelled/);
  assert.equal(cancelledDiscovery.accepted, false);
  assert.equal(cancelled.db.searches.get(REQ)!.phase, "cancelled");
  assert.equal(cancelled.db.steps.get(ASSET)!.state, STAGING.stopping);
  assert.equal(cancelled.db.steps.get(ASSET)!.error, "CANCELLED");
  await cancelled.staging.reconcile();
  await cancelled.post.reconcile();
  assert.equal(cancelled.db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(cancelled.db.steps.get(ASSET)!.error, "CANCELLED");
  assert.ok(
    cancelled.db.post.get(ASSET) === undefined ||
      (cancelled.db.post.get(ASSET)!.state === "stopped" &&
        cancelled.db.post.get(ASSET)!.error === "CANCELLED"),
  );
  assert.equal(cancelled.db.sources.length, 0);
  assert.equal(cancelled.storage.copies.length, 0);

  const revoked = await fixture(t, state, { authorized: false });
  const revokedDiscovery = revoked.db.discoveries.get(REQ + "|" + KEY)!;
  await revoked.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.equal(revokedDiscovery.accepted, true);
  assert.equal(revoked.db.trusted.size, 0);
  const revoke = await revoked.db.control(ACTOR, `/revoke ${SHORT} ${KEY_SHORT}`);
  assert.match(revoke, /Revoked pre-verification staging/);
  assert.doesNotMatch(revoke, /Revoked prowlarr\//);
  assert.equal(revokedDiscovery.accepted, false);
  assert.equal(revoked.db.trusted.size, 0);
  assert.equal(revoked.db.steps.get(ASSET)!.state, STAGING.stopping);
  assert.equal(revoked.db.steps.get(ASSET)!.error, "REVOKED");
  await revoked.staging.reconcile();
  await revoked.post.reconcile();
  assert.equal(revoked.db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(revoked.db.steps.get(ASSET)!.error, "REVOKED");
  assert.ok(
    revoked.db.post.get(ASSET) === undefined ||
      (revoked.db.post.get(ASSET)!.state === "stopped" &&
        revoked.db.post.get(ASSET)!.error === "REVOKED"),
  );
  assert.equal(revoked.db.sources.length, 0);
  assert.equal(revoked.storage.copies.length, 0);
  });
});

test("trusted source without one-time approval can hand off, but revoked trust stops without binding", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { accepted: false, enabled: true });
  await env.db.trust(ACTOR + "|movie|prowlarr/SyntheticSource");
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");

  const second = await fixture(t, state, { accepted: false, enabled: true });
  await second.db.trust(ACTOR + "|movie|prowlarr/SyntheticSource");
  // Hold rights by disabling acquisition after measurement, then revoke trust through control.
  await second.db.setSearch(REQ, { enabled: false });
  await second.post.reconcile();
  assert.equal(second.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  await second.db.control(ACTOR, "/revoke " + SHORT + " " + KEY_SHORT);
  assert.equal(second.db.trusted.size, 0);
  assert.equal(second.db.steps.get(ASSET)!.state, STAGING.stopping);
  await second.staging.reconcile();
  await second.post.reconcile();
  const post = second.db.post.get(ASSET)!;
  assert.equal(post.state, "stopped");
  assert.equal(post.error, "REVOKED");
  assert.equal(second.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(second.db.sources.length, 0);
  assert.equal(second.storage.copies.length, 0);
  });
});

test("missing, stale and invalid movie subtitle sidecars are skipped while handoff retains pending language work", async (t) => {
  await withSchema(async (state) => {
  const missing = await fixture(t, state, { subtitles: false });
  await missing.post.reconcile();
  let row = missing.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  assert.equal(row.hash, MOVIE_HASH);
  const missingEvidence = row.evidence as Record<string, unknown>;
  assert.equal((missingEvidence.technical as Record<string, unknown>).height, 1080);
  assert.equal((missingEvidence.identity as Record<string, unknown>).ok, true);
  assert.equal((missingEvidence.quality as Record<string, unknown>).ok, true);
  assert.deepEqual(missingEvidence.subtitle, {
    sidecar: MOVIE_HASH + ".json",
    status: "pending",
    languages: ["en"],
    detail: "subtitle evidence skipped: missing",
  });
  assert.equal(missing.db.assets.get(ASSET)!.state, "queued");
  assert.equal(missing.db.sources.length, 1);
  assert.deepEqual(missing.db.sources[0].evidence, {
    pendingSubtitles: {
      status: "pending",
      verifiedFor: MOVIE_HASH,
      languages: ["en"],
    },
  });
  assert.equal(missing.storage.copies.length, 1);
  const missingPending = missing.db.alerts.filter((alert) => alert.sent === null);
  assert.equal(missingPending.length, 1);
  assert.match(missingPending[0].body, /subtitles pending for English and will be sought later/);

  // Sidecars bound to another hash are skipped, never published or held.
  const stale = await fixture(t, state, { subtitles: false });
  addSubtitles(stale.files, { sidecarHash: "a".repeat(64) });
  await stale.post.reconcile();
  row = stale.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  const staleSubtitle = (row.evidence as Record<string, unknown>).subtitle as Record<string, unknown>;
  assert.equal(staleSubtitle.status, "pending");
  assert.match(String(staleSubtitle.detail), /stale/);
  assert.equal(stale.db.sources.length, 1);
  assert.deepEqual(stale.db.sources[0].evidence, {
    pendingSubtitles: {
      status: "pending",
      verifiedFor: MOVIE_HASH,
      languages: ["en"],
    },
  });
  assert.equal(stale.storage.copies.length, 1);

  // An invalid canonical sidecar is skipped so a valid alternative proof can still verify.
  const recovered = await fixture(t, state, { subtitles: false });
  const complete = "virtual/Downloads/Complete/";
  recovered.files.set(complete + MOVIE_HASH + ".json", Buffer.from("not-json"));
  addSubtitles(recovered.files, { name: "proof" });
  const proof = recovered.files.get(complete + "proof.json")!;
  await recovered.post.reconcile();
  row = recovered.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  const recoveredEvidence = row.evidence as Record<string, unknown>;
  assert.equal((recoveredEvidence.subtitle as Record<string, unknown>).status, "verified");
  assert.equal((recoveredEvidence.subtitle as Record<string, unknown>).sidecar, "proof.json");
  assert.equal(recovered.db.assets.get(ASSET)!.state, "queued");
  assert.equal(recovered.db.sources.length, 1);
  assert.equal((recovered.db.sources[0].evidence as { verifiedFor: string }).verifiedFor, MOVIE_HASH);
  assert.equal(((recovered.db.sources[0].evidence as { tracks?: unknown[] }).tracks ?? []).length, 2);
  // Original subtitle evidence is retained unchanged in Complete.
  assert.deepEqual(recovered.files.get(complete + "proof.json"), proof);
  });
});

test("English-only subtitle evidence hands off by default while Spanish preference still requires Spanish", async (t) => {
  await withSchema(async (state) => {
  const english = await fixture(t, state, { subtitles: false });
  const proof = addSubtitles(english.files, { spanish: false });
  await english.post.reconcile();
  let row = english.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  assert.deepEqual((row.evidence as Record<string, unknown>).subtitle, {
    sidecar: MOVIE_HASH + ".json",
    status: "verified",
    tracks: proof.tracks,
  });
  assert.deepEqual(english.db.sources[0].evidence, proof);
  assert.equal(
    english.db.sources[0].evidence && "pendingSubtitles" in english.db.sources[0].evidence,
    false,
  );

  const spanishEnglishOnly = await fixture(t, state, { subtitles: false });
  await spanishEnglishOnly.db.setRequest(REQ, { subtitle_preference: "Spanish" });
  addSubtitles(spanishEnglishOnly.files, { spanish: false });
  await spanishEnglishOnly.post.reconcile();
  row = spanishEnglishOnly.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  assert.equal(
    ((row.evidence as Record<string, unknown>).subtitle as Record<string, unknown>).status,
    "pending",
  );
  assert.deepEqual(
    ((row.evidence as Record<string, unknown>).subtitle as Record<string, unknown>).languages,
    ["en", "es"],
  );
  assert.deepEqual(spanishEnglishOnly.db.sources[0].evidence, {
    pendingSubtitles: {
      status: "pending",
      verifiedFor: MOVIE_HASH,
      languages: ["en", "es"],
    },
  });
  const spanishPending = spanishEnglishOnly.db.alerts.filter((alert) => alert.sent === null);
  assert.equal(spanishPending.length, 1);
  assert.match(
    spanishPending[0].body,
    /subtitles pending for English and Spanish and will be sought later/,
  );

  const spanishComplete = await fixture(t, state, { subtitles: false });
  await spanishComplete.db.setRequest(REQ, { subtitle_preference: "Spanish" });
  const completeProof = addSubtitles(spanishComplete.files, { name: "proof" });
  await spanishComplete.post.reconcile();
  row = spanishComplete.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.error, null);
  const completeSubtitle = (row.evidence as Record<string, unknown>).subtitle as Record<string, unknown>;
  assert.equal(completeSubtitle.status, "verified");
  assert.equal(completeSubtitle.sidecar, "proof.json");
  assert.deepEqual(spanishComplete.db.sources[0].evidence, completeProof);
  });
});

test("identity, selection and quality failures hold safely and can be repaired", async (t) => {
  await withSchema(async (state) => {
  const wrongYear = await fixture(t, state, { releaseName: "Synthetic Feature 2020 1080p" });
  await wrongYear.post.reconcile();
  let row = wrongYear.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "IDENTITY_REVIEW");
  assert.equal(wrongYear.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(wrongYear.db.sources.length, 0);
  // Repairing identity evidence reuses the measured hash and proceeds.
  await wrongYear.db.patchRelease(REQ, KEY, { name: "Synthetic Feature 2021 1080p" });
  await wrongYear.db.advance(60_000);
  await wrongYear.post.reconcile();
  assert.equal(wrongYear.db.post.get(ASSET)!.state, "handed");

  // Selection metadata drift after prestaged is refused before any ingestion.
  const drift = await fixture(t, state);
  drift.qb.set([videoFile({ priority: 0 }), subtitleFile({ priority: 1 })], "stoppedDL");
  await drift.post.reconcile();
  row = drift.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SELECTION_REVIEW");
  assert.equal(drift.db.sources.length, 0);
  assert.equal(drift.storage.copies.length, 0);
  drift.qb.set([videoFile(), subtitleFile()], "stoppedDL");
  await drift.db.advance(60_000);
  await drift.post.reconcile();
  assert.equal(drift.db.post.get(ASSET)!.state, "handed");

  // Resolution claims must match measured metadata.
  const probe = { width: 1280, height: 720 };
  const quality = await fixture(t, state, { probe: () => ({ ...probe }) });
  await quality.post.reconcile();
  row = quality.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "QUALITY_REVIEW");
  const evidence = row.evidence as Record<string, unknown>;
  assert.equal((evidence.technical as Record<string, unknown>).width, 1280);
  assert.equal((evidence.quality as Record<string, unknown>).ok, false);
  assert.equal(quality.db.sources.length, 0);
  // A failed probe is also a hold, and probes again on repair without losing the hash.
  let failProbe = true;
  const failedProbe = await fixture(t, state, {
    probe: () => {
      if (failProbe) throw Error("PROBE_DISAGREEMENT");
      return { width: 1920, height: 1080 };
    },
  });
  await failedProbe.post.reconcile();
  row = failedProbe.db.post.get(ASSET)!;
  assert.equal(row.error, "QUALITY_REVIEW");
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(failedProbe.db.sources.length, 0);
  failProbe = false;
  await failedProbe.db.advance(60_000);
  await failedProbe.post.reconcile();
  row = failedProbe.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.ok(failedProbe.runtime.inspectCalls.length >= 3);

  // Tampering after measurement is detected by the verified copy, clears stale measurement,
  // and repair re-measures the changed bytes before handoff.
  const tampered = await fixture(t, state, { authorized: false });
  await tampered.post.reconcile();
  assert.equal(tampered.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(tampered.db.post.get(ASSET)!.hash, MOVIE_HASH);
  const changedMovie = Buffer.concat([MOVIE.subarray(0, MOVIE.length - 1), Buffer.from("!")]);
  const changedHash = digest(changedMovie);
  tampered.files.set(INCOMPLETE, changedMovie);
  await tampered.db.setDiscovery(REQ, KEY, { accepted: true });
  await tampered.db.setSearch(REQ, { enabled: true });
  await tampered.post.reconcile();
  row = tampered.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "CHECKSUM");
  assert.equal(row.hash, null);
  assert.equal(row.evidence, null);
  assert.equal(tampered.db.sources.length, 0);
  addSubtitles(tampered.files, { name: changedHash, sidecarHash: changedHash });
  await tampered.db.advance(60_000);
  await tampered.post.reconcile();
  row = tampered.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.hash, changedHash);
  assert.equal(tampered.db.sources.length, 1);
  });
});

test("duplicate content and conflicting destinations are held without overwriting", async (t) => {
  await withSchema(async (state) => {
  const duplicate = await fixture(t, state);
  await duplicate.db.patchRelease(REQ, KEY, { name: "Synthetic Feature 2021 1080p" });
  // Existing library source holds the same measured bytes for another asset.
  const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await duplicate.db.seedAsset({
    id: other,
    title: TITLE,
    season: 1,
    unit: 2,
    state: "available",
    hash: MOVIE_HASH,
  });
  await duplicate.db.refresh();
  await duplicate.post.reconcile();
  let row = duplicate.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DUPLICATE");
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(duplicate.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(duplicate.db.sources.length, 0);
  assert.equal(duplicate.storage.copies.length, 0);
  // Removing the duplicate lets the exact measured evidence continue.
  await duplicate.db.deleteAsset(other);
  await duplicate.db.advance(60_000);
  await duplicate.post.reconcile();
  assert.equal(duplicate.db.post.get(ASSET)!.state, "handed");

  const conflict = await fixture(t, state);
  const complete = "virtual/Downloads/Complete/";
  const existing = Buffer.from("different existing file");
  conflict.files.set(complete + MOVIE_HASH + ".mkv", existing);
  await conflict.post.reconcile();
  row = conflict.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "CONFLICT");
  assert.equal(conflict.db.sources.length, 0);
  assert.deepEqual(conflict.files.get(complete + MOVIE_HASH + ".mkv"), existing);
  });
});

test("cancellation, rejection and drive outage are safe through replay and recovery", async (t) => {
  await withSchema(async (state) => {
  const beforeCancel = await fixture(t, state, { authorized: false });
  await beforeCancel.post.reconcile();
  assert.equal(beforeCancel.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  await beforeCancel.db.control(ACTOR, "/cancel " + SHORT);
  assert.equal(beforeCancel.db.searches.get(REQ)!.phase, "cancelled");
  await beforeCancel.staging.reconcile();
  await beforeCancel.post.reconcile();
  let row = beforeCancel.db.post.get(ASSET)!;
  assert.equal(row.state, "stopped");
  assert.equal(row.error, "CANCELLED");
  assert.equal(beforeCancel.db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(beforeCancel.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(beforeCancel.db.sources.length, 0);
  assert.equal(beforeCancel.storage.copies.length, 0);

  // Revocation race: cancel arrives while the authorized copy is in progress.
  const racing = await fixture(t, state);
  racing.storage.setOnCopy(async () => {
    await racing.db.control(ACTOR, "/cancel " + SHORT);
  });
  await racing.post.reconcile();
  row = racing.db.post.get(ASSET)!;
  assert.equal(row.state, "stopped");
  assert.equal(row.error, "CANCELLED");
  assert.equal(racing.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(racing.db.sources.length, 0);
  assert.equal(racing.db.steps.get(ASSET)!.state, STAGING.stopping);

  // Rejection after measurement stops the prepared selection without ingestion.
  const rejected = await fixture(t, state, { authorized: false });
  await rejected.post.reconcile();
  await rejected.db.setDiscovery(REQ, KEY, { accepted: true });
  await rejected.db.setSearch(REQ, { enabled: true });
  await rejected.db.control(ACTOR, "/reject " + SHORT + " " + KEY_SHORT);
  await rejected.staging.reconcile();
  await rejected.post.reconcile();
  row = rejected.db.post.get(ASSET)!;
  assert.equal(row.state, "stopped");
  assert.equal(row.error, "REJECTED");
  assert.equal(rejected.db.sources.length, 0);
  assert.equal(rejected.storage.copies.length, 0);

  // Drive outage preserves evidence and retries safely when the volume returns.
  const outage = await fixture(t, state, { offline: true });
  await outage.post.reconcile();
  row = outage.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "VOLUME_OFFLINE");
  assert.equal(outage.db.sources.length, 0);
  assert.equal(outage.storage.copies.length, 0);
  outage.storage.setOffline(false);
  await outage.db.advance(60_000);
  await outage.post.reconcile();
  row = outage.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(outage.db.assets.get(ASSET)!.state, "queued");
  assert.equal(outage.db.sources.length, 1);
  });
});

test("held rows rotate fairly so more than 25 early holds cannot starve newer eligible work", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  const now = Date.now();
  await env.db.setStep(ASSET, { changed: new Date(now - 30 * 60_000) });
  const baseRelease = structuredClone(env.db.discoveries.get(REQ + "|" + KEY)!.release);
  const heldAssets: string[] = [];
  const base = now - 180 * 60_000;
  for (let i = 1; i <= 26; i++) {
    const request = "11111111-1111-4111-8111-" + String(i).padStart(12, "0");
    const asset = "22222222-2222-4222-8222-" + String(i).padStart(12, "0");
    const key = "aaaa00000000" + i.toString(16).padStart(12, "0");
    const changed = new Date(base + i * 60_000);
    await env.db.seedRequest({
      id: request,
      actor: ACTOR,
      title: TITLE,
      season: 1,
      units: [i + 1],
    });
    await env.db.seedSearch({
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed,
      expires: new Date(now + 86_400_000),
      summary: "Review source",
      enabled: true,
    });
    await env.db.seedAsset({
      id: asset,
      title: TITLE,
      season: 1,
      unit: i + 1,
      state: "needs_source",
      hash: null,
    });
    await env.db.seedDiscovery({
      request,
      key,
      release: structuredClone(baseRelease),
      decision: { key, outcome: "review", reasons: ["needs authorized file manifest"] },
      attempt: 1,
      rejected: false,
      accepted: false,
      pack: false,
      priority: 0,
    });
    await env.db.seedStep({
      asset,
      request,
      key,
      state: STAGING.staged,
      progress: MOVIE.length,
      revision: SEARCH_REVISION,
      error: null,
      changed,
      progress_at: changed,
      failures: 0,
    });
    await env.db.seedPost({
      asset,
      request,
      key,
      revision: SEARCH_REVISION,
      state: "held",
      path: STAGED,
      file_index: 0,
      bytes: MOVIE.length,
      hash: MOVIE_HASH,
      evidence: {
        version: 1,
        sha256: MOVIE_HASH,
        bytes: MOVIE.length,
        selection: {
          path: STAGED,
          index: 0,
          infoHash: HASH,
          releaseName: "Synthetic Feature 2021 1080p",
        },
        identity: {
          ok: true,
          detail: "catalog title and year matched release name",
          title: TITLE,
          year: 2021,
        },
        technical: null,
        claims: null,
        quality: null,
        subtitle: null,
      },
      error: "RIGHTS_REVIEW",
      attempts: 0,
      changed,
      measured_at: changed,
      handed_at: null,
    });
    heldAssets.push(asset);
  }
  await env.db.refresh();

  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET), undefined);
  assert.equal(env.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.runtime.inspectCalls.length, 0);

  await env.post.reconcile();
  const eligible = env.db.post.get(ASSET)!;
  assert.equal(eligible.state, "handed", eligible.error ?? "no error");
  assert.equal(eligible.error, null);
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.db.sources[0].asset, ASSET);
  for (const asset of heldAssets) {
    const held = env.db.post.get(asset)!;
    assert.equal(held.state, "held");
    assert.ok(["RIGHTS_REVIEW", "DUPLICATE"].includes(held.error ?? ""));
    assert.equal(env.db.assets.get(asset)!.state, "needs_source");
  }
  });
});

test("crash after publishLarge before bind continues only from a verified Complete copy", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  const complete = "virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv";
  assert.ok(env.files.has(complete));
  const crash = async () => {
    await env.db.setPost(ASSET, { state: "working", handed_at: null });
    await env.db.setStep(ASSET, { state: STAGING.staged });
    await env.db.setAsset(ASSET, { state: "needs_source" });
    await env.db.clearSources();
    env.files.delete(INCOMPLETE);
  };
  await crash();
  const copies = env.storage.copies.length;
  const inspect = env.runtime.inspectCalls.length;
  await runFreshPost(env);
  assert.equal(env.db.post.get(ASSET)!.state, "handed", env.db.post.get(ASSET)!.error ?? "no error");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, copies);
  assert.equal(env.runtime.inspectCalls.length, inspect + 2);

  const mismatch = await fixture(t, state);
  await mismatch.post.reconcile();
  await mismatch.db.setPost(ASSET, { state: "working", handed_at: null });
  await mismatch.db.setStep(ASSET, { state: STAGING.staged });
  await mismatch.db.setAsset(ASSET, { state: "needs_source" });
  await mismatch.db.clearSources();
  mismatch.files.delete(INCOMPLETE);
  const tampered = Buffer.from(MOVIE);
  tampered[0] ^= 0xff;
  mismatch.files.set(complete, tampered);
  await runFreshPost(mismatch);
  assert.equal(mismatch.db.post.get(ASSET)!.state, "held");
  assert.equal(mismatch.db.post.get(ASSET)!.error, "CHECKSUM");
  assert.equal(mismatch.db.sources.length, 0);
  });
});

test("additive approval during post-transfer is tolerated while cancel, revoke and reject still stop", async (t) => {
  await withSchema(async (state) => {
  const approved = await fixture(t, state, { authorized: false });
  await approved.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  const originalIntake = approved.storage.storage.intake.bind(approved.storage.storage);
  let triggered = false;
  approved.storage.storage.intake = async (name: string) => {
    if (!triggered) {
      triggered = true;
      await approved.db.control(ACTOR, `/approve ${SHORT} ${KEY_SHORT}`);
    }
    return originalIntake(name);
  };
  await approved.post.reconcile();
  const row = approved.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  assert.equal(approved.db.sources.length, 1);
  assert.equal(approved.db.steps.get(ASSET)!.revision, approved.db.searches.get(REQ)!.revision);
  assert.equal(row.revision, approved.db.searches.get(REQ)!.revision);

  for (const [command, expected] of [
    [`/cancel ${SHORT}`, "CANCELLED"],
    [`/revoke ${SHORT} ${KEY_SHORT}`, "REVOKED"],
    [`/reject ${SHORT} ${KEY_SHORT}`, "REJECTED"],
  ] as const) {
    const env = await fixture(t, state, { authorized: false });
    await env.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
    const intake = env.storage.storage.intake.bind(env.storage.storage);
    let fired = false;
    env.storage.storage.intake = async (name: string) => {
      if (!fired) {
        fired = true;
        await env.db.control(ACTOR, command);
      }
      return intake(name);
    };
    await env.post.reconcile();
    assert.equal(env.db.post.get(ASSET)!.state, "stopped", command);
    assert.equal(env.db.post.get(ASSET)!.error, expected, command);
    assert.equal(env.db.sources.length, 0, command);
  }
  });
});

test("held subtitle review does not rehash and another queued item progresses in the same loop", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { subtitles: false });
  await env.db.setTitle({ ...env.db.titles.get(TITLE)!, kind: "tv" });
  await env.db.patchRelease(REQ, KEY, { name: "Synthetic Feature S01E01 1080p" });
  const REQ2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const ASSET2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const TITLE2 = "wikidata:Q900002";
  const KEY2 = "abcdef012345" + "6789abcdef02";
  await env.db.seedTitle({
    id: TITLE2,
    name: "Synthetic Feature",
    year: 2021,
    kind: "movie",
    aliases: [],
  });
  const now = Date.now();
  await env.db.seedRequest({
    id: REQ2,
    actor: ACTOR,
    title: TITLE2,
    season: 1,
    units: [1],
  });
  await env.db.seedSearch({
    request: REQ2,
    phase: "review",
    attempt: 1,
    revision: SEARCH_REVISION,
    changed: new Date(now - 60_000),
    expires: new Date(now + 86_400_000),
    summary: "Review source",
    enabled: true,
  });
  await env.db.seedAsset({
    id: ASSET2,
    title: TITLE2,
    season: 1,
    unit: 1,
    state: "needs_source",
    hash: null,
  });
  const secondRelease = structuredClone(env.db.discoveries.get(REQ + "|" + KEY)!.release);
  secondRelease.name = "Synthetic Feature 2021 1080p";
  await env.db.seedDiscovery({
    request: REQ2,
    key: KEY2,
    release: secondRelease,
    decision: { key: KEY2, outcome: "review", reasons: ["needs authorized file manifest"] },
    attempt: 1,
    rejected: false,
    accepted: true,
    pack: false,
    priority: 0,
  });
  await env.db.seedStep({
    asset: ASSET2,
    request: REQ2,
    key: KEY2,
    state: STAGING.staged,
    progress: MOVIE.length,
    revision: SEARCH_REVISION,
    error: null,
    changed: new Date(now - 60_000),
    progress_at: new Date(now - 60_000),
    failures: 0,
  });
  await env.db.setStep(ASSET, { changed: new Date(now - 120_000) });
  await env.db.refresh();

  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "held");
  assert.equal(env.db.post.get(ASSET)!.error, "SUBTITLE_REVIEW");
  assert.equal(env.db.post.get(ASSET2)!.state, "handed", env.db.post.get(ASSET2)!.error ?? "no error");
  assert.equal(env.db.sources.length, 1);
  const bytes = env.runtime.reads.bytes;
  const probes = env.runtime.inspectCalls.length;
  for (let i = 0; i < 20; i++) await env.post.reconcile();
  assert.equal(env.runtime.reads.bytes, bytes, "held row does not re-read the movie");
  assert.equal(env.runtime.inspectCalls.length, probes, "held row does not re-probe the movie");
  assert.equal(env.db.post.get(ASSET)!.attempts, 1);
  assert.equal(env.db.post.get(ASSET2)!.state, "handed");
  });
});

test("subtitle evidence fingerprint notices a late-sorting sidecar beyond 4000 characters", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { subtitles: false });
  await env.db.setTitle({ ...env.db.titles.get(TITLE)!, kind: "tv" });
  await env.db.patchRelease(REQ, KEY, { name: "Synthetic Feature S01E01 1080p" });
  const complete = ["virtual", "Downloads", "Complete"];
  for (let i = 0; i < 300; i++)
    env.files.set([...complete, "a" + String(i).padStart(3, "0") + ".json"].join("/"), Buffer.from("x"));
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  const firstDue = row.next_attempt_at!;
  await env.db.advance(10_000);
  env.files.set([...complete, "zzzz.json"].join("/"), Buffer.from("y"));
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.next_attempt_at! - row.changed!, 30_000);
  assert.ok(row.next_attempt_at! > firstDue);
  });
});

test("held rows use durable growing backoff, owner retry and new subtitle evidence recheck promptly", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { subtitles: false });
  await env.db.setTitle({ ...env.db.titles.get(TITLE)!, kind: "tv" });
  await env.db.patchRelease(REQ, KEY, { name: "Synthetic Feature S01E01 1080p" });
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at! - row.changed!, 30_000);
  const bytes = env.runtime.reads.bytes;
  const probes = env.runtime.inspectCalls.length;
  for (let i = 0; i < 10; i++) await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 1);
  assert.equal(env.runtime.reads.bytes, bytes);
  assert.equal(env.runtime.inspectCalls.length, probes);
  await env.db.advance(30_000);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 2);
  assert.equal(row.next_attempt_at! - row.changed!, 60_000);
  assert.equal(env.runtime.reads.bytes, bytes);
  await env.db.advance(60_000);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 3);
  assert.equal(row.next_attempt_at! - row.changed!, 120_000);

  assert.match(await env.db.control(ACTOR, `/retry ${SHORT}`), /Search queued again/);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at! - row.changed!, 30_000);

  addSubtitles(env.files);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(env.db.sources.length, 1);
  });
});

test("an animeMovie row already held for SUBTITLE_REVIEW is picked up after the upgrade without a new download", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { subtitles: false, audioLanguage: "jpn" });
  await env.db.setTitle({ ...env.db.titles.get(TITLE)!, kind: "animeMovie" });
  await env.db.seedPost({
    asset: ASSET,
    request: REQ,
    key: KEY,
    revision: SEARCH_REVISION,
    state: "held",
    path: STAGED,
    file_index: 0,
    bytes: MOVIE.length,
    hash: MOVIE_HASH,
    evidence: null,
    error: "SUBTITLE_REVIEW",
    attempts: 3,
    changed: new Date(),
    measured_at: new Date(),
    handed_at: null,
    next_attempt_at: null,
    subtitle_probe: null,
  });
  await env.db.refresh();
  await env.post.reconcile();
  const row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.equal(env.qb.calls.some((call) => call === "stage" || call === "start"), false);
  assert.deepEqual(env.db.sources[0].evidence, {
    pendingSubtitles: {
      status: "pending",
      verifiedFor: MOVIE_HASH,
      languages: ["en"],
    },
  });
  });
});

test("concurrent reconciliation is serialized and crashed handoff replay is idempotent", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  let releaseCopy: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    env.storage.setOnCopy(async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseCopy = done;
      });
    });
  });
  const first = env.post.reconcile();
  await entered;
  const secondPost = new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb);
  await secondPost.reconcile();
  await env.db.refresh();
  assert.equal(env.db.sources.length, 0);
  releaseCopy?.();
  await first;
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");

  // Crash after bind committed but before post_transfers/handoff markers update.
  const crashed = await fixture(t, state);
  await crashed.post.reconcile();
  assert.equal(crashed.db.post.get(ASSET)!.state, "handed");
  // Simulate the persisted pre-crash state: bind effects are durable but post row is still working.
  await crashed.db.setPost(ASSET, { state: "working", handed_at: null });
  await crashed.db.setStep(ASSET, { state: STAGING.staged });
  const sourceCount = crashed.db.sources.length;
  const copyCount = crashed.storage.copies.length;
  await runFreshPost(crashed);
  assert.equal(crashed.db.post.get(ASSET)!.state, "handed");
  assert.equal(crashed.db.steps.get(ASSET)!.state, "bound");
  assert.equal(crashed.db.sources.length, sourceCount);
  assert.equal(crashed.storage.copies.length, copyCount);

  // Crash before bind leaves no source; replay measures and binds once.
  const retry = await fixture(t, state);
  await retry.post.reconcile();
  assert.equal(retry.db.sources.length, 1);
  const copies = retry.storage.copies.length;
  await retry.db.setPost(ASSET, { state: "working" });
  await retry.db.setStep(ASSET, { state: STAGING.staged });
  // Restore pre-bind asset state and remove source to represent an interrupted handoff.
  await retry.db.setAsset(ASSET, { state: "needs_source" });
  await retry.db.clearSources();
  await retry.post.reconcile();
  assert.equal(retry.db.post.get(ASSET)!.state, "handed");
  assert.equal(retry.db.sources.length, 1);
  assert.equal(retry.storage.copies.length, copies);
  });
});

test("post-transfer alerts deduplicate across replay and restart, stay safe and distinguish handoff from availability", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { subtitles: false });
  const pending = () => env.db.alerts.filter((a) => a.sent === null);
  await env.post.reconcile();
  const handed = env.db.post.get(ASSET)!;
  assert.equal(handed.state, "handed");
  assert.equal(handed.error, null);
  assert.equal((handed.evidence as Record<string, unknown>).sha256, MOVIE_HASH);
  assert.equal(
    ((handed.evidence as Record<string, unknown>).subtitle as Record<string, unknown>).status,
    "pending",
  );
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");
  assert.equal(env.db.sources.length, 1);
  assert.equal(pending().length, 1);
  assert.match(
    pending()[0].body,
    /Post-transfer checks passed · handed off for library import; subtitles pending for English and will be sought later\./,
  );
  assert.match(pending()[0].body, /Not yet available in the library/);
  assert.equal(pending()[0].request, REQ);
  assert.equal(
    env.db.alerts.every((a) => a.request === REQ),
    true,
  );

  const before = env.db.alerts.length;
  await env.post.reconcile();
  await runFreshPost(env);
  assert.equal(env.db.alerts.length, before);
  assert.equal(pending().length, 1);

  // Later sidecar files do not rewrite the durable pending record or re-handoff this asset.
  addSubtitles(env.files);
  assert.equal(await env.post.reconcile(), 0);
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");
  assert.equal(env.db.sources.length, 1);
  assert.deepEqual(env.db.sources[0].evidence, {
    pendingSubtitles: {
      status: "pending",
      verifiedFor: MOVIE_HASH,
      languages: ["en"],
    },
  });
  const delivered = pending();
  assert.equal(delivered.length, 1);
  for (const alert of env.db.alerts) {
    assert.equal(alert.body.includes(STAGED), false);
    assert.equal(alert.body.includes(MOVIE_HASH), false);
    assert.equal(alert.body.includes("Synthetic Feature"), false);
    assert.equal(alert.body.includes("/"), false);
  }
  const beforeHanded = env.db.alerts.length;
  await runFreshPost(env);
  assert.equal(env.db.alerts.length, beforeHanded);
  assert.equal(pending().length, 1);
  });
});

test("post-transfer probes verify requested movie audio and surface mismatch or unknown without waiting for subtitles", async (t) => {
  await withSchema(async (state) => {
  const mismatch = await fixture(t, state, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  await mismatch.db.setRequest(REQ, { audio_preference: "Spanish" });
  await mismatch.db.setRequest(REQ, { subtitle_preference: "English" });
  await mismatch.post.reconcile();
  const mismatchPost = mismatch.db.post.get(ASSET)!;
  assert.equal(mismatchPost.state, "handed");
  assert.equal(mismatch.db.assets.get(ASSET)!.state, "queued");
  assert.equal(
    (mismatchPost.evidence as Record<string, unknown>).audioPreference &&
      ((mismatchPost.evidence as Record<string, unknown>).audioPreference as Record<string, unknown>)
        .state,
    "mismatch",
  );
  const mismatchAlert = mismatch.db.alerts.filter((a) => a.sent === null).at(-1);
  assert.ok(mismatchAlert);
  assert.match(
    mismatchAlert.body,
    /Audio preference: Spanish audio mismatch \(probed streams: English\)/,
  );
  assert.match(mismatchAlert.body, /subtitles pending for English and will be sought later/);

  const matched = await fixture(t, state, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "spa", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  await matched.db.setRequest(REQ, { audio_preference: "Spanish" });
  await matched.post.reconcile();
  const matchedAlert = matched.db.alerts.filter((a) => a.sent === null).at(-1);
  assert.ok(matchedAlert);
  assert.match(matchedAlert.body, /Audio preference: Spanish audio matched \(probed streams: Spanish\)/);

  const original = await fixture(t, state, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  await original.db.setRequest(REQ, { audio_preference: "original" });
  await original.post.reconcile();
  const originalAlert = original.db.alerts.filter((a) => a.sent === null).at(-1);
  assert.ok(originalAlert);
  assert.match(originalAlert.body, /Audio preference: Original audio unknown/);
  });
});

test("post-transfer hold notifications contain only fixed safe text and actionable codes", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, { releaseName: "Synthetic Feature 2020 /private/token=secret 1080p" });
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "held");
  assert.equal(env.db.post.get(ASSET)!.error, "IDENTITY_REVIEW");
  const pending = env.db.alerts.filter((a) => a.sent === null);
  assert.equal(pending.length, 1);
  assert.match(pending[0].body, /IDENTITY_REVIEW\. Action:/);
  assert.equal(pending[0].body.includes("secret"), false);
  assert.equal(pending[0].body.includes("/private"), false);
  assert.equal(pending[0].body.includes("Synthetic"), false);
  assert.equal(postAlertBody(REQ, "held", "UNSAFE\nINJECTED secret").includes("INJECTED"), false);
  assert.match(
    postAlertBody(REQ, "held", "SUBTITLE_REVIEW"),
    /repair English and Latin American Spanish/,
  );
  assert.match(postAlertBody(REQ, "working"), /not yet in the library/);
  assert.match(postAlertBody(REQ, "handed"), /Not yet available in the library/);
  assert.match(
    postAlertBody(REQ, "handed", null, { subtitlesPending: true }),
    /subtitles pending for English and Spanish and will be sought later/,
  );
  assert.match(
    postAlertBody(REQ, "handed", null, {
      subtitlesPending: true,
      subtitleLanguages: ["en"],
    }),
    /subtitles pending for English and will be sought later/,
  );
  });
});

test("pending post-transfer alerts are suppressed on cancellation and stale revisions", async (t) => {
  await withSchema(async (state) => {
  const stale = await fixture(t, state, { authorized: false });
  await stale.post.reconcile();
  assert.equal(stale.db.alerts.filter((a) => a.sent === null).length, 1);
  await stale.db.bumpSearchRevision(REQ);
  await suppressStalePostAlerts(stale.db.asState());
  await stale.db.refresh();
  assert.equal(stale.db.alerts.filter((a) => a.sent === null).length, 0);

  const cancelled = await fixture(t, state, { authorized: false });
  await cancelled.post.reconcile();
  assert.equal(cancelled.db.alerts.filter((a) => a.sent === null).length, 1);
  await cancelled.db.control(ACTOR, "/cancel " + SHORT);
  assert.equal(cancelled.db.alerts.filter((a) => a.sent === null).length, 0);
  await cancelled.post.reconcile();
  assert.equal(cancelled.db.post.get(ASSET)!.state, "stopped");
  assert.equal(cancelled.db.post.get(ASSET)!.error, "CANCELLED");
  assert.equal(cancelled.db.alerts.filter((a) => a.sent === null).length, 0);
  assert.equal(cancelled.storage.copies.length, 0);
  assert.equal(cancelled.db.sources.length, 0);
  });
});

async function telegramApprovalFixture(
  t: test.TestContext,
  state: State,
  kind: "movie" | "tv" | "anime" | "animeMovie",
) {
  const db = new FixtureDb(state);
  await db.reset();
  const title: Title =
    kind === "movie"
      ? { id: TITLE, name: "Synthetic Feature", year: 2021, kind, aliases: [] }
      : kind === "tv"
        ? { id: TITLE, name: "Harbor Ledger", year: 2026, kind, aliases: [] }
        : kind === "anime"
          ? { id: TITLE, name: "Star Ferry", year: 2026, kind, aliases: [] }
          : { id: TITLE, name: "Star Ferry Voyage", year: 2027, kind, aliases: [] };
  await db.seedTitle(title);
  await db.seedOwner(ACTOR);
  await db.seedRequest({ id: REQ, actor: ACTOR, title: TITLE, season: 1, units: [1] });
  await db.seedSearch({
    request: REQ,
    phase: "review",
    attempt: 1,
    revision: SEARCH_REVISION,
    changed: new Date(),
    expires: new Date(Date.now() + 86_400_000),
    summary: "Review source",
    enabled: false,
  });
  await db.seedAsset({
    id: ASSET,
    title: TITLE,
    season: 1,
    unit: 1,
    state: "needs_source",
    hash: null,
  });
  const name =
    kind === "movie"
      ? "Synthetic Feature 2021 1080p"
      : kind === "tv"
        ? "Harbor Ledger S01E01 1080p"
        : kind === "anime"
          ? "Star Ferry S01E01 1080p BD"
          : "Star Ferry Voyage 2027 1080p BD";
  const provider = kind.startsWith("anime") ? "nyaa" : "prowlarr";
  const release: Hit = {
    provider,
    ref: provider === "nyaa" ? "/view/42" : "1:hash",
    name,
    ...(kind === "movie" ? { origin: "1337x" } : {}),
    infoHash: HASH,
    bytes: MOVIE.length,
    seeds: 5,
    issuer: "SyntheticSource",
  };
  const key = fingerprint(release);
  await db.seedDiscovery({
    request: REQ,
    key,
    release: release as unknown as Record<string, unknown>,
    decision: { key, outcome: "review", units: [1], reasons: ["needs authorized file manifest"] },
    attempt: 1,
    rejected: false,
    accepted: false,
    pack: false,
    priority: 0,
  });
  await db.refresh();
  const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
  addSubtitles(files);
  const env = runtimeEnvironment(t, state, db, files, {
    qbFiles: [
      videoFile({ progress: 0, priority: 1 }),
      subtitleFile({ progress: 0, priority: 0 }),
    ],
    audioLanguage: kind.startsWith("anime") ? "jpn" : "eng",
  });
  return {
    db,
    state,
    files,
    ...env,
    key,
    title,
    release,
  };
}

test("Telegram one-time approval flows movie, TV and anime rows through planning, staging and verified post-transfer", async (t) => {
  await withSchema(async (state) => {
  for (const kind of ["movie", "tv", "anime", "animeMovie"] as const) {
    const env = await telegramApprovalFixture(t, state, kind);
    const approved = await env.db.control(ACTOR, `/approve ${REQ} ${env.key}`);
    assert.match(approved, /^Approved /, kind);
    assert.match(approved, /No standing trust, manifest, pack or bypass/, kind);
    assert.equal(env.db.discoveries.get(REQ + "|" + env.key)!.accepted, true, kind);
    assert.equal(env.db.searches.get(REQ)!.enabled, true, kind);
    assert.equal(env.db.trusted.size, 0, kind);

    const transportCalls: string[] = [];
    const transport: Transport = {
      transfer: async () => {
        transportCalls.push("transfer");
        return "pending";
      },
      stop: async () => {
        transportCalls.push("stop");
      },
    };
    let loads = 0;
    const searches = new Searches(env.db.asState(), transport, undefined, async () => {
      loads++;
      return [];
    });
    await searches.run(REQ);
    await env.db.refresh();
    assert.equal(transportCalls.length, 0, kind);
    assert.equal(loads, 1, kind);
    const step = env.db.steps.get(ASSET);
    assert.ok(step, kind);
    assert.equal(step.state, STAGING.preparing, kind);
    assert.equal(step.key, env.key, kind);
    assert.equal(step.revision, env.db.searches.get(REQ)!.revision, kind);
    assert.equal(env.db.trusted.size, 0, kind);
    assert.equal(env.db.sources.length, 0, kind);
    assert.equal(env.db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length, 1, kind);

    await env.staging.reconcile();
    assert.equal(step.state, STAGING.downloading, kind);
    env.qb.set(
      [videoFile({ progress: 1, priority: 1 }), subtitleFile({ progress: 0, priority: 0 })],
      "downloading",
    );
    await env.staging.reconcile();
    assert.equal(step.state, STAGING.staged, kind);
    assert.equal(step.progress, MOVIE.length, kind);
    assert.equal(env.db.sources.length, 0, kind);

    await env.post.reconcile();
    const post = env.db.post.get(ASSET);
    assert.ok(post, kind);
    assert.equal(post.state, "handed", `${kind}: ${post.error ?? "no error"}`);
    assert.equal(post.error, null, kind);
    assert.equal(post.hash, MOVIE_HASH, kind);
    assert.equal(post.bytes, MOVIE.length, kind);
    const evidence = post.evidence as Record<string, unknown>;
    assert.equal((evidence.identity as Record<string, unknown>).ok, true, kind);
    assert.equal((evidence.subtitle as Record<string, unknown>).status, "verified", kind);
    assert.equal(step.state, "bound", kind);
    assert.equal(env.db.assets.get(ASSET)!.state, "queued", kind);
    assert.equal(env.db.sources.length, 1, kind);
    assert.equal(env.db.sources[0].hash, MOVIE_HASH, kind);
    assert.equal(env.db.trusted.size, 0, kind);
    assert.equal(env.db.discoveries.get(REQ + "|" + env.key)!.pack, false, kind);
  }
  });
});

test("one-time approval does not reach planning or transfer when stored identity or hash integrity fails", async (t) => {
  await withSchema(async (state) => {
  const env = await telegramApprovalFixture(t, state, "tv");
  assert.match(await env.db.control(ACTOR, `/approve ${REQ} ${env.key}`), /^Approved /);
  await env.db.patchRelease(REQ, env.key, { infoHash: "C".repeat(40) });
  const transportCalls: string[] = [];
  const searches = new Searches(
    env.db.asState(),
    {
      transfer: async () => {
        transportCalls.push("transfer");
        return "pending";
      },
      stop: async () => {
        transportCalls.push("stop");
      },
    },
    undefined,
    async () => [],
  );
  await searches.run(REQ);
  await env.db.refresh();
  assert.equal(transportCalls.length, 0);
  assert.equal(env.db.steps.size, 0);
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(env.db.searches.get(REQ)!.phase, "review");

  const wrongEpisode = await telegramApprovalFixture(t, state, "anime");
  assert.match(
    await wrongEpisode.db.control(ACTOR, `/approve ${REQ} ${wrongEpisode.key}`),
    /^Approved /,
  );
  await wrongEpisode.db.patchRelease(REQ, wrongEpisode.key, {
    name: "Star Ferry S01E02 1080p BD",
  });
  const episodeSearches = new Searches(
    wrongEpisode.db.asState(),
    {
      transfer: async () => {
        throw Error("UNEXPECTED_TRANSFER");
      },
      stop: async () => undefined,
    },
    undefined,
    async () => [],
  );
  await episodeSearches.run(REQ);
  await wrongEpisode.db.refresh();
  assert.equal(wrongEpisode.db.steps.size, 0);
  assert.equal(wrongEpisode.db.sources.length, 0);
  assert.equal(wrongEpisode.db.searches.get(REQ)!.phase, "review");
  });
});

test("season pack approval stages only requested episodes, publishes each, and later episode reuses the same hash without deselection", async (t) => {
  await withSchema(async (state) => {
  const db = new FixtureDb(state);
  await db.reset();
  const title: Title = {
    id: "harness:season-pack-tv",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  };
  await db.seedTitle(title);
  await db.seedOwner(ACTOR);
  const R1 = "11111111-1111-4111-8111-111111111111";
  const R2 = "22222222-2222-4222-8222-222222222222";
  const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const A2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  const HASH = "d".repeat(40);
  const release: Hit = {
    provider: "prowlarr",
    ref: "1:season-pack",
    name: "Harbor Ledger S01 1080p COMPLETE",
    infoHash: HASH,
    bytes: 9000,
    seeds: 5,
    issuer: "SyntheticSource",
  };
  const key = fingerprint(release);
  for (const [request, asset, unit] of [
    [R1, A1, 1],
    [R2, A2, 2],
  ] as const) {
    await db.seedRequest({
      id: request,
      actor: ACTOR,
      title: title.id,
      season: 1,
      units: [unit],
    });
    await db.seedSearch({
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: new Date(),
      expires: new Date(Date.now() + 86_400_000),
      summary: "Review source",
      enabled: false,
    });
    await db.seedAsset({
      id: asset,
      title: title.id,
      season: 1,
      unit,
      state: "needs_source",
      hash: null,
    });
    await db.seedDiscovery({
      request,
      key,
      release: structuredClone(release) as unknown as Record<string, unknown>,
      decision: { key, outcome: "review", units: [unit], reasons: ["needs authorized file manifest"] },
      attempt: 1,
      rejected: false,
      accepted: false,
      pack: false,
      priority: 0,
    });
  }
  await db.refresh();
  const e1 = Buffer.from("season pack episode one synthetic video bytes");
  const e2 = Buffer.from("season pack episode two different synthetic video bytes!");
  const h1 = digest(e1);
  const h2 = digest(e2);
  assert.notEqual(h1, h2);
  const path1 = "Season 01/Harbor.Ledger.S01E01.1080p.mkv";
  const path2 = "Season 01/Harbor.Ledger.S01E02.1080p.mkv";
  const files = new Map<string, Buffer>([
    ["virtual/Downloads/Incomplete/" + path1, e1],
    ["virtual/Downloads/Incomplete/" + path2, e2],
  ]);
  addSubtitles(files, { name: h1, sidecarHash: h1 });
  addSubtitles(files, { name: h2, sidecarHash: h2 });
  const episodeFiles = (first: Partial<StageFile>, second: Partial<StageFile>): StageFile[] => [
    { name: path1, index: 0, priority: 0, progress: 0, size: e1.length, ...first },
    { name: path2, index: 1, priority: 0, progress: 0, size: e2.length, ...second },
  ];
  const env = runtimeEnvironment(t, state, db, files, {
    qbFiles: episodeFiles({}, {}),
    qbState: "stoppedDL",
  });
  const { qb: qbEnv, storage: storageEnv, staging, post } = env;
  storageEnv.setMoveOnPublish(true);
  const transport: Transport = {
    transfer: async () => {
      throw Error("UNEXPECTED_TRANSFER");
    },
    stop: async () => {
      throw Error("UNEXPECTED_STOP");
    },
  };
  const searches = new Searches(db.asState(), transport, undefined, async () => []);

  // Approve E01 once, stage the exact episode file, and leave E02 at zero priority.
  assert.match(await db.control(ACTOR, `/approve ${R1} ${key}`), /^Approved /);
  await searches.run(R1);
  await db.refresh();
  const step1 = db.steps.get(A1);
  assert.ok(step1);
  assert.equal(step1.state, STAGING.preparing);
  await staging.reconcile();
  assert.equal(step1.state, STAGING.downloading);
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 1)?.priority, 0);

  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, {}), "downloading");
  await staging.reconcile();
  assert.equal(step1.state, STAGING.staged);
  assert.equal(qbEnv.state, "stoppedDL");
  await post.reconcile();
  const post1 = db.post.get(A1);
  assert.ok(post1);
  assert.equal(post1.state, "handed", post1.error ?? "no error");
  assert.equal(post1.hash, h1);
  assert.equal(step1.state, "bound");
  assert.equal(db.assets.get(A1)!.state, "queued");
  assert.equal(db.sources.length, 1);
  assert.equal(db.sources[0].hash, h1);
  assert.deepEqual(
    storageEnv.copies.map((copy) => copy.name),
    [h1 + ".mkv"],
  );
  assert.equal(db.trusted.size, 0);
  assert.deepEqual(qbEnv.forgetCalls, [], "the pack still needs the torrent for E02");
  assert.equal(qbEnv.present, true);

  // Later E02 request adds its own file on the same torrent hash without
  // deselecting or re-downloading the completed E01 episode.
  assert.match(await db.control(ACTOR, `/approve ${R2} ${key}`), /^Approved /);
  await searches.run(R2);
  await db.refresh();
  const step2 = db.steps.get(A2);
  assert.ok(step2);
  assert.equal(step2.state, STAGING.preparing);
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, {}), "stoppedDL");
  await staging.reconcile();
  assert.equal(step2.state, STAGING.downloading);
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 1)?.priority, 1);

  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, { progress: 1, priority: 1 }), "downloading");
  await staging.reconcile();
  assert.equal(step2.state, STAGING.staged);
  await post.reconcile();
  const post2 = db.post.get(A2);
  assert.ok(post2);
  assert.equal(post2.state, "handed", post2.error ?? "no error");
  assert.equal(post2.hash, h2);
  assert.equal(step2.state, "bound");
  assert.equal(db.assets.get(A2)!.state, "queued");
  assert.equal(db.sources.length, 2);
  assert.deepEqual(db.sources.map((source) => source.hash).sort(), [h1, h2].sort());
  assert.deepEqual(
    storageEnv.copies.map((copy) => copy.name),
    [h1 + ".mkv", h2 + ".mkv"],
  );
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.progress, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 1)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 1)?.progress, 1);
  assert.equal(db.trusted.size, 0);
  assert.deepEqual(qbEnv.forgetCalls, [HASH], "the finished pack forgets the torrent entry");
  assert.equal(qbEnv.present, false);
  });
});

test("partly owned season restarts during checking and accepts a new approval before the final episode", async (t) => {
  await withSchema(async (state) => {
  const db = new FixtureDb(state);
  await db.reset();
  const title: Title = {
    id: "harness:partly-owned-tv",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  };
  await db.seedTitle(title);
  await db.seedOwner(ACTOR);
  const R2 = "22222222-2222-4222-8222-222222222222";
  const R3 = "33333333-3333-4333-8333-333333333333";
  const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const A2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  const A3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
  const HASH = "d".repeat(40);
  const release: Hit = {
    provider: "prowlarr",
    ref: "1:season-pack",
    name: "Harbor Ledger S01 1080p COMPLETE",
    infoHash: HASH,
    bytes: 9000,
    seeds: 5,
    issuer: "SyntheticSource",
  };
  const key = fingerprint(release);
  const e1 = Buffer.from("partly owned season episode one synthetic video bytes");
  const e2 = Buffer.from("partly owned season episode two different synthetic bytes!");
  const e3 = Buffer.from("partly owned season episode three final synthetic bytes");
  const h1 = digest(e1);
  const h2 = digest(e2);
  const h3 = digest(e3);
  await db.seedAsset({
    id: A1,
    title: title.id,
    season: 1,
    unit: 1,
    state: "available",
    hash: h1,
  });
  await db.seedSource({
    asset: A1,
    hash: h1,
    source_name: "owned-e01.mkv",
    size_bytes: "1",
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  for (const [request, asset, unit] of [
    [R2, A2, 2],
    [R3, A3, 3],
  ] as const) {
    await db.seedRequest({
      id: request,
      actor: ACTOR,
      title: title.id,
      season: 1,
      units: [unit],
    });
    await db.seedSearch({
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: new Date(),
      expires: new Date(Date.now() + 86_400_000),
      summary: "Review source",
      enabled: false,
    });
    await db.seedAsset({
      id: asset,
      title: title.id,
      season: 1,
      unit,
      state: "needs_source",
      hash: null,
    });
    await db.seedDiscovery({
      request,
      key,
      release: structuredClone(release) as unknown as Record<string, unknown>,
      decision: { key, outcome: "review", units: [unit], reasons: ["needs authorized file manifest"] },
      attempt: 1,
      rejected: false,
      accepted: false,
      pack: false,
      priority: 0,
    });
  }
  await db.refresh();
  const path1 = "Season 01/Harbor.Ledger.S01E01.1080p.mkv";
  const path2 = "Season 01/Harbor.Ledger.S01E02.1080p.mkv";
  const path3 = "Season 01/Harbor.Ledger.S01E03.1080p.mkv";
  const files = new Map<string, Buffer>([
    ["virtual/Downloads/Incomplete/" + path1, e1],
    ["virtual/Downloads/Incomplete/" + path2, e2],
    ["virtual/Downloads/Incomplete/" + path3, e3],
  ]);
  addSubtitles(files, { name: h2, sidecarHash: h2 });
  addSubtitles(files, { name: h3, sidecarHash: h3 });
  const episodeFiles = (
    first: Partial<StageFile>,
    second: Partial<StageFile>,
    third: Partial<StageFile>,
  ): StageFile[] => [
    { name: path1, index: 0, priority: 0, progress: 0, size: e1.length, ...first },
    { name: path2, index: 1, priority: 0, progress: 0, size: e2.length, ...second },
    { name: path3, index: 2, priority: 0, progress: 0, size: e3.length, ...third },
  ];
  const env = {
    state,
    db,
    ...runtimeEnvironment(t, state, db, files, {
      qbFiles: episodeFiles({ progress: 1, priority: 1 }, {}, {}),
      qbState: "stoppedDL",
    }),
  };
  const { qb: qbEnv, staging, post } = env;
  const transport: Transport = {
    transfer: async () => {
      throw Error("UNEXPECTED_TRANSFER");
    },
    stop: async () => {
      throw Error("UNEXPECTED_STOP");
    },
  };
  const searches = new Searches(db.asState(), transport, undefined, async () => []);

  // Approve E02 while E01 is already owned; the pending start persists the selection.
  assert.match(await db.control(ACTOR, `/approve ${R2} ${key}`), /^Approved /);
  await searches.run(R2);
  await db.refresh();
  const step2 = db.steps.get(A2);
  assert.ok(step2);
  assert.equal(step2.state, STAGING.preparing);
  qbEnv.setStartPending(true);
  await staging.reconcile();
  assert.equal(step2.state, STAGING.preparing);
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1]);
  assert.equal(qbEnv.state, "checkingResumeData");

  // Restart during checking keeps the step pending and preserves the selection.
  await runFreshStaging(env);
  assert.equal(step2.state, STAGING.preparing);
  assert.equal(step2.error, null);
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1]);

  // A new approval for the final episode arrives before E02 finishes; shared hash
  // ownership defers it without losing the approval.
  assert.match(await db.control(ACTOR, `/approve ${R3} ${key}`), /^Approved /);
  await searches.run(R3);
  await db.refresh();
  assert.equal(db.steps.has(A3), false);
  assert.match(db.searches.get(R3)!.summary, /Another transfer/);

  // E02 finishes after the restart and hands off; E03 then reuses the same hash.
  qbEnv.setStartPending(false);
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, {}, {}), "stoppedDL");
  await runFreshStaging(env);
  assert.equal(step2.state, STAGING.downloading);
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, { progress: 1, priority: 1 }, {}), "downloading");
  await runFreshStaging(env);
  assert.equal(step2.state, STAGING.staged);
  await post.reconcile();
  assert.equal(db.post.get(A2)!.state, "handed");
  assert.equal(step2.state, "bound");
  assert.equal(db.sources.length, 2);

  await db.dueSearch(R3);
  await searches.run(R3);
  await db.refresh();
  const step3 = db.steps.get(A3);
  assert.ok(step3);
  assert.equal(step3.state, STAGING.preparing);
  qbEnv.set(
    episodeFiles(
      { progress: 1, priority: 1 },
      { progress: 1, priority: 1 },
      { progress: 0, priority: 0 },
    ),
    "stoppedDL",
  );
  await runFreshStaging(env);
  assert.equal(step3.state, STAGING.downloading);
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1, 2]);
  qbEnv.set(
    episodeFiles(
      { progress: 1, priority: 1 },
      { progress: 1, priority: 1 },
      { progress: 1, priority: 1 },
    ),
    "downloading",
  );
  await runFreshStaging(env);
  assert.equal(step3.state, STAGING.staged);
  await post.reconcile();
  assert.equal(db.post.get(A3)!.state, "handed");
  assert.equal(step3.state, "bound");
  assert.equal(db.sources.length, 3);
  assert.deepEqual(db.sources.map((source) => source.hash).sort(), [h1, h2, h3].sort());
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 0)?.progress, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 1)?.priority, 1);
  assert.equal(qbEnv.files.find((file) => file.index === 2)?.priority, 1);
  });
});

test("DV_REVIEW and failed validations hold the staged item untouched without moving or deleting it", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, {
    probe: () => ({ action: "review enhancement-layer loss" }),
  });
  await env.post.reconcile();
  const row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DV_REVIEW");
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.storage.copies.length, 0);
  assert.deepEqual(env.files.get(INCOMPLETE), MOVIE);
  assert.equal(env.files.has("virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv"), false);
  });
});

test("held DV_REVIEW waits for owner /retry without hourly retries, alerts or DB churn", async (t) => {
  await withSchema(async (state) => {
  let report = { action: "review enhancement-layer loss" };
  const env = await fixture(t, state, { probe: () => report });
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DV_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at, Number.POSITIVE_INFINITY);
  const heldChanged = row.changed;
  const alertsBefore = env.db.alerts.length;
  const pendingAlerts = () =>
    env.db.alerts.filter((alert) => alert.asset === ASSET && alert.sent === null).length;
  assert.equal(pendingAlerts(), 1);
  const inspectCalls = env.runtime.inspectCalls.length;
  const reads = env.runtime.reads.bytes;
  const postRowVersion = await env.db.rowIdentity("post_transfers", ASSET);

  // Compatibility metadata cannot repair itself. Even after the probe would pass,
  // the held row must not be retried, alerted or rewritten until the owner asks.
  report = { action: "preserve" };
  for (let hour = 0; hour < 48; hour++) {
    await env.db.advance(3_600_000);
    assert.equal(await env.post.reconcile(), 0);
  }
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DV_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.changed, heldChanged);
  assert.equal(row.next_attempt_at, Number.POSITIVE_INFINITY);
  assert.equal(pendingAlerts(), 1);
  assert.equal(env.db.alerts.length, alertsBefore);
  assert.equal(await env.db.rowIdentity("post_transfers", ASSET), postRowVersion);
  assert.equal(env.runtime.inspectCalls.length, inspectCalls);
  assert.equal(env.runtime.reads.bytes, reads);
  assert.equal(env.db.sources.length, 0);

  // Explicit owner /retry re-enables processing; repaired compatibility hands off.
  assert.match(await env.db.control(ACTOR, `/retry ${SHORT}`), /Search queued again/);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(row.error, null);
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.db.sources[0].hash, MOVIE_HASH);
  });
});

test("owner /retry on a still-incompatible DV_REVIEW makes one attempt and waits again", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state, {
    probe: () => ({ action: "review enhancement-layer loss" }),
  });
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.error, "DV_REVIEW");
  assert.match(await env.db.control(ACTOR, `/retry ${SHORT}`), /Search queued again/);
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DV_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at, Number.POSITIVE_INFINITY);
  assert.equal(
    env.db.alerts.filter((alert) => alert.asset === ASSET && alert.sent === null).length,
    1,
  );
  const changed = row.changed;
  const inspectCalls = env.runtime.inspectCalls.length;
  await env.db.advance(3_600_000);
  assert.equal(await env.post.reconcile(), 0);
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 1);
  assert.equal(row.changed, changed);
  assert.equal(env.runtime.inspectCalls.length, inspectCalls);
  });
});

test("finished single-file torrent is forgotten without deleting published files", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  env.storage.setMoveOnPublish(true);
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  assert.equal(env.qb.present, false);
  assert.equal(env.files.has(INCOMPLETE), false);
  assert.equal(env.files.has("virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv"), true);
  });
});

test("crash between moving the file and forgetting the torrent finishes forget on the next run", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  env.storage.setMoveOnPublish(true);
  const forget = env.qb.qb.forget;
  (env.qb.qb as unknown as { forget?: unknown }).forget = undefined;
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.deepEqual(env.qb.forgetCalls, []);
  (env.qb.qb as unknown as { forget?: unknown }).forget = forget;
  const copies = env.storage.copies.length;
  await env.db.setPost(ASSET, { state: "working", handed_at: null });
  await env.db.setStep(ASSET, { state: STAGING.staged });
  await env.db.setAsset(ASSET, { state: "needs_source" });
  await env.db.clearSources();
  env.files.delete(INCOMPLETE);
  await runFreshPost(env);
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, copies);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  assert.equal(env.qb.present, false);
  });
});

test("failed forget does not fail or repeat the import", async (t) => {
  await withSchema(async (state) => {
  const env = await fixture(t, state);
  env.qb.setForgetError(new Error("QBIT_FORGET_FAILED"));
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  assert.equal(env.qb.present, true);
  assert.equal(env.files.has("virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv"), true);
  await runFreshPost(env);
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  });
});
