import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { catalog, type Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { authorizedHits, manifest, type Grant } from "../packages/core/grants";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { decide, fingerprint, type Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";

type RequestRow = { id: string; actor: string; title: string; season: number; units: number[] };
type SearchRow = {
  request: string;
  phase: string;
  due: Date;
  expires: Date;
  attempt: number;
  revision: number;
  changed: Date;
  summary: string;
  enabled: boolean;
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Hit & { grant?: string };
  decision: {
    key: string;
    outcome: string;
    reasons: string[];
    units: number[];
    quality: number;
    ranking?: { summary: string; band: string; reasons: string[] };
  };
  priority: number;
  attempt: number;
  rejected: boolean;
  reject_source?: string | null;
  accepted: boolean;
  pack: boolean;
};
type AssetRow = { id: string; title: string; season: number; unit: number; state: string };
type StepRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  revision: number;
  progress: number;
  progress_at: Date;
  error: string | null;
  failures: number;
};

// In-memory stand-in for the PostgreSQL surface used by Searches.run/choose and
// the retry, approve and reject controls. It stores only synthetic rows.
class MemoryState {
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, entry]));
  readonly requests: RequestRow[] = [];
  readonly searches = new Map<string, SearchRow>();
  readonly discoveries = new Map<string, DiscoveryRow>();
  readonly assets = new Map<string, AssetRow>();
  readonly steps = new Map<string, StepRow>();
  readonly trustedSources = new Set<string>();
  readonly searchLog: { id: number; request: string; code: string; detail: string }[] = [];
  readonly searchAlerts: { request: string; body: string }[] = [];
  readonly sharedBudget = new Map<string, number>();
  private nextLog = 0;

  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: () => {},
    }),
  };

  async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return fn({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    } as unknown as PoolClient);
  }
  async event(_code: string, _trace?: string, _provider?: string) {}

  seedRequest(titleId = "tmdb:1858", season = 1, unit = 1, enabled = false, actor = "local") {
    const id = crypto.randomUUID();
    this.requests.push({ id, actor, title: titleId, season, units: [unit] });
    this.searches.set(id, {
      request: id,
      phase: "searching",
      due: new Date(0),
      expires: new Date(Date.now() + 30 * 86400 * 1000),
      attempt: 0,
      revision: 0,
      changed: new Date(),
      summary: "",
      enabled,
    });
    this.assets.set(`${titleId}|${season}|${unit}`, {
      id: crypto.randomUUID(),
      title: titleId,
      season,
      unit,
      state: "needs_source",
    });
    return id;
  }

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    if (lower.startsWith("select 1 from owner_channels")) {
      const actor = String(p[0]);
      const allowed = /^telegram:[0-9]+$/.test(actor) || actor === "web:owner";
      return this.ok(allowed ? [{ ok: 1 }] : [], allowed ? 1 : 0);
    }
    if (lower.startsWith("select pg_try_advisory_lock")) return this.ok([{ ok: true }]);
    if (lower.startsWith("select pg_advisory_xact_lock")) return this.ok([], 0);
    if (lower.startsWith("select request from searches where phase in")) {
      const now = Date.now();
      const rows = [...this.searches.values()]
        .filter(
          (row) =>
            ["waiting", "searching", "transferring", "review"].includes(row.phase) &&
            (row.due.getTime() <= now || row.expires.getTime() <= now),
        )
        .sort((a, b) => a.due.getTime() - b.due.getTime())
        .slice(0, 20)
        .map(({ request }) => ({ request }));
      return this.ok(rows);
    }
    if (lower.startsWith("select request from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search && search.revision === Number(p[1]) && search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select s.*,s.expires<=now() expired,r.actor,t.data")) {
      const now = Date.now();
      const search = this.searches.get(String(p[0]));
      const phases = ["searching", "transferring", "review", "waiting"];
      if (
        !search ||
        !phases.includes(search.phase) ||
        !(search.due.getTime() <= now || search.expires.getTime() <= now)
      )
        return this.ok([], 0);
      const request = this.requests.find((row) => row.id === search.request);
      const title = request ? this.titles.get(request.title) : undefined;
      if (!request || !title) return this.ok([], 0);
      const units = [...this.assets.values()]
        .filter(
          (row) =>
            row.title === request.title &&
            row.season === request.season &&
            request.units.includes(row.unit) &&
            row.state === "needs_source",
        )
        .map((row) => row.unit)
        .sort((a, b) => a - b);
      return this.ok([
        {
          ...search,
          expired: search.expires.getTime() <= now,
          actor: request.actor,
          data: title,
          season: request.season,
          requested: [...request.units],
          units,
        },
      ]);
    }
    if (lower.startsWith("select 1 from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      const matches =
        !!search &&
        search.revision === Number(p[1]) &&
        search.phase !== "cancelled" &&
        (search.due.getTime() <= Date.now() || search.expires.getTime() <= Date.now());
      return matches ? this.ok([{ "?column?": 1 }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("update searches set attempt=attempt+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.attempt++;
      search.changed = new Date();
      return this.ok([], 1);
    }
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.rejected)
        .map((row) => ({ key: row.key }));
      return this.ok(rows);
    }
    if (lower.startsWith("insert into discoveries")) {
      const request = String(p[0]);
      const attempt = Number(p[1]);
      const payload = JSON.parse(String(p[2])) as {
        key: string;
        release: Hit & { grant?: string };
        decision: DiscoveryRow["decision"];
        priority: number;
      }[];
      for (const row of payload) {
        const mapKey = `${request}|${row.key}`;
        const existing = this.discoveries.get(mapKey);
        if (existing) {
          if ((existing.release as Hit).infoHash !== row.release.infoHash) existing.accepted = false;
          existing.attempt = attempt;
          existing.priority = row.priority;
          existing.release = row.release;
          existing.decision = row.decision;
        } else {
          this.discoveries.set(mapKey, {
            request,
            key: row.key,
            release: row.release,
            decision: row.decision,
            priority: row.priority,
            attempt,
            rejected: false,
            reject_source: null,
            accepted: false,
            pack: false,
          });
        }
      }
      return this.ok([], payload.length);
    }
    if (lower.startsWith("select d.*,ts.actor is not null trusted from discoveries d")) {
      const [request, attempt, actor, kind] = [String(p[0]), Number(p[1]), String(p[2]), String(p[3])];
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === request &&
            row.attempt === attempt &&
            !row.rejected &&
            row.decision.outcome !== "reject",
        )
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .map((row) => {
          const identity = row.release.issuer
            ? `${row.release.provider}/${row.release.issuer}`
            : undefined;
          const trusted = !!identity && this.trustedSources.has([actor, kind, identity].join("|"));
          return { ...row, trusted };
        });
      return this.ok(rows);
    }
    if (lower.startsWith("insert into search_log")) {
      this.searchLog.push({
        id: ++this.nextLog,
        request: String(p[0]),
        code: String(p[1]),
        detail: String(p[2]),
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into search_alerts")) {
      this.searchAlerts.push({ request: String(p[0]), body: String(p[1]) });
      return this.ok([], 1);
    }
    if (lower.startsWith("select provider,used from discovery_shared_budget")) {
      const hosts = Array.isArray(p[0]) ? p[0].map(String) : [];
      return this.ok(
        hosts
          .filter((host) => this.sharedBudget.has(host))
          .map((provider) => ({ provider, used: this.sharedBudget.get(provider) })),
      );
    }
    if (lower.startsWith("select to_char(date_trunc('day', now()) + interval '1 day'")) {
      return this.ok([{ at: "2027-01-01 00:00 UTC", seconds: 3600 }], 1);
    }
    if (
      lower.startsWith(
        "select 1 from search_log where request=$1 and code='acquisition_disabled' limit 1",
      )
    ) {
      const found = this.searchLog.some(
        (row) => row.request === String(p[0]) && row.code === "ACQUISITION_DISABLED",
      );
      return this.ok(found ? [{ "?column?": 1 }] : [], found ? 1 : 0);
    }
    if (lower.startsWith("select detail from search_log where request=$1")) {
      const rows = this.searchLog
        .filter((row) => row.request === String(p[0]) && row.code === "QUERY")
        .slice(-10)
        .reverse()
        .map((row) => ({ detail: row.detail }));
      return this.ok(rows);
    }
    if (lower.startsWith("update searches set enabled=true where request=$1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.enabled = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase=$2,summary=$3,due=now()+$4")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = new Date(Date.now() + Number(p[3]) * 1000);
      search.changed = new Date();
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase=$2,due=now(),changed=now(),revision=revision+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = new Date();
      search.changed = new Date();
      search.revision++;
      if (search.expires.getTime() <= Date.now())
        search.expires = new Date(Date.now() + 30 * 86400 * 1000);
      return this.ok([], 1);
    }
    if (lower.startsWith("select s.*,r.actor,r.season,r.title,r.units")) {
      const [actor, like] = [String(p[0]), String(p[1])];
      const matches = (value: string) =>
        like === "%" ? true : like.endsWith("%") ? value.startsWith(like.slice(0, -1)) : value === like;
      const rows = [...this.searches.values()]
        .flatMap((search) => {
          const request = this.requests.find((row) => row.id === search.request);
          const title = request ? this.titles.get(request.title) : undefined;
          if (!request || !title || request.actor !== actor || !matches(search.request)) return [];
          return [
            {
              ...search,
              actor: request.actor,
              season: request.season,
              title: request.title,
              units: [...request.units],
              catalog_year: String(title.year),
              name: title.name,
              kind: title.kind,
            },
          ];
        })
        .sort((a, b) => b.changed.getTime() - a.changed.getTime())
        .slice(0, 15);
      return this.ok(rows);
    }
    if (lower.startsWith("select * from discoveries where request=$1 and key like $2")) {
      const [request, prefix, attempt, anyAttempt] = [
        String(p[0]),
        String(p[1]).replace(/%$/, ""),
        Number(p[2]),
        Boolean(p[3]),
      ];
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === request &&
            row.key.startsWith(prefix) &&
            (row.attempt === attempt || anyAttempt),
        )
        .slice(0, 2);
      return this.ok(rows);
    }
    if (lower.startsWith("update requests set auto_approve=false")) return this.ok([], 1);
    if (lower.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (lower.startsWith("update requests set auto_approve=false,auto_approve_basis=null where id=$1"))
      return this.ok([], 1);
    if (lower.startsWith("update discoveries set rejected=true,reject_source='auto'")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.rejected = true;
      row.reject_source = "auto";
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries set rejected=true,reject_source='user'")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.rejected = true;
      row.reject_source = "user";
      row.accepted = false;
      row.pack = false;
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries set rejected=false,reject_source=null")) {
      let count = 0;
      for (const row of this.discoveries.values()) {
        if (row.request !== String(p[0]) || row.reject_source !== "auto") continue;
        row.rejected = false;
        row.reject_source = null;
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith(
        "delete from content_rejections where request=$1 or (title_id=(select title from requests where id=$1)",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("update acquisition_steps set error=$2,changed=now() where request=$1 and error=$3")) {
      let count = 0;
      for (const step of this.steps.values()) {
        if (step.request !== String(p[0]) || step.error !== String(p[2])) continue;
        step.error = String(p[1]);
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith("update discoveries set rejected=true,accepted=false,pack=false") ||
      lower.startsWith("update discoveries set rejected=true where request=$1 and key=$2")
    ) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.rejected = true;
      if (lower.includes("accepted=false")) {
        row.accepted = false;
        row.pack = false;
      }
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update acquisition_steps set state='prestop',error='rejected',changed=now() where request=$1 and key=$2",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("update discoveries set accepted=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.accepted = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries d set priority=greatest(0,d.priority-1000)")) {
      const request = String(p[0]);
      let count = 0;
      for (const row of this.discoveries.values()) {
        if (row.request !== request || row.priority < 1000) continue;
        if (
          [...this.steps.values()].some(
            (step) => step.request === request && step.key === row.key && step.failures > 0,
          )
        )
          continue;
        row.priority = Math.max(0, row.priority - 1000);
        count++;
      }
      return this.ok([], count);
    }
    if (lower.startsWith("update discoveries set priority=greatest(0,priority-1000)")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row || row.priority < 1000) return this.ok([], 0);
      row.priority = Math.max(0, row.priority - 1000);
      return this.ok([], 1);
    }
    if (
      lower.startsWith("select a.id from assets a join searches s on s.request=$1 and s.revision=$2")
    ) {
      const [request, revision, title, season, unit] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        Number(p[3]),
        Number(p[4]),
      ];
      const search = this.searches.get(request);
      if (!search || search.revision !== revision || !search.enabled || search.phase === "cancelled")
        return this.ok([], 0);
      const asset = this.assets.get(`${title}|${season}|${unit}`);
      if (asset?.state !== "needs_source") return this.ok([], 0);
      return this.ok([{ id: asset.id }], 1);
    }
    if (lower.startsWith("select 1 from acquisition_steps where request=$1 and state in (")) {
      const match = lower.match(/state in \(([^)]+)\)/);
      const states = match ? [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]) : [];
      const rows = [...this.steps.values()]
        .filter((step) => step.request === String(p[0]) && states.includes(step.state))
        .slice(0, 1)
        .map(() => ({ "?column?": 1 }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select state,error,request,key,revision from acquisition_steps where asset=$1 for update",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      return step
        ? this.ok(
            [
              {
                state: step.state,
                error: step.error ?? null,
                request: step.request,
                key: step.key,
                revision: step.revision,
              },
            ],
            1,
          )
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "update acquisition_steps set revision=$4,changed=now() where asset=$1 and request=$2 and key=$3 and revision<$4",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      if (
        !step ||
        step.request !== String(p[1]) ||
        step.key !== String(p[2]) ||
        step.revision >= Number(p[3])
      )
        return this.ok([], 0);
      step.revision = Number(p[3]);
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select 1 from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("insert into acquisition_steps(asset,request,key,state,revision)")) {
      const [asset, request, key, revision] = [String(p[0]), String(p[1]), String(p[2]), Number(p[3])];
      const existing = this.steps.get(asset);
      if (!existing) {
        this.steps.set(asset, {
          asset,
          request,
          key,
          state: "planned",
          revision,
          progress: 0,
          progress_at: new Date(),
          error: null,
          failures: 0,
        });
        return this.ok([], 1);
      }
      if (!["failed", "stopped", "prestaged", "prestopped", "prefailed"].includes(existing.state))
        return this.ok([], 0);
      Object.assign(existing, {
        request,
        key,
        state: "planned",
        revision,
        failures: 0,
        changed: new Date(),
        progress_at: new Date(),
        progress: 0,
        error: null,
      });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select * from acquisition_steps where asset=$1 and request=$2 and key=$3 and revision=$4",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      return step &&
        step.request === String(p[1]) &&
        step.key === String(p[2]) &&
        step.revision === Number(p[3])
        ? this.ok([{ ...step }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select 1 from searches s join discoveries d on d.request=s.request")) {
      const [request, revision, key, actor, kind, identity] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
        String(p[4]),
        String(p[5]),
      ];
      const search = this.searches.get(request);
      if (
        !search ||
        search.revision < revision ||
        !search.enabled ||
        search.expires.getTime() <= Date.now() ||
        search.phase === "cancelled"
      )
        return this.ok([], 0);
      const discovery = this.discoveries.get(`${request}|${key}`);
      const trusted = this.trustedSources.has([actor, kind, identity].join("|"));
      if (!discovery || discovery.rejected || !(discovery.accepted || trusted)) return this.ok([], 0);
      return this.ok([{ "?column?": 1 }], 1);
    }
    if (lower.startsWith("update acquisition_steps set state='bound'")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.state = "bound";
      step.error = null;
      step.failures = 0;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update assets set last_error=null where state='needs_source' and last_error='unsupported_image_page'",
      )
    )
      return this.ok([], 0);
    if (
      lower.startsWith(
        "update acquisition_steps set state='failed',error=null,failures=0,changed=now() where request=$1 and error='unsupported_image_page'",
      )
    ) {
      let count = 0;
      for (const step of this.steps.values()) {
        if (step.request !== String(p[0]) || step.error !== "UNSUPPORTED_IMAGE_PAGE") continue;
        step.state = "failed";
        step.error = null;
        step.failures = 0;
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith(
        "update acquisition_steps set state='failed',error=$2,failures=0,progress=0,changed=now() where asset=$1",
      )
    ) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.state = "failed";
      step.error = String(p[1]);
      step.failures = 0;
      step.progress = 0;
      return this.ok([], 1);
    }
    if (lower.startsWith("update acquisition_steps set failures=failures+1")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.failures++;
      step.error = String(p[1]);
      return this.ok([{ failures: step.failures }], 1);
    }
    if (lower.startsWith("update acquisition_steps set failures=0 where request=$1")) {
      for (const step of this.steps.values())
        if (step.request === String(p[0])) step.failures = 0;
      return this.ok([], 1);
    }
    throw Error(`unexpected sql: ${sql}`);
  }
}

const foundFilm = catalog.find((entry) => entry.id === "tmdb:1858");
assert.ok(foundFilm);
const film: Title = foundFilm;
const target = { data: film, season: 1, units: [1] };
const local = (file: string): Grant["via"] => ({ type: "local", file });

function movieGrant(
  name: string,
  file: string,
  bytes: number,
  sha256: string,
  extra: Partial<Grant> = {},
): Grant {
  return manifest([
    {
      title: film.id,
      year: film.year,
      kind: "movie",
      season: 1,
      unit: 1,
      name,
      authorized: true,
      bytes,
      sha256,
      via: local(file),
      issuer: "Example Studio",
      sidecar: "proof.json",
      ...extra,
    },
  ])[0];
}

function setup(grants: Grant[], hits: Hit[] = [], options: { trusted?: boolean } = {}) {
  const state = new MemoryState();
  const request = state.seedRequest("tmdb:1858", 1, 1, true);
  if (options.trusted) state.trustedSources.add("local|movie|local/Example Studio");
  const discovery = new Discovery(state as unknown as State);
  let collectCalls = 0;
  discovery.collect = async () => {
    collectCalls++;
    return { hits: structuredClone(hits), notes: ["prowlarr · Transformers 2007 · synthetic"] };
  };
  const transfers: Job[] = [];
  let failureCode: string | undefined;
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      if (failureCode) {
        const code = failureCode;
        failureCode = undefined;
        throw Error(code);
      }
      return "bound";
    },
    stop: async () => {},
  };
  const load = async (): Promise<Grant[]> => grants;
  const searches = new Searches(state as unknown as State, transport, discovery, load);
  return {
    state,
    request,
    transfers,
    searches,
    collectCalls: () => collectCalls,
    failNext: (code: string) => {
      failureCode = code;
    },
  };
}

const betterReview: Hit = {
  provider: "prowlarr",
  origin: "1337x",
  ref: "7:top",
  name: "Transformers 2007 2160p HDR10",
  infoHash: "a".repeat(40),
  seeds: 12,
  bytes: 20 * 1024 ** 3,
};

test("movie selection ranks quality before grant availability while preserving ties, rejects and other media", () => {
  const lower = authorizedHits(target, [
    movieGrant("Transformers 2007 1080p WEB-DL", "lower.mkv", 40 * 1024 ** 3, "b".repeat(64)),
  ])[0];
  const wrongYear: Hit = {
    ...betterReview,
    ref: "7:wrong",
    infoHash: "c".repeat(40),
    name: "Transformers 1952 2160p HDR10",
  };
  const ranked = decide(target, [lower, wrongYear, betterReview]);
  assert.equal(ranked[0].hit.name, betterReview.name);
  assert.equal(ranked[0].outcome, "review");
  assert.equal(ranked[1].hit.name, lower.name);
  assert.equal(ranked[1].outcome, "eligible");
  assert.equal(ranked.at(-1)?.outcome, "reject");

  const equalGrant = authorizedHits(target, [
    movieGrant(betterReview.name, "same.mkv", 20 * 1024 ** 3, "d".repeat(64)),
  ])[0];
  const tie = decide(target, [betterReview, equalGrant]);
  assert.equal(tie[0].outcome, "eligible");
  assert.equal(tie[0].hit.grant, equalGrant.grant);
  assert.equal(tie[1].outcome, "review");

  const quality = decide(target, [
    { provider: "nyaa", ref: "/1", name: "Transformers 2007 1080p", bytes: 40 * 1024 ** 3 },
    { provider: "nyaa", ref: "/2", name: "Transformers 2007 2160p SDR", bytes: 8 * 1024 ** 3 },
    {
      provider: "nyaa",
      ref: "/3",
      name: "Transformers 2007 Criterion 2160p DV",
      bytes: 30 * 1024 ** 3,
    },
    {
      provider: "nyaa",
      ref: "/4",
      name: "Transformers 2007 2160p HDR10",
      bytes: 20 * 1024 ** 3,
    },
  ]);
  assert.deepEqual(
    quality.map((verdict) => verdict.hit.name),
    [
      "Transformers 2007 Criterion 2160p DV",
      "Transformers 2007 2160p HDR10",
      "Transformers 2007 1080p",
      "Transformers 2007 2160p SDR",
    ],
  );

  const series = catalog.find((entry) => entry.id === "demo-tv");
  assert.ok(series);
  const tvTarget = { data: series, season: 2, units: [2] };
  const tvLower = authorizedHits(tvTarget, [
    manifest([
      {
        title: series.id,
        year: series.year,
        kind: "tv",
        season: 2,
        unit: 2,
        name: "Harbor Lights S02E02 720p",
        authorized: true,
        bytes: 1_000_000,
        sha256: "e".repeat(64),
        via: local("episode.mkv"),
        issuer: "Example Studio",
        sidecar: "proof.json",
      },
    ])[0],
  ])[0];
  const tvBetter: Hit = {
    provider: "prowlarr",
    ref: "tv:top",
    name: "Harbor Lights S02E02 2160p HDR10",
    infoHash: "f".repeat(40),
    seeds: 20,
    bytes: 10 * 1024 ** 3,
  };
  const tvRanked = decide(tvTarget, [tvBetter, tvLower]);
  assert.equal(tvRanked[0].outcome, "eligible");
  assert.equal(tvRanked[0].hit.name, tvLower.name);
});

test("movie discovery keeps a better review candidate ahead of a lower eligible grant", async () => {
  const lowerRule = movieGrant(
    "Transformers 2007 1080p WEB-DL",
    "lower.mkv",
    40 * 1024 ** 3,
    "b".repeat(64),
  );
  const { state, request, transfers, searches, collectCalls } = setup([lowerRule], [betterReview], {
    trusted: true,
  });
  await searches.run(request);
  assert.equal(collectCalls(), 1);
  assert.deepEqual(transfers, []);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.match(state.searches.get(request)?.summary ?? "", /Review source and permissions with \/why/);
  const rows = [...state.discoveries.values()].sort((a, b) => a.priority - b.priority);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].release.name, betterReview.name);
  assert.equal(rows[0].decision.outcome, "review");
  assert.equal(rows[0].priority, 0);
  assert.equal(rows[1].release.name, "Transformers 2007 1080p WEB-DL");
  assert.equal(rows[1].decision.outcome, "eligible");
  assert.equal(rows[1].priority, 1);
  assert.equal(state.steps.size, 0);
});

for (const code of ["QUALITY_REVIEW", "CHECKSUM"]) {
  test(`movie ${code} failures stop the candidate and evaluate the next approved release`, async () => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { state, request, transfers, searches, failNext } = setup([topRule, lowerRule], [], {
      trusted: true,
    });
    failNext(code);
    await searches.run(request);

    assert.deepEqual(
      transfers.map((job) => job.rule.name),
      ["Transformers 2007 2160p HDR10"],
    );
    const search = state.searches.get(request);
    assert.ok(search);
    assert.equal(search.phase, "transferring");
    assert.equal(search.summary, "Evaluating alternatives after " + code);
    const rows = [...state.discoveries.values()].sort((a, b) => a.priority - b.priority);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].release.name, "Transformers 2007 2160p HDR10");
    assert.equal(rows[0].rejected, true);
    assert.equal(rows[1].release.name, "Transformers 2007 1080p WEB-DL");
    assert.equal(rows[1].rejected, false);
    const [step] = [...state.steps.values()];
    assert.ok(step);
    assert.equal(step.state, "failed");
    assert.equal(step.error, code);
    assert.equal(state.searchAlerts.length, 1);
    assert.match(
      state.searchAlerts[0].body,
      /rejected; not added to the Library\. Evaluating alternatives/,
    );
    assert.doesNotMatch(state.searchAlerts[0].body, /File held/);
    assert.ok(state.searchLog.some((entry) => entry.code === code));
    assert.ok(state.searchLog.some((entry) => entry.detail.includes("Evaluating alternatives")));

    search.due = new Date(0);
    await searches.run(request);
    assert.deepEqual(
      transfers.map((job) => job.rule.name),
      ["Transformers 2007 2160p HDR10", "Transformers 2007 1080p WEB-DL"],
    );
    assert.equal(step.state, "bound");
    assert.equal(step.key, rows[1].key);
    assert.equal(state.searches.get(request)?.phase, "transferring");
    assert.match(state.searches.get(request)?.summary ?? "", /Verified unit 1 queued for publication/);
  });
}

test("content rejection message does not claim the rejected file is held", async () => {
  const topRule = movieGrant(
    "Transformers 2007 2160p HDR10",
    "top.mkv",
    20 * 1024 ** 3,
    "a".repeat(64),
  );
  const lowerRule = movieGrant(
    "Transformers 2007 1080p WEB-DL",
    "lower.mkv",
    40 * 1024 ** 3,
    "b".repeat(64),
  );
  const { state, request, searches, failNext } = setup([topRule, lowerRule], [], {
    trusted: true,
  });
  failNext("CONTENT_WRONG_WORK");
  await searches.run(request);
  const logged = state.searchLog.find((entry) => entry.code === "CONTENT_WRONG_WORK");
  assert.ok(logged);
  assert.match(logged.detail, /contains another work/);
  assert.match(logged.detail, /File rejected; not added to the Library\. Evaluating alternatives/);
  assert.doesNotMatch(logged.detail, /File held/);
});

async function runBudgetSearch(details: string[], shared: Record<string, number> = {}) {
  const state = new MemoryState();
  const request = state.seedRequest("tmdb:1858", 1, 1, true);
  const search = state.searches.get(request);
  assert.ok(search);
  search.attempt = 5;
  for (const detail of details) {
    state.searchLog.push({ id: 0, request, code: "QUERY", detail });
  }
  for (const [host, used] of Object.entries(shared)) state.sharedBudget.set(host, used);
  const engine = new Searches(
    state as unknown as State,
    {
      async transfer() {
        return "pending";
      },
      async stop() {},
    },
    { collect: async () => ({ hits: [], notes: [] }) } as never,
    async () => [],
  );
  await engine.run(request);
  return { state, request, search };
}

test("BUDGET_SHARE summary describes this request's daily share, not the provider daily limit", async () => {
  const { search } = await runBudgetSearch(["nyaa-rss · BLAME! · BUDGET_SHARE"]);
  assert.equal(search.phase, "waiting");
  assert.match(
    search.summary,
    /Limited search: this request's daily share of Nyaa searches is reserved for other work\./,
  );
  assert.doesNotMatch(search.summary, /daily Nyaa search limit reached/);
});

test("per-request quota recorded as BUDGET stays a share while shared usage is below daily budget", async () => {
  const { search } = await runBudgetSearch(["nyaa-rss · BLAME! · BUDGET"], { nyaa: 59 });
  assert.equal(search.phase, "waiting");
  assert.match(
    search.summary,
    /Limited search: this request's daily share of Nyaa searches is reserved for other work\./,
  );
  assert.doesNotMatch(search.summary, /daily Nyaa search limit reached/);
});

test("mixed provider budgets keep daily and per-request share exhaustion distinct", async () => {
  const { search } = await runBudgetSearch(
    [
      "prowlarr · Transformers 2007 · BUDGET",
      "getcomics · Y: The Last Man · BUDGET_SHARE",
    ],
    { prowlarr: 30 },
  );
  assert.equal(search.phase, "waiting");
  assert.match(search.summary, /Limited search: daily Prowlarr search limit reached\./);
  assert.match(
    search.summary,
    /This request's daily share of GetComics searches is reserved for other work\./,
  );
  assert.doesNotMatch(search.summary, /daily Prowlarr and GetComics/);
  assert.doesNotMatch(search.summary, /daily GetComics/);
});

test("provider-wide BUDGET at the shared daily limit keeps the reset message", async () => {
  const { search } = await runBudgetSearch(["nyaa-rss · BLAME! · BUDGET"], { nyaa: 90 });
  assert.equal(search.phase, "waiting");
  assert.match(search.summary, /Limited search: daily Nyaa search limit reached\./);
  assert.match(search.summary, /Will try again at 2027-01-01 00:00 UTC when the limit resets\./);
  assert.doesNotMatch(search.summary, /this request's daily share/i);
});

test("explicit rejection of the preferred movie release allows the next approved candidate", async () => {
  const topRule = movieGrant("Transformers 2007 2160p HDR10", "top.mkv", 20 * 1024 ** 3, "a".repeat(64));
  const lowerRule = movieGrant(
    "Transformers 2007 1080p WEB-DL",
    "lower.mkv",
    40 * 1024 ** 3,
    "b".repeat(64),
  );
  const { state, request, transfers, searches } = setup([topRule, lowerRule]);
  await searches.run(request);
  const top = [...state.discoveries.values()].find((row) => row.priority === 0);
  const lower = [...state.discoveries.values()].find((row) => row.priority === 1);
  assert.ok(top && lower);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.equal(transfers.length, 0);
  assert.equal(top.rejected, false);
  assert.match(
    await control(state.pool as unknown as PoolClient, "local", "/approve " + request + " " + lower.key),
    /^Approved /,
  );
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.equal(transfers.length, 0);
  assert.equal(top.rejected, false);
  const reply = await control(
    state.pool as unknown as PoolClient,
    "local",
    "/reject " + request + " " + top.key,
  );
  assert.match(reply, /^Rejected /);
  await searches.run(request);
  assert.equal(top.rejected, true);
  assert.deepEqual(
    transfers.map((job) => job.rule.name),
    ["Transformers 2007 1080p WEB-DL"],
  );
  const [step] = [...state.steps.values()];
  assert.equal(step.state, "bound");
  assert.equal(step.key, lower.key);
  assert.equal(state.searches.get(request)?.summary, "Verified unit 1 queued for publication.");
});

test("quality-first movie selection prompts approval for the best release without using a lower approval", async () => {
  const topRule = movieGrant("Transformers 2007 2160p HDR10", "top.mkv", 20 * 1024 ** 3, "a".repeat(64));
  const lowerRule = movieGrant(
    "Transformers 2007 1080p WEB-DL",
    "lower.mkv",
    40 * 1024 ** 3,
    "b".repeat(64),
  );
  const { state, request, transfers, searches } = setup([topRule, lowerRule]);
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.match(state.searches.get(request)?.summary ?? "", /Approve once with \/approve/);
  assert.equal(transfers.length, 0);
  const lower = [...state.discoveries.values()].find((row) => row.priority === 1);
  assert.ok(lower);
  lower.accepted = true;
  await control(state.pool as unknown as PoolClient, "local", "/retry " + request);
  await searches.run(request);
  assert.equal(transfers.length, 0);
  assert.match(state.searches.get(request)?.summary ?? "", /Approve once with \/approve/);
  const top = [...state.discoveries.values()].find((row) => row.priority === 0);
  assert.ok(top);
  assert.equal(top.key, fingerprint(top.release));
  assert.match(
    await control(state.pool as unknown as PoolClient, "local", "/approve " + request + " " + top.key),
    /^Approved /,
  );
  await searches.run(request);
  assert.deepEqual(
    transfers.map((job) => job.rule.name),
    ["Transformers 2007 2160p HDR10"],
  );
  const [step] = [...state.steps.values()];
  assert.equal(step.state, "bound");
  assert.equal(step.key, top.key);
  assert.equal(state.searches.get(request)?.phase, "transferring");
});

test("staged movie selection cannot be changed or bypassed by refresh, approval or retry", async () => {
  const topRule = movieGrant("Transformers 2007 2160p HDR10", "top.mkv", 20 * 1024 ** 3, "a".repeat(64));
  const lowerRule = movieGrant(
    "Transformers 2007 1080p WEB-DL",
    "lower.mkv",
    40 * 1024 ** 3,
    "b".repeat(64),
  );
  const { state, request, transfers, searches, collectCalls } = setup([topRule, lowerRule]);
  await searches.run(request);
  const search = state.searches.get(request);
  assert.ok(search);
  assert.equal(search.phase, "review");
  assert.equal(transfers.length, 0);
  const top = [...state.discoveries.values()].find((row) => row.priority === 0);
  const lower = [...state.discoveries.values()].find((row) => row.priority === 1);
  assert.ok(top && lower);
  const asset = [...state.assets.values()][0];
  top.accepted = true;
  state.steps.set(asset.id, {
    asset: asset.id,
    request,
    key: top.key,
    state: "prestaged",
    revision: search.revision,
    progress: 20 * 1024 ** 3,
    progress_at: new Date(),
    error: null,
    failures: 0,
  });
  const collectBefore = collectCalls();
  const attemptBefore = search.attempt;
  search.due = new Date(0);
  await searches.run(request);
  assert.equal(collectCalls(), collectBefore);
  assert.equal(search.attempt, attemptBefore);
  assert.equal(search.phase, "review");
  assert.equal(transfers.length, 0);
  assert.equal(state.steps.get(asset.id)!.key, top.key);

  assert.match(
    await control(state.pool as unknown as PoolClient, "local", "/approve " + request + " " + lower.key),
    /^Approved /,
  );
  assert.equal(lower.accepted, true);
  assert.ok(search.due.getTime() <= Date.now());
  await searches.run(request);
  assert.equal(transfers.length, 0);
  assert.equal(state.steps.get(asset.id)!.key, top.key);
  assert.equal(state.steps.get(asset.id)!.state, "prestaged");

  assert.equal(
    await control(state.pool as unknown as PoolClient, "local", "/retry " + request),
    "Search queued again.",
  );
  await searches.run(request);
  assert.equal(collectCalls(), collectBefore);
  assert.equal(transfers.length, 0);
  assert.equal(state.steps.get(asset.id)!.key, top.key);
  assert.equal(state.steps.get(asset.id)!.state, "prestaged");
});

test("preparing and predownloading staging block search refresh, preserve expiry and stop in-flight discovery upserts", async () => {
  const topRule = movieGrant(
    "Transformers 2007 2160p HDR10",
    "top.mkv",
    20 * 1024 ** 3,
    "a".repeat(64),
  );
  for (const state of ["preparing", "predownloading"] as const) {
    const { state: memory, request, transfers, searches, collectCalls } = setup([topRule], [], {
      trusted: true,
    });
    const asset = [...memory.assets.values()][0];
    const search = memory.searches.get(request);
    assert.ok(search);
    memory.steps.set(asset.id, {
      asset: asset.id,
      request,
      key: "staged-key",
      state,
      revision: search.revision,
      progress: 0,
      progress_at: new Date(),
      error: null,
      failures: 0,
    });
    search.due = new Date(0);
    await searches.run(request);
    assert.equal(collectCalls(), 0);
    assert.equal(transfers.length, 0);
    assert.equal(memory.steps.get(asset.id)!.state, state);
    assert.equal(memory.steps.get(asset.id)!.key, "staged-key");
    assert.equal(search.attempt, 0);
    assert.equal(memory.discoveries.size, 0);
    assert.equal(search.phase, "searching");

    search.expires = new Date(Date.now() - 1000);
    search.due = new Date(0);
    await searches.run(request);
    assert.equal(search.phase, "expired");
    assert.equal(memory.steps.get(asset.id)!.state, state);
  }

  const race = setup([topRule], [], { trusted: true });
  const asset = [...race.state.assets.values()][0];
  const search = race.state.searches.get(race.request);
  assert.ok(search);
  const hit = authorizedHits(target, [topRule])[0];
  const internal = race.searches as unknown as {
    discovery: { collect: () => Promise<{ hits: Hit[]; notes: string[] }> };
  };
  internal.discovery.collect = async () => {
    race.state.steps.set(asset.id, {
      asset: asset.id,
      request: race.request,
      key: "race-stage-key",
      state: "preparing",
      revision: search.revision,
      progress: 0,
      progress_at: new Date(),
      error: null,
      failures: 0,
    });
    return { hits: [hit], notes: ["prowlarr · in-flight stage race"] };
  };
  await race.searches.run(race.request);
  assert.equal(race.transfers.length, 0);
  assert.equal(race.state.steps.get(asset.id)!.state, "preparing");
  assert.equal(race.state.steps.get(asset.id)!.key, "race-stage-key");
  assert.equal(search.attempt, 0);
  assert.equal(race.state.discoveries.size, 0);
  assert.equal(search.phase, "searching");
});

test("normal downloading steps resume while active staging states still block fallback", async () => {
  const topRule = movieGrant(
    "Transformers 2007 2160p HDR10",
    "top.mkv",
    20 * 1024 ** 3,
    "a".repeat(64),
  );
  const env = setup([topRule], [], { trusted: true });
  await env.searches.run(env.request);
  assert.equal(env.transfers.length, 1);
  const search = env.state.searches.get(env.request);
  assert.ok(search);
  const asset = [...env.state.assets.values()][0];
  const step = env.state.steps.get(asset.id);
  assert.ok(step);
  assert.equal(step.state, "bound");

  for (const resumed of ["planned", "downloading"] as const) {
    env.state.steps.get(asset.id)!.state = resumed;
    search.phase = "transferring";
    search.due = new Date(0);
    env.transfers.length = 0;
    await env.searches.run(env.request);
    assert.equal(env.transfers.length, 1);
    assert.equal(env.state.steps.get(asset.id)!.state, "bound");
    assert.equal(env.state.steps.get(asset.id)!.key, step.key);
  }

  env.state.steps.get(asset.id)!.state = "preparing";
  search.phase = "transferring";
  search.due = new Date(0);
  env.transfers.length = 0;
  await env.searches.run(env.request);
  assert.equal(env.transfers.length, 0);
  assert.equal(env.state.steps.get(asset.id)!.state, "preparing");

  env.state.steps.get(asset.id)!.state = "prestopped";
  search.phase = "transferring";
  search.due = new Date(0);
  env.transfers.length = 0;
  await env.searches.run(env.request);
  assert.equal(env.transfers.length, 1);
  assert.equal(env.state.steps.get(asset.id)!.state, "bound");
});

test("discovery upsert clears accepted for changed hashes and preserves explicit rejection or revocation", async () => {
  const rule = movieGrant(
    "Transformers 2007 2160p HDR10",
    "top.mkv",
    20 * 1024 ** 3,
    "a".repeat(64),
  );
  const env = setup([], []);
  const base = authorizedHits(target, [rule])[0];
  const first = { ...base, infoHash: "a".repeat(40) };
  let collected: Hit = first;
  const internal = env.searches as unknown as {
    discovery: { collect: () => Promise<{ hits: Hit[]; notes: string[] }> };
  };
  internal.discovery.collect = async () => ({
    hits: [collected],
    notes: ["prowlarr · hash identity"],
  });
  await env.searches.run(env.request);
  assert.equal(env.state.discoveries.size, 1);
  const [discovery] = [...env.state.discoveries.values()];
  const key = discovery.key;
  assert.equal(discovery.release.infoHash, "a".repeat(40));
  assert.equal(discovery.accepted, false);
  discovery.accepted = true;
  const search = env.state.searches.get(env.request);
  assert.ok(search);
  collected = { ...base, infoHash: "b".repeat(40) };
  search.due = new Date(0);
  await env.searches.run(env.request);
  const updated = env.state.discoveries.get(`${env.request}|${key}`);
  assert.ok(updated);
  assert.equal(updated.key, key);
  assert.equal(updated.release.infoHash, "b".repeat(40));
  assert.equal(updated.accepted, false);
  assert.equal(env.state.steps.size, 0);
  assert.equal(env.transfers.length, 0);

  updated.rejected = true;
  search.due = new Date(0);
  await env.searches.run(env.request);
  assert.equal(updated.rejected, true);
  assert.equal(updated.accepted, false);

  updated.rejected = false;
  updated.accepted = true;
  updated.accepted = false;
  search.due = new Date(0);
  await env.searches.run(env.request);
  assert.equal(updated.accepted, false);
  assert.equal(updated.rejected, false);
});

test("movie ranking uses explicit bitrate, reliable source and noisy tags independently of subtitles", () => {
  const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "prowlarr",
    origin: "1337x",
    ref,
    name,
    seeds: 10,
    ...extra,
  });
  const gb = (n: number) => n * 1024 ** 3;

  const lowBitrate = hit("bitrate:low", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Video\nVideo Bitrate: 4 Mbps\nAudio: 640 kbps",
  });
  const highBitrate = hit("bitrate:high", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Video\nVideo Bitrate: 14 Mbps\nAudio: 640 kbps",
  });
  const bitrateRanked = decide(target, [lowBitrate, highBitrate]);
  assert.equal(bitrateRanked[0].hit.ref, "bitrate:high");
  assert.equal(bitrateRanked[0].ranking.evidence?.bitrateOrigin, "description");
  assert.equal(bitrateRanked[0].ranking.evidence?.bitrateKbps, 14000);
  assert.match(bitrateRanked[0].ranking.summary, /explicit 14 Mbps/);
  assert.ok(
    bitrateRanked[0].reasons.includes(
      "ranking: " + bitrateRanked[0].ranking.summary,
    ),
  );

  const subtitleBitrate = hit("bitrate:subs", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Subtitles: English 20 Mbps\nAudio: 640 kbps",
  });
  const [ignoredSubtitle] = decide(target, [subtitleBitrate]);
  assert.equal(ignoredSubtitle.ranking.evidence?.bitrateOrigin, undefined);
  assert.equal(ignoredSubtitle.ranking.evidence?.proxyOrigin, "size");

  const metadataBitrate = hit("bitrate:meta", "Transformers 2007 1080p BluRay", {
    bytes: gb(1),
    source: "BluRay",
    bitrateKbps: 20000,
    description: "Video Bitrate: 2 Mbps",
  });
  const [metadata] = decide(target, [metadataBitrate]);
  assert.equal(metadata.ranking.evidence?.source, "bluray");
  assert.equal(metadata.ranking.evidence?.sourceOrigin, "metadata");
  assert.equal(metadata.ranking.evidence?.bitrateOrigin, "metadata");
  assert.equal(metadata.ranking.evidence?.bitrateKbps, 20000);

  const descriptionSource = hit("source:desc", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(10),
    description: "Source: BluRay\nVideo Bitrate: 10 Mbps",
  });
  const [described] = decide(target, [descriptionSource]);
  assert.equal(described.ranking.evidence?.source, "bluray");
  assert.equal(described.ranking.evidence?.sourceOrigin, "description");

  const bluray = hit("source:bluray", "Transformers 2007 1080p BluRay", {
    bytes: gb(10),
    bitrateKbps: 10000,
  });
  const web = hit("source:web", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(10),
    bitrateKbps: 10000,
  });
  const sourceOrder = decide(target, [web, bluray]);
  assert.deepEqual(
    sourceOrder.map((row) => row.ranking.evidence?.source),
    ["bluray", "webdl"],
  );
  assert.ok(sourceOrder[0].quality > sourceOrder[1].quality);

  const noisy = hit("noise:negative", "Transformers 2007 1080p 1920x1080 NOT 2160p HDRip", {
    bytes: gb(20),
    bitrateKbps: 50000,
  });
  const restored = hit("noise:restored", "Transformers 2007 4K Restored 1080p", {
    bytes: gb(20),
  });
  const realHdr = hit("noise:hdr", "Transformers 2007 2160p HDR10", { bytes: gb(20) });
  const noisyRanked = decide(target, [realHdr, noisy, restored]);
  assert.equal(noisyRanked[0].hit.ref, "noise:hdr");
  const noisyRow = noisyRanked.find((row) => row.hit.ref === "noise:negative");
  const restoredRow = noisyRanked.find((row) => row.hit.ref === "noise:restored");
  assert.equal(noisyRow?.ranking.evidence?.resolution, "1080p");
  assert.equal(noisyRow?.ranking.evidence?.uhd, false);
  assert.equal(noisyRow?.ranking.evidence?.hdr, false);
  assert.equal(restoredRow?.ranking.evidence?.resolution, "1080p");
  assert.equal(restoredRow?.ranking.evidence?.uhd, false);

  const subtitleFree = hit("subtitle:free", "Transformers 2007 2160p HDR10", {
    bytes: gb(20),
    description: "Video Bitrate: 20 Mbps\nSubtitles: English, Spanish",
  });
  const subtitleMissing = {
    ...subtitleFree,
    ref: "subtitle:missing",
    infoHash: "1".repeat(40),
    subtitles: [],
    subtitleReady: false,
    subtitleReview: "SUBTITLE_REVIEW",
  } as unknown as Hit;
  const subtitlePresent = {
    ...subtitleFree,
    ref: "subtitle:present",
    infoHash: "2".repeat(40),
    subtitles: ["en", "es-419"],
    subtitleReady: true,
  } as unknown as Hit;
  const [withoutSubtitles] = decide(target, [subtitleMissing]);
  const [withSubtitles] = decide(target, [subtitlePresent]);
  assert.equal(withoutSubtitles.quality, withSubtitles.quality);
  assert.equal(withoutSubtitles.ranking.summary, withSubtitles.ranking.summary);
  assert.equal(withoutSubtitles.ranking.evidence?.bitrateKbps, 20000);

  const missing = decide(target, [
    { provider: "nyaa", ref: "meta:missing", name: "Transformers 2007" },
  ])[0];
  assert.ok(Number.isFinite(missing.quality));
  assert.equal(missing.ranking.evidence?.proxyOrigin, "missing");
  assert.equal(missing.ranking.evidence?.sourceOrigin, "missing");
  assert.ok(missing.ranking.evidence?.missing.includes("bitrate/size"));
  assert.ok(missing.ranking.evidence?.missing.includes("size"));
  assert.match(missing.ranking.summary, /bitrate\/size unknown/);
});

test("movie ranking avoids ambiguous titles and cut substitutions while preserving Criterion", () => {
  const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "prowlarr",
    ref,
    name,
    seeds: 10,
    ...extra,
  });
  const gb = (n: number) => n * 1024 ** 3;

  const titleRanked = decide(target, [
    hit("title:prime", "Transformers Prime 2007 2160p HDR10", { bytes: gb(30) }),
    hit("title:years", "Transformers 2007 2017 2160p HDR10", { bytes: gb(30) }),
    hit("title:valid", "Transformers 2007 1920x1080 1080p WEB-DL", { bytes: gb(8) }),
  ]);
  const ambiguousTitle = titleRanked.find((row) => row.hit.ref === "title:prime");
  const ambiguousYear = titleRanked.find((row) => row.hit.ref === "title:years");
  const validTitle = titleRanked.find((row) => row.hit.ref === "title:valid");
  assert.equal(ambiguousTitle?.outcome, "reject");
  assert.ok(ambiguousTitle?.reasons.includes("ambiguous title"));
  assert.equal(ambiguousYear?.outcome, "reject");
  assert.ok(ambiguousYear?.reasons.includes("ambiguous year"));
  assert.equal(validTitle?.outcome, "review");
  assert.ok(!validTitle?.reasons.includes("wrong year or run"));

  const editionTarget = { ...target, edition: "Director's Cut" };
  const editionRanked = decide(editionTarget, [
    hit("cut:match", "Transformers 2007 Directors Cut 1080p WEB-DL", { bytes: gb(10) }),
    hit("cut:theatrical", "Transformers 2007 Theatrical Cut 2160p HDR10", { bytes: gb(30) }),
    hit("cut:unlabeled", "Transformers 2007 2160p HDR10", { bytes: gb(30) }),
    hit("cut:ambiguous", "Transformers 2007 Final Cut Theatrical Cut 2160p HDR10", {
      bytes: gb(30),
    }),
    hit("cut:negated", "Transformers 2007 Theatrical Cut Not Final Cut 2160p HDR10", {
      bytes: gb(30),
    }),
  ]);
  assert.equal(editionRanked[0].hit.ref, "cut:match");
  assert.equal(editionRanked[0].ranking.evidence?.cut.state, "match");
  assert.equal(editionRanked[0].ranking.band, "edition-match");
  const theatrical = editionRanked.find((row) => row.hit.ref === "cut:theatrical");
  const unlabeled = editionRanked.find((row) => row.hit.ref === "cut:unlabeled");
  const ambiguousCut = editionRanked.find((row) => row.hit.ref === "cut:ambiguous");
  const negatedCut = editionRanked.find((row) => row.hit.ref === "cut:negated");
  assert.equal(theatrical?.ranking.evidence?.cut.state, "conflict");
  assert.ok(theatrical?.reasons.includes("alternate cut (theatrical)"));
  assert.equal(unlabeled?.ranking.evidence?.cut.state, "unknown");
  assert.ok(unlabeled?.reasons.includes("requested edition not confirmed"));
  assert.equal(ambiguousCut?.ranking.evidence?.cut.state, "ambiguous");
  assert.equal(ambiguousCut?.ranking.band, "edition-ambiguous");
  assert.equal(ambiguousCut?.outcome, "reject");
  assert.ok(ambiguousCut?.reasons.includes("ambiguous alternate cut"));
  assert.equal(negatedCut?.ranking.evidence?.cut.state, "conflict");
  assert.ok(editionRanked.indexOf(theatrical!) > editionRanked.indexOf(unlabeled!));

  const criterionTarget = { ...target, edition: "Final Cut" };
  const criterionRanked = decide(criterionTarget, [
    hit("criterion:1080", "Transformers 2007 Criterion 1080p", { bytes: gb(10) }),
    hit("cut:final", "Transformers 2007 Final Cut 2160p HDR10", { bytes: gb(30) }),
  ]);
  assert.equal(criterionRanked[0].hit.ref, "criterion:1080");
  assert.equal(criterionRanked[0].ranking.band, "criterion");

  const series = catalog.find((entry) => entry.id === "demo-tv");
  const comic = catalog.find((entry) => entry.id === "demo");
  const manga = catalog.find((entry) => entry.id === "demo-manga");
  assert.ok(series && comic && manga);
  const tvRanked = decide(
    { data: series, season: 2, units: [2] },
    [
      hit("tv:1", "Harbor Lights S02E02 2160p HDR10", { bytes: gb(2) }),
      hit("tv:2", "Harbor Lights S02E02 720p", { bytes: gb(1) }),
    ],
  );
  assert.equal(tvRanked.length, 2);
  assert.ok(tvRanked.every((row) => row.outcome === "review"));
  const comicRanked = decide(
    { data: comic, season: 1, units: [1] },
    [hit("comic:digital", "Signal Harbor #1 Digital"), hit("comic:scan", "Signal Harbor #1")],
  );
  assert.equal(comicRanked[0].hit.ref, "comic:digital");
  const mangaRanked = decide(
    { data: manga, season: 1, units: [1] },
    [hit("manga:scan", "Paper Comet c001"), hit("manga:digital", "Paper Comet c001 Digital")],
  );
  const mangaReversed = decide(
    { data: manga, season: 1, units: [1] },
    [hit("manga:digital", "Paper Comet c001 Digital"), hit("manga:scan", "Paper Comet c001")],
  );
  assert.deepEqual(
    mangaRanked.map((row) => row.hit.ref),
    mangaReversed.map((row) => row.hit.ref),
    "claim-only manga attempt order is deterministic and does not treat tags as measured quality",
  );
  assert.ok(mangaRanked.every((row) => row.quality === 0));
  assert.ok(mangaRanked.every((row) => /claim-only/.test(row.ranking.summary)));
});

test("real Searches.run persists movie ranking evidence and explanation without transferring", async () => {
  const { state, request, searches, transfers } = setup(
    [],
    [
      {
        provider: "prowlarr",
        origin: "1337x",
        ref: "1:description-low",
        name: "Transformers 2007 1080p WEB-DL",
        infoHash: "3".repeat(40),
        bytes: 12 * 1024 ** 3,
        seeds: 20,
        description: "Video Bitrate: 4 Mbps",
      },
      {
        provider: "prowlarr",
        origin: "1337x",
        ref: "1:description-high",
        name: "Transformers 2007 1080p WEB-DL",
        infoHash: "4".repeat(40),
        bytes: 12 * 1024 ** 3,
        seeds: 20,
        description: "Video Bitrate: 14 Mbps",
      },
    ],
  );
  await searches.run(request);
  assert.equal(state.searches.get(request)?.phase, "review");
  assert.deepEqual(transfers, []);
  const rows = [...state.discoveries.values()].sort((a, b) => a.priority - b.priority);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].release.ref, "1:description-high");
  assert.equal(rows[0].decision.outcome, "review");
  assert.match(rows[0].decision.ranking?.summary ?? "", /explicit 14 Mbps/);
  assert.ok((rows[0].decision.reasons ?? []).some((reason) => reason.startsWith("ranking: ")));
  assert.equal(rows[1].release.ref, "1:description-low");
});
