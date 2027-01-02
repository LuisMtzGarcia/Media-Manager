import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { catalog, normalize, parse, resolve, type Title } from "../packages/core/catalog";
import { manifest } from "../packages/core/grants";
import { Releases } from "../packages/core/releases";
import { Requests, type Reply } from "../packages/core/requests";
import { Searches, type Job } from "../packages/core/search";
import type { State } from "../packages/core/state";

type FollowRow = {
  actor: string;
  title: string;
  season: number;
  enabled: boolean;
  requested: number[];
  downloaded: number[];
  watched: number[];
  checked: Date | null;
};
type RequestRow = {
  id: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  created: Date;
  notified: boolean;
};
type AssetRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
};
type MonitorRow = {
  actor: string;
  title: string;
  season: number;
  state: string;
  status: string;
  seen: number[];
  complete: boolean;
  autoAcquire: boolean;
  packState: Record<string, unknown>;
  publicationFloor: number | null;
  futureOnly: boolean;
  checked: Date | null;
  error: string | null;
};
type SearchRow = {
  request: string;
  phase: string;
  enabled: boolean;
  due: Date;
  expires: Date;
  attempt: number;
  revision: number;
  changed: Date;
  summary: string;
};
type DiscoveryRow = {
  request: string;
  key: string;
  release: Record<string, unknown>;
  decision: Record<string, unknown>;
  attempt: number;
  priority: number;
  rejected: boolean;
  accepted: boolean;
  pack: boolean;
};
type StepRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  revision: number;
  progress_at: Date;
  progress: number;
  error?: string | null;
};

// In-memory PostgreSQL stand-in for book monitor tests. Only synthetic rows
// are stored; no network, live service, media, filesystem or credentials.
class MemoryDB {
  now = new Date("2026-12-21T12:00:00.000Z");
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, structuredClone(entry)]));
  readonly aliases = new Map<string, Set<string>>();
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Reply>();
  readonly follows: FollowRow[] = [];
  readonly requests: RequestRow[] = [];
  readonly assets: AssetRow[] = [];
  readonly monitors = new Map<string, MonitorRow>();
  readonly mangaIntents = new Map<
    string,
    { actor: string; title: string; season: number; scope: string; chapter: number | null; status: string; request?: string }
  >();
  readonly searches = new Map<string, SearchRow>();
  readonly discoveries = new Map<string, DiscoveryRow>();
  readonly steps = new Map<string, StepRow>();
  readonly searchLog: { id: number; request: string; code: string; detail: string }[] = [];
  readonly searchAlerts: { id: number; request: string; body: string }[] = [];
  readonly trustedSources = new Set<string>();
  readonly events: { code: string; trace?: string; provider?: string }[] = [];
  readonly statements: { sql: string; params: unknown[] }[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private nextLog = 0;
  private nextAlert = 0;

  constructor() {
    for (const title of this.titles.values())
      for (const alias of [title.name, ...title.aliases]) this.addAlias(title.id, normalize(alias));
  }

  advance(ms: number) {
    this.now = new Date(this.now.getTime() + ms);
  }

  private addAlias(title: string, alias: string) {
    const set = this.aliases.get(title) ?? new Set<string>();
    set.add(alias);
    this.aliases.set(title, set);
  }

  follow(actor: string, title: string, season = 1) {
    return this.follows.find(
      (row) => row.actor === actor && row.title === title && row.season === season,
    );
  }

  monitor(actor: string, title: string, season = 1) {
    return this.monitors.get(`${actor}|${title}|${season}`);
  }

  asset(title: string, season: number, unit: number) {
    return this.assets.find((row) => row.title === title && row.season === season && row.unit === unit);
  }

  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: (_destroyed?: unknown) => {},
    }),
  };

  async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const run = this.chain.then(() =>
      fn({
        query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      } as unknown as PoolClient),
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  async event(code: string, trace?: string, provider?: string) {
    this.events.push({ code, trace, provider });
  }

  async put(_db: PoolClient, title: Title) {
    this.titles.set(title.id, structuredClone(title));
    for (const alias of [title.name, ...title.aliases]) this.addAlias(title.id, normalize(alias));
  }

  async search(_db: PoolClient, text: string) {
    const needle = normalize(parse(text).query);
    if (!needle || needle.length > 120) return [];
    const candidates = [...this.titles.values()].filter(
      (title) =>
        !title.retired &&
        [title.name, ...title.aliases].some((alias) => {
          const normalized = normalize(alias);
          return normalized === needle || normalized.startsWith(needle) || needle.startsWith(normalized);
        }),
    );
    return resolve(text, candidates);
  }

  asState() {
    return this as unknown as State;
  }

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private clone<T>(value: T): T {
    return structuredClone(value);
  }

  private async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    this.statements.push({ sql, params: this.clone(p) });
    const now = this.now;
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const key = () => [String(p[0]), String(p[1]), Number(p[2])] as const;

    if (lower.startsWith("insert into titles values")) {
      this.titles.set(String(p[0]), this.clone(p[1] as Title));
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into aliases values")) {
      this.addAlias(String(p[0]), String(p[1]));
      return this.ok([], 1);
    }
    if (lower.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(p[0]));
      return title ? this.ok([{ data: this.clone(title) }], 1) : this.ok([], 0);
    }

    if (lower.startsWith("insert into conversations")) {
      const actor = String(p[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return this.ok([], 1);
    }
    if (lower.startsWith("select context from conversations where actor=$1 for update")) {
      const context = this.conversations.get(String(p[0]));
      return context ? this.ok([{ context: this.clone(context) }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("update conversations set context=$1 where actor=$2")) {
      this.conversations.set(String(p[1]), this.clone(p[0] as Record<string, unknown>));
      return this.ok([], 1);
    }
    if (lower.startsWith("select reply from messages where actor=$1 and mid=$2")) {
      const reply = this.messages.get(`${String(p[0])}|${String(p[1])}`);
      return reply ? this.ok([{ reply: this.clone(reply) }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("insert into messages values($1,$2,$3)")) {
      this.messages.set(`${String(p[0])}|${String(p[1])}`, this.clone(p[2] as Reply));
      return this.ok([], 1);
    }
    if (lower.startsWith("select intake_id from comic_intake_questions")) return this.ok([], 0);
    if (lower.startsWith("delete from comic_intake_questions")) return this.ok([], 0);
    if (lower.startsWith("select state,sent_at from telegram_outbox")) return this.ok([], 0);

    if (lower.startsWith("insert into follows(actor,title,season) values($1,$2,$3)")) {
      const [actor, title, season] = key();
      if (!this.follow(actor, title, season))
        this.follows.push({
          actor,
          title,
          season,
          enabled: false,
          requested: [],
          downloaded: [],
          watched: [],
          checked: now,
        });
      return this.ok([], 1);
    }
    if (lower.startsWith("select requested from follows where actor=$1 and title=$2 and season=$3")) {
      const follow = this.follow(...key());
      return follow ? this.ok([{ requested: [...follow.requested] }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select enabled from follows where actor=$1 and title=$2 and season=$3")) {
      const follow = this.follow(...key());
      return follow ? this.ok([{ enabled: follow.enabled }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select enabled,requested,downloaded from follows where actor=$1")) {
      const follow = this.follow(...key());
      return follow
        ? this.ok(
            [
              {
                enabled: follow.enabled,
                requested: [...follow.requested],
                downloaded: [...follow.downloaded],
              },
            ],
            1,
          )
        : this.ok([], 0);
    }
    if (lower.startsWith("update follows set requested=requested||$4::int[],enabled=enabled or $5")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      const units = p[3] as number[];
      follow.requested = [...new Set([...follow.requested, ...units])];
      follow.enabled = follow.enabled || Boolean(p[4]);
      follow.checked = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update follows set downloaded=array(select distinct unnest(downloaded||$4::int[]))")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      follow.downloaded = [...new Set([...follow.downloaded, ...(p[3] as number[])])];
      return this.ok([], 1);
    }
    if (lower.startsWith("update follows set enabled=false,checked=now() where actor=$1")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      follow.enabled = false;
      follow.checked = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update follows set enabled=true,checked=now() where actor=$1")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      follow.enabled = true;
      follow.checked = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update follows set enabled=true,checked=null where actor=$1")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      follow.enabled = true;
      follow.checked = null;
      return this.ok([], 1);
    }
    if (lower.startsWith("update follows set checked=now() where actor=$1")) {
      const follow = this.follow(...key());
      if (!follow) return this.ok([], 0);
      follow.checked = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select f.actor,f.title,f.season,t.data,m.pack_state from follows f join titles t on t.id=f.title",
      )
    ) {
      const cutoff = ago(3600000);
      const rows = this.follows
        .filter((follow) => {
          if (!follow.enabled) return false;
          if (follow.checked && follow.checked.getTime() >= cutoff.getTime()) return false;
          const title = this.titles.get(follow.title);
          if (!title || title.retired || !["comic", "manga"].includes(title.kind)) return false;
          const monitor = this.monitor(follow.actor, follow.title, follow.season);
          return !!monitor && ["pending", "active"].includes(monitor.state);
        })
        .sort(
          (a, b) =>
            (a.checked?.getTime() ?? -Infinity) - (b.checked?.getTime() ?? -Infinity) ||
            a.title.localeCompare(b.title) ||
            a.actor.localeCompare(b.actor),
        )
        .slice(0, 30)
        .map((follow) => {
          const monitor = this.monitor(follow.actor, follow.title, follow.season);
          return {
            actor: follow.actor,
            title: follow.title,
            season: follow.season,
            data: this.clone(this.titles.get(follow.title) as Title),
            pack_state: this.clone(monitor?.packState ?? {}),
          };
        });
      return this.ok(rows);
    }

    if (lower.startsWith("insert into requests(actor,title,season,units) values($1,$2,$3,$4)")) {
      const id = crypto.randomUUID();
      this.requests.push({
        id,
        actor: String(p[0]),
        title: String(p[1]),
        season: Number(p[2]),
        units: [...(p[3] as number[])],
        created: now,
        notified: false,
      });
      return this.ok([{ id }], 1);
    }
    if (
      lower.startsWith(
        "select r.id,s.phase,s.expires<=now() expired from requests r left join searches s",
      )
    ) {
      const [actor, title, season] = [String(p[0]), String(p[1]), Number(p[2])];
      const rows = this.requests
        .filter((row) => row.actor === actor && row.title === title && row.season === season)
        .slice(-1)
        .map((row) => {
          const search = this.searches.get(row.id);
          return {
            id: row.id,
            phase: search?.phase ?? null,
            expired: search ? search.expires.getTime() <= now.getTime() : false,
          };
        });
      return this.ok(rows);
    }
    if (lower.startsWith("select r.id,r.title,r.season,r.units,t.data from requests r join titles t")) {
      const actor = String(p[0]);
      const prefix = String(p[1]).replace(/%$/, "");
      const rows = this.requests
        .filter((row) => row.actor === actor && row.id.startsWith(prefix))
        .slice(0, 2)
        .flatMap((row) => {
          const title = this.titles.get(row.title);
          return title
            ? [
                {
                  id: row.id,
                  title: row.title,
                  season: row.season,
                  units: [...row.units],
                  data: this.clone(title),
                },
              ]
            : [];
        });
      return this.ok(rows);
    }
    if (lower.startsWith("insert into assets(title,season,unit,state) select")) {
      const [title, season, units, state] = [String(p[0]), Number(p[1]), p[2] as number[], String(p[3])];
      let count = 0;
      for (const unit of units) {
        if (this.asset(title, season, unit)) continue;
        this.assets.push({ id: crypto.randomUUID(), title, season, unit, state });
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith("select unit,state") &&
      lower.includes("from assets where title=$1 and season=$2 and unit=any($3::int[])")
    ) {
      const [title, season, units] = [String(p[0]), Number(p[1]), p[2] as number[]];
      return this.ok(
        this.assets
          .filter(
            (asset) =>
              asset.title === title && asset.season === season && units.includes(asset.unit),
          )
          .sort((a, b) => a.unit - b.unit)
          .map((asset) => ({ unit: asset.unit, state: asset.state, last_error: null })),
      );
    }
    if (lower.startsWith("insert into searches(request) values($1)")) {
      const request = String(p[0]);
      if (!this.searches.has(request))
        this.searches.set(request, {
          request,
          phase: "searching",
          enabled: false,
          due: now,
          expires: new Date(now.getTime() + 30 * 86400000),
          attempt: 0,
          revision: 0,
          changed: now,
          summary: "",
        });
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set enabled=true where request=$1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.enabled = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events(trace,code) values($1,'confirmed')")) {
      this.events.push({ trace: String(p[0]), code: "CONFIRMED" });
      return this.ok([], 1);
    }

    if (lower.startsWith("insert into book_monitors(actor,title,season,state) values($1,$2,$3,'pending')")) {
      const [actor, title, season] = key();
      if (!this.monitors.has(`${actor}|${title}|${season}`))
        this.monitors.set(`${actor}|${title}|${season}`, {
          actor,
          title,
          season,
          state: "pending",
          status: "unknown",
          seen: [],
          complete: false,
          autoAcquire: false,
          packState: {},
          publicationFloor: null,
          futureOnly: false,
          checked: null,
          error: null,
        });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "insert into book_monitors(actor,title,season,state,checked) values($1,$2,$3,'stopped'",
      )
    ) {
      const [actor, title, season] = key();
      this.monitors.set(`${actor}|${title}|${season}`, {
        actor,
        title,
        season,
        state: "stopped",
        status: "unknown",
        seen: [],
        complete: false,
        autoAcquire: false,
        packState: {},
        publicationFloor: null,
        futureOnly: false,
        checked: now,
        error: null,
      });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "insert into book_monitors(actor,title,season,state,seen,complete,checked) values($1,$2,$3,'finished'",
      )
    ) {
      const [actor, title, season] = key();
      this.monitors.set(`${actor}|${title}|${season}`, {
        actor,
        title,
        season,
        state: "finished",
        status: "unknown",
        seen: [...(p[3] as number[])],
        complete: false,
        autoAcquire: false,
        packState: {},
        publicationFloor: null,
        futureOnly: false,
        checked: now,
        error: null,
      });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,checked",
      )
    ) {
      const [actor, title, season] = key();
      const mapKey = `${actor}|${title}|${season}`;
      const existing = this.monitors.get(mapKey);
      const complete = lower.includes("$5,true,true,null");
      const preserve =
        complete &&
        lower.includes("case when") &&
        existing &&
        ["pending", "active"].includes(existing.state);
      const withFloor = lower.includes("publication_floor,future_only,pack_state");
      const publicationFloor =
        withFloor && p[5] !== null && p[5] !== undefined ? Number(p[5]) : null;
      const packState = withFloor
        ? (JSON.parse(String(p[6])) as Record<string, unknown>)
        : existing && Object.keys(existing.packState).length
          ? this.clone(existing.packState)
          : lower.includes("$6::jsonb")
            ? { mode: "follow" }
            : {};
      this.monitors.set(mapKey, {
        actor,
        title,
        season,
        state: preserve ? existing.state : String(p[3]),
        status: existing?.status ?? "unknown",
        seen: preserve ? [...existing.seen] : [...(p[4] as number[])],
        complete,
        autoAcquire: true,
        packState,
        publicationFloor,
        futureOnly: false,
        checked: null,
        error: null,
      });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select state,seen,complete,auto_acquire,pack_state,publication_floor,future_only from book_monitors where actor=$1",
      )
    ) {
      const monitor = this.monitor(...key());
      return monitor
        ? this.ok([
            {
              state: monitor.state,
              seen: [...monitor.seen],
              complete: monitor.complete,
              auto_acquire: monitor.autoAcquire,
              pack_state: this.clone(monitor.packState),
              publication_floor: monitor.publicationFloor,
              future_only: monitor.futureOnly,
            },
          ], 1)
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select state,seen,complete,auto_acquire,pack_state from book_monitors where actor=$1",
      )
    ) {
      const monitor = this.monitor(...key());
      return monitor
        ? this.ok([
            {
              state: monitor.state,
              seen: [...monitor.seen],
              complete: monitor.complete,
              auto_acquire: monitor.autoAcquire,
              pack_state: this.clone(monitor.packState),
            },
          ], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select state,seen,complete,auto_acquire from book_monitors where actor=$1")) {
      const monitor = this.monitor(...key());
      return monitor
        ? this.ok([
            {
              state: monitor.state,
              seen: [...monitor.seen],
              complete: monitor.complete,
              auto_acquire: monitor.autoAcquire,
            },
          ], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select state,auto_acquire from book_monitors where actor=$1")) {
      const monitor = this.monitor(...key());
      return monitor
        ? this.ok([{ state: monitor.state, auto_acquire: monitor.autoAcquire }], 1)
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "update book_monitors set auto_acquire=true,checked=null,error=null where actor=$1",
      )
    ) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.autoAcquire = true;
      monitor.checked = null;
      monitor.error = null;
      return this.ok([], 1);
    }
    if (lower.startsWith("select state from book_monitors where actor=$1")) {
      const monitor = this.monitor(...key());
      return monitor ? this.ok([{ state: monitor.state }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("update book_monitors set status=$4 where actor=$1")) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.status = String(p[3]);
      return this.ok([], 1);
    }
    if (lower.startsWith("update book_monitors set state='stopped',complete=false,auto_acquire=false")) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.state = "stopped";
      monitor.complete = false;
      monitor.autoAcquire = false;
      monitor.seen = [...(p[3] as number[])];
      monitor.checked = now;
      monitor.error = null;
      return this.ok([], 1);
    }
    if (lower.startsWith("update book_monitors set checked=now(),error=$4")) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.checked = now;
      monitor.error = String(p[3]);
      return this.ok([], 1);
    }
    if (lower.startsWith("update book_monitors set state='finished',complete=false,seen=$4")) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.state = "finished";
      monitor.complete = false;
      monitor.autoAcquire = false;
      monitor.seen = [...(p[3] as number[])];
      monitor.checked = now;
      monitor.error = null;
      return this.ok([], 1);
    }
    if (lower.startsWith("update book_monitors set state='active',seen=$4,complete=false")) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.state = "active";
      monitor.seen = [...(p[3] as number[])];
      monitor.complete = false;
      if (lower.includes("pack_state=$5")) {
        monitor.packState = JSON.parse(String(p[4])) as Record<string, unknown>;
      }
      monitor.checked = now;
      monitor.error = null;
      return this.ok([], 1);
    }

    if (lower.startsWith("select pg_try_advisory_lock")) return this.ok([{ ok: true }]);
    if (lower.startsWith("select 1 from acquisition_steps where request=$1 and state in (")) {
      const states = [...lower.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      const rows = [...this.steps.values()]
        .filter((step) => step.request === String(p[0]) && states.includes(step.state))
        .slice(0, 1)
        .map(() => ({ "?column?": 1 }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select s.*,s.expires<=now() expired,r.actor,t.data,r.season,r.units as requested,array(select unit from assets",
      )
    ) {
      const search = this.searches.get(String(p[0]));
      if (
        !search ||
        !["searching", "transferring", "review", "waiting"].includes(search.phase) ||
        !(search.due.getTime() <= now.getTime() || search.expires.getTime() <= now.getTime())
      )
        return this.ok([], 0);
      const request = this.requests.find((row) => row.id === search.request);
      const title = request ? this.titles.get(request.title) : undefined;
      if (!request || !title) return this.ok([], 0);
      const units = this.assets
        .filter(
          (asset) =>
            asset.title === request.title &&
            asset.season === request.season &&
            request.units.includes(asset.unit) &&
            asset.state === "needs_source",
        )
        .map((asset) => asset.unit)
        .sort((a, b) => a - b);
      return this.ok([
        {
          ...this.clone(search),
          expired: search.expires.getTime() <= now.getTime(),
          actor: request.actor,
          data: this.clone(title),
          season: request.season,
          requested: [...request.units],
          units,
        },
      ], 1);
    }
    if (lower.startsWith("select request from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search &&
        search.revision === Number(p[1]) &&
        search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("update searches set attempt=attempt+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.attempt++;
      search.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into discoveries(request,key,release,decision,priority,attempt) select")) {
      const request = String(p[0]);
      const attempt = Number(p[1]);
      const payload = JSON.parse(String(p[2])) as {
        key: string;
        release: Record<string, unknown>;
        decision: Record<string, unknown>;
        priority: number;
      }[];
      for (const row of payload) {
        const existing = this.discoveries.get(`${request}|${row.key}`);
        this.discoveries.set(`${request}|${row.key}`, {
          request,
          key: row.key,
          release: this.clone(row.release),
          decision: this.clone(row.decision),
          attempt,
          priority: row.priority,
          rejected: existing?.rejected ?? false,
          accepted: existing?.accepted ?? false,
          pack: existing?.pack ?? false,
        });
      }
      return this.ok([], payload.length);
    }
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.rejected)
        .map((row) => ({ key: row.key }));
      return this.ok(rows);
    }
    if (lower.startsWith("select l.provider,l.name,l.series,l.year,l.ref,l.kind,l.format,l.issue,l.issue_from,l.issue_to from comic_intake_listings"))
      return this.ok([]);
    if (
      lower.startsWith(
        "select s.request id from searches s join requests r on r.id=s.request where s.phase='expired'",
      )
    ) {
      return this.ok([]);
    }
    if (lower.startsWith("insert into search_log(request,code,detail) values($1,$2,$3)")) {
      this.searchLog.push({
        id: ++this.nextLog,
        request: String(p[0]),
        code: String(p[1]),
        detail: String(p[2]),
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into search_alerts(request,body) values($1,$2)")) {
      this.searchAlerts.push({
        id: ++this.nextAlert,
        request: String(p[0]),
        body: String(p[1]),
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("select detail from search_log where request=$1 and code='query'")) {
      const rows = this.searchLog
        .filter((row) => row.request === String(p[0]) && row.code === "QUERY")
        .slice(-10)
        .reverse()
        .map((row) => ({ detail: row.detail }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select d.*,ts.actor is not null trusted from discoveries d left join trusted_sources ts",
      )
    ) {
      const [request, attempt, actor, kind] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
      ];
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
          const identity = `${String(row.release.provider ?? "")}/${String(row.release.issuer ?? "")}`;
          return {
            ...this.clone(row),
            trusted: this.trustedSources.has(`${actor}|${kind}|${identity}`),
          };
        });
      return this.ok(rows);
    }
    if (lower.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (
      lower.startsWith(
        "update searches set phase=$2,summary=$3,due=now()+$4*interval '1 second',changed=now()",
      )
    ) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = new Date(now.getTime() + Number(p[3]) * 1000);
      search.changed = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select a.id from assets a join searches s on s.request=$1 and s.revision=$2 and ",
      ) &&
      lower.includes("s.phase<>'cancelled' where a.title=$3")
    ) {
      const [request, revision, title, season, unit] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        Number(p[3]),
        Number(p[4]),
      ];
      const search = this.searches.get(request);
      const enabled =
        !!search &&
        (search.enabled ||
          !this.searchLog.some(
            (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
          ));
      if (!search || search.revision !== revision || !enabled || search.phase === "cancelled")
        return this.ok([], 0);
      const asset = this.asset(title, season, unit);
      if (asset?.state !== "needs_source") return this.ok([], 0);
      return this.ok([{ id: asset.id }], 1);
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
    if (lower.startsWith("insert into acquisition_steps(asset,request,key,state,revision) values")) {
      const [asset, request, keyName, revision] = [
        String(p[0]),
        String(p[1]),
        String(p[2]),
        Number(p[3]),
      ];
      const existing = this.steps.get(asset);
      if (
        existing &&
        !["failed", "stopped", "prestaged", "prestopped", "prefailed"].includes(existing.state)
      )
        return this.ok([], 0);
      this.steps.set(asset, {
        asset,
        request,
        key: keyName,
        state: "planned",
        revision,
        progress_at: now,
        progress: 0,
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
        ? this.ok([this.clone(step)], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("update acquisition_steps set state='bound',error=null,failures=0,changed=now() where asset=$1")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.state = "bound";
      step.error = null;
      (step as StepRow & { failures?: number }).failures = 0;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select 1 from searches s join discoveries d on d.request=s.request where s.request=$1 and s.revision>=$2 and ",
      )
    ) {
      const [request, revision, keyName, actor, kind, identity] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
        String(p[4]),
        String(p[5]),
      ];
      const search = this.searches.get(request);
      const enabled =
        !!search &&
        (search.enabled ||
          !this.searchLog.some(
            (row) => row.request === request && row.code === "ACQUISITION_DISABLED",
          ));
      if (
        !search ||
        search.revision < revision ||
        !enabled ||
        search.expires.getTime() <= now.getTime() ||
        search.phase === "cancelled"
      )
        return this.ok([], 0);
      const discovery = this.discoveries.get(`${request}|${keyName}`);
      const trusted = this.trustedSources.has(`${actor}|${kind}|${identity}`);
      if (!discovery || discovery.rejected || !(discovery.accepted || trusted)) return this.ok([], 0);
      return this.ok([{ "?column?": 1 }], 1);
    }
    if (
      lower.startsWith(
        "select s.*,r.actor,r.season,r.title,r.units,r.created,t.data->>'year' as catalog_year",
      )
    ) {
      const actor = String(p[0]);
      const like = String(p[1]);
      const limit = Number.isFinite(Number(p[2])) ? Number(p[2]) : 15;
      const offset = Number.isFinite(Number(p[3])) ? Number(p[3]) : 0;
      const matches = (value: string) =>
        like === "%" ? true : like.endsWith("%") ? value.startsWith(like.slice(0, -1)) : value === like;
      const rows = [...this.searches.values()]
        .flatMap((search) => {
          const request = this.requests.find((row) => row.id === search.request);
          const title = request ? this.titles.get(request.title) : undefined;
          if (!request || !title || request.actor !== actor || !matches(search.request)) return [];
          const top = [...this.discoveries.values()]
            .filter((row) => row.request === search.request && row.attempt === search.attempt)
            .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))[0];
          return [
            {
              ...this.clone(search),
              actor: request.actor,
              season: request.season,
              title: request.title,
              units: [...request.units],
              created: (request as { created?: Date }).created ?? search.changed,
              catalog_year: String(title.year),
              name: title.name,
              kind: title.kind,
              title_data: this.clone(title),
              expired: search.expires.getTime() <= now.getTime(),
              disabled: this.searchLog.some(
                (row) => row.request === search.request && row.code === "ACQUISITION_DISABLED",
              ),
              top_key: top?.key ?? null,
              top_accepted: top?.accepted ?? null,
              top_pack: top?.pack ?? null,
              top_rejected: top?.rejected ?? null,
              top_outcome: (top?.decision?.outcome as string | undefined) ?? null,
              top_reasons: top?.decision?.reasons ?? null,
            },
          ];
        })
        .sort(
          (a, b) =>
            Number(b.phase === "review") - Number(a.phase === "review") ||
            (a.phase === "review" && b.phase === "review"
              ? a.created.getTime() - b.created.getTime()
              : b.changed.getTime() - a.changed.getTime()) ||
            a.request.localeCompare(b.request),
        )
        .slice(offset, offset + limit);
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "update searches set phase=$2,due=now(),changed=now(),revision=revision+1,summary=$3",
      )
    ) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = now;
      search.changed = now;
      search.revision++;
      if (search.expires.getTime() <= now.getTime())
        search.expires = new Date(now.getTime() + 30 * 86400000);
      return this.ok([], 1);
    }

    if (lower.startsWith("insert into manga_intents")) {
      const actor = String(p[0]);
      const title = String(p[1]);
      const season = Number(p[2]);
      const mapKey = `${actor}|${title}|${season}`;
      const existing = this.mangaIntents.get(mapKey);
      const confirmed = lower.includes("'confirmed',$6");
      if (!confirmed) {
        if (existing?.status === "confirmed") {
          // Draft does not overwrite confirmed linkage.
        } else {
          this.mangaIntents.set(mapKey, {
            actor,
            title,
            season,
            scope: String(p[3]),
            chapter: p[4] === null || p[4] === undefined ? null : Number(p[4]),
            status: "offered",
          });
        }
        return this.ok([], 1);
      }
      const requested = p[5] !== null && p[5] !== undefined ? String(p[5]) : undefined;
      const keepConfirmed = existing?.status === "confirmed" && !requested;
      const row = {
        actor,
        title,
        season,
        scope: keepConfirmed ? (existing?.scope ?? String(p[3])) : String(p[3]),
        chapter: keepConfirmed
          ? (existing?.chapter ?? null)
          : p[4] === null || p[4] === undefined
            ? null
            : Number(p[4]),
        status: "confirmed",
        request: requested ?? existing?.request,
      };
      this.mangaIntents.set(mapKey, row);
      return this.ok([{ request: row.request ?? null }], 1);
    }
    if (lower.startsWith("update manga_intents set status='cancelled'")) {
      const row = this.mangaIntents.get(`${String(p[0])}|${String(p[1])}|${String(p[2])}`);
      if (!row || row.status !== "offered") return this.ok([], 0);
      row.status = "cancelled";
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update book_monitors set state='pending',complete=false,auto_acquire=true,checked=null,error=null,publication_floor=$4,future_only=true where actor=$1",
      )
    ) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.state = "pending";
      monitor.complete = false;
      monitor.autoAcquire = true;
      monitor.publicationFloor = p[3] === null || p[3] === undefined ? null : Number(p[3]);
      monitor.futureOnly = true;
      monitor.checked = null;
      monitor.error = null;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update book_monitors set state='pending',complete=false,auto_acquire=true,checked=null,error=null where actor=$1",
      )
    ) {
      const monitor = this.monitor(...key());
      if (!monitor) return this.ok([], 0);
      monitor.state = "pending";
      monitor.complete = false;
      monitor.autoAcquire = true;
      monitor.checked = null;
      monitor.error = null;
      return this.ok([], 1);
    }
    if (
      lower.startsWith("select id,format,language,quality,volume_number as volume") ||
      lower.startsWith("select id,first_unit,last_unit,volume_number from editions")
    ) {
      return this.ok([], 0);
    }
    if (
      lower.startsWith("update discoveries d set priority=greatest(0,d.priority-1000)") ||
      lower.startsWith("update discoveries set priority=greatest(0,priority-1000)")
    )
      return this.ok([], 0);
    throw Error("unexpected synthetic SQL: " + sql);
  }
}

async function ask(
  requests: Requests,
  text: string,
  actor = "local",
  mid = crypto.randomUUID(),
) {
  return requests.handle(actor, mid, text);
}

async function confirm(requests: Requests, titleName: string, actor = "local") {
  const offer = await ask(requests, "Download " + titleName, actor);
  assert.match(offer.text, /1/);
  const accepted = await ask(requests, "yes", actor);
  assert.ok(accepted.request);
  return accepted.request;
}

function addTitle(db: MemoryDB, title: Title) {
  db.titles.set(title.id, structuredClone(title));
  for (const alias of [title.name, ...title.aliases]) {
    const set = db.aliases.get(title.id) ?? new Set<string>();
    set.add(normalize(alias));
    db.aliases.set(title.id, set);
  }
}

function bookGrant(title: Title, unit: number, issuer = "Synthetic Press") {
  return manifest([
    {
      title: title.id,
      year: title.year,
      kind: title.kind,
      season: 1,
      unit,
      issuer,
      name: `${title.name} #${unit} (${title.year}) (Digital) (English)`,
      authorized: true,
      bytes: 1024 + unit,
      sha256: "a".repeat(64),
      via: { type: "local", file: `${title.id.replace(/[^a-z0-9]/gi, "-")}-${unit}.cbz` },
    },
  ])[0];
}

function bookTransport() {
  const transfers: Job[] = [];
  return {
    transfers,
    transport: {
      async transfer(job: Job, active: () => Promise<boolean>) {
        assert.equal(await active(), true);
        transfers.push(job);
        return "bound" as const;
      },
      async stop(_job: Job) {},
    },
  };
}

test("book follow baselines safely, schedules the exact new issue, and repeats idempotently", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:lantern",
    name: "Lantern Diary",
    year: 2026,
    kind: "manga",
    aliases: [],
    released: 3,
  };
  addTitle(db, title);
  const state = db.asState();
  const requests = new Requests(state);
  const original = await confirm(requests, "Lantern Diary sample");
  assert.deepEqual(db.requests.find((row) => row.id === original)?.units, [1, 2, 3]);

  const followed = await ask(requests, `/follow ${original.slice(0, 8)}`);
  assert.match(followed.text, /Monitoring enabled\. Following Lantern Diary/);
  assert.equal(db.follow("local", title.id)?.enabled, true);
  assert.equal(db.follow("local", title.id)?.checked, null, "explicit follow is immediately due");
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3]);
  assert.equal(db.monitor("local", title.id)?.autoAcquire, true);

  let feed = [1, 2, 3];
  let calls = 0;
  const releases = new Releases(state, async () => {
    throw Error("NO_NETWORK");
  }, async (queried, http) => {
    calls++;
    assert.equal(queried.id, title.id);
    assert.equal(typeof http, "function");
    return [...feed];
  });

  assert.equal(await releases.checkBooks(), 1, "first scan runs without waiting an hour");
  assert.equal(calls, 1);
  assert.equal(db.requests.length, 1, "baseline must not backfill already requested units");
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3]);
  assert.equal(db.monitor("local", title.id)?.state, "active");

  db.advance(2 * 3600000);
  feed = [1, 2, 3, 5, 5];
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2);
  const newRequest = db.requests[1];
  assert.deepEqual(newRequest.units, [5], "only exact feed units, never inferred gap 4");
  assert.equal(newRequest.actor, "local");
  assert.equal(db.asset(title.id, 1, 5)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 4), undefined);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3, 5]);

  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2, "repeated scan must not duplicate the new issue");
  assert.equal(db.assets.filter((asset) => asset.title === title.id).length, 4);

  db.advance(2 * 3600000);
  feed = [1, 2, 3, 4, 5];
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(db.requests[2]?.units, [4], "late explicit unit is exact, not a watermark");

  db.advance(2 * 3600000);
  feed = [1, 2, 3, 4, 5, 6];
  const concurrent = await Promise.all([releases.checkBooks(), releases.checkBooks()]);
  assert.deepEqual(concurrent, [1, 1]);
  assert.equal(db.requests.length, 4);
  assert.deepEqual(
    db.requests.filter((row) => row.units.includes(6)).map((row) => row.units),
    [[6]],
  );
  assert.equal(calls, 6);
});

test("book follow was stopped by owner request id and remains silent", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "comic:tide",
    name: "Tide Ledger",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Tide Ledger");
  assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);
  db.advance(2 * 3600000);
  let feed = [1, 2];
  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return [...feed];
  });
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2]);

  assert.match((await ask(requests, `/unfollow ${request.slice(0, 8)}`)).text, /Stopped monitoring/);
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");

  db.advance(4 * 3600000);
  feed = [1, 2, 3, 4];
  assert.equal(await releases.checkBooks(), 0);
  assert.equal(calls, 1, "stopped monitor must not call the feed again");
  assert.equal(db.requests.length, 1);
  assert.equal(db.asset(title.id, 1, 3), undefined);

  // Re-enabling is immediately due against the known catalog baseline, not a stale clock.
  assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);
  assert.equal(db.follow("local", title.id)?.checked, null);
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(db.requests[1]?.units, [3, 4]);
  assert.equal(db.asset(title.id, 1, 3)?.state, "needs_source");
  feed = [1, 2, 3, 4, 5];
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(db.requests[2]?.units, [5]);
});

test("book follow isolates owners, rejects foreign requests and ignores unrelated titles", async () => {
  const db = new MemoryDB();
  const shared: Title = {
    id: "comic:shared",
    name: "Shared Signal",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
  };
  const other: Title = {
    id: "manga:other",
    name: "Other Pages",
    year: 2026,
    kind: "manga",
    aliases: [],
    released: 2,
  };
  addTitle(db, shared);
  addTitle(db, other);
  const requests = new Requests(db.asState());
  const localRequest = await confirm(requests, "Shared Signal", "local");
  const telegramRequest = await confirm(requests, "Shared Signal", "telegram:42");
  const otherRequest = await confirm(requests, "Other Pages sample", "local");

  const foreign = await ask(requests, `/follow ${localRequest}`, "telegram:42");
  assert.match(foreign.text, /No matching confirmed request/);
  assert.equal(db.follow("telegram:42", shared.id)?.enabled, false);
  assert.match((await ask(requests, `/follow ${localRequest}`, "local")).text, /Monitoring enabled/);
  assert.equal(db.follow("local", shared.id)?.enabled, true);

  // The second owner opts in with its own confirmed request before the baseline scan.
  assert.match(
    (await ask(requests, `/follow ${telegramRequest.slice(0, 8)}`, "telegram:42")).text,
    /Monitoring enabled/,
  );
  assert.match((await ask(requests, `/follow ${localRequest}`, "local")).text, /Already following/);
  let feed = new Map([
    [shared.id, [1, 2]],
    [other.id, [1, 2]],
  ]);
  const queried: string[] = [];
  const releases = new Releases(db.asState(), fetch, async (title) => {
    queried.push(title.id);
    return [...(feed.get(title.id) ?? [])];
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 2);
  assert.deepEqual(queried, [shared.id]);
  assert.equal(db.requests.length, 3);

  db.advance(2 * 3600000);
  feed = new Map([
    [shared.id, [1, 2, 3]],
    [other.id, [1, 2, 3]],
  ]);
  assert.equal(await releases.checkBooks(), 2);
  assert.deepEqual(queried, [shared.id, shared.id]);
  const newForShared = db.requests.filter((row) => row.title === shared.id && row.units.includes(3));
  assert.deepEqual(
    newForShared.map((row) => [row.actor, row.units]).sort(),
    [
      ["local", [3]],
      ["telegram:42", [3]],
    ],
  );
  assert.equal(
    db.requests.some((row) => row.title === other.id && row.units.includes(3)),
    false,
  );
  assert.equal(db.asset(other.id, 1, 3), undefined);

  db.advance(2 * 3600000);
  feed = new Map([
    [shared.id, [1, 2, 3]],
    [other.id, [1, 2, 3]],
  ]);
  assert.equal(await releases.checkBooks(), 2);
  assert.match((await ask(requests, `/unfollow ${localRequest}`, "local")).text, /Stopped monitoring/);
  assert.equal(db.follow("local", shared.id)?.enabled, false);
  assert.equal(db.follow("telegram:42", shared.id)?.enabled, true);
  db.advance(2 * 3600000);
  feed = new Map([
    [shared.id, [1, 2, 3, 4]],
    [other.id, [1, 2, 3]],
  ]);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.asset(shared.id, 1, 4)?.state, "needs_source");
  assert.deepEqual(
    db.requests.filter((row) => row.units.includes(4)).map((row) => [row.actor, row.units]),
    [["telegram:42", [4]]],
  );
  // Another owner's confirmed request cannot be followed with a title-only command.
  assert.match(
    (await ask(requests, `/follow ${otherRequest}`, "telegram:42")).text,
    /No matching confirmed request/,
  );
  assert.match((await ask(requests, "/follow invalid", "local")).text, /request ID/);
});

test("finished series is finite and explicit complete requests only known units", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:complete",
    name: "Complete Run",
    year: 2024,
    kind: "manga",
    aliases: [],
    released: 5,
    finished: true,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Complete Run sample");
  assert.deepEqual(db.requests.find((row) => row.id === request)?.units, [1, 2, 3]);

  const passive = await ask(requests, `/follow ${request}`);
  assert.match(passive.text, /is finished/);
  assert.match(passive.text, /complete/);
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.requests.length, 1);

  const complete = await ask(requests, `/follow ${request} complete`);
  assert.match(complete.text, /Complete request queued/);
  assert.match(complete.text, /is finished; monitoring is not needed/);
  assert.ok(complete.request);
  assert.deepEqual(db.requests.find((row) => row.id === complete.request)?.units, [4, 5]);
  assert.equal(db.asset(title.id, 1, 4)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 5)?.state, "needs_source");
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "finished");
  assert.equal(db.monitor("local", title.id)?.status, "finished");

  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return [1, 2, 3, 4, 5];
  });
  db.advance(4 * 3600000);
  assert.equal(await releases.checkBooks(), 0);
  assert.equal(calls, 0, "finished series must not poll for more issues");
  assert.equal(db.requests.length, 2);

  // Existing chat continuation is also an explicit complete request for a finished run.
  const offer = await ask(requests, "complete the series");
  assert.match(offer.text, /Complete Run/);
  assert.ok(!/\+ monitor/.test(offer.text), "finished series must not display ongoing monitor");
  const accepted = await ask(requests, "yes");
  assert.equal(accepted.request, request, "repeated confirmation retains the confirmed request ID");
  assert.equal(db.follow("local", title.id)?.enabled, false);
});

test("cancelled series stops polling and is not marked finished", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:cancelled",
    name: "Cancelled Run",
    year: 2024,
    kind: "manga",
    aliases: [],
    released: 2,
    status: "cancelled",
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Cancelled Run sample");
  const reply = await ask(requests, `/follow ${request}`);
  assert.match(reply.text, /cancelled/);
  assert.ok(!/finished/i.test(reply.text));
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");
  assert.equal(db.monitor("local", title.id)?.status, "cancelled");

  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return [1, 2, 3];
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 0);
  assert.equal(calls, 0, "cancelled series must not poll");
  assert.notEqual(db.monitor("local", title.id)?.state, "finished");
});

test("hiatus series keeps polling without ever being declared finished", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:hiatus",
    name: "Hiatus Run",
    year: 2024,
    kind: "manga",
    aliases: [],
    released: 3,
    status: "hiatus",
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Hiatus Run sample");
  const reply = await ask(requests, `/follow ${request}`);
  assert.match(reply.text, /hiatus/i);
  assert.ok(!/is finished/i.test(reply.text));
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.status, "hiatus");

  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return [1, 2, 3, 4];
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 1);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.status, "hiatus");
  assert.ok(db.requests.some((row) => row.title === title.id && row.units.includes(4)));
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.notEqual(db.monitor("local", title.id)?.state, "finished");
});

test("unknown-status series is never treated as finished", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:unknown-status",
    name: "Unknown Status Run",
    year: 2024,
    kind: "manga",
    aliases: [],
    status: "unknown",
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Unknown Status Run sample");
  const reply = await ask(requests, `/follow ${request}`);
  assert.match(reply.text, /unknown/i);
  assert.ok(!/is finished/i.test(reply.text));
  assert.equal(db.monitor("local", title.id)?.status, "unknown");
  assert.notEqual(db.monitor("local", title.id)?.state, "finished");

  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return [1, 2, 3, 4];
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 1);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.status, "unknown");
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.notEqual(db.monitor("local", title.id)?.state, "finished");
  assert.equal(db.monitor("local", title.id)?.status, "unknown");
});

test("monitor releases keep normal acquisition permissions without extra confirmation", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "comic:permissions",
    name: "Permission Pages",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Permission Pages");
  assert.match((await ask(requests, `/follow ${request}`)).text, /Monitoring enabled/);

  let feed = [1, 2];
  const releases = new Releases(db.asState(), fetch, async () => feed);
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.follow("local", title.id)?.enabled, true);
  feed = [1, 2, 3];
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);

  const releaseRequest = db.requests.find((row) => row.units.includes(3));
  assert.ok(releaseRequest);
  assert.equal(releaseRequest.actor, "local");
  assert.equal(db.asset(title.id, 1, 3)?.state, "needs_source");
  const search = db.searches.get(releaseRequest.id);
  assert.ok(search);
  assert.equal(search.enabled, true, "explicit /follow opts future releases into acquisition");
  assert.equal(search.phase, "searching");
  assert.equal(db.trustedSources.size, 0, "follow never grants trust");
  assert.equal(db.discoveries.size, 0, "follow never accepts a release or grants pack rights");
  assert.equal(
    db.statements.some((entry) => /insert into (?:trusted_sources|sources|acquisition_steps)/i.test(entry.sql)),
    false,
  );
  // No hidden auto-confirmation existed; normal chat confirmation created the first request.
  assert.equal(db.requests.filter((row) => row.actor === "local").length, 2);
});

test("first scan uses reliable catalog baseline immediately and never infers gaps", async () => {
  const db = new MemoryDB();
  const requests = new Requests(db.asState());
  const released: Title = {
    id: "comic:released-baseline",
    name: "Released Baseline",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 3,
  };
  const gapped: Title = {
    id: "manga:gapped-baseline",
    name: "Gapped Baseline",
    year: 2025,
    kind: "manga",
    aliases: [],
    units: [1, 2, 4],
  };
  const unknown: Title = {
    id: "comic:unknown-baseline",
    name: "Unknown Baseline",
    year: 2024,
    kind: "comic",
    aliases: [],
  };
  addTitle(db, released);
  addTitle(db, gapped);
  addTitle(db, unknown);
  const releasedRequest = await confirm(requests, "Released Baseline");
  const gappedOffer = await ask(requests, "Download Gapped Baseline sample");
  assert.match(gappedOffer.text, /Gapped Baseline/);
  const gappedRequest = (await ask(requests, "yes")).request;
  assert.ok(gappedRequest);
  assert.deepEqual(db.requests.find((row) => row.id === gappedRequest)?.units, [1, 2, 4]);
  const unknownOffer = await ask(requests, "Download Unknown Baseline issue 1");
  assert.match(unknownOffer.text, /#1/);
  const unknownRequest = (await ask(requests, "yes")).request;
  assert.ok(unknownRequest);
  await ask(requests, `/follow ${releasedRequest}`);
  await ask(requests, `/follow ${gappedRequest}`);
  await ask(requests, `/follow ${unknownRequest}`);
  assert.equal(db.follow("local", released.id)?.checked, null);
  assert.equal(db.monitor("local", gapped.id)?.state, "active");
  assert.deepEqual(db.monitor("local", gapped.id)?.seen, [1, 2, 4]);
  assert.equal(db.monitor("local", unknown.id)?.state, "pending");

  const feeds = new Map<string, number[]>([
    [released.id, [1, 2, 3, 4]],
    [gapped.id, [1, 2, 4, 5]],
    [unknown.id, [1, 2]],
  ]);
  const releases = new Releases(db.asState(), fetch, async (title) => [
    ...(feeds.get(title.id) ?? []),
  ]);
  assert.equal(await releases.checkBooks(), 3);
  assert.deepEqual(
    db.requests.find((row) => row.title === released.id && row.units.includes(4))?.units,
    [4],
  );
  assert.equal(db.asset(released.id, 1, 4)?.state, "needs_source");
  assert.equal(db.searches.get(db.requests.find((row) => row.title === released.id && row.units.includes(4))?.id ?? "")?.enabled, true);
  assert.equal(
    db.requests.some((row) => row.title === gapped.id && row.units.includes(3)),
    false,
  );
  assert.equal(db.asset(gapped.id, 1, 3), undefined);
  assert.deepEqual(
    db.requests.find((row) => row.title === gapped.id && row.units.includes(5))?.units,
    [5],
  );
  assert.equal(db.requests.filter((row) => row.title === unknown.id).length, 1);
  assert.deepEqual(db.monitor("local", unknown.id)?.seen, [1, 2]);
  assert.equal(db.monitor("local", unknown.id)?.state, "active");

  db.advance(2 * 3600000);
  feeds.set(unknown.id, [1, 2, 3]);
  assert.equal(await releases.checkBooks(), 3);
  assert.deepEqual(
    db.requests.find((row) => row.title === unknown.id && row.units.includes(3))?.units,
    [3],
  );
});

test("trusted auto-enabled follow acquires without /acquire while untrusted needs approval", async () => {
  const trusted = new MemoryDB();
  const trustedTitle: Title = {
    id: "comic:trusted",
    name: "Trusted Pages",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
  };
  addTitle(trusted, trustedTitle);
  trusted.trustedSources.add("local|comic|local/Synthetic Press");
  const trustedRequests = new Requests(trusted.asState());
  const trustedFollow = await confirm(trustedRequests, "Trusted Pages");
  await ask(trustedRequests, `/follow ${trustedFollow}`);
  const trustedReleases = new Releases(trusted.asState(), fetch, async () => [1, 2, 3]);
  assert.equal(await trustedReleases.checkBooks(), 1);
  const trustedRelease = trusted.requests.find(
    (row) => row.title === trustedTitle.id && row.units.includes(3),
  );
  assert.ok(trustedRelease);
  assert.equal(trusted.searches.get(trustedRelease.id)?.enabled, true);
  const trustedRun = bookTransport();
  const trustedSearches = new Searches(
    trusted.asState(),
    trustedRun.transport,
    undefined,
    async () => [bookGrant(trustedTitle, 3)],
  );
  await trustedSearches.run(trustedRelease.id);
  assert.equal(trustedRun.transfers.length, 1, "trusted source transfers with follow opt-in only");
  assert.equal(trustedRun.transfers[0].rule.unit, 3);
  assert.equal(
    trusted.steps.get(trusted.asset(trustedTitle.id, 1, 3)?.id ?? "")?.state,
    "bound",
  );
  const trustedDiscovery = [...trusted.discoveries.values()][0];
  assert.equal(trustedDiscovery?.accepted, false);
  assert.equal(trustedDiscovery?.pack, false);

  const untrusted = new MemoryDB();
  const untrustedTitle: Title = {
    id: "comic:untrusted",
    name: "Untrusted Pages",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
  };
  addTitle(untrusted, untrustedTitle);
  const untrustedRequests = new Requests(untrusted.asState());
  const untrustedFollow = await confirm(untrustedRequests, "Untrusted Pages");
  await ask(untrustedRequests, `/follow ${untrustedFollow}`);
  const untrustedReleases = new Releases(untrusted.asState(), fetch, async () => [1, 2, 3]);
  assert.equal(await untrustedReleases.checkBooks(), 1);
  const untrustedRelease = untrusted.requests.find(
    (row) => row.title === untrustedTitle.id && row.units.includes(3),
  );
  assert.ok(untrustedRelease);
  assert.equal(untrusted.searches.get(untrustedRelease.id)?.enabled, true);
  const untrustedRun = bookTransport();
  const untrustedSearches = new Searches(
    untrusted.asState(),
    untrustedRun.transport,
    undefined,
    async () => [bookGrant(untrustedTitle, 3)],
  );
  await untrustedSearches.run(untrustedRelease.id);
  assert.equal(untrustedRun.transfers.length, 0, "untrusted release must not auto-transfer");
  assert.equal(untrusted.trustedSources.size, 0, "follow never grants trust");
  assert.equal(untrusted.searches.get(untrustedRelease.id)?.phase, "review");
  assert.match(untrusted.searches.get(untrustedRelease.id)?.summary ?? "", /Approve once/);
  assert.equal(untrusted.steps.size, 0);
  const untrustedDiscovery = [...untrusted.discoveries.values()][0];
  assert.equal(untrustedDiscovery?.accepted, false);
  assert.equal(untrustedDiscovery?.pack, false);
});

test("ordinary and legacy requests never auto-enable acquisition", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "comic:ordinary",
    name: "Ordinary Pages",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 4,
  };
  addTitle(db, title);
  db.trustedSources.add("local|comic|local/Synthetic Press");
  const requests = new Requests(db.asState());
  const request = await confirm(requests, "Ordinary Pages");
  assert.deepEqual(db.requests.find((row) => row.id === request)?.units, [1, 2, 3]);
  assert.equal(db.searches.get(request)?.enabled, false, "ordinary confirmation stays discovery only");
  const continued = await ask(requests, "continue");
  assert.match(continued.text, /\+ monitor/);
  const continuedRequest = (await ask(requests, "yes")).request;
  assert.ok(continuedRequest);
  assert.deepEqual(db.requests.find((row) => row.id === continuedRequest)?.units, [4]);
  assert.equal(db.follow("local", title.id)?.enabled, true);
  assert.equal(
    db.searches.get(continuedRequest)?.enabled,
    false,
    "legacy chat continuation must not auto-enable acquisition",
  );

  const run = bookTransport();
  const searches = new Searches(
    db.asState(),
    run.transport,
    undefined,
    async () => [bookGrant(title, 1), bookGrant(title, 2), bookGrant(title, 3)],
  );
  await searches.run(request);
  assert.equal(run.transfers.length, 0);
  assert.equal(db.searches.get(request)?.phase, "review");
  assert.match(db.searches.get(request)?.summary ?? "", /Discovery only.*\/acquire/);
  assert.match((await ask(requests, `/acquire ${request}`)).text, /Acquisition enabled/);
  assert.equal(db.searches.get(request)?.enabled, true);
  await searches.run(request);
  assert.equal(run.transfers.length, 1, "ordinary trusted request transfers only after /acquire");

  // Migration-seeded legacy monitor rows keep auto-acquire off.
  db.monitors.set(`local|${title.id}|1`, {
    actor: "local",
    title: title.id,
    season: 1,
    state: "pending",
    status: "unknown",
    seen: [],
    complete: false,
    autoAcquire: false,
    packState: {},
    publicationFloor: null,
    futureOnly: false,
    checked: null,
    error: null,
  });
  const follow = db.follow("local", title.id);
  assert.ok(follow);
  follow.checked = null;
  db.advance(2 * 3600000);
  const releases = new Releases(db.asState(), fetch, async () => [1, 2, 3, 4, 5]);
  assert.equal(await releases.checkBooks(), 1);
  const legacyRelease = db.requests.find((row) => row.title === title.id && row.units.includes(5));
  assert.ok(legacyRelease);
  assert.equal(
    db.searches.get(legacyRelease.id)?.enabled,
    false,
    "legacy monitor release remains disabled until explicit /acquire",
  );
  assert.match((await ask(requests, `/follow ${continuedRequest}`)).text, /Monitoring enabled/);
  assert.equal(db.monitor("local", title.id)?.autoAcquire, true);
  assert.equal(db.follow("local", title.id)?.checked, null);
  const explicitReleases = new Releases(db.asState(), fetch, async () => [1, 2, 3, 4, 5, 6]);
  assert.equal(await explicitReleases.checkBooks(), 1);
  const explicitRelease = db.requests.find((row) => row.title === title.id && row.units.includes(6));
  assert.ok(explicitRelease);
  assert.equal(db.searches.get(explicitRelease.id)?.enabled, true);
});

test("new follow baselines initial mixed-pack inventory then notices only new files across replay and restart", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:kagurabachi-monitor",
    name: "Kagurabachi Monitor",
    year: 2023,
    kind: "manga",
    aliases: [],
    released: 3,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const original = await confirm(requests, "Kagurabachi Monitor sample");
  assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3]);
  assert.equal(db.monitor("local", title.id)?.packState.mode, "follow");
  const packHistory = Array.from({ length: 55 }, (_, i) => 66 + i);
  let snapshot = {
    units: [1, 2, 3, ...packHistory],
    standalone: [1, 2, 3],
    pack: packHistory,
  };
  let calls = 0;
  const discovery = async () => {
    calls++;
    return {
      units: [...snapshot.units],
      standalone: [...snapshot.standalone],
      pack: [...snapshot.pack],
    };
  };
  let releases = new Releases(db.asState(), fetch, discovery);
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 1);
  assert.equal(db.requests.length, 1, "historical pack files must not be requested on upgrade");
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]> | undefined)?.feed,
    packHistory,
  );
  assert.equal(db.monitor("local", title.id)?.packState.cutoff, 120);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3]);
  assert.equal(db.assets.some((asset) => asset.title === title.id && asset.unit >= 66), false);

  // Replay of the same pack contents is silent.
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 2);
  assert.equal(db.requests.length, 1);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3]);

  // A process restart uses persisted state, not in-memory pack snapshots.
  const withNewChapter = [...packHistory, 121];
  snapshot = { units: withNewChapter, standalone: [], pack: withNewChapter };
  releases = new Releases(db.asState(), fetch, discovery);
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 3);
  assert.equal(db.requests.length, 2);
  assert.deepEqual(db.requests[1]?.units, [121], "only the newly listed chapter file is exact");
  assert.equal(db.asset(title.id, 1, 121)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 120), undefined, "historical pack chapters stay baseline");
  assert.equal(db.searches.get(db.requests[1].id)?.enabled, true);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 3, 121]);

  // The same chapter on a standalone listing and mixed pack is scheduled once.
  const both = [...packHistory, 121, 122];
  snapshot = { units: both, standalone: [122], pack: both };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 4);
  assert.equal(db.requests.length, 3);
  assert.deepEqual(db.requests[2]?.units, [122]);
  assert.deepEqual(
    db.requests.filter((entry) => entry.units.includes(122)).map((entry) => entry.units),
    [[122]],
  );

  // Replaying after restart remains idempotent.
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 3);
});

test("incomplete pack detail keeps the upgrade baseline open until a successful scan", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:incomplete-pack",
    name: "Incomplete Pack",
    year: 2025,
    kind: "manga",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const original = await confirm(requests, "Incomplete Pack sample");
  assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
  const historical = Array.from({ length: 55 }, (_, i) => 66 + i);
  let snapshot = {
    units: [1, 2],
    standalone: [1, 2],
    pack: [] as number[],
    pack_complete: false,
  };
  let calls = 0;
  const releases = new Releases(db.asState(), fetch, async () => {
    calls++;
    return { ...snapshot };
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 1);
  assert.deepEqual(db.monitor("local", title.id)?.packState.packs ?? {}, {});
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2]);

  snapshot = {
    units: [1, 2, ...historical],
    standalone: [1, 2],
    pack: historical,
    pack_complete: true,
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(calls, 2);
  assert.equal(db.requests.length, 1, "historical pack contents stay baseline after a failed detail scan");
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]> | undefined)?.feed,
    historical,
  );
  assert.equal(db.monitor("local", title.id)?.packState.cutoff, 120);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2]);
});

test("new immutable pack key schedules only its new chapter across failed detail, replay and restart", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:pack-shift",
    name: "Pack Shift",
    year: 2025,
    kind: "manga",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const original = await confirm(requests, "Pack Shift sample");
  assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
  const oldUnits = Array.from({ length: 64 }, (_, i) => 57 + i);
  const newUnits = Array.from({ length: 56 }, (_, i) => 66 + i);
  let snapshot: {
    units: number[];
    standalone: number[];
    pack: number[];
    packs: { key: string; units: number[]; complete: boolean }[];
    pack_complete: boolean;
    pack_next_cursor: number;
    pack_inventory: string[];
  } = {
    units: [1, 2, ...oldUnits],
    standalone: [1, 2],
    pack: oldUnits,
    packs: [{ key: "hash:old", units: oldUnits, complete: true }],
    pack_complete: true,
    pack_next_cursor: 0,
    pack_inventory: ["hash:old"],
  };
  let releases = new Releases(db.asState(), fetch, async () => structuredClone(snapshot));
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 1);
  assert.equal(db.monitor("local", title.id)?.seen.includes(120), false);
  assert.equal(db.monitor("local", title.id)?.packState.cutoff, 120);

  snapshot = {
    units: [1, 2],
    standalone: [1, 2],
    pack: [],
    packs: [{ key: "hash:new", units: [], complete: false }],
    pack_complete: false,
    pack_next_cursor: 0,
    pack_inventory: ["hash:new"],
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 1);
  assert.equal(db.monitor("local", title.id)?.seen.includes(121), false);
  assert.equal(
    Object.hasOwn(db.monitor("local", title.id)?.packState.packs as object, "hash:new"),
    false,
  );

  snapshot = {
    units: [1, 2, ...newUnits],
    standalone: [],
    pack: newUnits,
    packs: [{ key: "hash:new", units: newUnits, complete: true }],
    pack_complete: true,
    pack_next_cursor: 0,
    pack_inventory: ["hash:new"],
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2);
  assert.deepEqual(db.requests[1]?.units, [121]);
  assert.equal(db.asset(title.id, 1, 121)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 66), undefined);
  assert.equal(db.monitor("local", title.id)?.seen.includes(121), true);

  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2);
  releases = new Releases(db.asState(), fetch, async () => structuredClone(snapshot));
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2);
  assert.deepEqual(db.requests[1]?.units, [121]);
});

test("partial pack baselines keep per-pack membership and never lose a new pack-only chapter", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:partial-packs",
    name: "Partial Packs",
    year: 2025,
    kind: "manga",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const original = await confirm(requests, "Partial Packs sample");
  assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
  const history = Array.from({ length: 55 }, (_, i) => 66 + i);
  let snapshot = {
    units: [1, 2, ...history],
    standalone: [1, 2],
    pack: history,
    packs: [
      { key: "hash:p1", units: history, complete: true },
      { key: "hash:p2", units: [] as number[], complete: false },
    ],
    pack_complete: false,
    pack_next_cursor: 1,
  };
  const cursors: (number | undefined)[] = [];
  const releases = new Releases(db.asState(), fetch, async (_title, _http, options) => {
    cursors.push(options?.pack_cursor);
    return structuredClone(snapshot);
  });
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(cursors, [0]);
  assert.equal(db.requests.length, 1, "partial baseline must not backfill historical pack files");
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]>),
    { "hash:p1": history },
  );
  assert.equal(db.monitor("local", title.id)?.packState.cursor, 1);

  // p1 gains a new file while p2 detail is still incomplete: notice 121 only.
  const withNew = [...history, 121];
  snapshot = {
    units: withNew,
    standalone: [],
    pack: withNew,
    packs: [
      { key: "hash:p1", units: withNew, complete: true },
      { key: "hash:p2", units: [], complete: false },
    ],
    pack_complete: false,
    pack_next_cursor: 0,
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.deepEqual(cursors, [0, 1]);
  assert.equal(db.requests.length, 2);
  assert.deepEqual(db.requests[1]?.units, [121]);
  assert.equal(db.asset(title.id, 1, 121)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 120), undefined);
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]>),
    { "hash:p1": withNew },
  );

  // p2's first successful inspection baselines 200/201 without backfill; a
  // standalone copy of already-seen 121 does not duplicate a request.
  snapshot = {
    units: [121, 200, 201],
    standalone: [121],
    pack: [121, 200, 201],
    packs: [
      { key: "hash:p1", units: withNew, complete: true },
      { key: "hash:p2", units: [200, 201], complete: true },
    ],
    pack_complete: true,
    pack_next_cursor: 0,
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2);
  assert.equal(db.asset(title.id, 1, 200), undefined);
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]>),
    { "hash:p1": withNew, "hash:p2": [200, 201] },
  );

  // New files in a known pack are scheduled once even when one is also standalone.
  snapshot = {
    units: [121, 200, 201, 202, 203],
    standalone: [202],
    pack: [121, 200, 201, 202, 203],
    packs: [
      { key: "hash:p1", units: withNew, complete: true },
      { key: "hash:p2", units: [200, 201, 202, 203], complete: true },
    ],
    pack_complete: true,
    pack_next_cursor: 0,
  };
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 3);
  assert.deepEqual(db.requests[2]?.units, [202, 203]);
  assert.deepEqual(
    db.requests.filter((entry) => entry.units.includes(202)).map((entry) => entry.units),
    [[202, 203]],
  );
});

test("upgrade baselines pack-only history while noticing a new standalone chapter on first scan", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:lantern-monitor",
    name: "Lantern Monitor",
    year: 2026,
    kind: "manga",
    aliases: [],
    released: 2,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const original = await confirm(requests, "Lantern Monitor sample");
  assert.match((await ask(requests, `/follow ${original}`)).text, /Monitoring enabled/);
  const historical = Array.from({ length: 55 }, (_, i) => 66 + i);
  const snapshot = {
    units: [1, 2, ...historical, 121],
    standalone: [1, 2, 121],
    pack: [1, 2, ...historical, 121],
  };
  const releases = new Releases(db.asState(), fetch, async () => snapshot);
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  assert.equal(db.requests.length, 2, "only the standalone new chapter is scheduled");
  assert.deepEqual(db.requests[1]?.units, [121]);
  assert.equal(db.asset(title.id, 1, 121)?.state, "needs_source");
  assert.equal(db.asset(title.id, 1, 66), undefined);
  assert.deepEqual(db.monitor("local", title.id)?.seen, [1, 2, 121]);
  assert.deepEqual(
    (db.monitor("local", title.id)?.packState.packs as Record<string, number[]> | undefined)?.feed,
    [1, 2, ...historical, 121],
  );
});

test("unqualified ongoing manga persists series intent, follows, and requests only chapter 1 through the verified endpoint", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:ongoing-endpoint",
    name: "Ongoing Endpoint",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const offer = await ask(requests, "Download Ongoing Endpoint");
  assert.match(offer.text, /1–143 \+ monitor/);
  const pending = db.mangaIntents.get(`local|${title.id}|1`);
  assert.equal(pending?.scope, "series");
  assert.equal(pending?.status, "offered");
  assert.equal(db.requests.length, 0, "intent persists before sample or collection expansion");
  const accepted = await ask(requests, "yes");
  assert.ok(accepted.request);
  const request = db.requests.find((row) => row.id === accepted.request);
  assert.deepEqual(request?.units, Array.from({ length: 143 }, (_, index) => index + 1));
  assert.equal(db.assets.filter((row) => row.title === title.id).length, 143);
  assert.ok(
    db.assets
      .filter((row) => row.title === title.id)
      .every((row) => row.unit >= 1 && row.unit <= 143),
    "no speculative units beyond the verified endpoint are enqueued",
  );
  const follow = db.follow("local", title.id);
  assert.equal(follow?.enabled, true);
  assert.deepEqual(follow?.requested, Array.from({ length: 143 }, (_, index) => index + 1));
  const monitor = db.monitor("local", title.id);
  assert.equal(monitor?.state, "active");
  assert.equal(monitor?.autoAcquire, true);
  assert.deepEqual(monitor?.seen, []);
  assert.equal(monitor?.publicationFloor, 143);
  const confirmed = db.mangaIntents.get(`local|${title.id}|1`);
  assert.equal(confirmed?.status, "confirmed");
  assert.equal(confirmed?.request, accepted.request);
});

test("unqualified finished manga completes known chapters without follow or monitor", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:finished-endpoint",
    name: "Finished Endpoint",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: true,
    publication: { through: 3, finished: true, source: "mangabaka" },
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const offer = await ask(requests, "Download Finished Endpoint");
  assert.match(offer.text, /1–3/);
  assert.ok(!/\+ monitor/.test(offer.text));
  const accepted = await ask(requests, "yes");
  assert.ok(accepted.request);
  assert.deepEqual(
    db.requests.find((row) => row.id === accepted.request)?.units,
    [1, 2, 3],
  );
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id), undefined);
  const intent = db.mangaIntents.get(`local|${title.id}|1`);
  assert.equal(intent?.scope, "series");
  assert.equal(intent?.status, "confirmed");
});

test("manga explicit chapter, sample, latest and future-only scopes are distinguished", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "manga:scopes",
    name: "Scope Ledger",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());

  const chapterOffer = await ask(requests, "Download Scope Ledger chapter 12");
  assert.match(chapterOffer.text, /#12\b/);
  assert.ok(!/\+ monitor/.test(chapterOffer.text));
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.scope, "chapter");
  const chapterAccepted = await ask(requests, "yes");
  assert.deepEqual(
    db.requests.find((row) => row.id === chapterAccepted.request)?.units,
    [12],
  );
  assert.equal(db.assets.filter((row) => row.title === title.id).length, 1);

  const sampleOffer = await ask(requests, "Download Scope Ledger sample");
  assert.match(sampleOffer.text, /1–3/);
  assert.ok(!/\+ monitor/.test(sampleOffer.text));
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.scope, "chapter");
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.status, "confirmed");
  const sampleAccepted = await ask(requests, "yes");
  assert.deepEqual(
    db.requests.find((row) => row.id === sampleAccepted.request)?.units,
    [1, 2, 3],
  );
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.scope, "sample");

  const latestOffer = await ask(requests, "Download Scope Ledger latest chapter");
  assert.match(latestOffer.text, /#143\b/);
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.scope, "sample");
  const latestAccepted = await ask(requests, "yes");
  assert.deepEqual(
    db.requests.find((row) => row.id === latestAccepted.request)?.units,
    [143],
  );
  assert.equal(db.mangaIntents.get(`local|${title.id}|1`)?.scope, "latest");

  const futureTitle: Title = {
    ...title,
    id: "manga:future-scope",
    name: "Future Scope",
  };
  addTitle(db, futureTitle);
  const beforeFuture = db.requests.length;
  const futureOffer = await ask(requests, "Download Future Scope future only");
  assert.match(futureOffer.text, /future chapters only \+ monitor/);
  assert.equal(db.mangaIntents.get(`local|${futureTitle.id}|1`)?.scope, "future");
  const futureAccepted = await ask(requests, "yes");
  assert.equal(futureAccepted.request, undefined);
  assert.equal(db.requests.length, beforeFuture, "future-only enqueues no historical request");
  assert.equal(db.follow("local", futureTitle.id)?.enabled, true);
  const monitor = db.monitor("local", futureTitle.id);
  assert.equal(monitor?.state, "pending");
  assert.equal(monitor?.autoAcquire, true);
  assert.equal(monitor?.publicationFloor, 143);
  assert.equal(monitor?.futureOnly, true);
  assert.deepEqual(monitor?.seen, []);
  const intent = db.mangaIntents.get(`local|${futureTitle.id}|1`);
  assert.equal(intent?.scope, "future");
  assert.equal(intent?.status, "confirmed");
});

test("unresolved latest manga intent queues nothing and legacy offers are not reinterpreted", async () => {
  const db = new MemoryDB();
  const unresolved: Title = {
    id: "manga:unresolved-latest",
    name: "Unresolved Latest",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: false,
  };
  const legacy: Title = {
    id: "manga:legacy-offer",
    name: "Legacy Offer",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: false,
    released: 5,
  };
  addTitle(db, unresolved);
  addTitle(db, legacy);
  const requests = new Requests(db.asState());
  const reply = await ask(requests, "Download Unresolved Latest latest chapter");
  assert.match(reply.text, /latest chapter is unresolved/);
  assert.equal(db.requests.length, 0);
  assert.equal(db.assets.length, 0);
  assert.equal(db.follows.length, 0);
  const intent = db.mangaIntents.get(`local|${unresolved.id}|1`);
  assert.equal(intent?.scope, "latest");
  assert.equal(intent?.status, "offered");

  db.conversations.set("legacy", {
    current: legacy.id,
    season: 1,
    choices: [{ id: legacy.id, season: 1, units: [5], follow: false }],
  });
  const accepted = await ask(requests, "yes", "legacy");
  assert.ok(accepted.request);
  assert.deepEqual(
    db.requests.find((row) => row.id === accepted.request)?.units,
    [5],
    "stored offers without manga intent metadata keep their confirmed units",
  );
  assert.equal(db.mangaIntents.has(`legacy|${legacy.id}|1`), false);
  assert.equal(db.follow("legacy", legacy.id)?.enabled, false);
  assert.equal(db.monitor("legacy", legacy.id), undefined);
});

test("ongoing comic continuation creates the same monitor as explicit /follow", async () => {
  const db = new MemoryDB();
  const continued: Title = {
    id: "comic:continue-a",
    name: "Harbor Alpha",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 5,
    finished: false,
  };
  const followed: Title = { ...continued, id: "comic:continue-b", name: "Harbor Beta" };
  addTitle(db, continued);
  addTitle(db, followed);
  const requests = new Requests(db.asState());
  const first = await confirm(requests, "Harbor Alpha comic");
  assert.deepEqual(db.requests.find((row) => row.id === first)?.units, [1, 2, 3]);
  assert.equal(db.monitor("local", continued.id), undefined);
  const offer = await ask(requests, "continue");
  assert.match(offer.text, /#1–5 \+ monitor/);
  const second = (await ask(requests, "yes")).request;
  assert.ok(second);
  assert.deepEqual(db.requests.find((row) => row.id === second)?.units, [4, 5]);
  const continuedMonitor = db.monitor("local", continued.id);
  assert.ok(continuedMonitor);
  assert.equal(continuedMonitor.state, "active");
  assert.equal(continuedMonitor.status, "ongoing");
  assert.deepEqual(continuedMonitor.seen, [1, 2, 3, 4, 5]);
  assert.equal(continuedMonitor.autoAcquire, true);
  assert.equal(continuedMonitor.complete, false);
  assert.deepEqual(continuedMonitor.packState, { mode: "follow" });
  assert.equal(db.follow("local", continued.id)?.enabled, true);
  assert.equal(db.follow("local", continued.id)?.checked, null);

  const other = await confirm(requests, "Harbor Beta comic");
  assert.ok(other);
  assert.match((await ask(requests, `/follow ${other}`)).text, /Monitoring enabled/);
  const followedMonitor = db.monitor("local", followed.id);
  assert.ok(followedMonitor);
  const shape = (monitor: MonitorRow) => ({
    state: monitor.state,
    status: monitor.status,
    seen: monitor.seen,
    complete: monitor.complete,
    autoAcquire: monitor.autoAcquire,
    packState: monitor.packState,
    publicationFloor: monitor.publicationFloor,
    futureOnly: monitor.futureOnly,
  });
  assert.deepEqual(shape(continuedMonitor), shape(followedMonitor));
  assert.equal(db.follow("local", followed.id)?.checked, null);
});

test("comic continuation monitor keeps approval and exact-match rules", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "comic:continue-permissions",
    name: "Harbor Permissions",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 2,
    finished: false,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const first = await confirm(requests, "Harbor Permissions comic");
  assert.ok(first);
  assert.match((await ask(requests, "continue")).text, /#1–2 \+ monitor/);
  assert.match((await ask(requests, "yes")).text, /Monitoring enabled/);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.autoAcquire, true);

  let feed = [1, 2];
  const releases = new Releases(db.asState(), fetch, async () => feed);
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  feed = [1, 2, 4];
  db.advance(2 * 3600000);
  assert.equal(await releases.checkBooks(), 1);
  const releaseRequest = db.requests.find((row) => row.units.includes(4));
  assert.ok(releaseRequest);
  assert.deepEqual(releaseRequest.units, [4], "only exact feed units, never inferred gap 3");
  assert.equal(db.asset(title.id, 1, 3), undefined);
  assert.equal(db.searches.get(releaseRequest.id)?.enabled, true);
  assert.equal(db.trustedSources.size, 0, "continuation never grants trust");
  assert.equal(db.discoveries.size, 0, "continuation never accepts a release");
  assert.equal(
    db.statements.some((entry) => /insert into (?:trusted_sources|sources|acquisition_steps)/i.test(entry.sql)),
    false,
  );
  const run = bookTransport();
  const searches = new Searches(
    db.asState(),
    run.transport,
    undefined,
    async () => [bookGrant(title, 4)],
  );
  await searches.run(releaseRequest.id);
  assert.equal(run.transfers.length, 0, "untrusted continuation release still requires approval");
  assert.equal(db.searches.get(releaseRequest.id)?.phase, "review");
  assert.equal(db.steps.size, 0);
});

test("finished, one-shot, sample, single-issue and complete editions never gain a monitor", async () => {
  const db = new MemoryDB();
  const titles: Title[] = [
    {
      id: "comic:finished",
      name: "Finished Pages",
      year: 2024,
      kind: "comic",
      aliases: [],
      released: 3,
      finished: true,
    },
    {
      id: "comic:oneshot",
      name: "Single Pages",
      year: 2024,
      kind: "comic",
      aliases: [],
      released: 1,
      finished: true,
    },
    {
      id: "comic:ongoing",
      name: "Ongoing Pages",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 5,
      finished: false,
    },
    {
      id: "manga:finished-edition",
      name: "Finished Edition",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 3, finished: true, source: "test" },
    },
    {
      id: "manga:ongoing-ledger",
      name: "Ongoing Ledger",
      year: 2026,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 5, finished: false, source: "test" },
    },
  ];
  for (const title of titles) addTitle(db, title);
  const requests = new Requests(db.asState());
  const cases: Array<[string, string]> = [
    ["Download Finished Pages comic", "comic:finished"],
    ["Download Single Pages comic", "comic:oneshot"],
    ["Download Ongoing Pages sample", "comic:ongoing"],
    ["Download Ongoing Pages issue 2", "comic:ongoing"],
    ["Download Finished Edition", "manga:finished-edition"],
    ["Download Ongoing Ledger sample", "manga:ongoing-ledger"],
  ];
  for (const [prompt, id] of cases) {
    const offer = await ask(requests, prompt);
    assert.match(offer.text, /Reply .* to confirm/, prompt);
    assert.ok(!/\+ monitor/.test(offer.text), prompt + " must not offer a monitor");
    const accepted = await ask(requests, "yes");
    assert.ok(accepted.request, prompt);
    assert.equal(db.monitor("local", id), undefined, prompt + " must not create a monitor");
  }
  await ask(requests, "Download Finished Pages comic");
  await ask(requests, "yes");
  for (const prompt of ["continue", "complete the series"]) {
    const offer = await ask(requests, prompt);
    assert.match(offer.text, /Finished Pages/);
    assert.ok(!/\+ monitor/.test(offer.text), prompt + " must not offer a monitor");
    await ask(requests, "yes");
    assert.equal(db.monitor("local", "comic:finished"), undefined);
  }
  assert.equal(db.monitors.size, 0);
});

test("comic continuation monitor is idempotent, owner-scoped and respects unfollow", async () => {
  const db = new MemoryDB();
  const title: Title = {
    id: "comic:continue-idempotent",
    name: "Harbor Idempotent",
    year: 2026,
    kind: "comic",
    aliases: [],
    released: 5,
    finished: false,
  };
  addTitle(db, title);
  const requests = new Requests(db.asState());
  const first = await confirm(requests, "Harbor Idempotent comic");
  assert.ok(first);
  assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
  const confirmed = await requests.handle("local", "continue-confirm", "1");
  const second = confirmed.request;
  assert.ok(second);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitors.size, 1);
  assert.deepEqual(await requests.handle("local", "continue-confirm", "1"), confirmed);
  assert.equal(db.monitors.size, 1);

  assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
  const repeated = await ask(requests, "yes");
  assert.match(repeated.text, /Already requested/);
  assert.match(repeated.text, /Monitoring enabled/);
  assert.equal(db.monitors.size, 1);
  assert.equal(db.monitor("local", title.id)?.state, "active");

  const other = "telegram:42";
  assert.ok(await confirm(requests, "Harbor Idempotent comic", other));
  assert.match((await ask(requests, "continue", other)).text, /#1–5 \+ monitor/);
  assert.ok((await ask(requests, "yes", other)).request);
  assert.equal(db.monitors.size, 2);
  assert.equal(db.monitor(other, title.id)?.state, "active");
  assert.deepEqual(db.monitor(other, title.id)?.seen, [1, 2, 3, 4, 5]);

  assert.match((await ask(requests, `/unfollow ${second}`)).text, /Stopped monitoring/);
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");
  assert.equal(db.monitor("local", title.id)?.autoAcquire, false);
  assert.equal(db.monitor(other, title.id)?.state, "active");
  assert.deepEqual(await requests.handle("local", "continue-confirm", "1"), confirmed);
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");

  const repeatDownload = await ask(requests, "Download Harbor Idempotent comic");
  assert.ok(!/\+ monitor/.test(repeatDownload.text));
  await ask(requests, "yes");
  assert.equal(db.follow("local", title.id)?.enabled, false);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");

  assert.match((await ask(requests, `/follow ${second}`)).text, /Monitoring enabled/);
  assert.equal(db.follow("local", title.id)?.enabled, true);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.autoAcquire, true);
  await ask(requests, `/unfollow ${second}`);
  assert.equal(db.monitor("local", title.id)?.state, "stopped");
  assert.match((await ask(requests, "continue")).text, /#1–5 \+ monitor/);
  assert.match((await ask(requests, "yes")).text, /Monitoring enabled/);
  assert.equal(db.follow("local", title.id)?.enabled, true);
  assert.equal(db.monitor("local", title.id)?.state, "active");
  assert.equal(db.monitor("local", title.id)?.autoAcquire, true);
  assert.equal(db.monitors.size, 2);
});
