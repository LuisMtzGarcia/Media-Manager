import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { Requests } from "../packages/core/requests";
import {
  stagingError,
  Staging,
  selectEpisodes,
  selectFeature,
  STAGING,
  stagingUsage,
  seasonEpisodes,
  type StageFile,
} from "../packages/core/staging";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { QBittorrent } from "../packages/core/transfer";
import type { Title } from "../packages/core/catalog";

const HASH = "c".repeat(40);
const KEY = "abcdef012345" + "6789abcdef01";
const REQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ASSET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TITLE = "wikidata:Q900001";
const MANAGED = "D:\\MediaManager\\Downloads\\Incomplete";
const SEARCH_REVISION = 3;

type RequestRow = { id: string; actor: string; title: string; season: number; units: number[] };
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
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Record<string, unknown>;
  decision: Record<string, unknown>;
  attempt: number;
  rejected: boolean;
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

class MemoryDB {
  clock = 0;
  titles = new Map<string, Title & { retired?: boolean; generated?: boolean }>();
  requests = new Map<string, RequestRow>();
  searches = new Map<string, SearchRow>();
  assets = new Map<string, AssetRow>();
  discoveries = new Map<string, DiscoveryRow>();
  steps = new Map<string, StepRow>();
  trusted = new Set<string>();
  conversations = new Map<string, Record<string, unknown>>();
  messages = new Map<string, unknown>();
  selections = new Map<string, Set<number>>();
  logs: { request: string; code: string; detail: string }[] = [];
  queries: string[] = [];
  sources: unknown[] = [];
  constructor(kind: Title["kind"] = "movie") {
    this.titles.set(TITLE, {
      id: TITLE,
      name: "Synthetic Feature",
      year: 2021,
      kind,
      aliases: [],
    });
    this.requests.set(REQ, {
      id: REQ,
      actor: "telegram:42",
      title: TITLE,
      season: 1,
      units: [1],
    });
    this.searches.set(REQ, {
      request: REQ,
      phase: "review",
      attempt: 1,
      revision: SEARCH_REVISION,
      changed: 0,
      expires: Date.now() + 86400000,
      summary: "Review source",
      enabled: false,
    });
    this.assets.set(ASSET, {
      id: ASSET,
      title: TITLE,
      season: 1,
      unit: 1,
      state: "needs_source",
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
        bytes: 5000,
        seeds: 5,
        issuer: "SyntheticSource",
      },
      decision: { key: KEY, outcome: "review", reasons: ["needs authorized file manifest"] },
      attempt: 1,
      rejected: false,
      accepted: false,
      pack: false,
      priority: 0,
    });
  }
  tick() {
    return Date.now() + ++this.clock;
  }
  ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }
  searchRow(request: string) {
    const s = this.searches.get(request);
    const r = this.requests.get(request);
    const t = r ? this.titles.get(r.title) : undefined;
    if (!s || !r || !t) return undefined;
    return {
      ...s,
      actor: r.actor,
      season: r.season,
      title: r.title,
      units: r.units,
      catalog_year: String(t.year),
      name: t.name,
      kind: t.kind,
      title_data: structuredClone(t),
      expired: s.expires <= Date.now(),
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
    if (/s\.(?:units|actor)\b/i.test(sql)) throw Error("WRONG_OWNER_SOURCE");
    if (low.startsWith("select 1 from owner_channels")) {
      const actor = String(params[0]);
      const allowed = /^telegram:[0-9]+$/.test(actor) || actor === "web:owner";
      return this.ok(allowed ? [{ ok: 1 }] : [], allowed ? 1 : 0);
    }
    if (low.startsWith("select file_index from season_pack_selections where hash=$1")) {
      const indexes = [...(this.selections.get(String(params[0])) ?? [])].sort((a, b) => a - b);
      return this.ok(
        indexes.map((file_index) => ({ file_index })),
        indexes.length,
      );
    }
    if (
      low.startsWith(
        "insert into season_pack_selections(hash,file_index) select $1::text, unnest($2::int[])",
      )
    ) {
      const hash = String(params[0]);
      const existing = this.selections.get(hash) ?? new Set<number>();
      for (const index of params[1] as number[]) existing.add(Number(index));
      this.selections.set(hash, existing);
      return this.ok([], 1);
    }
    if (low.startsWith("insert into conversations")) {
      const actor = String(params[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return this.ok([], 0);
    }
    if (low.startsWith("select context from conversations"))
      return this.ok([{ context: structuredClone(this.conversations.get(String(params[0])) ?? {}) }]);
    if (low.startsWith("select reply from messages")) {
      const key = String(params[0]) + "|" + String(params[1]);
      return this.messages.has(key)
        ? this.ok([{ reply: structuredClone(this.messages.get(key)) }])
        : this.ok([], 0);
    }
    if (low.startsWith("update conversations set context")) {
      this.conversations.set(String(params[1]), structuredClone(params[0] as Record<string, unknown>));
      return this.ok([], 1);
    }
    if (low.startsWith("insert into messages values")) {
      this.messages.set(String(params[0]) + "|" + String(params[1]), structuredClone(params[2]));
      return this.ok([], 1);
    }
    if (low.startsWith("select intake_id from comic_intake_questions")) return this.ok([], 0);
    if (low.startsWith("delete from comic_intake_questions")) return this.ok([], 0);
    if (low.startsWith("select actor,topic,mid,kind from request_messages where request=$1"))
      return this.ok([], 0);
    if (low.startsWith("delete from telegram_outbox where request=$1 and mid like 'reqmsg_%'"))
      return this.ok([], 0);
    if (low.startsWith("delete from web_outbox where request=$1 and mid like 'reqmsg_%'"))
      return this.ok([], 0);
    if (low.startsWith("insert into events")) return this.ok([], 1);
    if (low.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(params[0]));
      return title ? this.ok([{ data: structuredClone(title) }]) : this.ok([], 0);
    }
    if (low.startsWith("select s.*,r.actor,r.season,r.title,r.units")) {
      const actor = String(params[0]);
      const pattern = String(params[1]);
      const prefix = pattern.endsWith("%") ? pattern.slice(0, -1) : pattern;
      const rows = [...this.searches.values()]
        .filter((search) => {
          const request = this.requests.get(search.request);
          return request && request.actor === actor && search.request.startsWith(prefix);
        })
        .sort((a, b) => b.changed - a.changed)
        .slice(0, 15)
        .map((search) => this.searchRow(search.request));
      return this.ok(rows, rows.length);
    }
    if (
      low.startsWith(
        "select a.key,a.state,a.progress,a.error from acquisition_steps a join discoveries d",
      )
    ) {
      const prefix = String(params[1]).replace(/%$/, "");
      const rows = [...this.steps.values()]
        .filter((step) => {
          if (step.request !== params[0] || !step.key.startsWith(prefix)) return false;
          const discovery = this.discoveries.get(step.request + "|" + step.key);
          return (
            discovery?.attempt === Number(params[2]) &&
            [
              STAGING.preparing,
              STAGING.downloading,
              STAGING.staged,
              STAGING.stopping,
              STAGING.stopped,
              STAGING.failed,
            ].includes(step.state as never)
          );
        })
        .sort((a, b) => a.key.localeCompare(b.key))
        .slice(0, 2)
        .map((step) => ({
          key: step.key,
          state: step.state,
          progress: step.progress,
          error: step.error,
        }));
      return this.ok(rows, rows.length);
    }
    if (low.startsWith("select * from discoveries where request=$1 and key like $2 and attempt=$3")) {
      const prefix = String(params[1]).replace(/%$/, "");
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === params[0] && row.key.startsWith(prefix) && row.attempt === Number(params[2]),
        )
        .sort((a, b) => a.key.localeCompare(b.key))
        .slice(0, 2)
        .map((row) => structuredClone(row));
      return this.ok(rows, rows.length);
    }
    if (
      low.startsWith("select * from discoveries where request=$1 and key like $2 and (attempt=$3 or $4)")
    ) {
      const prefix = String(params[1]).replace(/%$/, "");
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === params[0] &&
            row.key.startsWith(prefix) &&
            (row.attempt === Number(params[2]) || !!params[3]),
        )
        .sort((a, b) => a.key.localeCompare(b.key))
        .slice(0, 2)
        .map((row) => structuredClone(row));
      return this.ok(rows, rows.length);
    }
    if (low.startsWith("select * from discoveries where request=$1 and attempt=$2 order")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === params[0] && row.attempt === Number(params[1]))
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .slice(Number(params[2] ?? 0) * 6, Number(params[2] ?? 0) * 6 + 6)
        .map((row) => structuredClone(row));
      return this.ok(rows, rows.length);
    }
    if (low.startsWith("select id,state from assets where title=$1 and season=$2 and unit=$3")) {
      const row = [...this.assets.values()].find(
        (asset) =>
          asset.title === params[0] &&
          asset.season === Number(params[1]) &&
          asset.unit === Number(params[2]),
      );
      return row ? this.ok([{ id: row.id, state: row.state }]) : this.ok([], 0);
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
    if (low.startsWith("update discoveries set accepted=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.accepted = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set accepted=false where request=$1 and key=$2")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.accepted = false;
      return this.ok([], 1);
    }
    if (low.startsWith("update requests set auto_approve=false")) return this.ok([], 1);
    if (low.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (low.startsWith("update requests set auto_approve=false,auto_approve_basis=null where id=$1"))
      return this.ok([], 1);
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
      low.startsWith(
        "select state,error,request,key,revision,evidence from post_transfers where asset=$1",
      )
    ) {
      return this.ok([], 0);
    }
    if (
      low.startsWith(
        "insert into acquisition_steps(asset,request,key,state,revision,progress,error,changed,progress_at) values($1,$2,$3,'preparing',$4,0,null,now(),now())",
      )
    ) {
      const asset = String(params[0]);
      if (this.steps.has(asset)) throw Error("DUPLICATE_STEP");
      this.steps.set(asset, {
        asset,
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
    if (low.startsWith("update acquisition_steps set state='preparing',revision=$4")) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        ![STAGING.stopped, STAGING.failed].includes(row.state as never)
      )
        return this.ok([], 0);
      row.state = STAGING.preparing;
      row.revision = Number(params[3]);
      row.progress = 0;
      row.error = null;
      row.failures = 0;
      row.changed = this.tick();
      row.progress_at = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("insert into search_log(request,code,detail)")) {
      this.logs.push({
        request: String(params[0]),
        code: String(params[1]),
        detail: String(params[2]),
      });
      return this.ok([], 1);
    }
    if (low.startsWith("update search_alerts set sent=now()")) return this.ok([], 1);
    if (low.startsWith("update searches set phase='cancelled'")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.phase = "cancelled";
      row.revision++;
      row.summary = "Search cancelled";
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (low.startsWith("update searches set phase=$2,due=now()")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.phase = String(params[1]);
      row.summary = String(params[2]);
      row.revision++;
      row.changed = this.tick();
      if (row.expires <= Date.now()) row.expires = Date.now() + 86400000;
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='prestop',error='cancelled',changed=now() where request=$1 and state in",
      )
    ) {
      const states = this.stateList(sql);
      for (const row of this.steps.values())
        if (row.request === params[0] && states.includes(row.state)) {
          row.state = STAGING.stopping;
          row.error = "CANCELLED";
          row.changed = this.tick();
        }
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='prestop',error='revoked',changed=now() where request=$1 and key=$2 and state in",
      )
    ) {
      const states = this.stateList(sql);
      for (const row of this.steps.values())
        if (row.request === params[0] && row.key === params[1] && states.includes(row.state)) {
          row.state = STAGING.stopping;
          row.error = "REVOKED";
          row.changed = this.tick();
        }
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='prestop',error='rejected',changed=now() where request=$1 and key=$2 and state in",
      )
    ) {
      const states = this.stateList(sql);
      for (const row of this.steps.values())
        if (row.request === params[0] && row.key === params[1] && states.includes(row.state)) {
          row.state = STAGING.stopping;
          row.error = "REJECTED";
          row.changed = this.tick();
        }
      return this.ok([], 1);
    }
    if (low.startsWith("delete from trusted_sources where actor=$1 and kind=$2 and identity=$3")) {
      const id = [params[0], params[1], params[2]].join("|");
      const existed = this.trusted.delete(id);
      return this.ok([], existed ? 1 : 0);
    }
    if (low.startsWith("insert into trusted_sources values($1,$2,$3)")) {
      this.trusted.add([params[0], params[1], params[2]].join("|"));
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set pack=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.pack = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update searches set enabled=true where request=$1")) {
      const row = this.searches.get(String(params[0]));
      if (!row) return this.ok([], 0);
      row.enabled = true;
      return this.ok([], 1);
    }
    if (low.startsWith("update discoveries set rejected=true")) {
      const row = this.discoveries.get(String(params[0]) + "|" + String(params[1]));
      if (!row) return this.ok([], 0);
      row.rejected = true;
      row.accepted = false;
      row.pack = false;
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "select a.asset,a.request,a.key,a.state,a.progress,a.progress_at,a.revision,a.error,",
      )
    ) {
      const match = sql.match(/where a\.state in \(([^)]+)\)/i);
      const states = match ? [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]) : [];
      const rows = [...this.steps.values()]
        .filter((step) => states.includes(step.state))
        .flatMap((step) => {
          const search = this.searches.get(step.request);
          const request = this.requests.get(step.request);
          const title = request ? this.titles.get(request.title) : undefined;
          const asset = this.assets.get(step.asset);
          const discovery = this.discoveries.get(step.request + "|" + step.key);
          if (!search || !request || !title || !asset || !discovery) return [];
          return [
            {
              asset: step.asset,
              request: step.request,
              key: step.key,
              state: step.state,
              progress: step.progress,
              progress_at: step.progress_at,
              revision: step.revision,
              error: step.error,
              changed: step.changed,
              phase: search.phase,
              expired: search.expires <= Date.now(),
              attempt: search.attempt,
              srevision: search.revision,
              units: request.units,
              actor: request.actor,
              title: request.title,
              season: request.season,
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
            },
          ];
        })
        .sort((a, b) => {
          const left = this.steps.get(a.asset)?.changed ?? 0;
          const right = this.steps.get(b.asset)?.changed ?? 0;
          return left - right || a.asset.localeCompare(b.asset);
        })
        .slice(0, 25);
      return this.ok(rows, rows.length);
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
      const request = this.requests.get(step.request);
      const title = request ? this.titles.get(request.title) : undefined;
      const asset = this.assets.get(step.asset);
      const discovery = this.discoveries.get(step.request + "|" + step.key);
      if (
        !search ||
        !request ||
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
        (title.kind !== "movie" &&
          !/^telegram:[0-9]+$/.test(request.actor) &&
          request.actor !== "web:owner") ||
        title.retired ||
        title.generated ||
        request.actor !== params[5] ||
        asset.title !== request.title ||
        asset.season !== request.season ||
        !request.units.includes(asset.unit) ||
        asset.state !== "needs_source" ||
        request.units.length !== 1
      )
        return this.ok([], 0);
      return this.ok([{ ok: 1 }], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set progress=$5,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state=$6",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== params[5]
      )
        return this.ok([], 0);
      row.progress = Number(params[4]);
      row.error = null;
      row.changed = this.tick();
      row.progress_at = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set error=$5,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state=$6",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== params[5]
      )
        return this.ok([], 0);
      row.error = (params[4] as string | null) ?? null;
      row.changed = this.tick();
      return this.ok([], 1);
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
    if (
      low.startsWith(
        "update acquisition_steps set state='prefailed',error=$5,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state in",
      )
    ) {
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
    if (
      low.startsWith(
        "update acquisition_steps set state='prestaged',progress=$5,error=null,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='preparing'",
      )
    ) {
      const row = this.steps.get(String(params[0]));
      if (
        !row ||
        row.request !== params[1] ||
        row.key !== params[2] ||
        row.revision !== Number(params[3]) ||
        row.state !== STAGING.preparing
      )
        return this.ok([], 0);
      row.state = STAGING.staged;
      row.progress = Number(params[4]);
      row.error = null;
      row.changed = this.tick();
      return this.ok([], 1);
    }
    if (
      low.startsWith(
        "update acquisition_steps set state='predownloading',progress=$5,error=null,changed=now(),progress_at=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='preparing'",
      )
    ) {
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
    if (
      low.startsWith(
        "update acquisition_steps set progress=$5,error=null,changed=now(),progress_at=case when $5>progress then now() else progress_at end where asset=$1 and request=$2 and key=$3 and revision=$4 and state='predownloading'",
      )
    ) {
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
    if (
      low.startsWith(
        "update acquisition_steps set state='prestaged',progress=$5,error=null,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state='predownloading'",
      )
    ) {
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
    if (low.startsWith("select state,progress,error from acquisition_steps where request=$1")) {
      const rows = [...this.steps.values()]
        .filter((step) => step.request === params[0])
        .sort((a, b) => a.asset.localeCompare(b.asset))
        .slice(0, 6)
        .map((step) => ({ state: step.state, progress: step.progress, error: step.error }));
      return this.ok(rows, rows.length);
    }
    if (low.startsWith("insert into sources")) {
      this.sources.push(params);
      throw Error("UNEXPECTED_PUBLICATION");
    }
    throw Error("UNEXPECTED_SQL: " + sql);
  };
  pool = { query: this.query };
  private stateList(sql: string) {
    const match = sql.match(/state in \(([^)]+)\)/i);
    return match ? [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]) : [];
  }
  tx = async <T>(fn: (db: PoolClient) => Promise<T>): Promise<T> => {
    return fn({ query: this.query } as unknown as PoolClient);
  };
  asState() {
    return this as unknown as State;
  }
}

function fakeStorage() {
  let offline = false;
  const verifies: string[] = [];
  const storage = {
    verify: async () => {
      verifies.push("verify");
      if (offline) throw Error("VOLUME_OFFLINE");
      return { free: 100 * 2 ** 30, total: 200 * 2 ** 30 };
    },
    dir: async (parts: string[]) => {
      if (parts.join("/") !== "Downloads/Incomplete") throw Error("UNSAFE_PATH");
      if (offline) throw Error("VOLUME_OFFLINE");
      return MANAGED;
    },
  } as unknown as Storage;
  return {
    storage,
    verifies,
    setOffline(value: boolean) {
      offline = value;
    },
  };
}

function fakeQb(hash: string, hooks: { onInfo?: (count: number) => void | Promise<void> } = {}) {
  let present = false;
  let state = "metaDL";
  let files: StageFile[] = [];
  let infoCount = 0;
  const calls: string[] = [];
  const adds: FormData[] = [];
  const priorities: { id: string; priority: string }[] = [];
  let starts = 0;
  let stops = 0;
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "http://127.0.0.1:8081") throw Error("BAD_ORIGIN");
    const route = url.pathname.replace("/api/v2/torrents/", "");
    if (route === "add") {
      const form = init?.body as FormData;
      adds.push(form);
      calls.push("add");
      present = true;
      state = "metaDL";
      files = [];
      return new Response("Ok.");
    }
    if (route === "info") {
      infoCount++;
      await hooks.onInfo?.(infoCount);
      calls.push("info");
      return Response.json(present ? [{ hash, state, tags: "media-manager", save_path: MANAGED }] : []);
    }
    if (route === "files") {
      calls.push("files");
      return Response.json(structuredClone(files));
    }
    if (route === "filePrio") {
      const body = init?.body as URLSearchParams;
      const id = body.get("id") ?? "";
      const priority = body.get("priority") ?? "";
      priorities.push({ id, priority });
      calls.push("filePrio");
      const indexes = id.split("|").map(Number);
      files = files.map((file) =>
        indexes.includes(file.index) ? { ...file, priority: Number(priority) } : { ...file },
      );
      return new Response("Ok.");
    }
    if (route === "start") {
      starts++;
      calls.push("start");
      if (!present) throw Error("TORRENT_MISSING");
      state = "downloading";
      return new Response("Ok.");
    }
    if (route === "stop") {
      stops++;
      calls.push("stop");
      if (!present) throw Error("TORRENT_MISSING");
      state = "stoppedDL";
      return new Response("Ok.");
    }
    throw Error("UNEXPECTED_ROUTE:" + route);
  };
  const qb = new QBittorrent(http);
  return {
    qb,
    calls,
    adds,
    priorities,
    get infoCount() {
      return infoCount;
    },
    get starts() {
      return starts;
    },
    get stops() {
      return stops;
    },
    get present() {
      return present;
    },
    get state() {
      return state;
    },
    get files() {
      return files;
    },
    ready(next: readonly StageFile[], nextState = "stoppedDL") {
      present = true;
      state = nextState;
      files = structuredClone([...next]);
    },
    setState(next: string) {
      state = next;
    },
    setFiles(next: StageFile[]) {
      files = structuredClone(next);
    },
  };
}

const short = REQ.slice(0, 8);
const keyShort = KEY.slice(0, 12);
process.env.QBIT_SID = "staging-test";

async function stageAuthorized(db: MemoryDB, mid = "stage-1") {
  const requests = new Requests(db.asState());
  const reply = await requests.handle("telegram:42", mid, `/stage ${short} ${keyShort} CONFIRM`);
  return { requests, reply };
}

async function stageSeasonPackAuthorized(db: MemoryDB, mid: string) {
  const title = db.titles.get(TITLE)!;
  title.name = "Harbor Ledger";
  title.year = 2030;
  const discovery = db.discoveries.get(REQ + "|" + KEY)!;
  discovery.release = {
    provider: "prowlarr",
    ref: "1:hash",
    name: "Harbor Ledger S01 1080p COMPLETE",
    origin: "1337x",
    infoHash: HASH,
    bytes: 9000,
    seeds: 5,
    issuer: "SyntheticSource",
  };
  const requests = new Requests(db.asState());
  const reply = await requests.handle("telegram:42", mid, `/stage ${short} ${keyShort} CONFIRM`);
  assert.match(reply.text, /Pre-verification staging authorized once/);
  return { requests, reply };
}

function seasonPackFiles(): StageFile[] {
  const episodes: StageFile[] = Array.from({ length: 27 }, (_, index) => ({
    name: `Frieren/Season 01/Frieren - Episode ${String(index + 1).padStart(2, "0")} [1080p].mkv`,
    index,
    priority: 1,
    progress: 0,
    size: 1000,
  }));
  const sides: StageFile[] = Array.from({ length: 531 }, (_, index) => ({
    name: `Frieren/Season 01/side-${String(index).padStart(3, "0")}.srt`,
    index: 27 + index,
    priority: 1,
    progress: 0,
    size: 10,
  }));
  return [...episodes, ...sides];
}

const video = (index = 0, overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
  index,
  priority: 1,
  progress: 0,
  size: 5000,
  ...overrides,
});
const subtitle = (index = 1, overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/en.srt",
  index,
  priority: 1,
  progress: 0,
  size: 50,
  ...overrides,
});

test("feature selection accepts one safe video and refuses unsafe or ambiguous metadata", () => {
  assert.deepEqual(selectFeature([video(), subtitle()]), {
    index: 0,
    name: video().name,
    path: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
    size: 5000,
  });
  const bad: [StageFile[], RegExp][] = [
    [[], /STAGING_UNEXPECTED_FILES/],
    [[video(0, { name: "../escape.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "C:\\escape.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "CON.mkv" })], /UNSAFE_PATH/],
    [[video(0, { name: "a/./b.mkv" })], /UNSAFE_PATH/],
    [[video(0, { size: 0 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { index: -1 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { priority: -1 })], /STAGING_UNSAFE_METADATA/],
    [[video(0, { progress: 1.2 })], /STAGING_UNSAFE_METADATA/],
    [[video(0), video(2, { name: "other.mp4" })], /STAGING_AMBIGUOUS_VIDEO/],
    [[video(0, { name: "sample.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Synthetic Feature (2021)/Extras/feature.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Synthetic Feature (2021)/Bonus/bonus.mkv" })], /STAGING_NOT_FEATURE/],
    [
      [video(0, { name: "Synthetic Feature (2021)/Featurettes/featurette.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [[video(0, { name: "Synthetic Feature (2021)/Specials/special.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(0, { name: "Bonus/Extras/feature.mkv" })], /STAGING_NOT_FEATURE/],
    [
      [video(0, { name: "Synthetic Feature (2021)/Contenido extra/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Suppléments/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Bonusmaterial/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Special Features/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/EXTRAS/Nested/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [
      [video(0, { name: "Synthetic Feature (2021)/Extras y Bonus/extra.mkv" })],
      /STAGING_NOT_FEATURE/,
    ],
    [[video(0, { name: "Synthetic Feature (2021)/特典/extra.mkv" })], /STAGING_NOT_FEATURE/],
    [[video(), subtitle(1, { name: "payload.bin" })], /STAGING_UNEXPECTED_FILES/],
    [[video(), subtitle(1, { name: "run.exe" })], /STAGING_UNEXPECTED_FILES/],
    [[video(), subtitle(1, { name: "archive.zip" })], /STAGING_UNEXPECTED_FILES/],
    [[subtitle()], /STAGING_NO_VIDEO/],
    [[video(), subtitle(1), subtitle(2, { index: 1 })], /STAGING_UNSAFE_METADATA/],
  ];
  for (const [files, error] of bad) assert.throws(() => selectFeature(files), error);
  for (const name of [
    "Extras (2005)/Extras.2005.1080p.mkv",
    "Bonus (2022)/Bonus.2022.1080p.mkv",
    "Featurettes (2020)/Featurettes.2020.mkv",
    "Extras/Extras.mkv",
    "Bonus/Bonus.mkv",
    "The Extras (2005)/The.Extras.2005.mkv",
    "Bonus Track (2023)/Bonus.Track.2023.mkv",
    "Special (2019)/Special.2019.mkv",
    "Special/Special.mkv",
    "Special Features (2020)/Special.Features.2020.mkv",
  ])
    assert.equal(selectFeature([video(0, { name })]).path, name);
  assert.match(stagingUsage, /\/stage ID KEY CONFIRM/);
  assert.match(stagingUsage, /Downloads\/Incomplete/);
  assert.equal(stagingError(Error("STAGING_UNSAFE_METADATA")), "STAGING_UNSAFE_METADATA");
  assert.equal(stagingError(new Error("random")), "STAGING_FAILED");
});

test("season pack maps only requested episodes and skips samples, extras and subtitles", () => {
  const episode = (index: number, unit: number, overrides: Partial<StageFile> = {}): StageFile => ({
    name: `Season 01/Show.S01E${String(unit).padStart(2, "0")}.1080p.mkv`,
    index,
    priority: 0,
    progress: 0,
    size: 1000 + unit,
    ...overrides,
  });
  const pack = Array.from({ length: 12 }, (_, index) => episode(index, index + 1));
  const files = [
    ...pack,
    episode(12, 2, { name: "Season 01/Show.S01E02.sample.mkv", size: 50 }),
    { name: "Season 01/Extras/NCOP.mkv", index: 13, priority: 0, progress: 0, size: 40 },
    episode(14, 2, { name: "Season 01/Show.S01E02.en.srt", size: 30 }),
  ];
  assert.deepEqual(
    selectEpisodes(files, 1, [1]).map((file) => [file.index, file.season, file.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [2]).map((file) => file.index),
    [1],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [2, 1]).map((file) => file.index),
    [1, 0],
  );
  assert.deepEqual(
    seasonEpisodes(files)?.map((file) => file.episode),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.throws(() => selectEpisodes(files, 1, [13]), /EPISODE_MISSING/);
  assert.throws(() => selectEpisodes(files, 2, [1]), /EPISODE_MISSING/);
  assert.throws(
    () => selectEpisodes([...pack, episode(12, 2, { name: "Season 01/Show.S01E02.Alt.mkv" })], 1, [1]),
    /EPISODE_AMBIGUOUS/,
  );
  assert.throws(
    () => selectEpisodes([...pack, episode(12, 13, { name: "Season 01/Show.S01E13-E14.mkv" })], 1, [1]),
    /EPISODE_AMBIGUOUS/,
  );
  const single = [episode(0, 2)];
  assert.deepEqual(
    selectEpisodes(single, 1, [2]).map((file) => [file.index, file.path]),
    [[0, single[0].name]],
  );
});

test("large Episode-NN season packs fit the pack cap and skip extras while selecting only the request", () => {
  const episode = (index: number, unit: number, overrides: Partial<StageFile> = {}): StageFile => ({
    name: `Frieren/Season 01/Frieren - Episode ${String(unit).padStart(2, "0")} [1080p].mkv`,
    index,
    priority: 0,
    progress: 0,
    size: 1000 + unit,
    ...overrides,
  });
  const pack = Array.from({ length: 12 }, (_, index) => episode(index, index + 1));
  const extras: StageFile[] = [];
  for (let index = 12; index < 558; index++) {
    const size = 20 + index;
    const name = `Frieren/Season 01/${["Extras/Extra", "NCOP", "cover", "subtitle", "readme"].at(index % 5)}-${index}${[
      ".mkv",
      ".mkv",
      ".jpg",
      ".srt",
      ".txt",
    ].at(index % 5)}`;
    extras.push({ name, index, priority: 0, progress: 0, size });
  }
  const files = [...pack, ...extras];
  assert.equal(files.length, 558);
  assert.deepEqual(
    seasonEpisodes(files)?.map((file) => [file.index, file.season, file.episode]),
    pack.map((_, index) => [index, 1, index + 1]),
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [1]).map((file) => [file.index, file.season, file.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    selectEpisodes(files, 1, [12]).map((file) => file.index),
    [11],
  );
  assert.throws(() => selectEpisodes(files, 1, [13]), /EPISODE_MISSING/);
  const tooMany = Array.from({ length: 2001 }, (_, index) =>
    episode(index, (index % 12) + 1, {
      name: `Frieren/Season 01/Frieren - Episode ${String((index % 12) + 1).padStart(2, "0")} - ${index}.mkv`,
    }),
  );
  assert.throws(() => selectEpisodes(tooMany, 1, [1]), /STAGING_UNEXPECTED_FILES/);
});

test("long unselected episode filenames are skipped while the selected episode stays validated", () => {
  const longLeaf =
    "Frieren - Episode 28 - It Would Be Embarrassing When We Met Again 1080p BDRip x265 FLAC 2.0 Kira [SEV] [Multi-Subs] Dual-Audio.mkv";
  assert.ok(longLeaf.length > 120);
  const file = (
    index: number,
    unit: number,
    leaf = `Frieren - Episode ${String(unit).padStart(2, "0")} [1080p].mkv`,
  ): StageFile => ({
    name: `Frieren/Season 01/${leaf}`,
    index,
    priority: index === 0 ? 1 : 0,
    progress: 0,
    size: 1000 + unit,
  });
  const pack = Array.from({ length: 27 }, (_, index) => file(index, index + 1));
  const withLong = [...pack, file(27, 28, longLeaf)];
  assert.deepEqual(
    selectEpisodes(withLong, 1, [1]).map((entry) => [entry.index, entry.season, entry.episode]),
    [[0, 1, 1]],
  );
  assert.deepEqual(
    seasonEpisodes(withLong)?.map((entry) => entry.episode),
    pack.map((_, index) => index + 1),
  );
  assert.throws(() => selectEpisodes(withLong, 1, [28]), /UNSAFE_PATH/);
  assert.throws(() => selectEpisodes([file(0, 28, longLeaf)], 1, [28]), /UNSAFE_PATH/);
  assert.throws(
    () => selectEpisodes([file(0, 1, "../Frieren - Episode 01 [1080p].mkv")], 1, [1]),
    /UNSAFE_PATH/,
  );
  assert.throws(
    () =>
      selectEpisodes(
        [file(0, 1, "Frieren - Episode 01 [1080p].mkv"), file(1, 1, "../Show.S01E01.mkv")],
        1,
        [1],
      ),
    /UNSAFE_PATH/,
  );
});

test("Episode, Ep and E naming map exact episode numbers with season context and no ranges", () => {
  const file = (index: number, name: string): StageFile => ({
    name,
    index,
    priority: 0,
    progress: 0,
    size: 100 + index,
  });
  const named = [
    file(0, "Show/Season 02/[Sub] Show - Episode 03 [1080p].mkv"),
    file(1, "Show/Ep 04.mkv"),
    file(2, "Show/E05.mkv"),
    file(3, "Show S01/Episode 06.mkv"),
    file(4, "Season 02/Show - Ep. 07 - 1080p.mkv"),
    file(5, "Show - Episode 08 - 720p.mkv"),
    file(6, "Show/Season 03/Episode 09.mkv"),
    file(7, "Show/Season 03/Episode 10.mkv"),
  ];
  assert.deepEqual(
    seasonEpisodes(named)?.map((episode) => [episode.index, episode.season, episode.episode]),
    [
      [0, 2, 3],
      [1, 1, 4],
      [2, 1, 5],
      [3, 1, 6],
      [4, 2, 7],
      [5, 1, 8],
      [6, 3, 9],
      [7, 3, 10],
    ],
  );
  assert.deepEqual(
    selectEpisodes(named, 2, [3, 7]).map((episode) => episode.index),
    [0, 4],
  );
  assert.deepEqual(
    selectEpisodes(named, 1, [8, 4]).map((episode) => episode.index),
    [5, 1],
  );
  assert.throws(() => selectEpisodes(named, 2, [4]), /EPISODE_MISSING/);
  assert.throws(() => selectEpisodes(named, 1, [11]), /EPISODE_MISSING/);
  assert.equal(seasonEpisodes([file(0, "Show/NCOP.mkv"), file(1, "Show/Episode 99.mkv")])?.length, 1);
  assert.equal(seasonEpisodes([file(0, "Show/NCOP.mkv")]), null);
  for (const name of [
    "Show/Season 01/Show - Episode 01-02.mkv",
    "Show/Season 01/Show - Episode 01 to 02.mkv",
    "Show/Season 01/Show - Episode 01 - Episode 02.mkv",
    "Show/Season 01/Show - Episode 01 E02.mkv",
    "Show/Season 01/Show - E01E02.mkv",
  ])
    assert.throws(() => seasonEpisodes([file(0, name)]), /EPISODE_AMBIGUOUS/, name);
  assert.throws(
    () =>
      seasonEpisodes([
        file(0, "Show/Season 01/Show - Episode 01.mkv"),
        file(1, "Show/Season 01/Show - Ep 01.mkv"),
      ]),
    /EPISODE_AMBIGUOUS/,
  );
});

test("benign torrent side files are skipped and never selected while unknown files still fail", () => {
  const expected = {
    index: 0,
    name: video().name,
    path: "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv",
    size: 5000,
  };
  const side = (name: string, index: number): StageFile => ({
    name: "Synthetic Feature (2021)/" + name,
    index,
    priority: 0,
    progress: 0,
    size: 20,
  });
  assert.deepEqual(selectFeature([video(), subtitle()]), expected);
  assert.deepEqual(
    selectFeature([
      video(),
      side("[TGx]Downloaded from torrentgalaxy.to .txt", 1),
      side("release.nfo", 2),
      side("cover.jpg", 3),
    ]),
    expected,
  );
  for (const name of [
    "readme.txt",
    "release.nfo",
    "release.sfv",
    "release.md5",
    "release.sha1",
    "release.sha256",
    "site.url",
    "playlist.m3u",
    "disc.cue",
    "install.log",
    "cover.jpg",
    "cover.jpeg",
    "cover.png",
    "cover.webp",
    "cover.gif",
    "cover.bmp",
  ])
    assert.deepEqual(selectFeature([video(), side(name, 1)]), expected, name);
  for (const name of [
    "payload.exe",
    "installer.msi",
    "archive.rar",
    "archive.zip",
    "archive.7z",
    "image.bin",
    "run.bat",
    "run.cmd",
    "run.ps1",
    "unknown",
  ])
    assert.throws(() => selectFeature([video(), side(name, 1)]), /STAGING_UNEXPECTED_FILES/, name);
  assert.throws(
    () => selectFeature([video(0), video(2, { name: "other.mkv" })]),
    /STAGING_AMBIGUOUS_VIDEO/,
  );
  assert.throws(
    () => selectFeature([video(0, { name: "Synthetic Feature (2021)/sample.mkv" })]),
    /STAGING_NOT_FEATURE/,
  );
});

test("stage command requires explicit owner-scoped current nonrejected movie discovery confirmation", async () => {
  const db = new MemoryDB();
  const requests = new Requests(db.asState());
  const stepCount = () => db.steps.size;
  const ask = (text: string, actor = "telegram:42", mid: string = crypto.randomUUID()) =>
    requests.handle(actor, mid, text);

  assert.equal((await ask("/stage")).text, stagingUsage);
  assert.equal((await ask(`/stage ${short}`)).text, stagingUsage);
  assert.equal((await ask(`/stage ${short} ${keyShort}`)).text, stagingUsage);
  assert.match((await ask(`/stage ${short} ${keyShort} WRONG`)).text, /\/stage ID KEY CONFIRM/);
  assert.match(
    (await ask(`/stage ${short} ${keyShort} CONFIRM ${HASH}`)).text,
    /\/stage ID KEY CONFIRM/,
  );
  assert.match(
    (await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:99")).text,
    /unique request ID/,
  );
  assert.equal(stepCount(), 0);
  assert.equal(db.logs.length, 0);

  const originalTitle = db.titles.get(TITLE)!;
  db.titles.set(TITLE, { ...originalTitle, kind: "tv" });
  assert.match(
    (await ask(`/stage ${short} ${keyShort} CONFIRM`)).text,
    /One-time Telegram authorization requires/,
  );
  db.titles.set(TITLE, originalTitle);
  const discovery = db.discoveries.get(REQ + "|" + KEY)!;
  discovery.rejected = true;
  assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /Rejected or incompatible/);
  discovery.rejected = false;
  const search = db.searches.get(REQ)!;
  search.phase = "cancelled";
  assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /Search is closed for staging/);
  search.phase = "review";
  const originalRelease = structuredClone(discovery.release);
  discovery.release.infoHash = "not-a-hash";
  assert.match((await ask(`/stage ${short} ${keyShort} CONFIRM`)).text, /stored torrent discovery/);
  discovery.release = originalRelease;
  assert.equal(stepCount(), 0);

  const confirmed = await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:42", "stage-mid");
  assert.match(confirmed.text, /Pre-verification staging authorized once/);
  assert.match(
    confirmed.text,
    /No standing trust, other source, pack, subtitle, checksum, identity or quality bypass/,
  );
  assert.match(confirmed.text, /Progress: preparing · 0 bytes/);
  assert.equal(stepCount(), 1);
  const step = db.steps.get(ASSET)!;
  assert.deepEqual(
    {
      request: step.request,
      key: step.key,
      state: step.state,
      progress: step.progress,
      revision: step.revision,
    },
    { request: REQ, key: KEY, state: STAGING.preparing, progress: 0, revision: SEARCH_REVISION },
  );
  assert.equal(discovery.accepted, true);
  assert.equal(discovery.pack, false);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length, 1);
  assert.equal(search.revision, SEARCH_REVISION);
  assert.equal(search.enabled, false);
  const again = await ask(`/stage ${short} ${keyShort} CONFIRM`);
  assert.match(again.text, /already authorized/);
  assert.match(again.text, /Progress: preparing · 0 bytes/);
  assert.equal(stepCount(), 1);
  assert.equal(db.logs.filter((entry) => entry.code === "STAGING_AUTHORIZED").length, 1);
  const progress = await ask(`/stage ${short} ${keyShort}`);
  assert.match(progress.text, /\/stage ID KEY CONFIRM/);
  assert.match(progress.text, /Progress: preparing · 0 bytes/);
  const replay = await ask(`/stage ${short} ${keyShort} CONFIRM`, "telegram:42", "stage-mid");
  assert.match(replay.text, /Pre-verification staging authorized once/);
  assert.equal(stepCount(), 1);
});

test("Telegram staging applies video eligibility to movies and anime movies while local staging keeps its scope", async () => {
  const cases: { kind: Title["kind"]; name: string; release: string; extra?: boolean }[] = [
    { kind: "movie", name: "Synthetic Feature", release: "Synthetic Feature 2021 1080p", extra: true },
    { kind: "animeMovie", name: "Synthetic Voyage", release: "Synthetic Voyage 2020 1080p" },
  ];
  for (const item of cases) {
    const db = new MemoryDB(item.kind);
    const title = db.titles.get(TITLE)!;
    title.name = item.name;
    const discovery = db.discoveries.get(REQ + "|" + KEY)!;
    discovery.release = {
      ...discovery.release,
      name: item.release,
      ...(item.extra ? { extra: true } : {}),
    };
    if (item.kind === "animeMovie") discovery.release.provider = "nyaa";
    const requests = new Requests(db.asState());
    const reply = await requests.handle(
      "telegram:42",
      crypto.randomUUID(),
      `/stage ${short} ${keyShort} CONFIRM`,
    );
    assert.match(reply.text, /One-time Telegram authorization requires/, item.kind);
    assert.equal(db.steps.size, 0, item.kind);
  }
  const localDb = new MemoryDB("tv");
  localDb.requests.get(REQ)!.actor = "local";
  const localTitle = localDb.titles.get(TITLE)!;
  localTitle.name = "Harbor Ledger";
  localTitle.year = 2030;
  const localDiscovery = localDb.discoveries.get(REQ + "|" + KEY)!;
  localDiscovery.release = {
    ...localDiscovery.release,
    name: "Harbor Ledger S01E01 1080p",
  };
  const localRequests = new Requests(localDb.asState());
  const localReply = await localRequests.handle(
    "local",
    crypto.randomUUID(),
    `/stage ${short} ${keyShort} CONFIRM`,
  );
  assert.match(localReply.text, /Local pre-verification staging allows only movie and animeMovie/);
  assert.equal(localDb.steps.size, 0);
});

test("metadata-only staging selects one feature, confirms priorities and downloads to Incomplete without publication", async () => {
  const db = new MemoryDB();
  const { reply } = await stageAuthorized(db);
  assert.match(reply.text, /Progress: preparing/);
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);

  await staging.reconcile();
  assert.equal(qb.adds.length, 1);
  const form = qb.adds[0];
  assert.equal(form.get("urls"), "magnet:?xt=urn:btih:" + HASH);
  assert.equal(form.get("stopped"), "false");
  assert.equal(form.get("stopCondition"), "MetadataReceived");
  assert.equal(form.get("savepath"), MANAGED);
  assert.equal(form.get("downloadPath"), MANAGED);
  assert.equal(form.get("autoTMM"), "false");
  assert.equal(form.get("tags"), "media-manager");
  assert.equal(qb.calls.filter((call) => call === "add").length, 1);
  assert.ok(!qb.calls.includes("start"));
  assert.ok(storage.verifies.length >= 1);
  const preparing = db.steps.get(ASSET)!;
  assert.equal(preparing.state, STAGING.preparing);
  assert.equal(preparing.progress, 0);

  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(qb.adds.length, 1);
  assert.equal(qb.starts, 1);
  assert.deepEqual(qb.priorities, [
    { id: "1", priority: "0" },
    { id: "0", priority: "1" },
  ]);
  const startIndex = qb.calls.indexOf("start");
  const lastPrio = qb.calls.lastIndexOf("filePrio");
  assert.ok(startIndex > lastPrio && lastPrio >= 0);
  assert.equal(qb.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qb.files.find((file) => file.index === 1)?.priority, 0);
  const downloading = db.steps.get(ASSET)!;
  assert.equal(downloading.state, STAGING.downloading, JSON.stringify(downloading));
  assert.equal(downloading.progress, 0);

  qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
  qb.setState("downloading");
  await staging.reconcile();
  const half = db.steps.get(ASSET)!;
  assert.equal(half.state, STAGING.downloading);
  assert.equal(half.progress, 2500);
  assert.equal(qb.adds.length, 1);
  assert.equal(qb.starts, 1);

  qb.setFiles([video(0, { progress: 1, priority: 1 }), subtitle(1, { priority: 0 })]);
  await staging.reconcile();
  assert.equal(qb.stops, 1);
  assert.ok(qb.calls.lastIndexOf("stop") > qb.calls.indexOf("start"));
  const staged = db.steps.get(ASSET)!;
  assert.equal(staged.state, STAGING.staged);
  assert.equal(staged.progress, 5000);
  assert.equal(staged.error, null);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.searches.get(REQ)!.phase, "review");
  assert.equal(db.searches.get(REQ)!.revision, SEARCH_REVISION);

  const callsBefore = qb.calls.length;
  assert.equal(await staging.reconcile(), 0);
  assert.equal(qb.calls.length, callsBefore);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.staged);
  assert.equal(db.sources.length, 0);
});

test("staging skips benign side files and leaves their torrent priority at zero", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "side-file-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const sideTxt: StageFile = {
    name: "Synthetic Feature (2021)/[TGx]Downloaded from torrentgalaxy.to .txt",
    index: 1,
    priority: 0,
    progress: 0,
    size: 20,
  };
  const sideNfo: StageFile = {
    name: "Synthetic Feature (2021)/release.nfo",
    index: 2,
    priority: 0,
    progress: 0,
    size: 20,
  };
  qb.ready([video(0, { priority: 0 }), sideTxt, sideNfo], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  assert.equal(qb.starts, 1);
  assert.deepEqual(qb.priorities, [
    { id: "1|2", priority: "0" },
    { id: "0", priority: "1" },
  ]);
  assert.equal(qb.files.find((file) => file.index === 0)?.priority, 1);
  assert.equal(qb.files.find((file) => file.index === 1)?.priority, 0);
  assert.equal(qb.files.find((file) => file.index === 2)?.priority, 0);
});

test("restart resumes existing metadata and selections without duplicate submissions or priority drift", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "restart-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  await new Staging(db.asState(), storage.storage, qb.qb).reconcile();
  assert.equal(qb.adds.length, 1);

  qb.ready([video(), subtitle()], "stoppedDL");
  await new Staging(db.asState(), storage.storage, qb.qb).reconcile();
  assert.equal(qb.adds.length, 1);
  assert.equal(qb.starts, 1);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);

  qb.setFiles([video(0, { progress: 0.4, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })]);
  db.steps.get(ASSET)!.error = "APP_STOPPED";
  qb.setState("stoppedDL");
  await new Staging(db.asState(), storage.storage, qb.qb).reconcile();
  assert.equal(qb.adds.length, 1);
  assert.equal(qb.starts, 2);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  assert.equal(db.steps.get(ASSET)!.progress, 2000);

  const crashed = new MemoryDB();
  await stageAuthorized(crashed, "restart-crash");
  const otherStorage = fakeStorage();
  const otherQb = fakeQb(HASH);
  otherQb.ready([video(0, { progress: 0.6, priority: 1 }), subtitle(1, { priority: 0 })], "downloading");
  await new Staging(crashed.asState(), otherStorage.storage, otherQb.qb).reconcile();
  assert.equal(otherQb.adds.length, 0);
  assert.equal(otherQb.starts, 0);
  assert.equal(crashed.steps.get(ASSET)!.state, STAGING.downloading);
  assert.equal(crashed.steps.get(ASSET)!.progress, 3000);
});

test("owner-paused staging stays paused without start or failure and resumes on retry", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "owner-pause-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  const starts = qb.starts;
  qb.setFiles([video(0, { progress: 0.4, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })]);
  qb.setState("stoppedDL");
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.downloading);
  assert.equal(step.error, "OWNER_PAUSED");
  assert.equal(qb.starts, starts);
  assert.equal(step.failures, 0);
  qb.setState("downloading");
  await staging.reconcile();
  assert.equal(step.error, null);
  assert.equal(step.progress, 2000);
  qb.setState("stoppedDL");
  await staging.reconcile();
  assert.equal(step.error, "OWNER_PAUSED");
  assert.equal(qb.starts, starts);
  step.error = "APP_STOPPED";
  await staging.reconcile();
  assert.equal(step.state, STAGING.downloading);
  assert.equal(step.error, null);
  assert.equal(qb.starts, starts + 1);
});

test("volume is verified before metadata and before start; offline pauses safely", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "volume-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  storage.setOffline(true);
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.preparing);
  assert.equal(db.steps.get(ASSET)!.error, "VOLUME_OFFLINE");
  assert.equal(qb.calls.length, 0);
  assert.equal(qb.adds.length, 0);

  storage.setOffline(false);
  await staging.reconcile();
  assert.equal(qb.adds.length, 1);
  assert.equal(db.steps.get(ASSET)!.error, null);
  qb.ready([video(), subtitle()], "stoppedDL");
  storage.setOffline(true);
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.preparing);
  assert.equal(db.steps.get(ASSET)!.error, "VOLUME_OFFLINE");
  assert.equal(qb.starts, 0);
  assert.equal(qb.priorities.length, 0);
  storage.setOffline(false);
  await staging.reconcile();
  assert.equal(qb.starts, 1);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
});

test("cancellation rechecks before start and stops managed staging without publication", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "cancel-mid");
  const storage = fakeStorage();
  const qb = fakeQb(HASH, {
    onInfo: async (count) => {
      if (count === 3) {
        const reply = await requests.handle("telegram:42", "cancel-control", `/cancel ${short}`);
        assert.match(reply.text, /Search cancelled/);
      }
    },
  });
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(qb.starts, 0);
  assert.ok(qb.stops >= 1);
  assert.equal(db.searches.get(REQ)!.phase, "cancelled");
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.stopped);
  assert.equal(step.error, "CANCELLED");
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("cancellation during download stops managed staging and keeps Incomplete bytes", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "cancel-download");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  qb.setFiles([video(0, { progress: 0.25, priority: 1 }), subtitle(1, { priority: 0 })]);
  qb.setState("downloading");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.progress, 1250);

  const reply = await requests.handle("telegram:42", "cancel-download-msg", `/cancel ${short}`);
  assert.match(reply.text, /Active managed transfers will stop/);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopping);
  assert.equal(db.steps.get(ASSET)!.error, "CANCELLED");
  const stopsBefore = qb.stops;
  const startsBefore = qb.starts;
  await staging.reconcile();
  assert.equal(qb.stops, stopsBefore + 1);
  assert.equal(qb.starts, startsBefore);
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.stopped);
  assert.equal(step.error, "CANCELLED");
  assert.equal(step.progress, 1250);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
  await staging.reconcile();
  assert.equal(qb.stops, stopsBefore + 1);
});

test("revocation stops managed staging before start and during download", async () => {
  for (const mode of ["before-start", "downloading"] as const) {
    const db = new MemoryDB();
    const { requests } = await stageAuthorized(db, "revoke-stage-" + mode);
    db.trusted.add("telegram:42|movie|prowlarr/SyntheticSource");
    db.discoveries.get(REQ + "|" + KEY)!.accepted = true;
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(db.asState(), storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(), subtitle()], "stoppedDL");
    if (mode === "downloading") {
      await staging.reconcile();
      assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
      qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
      qb.setState("downloading");
    }
    const reply = await requests.handle(
      "telegram:42",
      "revoke-msg-" + mode,
      `/revoke ${short} ${keyShort}`,
    );
    assert.match(reply.text, /Revoked prowlarr\/SyntheticSource for movie/);
    assert.equal(db.trusted.size, 0);
    assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
    assert.equal(db.steps.get(ASSET)!.state, STAGING.stopping);
    assert.equal(db.steps.get(ASSET)!.error, "REVOKED");
    const startsBefore = qb.starts;
    await staging.reconcile();
    assert.equal(qb.starts, startsBefore);
    assert.ok(qb.stops >= 1);
    const step = db.steps.get(ASSET)!;
    assert.equal(step.state, STAGING.stopped);
    assert.equal(step.error, "REVOKED");
    assert.equal(db.assets.get(ASSET)!.state, "needs_source");
    assert.equal(db.sources.length, 0);
  }
});

test("revocation without a standing issuer still stops staged discovery", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "revoke-unknown");
  delete db.discoveries.get(REQ + "|" + KEY)!.release.issuer;
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const reply = await requests.handle(
    "telegram:42",
    "revoke-unknown-msg",
    `/revoke ${short} ${keyShort}`,
  );
  assert.match(reply.text, /Revoked pre-verification staging/);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  assert.equal(db.steps.get(ASSET)!.error, "REVOKED");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(qb.starts, 0);
  assert.ok(qb.stops >= 1);
});

test("revocation with a known issuer but no standing trust still stops staged authorization", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "revoke-no-trust");
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  assert.equal(db.trusted.size, 0);
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  const reply = await requests.handle(
    "telegram:42",
    "revoke-no-trust-msg",
    `/revoke ${short} ${keyShort}`,
  );
  assert.match(reply.text, /Revoked pre-verification staging/);
  assert.doesNotMatch(reply.text, /Revoked prowlarr\//);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, false);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopping);
  assert.equal(db.steps.get(ASSET)!.error, "REVOKED");
  const starts = qb.starts;
  await staging.reconcile();
  assert.equal(qb.starts, starts);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("rejection stops managed staging and unsafe metadata is refused after stopping", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "reject-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  qb.setState("downloading");
  const reply = await requests.handle("telegram:42", "reject-msg", `/reject ${short} ${keyShort}`);
  assert.match(reply.text, /Rejected/);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.rejected, true);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopping);
  assert.equal(db.steps.get(ASSET)!.error, "REJECTED");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(db.steps.get(ASSET)!.error, "REJECTED");
  assert.equal(qb.starts, 1);

  for (const { files, error } of [
    { files: [video(0, { name: "../escape.mkv" })], error: "UNSAFE_PATH" },
    {
      files: [video(0), video(2, { name: "Synthetic Feature (2021)/sample.mkv" })],
      error: "STAGING_AMBIGUOUS_VIDEO",
    },
    {
      files: [video(0), subtitle(1, { name: "Synthetic Feature (2021)/payload.bin" })],
      error: "STAGING_UNEXPECTED_FILES",
    },
    {
      files: [video(0, { name: "Synthetic Feature (2021)/trailer.mkv" })],
      error: "STAGING_NOT_FEATURE",
    },
    { files: [video(0, { progress: -0.1 })], error: "STAGING_UNSAFE_METADATA" },
  ] as const) {
    const unsafeDb = new MemoryDB();
    await stageAuthorized(unsafeDb, "unsafe-" + error);
    const unsafeStorage = fakeStorage();
    const unsafeQb = fakeQb(HASH);
    const unsafeStaging = new Staging(unsafeDb.asState(), unsafeStorage.storage, unsafeQb.qb);
    await unsafeStaging.reconcile();
    unsafeQb.ready(files, "stoppedDL");
    await unsafeStaging.reconcile();
    const step = unsafeDb.steps.get(ASSET)!;
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, error);
    assert.equal(unsafeQb.starts, 0);
    assert.equal(unsafeQb.priorities.length, 0);
    assert.ok(unsafeQb.stops >= 1);
    assert.equal(unsafeDb.assets.get(ASSET)!.state, "needs_source");
    assert.equal(unsafeDb.sources.length, 0);
  }
});

test("priority drift during download fails closed, stops managed staging and never publishes", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "priority-stage");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  qb.setFiles([video(0, { progress: 0.5, priority: 0 }), subtitle(1, { progress: 0, priority: 1 })]);
  qb.setState("downloading");
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.failed);
  assert.equal(step.error, "SELECTION_NOT_CONFIRMED");
  assert.ok(qb.stops >= 1);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("staging waiting states stall on progress_at and tolerate rising checking progress", async () => {
  const minute = 60 * 1000;
  for (const waiting of ["metaDL", "allocating", "queuedForChecking"]) {
    const db = new MemoryDB();
    await stageAuthorized(db, "stall-" + waiting);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(db.asState(), storage.storage, qb.qb);
    await staging.reconcile();
    qb.setState(waiting);
    const step = db.steps.get(ASSET)!;
    step.progress_at = Date.now() - 31 * minute;
    step.changed = Date.now();
    await staging.reconcile();
    assert.equal(step.state, STAGING.failed, waiting);
    assert.equal(step.error, "STALLED", waiting);
  }
  for (const checking of ["checkingDL", "checkingResumeData", "moving"]) {
    const db = new MemoryDB();
    await stageAuthorized(db, "long-" + checking);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(db.asState(), storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(0, { progress: checking === "moving" ? 1 : 0.5 })], checking);
    const step = db.steps.get(ASSET)!;
    step.progress_at = Date.now() - 31 * minute;
    await staging.reconcile();
    assert.equal(step.state, STAGING.preparing, checking);
    assert.equal(step.error, null, checking);
    step.progress_at = Date.now() - 7 * 60 * minute;
    await staging.reconcile();
    assert.equal(step.state, STAGING.failed, checking);
    assert.equal(step.error, "STALLED", checking);
  }
  const db = new MemoryDB();
  await stageAuthorized(db, "rising-check");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  qb.ready([video(0, { progress: 0.5 })], "checkingDL");
  step.progress_at = Date.now() - 7 * 60 * minute;
  await staging.reconcile();
  assert.equal(step.state, STAGING.preparing);
  assert.equal(step.error, null);
  assert.equal(step.progress, 2500);
  assert.ok(step.progress_at > Date.now() - minute);
  step.progress_at = Date.now() - 7 * 60 * minute;
  qb.setFiles([video(0, { progress: 0.6 })]);
  await staging.reconcile();
  assert.equal(step.state, STAGING.preparing);
  assert.equal(step.error, null);
  assert.equal(step.progress, 3000);
  assert.ok(step.progress_at > Date.now() - minute);
});

test("staging running downloads stall on progress_at but tolerate app downtime and clock jumps", async () => {
  const minute = 60 * 1000;
  const start = async (name: string) => {
    const db = new MemoryDB();
    await stageAuthorized(db, name);
    const storage = fakeStorage();
    const qb = fakeQb(HASH);
    const staging = new Staging(db.asState(), storage.storage, qb.qb);
    await staging.reconcile();
    qb.ready([video(0, { progress: 0.5 })], "downloading");
    await staging.reconcile();
    assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
    return { db, qb, staging, step: db.steps.get(ASSET)! };
  };
  {
    const { staging, step } = await start("running-stall");
    step.progress_at = Date.now() - 31 * minute;
    step.changed = Date.now();
    await staging.reconcile();
    assert.equal(step.state, STAGING.failed);
    assert.equal(step.error, "STALLED");
  }
  for (const label of ["app-off", "clock-jump"]) {
    const { qb, staging, step } = await start("running-" + label);
    step.progress_at = Date.now() - 7 * 60 * minute;
    step.changed = Date.now() - 7 * 60 * minute;
    await staging.reconcile();
    assert.equal(step.state, STAGING.downloading, label);
    assert.equal(step.error, null, label);
    assert.ok(step.progress_at > Date.now() - minute, label);
    step.progress_at = Date.now() - 31 * minute;
    step.changed = Date.now();
    qb.setFiles([video(0, { progress: 0.6 })]);
    await staging.reconcile();
    assert.equal(step.state, STAGING.downloading, label);
    assert.equal(step.progress, 3000, label);
    assert.ok(step.progress_at > Date.now() - minute, label);
  }
});

test("staging tolerates additive trust, approve, pack and acquire changes but stops on cancel", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "additive-stage");
  const discovery = db.discoveries.get(REQ + "|" + KEY)!;
  discovery.release.grant = "synthetic-grant";
  discovery.release.extra = true;
  discovery.release.bytes = 5000;
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  for (const [mid, text, expected] of [
    ["additive-trust", `/trust ${short} ${keyShort}`, /Trusted/],
    ["additive-approve", `/approve ${short} ${keyShort}`, /Approved/],
    ["additive-pack", `/pack ${short} ${keyShort}`, /Allowed the entire/],
    ["additive-acquire", `/acquire ${short}`, /Acquisition enabled/],
  ] as const) {
    const reply = await requests.handle("telegram:42", mid, text);
    assert.match(reply.text, expected);
  }
  qb.setFiles([video(0, { progress: 0.5, priority: 1 }), subtitle(1, { priority: 0 })]);
  qb.setState("downloading");
  const stopsBefore = qb.stops;
  await staging.reconcile();
  assert.equal(qb.stops, stopsBefore);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  assert.equal(db.steps.get(ASSET)!.progress, 2500);
  const cancelled = await requests.handle("telegram:42", "additive-cancel", `/cancel ${short}`);
  assert.match(cancelled.text, /Active managed transfers will stop/);
  await staging.reconcile();
  assert.equal(db.steps.get(ASSET)!.state, STAGING.stopped);
  assert.equal(db.steps.get(ASSET)!.error, "CANCELLED");
});

test("terminal prestaged rows do not starve active staging and SQL reads request ownership", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "starvation-stage");
  const active = db.steps.get(ASSET)!;
  active.changed = 100;
  for (let i = 0; i < 30; i++) {
    const asset = "cccccccc-cccc-4ccc-8ccc-" + String(i).padStart(12, "0");
    const key = "f" + String(i).padStart(23, "0");
    db.assets.set(asset, {
      id: asset,
      title: TITLE,
      season: 2,
      unit: i + 1,
      state: "needs_source",
    });
    db.discoveries.set(REQ + "|" + key, {
      ...structuredClone(db.discoveries.get(REQ + "|" + KEY)!),
      key,
      attempt: 1,
    });
    db.steps.set(asset, {
      asset,
      request: REQ,
      key,
      state: STAGING.staged,
      progress: 5000,
      revision: SEARCH_REVISION,
      error: null,
      changed: i,
      progress_at: i,
      failures: 0,
    });
  }
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  assert.equal(qb.adds.length, 1);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.preparing);
  assert.equal(db.steps.get(ASSET)!.error, null);
  const reconcileSql = db.queries.find((sql) =>
    sql.startsWith(
      "select a.asset,a.request,a.key,a.state,a.progress,a.progress_at,a.revision,a.error,",
    ),
  );
  assert.ok(reconcileSql);
  assert.match(reconcileSql, /r\.units,r\.actor/);
  assert.doesNotMatch(reconcileSql, /s\.units|s\.actor/);
  const states = reconcileSql.match(/where a\.state in \(([^)]+)\)/)?.[1] ?? "";
  assert.match(states, /'preparing'/);
  assert.match(states, /'predownloading'/);
  assert.match(states, /'prestop'/);
  assert.doesNotMatch(states, /'prestaged'/);
  assert.ok(reconcileSql.indexOf("where a.state in") < reconcileSql.lastIndexOf("limit 25"));

  qb.ready([video(), subtitle()], "stoppedDL");
  await staging.reconcile();
  const startSql = db.queries.find((sql) => sql.startsWith("select 1 as ok from acquisition_steps a"));
  assert.ok(startSql);
  assert.match(startSql, /r\.units/);
  assert.match(startSql, /r\.actor=\$6/);
  assert.doesNotMatch(startSql, /s\.units|s\.actor/);
  assert.equal(qb.starts, 1);
});

test("preparing adopts an existing complete managed single MKV stoppedUP without start or add", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "adopt-complete");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  qb.ready(
    [video(0, { progress: 1, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
    "stoppedUP",
  );
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.staged);
  assert.equal(step.progress, 5000);
  assert.equal(step.error, null);
  assert.equal(qb.state, "stoppedUP");
  assert.equal(qb.adds.length, 0);
  assert.equal(qb.starts, 0);
  assert.equal(qb.stops, 0);
  assert.equal(qb.priorities.length, 0);
  assert.equal(storage.verifies.length >= 2, true);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.pack, false);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.searches.get(REQ)!.enabled, false);
  const calls = qb.calls.length;
  assert.equal(await staging.reconcile(), 0);
  assert.equal(qb.calls.length, calls);
  assert.equal(qb.adds.length, 0);
  assert.equal(qb.starts, 0);
});

test("partial stoppedUP fails closed without start or add", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "adopt-partial");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  qb.ready(
    [video(0, { progress: 0.5, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
    "stoppedUP",
  );
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.failed);
  assert.equal(step.error, "STAGING_INCOMPLETE");
  assert.equal(qb.adds.length, 0);
  assert.equal(qb.starts, 0);
  assert.equal(qb.priorities.length, 0);
  assert.ok(qb.stops >= 1);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("stoppedUP with wrong priorities fails closed without start or add", async () => {
  const db = new MemoryDB();
  await stageAuthorized(db, "adopt-priority");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  qb.ready(
    [video(0, { progress: 1, priority: 0 }), subtitle(1, { progress: 1, priority: 1 })],
    "stoppedUP",
  );
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.failed);
  assert.equal(step.error, "SELECTION_NOT_CONFIRMED");
  assert.equal(qb.adds.length, 0);
  assert.equal(qb.starts, 0);
  assert.equal(qb.priorities.length, 0);
  assert.ok(qb.stops >= 1);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("stoppedUP revoked before adoption transition stops without start or add", async () => {
  const db = new MemoryDB();
  const { requests } = await stageAuthorized(db, "adopt-revoked");
  db.trusted.add("telegram:42|movie|prowlarr/SyntheticSource");
  db.discoveries.get(REQ + "|" + KEY)!.accepted = true;
  const storage = fakeStorage();
  const qb = fakeQb(HASH, {
    onInfo: async (count) => {
      if (count === 1) {
        const reply = await requests.handle(
          "telegram:42",
          "adopt-revoke-msg",
          `/revoke ${short} ${keyShort}`,
        );
        assert.match(reply.text, /Revoked prowlarr\/SyntheticSource for movie/);
      }
    },
  });
  qb.ready(
    [video(0, { progress: 1, priority: 1 }), subtitle(1, { progress: 0, priority: 0 })],
    "stoppedUP",
  );
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  const step = db.steps.get(ASSET)!;
  assert.equal(step.state, STAGING.stopped);
  assert.equal(step.error, "REVOKED");
  assert.equal(qb.adds.length, 0);
  assert.equal(qb.starts, 0);
  assert.equal(qb.priorities.length, 0);
  assert.ok(qb.stops >= 1);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.assets.get(ASSET)!.state, "needs_source");
  assert.equal(db.sources.length, 0);
});

test("fresh all-priority-1 558-file season pack selects only the requested episode", async () => {
  const db = new MemoryDB("tv");
  await stageSeasonPackAuthorized(db, "fresh-pack");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);

  await staging.reconcile();
  assert.equal(qb.adds.length, 1);
  const files = seasonPackFiles();
  assert.equal(files.length, 558);
  assert.ok(files.every((file) => file.priority === 1));
  qb.ready(files, "stoppedDL");
  await staging.reconcile();

  assert.equal(qb.starts, 1);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  assert.deepEqual(
    qb.files.filter((file) => file.priority > 0).map((file) => file.index),
    [0],
  );
  assert.ok(qb.files.every((file) => file.priority === (file.index === 0 ? 1 : 0)));
  assert.deepEqual(qb.priorities[0], {
    id: files
      .slice(1)
      .map((file) => file.index)
      .join("|"),
    priority: "0",
  });
  assert.deepEqual(qb.priorities[1], { id: "0", priority: "1" });
  assert.deepEqual([...(db.selections.get(HASH) ?? [])], [0]);
});

test("explicit episode selections accumulate on the same torrent hash without deselecting", async () => {
  const db = new MemoryDB("tv");
  await stageSeasonPackAuthorized(db, "accumulate-pack");
  const storage = fakeStorage();
  const qb = fakeQb(HASH);
  const staging = new Staging(db.asState(), storage.storage, qb.qb);
  await staging.reconcile();
  qb.ready(seasonPackFiles(), "stoppedDL");
  await staging.reconcile();
  assert.deepEqual([...(db.selections.get(HASH) ?? [])], [0]);

  const request = db.requests.get(REQ)!;
  request.units = [2];
  db.assets.get(ASSET)!.unit = 2;
  const step = db.steps.get(ASSET)!;
  step.state = STAGING.preparing;
  step.progress = 0;
  step.error = null;
  step.changed = db.tick();
  qb.setState("stoppedDL");
  const before = qb.starts;
  await staging.reconcile();

  assert.equal(qb.starts, before + 1);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.downloading);
  assert.deepEqual(
    qb.files.filter((file) => file.priority > 0).map((file) => file.index),
    [0, 1],
  );
  assert.ok(qb.files.every((file) => file.priority === (file.index <= 1 ? 1 : 0)));
  assert.deepEqual([...(db.selections.get(HASH) ?? [])].sort((a, b) => a - b), [0, 1]);
  const secondStart = qb.priorities.slice(-2);
  assert.ok(
    !secondStart.some((entry) => entry.id === "0" && entry.priority === "0"),
    "Episode 01 must not be deselected",
  );
  assert.ok(secondStart.some((entry) => entry.id === "0|1" && entry.priority === "1"));
});

test("stage command authorizes a Telegram TV season-pack episode discovery once without standing trust", async () => {
  const db = new MemoryDB("tv");
  const title = db.titles.get(TITLE)!;
  title.name = "Harbor Ledger";
  title.year = 2030;
  const discovery = db.discoveries.get(REQ + "|" + KEY)!;
  discovery.release = {
    provider: "prowlarr",
    ref: "1:hash",
    name: "Harbor Ledger S01 1080p COMPLETE",
    origin: "1337x",
    infoHash: HASH,
    bytes: 9000,
    seeds: 5,
    issuer: "SyntheticSource",
  };
  const requests = new Requests(db.asState());
  const reply = await requests.handle(
    "telegram:42",
    crypto.randomUUID(),
    `/stage ${REQ.slice(0, 8)} ${KEY.slice(0, 12)} CONFIRM`,
  );
  assert.match(reply.text, /Pre-verification staging authorized once/);
  assert.match(reply.text, /No standing trust, other source, pack, subtitle/);
  assert.equal(db.steps.get(ASSET)!.state, STAGING.preparing);
  assert.equal(db.steps.get(ASSET)!.revision, db.searches.get(REQ)!.revision);
  assert.equal(db.discoveries.get(REQ + "|" + KEY)!.accepted, true);
  assert.equal(db.trusted.size, 0);
  assert.equal(db.sources.length, 0);
});
