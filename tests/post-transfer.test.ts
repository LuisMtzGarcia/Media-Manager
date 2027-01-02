import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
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

type RequestRow = {
  id: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  audio_preference?: string | null;
  subtitle_preference?: string | null;
};
type SearchRow = {
  request: string;
  phase: string;
  attempt: number;
  revision: number;
  changed: number;
  expires: number;
  summary: string;
  enabled: boolean;
};
type AssetRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
  hash: string | null;
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Record<string, unknown>;
  decision: Record<string, unknown>;
  attempt: number;
  rejected: boolean;
  reject_source?: string | null;
  accepted: boolean;
  pack: boolean;
  priority: number;
};
type StepRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  progress: number;
  revision: number;
  error: string | null;
  changed: number;
  progress_at: number;
  failures: number;
};
type PostRow = {
  asset: string;
  request: string;
  key: string;
  revision: number;
  state: string;
  path: string | null;
  file_index: number | null;
  bytes: number | null;
  hash: string | null;
  evidence: Record<string, unknown> | null;
  error: string | null;
  attempts: number;
  changed: number;
  measured_at: number | null;
  handed_at: number | null;
  next_attempt_at?: number | null;
  subtitle_probe?: string | null;
};
type SourceRow = {
  asset: string;
  hash: string;
  source_name: string;
  size_bytes: string;
  evidence: unknown;
  volume_number: number | null;
  edition_id: string | null;
};

class MemoryDB {
  clock = 0;
  time = 1_000_000;
  advance(ms: number) {
    this.time += ms;
  }
  titles = new Map<string, Title & { retired?: boolean; generated?: boolean }>();
  requests = new Map<string, RequestRow>();
  searches = new Map<string, SearchRow>();
  assets = new Map<string, AssetRow>();
  discoveries = new Map<string, DiscoveryRow>();
  steps = new Map<string, StepRow>();
  post = new Map<string, PostRow>();
  trusted = new Set<string>();
  sources: SourceRow[] = [];
  logs: { request: string; code: string; detail: string }[] = [];
  alerts: {
    request: string;
    body: string;
    asset?: string;
    post_revision?: number;
    post_state?: string | null;
    error_code?: string | null;
    due?: number;
    sent?: number | null;
  }[] = [];
  queries: string[] = [];
  locks = new Set<string>();
  selections = new Map<string, Set<number>>();

  constructor() {
    this.titles.set(TITLE, {
      id: TITLE,
      name: "Synthetic Feature",
      year: 2021,
      kind: "movie",
      aliases: [],
    });
    this.requests.set(REQ, { id: REQ, actor: ACTOR, title: TITLE, season: 1, units: [1] });
    this.searches.set(REQ, {
      request: REQ,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: 0,
      expires: Date.now() + 86400000,
      summary: "Review source",
      enabled: true,
    });
    this.assets.set(ASSET, {
      id: ASSET,
      title: TITLE,
      season: 1,
      unit: 1,
      state: "needs_source",
      hash: null,
    });
    this.discoveries.set(REQ + "|" + KEY, {
      request: REQ,
      key: KEY,
      release: {
        provider: "prowlarr",
        ref: "1:hash",
        name: "Synthetic Feature 2021 1080p",
        origin: "1337x",
        infoHash: HASH,
        bytes: MOVIE.length,
        seeds: 5,
        issuer: "SyntheticSource",
        grant: "f".repeat(64),
      },
      decision: { key: KEY, outcome: "review", reasons: ["needs authorized file manifest"] },
      attempt: 1,
      rejected: false,
      accepted: true,
      pack: false,
      priority: 0,
    });
    this.steps.set(ASSET, {
      asset: ASSET,
      request: REQ,
      key: KEY,
      state: STAGING.staged,
      progress: MOVIE.length,
      revision: SEARCH_REVISION,
      error: null,
      changed: 0,
      progress_at: 0,
      failures: 0,
    });
  }
  tick() {
    return ++this.clock;
  }
  ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }
  private stateList(sql: string) {
    const match = sql.match(/state in \(([^)]+)\)/i);
    return match ? [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]) : [];
  }
  private searchView(request: string, s: SearchRow) {
    const req = this.requests.get(request);
    const title = req ? this.titles.get(req.title) : undefined;
    if (!req || !title) return undefined;
    const top = [...this.discoveries.values()]
      .filter((row) => row.request === request && row.attempt === s.attempt)
      .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))[0];
    return {
      ...s,
      actor: req.actor,
      season: req.season,
      title: req.title,
      units: [...req.units],
      created: (req as { created?: number }).created ?? s.changed,
      catalog_year: String(title.year),
      name: title.name,
      kind: title.kind,
      title_data: structuredClone(title),
      expired: s.expires <= Date.now(),
      disabled: this.logs.some(
        (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
      ),
      top_key: top?.key ?? null,
      top_accepted: top?.accepted ?? null,
      top_pack: top?.pack ?? null,
      top_rejected: top?.rejected ?? null,
      top_outcome: (top?.decision?.outcome as string | undefined) ?? null,
      top_reasons: top?.decision?.reasons ?? null,
    };
  }
  private stagingRow(step: StepRow) {
    const search = this.searches.get(step.request);
    const req = this.requests.get(step.request);
    const title = req ? this.titles.get(req.title) : undefined;
    const asset = this.assets.get(step.asset);
    const discovery = this.discoveries.get(step.request + "|" + step.key);
    if (!search || !req || !title || !asset || !discovery) return undefined;
    return {
      asset: step.asset,
      request: step.request,
      key: step.key,
      state: step.state,
      progress: step.progress,
      progress_at: step.progress_at,
      revision: step.revision,
      error: step.error,
      phase: search.phase,
      expired: search.expires <= Date.now(),
      attempt: search.attempt,
      srevision: search.revision,
      units: [...req.units],
      actor: req.actor,
      title: req.title,
      season: req.season,
      unit: asset.unit,
      kind: title.kind,
      retired: title.retired ? "true" : null,
      generated: title.generated ? "true" : null,
      hash: discovery.release?.infoHash,
      outcome: discovery.decision?.outcome ?? null,
      dattempt: discovery.attempt,
      rejected: discovery.rejected,
      accepted: discovery.accepted,
      asset_state: asset.state,
    };
  }
  private postRow(step: StepRow) {
    const row = this.stagingRow(step);
    if (!row) return undefined;
    const pt = this.post.get(step.asset);
    const discovery = this.discoveries.get(step.request + "|" + step.key)!;
    const req = this.requests.get(step.request)!;
    const title = this.titles.get(req.title)!;
    const release = discovery.release as Record<string, unknown>;
    const identity = release.issuer ? `${release.provider}/${release.issuer}` : "";
    return {
      asset: step.asset,
      request: step.request,
      key: step.key,
      revision: step.revision,
      step_state: step.state,
      progress: step.progress,
      step_error: step.error,
      phase: row.phase,
      expired: row.expired,
      attempt: row.attempt,
      srevision: row.srevision,
      enabled: this.searches.get(step.request)!.enabled,
      actor: req.actor,
      title_id: req.title,
      season: req.season,
      units: [...req.units],
      audio_preference: req.audio_preference ?? null,
      subtitle_preference: req.subtitle_preference ?? null,
      unit: this.assets.get(step.asset)!.unit,
      asset_title: this.assets.get(step.asset)!.title,
      asset_season: this.assets.get(step.asset)!.season,
      asset_state: this.assets.get(step.asset)!.state,
      title_data: structuredClone(title),
      release: structuredClone(release),
      decision: structuredClone(discovery.decision),
      dattempt: discovery.attempt,
      rejected: discovery.rejected,
      accepted: discovery.accepted,
      pack: discovery.pack,
      trusted: !!identity && this.trusted.has([req.actor, title.kind, identity].join("|")),
      post_state: pt?.state ?? null,
      post_path: pt?.path ?? null,
      post_index: pt?.file_index ?? null,
      post_bytes: pt?.bytes ?? null,
      post_hash: pt?.hash ?? null,
      post_evidence: pt?.evidence ?? null,
      post_error: pt?.error ?? null,
      post_revision: pt?.revision ?? null,
      post_request: pt?.request ?? null,
      post_key: pt?.key ?? null,
      post_subtitle_probe: pt?.subtitle_probe ?? null,
    };
  }
  query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const low = sql.toLowerCase();
    this.queries.push(sql);
    if (low.includes("pg_advisory_xact_lock(887711)")) return this.ok([], 0);
    if (
      low.includes("admitted_at") ||
      low.includes("reserved_bytes") ||
      low.includes("admission_bypasses")
    )
      return low.startsWith("select") ? this.ok([], 0) : this.ok([], 1);
    if (low.startsWith("select filename from assets where (id=$1 or hash=$2)"))
      return this.ok([], 0);
    if (low.startsWith("select 1 from owner_channels")) {
      const actor = String(params[0]);
      const allowed = /^telegram:[0-9]+$/.test(actor) || actor === "web:owner";
      return this.ok(allowed ? [{ ok: 1 }] : [], allowed ? 1 : 0);
    }
    if (
      low.startsWith("select s.*,s.expires<=now() expired,r.actor,t.data,r.season,r.units as requested")
    ) {
      const request = String(params[0]);
      const search = this.searches.get(request);
      const req = this.requests.get(request);
      const title = req ? this.titles.get(req.title) : undefined;
      if (
        !search ||
        !req ||
        !title ||
        !["searching", "transferring", "review", "waiting"].includes(search.phase)
      )
        return this.ok([], 0);
      const units = [...this.assets.values()]
        .filter(
          (asset) =>
            asset.title === req.title &&
            asset.season === req.season &&
            req.units.includes(asset.unit) &&
            asset.state === "needs_source",
        )
        .map((asset) => asset.unit)
        .sort((a, b) => a - b);
      return this.ok([
        {
          ...search,
          request,
          expired: search.expires <= Date.now(),
          actor: req.actor,
          data: structuredClone(title),
          season: req.season,
          requested: [...req.units],
          units,
          audio_preference: req.audio_preference ?? null,
          subtitle_preference: req.subtitle_preference ?? null,
        },
      ]);
    }
    if (
      low.startsWith(
        "select d.*,ts.actor is not null trusted from discoveries d left join trusted_sources ts",
      )
    ) {
      const [request, attempt, actor, kind] = [
        String(params[0]),
        Number(params[1]),
        String(params[2]),
        String(params[3]),
      ];
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === request &&
            row.attempt === attempt &&
            !row.rejected &&
            row.decision?.outcome !== "reject",
        )
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .map((row) => {
          const release = row.release as Record<string, unknown>;
          const identity =
            release.issuer && release.provider
              ? `${String(release.provider)}/${String(release.issuer)}`
              : "";
          return {
            ...structuredClone(row),
            trusted: !!identity && this.trusted.has([actor, kind, identity].join("|")),
          };
        });
      return this.ok(rows);
    }
    if (
      low.startsWith(
        "select s.*,r.actor,r.season,r.title,r.units,r.created,t.data->>'year' as catalog_year",
      )
    ) {
      const [actor, pattern] = [String(params[0]), String(params[1])];
      const limit = Number.isFinite(Number(params[2])) ? Number(params[2]) : 15;
      const offset = Number.isFinite(Number(params[3])) ? Number(params[3]) : 0;
      const prefix = pattern.endsWith("%") ? pattern.slice(0, -1) : pattern;
      const rows = [...this.searches.entries()]
        .filter(([request, search]) => {
          const req = this.requests.get(request);
          return req?.actor === actor && request.startsWith(prefix) && search;
        })
        .flatMap(([request, search]) => {
          const row = this.searchView(request, search);
          return row ? [row] : [];
        })
        .sort(
          (a, b) =>
            Number(b.phase === "review") - Number(a.phase === "review") ||
            (a.phase === "review" && b.phase === "review"
              ? Number(a.created) - Number(b.created)
              : Number(b.changed) - Number(a.changed)) ||
            a.request.localeCompare(b.request),
        )
        .slice(offset, offset + limit);
      return this.ok(rows);
    }
    if (low.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(params[0]));
      return title ? this.ok([{ data: structuredClone(title) }]) : this.ok([], 0);
    }
    if (low.startsWith("insert into search_log(request,code,detail)")) {
      this.logs.push({ request: String(params[0]), code: String(params[1]), detail: String(params[2]) });
      return this.ok([], 1);
    }
    if (low.startsWith("select actor,topic,mid,kind from request_messages where request=$1"))
      return this.ok([], 0);
    if (low.startsWith("delete from content_rejections where request=$1")) return this.ok([], 1);
    if (low.startsWith("delete from telegram_outbox where request=$1 and mid like 'reqmsg_%'"))
      return this.ok([], 0);
    if (low.startsWith("delete from web_outbox where request=$1 and mid like 'reqmsg_%'"))
      return this.ok([], 0);
    if (
      low.startsWith(
        "select 1 from search_log where request=$1 and code='acquisition_disabled' limit 1",
      )
    ) {
      const found = this.logs.some(
        (row) => row.request === String(params[0]) && row.code === "ACQUISITION_DISABLED",
      );
      return this.ok(found ? [{ "?column?": 1 }] : [], found ? 1 : 0);
    }
    if (
      low.startsWith(
        "insert into search_alerts(request,body,asset,post_revision,post_state,error_code,due)",
      )
    ) {
      const [asset, body, request, kind, code] = [
        String(params[0]),
        String(params[1]),
        String(params[2]),
        String(params[3]),
        (params[4] ?? null) as string | null,
      ];
      const pt = this.post.get(asset);
      const search = this.searches.get(request);
      const req = this.requests.get(request);
      if (
        !pt ||
        !search ||
        !req ||
        pt.request !== request ||
        pt.state !== kind ||
        (pt.error ?? null) !== code ||
        search.revision !== pt.revision ||
        ["cancelled", "expired"].includes(search.phase)
      )
        return this.ok([], 0);
      const exists = this.alerts.some(
        (a) =>
          a.request === request &&
          a.asset === asset &&
          a.post_revision === pt.revision &&
          a.post_state === kind &&
          (a.error_code ?? null) === code,
      );
      if (exists) return this.ok([], 0);
      this.alerts.push({
        request,
        body,
        asset,
        post_revision: pt.revision,
        post_state: kind,
        error_code: code,
        due: this.tick(),
        sent: null,
      });
      return this.ok([], 1);
    }
    if (low.startsWith("insert into search_alerts(request,body) values($1,$2)")) {
      this.alerts.push({ request: String(params[0]), body: String(params[1]) });
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update search_alerts set sent=now() where asset=$1 and sent is null and (post_state is null",
      )
    ) {
      const [asset, state, code] = [
        String(params[0]),
        String(params[1]),
        (params[2] ?? null) as string | null,
      ];
      for (const a of this.alerts)
        if (
          a.asset === asset &&
          a.sent === null &&
          (a.post_state === null ||
            a.post_state === undefined ||
            a.post_state !== state ||
            (a.error_code ?? "") !== (code ?? ""))
        )
          a.sent = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update search_alerts set sent=now() where asset=$1 and sent is null")) {
      const asset = String(params[0]);
      for (const a of this.alerts) if (a.asset === asset && a.sent === null) a.sent = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update search_alerts set sent=now() where request=$1 and sent is null")) {
      const request = String(params[0]);
      for (const a of this.alerts) if (a.request === request && a.sent === null) a.sent = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update search_alerts a set sent=now()")) {
      for (const a of this.alerts) {
        if (!a.asset || a.sent !== null) continue;
        const pt = this.post.get(a.asset);
        const search = pt ? this.searches.get(pt.request) : undefined;
        const req = pt ? this.requests.get(pt.request) : undefined;
        if (
          !pt ||
          !search ||
          !req ||
          pt.request !== a.request ||
          pt.revision !== a.post_revision ||
          pt.state !== a.post_state ||
          (pt.error ?? "") !== (a.error_code ?? "") ||
          search.revision !== pt.revision ||
          ["cancelled", "expired"].includes(search.phase) ||
          !req.actor
        )
          a.sent = this.tick();
      }
      return this.ok([], 1);
    }
    if (low.startsWith("update search_alerts set sent=now()")) return this.ok([], 1);
    if (low.startsWith("update requests set auto_approve=false")) return this.ok([], 1);
    if (low.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (low.startsWith("update requests set auto_approve=false,auto_approve_basis=null where id=$1"))
      return this.ok([], 1);
    if (low.startsWith("update searches set phase='cancelled'")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.phase = "cancelled";
      row.revision++;
      row.summary = "Search cancelled";
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update searches set phase=$2,due=now(),changed=now(),revision=revision+1")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.phase = String(params[1]);
      row.summary = String(params[2]);
      row.changed = this.tick();
      row.revision++;
      return this.ok([], 1);
    }
    if (low.startsWith("update searches set enabled=true where request=$1")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.enabled = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set accepted=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.accepted = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set rejected=false,reject_source=null")) {
      let count = 0;
      for (const row of this.discoveries.values()) {
        if (row.request !== String(params[0]) || row.reject_source !== "auto") continue;
        row.rejected = false;
        row.reject_source = null;
        count++;
      }
      return this.ok([], count);
    }
    if (low.startsWith("update acquisition_steps set error=$2,changed=now() where request=$1 and error=$3")) {
      let count = 0;
      for (const step of this.steps.values()) {
        if (step.request !== String(params[0]) || step.error !== String(params[2])) continue;
        step.error = String(params[1]);
        count++;
      }
      return this.ok([], count);
    }
    if (low.startsWith("update discoveries set rejected=true")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.rejected = true;
      if (low.includes("reject_source='user'")) row.reject_source = "user";
      else if (low.includes("reject_source='auto'")) row.reject_source = "auto";
      if (low.includes("accepted=false")) {
        row.accepted = false;
        row.pack = false;
      }
      return this.ok([], 1);
    }
    if (low.startsWith("delete from trusted_sources where actor=$1 and kind=$2 and identity=$3")) {
      const existed = this.trusted.delete([params[0], params[1], params[2]].join("|"));
      return this.ok([], existed ? 1 : 0);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='prestop',error='cancelled',changed=now() where request=$1 and state in",
      ) ||
      low.startsWith(
        "update acquisition_steps set state='prestop',error='revoked',changed=now() where request=$1 and key=$2 and state in",
      ) ||
      low.startsWith(
        "update acquisition_steps set state='prestop',error='rejected',changed=now() where request=$1 and key=$2 and state in",
      )
    ) {
      const states = this.stateList(sql);
      const isRequest = low.includes("where request=$1 and state in");
      const code = low.includes("error='cancelled'")
        ? "CANCELLED"
        : low.includes("error='revoked'")
          ? "REVOKED"
          : "REJECTED";
      let changed = false;
      for (const step of this.steps.values()) {
        if (
          (isRequest
            ? step.request === params[0]
            : step.request === params[0] && step.key === params[1]) &&
          states.includes(step.state)
        ) {
          step.state = STAGING.stopping;
          step.error = code;
          step.changed = this.tick();
          changed = true;
        }
      }
      return this.ok([], changed ? 1 : 0);
    }
    if (
      low.startsWith(
        "select * from discoveries where request=$1 and key like $2 and (attempt=$3 or $4) limit 2",
      )
    ) {
      const prefix = String(params[1]).replace(/%$/, "");
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === params[0] &&
            row.key.startsWith(prefix) &&
            (row.attempt === Number(params[2]) || !!params[3]),
        )
        .slice(0, 2)
        .map((row) => structuredClone(row));
      return this.ok(rows);
    }
    if (
      low.startsWith(
        "select * from discoveries where request=$1 and key like $2 and attempt=$3 order by key limit 2",
      )
    ) {
      const prefix = String(params[1]).replace(/%$/, "");
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === params[0] && row.key.startsWith(prefix) && row.attempt === Number(params[2]),
        )
        .sort((a, b) => a.key.localeCompare(b.key))
        .slice(0, 2)
        .map((row) => structuredClone(row));
      return this.ok(rows);
    }
    if (low.startsWith("select 1 from acquisition_steps where request=$1 and state in (")) {
      const states = this.stateList(sql);
      const rows = [...this.steps.values()]
        .filter((step) => step.request === String(params[0]) && states.includes(step.state))
        .slice(0, 1)
        .map(() => ({ "?column?": 1 }));
      return this.ok(rows);
    }
    if (
      low.startsWith(
        "select request from searches where request=$1 and revision=$2 and phase<>'cancelled' for update",
      )
    ) {
      const search = this.searches.get(String(params[0]));
      return search && search.revision === Number(params[1]) && search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
    }
    if (
      low.startsWith(
        "update searches set phase=$2,summary=$3,due=now()+$4*interval '1 second',changed=now() where request=$1",
      )
    ) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.phase = String(params[1]);
      row.summary = String(params[2]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "select a.id from assets a join searches s on s.request=$1 and s.revision=$2 and ",
      ) &&
      low.includes("s.phase<>'cancelled' where a.title=$3")
    ) {
      const [request, revision, title, season, unit] = [
        String(params[0]),
        Number(params[1]),
        String(params[2]),
        Number(params[3]),
        Number(params[4]),
      ];
      const search = this.searches.get(request);
      const enabled =
        !!search &&
        (search.enabled ||
          !this.logs.some(
            (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
          ));
      const asset = [...this.assets.values()].find(
        (row) =>
          row.title === title &&
          row.season === season &&
          row.unit === unit &&
          row.state === "needs_source",
      );
      if (
        !search ||
        !enabled ||
        !asset ||
        search.revision !== revision ||
        search.phase === "cancelled"
      )
        return this.ok([], 0);
      return this.ok([{ id: asset.id }], 1);
    }
    if (low.startsWith("select pg_advisory_xact_lock")) return this.ok([], 1);
    if (
      low.startsWith(
        "select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.asset<>$1 and a.state in (",
      )
    ) {
      const states = this.stateList(sql);
      const [asset, hash] = [String(params[0]), String(params[1])];
      const busy = [...this.steps.values()].some((step) => {
        if (step.asset === asset || !states.includes(step.state)) return false;
        const discovery = this.discoveries.get(step.request + "|" + step.key);
        return discovery?.release.infoHash === hash;
      });
      return this.ok(busy ? [{ "?column?": 1 }] : [], busy ? 1 : 0);
    }
    if (
      low.startsWith(
        "update acquisition_steps set request=$2,key=$3,revision=$4,state='preparing',progress=0,error=null,failures=0,changed=now(),progress_at=now() where asset=$1",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (!row || !["failed", "stopped", "prestopped", "prefailed"].includes(row.state))
        return this.ok([], 0);
      Object.assign(row, {
        request: String(params[1]),
        key: String(params[2]),
        revision: Number(params[3]),
        state: STAGING.preparing,
        progress: 0,
        error: null,
        failures: 0,
        changed: this.tick(),
        progress_at: this.tick(),
      });
      return this.ok([], 1);
    }
    if (low.startsWith("select id,state from assets where title=$1 and season=$2 and unit=$3")) {
      const asset = [...this.assets.values()].find(
        (row) =>
          row.title === params[0] && row.season === Number(params[1]) && row.unit === Number(params[2]),
      );
      return asset ? this.ok([{ id: asset.id, state: asset.state }]) : this.ok([], 0);
    }
    if (
      low.startsWith(
        "select request,key,state,progress,error,revision from acquisition_steps where asset=$1",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      return row
        ? this.ok([
            {
              request: row.request,
              key: row.key,
              state: row.state,
              progress: row.progress,
              error: row.error,
              revision: row.revision,
            },
          ])
        : this.ok([], 0);
    }
    if (
      low.startsWith(
        "select state,error,request,key,revision,evidence from post_transfers where asset=$1",
      )
    ) {
      const row = this.post.get(String(params[0]));
      return row
        ? this.ok([
            {
              state: row.state,
              error: row.error,
              request: row.request,
              key: row.key,
              revision: row.revision,
              evidence: structuredClone(row.evidence),
            },
          ])
        : this.ok([], 0);
    }
    if (low.startsWith("update discoveries set accepted=false where request=$1 and key=$2")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.accepted = false;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set accepted=false where request=$1")) {
      let changed = 0;
      for (const row of this.discoveries.values())
        if (row.request === params[0] && row.accepted) {
          row.accepted = false;
          changed++;
        }
      return this.ok([], changed);
    }
    if (
      low.startsWith("update acquisition_steps set state='preparing',revision=$4") ||
      low.startsWith(
        "update acquisition_steps set error=$5,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state=$6",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3])
      )
        return this.ok([], 0);
      if (low.startsWith("update acquisition_steps set state='preparing',revision=$4")) {
        row.state = STAGING.preparing;
        row.revision = Number(params[3]);
        row.progress = 0;
        row.error = null;
        row.failures = 0;
        row.changed = this.tick();
        row.progress_at = this.tick();
        return this.ok([], 1);
      }
      if (row.state !== params[5]) return this.ok([], 0);
      row.error = (params[4] as string | null) ?? null;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='failed',error=null,failures=0,changed=now() where request=$1 and error='unsupported_image_page'",
      )
    ) {
      let changed = 0;
      for (const row of this.steps.values())
        if (row.request === String(params[0]) && row.error === "UNSUPPORTED_IMAGE_PAGE") {
          row.state = "failed";
          row.error = null;
          row.failures = 0;
          row.changed = this.tick();
          changed++;
        }
      return this.ok([], changed);
    }
    if (
      low.startsWith(
        "update assets set last_error=null where state='needs_source' and last_error='unsupported_image_page'",
      )
    )
      return this.ok([], 0);
    if (low.startsWith("update acquisition_steps set failures=0 where request=$1")) {
      let changed = 0;
      for (const row of this.steps.values())
        if (row.request === String(params[0])) {
          row.failures = 0;
          changed++;
        }
      return this.ok([], changed);
    }
    if (
      low.startsWith(
        "insert into acquisition_steps(asset,request,key,state,revision,progress,error,changed,progress_at)",
      )
    ) {
      if (this.steps.has(String(params[0]))) throw Error("DUPLICATE_STEP");
      this.steps.set(String(params[0]), {
        asset: String(params[0]),
        request: String(params[1]),
        key: String(params[2]),
        state: STAGING.preparing,
        progress: 0,
        revision: Number(params[3]),
        error: null,
        changed: this.tick(),
        progress_at: this.tick(),
        failures: 0,
      });
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "select a.asset,a.request,a.key,a.state,a.progress,a.progress_at,a.revision,a.error,",
      )
    ) {
      const states = this.stateList(sql);
      const rows = [...this.steps.values()]
        .filter((step) => states.includes(step.state))
        .map((step) => this.stagingRow(step))
        .filter(Boolean)
        .sort((a, b) => {
          const left = this.steps.get(a!.asset)?.changed ?? 0;
          const right = this.steps.get(b!.asset)?.changed ?? 0;
          return left - right || a!.asset.localeCompare(b!.asset);
        })
        .slice(0, 25);
      return this.ok(rows);
    }
    if (low.startsWith("select 1 as ok from acquisition_steps a")) {
      const step = this.steps.get(String(params[0]));
      if (
        !step ||
        step.request !== params[1] ||
        step.key !== params[2] ||
        step.revision !== Number(params[3]) ||
        !["preparing", "predownloading"].includes(step.state)
      )
        return this.ok([], 0);
      const search = this.searches.get(step.request);
      const req = this.requests.get(step.request);
      const title = req ? this.titles.get(req.title) : undefined;
      const asset = this.assets.get(step.asset);
      const discovery = this.discoveries.get(step.request + "|" + step.key);
      if (
        !search ||
        !req ||
        !title ||
        !asset ||
        !discovery ||
        search.revision < Number(params[3]) ||
        ["cancelled", "expired", "complete", "processing"].includes(search.phase) ||
        search.expires <= Date.now() ||
        discovery.attempt !== search.attempt ||
        discovery.rejected ||
        !discovery.accepted ||
        discovery.decision?.outcome === "reject" ||
        discovery.release?.infoHash !== params[4] ||
        !["movie", "tv", "anime", "animeMovie"].includes(title.kind) ||
        (title.kind !== "movie" && !/^telegram:\d+$/.test(req.actor)) ||
        title.retired ||
        title.generated ||
        req.actor !== params[5] ||
        asset.title !== req.title ||
        asset.season !== req.season ||
        !req.units.includes(asset.unit) ||
        asset.state !== "needs_source"
      )
        return this.ok([], 0);
      return this.ok([{ ok: 1 }], 1);
    }
    if (
      low.startsWith("update acquisition_steps set state='prestopped',error=case when state='prestop'")
    ) {
      const states = ["preparing", "predownloading", "prestaged", "prestop"];
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        !states.includes(row.state)
      )
        return this.ok([], 0);
      const preserve = row.state === STAGING.stopping && row.error !== null;
      row.state = STAGING.stopped;
      row.error = preserve ? row.error : String(params[4]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update acquisition_steps set state='prefailed',error=$5")) {
      const states = this.stateList(sql);
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        !states.includes(row.state)
      )
        return this.ok([], 0);
      row.state = STAGING.failed;
      row.error = String(params[4]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update acquisition_steps set state='predownloading',progress=$5")) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== STAGING.preparing
      )
        return this.ok([], 0);
      row.state = STAGING.downloading;
      row.progress = Number(params[4]);
      row.error = null;
      row.changed = this.tick();
      row.progress_at = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update acquisition_steps set progress=$5,error=null")) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== STAGING.downloading
      )
        return this.ok([], 0);
      const next = Number(params[4]);
      if (next > row.progress) row.progress_at = this.tick();
      row.progress = next;
      row.error = null;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update acquisition_steps set state='prestaged',progress=$5")) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== STAGING.downloading
      )
        return this.ok([], 0);
      row.state = STAGING.staged;
      row.progress = Number(params[4]);
      row.error = null;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("insert into post_transfers(asset,request,key,revision,state,changed)")) {
      if (!this.post.has(String(params[0]))) {
        this.post.set(String(params[0]), {
          asset: String(params[0]),
          request: String(params[1]),
          key: String(params[2]),
          revision: Number(params[3]),
          state: "pending",
          path: null,
          file_index: null,
          bytes: null,
          hash: null,
          evidence: null,
          error: null,
          attempts: 0,
          changed: this.tick(),
          measured_at: null,
          handed_at: null,
          next_attempt_at: null,
          subtitle_probe: null,
        });
      }
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set revision=$2,changed=now() where asset=$1 and request=$3 and key=$4 and state='prestaged'",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (!row || row.request !== params[2] || row.key !== params[3] || row.state !== STAGING.staged)
        return this.ok([], 0);
      row.revision = Number(params[1]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update post_transfers set revision=$2,changed=now() where asset=$1 and request=$3 and key=$4 and state not in ('handed','stopped')",
      )
    ) {
      const row = this.post.get(String(params[0]));
      if (
        !row ||
        row.request !== params[2] ||
        row.key !== params[3] ||
        ["handed", "stopped"].includes(row.state)
      )
        return this.ok([], 0);
      row.revision = Number(params[1]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set revision=$2,changed=now() where asset=$1 and state='prestaged'",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (!row || row.state !== STAGING.staged) return this.ok([], 0);
      row.revision = Number(params[1]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set revision=$2,changed=now() where asset=$1")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.revision = Number(params[1]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set request=$2,key=$3,revision=$4,state='pending'")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      Object.assign(row, {
        request: String(params[1]),
        key: String(params[2]),
        revision: Number(params[3]),
        state: "pending",
        path: null,
        file_index: null,
        bytes: null,
        hash: null,
        evidence: null,
        error: null,
        attempts: 0,
        changed: this.tick(),
        measured_at: null,
        handed_at: null,
        next_attempt_at: null,
        subtitle_probe: null,
      });
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set revision=$2,state='pending'")) {
      const row = this.post.get(String(params[0]));
      if (
        !row ||
        row.request !== params[2] ||
        row.key !== params[3] ||
        ["handed", "stopped"].includes(row.state)
      )
        return this.ok([], 0);
      Object.assign(row, {
        revision: Number(params[1]),
        state: "pending",
        path: null,
        file_index: null,
        bytes: null,
        hash: null,
        evidence: null,
        error: null,
        attempts: 0,
        next_attempt_at: null,
        subtitle_probe: null,
        changed: this.tick(),
        measured_at: null,
        handed_at: null,
      });
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set subtitle_probe=$2 where asset=$1")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.subtitle_probe = String(params[1]);
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update post_transfers set next_attempt_at=now(),attempts=0,changed=now() where asset=$1 and state='held'",
      )
    ) {
      const row = this.post.get(String(params[0]));
      if (!row || row.state !== "held") return this.ok([], 0);
      row.next_attempt_at = this.time;
      row.attempts = 0;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set path=$2,file_index=$3,bytes=$4,state='working'")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      Object.assign(row, {
        path: String(params[1]),
        file_index: Number(params[2]),
        bytes: Number(params[3]),
        state: "working",
        error: null,
        next_attempt_at: null,
        changed: this.tick(),
      });
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set hash=$2,bytes=$3,evidence=$4")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.hash = String(params[1]);
      row.bytes = Number(params[2]);
      row.evidence = structuredClone(params[3] as Record<string, unknown>);
      row.changed = this.tick();
      if (row.measured_at === null) row.measured_at = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set evidence=$2,changed=now() where asset=$1")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.evidence = structuredClone(params[1] as Record<string, unknown>);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set state='held',error=$2")) {
      const row = this.post.get(String(params[0]));
      if (!row || ["handed", "stopped"].includes(row.state)) return this.ok([], 0);
      const oldAttempts = row.attempts;
      row.state = "held";
      row.error = String(params[1]);
      if (low.includes("hash=null")) {
        row.hash = null;
        row.evidence = null;
      }
      row.attempts = oldAttempts + 1;
      row.next_attempt_at = low.includes("next_attempt_at='infinity'")
        ? Number.POSITIVE_INFINITY
        : this.time + Math.min(3_600_000, 30_000 * 2 ** Math.min(oldAttempts, 7));
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update post_transfers set state='handed',error=null")) {
      const row = this.post.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.state = "handed";
      row.error = null;
      row.next_attempt_at = null;
      row.handed_at = this.tick();
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update acquisition_steps set state='bound'")) {
      const row = this.steps.get(String(params[0]));
      if (!row || row.state !== STAGING.staged) return this.ok([], 0);
      row.state = "bound";
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update post_transfers set state='stopped',error=$2,next_attempt_at=null,changed=now() where asset=$1 and state not in",
      )
    ) {
      const row = this.post.get(String(params[0]));
      if (!row || ["handed", "stopped"].includes(row.state)) return this.ok([], 0);
      row.state = "stopped";
      row.error = String(params[1]);
      row.next_attempt_at = null;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='prestopped',error=$2,changed=now() where asset=$1 and state='prestaged'",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (!row || row.state !== STAGING.staged) return this.ok([], 0);
      row.state = STAGING.stopped;
      row.error = String(params[1]);
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("select a.state as state,a.hash as hash,s.hash as source_hash from assets a")) {
      const asset = this.assets.get(String(params[0]));
      if (!asset) return this.ok([], 0);
      const source = this.sources.find((row) => row.asset === asset.id);
      return this.ok([{ state: asset.state, hash: asset.hash, source_hash: source?.hash ?? null }]);
    }
    if (
      low.startsWith(
        "select id from assets where hash=$1 and id<>$2 union all select asset as id from sources where hash=$1 and asset<>$2 limit 1",
      )
    ) {
      const hash = String(params[0]);
      const asset = String(params[1]);
      const otherAsset = [...this.assets.values()].find((row) => row.hash === hash && row.id !== asset);
      const otherSource = this.sources.find((row) => row.hash === hash && row.asset !== asset);
      const rows = [];
      if (otherAsset) rows.push({ id: otherAsset.id });
      else if (otherSource) rows.push({ id: otherSource.asset });
      return this.ok(rows.slice(0, 1));
    }
    if (
      low.startsWith(
        "select pt.asset as asset,pt.hash as hash,pt.subtitle_probe as probe from post_transfers pt join acquisition_steps a",
      )
    ) {
      const rows = [];
      for (const pt of this.post.values()) {
        if (pt.state !== "held" || !["SUBTITLE_REVIEW", "STALE_EVIDENCE"].includes(pt.error ?? ""))
          continue;
        if ((pt.next_attempt_at ?? 0) <= this.time) continue;
        const step = this.steps.get(pt.asset);
        if (!step || step.state !== STAGING.staged) continue;
        rows.push({ asset: pt.asset, hash: pt.hash, probe: pt.subtitle_probe ?? null });
      }
      return this.ok(rows);
    }
    if (
      low.startsWith("select a.asset as asset,a.request as request,a.key as key,a.revision as revision,")
    ) {
      const one = low.includes("where a.asset=$1");
      const steps = [...this.steps.values()]
        .filter((step) => {
          if (one) return step.asset === params[0];
          if (step.state !== STAGING.staged) return false;
          const pt = this.post.get(step.asset);
          if (!pt || pt.state !== "held") return true;
          if (pt.next_attempt_at == null || pt.next_attempt_at <= this.time) return true;
          const search = this.searches.get(step.request);
          const discovery = this.discoveries.get(step.request + "|" + step.key);
          const req = this.requests.get(step.request);
          const title = req ? this.titles.get(req.title) : undefined;
          const release = discovery?.release as Record<string, unknown> | undefined;
          const identity =
            release?.issuer && release?.provider
              ? `${String(release.provider)}/${String(release.issuer)}`
              : "";
          const trusted =
            !!identity &&
            !!req &&
            !!title &&
            this.trusted.has([req.actor, title.kind, identity].join("|"));
          const extra = !!release?.extra;
          const rightsRepaired =
            pt.error === "RIGHTS_REVIEW" &&
            (discovery?.accepted || (!!search?.enabled && trusted)) &&
            (!extra || !!discovery?.pack);
          const selectionRestored =
            pt.error === "SELECTION_REVIEW" &&
            (pt.evidence as { selection?: { infoHash?: string } } | null)?.selection?.infoHash ===
              release?.infoHash;
          return (
            pt.revision !== step.revision ||
            (search ? search.revision !== step.revision : false) ||
            (search
              ? ["cancelled", "expired", "complete", "processing"].includes(search.phase)
              : false) ||
            (discovery
              ? discovery.rejected || discovery.decision?.outcome === "reject"
              : false) ||
            rightsRepaired ||
            selectionRestored
          );
        })
        .sort((a, b) => {
          const left = this.post.get(a.asset)?.changed ?? a.changed;
          const right = this.post.get(b.asset)?.changed ?? b.changed;
          return left - right || a.asset.localeCompare(b.asset);
        })
        .slice(0, one ? 1 : 25);
      const rows = steps.map((step) => this.postRow(step)).filter(Boolean);
      return this.ok(rows);
    }
    if (low.startsWith("select pt.asset as asset,pt.state as post_state,a.state as step_state,")) {
      const rows = [];
      for (const pt of this.post.values()) {
        if (!["pending", "working", "held"].includes(pt.state)) continue;
        const step = this.steps.get(pt.asset);
        const search = step ? this.searches.get(step.request) : undefined;
        const req = step ? this.requests.get(step.request) : undefined;
        const title = req ? this.titles.get(req.title) : undefined;
        const asset = this.assets.get(pt.asset);
        const discovery = step ? this.discoveries.get(step.request + "|" + step.key) : undefined;
        if (!step || !search || !req || !title || !asset || !discovery) continue;
        rows.push({
          asset: pt.asset,
          post_state: pt.state,
          step_state: step.state,
          step_error: step.error,
          phase: search.phase,
          expired: search.expires <= Date.now(),
          attempt: search.attempt,
          srevision: search.revision,
          revision: step.revision,
          dattempt: discovery.attempt,
          rejected: discovery.rejected,
          decision: structuredClone(discovery.decision),
          title_data: structuredClone(title),
          release: structuredClone(discovery.release),
          units: [...req.units],
          unit: asset.unit,
        });
      }
      return this.ok(rows);
    }
    if (low.startsWith("select a.id,t.data,a.season,a.unit from assets a join titles t")) {
      const asset = this.assets.get(String(params[0]));
      if (!asset || asset.state !== "needs_source") return this.ok([], 0);
      const title = this.titles.get(asset.title);
      if (!title) return this.ok([], 0);
      return this.ok([
        { id: asset.id, data: structuredClone(title), season: asset.season, unit: asset.unit },
      ]);
    }
    if (
      low.startsWith(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s",
      )
    ) {
      const [request, revision, key, actor, kind, identity, hash] = [
        String(params[0]),
        Number(params[1]),
        String(params[2]),
        String(params[3]),
        String(params[4]),
        params[5] as string | undefined,
        params[6] as string | null | undefined,
      ];
      const search = this.searches.get(request);
      const req = this.requests.get(request);
      const title = req ? this.titles.get(req.title) : undefined;
      const discovery = this.discoveries.get(request + "|" + key);
      if (
        !search ||
        !req ||
        !title ||
        !discovery ||
        search.revision !== revision ||
        !(search.enabled || discovery.accepted) ||
        ["cancelled", "expired", "complete", "processing"].includes(search.phase) ||
        search.expires <= Date.now() ||
        req.actor !== actor ||
        discovery.rejected ||
        discovery.attempt !== search.attempt ||
        title.kind !== kind ||
        (hash !== null &&
          hash !== undefined &&
          (discovery.release as Record<string, unknown>).infoHash !== hash) ||
        !(
          discovery.accepted ||
          (identity !== undefined && this.trusted.has([actor, kind, identity].join("|")))
        )
      )
        return this.ok([], 0);
      return this.ok(
        [
          {
            title: req.title,
            season: req.season,
            units: [...req.units],
            pack: discovery.pack,
            release: structuredClone(discovery.release),
            attempt: discovery.attempt,
          },
        ],
        1,
      );
    }
    if (low.startsWith("update assets set state='queued'")) {
      const asset = this.assets.get(String(params[0]));
      const expected = String(params[1]);
      if (
        !asset ||
        asset.state !== "needs_source" ||
        [...this.assets.values()].some((row) => row.id !== asset.id && row.hash === expected) ||
        this.sources.some((row) => row.hash === expected)
      )
        return this.ok([], 0);
      asset.state = "queued";
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id)",
      )
    ) {
      if (this.sources.some((row) => row.asset === params[0] || row.hash === params[1]))
        throw Error("DUPLICATE");
      this.sources.push({
        asset: String(params[0]),
        hash: String(params[1]),
        source_name: String(params[2]),
        size_bytes: String(params[3]),
        evidence: structuredClone(params[4]),
        volume_number: (params[5] ?? null) as number | null,
        edition_id: (params[6] ?? null) as string | null,
      });
      return this.ok([], 1);
    }
    if (low.startsWith("select file_index from season_pack_selections where hash=$1")) {
      const indexes = [...(this.selections.get(String(params[0])) ?? [])].sort((a, b) => a - b);
      return this.ok(indexes.map((file_index) => ({ file_index })), indexes.length);
    }
    if (low.startsWith("insert into season_pack_selections(hash,file_index) select $1::text, unnest($2::int[])")) {
      const existing = this.selections.get(String(params[0])) ?? new Set<number>();
      for (const index of params[1] as number[]) existing.add(Number(index));
      this.selections.set(String(params[0]), existing);
      return this.ok([], 1);
    }
    throw Error("UNEXPECTED_SQL: " + sql);
  };
  pool = {
    query: this.query,
    connect: async () => {
      const owned = new Set<string>();
      return {
        query: async (sqlText: string, params: unknown[] = []) => {
          const sql = sqlText.replace(/\s+/g, " ").trim();
          if (sql.toLowerCase().startsWith("select pg_try_advisory_lock")) {
            const key = String(params[0]);
            if (this.locks.has(key)) return this.ok([{ ok: false }]);
            this.locks.add(key);
            owned.add(key);
            return this.ok([{ ok: true }]);
          }
          return this.query(sqlText, params);
        },
        release: () => {
          for (const key of owned) this.locks.delete(key);
          owned.clear();
        },
      };
    },
  };
  tx = async <T>(fn: (db: PoolClient) => Promise<T>): Promise<T> => {
    const snapshot = {
      assets: new Map([...this.assets].map(([k, v]) => [k, structuredClone(v)])),
      sources: structuredClone(this.sources),
      steps: new Map([...this.steps].map(([k, v]) => [k, structuredClone(v)])),
      post: new Map([...this.post].map(([k, v]) => [k, structuredClone(v)])),
    };
    try {
      return await fn({ query: this.query } as unknown as PoolClient);
    } catch (error) {
      this.assets = snapshot.assets;
      this.sources = snapshot.sources;
      this.steps = snapshot.steps;
      this.post = snapshot.post;
      throw error;
    }
  };
  asState() {
    return this as unknown as State;
  }
  control(actor: string, command: string) {
    return control({ query: this.query } as unknown as PoolClient, actor, command);
  }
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

function fixture(
  t: test.TestContext,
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
  const db = new MemoryDB();
  const files = options.existingFiles ?? new Map<string, Buffer>();
  const movie = options.stagedBytes ?? MOVIE;
  files.set(INCOMPLETE, movie);
  if (options.subtitles !== false) addSubtitles(files);
  if (options.releaseName)
    (db.discoveries.get(REQ + "|" + KEY)!.release as Record<string, unknown>).name = options.releaseName;
  if (options.enabled === false) db.searches.get(REQ)!.enabled = false;
  if (options.accepted === false) db.discoveries.get(REQ + "|" + KEY)!.accepted = false;
  if (options.authorized === false) {
    db.searches.get(REQ)!.enabled = false;
    db.discoveries.get(REQ + "|" + KEY)!.accepted = false;
  }
  if (options.stepState) {
    db.steps.get(ASSET)!.state = options.stepState;
    if (options.stepState === STAGING.preparing) {
      db.steps.get(ASSET)!.progress = 0;
    }
  }
  const runtimeEnv = runtime(t, {
    files,
    report: options.probe,
    audioLanguage: options.audioLanguage,
  });
  const storageEnv = fakeStorage(files);
  if (options.offline) storageEnv.setOffline(true);
  const qbEnv = fakeQb();
  qbEnv.set(options.qbFiles ?? [videoFile(), subtitleFile()], "stoppedDL");
  const staging = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  const post = new PostTransfer(db.asState(), storageEnv.storage, qbEnv.qb);
  return { db, files, runtime: runtimeEnv, storage: storageEnv, qb: qbEnv, staging, post };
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
  const db = new MemoryDB();
  const title: Title = { id: TITLE, name: "Frieren", year: 2023, kind: "tv", aliases: [] };
  const post = new PostTransfer(db.asState(), {} as Storage, {} as QBittorrent);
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
  const db = new MemoryDB();
  db.steps.get(ASSET)!.state = STAGING.preparing;
  db.steps.get(ASSET)!.progress = 0;
  const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
  addSubtitles(files);
  runtime(t, { files });
  const storageEnv = fakeStorage(files);
  const qbEnv = fakeQb();
  const staging = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  const post = new PostTransfer(db.asState(), storageEnv.storage, qbEnv.qb);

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

test("missing rights holds without implicit trust and repeated stage confirmation repairs without retransfer", async (t) => {
  const env = fixture(t, { authorized: false });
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

test("single explicit stage confirmation carries the exact movie through staging, post-transfer, bind and publication", async (t) => {
  const env = fixture(t, { authorized: false });
  env.db.steps.delete(ASSET);
  env.db.post.clear();
  const discovery = env.db.discoveries.get(REQ + "|" + KEY)!;
  delete discovery.release.grant;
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

test("stage authorization denies changed hash, revision, identity and pack without bypass", async (t) => {
  const changed = fixture(t, { authorized: false });
  await changed.post.reconcile();
  const stale = changed.db.post.get(ASSET)!;
  assert.equal(stale.error, "RIGHTS_REVIEW");
  assert.equal(stale.hash, MOVIE_HASH);
  const discovery = changed.db.discoveries.get(REQ + "|" + KEY)!;
  discovery.release.infoHash = "d".repeat(40);
  const denied = await changed.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(denied, /Staged evidence belongs to another release/);
  assert.equal(discovery.accepted, false);
  assert.equal(changed.db.trusted.size, 0);
  changed.db.advance(60_000);
  await changed.post.reconcile();
  assert.equal(changed.db.post.get(ASSET)!.error, "SELECTION_REVIEW");
  assert.equal(changed.db.sources.length, 0);
  assert.equal(changed.storage.copies.length, 0);
  discovery.release.infoHash = HASH;
  const restored = await changed.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(restored, /Pre-verification staging authorized once/);
  assert.equal(discovery.accepted, true);
  await changed.post.reconcile();
  assert.equal(changed.db.post.get(ASSET)!.state, "handed");
  assert.equal(changed.db.sources.length, 1);
  assert.equal(changed.storage.copies.length, 1);

  const approved = fixture(t, { authorized: false });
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

  const retried = fixture(t, { authorized: false });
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

  const refreshed = fixture(t, {
    authorized: false,
    subtitles: false,
    probe: () => ({ width: 1280, height: 720 }),
  });
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  refreshed.db.trusted.add(ACTOR + "|movie|prowlarr/SyntheticSource");
  refreshed.db.searches.get(REQ)!.enabled = true;
  refreshed.db.searches.get(REQ)!.phase = "transferring";
  refreshed.db.searches.get(REQ)!.revision = SEARCH_REVISION + 1;
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.state, "held");
  assert.equal(refreshed.db.post.get(ASSET)!.error, "QUALITY_REVIEW");
  assert.equal(refreshed.db.steps.get(ASSET)!.revision, SEARCH_REVISION + 1);
  assert.equal(refreshed.db.post.get(ASSET)!.revision, SEARCH_REVISION + 1);
  assert.equal(refreshed.db.sources.length, 0);
  refreshed.db.trusted.clear();
  refreshed.db.discoveries.get(REQ + "|" + KEY)!.accepted = false;
  refreshed.db.searches.get(REQ)!.revision = SEARCH_REVISION + 2;
  await refreshed.post.reconcile();
  assert.equal(refreshed.db.post.get(ASSET)!.state, "held");
  assert.equal(refreshed.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(refreshed.db.steps.get(ASSET)!.revision, SEARCH_REVISION + 2);
  assert.equal(refreshed.db.post.get(ASSET)!.revision, SEARCH_REVISION + 2);
  assert.equal(refreshed.db.sources.length, 0);
  assert.equal(refreshed.storage.copies.length, 0);

  const identity = fixture(t, {
    authorized: false,
    releaseName: "Synthetic Feature 2020 1080p",
  });
  await identity.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  await identity.post.reconcile();
  assert.equal(identity.db.post.get(ASSET)!.state, "held");
  assert.equal(identity.db.post.get(ASSET)!.error, "IDENTITY_REVIEW");
  assert.equal(identity.db.sources.length, 0);
  assert.equal(identity.storage.copies.length, 0);
  identity.db.discoveries.get(REQ + "|" + KEY)!.release.name = "Synthetic Feature 2021 1080p";
  identity.db.advance(60_000);
  await identity.post.reconcile();
  assert.equal(identity.db.post.get(ASSET)!.state, "handed");
  assert.equal(identity.db.sources.length, 1);

  const pack = fixture(t, { authorized: false });
  const packDiscovery = pack.db.discoveries.get(REQ + "|" + KEY)!;
  packDiscovery.release.extra = true;
  packDiscovery.pack = false;
  await pack.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  await pack.post.reconcile();
  assert.equal(pack.db.post.get(ASSET)!.state, "held");
  assert.equal(pack.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(packDiscovery.pack, false);
  assert.equal(pack.db.sources.length, 0);
  assert.equal(pack.storage.copies.length, 0);
  const replay = await pack.db.control(ACTOR, `/stage ${SHORT} ${KEY_SHORT} CONFIRM`);
  assert.match(replay, /already authorized/);
  assert.equal(packDiscovery.pack, false);
  await pack.post.reconcile();
  assert.equal(pack.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(pack.db.sources.length, 0);
});

test("cancellation and revocation clear stage authorization without requiring standing trust", async (t) => {
  const cancelled = fixture(t, { authorized: false });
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

  const revoked = fixture(t, { authorized: false });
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

test("trusted source without one-time approval can hand off, but revoked trust stops without binding", async (t) => {
  const env = fixture(t, { accepted: false, enabled: true });
  env.db.trusted.add(ACTOR + "|movie|prowlarr/SyntheticSource");
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");

  const second = fixture(t, { accepted: false, enabled: true });
  second.db.trusted.add(ACTOR + "|movie|prowlarr/SyntheticSource");
  // Hold rights by disabling acquisition after measurement, then revoke trust through control.
  second.db.searches.get(REQ)!.enabled = false;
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

test("missing, stale and invalid movie subtitle sidecars are skipped while handoff retains pending language work", async (t) => {
  const missing = fixture(t, { subtitles: false });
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
  const stale = fixture(t, { subtitles: false });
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
  const recovered = fixture(t, { subtitles: false });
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

test("English-only subtitle evidence hands off by default while Spanish preference still requires Spanish", async (t) => {
  const english = fixture(t, { subtitles: false });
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

  const spanishEnglishOnly = fixture(t, { subtitles: false });
  spanishEnglishOnly.db.requests.get(REQ)!.subtitle_preference = "Spanish";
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

  const spanishComplete = fixture(t, { subtitles: false });
  spanishComplete.db.requests.get(REQ)!.subtitle_preference = "Spanish";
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

test("identity, selection and quality failures hold safely and can be repaired", async (t) => {
  const wrongYear = fixture(t, { releaseName: "Synthetic Feature 2020 1080p" });
  await wrongYear.post.reconcile();
  let row = wrongYear.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "IDENTITY_REVIEW");
  assert.equal(wrongYear.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(wrongYear.db.sources.length, 0);
  // Repairing identity evidence reuses the measured hash and proceeds.
  (wrongYear.db.discoveries.get(REQ + "|" + KEY)!.release as Record<string, unknown>).name =
    "Synthetic Feature 2021 1080p";
  wrongYear.db.advance(60_000);
  await wrongYear.post.reconcile();
  assert.equal(wrongYear.db.post.get(ASSET)!.state, "handed");

  // Selection metadata drift after prestaged is refused before any ingestion.
  const drift = fixture(t);
  drift.qb.set([videoFile({ priority: 0 }), subtitleFile({ priority: 1 })], "stoppedDL");
  await drift.post.reconcile();
  row = drift.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SELECTION_REVIEW");
  assert.equal(drift.db.sources.length, 0);
  assert.equal(drift.storage.copies.length, 0);
  drift.qb.set([videoFile(), subtitleFile()], "stoppedDL");
  drift.db.advance(60_000);
  await drift.post.reconcile();
  assert.equal(drift.db.post.get(ASSET)!.state, "handed");

  // Resolution claims must match measured metadata.
  const probe = { width: 1280, height: 720 };
  const quality = fixture(t, { probe: () => ({ ...probe }) });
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
  const failedProbe = fixture(t, {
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
  failedProbe.db.advance(60_000);
  await failedProbe.post.reconcile();
  row = failedProbe.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.ok(failedProbe.runtime.inspectCalls.length >= 3);

  // Tampering after measurement is detected by the verified copy, clears stale measurement,
  // and repair re-measures the changed bytes before handoff.
  const tampered = fixture(t, { authorized: false });
  await tampered.post.reconcile();
  assert.equal(tampered.db.post.get(ASSET)!.error, "RIGHTS_REVIEW");
  assert.equal(tampered.db.post.get(ASSET)!.hash, MOVIE_HASH);
  const changedMovie = Buffer.concat([MOVIE.subarray(0, MOVIE.length - 1), Buffer.from("!")]);
  const changedHash = digest(changedMovie);
  tampered.files.set(INCOMPLETE, changedMovie);
  tampered.db.discoveries.get(REQ + "|" + KEY)!.accepted = true;
  tampered.db.searches.get(REQ)!.enabled = true;
  await tampered.post.reconcile();
  row = tampered.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "CHECKSUM");
  assert.equal(row.hash, null);
  assert.equal(row.evidence, null);
  assert.equal(tampered.db.sources.length, 0);
  addSubtitles(tampered.files, { name: changedHash, sidecarHash: changedHash });
  tampered.db.advance(60_000);
  await tampered.post.reconcile();
  row = tampered.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(row.hash, changedHash);
  assert.equal(tampered.db.sources.length, 1);
});

test("duplicate content and conflicting destinations are held without overwriting", async (t) => {
  const duplicate = fixture(t);
  duplicate.db.discoveries.get(REQ + "|" + KEY)!.release.name = "Synthetic Feature 2021 1080p";
  // Existing library source holds the same measured bytes for another asset.
  const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  duplicate.db.assets.set(other, {
    id: other,
    title: TITLE,
    season: 1,
    unit: 2,
    state: "available",
    hash: MOVIE_HASH,
  });
  await duplicate.post.reconcile();
  let row = duplicate.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "DUPLICATE");
  assert.equal(row.hash, MOVIE_HASH);
  assert.equal(duplicate.db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(duplicate.db.sources.length, 0);
  assert.equal(duplicate.storage.copies.length, 0);
  // Removing the duplicate lets the exact measured evidence continue.
  duplicate.db.assets.delete(other);
  duplicate.db.advance(60_000);
  await duplicate.post.reconcile();
  assert.equal(duplicate.db.post.get(ASSET)!.state, "handed");

  const conflict = fixture(t);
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

test("cancellation, rejection and drive outage are safe through replay and recovery", async (t) => {
  const beforeCancel = fixture(t, { authorized: false });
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
  const racing = fixture(t);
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
  const rejected = fixture(t, { authorized: false });
  await rejected.post.reconcile();
  rejected.db.discoveries.get(REQ + "|" + KEY)!.accepted = true;
  rejected.db.searches.get(REQ)!.enabled = true;
  await rejected.db.control(ACTOR, "/reject " + SHORT + " " + KEY_SHORT);
  await rejected.staging.reconcile();
  await rejected.post.reconcile();
  row = rejected.db.post.get(ASSET)!;
  assert.equal(row.state, "stopped");
  assert.equal(row.error, "REJECTED");
  assert.equal(rejected.db.sources.length, 0);
  assert.equal(rejected.storage.copies.length, 0);

  // Drive outage preserves evidence and retries safely when the volume returns.
  const outage = fixture(t, { offline: true });
  await outage.post.reconcile();
  row = outage.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "VOLUME_OFFLINE");
  assert.equal(outage.db.sources.length, 0);
  assert.equal(outage.storage.copies.length, 0);
  outage.storage.setOffline(false);
  outage.db.advance(60_000);
  await outage.post.reconcile();
  row = outage.db.post.get(ASSET)!;
  assert.equal(row.state, "handed");
  assert.equal(outage.db.assets.get(ASSET)!.state, "queued");
  assert.equal(outage.db.sources.length, 1);
});

test("held rows rotate fairly so more than 25 early holds cannot starve newer eligible work", async (t) => {
  const env = fixture(t);
  env.db.clock = 5000;
  env.db.steps.get(ASSET)!.changed = 1000;
  const baseRelease = structuredClone(env.db.discoveries.get(REQ + "|" + KEY)!.release);
  const heldAssets: string[] = [];
  for (let i = 1; i <= 26; i++) {
    const request = "11111111-1111-4111-8111-" + String(i).padStart(12, "0");
    const asset = "22222222-2222-4222-8222-" + String(i).padStart(12, "0");
    const key = "aaaa00000000" + i.toString(16).padStart(12, "0");
    env.db.requests.set(request, { id: request, actor: ACTOR, title: TITLE, season: 1, units: [i] });
    env.db.searches.set(request, {
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: 0,
      expires: Date.now() + 86400000,
      summary: "Review source",
      enabled: true,
    });
    env.db.assets.set(asset, {
      id: asset,
      title: TITLE,
      season: 1,
      unit: i,
      state: "needs_source",
      hash: null,
    });
    env.db.discoveries.set(request + "|" + key, {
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
    env.db.steps.set(asset, {
      asset,
      request,
      key,
      state: STAGING.staged,
      progress: MOVIE.length,
      revision: SEARCH_REVISION,
      error: null,
      changed: i,
      progress_at: 0,
      failures: 0,
    });
    env.db.post.set(asset, {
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
      changed: i,
      measured_at: i,
      handed_at: null,
    });
    heldAssets.push(asset);
  }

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

test("crash after publishLarge before bind continues only from a verified Complete copy", async (t) => {
  const env = fixture(t);
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  const complete = "virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv";
  assert.ok(env.files.has(complete));
  const crash = () => {
    env.db.post.get(ASSET)!.state = "working";
    env.db.post.get(ASSET)!.handed_at = null;
    env.db.steps.get(ASSET)!.state = STAGING.staged;
    env.db.assets.get(ASSET)!.state = "needs_source";
    env.db.sources.length = 0;
    env.files.delete(INCOMPLETE);
  };
  crash();
  const copies = env.storage.copies.length;
  const inspect = env.runtime.inspectCalls.length;
  await new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb).reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed", env.db.post.get(ASSET)!.error ?? "no error");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, copies);
  assert.equal(env.runtime.inspectCalls.length, inspect + 2);

  const mismatch = fixture(t);
  await mismatch.post.reconcile();
  mismatch.db.post.get(ASSET)!.state = "working";
  mismatch.db.post.get(ASSET)!.handed_at = null;
  mismatch.db.steps.get(ASSET)!.state = STAGING.staged;
  mismatch.db.assets.get(ASSET)!.state = "needs_source";
  mismatch.db.sources.length = 0;
  mismatch.files.delete(INCOMPLETE);
  const tampered = Buffer.from(MOVIE);
  tampered[0] ^= 0xff;
  mismatch.files.set(complete, tampered);
  await new PostTransfer(mismatch.db.asState(), mismatch.storage.storage, mismatch.qb.qb).reconcile();
  assert.equal(mismatch.db.post.get(ASSET)!.state, "held");
  assert.equal(mismatch.db.post.get(ASSET)!.error, "CHECKSUM");
  assert.equal(mismatch.db.sources.length, 0);
});

test("additive approval during post-transfer is tolerated while cancel, revoke and reject still stop", async (t) => {
  const approved = fixture(t, { authorized: false });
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
    const env = fixture(t, { authorized: false });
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

test("held subtitle review does not rehash and another queued item progresses in the same loop", async (t) => {
  const env = fixture(t, { subtitles: false });
  env.db.titles.get(TITLE)!.kind = "tv";
  (env.db.discoveries.get(REQ + "|" + KEY)!.release as Record<string, unknown>).name =
    "Synthetic Feature S01E01 1080p";
  const REQ2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const ASSET2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const TITLE2 = "wikidata:Q900002";
  const KEY2 = "abcdef012345" + "6789abcdef02";
  env.db.titles.set(TITLE2, {
    id: TITLE2,
    name: "Synthetic Feature",
    year: 2021,
    kind: "movie",
    aliases: [],
  });
  env.db.requests.set(REQ2, { id: REQ2, actor: ACTOR, title: TITLE2, season: 1, units: [1] });
  env.db.searches.set(REQ2, {
    request: REQ2,
    phase: "review",
    attempt: 1,
    revision: SEARCH_REVISION,
    changed: 0,
    expires: Date.now() + 86400000,
    summary: "Review source",
    enabled: true,
  });
  env.db.assets.set(ASSET2, {
    id: ASSET2,
    title: TITLE2,
    season: 1,
    unit: 1,
    state: "needs_source",
    hash: null,
  });
  const secondRelease = structuredClone(env.db.discoveries.get(REQ + "|" + KEY)!.release);
  secondRelease.name = "Synthetic Feature 2021 1080p";
  env.db.discoveries.set(REQ2 + "|" + KEY2, {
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
  env.db.steps.set(ASSET2, {
    asset: ASSET2,
    request: REQ2,
    key: KEY2,
    state: STAGING.staged,
    progress: MOVIE.length,
    revision: SEARCH_REVISION,
    error: null,
    changed: 1,
    progress_at: 0,
    failures: 0,
  });
  env.db.steps.get(ASSET)!.changed = 0;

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

test("subtitle evidence fingerprint notices a late-sorting sidecar beyond 4000 characters", async (t) => {
  const env = fixture(t, { subtitles: false });
  env.db.titles.get(TITLE)!.kind = "tv";
  (env.db.discoveries.get(REQ + "|" + KEY)!.release as Record<string, unknown>).name =
    "Synthetic Feature S01E01 1080p";
  const complete = ["virtual", "Downloads", "Complete"];
  for (let i = 0; i < 300; i++)
    env.files.set([...complete, "a" + String(i).padStart(3, "0") + ".json"].join("/"), Buffer.from("x"));
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  const firstDue = row.next_attempt_at!;
  env.db.advance(10_000);
  env.files.set([...complete, "zzzz.json"].join("/"), Buffer.from("y"));
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.next_attempt_at, env.db.time + 30_000);
  assert.ok(row.next_attempt_at! > firstDue);
});

test("held rows use durable growing backoff, owner retry and new subtitle evidence recheck promptly", async (t) => {
  const env = fixture(t, { subtitles: false });
  env.db.titles.get(TITLE)!.kind = "tv";
  (env.db.discoveries.get(REQ + "|" + KEY)!.release as Record<string, unknown>).name =
    "Synthetic Feature S01E01 1080p";
  await env.post.reconcile();
  let row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at, env.db.time + 30_000);
  const bytes = env.runtime.reads.bytes;
  const probes = env.runtime.inspectCalls.length;
  for (let i = 0; i < 10; i++) await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 1);
  assert.equal(env.runtime.reads.bytes, bytes);
  assert.equal(env.runtime.inspectCalls.length, probes);
  env.db.advance(30_000);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 2);
  assert.equal(row.next_attempt_at, env.db.time + 60_000);
  assert.equal(env.runtime.reads.bytes, bytes);
  env.db.advance(60_000);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 3);
  assert.equal(row.next_attempt_at, env.db.time + 120_000);

  assert.match(await env.db.control(ACTOR, `/retry ${SHORT}`), /Search queued again/);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "held");
  assert.equal(row.error, "SUBTITLE_REVIEW");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at, env.db.time + 30_000);

  addSubtitles(env.files);
  await env.post.reconcile();
  row = env.db.post.get(ASSET)!;
  assert.equal(row.state, "handed", row.error ?? "no error");
  assert.equal(env.db.sources.length, 1);
});

test("an animeMovie row already held for SUBTITLE_REVIEW is picked up after the upgrade without a new download", async (t) => {
  const env = fixture(t, { subtitles: false, audioLanguage: "jpn" });
  env.db.titles.get(TITLE)!.kind = "animeMovie";
  env.db.post.set(ASSET, {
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
    changed: 1,
    measured_at: 1,
    handed_at: null,
    next_attempt_at: null,
    subtitle_probe: null,
  });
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

test("concurrent reconciliation is serialized and crashed handoff replay is idempotent", async (t) => {
  const env = fixture(t);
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
  assert.equal(env.db.sources.length, 0);
  releaseCopy?.();
  await first;
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.db.assets.get(ASSET)!.state, "queued");

  // Crash after bind committed but before post_transfers/handoff markers update.
  const crashed = fixture(t);
  await crashed.post.reconcile();
  assert.equal(crashed.db.post.get(ASSET)!.state, "handed");
  // Simulate the persisted pre-crash state: bind effects are durable but post row is still working.
  crashed.db.post.get(ASSET)!.state = "working";
  crashed.db.post.get(ASSET)!.handed_at = null;
  crashed.db.steps.get(ASSET)!.state = STAGING.staged;
  const sourceCount = crashed.db.sources.length;
  const copyCount = crashed.storage.copies.length;
  await new PostTransfer(crashed.db.asState(), crashed.storage.storage, crashed.qb.qb).reconcile();
  assert.equal(crashed.db.post.get(ASSET)!.state, "handed");
  assert.equal(crashed.db.steps.get(ASSET)!.state, "bound");
  assert.equal(crashed.db.sources.length, sourceCount);
  assert.equal(crashed.storage.copies.length, copyCount);

  // Crash before bind leaves no source; replay measures and binds once.
  const retry = fixture(t);
  await retry.post.reconcile();
  assert.equal(retry.db.sources.length, 1);
  const copies = retry.storage.copies.length;
  retry.db.post.get(ASSET)!.state = "working";
  retry.db.steps.get(ASSET)!.state = STAGING.staged;
  // Restore pre-bind asset state and remove source to represent an interrupted handoff.
  retry.db.assets.get(ASSET)!.state = "needs_source";
  retry.db.sources.length = 0;
  await retry.post.reconcile();
  assert.equal(retry.db.post.get(ASSET)!.state, "handed");
  assert.equal(retry.db.sources.length, 1);
  assert.equal(retry.storage.copies.length, copies);
});

test("post-transfer alerts deduplicate across replay and restart, stay safe and distinguish handoff from availability", async (t) => {
  const env = fixture(t, { subtitles: false });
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
  await new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb).reconcile();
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
  await new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb).reconcile();
  assert.equal(env.db.alerts.length, beforeHanded);
  assert.equal(pending().length, 1);
});

test("post-transfer probes verify requested movie audio and surface mismatch or unknown without waiting for subtitles", async (t) => {
  const mismatch = fixture(t, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  mismatch.db.requests.get(REQ)!.audio_preference = "Spanish";
  mismatch.db.requests.get(REQ)!.subtitle_preference = "English";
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

  const matched = fixture(t, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "spa", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  matched.db.requests.get(REQ)!.audio_preference = "Spanish";
  await matched.post.reconcile();
  const matchedAlert = matched.db.alerts.filter((a) => a.sent === null).at(-1);
  assert.ok(matchedAlert);
  assert.match(matchedAlert.body, /Audio preference: Spanish audio matched \(probed streams: Spanish\)/);

  const original = fixture(t, {
    subtitles: false,
    probe: () => ({ audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }] }),
  });
  original.db.requests.get(REQ)!.audio_preference = "original";
  await original.post.reconcile();
  const originalAlert = original.db.alerts.filter((a) => a.sent === null).at(-1);
  assert.ok(originalAlert);
  assert.match(originalAlert.body, /Audio preference: Original audio unknown/);
});

test("post-transfer hold notifications contain only fixed safe text and actionable codes", async (t) => {
  const env = fixture(t, { releaseName: "Synthetic Feature 2020 /private/token=secret 1080p" });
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

test("pending post-transfer alerts are suppressed on cancellation and stale revisions", async (t) => {
  const stale = fixture(t, { authorized: false });
  await stale.post.reconcile();
  assert.equal(stale.db.alerts.filter((a) => a.sent === null).length, 1);
  stale.db.searches.get(REQ)!.revision++;
  await suppressStalePostAlerts(stale.db.asState());
  assert.equal(stale.db.alerts.filter((a) => a.sent === null).length, 0);

  const cancelled = fixture(t, { authorized: false });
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

function telegramApprovalFixture(t: test.TestContext, kind: "movie" | "tv" | "anime" | "animeMovie") {
  const db = new MemoryDB();
  db.steps.delete(ASSET);
  db.post.clear();
  db.sources.length = 0;
  db.discoveries.clear();
  db.logs.length = 0;
  db.alerts.length = 0;
  const title: Title =
    kind === "movie"
      ? { id: TITLE, name: "Synthetic Feature", year: 2021, kind, aliases: [] }
      : kind === "tv"
        ? { id: TITLE, name: "Harbor Ledger", year: 2026, kind, aliases: [] }
        : kind === "anime"
          ? { id: TITLE, name: "Star Ferry", year: 2026, kind, aliases: [] }
          : { id: TITLE, name: "Star Ferry Voyage", year: 2027, kind, aliases: [] };
  db.titles.set(TITLE, title);
  db.requests.set(REQ, { id: REQ, actor: ACTOR, title: TITLE, season: 1, units: [1] });
  db.searches.set(REQ, {
    request: REQ,
    phase: "review",
    attempt: 1,
    revision: SEARCH_REVISION,
    changed: 0,
    expires: Date.now() + 86400000,
    summary: "Review source",
    enabled: false,
  });
  db.assets.set(ASSET, {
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
  db.discoveries.set(REQ + "|" + key, {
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
  const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
  addSubtitles(files);
  const runtimeEnv = runtime(t, { files, audioLanguage: kind.startsWith("anime") ? "jpn" : "eng" });
  const storageEnv = fakeStorage(files);
  const qbEnv = fakeQb();
  qbEnv.set(
    [videoFile({ progress: 0, priority: 1 }), subtitleFile({ progress: 0, priority: 0 })],
    "stoppedDL",
  );
  const staging = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  const post = new PostTransfer(db.asState(), storageEnv.storage, qbEnv.qb);
  return {
    db,
    files,
    runtime: runtimeEnv,
    storage: storageEnv,
    qb: qbEnv,
    staging,
    post,
    key,
    title,
    release,
  };
}

test("Telegram one-time approval flows movie, TV and anime rows through planning, staging and verified post-transfer", async (t) => {
  for (const kind of ["movie", "tv", "anime", "animeMovie"] as const) {
    const env = telegramApprovalFixture(t, kind);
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

test("one-time approval does not reach planning or transfer when stored identity or hash integrity fails", async (t) => {
  const env = telegramApprovalFixture(t, "tv");
  assert.match(await env.db.control(ACTOR, `/approve ${REQ} ${env.key}`), /^Approved /);
  const discovery = env.db.discoveries.get(REQ + "|" + env.key)!;
  discovery.release.infoHash = "C".repeat(40);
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
  assert.equal(transportCalls.length, 0);
  assert.equal(env.db.steps.size, 0);
  assert.equal(env.db.sources.length, 0);
  assert.equal(env.db.trusted.size, 0);
  assert.equal(env.db.searches.get(REQ)!.phase, "review");

  const wrongEpisode = telegramApprovalFixture(t, "anime");
  assert.match(
    await wrongEpisode.db.control(ACTOR, `/approve ${REQ} ${wrongEpisode.key}`),
    /^Approved /,
  );
  wrongEpisode.db.discoveries.get(REQ + "|" + wrongEpisode.key)!.release.name =
    "Star Ferry S01E02 1080p BD";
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
  assert.equal(wrongEpisode.db.steps.size, 0);
  assert.equal(wrongEpisode.db.sources.length, 0);
  assert.equal(wrongEpisode.db.searches.get(REQ)!.phase, "review");
});

test("season pack approval stages only requested episodes, publishes each, and later episode reuses the same hash without deselection", async (t) => {
  const db = new MemoryDB();
  const title: Title = {
    id: "harness:season-pack-tv",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  };
  db.titles.set(title.id, title);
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
    db.requests.set(request, { id: request, actor: ACTOR, title: title.id, season: 1, units: [unit] });
    db.searches.set(request, {
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: 0,
      expires: Date.now() + 86400000,
      summary: "Review source",
      enabled: false,
    });
    db.assets.set(asset, {
      id: asset,
      title: title.id,
      season: 1,
      unit,
      state: "needs_source",
      hash: null,
    });
    db.discoveries.set(request + "|" + key, {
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
  runtime(t, { files });
  const storageEnv = fakeStorage(files);
  storageEnv.setMoveOnPublish(true);
  const qbEnv = fakeQb();
  const episodeFiles = (first: Partial<StageFile>, second: Partial<StageFile>): StageFile[] => [
    { name: path1, index: 0, priority: 0, progress: 0, size: e1.length, ...first },
    { name: path2, index: 1, priority: 0, progress: 0, size: e2.length, ...second },
  ];
  qbEnv.set(episodeFiles({}, {}), "stoppedDL");
  const staging = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  const post = new PostTransfer(db.asState(), storageEnv.storage, qbEnv.qb);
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

test("partly owned season restarts during checking and accepts a new approval before the final episode", async (t) => {
  const db = new MemoryDB();
  const title: Title = {
    id: "harness:partly-owned-tv",
    name: "Harbor Ledger",
    year: 2030,
    kind: "tv",
    aliases: [],
    seasons: [{ total: 8, released: 8 }],
  };
  db.titles.set(title.id, title);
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
  db.assets.set(A1, {
    id: A1,
    title: title.id,
    season: 1,
    unit: 1,
    state: "available",
    hash: "1".repeat(64),
  });
  db.sources.push({
    asset: A1,
    hash: "1".repeat(64),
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
    db.requests.set(request, { id: request, actor: ACTOR, title: title.id, season: 1, units: [unit] });
    db.searches.set(request, {
      request,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: 0,
      expires: Date.now() + 86400000,
      summary: "Review source",
      enabled: false,
    });
    db.assets.set(asset, {
      id: asset,
      title: title.id,
      season: 1,
      unit,
      state: "needs_source",
      hash: null,
    });
    db.discoveries.set(request + "|" + key, {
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
  const e1 = Buffer.from("partly owned season episode one synthetic video bytes");
  const e2 = Buffer.from("partly owned season episode two different synthetic bytes!");
  const e3 = Buffer.from("partly owned season episode three final synthetic bytes");
  const h1 = digest(e1);
  const h2 = digest(e2);
  const h3 = digest(e3);
  db.assets.get(A1)!.hash = h1;
  db.sources[0].hash = h1;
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
  runtime(t, { files });
  const storageEnv = fakeStorage(files);
  const qbEnv = fakeQb();
  const episodeFiles = (
    first: Partial<StageFile>,
    second: Partial<StageFile>,
    third: Partial<StageFile>,
  ): StageFile[] => [
    { name: path1, index: 0, priority: 0, progress: 0, size: e1.length, ...first },
    { name: path2, index: 1, priority: 0, progress: 0, size: e2.length, ...second },
    { name: path3, index: 2, priority: 0, progress: 0, size: e3.length, ...third },
  ];
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, {}, {}), "stoppedDL");
  const staging = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  const post = new PostTransfer(db.asState(), storageEnv.storage, qbEnv.qb);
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
  const step2 = db.steps.get(A2);
  assert.ok(step2);
  assert.equal(step2.state, STAGING.preparing);
  qbEnv.setStartPending(true);
  await staging.reconcile();
  assert.equal(step2.state, STAGING.preparing);
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1]);
  assert.equal(qbEnv.state, "checkingResumeData");

  // Restart during checking keeps the step pending and preserves the selection.
  const restarted = new Staging(db.asState(), storageEnv.storage, qbEnv.qb);
  await restarted.reconcile();
  assert.equal(step2.state, STAGING.preparing);
  assert.equal(step2.error, null);
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1]);

  // A new approval for the final episode arrives before E02 finishes; shared hash
  // ownership defers it without losing the approval.
  assert.match(await db.control(ACTOR, `/approve ${R3} ${key}`), /^Approved /);
  await searches.run(R3);
  assert.equal(db.steps.has(A3), false);
  assert.match(db.searches.get(R3)!.summary, /Another transfer/);

  // E02 finishes after the restart and hands off; E03 then reuses the same hash.
  qbEnv.setStartPending(false);
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, {}, {}), "stoppedDL");
  await restarted.reconcile();
  assert.equal(step2.state, STAGING.downloading);
  qbEnv.set(episodeFiles({ progress: 1, priority: 1 }, { progress: 1, priority: 1 }, {}), "downloading");
  await restarted.reconcile();
  assert.equal(step2.state, STAGING.staged);
  await post.reconcile();
  assert.equal(db.post.get(A2)!.state, "handed");
  assert.equal(step2.state, "bound");
  assert.equal(db.sources.length, 2);

  await searches.run(R3);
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
  await restarted.reconcile();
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
  await restarted.reconcile();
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

test("DV_REVIEW and failed validations hold the staged item untouched without moving or deleting it", async (t) => {
  const env = fixture(t, {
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

test("held DV_REVIEW waits for owner /retry without hourly retries, alerts or DB churn", async (t) => {
  let report = { action: "review enhancement-layer loss" };
  const env = fixture(t, { probe: () => report });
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
  const postUpdates = () =>
    env.db.queries.filter((query) => query.startsWith("update post_transfers")).length;
  const updatesBefore = postUpdates();

  // Compatibility metadata cannot repair itself. Even after the probe would pass,
  // the held row must not be retried, alerted or rewritten until the owner asks.
  report = { action: "preserve" };
  for (let hour = 0; hour < 48; hour++) {
    env.db.advance(3_600_000);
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
  assert.equal(postUpdates(), updatesBefore);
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

test("owner /retry on a still-incompatible DV_REVIEW makes one attempt and waits again", async (t) => {
  const env = fixture(t, {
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
  env.db.advance(3_600_000);
  assert.equal(await env.post.reconcile(), 0);
  row = env.db.post.get(ASSET)!;
  assert.equal(row.attempts, 1);
  assert.equal(row.changed, changed);
  assert.equal(env.runtime.inspectCalls.length, inspectCalls);
});

test("finished single-file torrent is forgotten without deleting published files", async (t) => {
  const env = fixture(t);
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

test("crash between moving the file and forgetting the torrent finishes forget on the next run", async (t) => {
  const env = fixture(t);
  env.storage.setMoveOnPublish(true);
  const forget = env.qb.qb.forget;
  (env.qb.qb as unknown as { forget?: unknown }).forget = undefined;
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.deepEqual(env.qb.forgetCalls, []);
  (env.qb.qb as unknown as { forget?: unknown }).forget = forget;
  const copies = env.storage.copies.length;
  env.db.post.get(ASSET)!.state = "working";
  env.db.post.get(ASSET)!.handed_at = null;
  env.db.steps.get(ASSET)!.state = STAGING.staged;
  env.db.assets.get(ASSET)!.state = "needs_source";
  env.db.sources.length = 0;
  env.files.delete(INCOMPLETE);
  await new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb).reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, copies);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  assert.equal(env.qb.present, false);
});

test("failed forget does not fail or repeat the import", async (t) => {
  const env = fixture(t);
  env.qb.setForgetError(new Error("QBIT_FORGET_FAILED"));
  await env.post.reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
  assert.equal(env.qb.present, true);
  assert.equal(env.files.has("virtual/Downloads/Complete/" + MOVIE_HASH + ".mkv"), true);
  await new PostTransfer(env.db.asState(), env.storage.storage, env.qb.qb).reconcile();
  assert.equal(env.db.post.get(ASSET)!.state, "handed");
  assert.equal(env.db.sources.length, 1);
  assert.equal(env.storage.copies.length, 1);
  assert.deepEqual(env.qb.forgetCalls, [HASH]);
});
