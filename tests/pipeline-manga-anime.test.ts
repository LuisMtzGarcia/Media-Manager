import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { join } from "node:path";
import type { PoolClient } from "pg";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import timersPromises = require("node:timers/promises");
import videoModule = require("../packages/core/video");
import { Acquisition } from "../packages/core/acquire";
import { AnimeMetadata } from "../packages/core/anime";
import { bookPath, generateBook } from "../packages/core/books";
import { catalog, normalize, parse, resolve, type Title } from "../packages/core/catalog";
import { manifest, type Grant } from "../packages/core/grants";
import { Komga } from "../packages/core/komga";
import { Releases, readingList, recordProgress } from "../packages/core/releases";
import { Requests, type Reply } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { digest, type State } from "../packages/core/state";
import { component, type Storage } from "../packages/core/storage";
import { videoPath } from "../packages/core/intake";
import { Pipeline, type Notify } from "../packages/core/worker";

type FollowRow = {
  actor: string;
  title: string;
  season: number;
  enabled: boolean;
  requested: number[];
  downloaded: number[];
  watched: number[];
  checked: Date;
};
type RequestRow = {
  id: string;
  actor: string;
  title: string;
  season: number;
  units: number[];
  created: Date;
  notified: boolean;
  next_notice: Date;
  notice_attempts: number;
};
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
  next_alert: Date;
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
type AssetRow = {
  id: string;
  title: string;
  season: number;
  unit: number;
  state: string;
  attempts: number;
  retry_at: Date;
  bytes: number;
  hash: string | null;
  filename: string | null;
  report: Record<string, unknown> | null;
  changed: Date;
  last_error: string | null;
  covered_by: string | null;
};
type SourceRow = {
  asset: string;
  hash: string;
  source_name: string;
  size_bytes: string;
  evidence: Record<string, unknown>;
  volume_number: number | null;
  edition_id: string | null;
};
type StepRow = {
  asset: string;
  request: string;
  key: string;
  state: string;
  progress: number;
  changed: Date;
  error: string | null;
  revision: number;
  failures: number;
  progress_at: Date;
};
type EditionRow = {
  title: string;
  id: string;
  format: string;
  language: string;
  quality: number;
  first_unit: number;
  last_unit: number;
  released: string;
  volume_number: number | null;
};
type ProgressRow = {
  actor: string;
  title: string;
  season: number;
  unit: number;
  position: number;
  completed: boolean;
};

// Offline in-memory PostgreSQL surface for the synthetic manga and anime flows.
// Only synthetic rows and an explicit virtual clock are stored. External services
// (HTTP, filesystem media, metadata and ffprobe) are replaced at the boundary.
class MemoryDB {
  now = new Date("2026-12-20T12:00:00.000Z");
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, structuredClone(entry)]));
  readonly aliases = new Map<string, Set<string>>();
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Reply>();
  readonly requests: RequestRow[] = [];
  readonly follows: FollowRow[] = [];
  readonly mangaIntents = new Map<
    string,
    { actor: string; title: string; season: number; scope: string; chapter: number | null; status: string; request?: string }
  >();
  readonly searches = new Map<string, SearchRow>();
  readonly discoveries = new Map<string, DiscoveryRow>();
  readonly trustedSources = new Set<string>();
  readonly assets: AssetRow[] = [];
  readonly sources: SourceRow[] = [];
  readonly steps = new Map<string, StepRow>();
  readonly postTransfers: { request: string; state: string }[] = [];
  readonly editions: EditionRow[] = [];
  readonly readingOrder = new Map<string, string>();
  readonly releaseChecks = new Map<string, { checked: Date; state: string }>();
  readonly progress: ProgressRow[] = [];
  readonly searchLog: { id: number; request: string; code: string; detail: string }[] = [];
  readonly searchAlerts: {
    id: number;
    request: string;
    body: string;
    asset?: string;
    sent?: Date;
  }[] = [];
  readonly notices = new Map<string, string>();
  readonly outbox = new Map<
    string,
    {
      actor: string;
      mid: string;
      update_id: number;
      body: string;
      state: string;
      attempts: number;
      next_attempt: Date;
    }
  >();
  readonly events: { trace?: string; code: string; provider?: string }[] = [];
  readonly statements: { sql: string; params: unknown[] }[] = [];
  private nextLog = 0;
  private nextAlert = 0;

  constructor() {
    for (const title of this.titles.values()) {
      for (const name of [title.name, ...title.aliases]) this.addAlias(title.id, normalize(name));
    }
  }

  advance(ms: number) {
    this.now = new Date(this.now.getTime() + ms);
  }

  private addAlias(title: string, name: string) {
    const set = this.aliases.get(title) ?? new Set<string>();
    set.add(name);
    this.aliases.set(title, set);
  }

  asset(title: string, season: number, unit: number) {
    return this.assets.find((row) => row.title === title && row.season === season && row.unit === unit);
  }

  assetById(id: string) {
    return this.assets.find((row) => row.id === id);
  }

  verifiedUnit(request: RequestRow, unit: number) {
    const asset = this.asset(request.title, request.season, unit);
    if (!asset || asset.state !== "available") return false;
    if (
      asset.hash &&
      this.sources.some((source) => source.asset === asset.id && source.hash === asset.hash)
    )
      return true;
    if (!asset.covered_by) return false;
    const parent = this.assetById(asset.covered_by);
    return !!(
      parent &&
      parent.title === asset.title &&
      parent.season === asset.season &&
      parent.state === "available" &&
      parent.hash &&
      this.sources.some((source) => source.asset === parent.id && source.hash === parent.hash)
    );
  }

  activeWork(request: string) {
    const activeSteps = [
      "preparing",
      "predownloading",
      "prestaged",
      "prestop",
      "planned",
      "downloading",
      "checking",
      "staging",
    ];
    return (
      [...this.steps.values()].some(
        (step) => step.request === request && activeSteps.includes(step.state),
      ) ||
      this.postTransfers.some(
        (row) =>
          row.request === request && ["pending", "working", "held"].includes(row.state),
      )
    );
  }

  follow(actor: string, title: string, season: number) {
    return this.follows.find(
      (row) => row.actor === actor && row.title === title && row.season === season,
    );
  }

  readonly pool = {
    query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    connect: async () => ({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
      release: (_destroyed?: unknown) => {},
    }),
  };

  async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return fn({
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    } as unknown as PoolClient);
  }

  async event(code: string, trace?: string, provider?: string) {
    this.events.push({ code, trace, provider });
  }

  asState() {
    return this as unknown as State;
  }

  async put(_db: PoolClient, title: Title) {
    await this.query("insert into titles values($1,$2)", [title.id, title]);
    for (const name of [title.name, ...title.aliases])
      await this.query("insert into aliases values($1,$2)", [title.id, normalize(name)]);
  }

  async search(_db: PoolClient, text: string) {
    const query = normalize(parse(text).query);
    if (!query || query.length > 120) return [];
    const candidates: Title[] = [];
    for (const [id, aliases] of this.aliases) {
      const title = this.titles.get(id);
      if (!title || title.retired) continue;
      if ([...aliases].some((alias) => alias === query || alias.startsWith(query))) {
        candidates.push(structuredClone(title));
      }
    }
    return resolve(text, candidates);
  }

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private clone<T>(value: T): T {
    return structuredClone(value);
  }

  private async query(
    sqlText: string,
    params: unknown[] = [],
  ): Promise<{
    rows: unknown[];
    rowCount: number;
  }> {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    const p = params;
    this.statements.push({ sql, params: this.clone(p) });
    const now = this.now;
    const ago = (ms: number) => new Date(now.getTime() - ms);

    if (lower.startsWith("select pg_try_advisory_lock")) return this.ok([{ ok: true }]);
    if (lower.includes("pg_advisory_xact_lock(887711)")) return this.ok([], 0);
    if (
      lower.includes("admitted_at") ||
      lower.includes("reserved_bytes") ||
      lower.includes("admission_bypasses")
    )
      return lower.startsWith("select") ? this.ok([], 0) : this.ok([], 1);
    if (lower.startsWith("select filename from assets where hash=$1")) return this.ok([], 0);
    if (lower.startsWith("update sources set moved_to=$2")) return this.ok([], 1);
    if (lower.startsWith("select pg_advisory_xact_lock")) return this.ok([], 0);
    if (lower.startsWith("select a.id as asset,a.unit,a.last_error as reason,t.data")) return this.ok([]);
    if (lower.startsWith("select a.id as asset,a.unit,a.last_error as reason,a.attempts")) return this.ok([]);
    if (lower.startsWith("select a.id as asset,a.unit,a.last_error as reason,a.state,t.data")) return this.ok([]);

    if (lower.startsWith("insert into titles values")) {
      this.titles.set(String(p[0]), this.clone(p[1] as Title));
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into aliases values")) {
      this.addAlias(String(p[0]), String(p[1]));
      return this.ok([], 1);
    }
    if (lower.startsWith("select data from titles where id=any($1::text[]) order by array_position")) {
      const ids = p[0] as string[];
      const rows = ids
        .map((id) => this.titles.get(id))
        .filter((row): row is Title => !!row)
        .map((row) => ({ data: this.clone(row) }));
      return this.ok(rows);
    }
    if (lower.startsWith("select data from titles where id=$1 for update")) {
      const title = this.titles.get(String(p[0]));
      return title ? this.ok([{ data: this.clone(title) }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(p[0]));
      return title ? this.ok([{ data: this.clone(title) }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select data from titles join (select title,max(similarity")) {
      const needle = String(p[0]);
      const rows: { data: Title }[] = [];
      for (const [id, aliases] of this.aliases) {
        const title = this.titles.get(id);
        if (!title || title.retired) continue;
        if (
          [...aliases].some(
            (alias) =>
              alias === needle ||
              alias.startsWith(needle) ||
              needle.startsWith(alias) ||
              alias.includes(needle) ||
              needle.includes(alias),
          )
        )
          rows.push({ data: this.clone(title) });
      }
      return this.ok(rows);
    }

    if (lower.startsWith("insert into conversations(actor) values($1) on conflict do nothing")) {
      const actor = String(p[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return this.ok([], 1);
    }
    if (lower.startsWith("select context from conversations where actor=$1 for update")) {
      const actor = String(p[0]);
      return this.conversations.has(actor)
        ? this.ok([{ context: this.clone(this.conversations.get(actor)) }], 1)
        : this.ok([], 0);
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
    if (lower.startsWith("select phase from searches where request=$1 for update")) {
      const search = this.searches.get(String(p[0]));
      return search ? this.ok([{ phase: search.phase }]) : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select actor,topic,mid from request_messages where request=$1 and (kind in ('started','setback')",
      )
    )
      return this.ok([], 0);
    if (
      lower.startsWith(
        "delete from telegram_outbox where request=$1 and state='pending' and (mid like 'reqmsg_started_%'",
      )
    )
      return this.ok([], 0);
    if (
      lower.startsWith(
        "delete from web_outbox where request=$1 and direction='out' and state='pending' and (mid like 'reqmsg_started_%'",
      )
    )
      return this.ok([], 0);
    if (lower.startsWith("select actor from requests where id=$1")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      return request ? this.ok([{ actor: request.actor }]) : this.ok([], 0);
    }
    if (lower.startsWith("delete from actor_notices where actor=$1 and delivered is null"))
      return this.ok([], 0);

    if (lower.startsWith("insert into follows(actor,title,season) values($1,$2,$3)")) {
      const [actor, title, season] = [String(p[0]), String(p[1]), Number(p[2])];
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
      const follow = this.follow(String(p[0]), String(p[1]), Number(p[2]));
      return follow ? this.ok([{ requested: [...follow.requested] }], 1) : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "update follows set requested=requested||$4::int[],enabled=enabled or $5,checked=now() where actor=$1 and title=$2 and season=$3",
      )
    ) {
      const follow = this.follow(String(p[0]), String(p[1]), Number(p[2]));
      if (!follow) return this.ok([], 0);
      const units = p[3] as number[];
      follow.requested = [...new Set([...follow.requested, ...units])];
      follow.enabled = follow.enabled || Boolean(p[4]);
      follow.checked = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update follows set downloaded=array(select distinct unnest(downloaded||$4::int[])) where actor=$1 and title=$2 and season=$3",
      )
    ) {
      const follow = this.follow(String(p[0]), String(p[1]), Number(p[2]));
      if (!follow) return this.ok([], 0);
      follow.downloaded = [...new Set([...follow.downloaded, ...(p[3] as number[])])];
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update follows set downloaded=array_append(downloaded,$3) where title=$1 and season=$2 and $3=any(requested) and not $3=any(downloaded)",
      )
    ) {
      const unit = Number(p[2]);
      let count = 0;
      for (const follow of this.follows) {
        if (follow.title !== String(p[0]) || follow.season !== Number(p[1])) continue;
        if (!follow.requested.includes(unit) || follow.downloaded.includes(unit)) continue;
        follow.downloaded.push(unit);
        count++;
      }
      return this.ok([], count);
    }
    if (lower.startsWith("update follows set enabled=false where actor=$1 and title=$2")) {
      for (const follow of this.follows)
        if (follow.actor === String(p[0]) && follow.title === String(p[1])) follow.enabled = false;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select f.*,t.data from follows f join titles t on t.id=f.title where f.enabled and f.checked<now()-interval '1 hour'",
      )
    ) {
      const cutoff = ago(3600000);
      const rows = [...this.follows]
        .filter((row) => row.enabled && row.checked.getTime() < cutoff.getTime())
        .sort((a, b) => a.checked.getTime() - b.checked.getTime())
        .slice(0, 50)
        .flatMap((row) => {
          const title = this.titles.get(row.title);
          return title ? [{ ...this.clone(row), data: this.clone(title) }] : [];
        });
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select distinct f.title,c.checked from follows f join titles t on t.id=f.title left join release_checks c using(title,season)",
      )
    ) {
      const seen = new Set<string>();
      const rows: { title: string; checked: Date | null }[] = [];
      for (const follow of this.follows) {
        const title = this.titles.get(follow.title);
        if (!title || !follow.enabled || follow.season !== 1) continue;
        if (!/^anilist:[1-9][0-9]{0,8}$/.test(follow.title)) continue;
        if (title.kind !== "anime" || title.retired || seen.has(follow.title)) continue;
        const check = this.releaseChecks.get(`${follow.title}|1`);
        if (check && (check.state === "finished" || check.checked.getTime() >= ago(3600000).getTime()))
          continue;
        seen.add(follow.title);
        rows.push({ title: follow.title, checked: check?.checked ?? null });
      }
      rows.sort(
        (a, b) =>
          (a.checked?.getTime() ?? -Infinity) - (b.checked?.getTime() ?? -Infinity) ||
          a.title.localeCompare(b.title),
      );
      return this.ok(rows.slice(0, 30));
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
        next_notice: now,
        notice_attempts: 0,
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
    if (lower.startsWith("update requests set auto_approve=false where id=$1")) return this.ok([], 1);
    if (lower.startsWith("update requests set notified=true where id=$1")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      if (!request) return this.ok([], 0);
      request.notified = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update requests set next_notice=now()+interval '60 seconds' where id=$1")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      if (!request) return this.ok([], 0);
      request.next_notice = new Date(now.getTime() + 60_000);
      return this.ok([], 1);
    }
    if (lower.startsWith("update requests set next_notice=now() where id=$1 and not notified")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      if (!request || request.notified) return this.ok([], 0);
      request.next_notice = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,0,$3,now()) on conflict(actor,mid) do nothing",
      )
    ) {
      const key = String(p[0]) + "|" + String(p[1]);
      if (!this.outbox.has(key))
        this.outbox.set(key, {
          actor: String(p[0]),
          mid: String(p[1]),
          update_id: 0,
          body: String(p[2]),
          state: "pending",
          attempts: 0,
          next_attempt: now,
        });
      return this.ok([], 1);
    }
    if (
      lower.startsWith("update requests set notice_attempts=notice_attempts+1,next_notice=now()+") &&
      lower.includes("where id=$1")
    ) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      if (request && !request.notified) {
        request.notice_attempts++;
        request.next_notice = new Date(
          now.getTime() + 15_000 * 2 ** Math.min(request.notice_attempts - 1, 7),
        );
      }
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select id from requests r where not exists(select 1 from searches where request=r.id and phase='cancelled')",
      )
    ) {
      const channel = String(p[0]);
      const rows = this.requests
        .filter((request) => {
          if (
            !(
              channel === "all" ||
              (channel === "local" && request.actor === "local") ||
              (channel === "telegram" && request.actor.startsWith("telegram:"))
            )
          )
            return false;
          if (
            [...this.searches.values()].some(
              (search) => search.request === request.id && search.phase === "cancelled",
            )
          )
            return false;
          if (request.notified || request.next_notice.getTime() > now.getTime()) return false;
          if (!request.units.length || this.activeWork(request.id)) return false;
          return request.units.every((unit) => this.verifiedUnit(request, unit));
        })
        .sort((a, b) => a.created.getTime() - b.created.getTime())
        .slice(0, 200)
        .map((row) => ({ id: row.id }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select r.id from requests r where not exists(select 1 from searches where request=r.id and phase='cancelled')",
      )
    ) {
      const channel = String(p[0]);
      const coverage = (request: RequestRow) => {
        const units = this.assets
          .filter(
            (asset) =>
              asset.title === request.title &&
              asset.season === request.season &&
              request.units.includes(asset.unit) &&
              asset.state === "available",
          )
          .map((asset) => asset.unit)
          .sort((a, b) => a - b);
        return { units, code: `PARTIAL_NOTIFIED:${units.join(",")}` };
      };
      const rows = this.requests
        .filter((request) => {
          if (
            !(
              channel === "all" ||
              (channel === "local" && request.actor === "local") ||
              (channel === "telegram" && request.actor.startsWith("telegram:"))
            )
          )
            return false;
          if (
            [...this.searches.values()].some(
              (search) => search.request === request.id && search.phase === "cancelled",
            )
          )
            return false;
          if (request.notified || request.next_notice.getTime() > now.getTime()) return false;
          const { units, code } = coverage(request);
          if (units.length === 0 || units.length >= request.units.length) return false;
          return !this.events.some((event) => event.trace === request.id && event.code === code);
        })
        .sort((a, b) => a.created.getTime() - b.created.getTime())
        .slice(0, 200)
        .map((row) => ({ id: row.id }));
      return this.ok(rows);
    }
    if (
      lower.startsWith("select r.*,t.data from requests r join titles t on t.id=r.title where r.id=$1")
    ) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      const title = request ? this.titles.get(request.title) : undefined;
      if (!request || !title) return this.ok([], 0);
      if (request.notified || request.next_notice.getTime() > now.getTime()) return this.ok([], 0);
      if (
        [...this.searches.values()].some(
          (search) => search.request === request.id && search.phase === "cancelled",
        )
      )
        return this.ok([], 0);
      if (lower.includes("between 1 and cardinality(r.units)-1")) {
        const units = this.assets
          .filter(
            (asset) =>
              asset.title === request.title &&
              asset.season === request.season &&
              request.units.includes(asset.unit) &&
              asset.state === "available",
          )
          .map((asset) => asset.unit)
          .sort((a, b) => a - b);
        if (units.length === 0 || units.length >= request.units.length) return this.ok([], 0);
        const code = `PARTIAL_NOTIFIED:${units.join(",")}`;
        if (this.events.some((event) => event.trace === request.id && event.code === code))
          return this.ok([], 0);
      } else {
        if (!request.units.length || this.activeWork(request.id)) return this.ok([], 0);
        if (!request.units.every((unit) => this.verifiedUnit(request, unit))) return this.ok([], 0);
      }
      return this.ok([{ ...this.clone(request), data: this.clone(title) }], 1);
    }

    if (lower.startsWith("insert into searches(request) values($1)")) {
      const request = String(p[0]);
      if (!this.searches.has(request))
        this.searches.set(request, {
          request,
          phase: "searching",
          due: now,
          expires: new Date(now.getTime() + 30 * 86400000),
          attempt: 0,
          revision: 0,
          changed: now,
          summary: "",
          enabled: false,
          next_alert: now,
        });
      return this.ok([], 1);
    }
    if (lower.startsWith("select request from searches where phase in (")) {
      const rows = [...this.searches.values()]
        .filter(
          (row) =>
            ["waiting", "searching", "transferring", "review"].includes(row.phase) &&
            (row.due.getTime() <= now.getTime() || row.expires.getTime() <= now.getTime()),
        )
        .sort((a, b) => a.due.getTime() - b.due.getTime())
        .slice(0, 20)
        .map((row) => ({ request: row.request }));
      return this.ok(rows);
    }
    if (lower.startsWith("select s.*,s.expires<=now() expired,r.actor,t.data")) {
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
      ]);
    }
    if (lower.startsWith("select request from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      return search && search.revision === Number(p[1]) && search.phase !== "cancelled"
        ? this.ok([{ request: search.request }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("select 1 from searches where request=$1 and revision=$2")) {
      const search = this.searches.get(String(p[0]));
      const matches =
        !!search &&
        search.revision === Number(p[1]) &&
        search.phase !== "cancelled" &&
        (search.due.getTime() <= now.getTime() || search.expires.getTime() <= now.getTime());
      return matches ? this.ok([{ "?column?": 1 }], 1) : this.ok([], 0);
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
        search.expires.getTime() <= now.getTime() ||
        search.phase === "cancelled"
      )
        return this.ok([], 0);
      const discovery = this.discoveries.get(`${request}|${key}`);
      const trusted = this.trustedSources.has([actor, kind, identity].join("|"));
      if (!discovery || discovery.rejected || !(discovery.accepted || trusted)) return this.ok([], 0);
      return this.ok([{ "?column?": 1 }], 1);
    }
    if (lower.startsWith("update searches set attempt=attempt+1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.attempt++;
      search.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase=$2,summary=$3,due=now()+$4")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = String(p[1]);
      search.summary = String(p[2]);
      search.due = new Date(now.getTime() + Number(p[3]) * 1000);
      search.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase=$2,due=now(),changed=now(),revision=revision+1")) {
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
    if (lower.startsWith("update searches set enabled=true where request=$1")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.enabled = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase='complete',summary='library verified'")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = "complete";
      search.summary = "Library verified";
      search.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set phase='cancelled'")) {
      const search = this.searches.get(String(p[0]));
      if (!search) return this.ok([], 0);
      search.phase = "cancelled";
      search.summary = "Search cancelled";
      search.revision++;
      search.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("select s.*,r.actor,r.season,r.title,r.units")) {
      const actor = String(p[0]);
      const like = String(p[1]);
      const matches = (value: string) =>
        like === "%" ? true : like.endsWith("%") ? value.startsWith(like.slice(0, -1)) : value === like;
      const rows = [...this.searches.values()]
        .flatMap((search) => {
          const request = this.requests.find((row) => row.id === search.request);
          const title = request ? this.titles.get(request.title) : undefined;
          if (!request || !title || request.actor !== actor || !matches(search.request)) return [];
          return [
            {
              ...this.clone(search),
              actor: request.actor,
              season: request.season,
              title: request.title,
              units: [...request.units],
              catalog_year: String(title.year),
              name: title.name,
              kind: title.kind,
              expired: search.expires.getTime() <= now.getTime(),
            },
          ];
        })
        .sort((a, b) => b.changed.getTime() - a.changed.getTime())
        .slice(0, 15);
      return this.ok(rows);
    }

    if (lower.startsWith("insert into discoveries")) {
      const request = String(p[0]);
      const attempt = Number(p[1]);
      const payload = JSON.parse(String(p[2])) as {
        key: string;
        release: Record<string, unknown>;
        decision: Record<string, unknown>;
        priority: number;
      }[];
      for (const row of payload) {
        const mapKey = `${request}|${row.key}`;
        const existing = this.discoveries.get(mapKey);
        if (existing) {
          if (existing.release.infoHash !== row.release.infoHash) existing.accepted = false;
          existing.attempt = attempt;
          existing.priority = row.priority;
          existing.release = this.clone(row.release);
          existing.decision = this.clone(row.decision);
        } else {
          this.discoveries.set(mapKey, {
            request,
            key: row.key,
            release: this.clone(row.release),
            decision: this.clone(row.decision),
            priority: row.priority,
            attempt,
            rejected: false,
            accepted: false,
            pack: false,
          });
        }
      }
      return this.ok([], payload.length);
    }
    if (lower.startsWith("select key from discoveries where request=$1 and rejected")) {
      const rows = [...this.discoveries.values()]
        .filter((row) => row.request === String(p[0]) && row.rejected)
        .map((row) => ({ key: row.key }));
      return this.ok(rows);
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
            ? `${String(row.release.provider)}/${String(row.release.issuer)}`
            : undefined;
          const trusted = !!identity && this.trustedSources.has([actor, kind, identity].join("|"));
          return { ...this.clone(row), trusted };
        });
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
    if (
      lower.startsWith("select * from discoveries where request=$1 and attempt=$2 order by priority,key")
    ) {
      const offset = /^\d+$/.test(String(p[2] ?? "")) ? Number(p[2]) : 0;
      const rows = [...this.discoveries.values()]
        .filter(
          (row) =>
            row.request === String(p[0]) &&
            row.attempt === Number(p[1]) &&
            !row.rejected &&
            row.decision.outcome !== "reject",
        )
        .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key))
        .slice(0, 6 + offset);
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s join discoveries d",
      )
    ) {
      const [request, revision, key, actor, kind, identity, hash] = [
        String(p[0]),
        Number(p[1]),
        String(p[2]),
        String(p[3]),
        String(p[4]),
        String(p[5]),
        p[6] === null || p[6] === undefined ? null : String(p[6]),
      ];
      const search = this.searches.get(request);
      const row = this.requests.find((entry) => entry.id === request);
      const title = row ? this.titles.get(row.title) : undefined;
      const discovery = this.discoveries.get(`${request}|${key}`);
      if (!search || !row || !title || !discovery) return this.ok([], 0);
      const trusted = this.trustedSources.has([actor, kind, identity].join("|"));
      if (
        search.revision !== revision ||
        !(search.enabled || discovery.accepted) ||
        ["cancelled", "expired", "complete", "processing"].includes(search.phase) ||
        search.expires.getTime() <= now.getTime() ||
        row.actor !== actor ||
        discovery.attempt !== search.attempt ||
        discovery.rejected ||
        !(discovery.accepted || trusted) ||
        title.kind !== kind ||
        (hash !== null && discovery.release.infoHash !== hash)
      )
        return this.ok([], 0);
      return this.ok(
        [
          {
            request,
            title: row.title,
            season: row.season,
            units: [...row.units],
            pack: discovery.pack,
            release: this.clone(discovery.release),
            attempt: discovery.attempt,
          },
        ],
        1,
      );
    }
    if (lower.startsWith("update discoveries set rejected=true,accepted=false,pack=false")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.rejected = true;
      row.accepted = false;
      row.pack = false;
      return this.ok([], 1);
    }
    if (lower.startsWith("update discoveries set accepted=false where request=$1")) {
      let count = 0;
      for (const row of this.discoveries.values()) {
        if (row.request !== String(p[0])) continue;
        row.accepted = false;
        count++;
      }
      return this.ok([], count);
    }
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
    if (lower.startsWith("update discoveries set pack=true where request=$1 and key=$2")) {
      const row = this.discoveries.get(`${String(p[0])}|${String(p[1])}`);
      if (!row) return this.ok([], 0);
      row.pack = true;
      return this.ok([], 1);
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
      this.searchAlerts.push({
        id: ++this.nextAlert,
        request: String(p[0]),
        body: String(p[1]),
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("select detail from search_log where request=$1")) {
      const rows = this.searchLog
        .filter((row) => row.request === String(p[0]) && row.code === "QUERY")
        .slice(-10)
        .reverse()
        .map((row) => ({ detail: row.detail }));
      return this.ok(rows);
    }
    if (lower.startsWith("select now() as now")) return this.ok([{ now: this.now }]);
    if (lower.startsWith("select o.id from telegram_outbox o")) return this.ok([]);
    if (lower.startsWith("update search_alerts a set sent=now()")) return this.ok([], 0);
    if (lower.startsWith("update search_alerts set sent=now() where sent is null and body like")) {
      for (const alert of this.searchAlerts)
        if (!alert.sent && alert.body.includes(" · Library verified")) alert.sent = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update search_alerts set sent=now() where id=$1")) return this.ok([], 1);
    if (lower.startsWith("update search_alerts set sent=now() where request=$1")) {
      for (const alert of this.searchAlerts)
        if (alert.request === String(p[0]) && !alert.sent) alert.sent = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("delete from search_alerts a using requests r")) return this.ok([], 0);
    if (lower.startsWith("select a.id from search_alerts a join requests r on r.id=a.request")) {
      const rows = this.searchAlerts
        .filter((alert) => {
          const request = this.requests.find((row) => row.id === alert.request);
          return !!request && request.actor.startsWith("telegram:") && !alert.sent;
        })
        .slice(0, 10)
        .map((alert) => ({ id: alert.id }));
      return this.ok(rows);
    }

    if (lower.startsWith("insert into trusted_sources values($1,$2,$3)")) {
      this.trustedSources.add([String(p[0]), String(p[1]), String(p[2])].join("|"));
      return this.ok([], 1);
    }
    if (lower.startsWith("delete from trusted_sources where actor=$1 and kind=$2 and identity=$3")) {
      return this.ok(
        [],
        this.trustedSources.delete([String(p[0]), String(p[1]), String(p[2])].join("|")) ? 1 : 0,
      );
    }

    if (lower.startsWith("insert into assets(title,season,unit,state) select")) {
      const [title, season, units, state] = [String(p[0]), Number(p[1]), p[2] as number[], String(p[3])];
      let count = 0;
      for (const unit of units) {
        if (this.asset(title, season, unit)) continue;
        this.assets.push({
          id: crypto.randomUUID(),
          title,
          season,
          unit,
          state,
          attempts: 0,
          retry_at: now,
          bytes: 0,
          hash: null,
          filename: null,
          report: null,
          changed: now,
          last_error: null,
          covered_by: null,
        });
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith("select unit,state") &&
      lower.includes("from assets where title=$1 and season=$2 and unit=any($3::int[])")
    ) {
      const [title, season, units] = [String(p[0]), Number(p[1]), p[2] as number[]];
      const rows = this.assets
        .filter(
          (asset) => asset.title === title && asset.season === season && units.includes(asset.unit),
        )
        .sort((a, b) => a.unit - b.unit)
        .map((asset) => ({ unit: asset.unit, state: asset.state, last_error: asset.last_error }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "select unit,state from assets where title=$1 and season=$2 and unit between $3 and $4",
      )
    ) {
      const [title, season, first, last] = [String(p[0]), Number(p[1]), Number(p[2]), Number(p[3])];
      const rows = this.assets
        .filter(
          (asset) =>
            asset.title === title &&
            asset.season === season &&
            asset.unit >= first &&
            asset.unit <= last,
        )
        .sort((a, b) => a.unit - b.unit)
        .map((asset) => ({ unit: asset.unit, state: asset.state }));
      return this.ok(rows);
    }
    if (
      lower.startsWith(
        "update assets set state='covered',covered_by=$1 where title=$2 and season=$3 and unit between $4 and $5",
      )
    ) {
      const [id, title, season, first, last] = [
        String(p[0]),
        String(p[1]),
        Number(p[2]),
        Number(p[3]),
        Number(p[4]),
      ];
      let count = 0;
      for (const asset of this.assets) {
        if (
          asset.title === title &&
          asset.season === season &&
          asset.unit >= first &&
          asset.unit <= last &&
          asset.id !== id &&
          asset.state === "needs_source"
        ) {
          asset.state = "covered";
          asset.covered_by = id;
          asset.changed = now;
          count++;
        }
      }
      return this.ok([], count);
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
      const asset = this.asset(title, season, unit);
      if (asset?.state !== "needs_source") return this.ok([], 0);
      return this.ok([{ id: asset.id }], 1);
    }
    if (
      lower.startsWith("select a.*,t.data from assets a join titles t on t.id=a.title where a.id=$1")
    ) {
      const asset = this.assetById(String(p[0]));
      if (
        !asset ||
        !["queued", "running", "published", "retry"].includes(asset.state) ||
        asset.retry_at.getTime() > now.getTime()
      )
        return this.ok([], 0);
      const title = this.titles.get(asset.title);
      return title ? this.ok([{ ...this.clone(asset), data: this.clone(title) }], 1) : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "select a.id,t.data,a.season,a.unit from assets a join titles t on a.title=t.id where a.id=$1 and a.state='needs_source'",
      )
    ) {
      const asset = this.assetById(String(p[0]));
      const title = asset ? this.titles.get(asset.title) : undefined;
      if (asset?.state !== "needs_source" || !title) return this.ok([], 0);
      return this.ok(
        [{ id: asset.id, data: this.clone(title), season: asset.season, unit: asset.unit }],
        1,
      );
    }
    if (lower.startsWith("select id,state from assets where title=$1 and season=$2 and unit=$3")) {
      const asset = this.asset(String(p[0]), Number(p[1]), Number(p[2]));
      return asset ? this.ok([{ id: asset.id, state: asset.state }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("select coalesce(sum(bytes),0) held from assets where state='running'")) {
      const id = String(p[0]);
      const held = this.assets
        .filter((asset) => asset.state === "running" && asset.id !== id)
        .reduce((sum, asset) => sum + Number(asset.bytes), 0);
      return this.ok([{ held }]);
    }
    if (lower.startsWith("update assets set state='running',bytes=$2")) {
      const asset = this.assetById(String(p[0]));
      if (!asset) return this.ok([], 0);
      asset.state = "running";
      asset.bytes = Number(p[1]);
      asset.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update assets set state='published',filename=$2,hash=$3,bytes=$4,report=$5")) {
      const asset = this.assetById(String(p[0]));
      if (!asset) return this.ok([], 0);
      asset.state = "published";
      asset.filename = String(p[1]);
      asset.hash = String(p[2]);
      asset.bytes = Number(p[3]);
      asset.report = this.clone(p[4] as Record<string, unknown>);
      asset.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update assets set state='available',last_error=null,report=$2")) {
      const asset = this.assetById(String(p[0]));
      if (!asset) return this.ok([], 0);
      asset.state = "available";
      asset.last_error = null;
      asset.report = this.clone(p[1] as Record<string, unknown>);
      asset.changed = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update assets set state='available',filename=$2,report=$3,changed=now() where covered_by=$1",
      )
    ) {
      let count = 0;
      for (const asset of this.assets) {
        if (asset.covered_by !== String(p[0])) continue;
        asset.state = "available";
        asset.filename = String(p[1]);
        asset.report = this.clone(p[2] as Record<string, unknown>);
        asset.changed = now;
        count++;
      }
      return this.ok([], count);
    }
    if (lower.startsWith("update assets set last_error=$3,state=case when $2 or (attempts>=4")) {
      const asset = this.assetById(String(p[0]));
      if (!asset) return this.ok([], 0);
      const hold = Boolean(p[1]);
      const code = String(p[2]);
      asset.last_error = code;
      asset.attempts++;
      asset.state =
        hold ||
        (asset.attempts >= 4 &&
          !["LOW_SPACE", "VOLUME_OFFLINE", "SCAN_PENDING", "KOMGA_HTTP", "JELLY_HTTP"].includes(
            code,
          ))
          ? "held"
          : "retry";
      asset.retry_at = new Date(now.getTime() + 10000 * 2 ** Math.min(asset.attempts - 1, 6));
      asset.changed = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update assets set state='queued',changed=now(),retry_at=now() where id=$1 and state='needs_source' and not exists(select 1 from assets where hash=$2)",
      )
    ) {
      const asset = this.assetById(String(p[0]));
      const hash = String(p[1]);
      if (asset?.state !== "needs_source" || this.assets.some((row) => row.hash === hash))
        return this.ok([], 0);
      asset.state = "queued";
      asset.changed = now;
      asset.retry_at = now;
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select a.id,a.season,a.unit,a.filename,a.hash,s.hash approved_hash,s.evidence from assets a join sources s on s.asset=a.id",
      )
    ) {
      const [title, season, units] = [String(p[0]), Number(p[1]), p[2] as number[]];
      const rows = this.assets
        .filter(
          (asset) => asset.title === title && asset.season === season && units.includes(asset.unit),
        )
        .flatMap((asset) => {
          const source = this.sources.find((row) => row.asset === asset.id);
          if (!source) return [];
          return [
            {
              id: asset.id,
              season: asset.season,
              unit: asset.unit,
              filename: asset.filename,
              hash: asset.hash,
              approved_hash: source.hash,
              evidence: this.clone(source.evidence),
            },
          ];
        });
      return this.ok(rows);
    }

    if (
      lower.startsWith(
        "select hash,source_name,size_bytes,evidence,volume_number,moved_to from sources where asset=$1",
      )
    ) {
      const source = this.sources.find((row) => row.asset === String(p[0]));
      return source
        ? this.ok(
            [
              {
                hash: source.hash,
                source_name: source.source_name,
                size_bytes: source.size_bytes,
                evidence: this.clone(source.evidence),
                volume_number: source.volume_number,
                moved_to: null,
              },
            ],
            1,
          )
        : this.ok([], 0);
    }
    if (
      lower.startsWith(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values",
      )
    ) {
      const hash = String(p[1]);
      if (this.sources.some((row) => row.asset === String(p[0])))
        throw Error("duplicate key value violates unique constraint sources_pkey");
      if (this.sources.some((row) => row.hash === hash))
        throw Error("duplicate key value violates unique constraint sources_hash_key");
      this.sources.push({
        asset: String(p[0]),
        hash,
        source_name: String(p[2]),
        size_bytes: String(p[3]),
        evidence: this.clone((p[4] ?? {}) as Record<string, unknown>),
        volume_number: p[5] === null || p[5] === undefined ? null : Number(p[5]),
        edition_id: p[6] === null || p[6] === undefined ? null : String(p[6]),
      });
      return this.ok([], 1);
    }

    if (lower.startsWith("select u as unit,a.id as asset,a.state as asset_state,a.last_error,")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      if (!request) return this.ok([], 0);
      const rows = request.units.map((unit) => {
        const asset = this.asset(request.title, request.season, unit);
        let verified = false;
        if (asset && asset.state === "available") {
          if (
            asset.hash &&
            this.sources.some((source) => source.asset === asset.id && source.hash === asset.hash)
          )
            verified = true;
          else if (asset.covered_by) {
            const parent = this.assetById(asset.covered_by);
            if (
              parent &&
              parent.state === "available" &&
              parent.hash &&
              this.sources.some(
                (source) => source.asset === parent.id && source.hash === parent.hash,
              )
            )
              verified = true;
          }
        }
        return {
          unit,
          asset: asset?.id ?? null,
          asset_state: asset?.state ?? null,
          last_error: asset?.last_error ?? null,
          verified,
        };
      });
      return this.ok(rows);
    }
    if (lower.startsWith("select 1 from post_transfers where request=$1 and state in")) {
      const states = [...lower.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      const rows = this.postTransfers
        .filter((row) => row.request === String(p[0]) && states.includes(row.state))
        .slice(0, 1)
        .map(() => ({ "?column?": 1 }));
      return this.ok(rows);
    }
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
    ) {
      const [asset, hash] = [String(p[0]), String(p[1])];
      const busy = [...this.steps.values()].some((step) => {
        if (
          step.asset === asset ||
          !["planned", "downloading", "checking", "staging"].includes(step.state)
        )
          return false;
        const discovery = this.discoveries.get(`${step.request}|${step.key}`);
        return discovery?.release.infoHash === hash;
      });
      return busy ? this.ok([{ "?column?": 1 }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("insert into acquisition_steps(asset,request,key,state,revision) values")) {
      const [asset, request, key, revision] = [String(p[0]), String(p[1]), String(p[2]), Number(p[3])];
      const existing = this.steps.get(asset);
      if (!existing) {
        this.steps.set(asset, {
          asset,
          request,
          key,
          state: "planned",
          progress: 0,
          changed: now,
          error: null,
          revision,
          failures: 0,
          progress_at: now,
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
        changed: now,
        progress_at: now,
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
        ? this.ok([{ ...this.clone(step) }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("update acquisition_steps set state='bound',error=null,failures=0,changed=now() where asset=$1")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.state = "bound";
      step.error = null;
      step.failures = 0;
      step.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update acquisition_steps set state=$2,changed=now(),progress=$3")) {
      const step = this.steps.get(String(p[0]));
      if (
        !step ||
        step.request !== String(p[3]) ||
        step.key !== String(p[4]) ||
        step.revision !== Number(p[5]) ||
        ["stopped", "failed", "bound"].includes(step.state)
      )
        return this.ok([], 0);
      step.state = String(p[1]);
      const progress = Number(p[2]);
      if (progress > step.progress) step.progress_at = now;
      step.progress = progress;
      step.changed = now;
      return this.ok([], 1);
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
      step.changed = now;
      return this.ok([], 1);
    }
    if (lower.startsWith("update acquisition_steps set failures=failures+1")) {
      const step = this.steps.get(String(p[0]));
      if (!step) return this.ok([], 0);
      step.failures++;
      step.error = String(p[1]);
      return this.ok([{ failures: step.failures }], 1);
    }
    if (
      lower.startsWith(
        "update acquisition_steps set state='prestop',error='rejected',changed=now() where request=$1 and key=$2",
      )
    ) {
      return this.ok([], 0);
    }

    if (lower.startsWith("insert into editions values(")) {
      const title = String(p[0]);
      const id = String(p[1]);
      const row: EditionRow = {
        title,
        id,
        format: String(p[2]),
        language: String(p[3]),
        quality: Number(p[4]),
        first_unit: Number(p[5]),
        last_unit: Number(p[6]),
        released: String(p[7]),
        volume_number: p[8] === null || p[8] === undefined ? null : Number(p[8]),
      };
      const existing = this.editions.find((entry) => entry.title === title && entry.id === id);
      if (!existing) {
        this.editions.push(row);
        return this.ok([], 1);
      }
      const same =
        existing.first_unit === row.first_unit &&
        existing.last_unit === row.last_unit &&
        existing.format === row.format &&
        existing.language === row.language &&
        existing.volume_number === row.volume_number;
      if (!same) return this.ok([], 0);
      existing.quality = row.quality;
      existing.released = row.released;
      return this.ok([], 1);
    }
    if (
      lower.startsWith("select id,format,language,quality,volume_number as volume,first_unit as start")
    ) {
      const rows = this.editions
        .filter((row) => row.title === String(p[0]))
        .sort((a, b) => a.first_unit - b.first_unit || a.id.localeCompare(b.id))
        .map((row) => ({
          id: row.id,
          format: row.format,
          language: row.language,
          quality: row.quality,
          volume: row.volume_number ?? undefined,
          start: row.first_unit,
          end: row.last_unit,
          released: row.released,
        }));
      return this.ok(rows);
    }
    if (lower.startsWith("delete from reading_order where title=$1 and edition in")) {
      const title = String(p[0]);
      const today = String(p[1]);
      let count = 0;
      for (const [key, edition] of this.readingOrder) {
        const [entryTitle, unit] = key.split("|");
        if (entryTitle !== title) continue;
        const row = this.editions.find((entry) => entry.title === title && entry.id === edition);
        if (row && row.released > today) {
          this.readingOrder.delete(key);
          count++;
        }
        void unit;
      }
      return this.ok([], count);
    }
    if (lower.startsWith("insert into reading_order values($1,$2,$3)")) {
      const key = `${String(p[0])}|${String(p[1])}`;
      const edition = String(p[2]);
      if (!this.readingOrder.has(key) || this.readingOrder.get(key) !== edition)
        this.readingOrder.set(key, edition);
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into release_checks values($1,1,now(),$2)")) {
      this.releaseChecks.set(`${String(p[0])}|1`, { checked: now, state: String(p[1]) });
      return this.ok([], 1);
    }

    if (
      lower.startsWith("select a.title,a.season,a.unit from assets a join follows f on f.title=a.title")
    ) {
      const asset = this.assetById(String(p[0]));
      if (asset?.state !== "available") return this.ok([], 0);
      const parent = asset.covered_by !== null ? this.assetById(asset.covered_by) : undefined;
      const allowsCoveredParent = lower.includes(
        "exists(select 1 from assets p where p.id=a.covered_by and p.unit=any(f.requested))",
      );
      const follow = this.follows.find(
        (row) =>
          row.actor === String(p[1]) &&
          row.title === asset.title &&
          row.season === asset.season &&
          (row.requested.includes(asset.unit) ||
            (allowsCoveredParent && !!parent && row.requested.includes(parent.unit))),
      );
      return follow
        ? this.ok([{ title: asset.title, season: asset.season, unit: asset.unit }], 1)
        : this.ok([], 0);
    }
    if (lower.startsWith("insert into progress values($1,$2,$3,$4,$5,$6)")) {
      const [actor, title, season, unit, position, finish] = [
        String(p[0]),
        String(p[1]),
        Number(p[2]),
        Number(p[3]),
        Number(p[4]),
        Boolean(p[5]),
      ];
      const existing = this.progress.find(
        (row) =>
          row.actor === actor && row.title === title && row.season === season && row.unit === unit,
      );
      if (existing) {
        existing.position = position;
        existing.completed = existing.completed || finish;
      } else this.progress.push({ actor, title, season, unit, position, completed: finish });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "update follows set watched=array_append(watched,$4) where actor=$1 and title=$2 and season=$3",
      )
    ) {
      const follow = this.follow(String(p[0]), String(p[1]), Number(p[2]));
      if (!follow) return this.ok([], 0);
      const unit = Number(p[3]);
      if (!follow.watched.includes(unit)) follow.watched.push(unit);
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select ro.unit,e.id,e.format,e.quality,e.volume_number,e.first_unit,e.last_unit,p.position,p.completed,s.edition_id as installed_edition",
      )
    ) {
      const title = String(p[0]);
      const rows = [...this.readingOrder.entries()]
        .map(([key, editionId]) => {
          const [entryTitle, unitText] = key.split("|");
          if (entryTitle !== title) return undefined;
          const unit = Number(unitText);
          const edition = this.editions.find((row) => row.title === title && row.id === editionId);
          if (!edition) return undefined;
          const asset = this.asset(title, 1, unit);
          const available = asset?.state === "available" ? asset : undefined;
          const source = available
            ? this.sources.find((row) => row.asset === (available.covered_by ?? available.id))
            : undefined;
          const installedEditionId = source?.edition_id ?? null;
          const installed = installedEditionId
            ? this.editions.find((row) => row.title === title && row.id === installedEditionId)
            : undefined;
          const progress = this.progress.find(
            (row) =>
              row.actor === "local" && row.title === title && row.season === 1 && row.unit === unit,
          );
          return {
            unit,
            id: edition.id,
            format: edition.format,
            quality: edition.quality,
            volume_number: edition.volume_number,
            first_unit: edition.first_unit,
            last_unit: edition.last_unit,
            position: progress?.position ?? null,
            completed: progress?.completed ?? null,
            installed_edition: installedEditionId,
            upgrade_available: installed ? edition.quality > installed.quality : null,
          };
        })
        .filter((row): row is NonNullable<typeof row> => !!row)
        .sort((a, b) => a.unit - b.unit)
        .slice(0, 500);
      return this.ok(rows);
    }

    if (lower.startsWith("insert into events(trace,code) values($1,'notified')")) {
      this.events.push({ trace: p[0] ? String(p[0]) : undefined, code: "NOTIFIED" });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events(code,trace,provider,duration)")) {
      this.events.push({
        code: String(p[0]),
        trace: p[1] ? String(p[1]) : undefined,
        provider: p[2] ? String(p[2]) : undefined,
      });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events")) {
      this.events.push({ trace: p[0] ? String(p[0]) : undefined, code: String(p[1]) });
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into notices(request,body) values($1,$2) on conflict do nothing")) {
      if (!this.notices.has(String(p[0]))) this.notices.set(String(p[0]), String(p[1]));
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select code from events where trace=$1 and code like 'partial_notified:%'",
      )
    ) {
      const matches = this.events.filter(
        (event) => event.trace === String(p[0]) && event.code.startsWith("PARTIAL_NOTIFIED:"),
      );
      const last = matches.at(-1);
      return last ? this.ok([{ code: last.code }], 1) : this.ok([], 0);
    }

    if (lower.startsWith("select scope from manga_intents where actor=$1")) {
      const row = this.mangaIntents.get(
        [String(p[0]), String(p[1]), String(p[2])].join("|"),
      );
      return row ? this.ok([{ scope: row.scope }], 1) : this.ok([], 0);
    }
    if (lower.startsWith("insert into manga_intents")) {
      const actor = String(p[0]);
      const title = String(p[1]);
      const season = Number(p[2]);
      const mapKey = `${actor}|${title}|${season}`;
      const existing = this.mangaIntents.get(mapKey);
      const confirmed = lower.includes("'confirmed',$6");
      if (!confirmed) {
        if (existing?.status !== "confirmed")
          this.mangaIntents.set(mapKey, {
            actor,
            title,
            season,
            scope: String(p[3]),
            chapter: p[4] === null || p[4] === undefined ? null : Number(p[4]),
            status: "offered",
          });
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
    if (lower.startsWith("select subtitle_preference from requests where id=$1")) {
      const request = this.requests.find((row) => row.id === String(p[0]));
      return request ? this.ok([{ subtitle_preference: null }], 1) : this.ok([], 0);
    }
    throw Error(`unexpected synthetic SQL: ${sql}`);
  }
}

type Published = { parts: string[]; name: string; path: string; bytes: Buffer };

class MemoryStorage {
  readonly files: Map<string, Buffer>;
  readonly published: Published[] = [];
  readonly large: { parts: string[]; name: string; path: string; hash: string }[] = [];
  offline = false;
  readonly root = "virtual";

  constructor(files?: Map<string, Buffer>) {
    this.files = files ?? new Map<string, Buffer>();
  }

  private assertPart(part: string) {
    if (component(part) !== part) throw Error("UNSAFE_PATH");
  }

  async verify() {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    return { free: 200 * 1024 ** 3, total: 400 * 1024 ** 3 };
  }

  async dir(parts: string[], _create = false) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    for (const part of parts) this.assertPart(part);
    return join(this.root, ...parts);
  }

  async intake(name: string) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(this.root, "Downloads", "Complete", name);
    const data = this.files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  }

  async staged(parts: string[], name: string) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(await this.dir(parts), name);
    const data = this.files.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  }

  async publish(parts: string[], name: string, bytes: Buffer) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    this.assertPart(name);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
    if (!existing) {
      this.files.set(path, Buffer.from(bytes));
      this.published.push({ parts: [...parts], name, path, bytes: Buffer.from(bytes) });
    }
    return path;
  }

  async publishLarge(
    parts: string[],
    name: string,
    source: string,
    bytes: number,
    hash: string,
    subfolder?: string[],
  ) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    this.assertPart(name);
    this.assertPart(source);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing) {
      if (existing.length !== bytes || digest(existing) !== hash)
        throw Error("MOVE_TARGET_MISMATCH");
      const sourcePath = subfolder
        ? join(await this.dir(["Downloads", "Incomplete", ...subfolder]), source)
        : join(await this.dir(["Downloads", "Complete"]), source);
      const sourceData = this.files.get(sourcePath);
      if (sourceData) {
        if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
        this.files.delete(sourcePath);
      }
      return path;
    }
    const src = subfolder
      ? join(await this.dir(["Downloads", "Incomplete", ...subfolder]), source)
      : join(await this.dir(["Downloads", "Complete"]), source);
    const data = this.files.get(src);
    if (!data || data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
    this.files.set(path, Buffer.from(data));
    this.files.delete(src);
    this.large.push({ parts: [...parts], name, path, hash });
    return path;
  }
  async moveFileTo(
    parts: string[],
    name: string,
    sourcePath: string,
    bytes: number,
    hash: string,
  ) {
    if (this.offline) throw Error("VOLUME_OFFLINE");
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("CHECKSUM");
    this.assertPart(name);
    const path = join(await this.dir(parts, true), name);
    const existing = this.files.get(path);
    if (existing) {
      if (existing.length !== bytes || digest(existing) !== hash)
        throw Error("MOVE_TARGET_MISMATCH");
      const sourceData = this.files.get(sourcePath);
      if (sourceData) {
        if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
        this.files.delete(sourcePath);
      }
      return path;
    }
    const data = this.files.get(sourcePath);
    if (!data || data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
    this.files.set(path, Buffer.from(data));
    this.files.delete(sourcePath);
    if (name.endsWith(".cbz"))
      this.published.push({ parts: [...parts], name, path, bytes: Buffer.from(data) });
    else this.large.push({ parts: [...parts], name, path, hash });
    return path;
  }
}

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

type Runtime = {
  db: MemoryDB;
  storage: MemoryStorage;
  state: State;
  pipeline: Pipeline;
  komga: { scans: string[]; polls: number };
  komgaVerified: { filename: string; collection: string }[];
  jellyfin: { refresh: number; items: number };
  inspectCalls: { file: string; tracks: unknown[] }[];
  reads: { calls: number; bytes: number };
};

function runtime(t: test.TestContext, files: Map<string, Buffer>): Runtime {
  const db = new MemoryDB();
  const storage = new MemoryStorage(files);
  const restoreWait = replaceProperty(timersPromises, "setTimeout", () => Promise.resolve());
  t.after(restoreWait);
  const restoreRead = replaceProperty(fspModule, "readFile", (async (
    path: unknown,
    options?: unknown,
  ) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const encoding =
      typeof options === "string" ? options : (options as { encoding?: BufferEncoding })?.encoding;
    return encoding ? data.toString(encoding as BufferEncoding) : Buffer.from(data);
  }) as typeof fspModule.readFile);
  const reads = { calls: 0, bytes: 0 };
  const restoreLstat = replaceProperty(fspModule, "lstat", (async (
    path: unknown,
    options?: unknown,
  ) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    if ((options as { bigint?: boolean } | undefined)?.bigint)
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: BigInt(data.length),
        nlink: 1n,
        dev: 1n,
        ino: 1n,
        birthtimeNs: 1n,
        mtimeNs: 1_000_000_000n,
        ctimeNs: 1_000_000_000n,
      };
    return {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      size: data.length,
      nlink: 1,
      dev: 1,
      ino: 1,
      birthtimeMs: 1,
      mtimeMs: 1,
      ctimeMs: 1,
    };
  }) as typeof fspModule.lstat);
  const restoreStream = replaceProperty(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    reads.calls++;
    reads.bytes += data.length;
    return Readable.from([Buffer.from(data)]);
  });
  const inspectCalls: { file: string; tracks: unknown[] }[] = [];
  const restoreInspect = replaceProperty(videoModule, "inspectVideo", (async (
    file: string,
    tracks: unknown[],
  ) => {
    inspectCalls.push({ file, tracks: structuredClone(tracks) });
    return {
      action: "preserve",
      profile: "none",
      duration: 60,
      width: 1920,
      height: 1080,
      codec: "h264",
      pq: false,
      audio: [{ language: "jpn", codec: "aac", delivery: "no verified Atmos" }],
      embedded: [
        { language: "eng", forced: false, codec: "subrip" },
        { language: "spa", forced: false, codec: "subrip" },
      ],
      subtitles: { ready: tracks.length === 2 },
      mediaInfo: ["AVC", "AAC"],
      mkvTracks: 4,
      ready: tracks.length === 2,
    };
  }) as unknown as typeof videoModule.inspectVideo);

  const komga = { scans: [] as string[], polls: 0 };
  const komgaVerified: { filename: string; collection: string }[] = [];
  const jellyfin = { refresh: 0, items: 0 };
  const publishedBooks = new Map<string, string>();
  const restoreFetch = replaceProperty(globalThis, "fetch", (async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.origin === "http://127.0.0.1:25601") {
      const path = url.pathname.replace(/^\/api\/v1\//, "") + url.search;
      if (method === "GET" && path === "libraries") {
        const libs = await Promise.all(
          ["Comics", "Manga"].map(async (collection) => ({
            root: await storage.dir(["Library", collection]),
            id: `komga-${collection.toLowerCase()}`,
            scanOnStartup: false,
            emptyTrashAfterScan: false,
            scanInterval: "DISABLED",
          })),
        );
        return Response.json(libs);
      }
      if (method === "POST" && path.startsWith("libraries/komga-") && path.includes("/scan")) {
        const collection = path.split("/")[1].slice("komga-".length).toLowerCase();
        const entries = storage.published
          .filter((entry) => entry.parts[1]?.toLowerCase() === collection && entry.name.endsWith(".cbz"))
          .map((entry) => entry.path);
        komga.scans.push(entries.at(-1) ?? "");
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path.startsWith("books?")) {
        komga.polls++;
        const libraryId = url.searchParams.get("library_id");
        const collection = libraryId === "komga-comics" ? "Comics" : "Manga";
        const content = storage.published
          .filter((entry) => entry.parts[1] === collection && entry.name.endsWith(".cbz"))
          .map((entry) => {
            const id = publishedBooks.get(entry.path) ?? `komga-book-${publishedBooks.size + 1}`;
            publishedBooks.set(entry.path, id);
            return {
              id,
              url: entry.path,
              deleted: false,
              media: { status: "READY", pagesCount: 3 },
            };
          });
        return Response.json({ last: true, content });
      }
      throw Error(`unexpected Komga request ${method} ${path}`);
    }
    if (url.origin === "http://127.0.0.1:18096") {
      const path = url.pathname.replace(/^\//, "") + url.search;
      if (method === "GET" && path === "Library/VirtualFolders") {
        const folders = ["Movies", "TV Shows", "Anime Movies", "Anime Shows"];
        const libs = await Promise.all(
          folders.map(async (name) => ({
            Locations: [await storage.dir(["Library", name])],
            LibraryOptions: { EnableRealtimeMonitor: false },
          })),
        );
        return Response.json(libs);
      }
      if (method === "GET" && path === "ScheduledTasks")
        return Response.json([{ Key: "RefreshLibrary", Triggers: [] }]);
      if (method === "POST" && path === "Library/Refresh") {
        jellyfin.refresh++;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path.startsWith("Items?")) {
        jellyfin.items++;
        const items = [...files.entries()]
          .filter(([file]) => file.startsWith(join(storage.root, "Library")) && file.endsWith(".mkv"))
          .map(([file]) => ({
            Path: file,
            Id: `jellyfin-${file.split(/[\\/]/).pop()}`,
          }));
        return Response.json({ Items: items });
      }
      throw Error(`unexpected Jellyfin request ${method} ${path}`);
    }
    throw Error(`unexpected synthetic fetch ${url.href}`);
  }) as typeof fetch);
  const restoreKomgaPassword = process.env.KOMGA_PASSWORD;
  const restoreJellyKey = process.env.JELLY_KEY;
  process.env.KOMGA_PASSWORD = "synthetic-komga-password";
  process.env.JELLY_KEY = "synthetic-jellyfin-key";

  const state = db.asState();
  const queue = {
    add: async () => undefined,
    close: async () => undefined,
  };
  const actualKomga = new Komga(storage as unknown as Storage);
  const library = {
    verify: async (filename: string, collection: string) => {
      komgaVerified.push({ filename, collection });
      return actualKomga.verify(filename, collection);
    },
  };
  const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
    state,
    storage: storage as unknown as Storage,
    library,
    notify: undefined,
    queue,
  });
  t.after(() => {
    if (restoreKomgaPassword === undefined) delete process.env.KOMGA_PASSWORD;
    else process.env.KOMGA_PASSWORD = restoreKomgaPassword;
    if (restoreJellyKey === undefined) delete process.env.JELLY_KEY;
    else process.env.JELLY_KEY = restoreJellyKey;
    restoreFetch();
    restoreInspect();
    restoreStream();
    restoreLstat();
    restoreRead();
  });
  return { db, storage, state, pipeline, komga, komgaVerified, jellyfin, inspectCalls, reads };
}

test("synthetic manga chapters acquire in order, publish through Komga and reject duplicate work", {
  timeout: 30000,
}, async (t) => {
  const files = new Map<string, Buffer>();
  const { db, storage, state, pipeline, komga, komgaVerified } = runtime(t, files);
  const manga: Title = {
    id: "manga-lanterns",
    name: "Lantern Chapters",
    year: 2024,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, manga));
  const feed = new Releases(state);
  await feed.importFeed([
    {
      title: manga.id,
      editions: [
        {
          id: "c1",
          format: "chapter",
          language: "en",
          quality: 80,
          start: 1,
          end: 1,
          released: "2021-01-01",
        },
        {
          id: "c2",
          format: "chapter",
          language: "en",
          quality: 80,
          start: 2,
          end: 2,
          released: "2021-02-01",
        },
        {
          id: "c3",
          format: "chapter",
          language: "en",
          quality: 80,
          start: 3,
          end: 3,
          released: "2021-03-01",
        },
        {
          id: "c4",
          format: "chapter",
          language: "en",
          quality: 80,
          start: 4,
          end: 4,
          released: "2021-04-01",
        },
        {
          id: "c5",
          format: "chapter",
          language: "en",
          quality: 80,
          start: 5,
          end: 5,
          released: "2099-01-01",
        },
        {
          id: "jp1",
          format: "volume",
          volume: 1,
          language: "ja",
          quality: 100,
          start: 1,
          end: 4,
          released: "2020-01-01",
        },
      ],
    },
  ]);
  assert.deepEqual(db.titles.get(manga.id)?.units, [1, 2, 3, 4]);
  assert.equal(db.titles.get(manga.id)?.volumesOnly, false);

  const requests = new Requests(state);
  let mid = 0;
  const ask = (text: string, actor = "local", messageId?: string) =>
    requests.handle(actor, messageId ?? `manga-${++mid}`, text);

  const initial = await ask("Download Lantern Chapters sample");
  assert.match(initial.text, /1–3/);
  const confirmed = await ask("yes");
  const oldRequest = confirmed.request;
  assert.ok(oldRequest);
  assert.deepEqual(db.requests.find((row) => row.id === oldRequest)?.units, [1, 2, 3]);
  assert.deepEqual(
    db.assets.filter((row) => row.title === manga.id).map((row) => [row.unit, row.state]),
    [
      [1, "needs_source"],
      [2, "needs_source"],
      [3, "needs_source"],
    ],
  );
  const duplicate = await ask("Download Lantern Chapters sample");
  assert.match(duplicate.text, /1–3/);
  assert.match((await ask("yes")).text, /Already requested/);
  assert.equal(db.requests.length, 1);
  assert.equal(db.searches.size, 1);
  assert.equal(db.assets.length, 3);

  const grants: Grant[] = [];
  for (const unit of [1, 2, 3]) {
    const book = await generateBook({ ...catalog[1], name: manga.name, year: manga.year }, unit);
    const name = `lantern-c${unit}.cbz`;
    const path = join(storage.root, "Downloads", "Complete", name);
    files.set(path, book);
    grants.push(
      manifest([
        {
          title: manga.id,
          year: manga.year,
          kind: "manga",
          season: 1,
          unit,
          issuer: "Synthetic Scanlation",
          name: `Lantern Chapters c00${unit} (2024) (Digital) (English)`,
          authorized: true,
          bytes: book.length,
          sha256: digest(book),
          via: { type: "local", file: name },
        },
      ])[0],
    );
  }
  const acquisition = new Acquisition(state, storage as unknown as Storage);
  const searches = new Searches(state, acquisition, undefined, async () => grants);
  await searches.run(oldRequest);
  const discoveryKey = [...db.discoveries.values()][0].key;
  assert.equal(db.searches.get(oldRequest)?.phase, "review");
  assert.match((await ask(`/trust ${oldRequest} ${discoveryKey.slice(0, 12)}`)).text, /Trusted/);
  await ask(`/acquire ${oldRequest}`);
  for (let step = 0; step < 6; step++) {
    db.advance(1000);
    await searches.run(oldRequest);
  }
  assert.deepEqual(
    db.assets.filter((row) => row.title === manga.id).map((row) => [row.unit, row.state]),
    [
      [1, "queued"],
      [2, "queued"],
      [3, "queued"],
    ],
  );
  assert.equal(db.sources.length, 3);
  const stepCount = db.steps.size;
  await searches.run(oldRequest);
  assert.equal(db.steps.size, stepCount);

  const ordered = db.assets.filter((row) => row.title === manga.id).sort((a, b) => a.unit - b.unit);
  for (const asset of ordered) {
    await pipeline.process(asset.id);
    const expected = bookPath(manga, asset.unit);
    const assetRow = db.assetById(asset.id);
    assert.ok(assetRow);
    assert.equal(assetRow.state, "available");
    assert.equal(assetRow.filename, join(await storage.dir(expected.parts), expected.name));
    assert.deepEqual(assetRow.report?.pages, 3);
    assert.deepEqual(assetRow.report?.language, "en");
  }
  const publishedManga = storage.published
    .filter((entry) => entry.path.endsWith(".cbz"))
    .map((entry) => entry.path);
  assert.deepEqual(
    publishedManga,
    [1, 2, 3].map((unit) => {
      const path = bookPath(manga, unit);
      return join("virtual", ...path.parts, path.name);
    }),
  );
  assert.deepEqual(
    komgaVerified.map((entry) => entry.filename),
    publishedManga,
  );
  assert.ok(komgaVerified.every((entry) => entry.collection === "Manga"));
  assert.deepEqual(komga.scans, publishedManga);
  assert.ok(komga.polls >= 3);
  const firstRow = db.assetById(ordered[0].id);
  assert.ok(firstRow);
  firstRow.state = "published";
  const publishedBeforeRetry = storage.published.length;
  await pipeline.process(ordered[0].id);
  assert.equal(storage.published.length, publishedBeforeRetry);
  assert.equal(db.assetById(ordered[0].id)?.state, "available");
  assert.equal(komgaVerified.length, 4);
  assert.equal(komgaVerified[3].filename, publishedManga[0]);
  assert.equal(komgaVerified[3].collection, "Manga");
  assert.equal(storage.published.filter((entry) => entry.path.endsWith(".cbz")).length, 3);
  const duplicateProcess = await pipeline.process(ordered[0].id);
  assert.equal(duplicateProcess, undefined);
  assert.equal(storage.published.filter((entry) => entry.path.endsWith(".cbz")).length, 3);

  await pipeline.deliver();
  assert.equal(db.requests.find((row) => row.id === oldRequest)?.notified, true);
  assert.equal(db.notices.get(oldRequest) ?? "", "*Lantern Chapters* #1–3 is ready in Komga. All 3 issues are there.");
  assert.equal(db.searches.get(oldRequest)?.phase, "complete");
  await pipeline.deliver();
  assert.equal(db.notices.size, 1);

  const chapterTwoId = ordered[1].id;
  await recordProgress(state, chapterTwoId, 2, false);
  const reading = await readingList(state, manga.id);
  assert.equal(reading.find((row) => row.unit === 2)?.position, 2);
  assert.equal(reading.filter((row) => row.completed === false).length, 1);
  assert.deepEqual(db.titles.get(manga.id)?.units, [1, 2, 3, 4]);
  assert.deepEqual(
    [1, 2, 3, 4].map((unit) => db.readingOrder.get(`${manga.id}|${unit}`)),
    ["c1", "c2", "c3", "c4"],
  );
});

test("packed manga volume extras retain chapter reading progress and reading order", async (t) => {
  const { db, state } = runtime(t, new Map<string, Buffer>());
  const title: Title = {
    id: "manga-packed",
    name: "Packed Chapters",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, title));
  const feed = new Releases(state);
  await feed.importFeed([
    {
      title: title.id,
      editions: [
        {
          id: "v1",
          format: "volume",
          volume: 1,
          language: "en",
          quality: 90,
          start: 1,
          end: 3,
          released: "2022-01-01",
        },
      ],
    },
  ]);
  const stored = db.titles.get(title.id);
  assert.deepEqual(stored?.units, [1, 2, 3]);
  assert.deepEqual(stored?.firstVolume, [1, 2, 3]);
  assert.equal(stored?.volumesOnly, true);
  const parentId = "00000000-0000-4000-8000-000000000010";
  const child1 = "00000000-0000-4000-8000-000000000011";
  const child3 = "00000000-0000-4000-8000-000000000013";
  const unrelated = "00000000-0000-4000-8000-000000000014";
  const base = {
    title: title.id,
    season: 1,
    attempts: 0,
    retry_at: db.now,
    bytes: 0,
    hash: null,
    filename: "virtual\\Library\\Manga\\Packed Chapters (2023)\\Packed Chapters (2023) v0001.cbz",
    report: { pages: 12, remote: "komga-packed" },
    changed: db.now,
    last_error: null,
  };
  db.assets.push(
    { ...base, id: parentId, unit: 2, state: "available", covered_by: null },
    { ...base, id: child1, unit: 1, state: "available", covered_by: parentId },
    { ...base, id: child3, unit: 3, state: "available", covered_by: parentId },
    { ...base, id: unrelated, unit: 4, state: "available", covered_by: null },
  );
  db.sources.push({
    asset: parentId,
    hash: "f".repeat(64),
    source_name: "packed-v1.cbz",
    size_bytes: "1024",
    evidence: {},
    volume_number: 1,
    edition_id: "v1",
  });
  db.follows.push({
    actor: "local",
    title: title.id,
    season: 1,
    enabled: false,
    requested: [2],
    downloaded: [1, 2, 3],
    watched: [],
    checked: db.now,
  });
  const result = await recordProgress(state, child1, 4, false);
  assert.deepEqual(result, { id: child1, position: 4 });
  await recordProgress(state, child3, 0, true);
  const rows = await readingList(state, title.id);
  assert.equal(rows.length, 3);
  assert.equal(rows.find((row) => row.unit === 1)?.position, 4);
  assert.equal(rows.find((row) => row.unit === 1)?.installed_edition, "v1");
  assert.equal(rows.find((row) => row.unit === 1)?.upgrade_available, false);
  assert.equal(rows.find((row) => row.unit === 3)?.completed, true);
  assert.equal(rows.find((row) => row.unit === 2)?.position, null);
  assert.deepEqual(db.follow("local", title.id, 1)?.watched, [3]);
  await assert.rejects(recordProgress(state, unrelated, 1, false), /NOT_AVAILABLE/);
});

function animeGrant(
  unit: number,
  fixtures: Map<string, { bytes: Buffer; name: string; sidecar: string }>,
): Grant {
  const fixture = fixtures.get(String(unit));
  assert.ok(fixture);
  return manifest([
    {
      title: "anilist:70001",
      year: 2026,
      kind: "anime",
      season: 1,
      unit,
      issuer: "Synthetic Anime BD",
      name: `Starlit Buoy S01E${String(unit).padStart(2, "0")} 1080p BD`,
      authorized: true,
      bytes: fixture.bytes.length,
      sha256: digest(fixture.bytes),
      via: { type: "local", file: fixture.name },
      sidecar: fixture.sidecar,
      quality: 800,
    },
  ])[0];
}

test("synthetic anime season publishes ordered episodes, continues a missing episode and ignores duplicates", {
  timeout: 30000,
}, async (t) => {
  const files = new Map<string, Buffer>();
  const { db, storage, state, pipeline, komga, jellyfin } = runtime(t, files);
  const animeCalls: string[] = [];
  let nextEpisode = 5;
  const fakeHttp: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://graphql.anilist.co");
    const body = JSON.parse(String(init?.body)) as { query: string; variables: { ids?: number[] } };
    if (body.query.includes("media(id_in")) {
      animeCalls.push("episodes");
      assert.deepEqual(body.variables.ids, [70001]);
      return Response.json({
        data: {
          Page: {
            media: [
              {
                id: 70001,
                startDate: { year: 2026 },
                format: "TV",
                status: "RELEASING",
                episodes: 12,
                nextAiringEpisode: { episode: nextEpisode },
              },
            ],
          },
        },
      });
    }
    if (body.query.includes("media(search")) {
      animeCalls.push("search");
      return Response.json({
        data: {
          Page: {
            media: [
              {
                id: 70001,
                title: { romaji: "Starlit Buoy", english: "Starlit Buoy", native: null },
                startDate: { year: 2026 },
                format: "TV",
                status: "RELEASING",
                episodes: 12,
                nextAiringEpisode: { episode: 5 },
                relations: { edges: [{ relationType: "SEQUEL", node: { id: 70002 } }] },
              },
            ],
          },
        },
      });
    }
    throw Error("unexpected AniList query");
  };
  const feed = new Releases(state, fakeHttp);
  const requests = new Requests(state, () => new AnimeMetadata(fakeHttp), feed);
  let mid = 0;
  const ask = (text: string, messageId?: string) =>
    requests.handle("local", messageId ?? `anime-${++mid}`, text);

  const lookup = await ask("/lookup anime Starlit Buoy");
  assert.match(lookup.text, /Starlit Buoy \(2026, anime\) S1 #1–4/);
  const initial = await ask("yes");
  const firstRequest = initial.request;
  assert.ok(firstRequest);
  const titleId = "anilist:70001";
  assert.deepEqual(db.titles.get(titleId)?.seasons, [{ total: 12, released: 4 }]);
  assert.deepEqual(db.titles.get(titleId)?.related, [{ id: "anilist:70002", type: "SEQUEL" }]);
  assert.equal(animeCalls.filter((entry) => entry === "search").length, 1);
  assert.deepEqual(db.requests.find((row) => row.id === firstRequest)?.units, [1, 2, 3, 4]);
  assert.equal(db.searches.size, 1);
  assert.deepEqual(
    db.assets.filter((row) => row.title === titleId).map((row) => [row.unit, row.state]),
    [
      [1, "needs_source"],
      [2, "needs_source"],
      [3, "needs_source"],
      [4, "needs_source"],
    ],
  );

  const repeat = await ask("Download Starlit Buoy episode 2");
  assert.match(repeat.text, /#2/);
  assert.match((await ask("yes")).text, /Already requested/);
  assert.equal(db.requests.length, 1);
  assert.equal(db.searches.size, 1);
  assert.equal(db.assets.length, 4);

  const srt = (language: "en" | "es-419", unit: number) =>
    Buffer.from(
      "1\n00:00:01,000 --> 00:00:20,000\n" +
        (language === "en" ? "Synthetic English line " : "Synthetic Spanish line ") +
        unit +
        "\n\n2\n00:00:21,000 --> 00:00:59,000\n" +
        (language === "en" ? "Synthetic English end " : "Synthetic Spanish end ") +
        unit +
        "\n",
    );
  const episodeFiles = new Map<string, { bytes: Buffer; name: string; sidecar: string }>();
  for (const unit of [1, 2, 3, 4, 5]) {
    const bytes = Buffer.from(`synthetic anime episode ${unit} MKV payload`);
    const en = srt("en", unit);
    const es = srt("es-419", unit);
    const videoName = `anime-e${unit}-${digest(bytes).slice(0, 12)}.mkv`;
    const enName = `anime-e${unit}-en.srt`;
    const esName = `anime-e${unit}-es.srt`;
    const sidecar = `anime-e${unit}-proof.json`;
    files.set(join(storage.root, "Downloads", "Complete", videoName), bytes);
    files.set(join(storage.root, "Downloads", "Complete", enName), en);
    files.set(join(storage.root, "Downloads", "Complete", esName), es);
    files.set(
      join(storage.root, "Downloads", "Complete", sidecar),
      Buffer.from(
        JSON.stringify({
          verifiedFor: digest(bytes),
          tracks: [
            {
              name: enName,
              hash: digest(en),
              language: "en",
              full: true,
              forced: false,
              verifiedDriftMs: 0,
            },
            {
              name: esName,
              hash: digest(es),
              language: "es-419",
              full: true,
              forced: false,
              verifiedDriftMs: 0,
            },
          ],
        }),
      ),
    );
    episodeFiles.set(String(unit), { bytes, name: videoName, sidecar });
  }
  const grants = [1, 2, 3, 4, 5].map((unit) => animeGrant(unit, episodeFiles));
  const acquisition = new Acquisition(state, storage as unknown as Storage);
  const searches = new Searches(state, acquisition, undefined, async () => grants);
  await searches.run(firstRequest);
  const key = [...db.discoveries.values()][0].key;
  assert.equal(db.searches.get(firstRequest)?.phase, "review");
  assert.match((await ask(`/trust ${firstRequest} ${key.slice(0, 12)}`)).text, /Trusted/);
  await ask(`/acquire ${firstRequest}`);
  for (let step = 0; step < 8; step++) {
    db.advance(1000);
    await searches.run(firstRequest);
  }
  assert.deepEqual(
    db.assets.filter((row) => row.title === titleId).map((row) => [row.unit, row.state]),
    [
      [1, "queued"],
      [2, "queued"],
      [3, "queued"],
      [4, "queued"],
    ],
  );
  assert.equal(db.sources.length, 4);
  assert.equal(db.steps.size, 4);

  const sortedAssets = () =>
    db.assets.filter((row) => row.title === titleId).sort((a, b) => a.unit - b.unit);
  for (const asset of sortedAssets()) {
    await pipeline.process(asset.id);
    const row = db.assetById(asset.id);
    const animeTitle = db.titles.get(titleId);
    assert.ok(row);
    assert.ok(animeTitle);
    const path = videoPath(animeTitle, 1, asset.unit);
    const expected = join(await storage.dir(path.parts), `${path.stem}.mkv`);
    assert.equal(row.state, "available");
    assert.equal(row.filename, expected);
    assert.equal(row.report?.remote, `jellyfin-${path.stem}.mkv`);
    assert.equal(row.report?.ready, true);
    assert.deepEqual(row.report?.audio, [
      { language: "jpn", codec: "aac", delivery: "no verified Atmos" },
    ]);
    for (const tag of ["en", "es-419"]) {
      const subtitle = join(await storage.dir(path.parts), `${path.stem}.${tag}.srt`);
      const publishedSubtitle = storage.files.get(subtitle);
      assert.ok(publishedSubtitle);
      assert.equal(digest(publishedSubtitle), digest(srt(tag as "en" | "es-419", asset.unit)));
    }
  }
  assert.equal(jellyfin.refresh, 4);
  await pipeline.deliver();
  assert.equal(db.requests.find((row) => row.id === firstRequest)?.notified, true);
  assert.equal(db.notices.get(firstRequest) ?? "", "*Starlit Buoy* is ready in Jellyfin.");
  assert.equal(db.searches.get(firstRequest)?.phase, "complete");
  await pipeline.deliver();
  assert.equal(db.notices.size, 1);

  const duplicateEpisode = await ask("Download Starlit Buoy episode 2");
  assert.match(duplicateEpisode.text, /#2/);
  assert.match((await ask("yes")).text, /Already requested/);
  assert.equal(db.requests.length, 1);
  assert.equal(db.searches.size, 1);

  const monitorOffer = await ask("continue");
  assert.match(monitorOffer.text, /\+ monitor/);
  assert.match((await ask("yes")).text, /Monitoring enabled/);
  const follow = db.follow("local", titleId, 1);
  assert.equal(follow?.enabled, true);
  assert.deepEqual(follow?.requested, [1, 2, 3, 4]);
  assert.equal(db.requests.length, 1);
  assert.equal(db.searches.size, 1);

  nextEpisode = 6;
  const callsBefore = animeCalls.filter((entry) => entry === "episodes").length;
  await feed.checkAnime();
  assert.equal(animeCalls.filter((entry) => entry === "episodes").length, callsBefore + 1);
  assert.deepEqual(db.titles.get(titleId)?.seasons, [{ total: 12, released: 5 }]);
  await feed.checkAnime();
  assert.equal(animeCalls.filter((entry) => entry === "episodes").length, callsBefore + 1);

  db.advance(2 * 3600000);
  assert.equal(await requests.reconcile(), 1);
  assert.equal(db.requests.length, 2);
  const secondRequest = db.requests[1].id;
  assert.deepEqual(db.requests[1].units, [5]);
  assert.equal(db.asset(titleId, 1, 5)?.state, "needs_source");
  assert.equal(db.sources.length, 4);
  assert.equal(db.notices.size, 1);
  assert.equal(await requests.reconcile(), 0);
  db.advance(2 * 3600000);
  await requests.reconcile();
  assert.equal(db.requests.length, 2);
  assert.equal(db.searches.size, 2);
  assert.deepEqual(
    db.assets
      .filter((row) => row.title === titleId)
      .map((row) => [row.unit, row.state])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [1, "available"],
      [2, "available"],
      [3, "available"],
      [4, "available"],
      [5, "needs_source"],
    ],
  );
  assert.deepEqual(follow?.requested, [1, 2, 3, 4, 5]);

  await ask(`/acquire ${secondRequest}`);
  for (let step = 0; step < 4; step++) {
    db.advance(1000);
    await searches.run(secondRequest);
  }
  assert.equal(db.asset(titleId, 1, 5)?.state, "queued");
  assert.equal(db.sources.length, 5);
  assert.equal(db.steps.size, 5);
  const fifth = db.asset(titleId, 1, 5);
  const fifthTitle = db.titles.get(titleId);
  assert.ok(fifth);
  assert.ok(fifthTitle);
  await pipeline.process(fifth.id);
  const fifthRow = db.assetById(fifth.id);
  assert.ok(fifthRow);
  const fifthPath = videoPath(fifthTitle, 1, 5);
  assert.equal(fifthRow.state, "available");
  assert.equal(fifthRow.filename, join(await storage.dir(fifthPath.parts), `${fifthPath.stem}.mkv`));
  assert.equal(fifthRow.filename?.endsWith("S01E05.mkv"), true);
  assert.equal(jellyfin.refresh, 5);
  await pipeline.deliver();
  assert.equal(db.notices.size, 2);
  assert.equal(db.notices.get(secondRequest) ?? "", "*Starlit Buoy* is ready in Jellyfin.");
  assert.equal(db.searches.get(secondRequest)?.phase, "complete");
  assert.equal(db.requests.find((row) => row.id === firstRequest)?.notified, true);
  await pipeline.process(fifth.id);
  assert.equal(storage.large.filter((entry) => entry.name.endsWith(".mkv")).length, 5);
  const publishedVideos = storage.large
    .filter((entry) => entry.name.endsWith(".mkv"))
    .map((entry) => entry.path);
  assert.deepEqual(
    publishedVideos,
    [1, 2, 3, 4, 5].map((unit) => {
      assert.ok(fifthTitle);
      const path = videoPath(fifthTitle, 1, unit);
      return join("virtual", ...path.parts, `${path.stem}.mkv`);
    }),
  );
  assert.ok(publishedVideos.every((path) => path.includes(join("Library", "Anime Shows"))));
  assert.equal(komga.scans.length, 0);
});

test("partial manga readiness notifies new readable coverage once, lists gaps and never completes early", async (t) => {
  const { db, storage, state, pipeline } = runtime(t, new Map<string, Buffer>());
  const manga: Title = {
    id: "manga-partial",
    name: "Partial Lanterns",
    year: 2024,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, manga));
  const requestId = "00000000-0000-4000-8000-000000000101";
  db.requests.push({
    id: requestId,
    actor: "telegram:reader",
    title: manga.id,
    season: 1,
    units: [1, 2, 3],
    created: db.now,
    notified: false,
    next_notice: db.now,
    notice_attempts: 0,
  });
  const addAsset = (unit: number, assetState: string) => {
    const id = crypto.randomUUID();
    const hash = digest(Buffer.from(`partial:${unit}`));
    db.assets.push({
      id,
      title: manga.id,
      season: 1,
      unit,
      state: assetState,
      attempts: 0,
      retry_at: db.now,
      bytes: 0,
      hash: assetState === "available" ? hash : null,
      filename: null,
      report: null,
      changed: db.now,
      last_error: null,
      covered_by: null,
    });
    if (assetState === "available")
      db.sources.push({
        asset: id,
        hash,
        source_name: "t",
        size_bytes: "1",
        evidence: {},
        volume_number: null,
        edition_id: null,
      });
  };
  addAsset(1, "available");
  addAsset(2, "needs_source");
  addAsset(3, "needs_source");
  const sent: { actor: string; text: string; id: string }[] = [];
  const notify: Notify = async (actor, text, id) => {
    sent.push({ actor, text, id });
  };
  (pipeline as unknown as { notify?: Notify }).notify = notify;

  await pipeline.deliver();
  assert.equal(sent.length, 0, "Telegram notices are queued in the durable outbox");
  const outbox = () => [...db.outbox.values()];
  assert.equal(outbox().length, 1);
  assert.equal(outbox()[0].actor, "telegram:reader");
  assert.equal(
    outbox()[0].body,
    "Partial Lanterns (2024) partially available · new 1 · readable 1 · gaps 2, 3",
  );
  assert.equal(db.requests[0].notified, false);
  assert.equal(db.searches.get(requestId)?.phase, undefined);
  assert.ok(db.events.some((event) => event.trace === requestId && event.code === "PARTIAL_NOTIFIED:1"));

  await pipeline.deliver();
  await pipeline.deliver();
  assert.equal(outbox().length, 1);

  const restarted = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
    state,
    storage: storage as unknown as Storage,
    library: pipeline.library,
    notify,
    queue: pipeline.queue,
  });
  await restarted.deliver();
  assert.equal(outbox().length, 1);

  const second = db.asset(manga.id, 1, 2);
  assert.ok(second);
  second.state = "available";
  second.hash = digest(Buffer.from("partial:2"));
  db.sources.push({
    asset: second.id,
    hash: second.hash,
    source_name: "t",
    size_bytes: "1",
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  await restarted.deliver();
  assert.equal(outbox().length, 2);
  assert.equal(
    outbox()[1].body,
    "Partial Lanterns (2024) partially available · new 2 · readable 1, 2 · gaps 3",
  );
  assert.equal(db.requests[0].notified, false);
  await restarted.deliver();
  assert.equal(outbox().length, 2);

  const third = db.asset(manga.id, 1, 3);
  assert.ok(third);
  third.state = "available";
  third.hash = digest(Buffer.from("partial:3"));
  db.sources.push({
    asset: third.id,
    hash: third.hash,
    source_name: "t",
    size_bytes: "1",
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  await pipeline.deliver();
  assert.equal(outbox().length, 2);
  assert.equal(db.requests[0].notified, true);
});

test("deliver skips unconfigured Telegram without losing notices and verifies outside transactions", async (t) => {
  const { db, storage, state, pipeline } = runtime(t, new Map<string, Buffer>());
  const manga: Title = {
    id: "manga-notify",
    name: "Notify Lanterns",
    year: 2024,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, manga));
  const requestId = "00000000-0000-4000-8000-000000000102";
  db.requests.push({
    id: requestId,
    actor: "telegram:reader",
    title: manga.id,
    season: 1,
    units: [1],
    created: db.now,
    notified: false,
    next_notice: db.now,
    notice_attempts: 0,
  });
  const notifyAsset = crypto.randomUUID();
  const notifyHash = digest(Buffer.from("notify:1"));
  db.assets.push({
    id: notifyAsset,
    title: manga.id,
    season: 1,
    unit: 1,
    state: "available",
    attempts: 0,
    retry_at: db.now,
    bytes: 0,
    hash: notifyHash,
    filename: null,
    report: null,
    changed: db.now,
    last_error: null,
    covered_by: null,
  });
  db.sources.push({
    asset: notifyAsset,
    hash: notifyHash,
    source_name: "t",
    size_bytes: "1",
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  let verifyCalls = 0;
  let inTx = 0;
  const originalTx = state.tx.bind(state);
  state.tx = async <T>(fn: (db: PoolClient) => Promise<T>): Promise<T> => {
    inTx++;
    try {
      return await originalTx(fn);
    } finally {
      inTx--;
    }
  };
  const originalVerify = storage.verify.bind(storage);
  storage.verify = async () => {
    assert.equal(inTx, 0, "verification must run outside a transaction");
    verifyCalls++;
    return originalVerify();
  };

  await pipeline.deliver("all");
  assert.equal(verifyCalls, 0, "no token skips Telegram verification");
  assert.equal(db.outbox.size, 0);
  assert.equal(db.requests[0].notified, false);

  (pipeline as unknown as { notify?: Notify }).notify = async () => {
    throw Error("DIRECT_SEND");
  };
  await pipeline.deliver("all");
  assert.equal(verifyCalls, 1);
  assert.equal(db.outbox.size, 0);
  assert.equal(db.requests[0].notified, true);
  await pipeline.deliver("all");
  assert.equal(verifyCalls, 1, "queued notice is not re-verified");
  assert.equal(db.outbox.size, 0);
});

test("deliver requires verified evidence and no active work before completing", async (t) => {
  const { db, state, pipeline } = runtime(t, new Map<string, Buffer>());
  const title = async (id: string, kind: Title["kind"]) => {
    const value: Title = { id, name: id, year: 2024, kind, aliases: [] };
    await state.tx((client) => state.put(client, value));
    return value;
  };
  const request = (id: string, value: Title, units: number[]) =>
    db.requests.push({
      id,
      actor: "local",
      title: value.id,
      season: 1,
      units,
      created: db.now,
      notified: false,
      next_notice: db.now,
      notice_attempts: 0,
    });
  const asset = (id: string, value: Title, unit: number, hash: string | null, covered = null as string | null) =>
    db.assets.push({
      id,
      title: value.id,
      season: 1,
      unit,
      state: "available",
      attempts: 0,
      retry_at: db.now,
      bytes: 0,
      hash,
      filename: null,
      report: null,
      changed: db.now,
      last_error: null,
      covered_by: covered,
    });
  const source = (id: string, hash: string) =>
    db.sources.push({
      asset: id,
      hash,
      source_name: "t",
      size_bytes: "1",
      evidence: {},
      volume_number: null,
      edition_id: null,
    });
  const comic = await title("comic-unverified", "comic");
  const manga = await title("manga-unverified", "manga");
  const stepTitle = await title("manga-step-unverified", "manga");
  const postTitle = await title("manga-post-unverified", "manga");
  const coveredTitle = await title("comic-covered-unverified", "comic");
  const comicReq = crypto.randomUUID();
  const noHashReq = crypto.randomUUID();
  const coveredReq = crypto.randomUUID();
  const stepReq = crypto.randomUUID();
  const postReq = crypto.randomUUID();
  request(comicReq, comic, [1]);
  asset(crypto.randomUUID(), comic, 1, "a".repeat(64));
  request(noHashReq, manga, [1]);
  asset(crypto.randomUUID(), manga, 1, null);
  request(coveredReq, coveredTitle, [2]);
  const parent = crypto.randomUUID();
  asset(parent, coveredTitle, 1, "b".repeat(64));
  asset(crypto.randomUUID(), coveredTitle, 2, null, parent);
  request(stepReq, stepTitle, [1]);
  const stepAsset = crypto.randomUUID();
  asset(stepAsset, stepTitle, 1, "c".repeat(64));
  source(stepAsset, "c".repeat(64));
  db.steps.set(stepAsset, {
    asset: stepAsset,
    request: stepReq,
    key: "k",
    state: "downloading",
    progress: 0,
    changed: db.now,
    error: null,
    revision: 0,
    failures: 0,
    progress_at: db.now,
  });
  request(postReq, postTitle, [1]);
  const postAsset = crypto.randomUUID();
  asset(postAsset, postTitle, 1, "d".repeat(64));
  source(postAsset, "d".repeat(64));
  db.postTransfers.push({ request: postReq, state: "working" });
  await pipeline.deliver();
  assert.equal(db.notices.size, 0);
  assert.ok(db.requests.every((row) => !row.notified));
  db.steps.get(stepAsset)!.state = "bound";
  db.postTransfers[0].state = "handed";
  source(db.assets.find((row) => row.title === comic.id)!.id, "a".repeat(64));
  source(parent, "b".repeat(64));
  await pipeline.deliver();
  assert.equal(db.notices.size, 4);
  assert.equal(db.requests.find((row) => row.id === noHashReq)?.notified, false);
  await pipeline.deliver();
  assert.equal(db.notices.size, 4);
});

test("deliver completes verified film, TV, anime, comic, manga and covered searches once", async (t) => {
  const files = new Map<string, Buffer>();
  const { db, storage, state, pipeline } = runtime(t, files);
  const title = async (id: string, kind: Title["kind"]) => {
    const value: Title = { id, name: id, year: 2024, kind, aliases: [] };
    await state.tx((client) => state.put(client, value));
    return value;
  };
  const add = async (value: Title, unit: number, kind: "video" | "book", requested = true) => {
    const id = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    let hash: string;
    let filename: string | null = null;
    let evidence: Record<string, unknown> = {};
    if (kind === "video") {
      const path = videoPath(value, 1, unit);
      const dir = await storage.dir(path.parts);
      filename = join(dir, `${path.stem}.mkv`);
      hash = digest(Buffer.from(`video:${value.id}:${unit}`));
      const srt = Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nVerified\n");
      files.set(join(dir, `${path.stem}.en.srt`), srt);
      evidence = {
        verifiedFor: hash,
        tracks: [
          {
            name: "en.srt",
            hash: digest(srt),
            language: "en",
            full: true,
            forced: false,
            verifiedDriftMs: 0,
          },
        ],
      };
    } else {
      hash = digest(Buffer.from(`book:${value.id}:${unit}`));
    }
    db.assets.push({
      id,
      title: value.id,
      season: 1,
      unit,
      state: "available",
      attempts: 0,
      retry_at: db.now,
      bytes: 0,
      hash,
      filename,
      report: null,
      changed: new Date("2020-01-01T00:00:00.000Z"),
      last_error: null,
      covered_by: null,
    });
    db.sources.push({
      asset: id,
      hash,
      source_name: "verified",
      size_bytes: "1",
      evidence,
      volume_number: null,
      edition_id: null,
    });
    if (requested)
      db.requests.push({
        id: requestId,
        actor: "local",
        title: value.id,
        season: 1,
        units: [unit],
        created: db.now,
        notified: false,
        next_notice: db.now,
        notice_attempts: 0,
      });
    return { id, requestId, hash };
  };
  const film = await title("film-verified", "movie");
  const tv = await title("tv-verified", "tv");
  const anime = await title("anime-verified", "anime");
  const comic = await title("comic-verified", "comic");
  const manga = await title("manga-verified", "manga");
  const collection = await title("covered-verified", "comic");
  const filmAdded = await add(film, 1, "video");
  db.searchAlerts.push({
    id: 1,
    request: filmAdded.requestId,
    body: filmAdded.requestId.slice(0, 8) + " · Library verified",
  });
  await add(tv, 1, "video");
  await add(anime, 1, "video");
  await add(comic, 1, "book");
  await add(manga, 1, "book");
  const parent = await add(collection, 1, "book", false);
  const childId = crypto.randomUUID();
  const childReq = crypto.randomUUID();
  db.assets.push({
    id: childId,
    title: collection.id,
    season: 1,
    unit: 2,
    state: "available",
    attempts: 0,
    retry_at: db.now,
    bytes: 0,
    hash: null,
    filename: null,
    report: null,
    changed: db.now,
    last_error: null,
    covered_by: parent.id,
  });
  db.requests.push({
    id: childReq,
    actor: "local",
    title: collection.id,
    season: 1,
    units: [2],
    created: db.now,
    notified: false,
    next_notice: db.now,
    notice_attempts: 0,
  });
  await pipeline.deliver();
  assert.equal(db.notices.size, 6);
  assert.ok(db.requests.every((row) => row.notified));
  assert.match(db.notices.get(childReq) ?? "", /ready/);
  assert.equal(db.notices.get(filmAdded.requestId) ?? "", "*film-verified* is ready in Jellyfin.");
  assert.ok(db.searchAlerts[0]?.sent, "old pending COMPLETE alert is suppressed");
  await pipeline.deliver();
  assert.equal(db.notices.size, 6);
});

test("temporary library scan failures keep retrying instead of holding", { timeout: 30000 }, async (t) => {
  const files = new Map<string, Buffer>();
  const { db, state, storage, pipeline } = runtime(t, files);
  const title: Title = {
    id: "manga-temporary-scan",
    name: "Temporary Scan",
    year: 2024,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, title));
  const book = await generateBook(
    { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
    1,
  );
  const name = "temporary-scan-c001.cbz";
  files.set(join(storage.root, "Downloads", "Complete", name), book);
  const id = "00000000-0000-4000-8000-000000000099";
  db.assets.push({
    id,
    title: title.id,
    season: 1,
    unit: 1,
    state: "queued",
    attempts: 0,
    retry_at: db.now,
    bytes: 0,
    hash: null,
    filename: null,
    report: null,
    changed: db.now,
    last_error: null,
    covered_by: null,
  });
  db.sources.push({
    asset: id,
    hash: digest(book),
    source_name: name,
    size_bytes: String(book.length),
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  pipeline.library.verify = async () => {
    throw Error("SCAN_PENDING");
  };
  for (let i = 0; i < 4; i++) {
    const asset = db.assetById(id);
    assert.ok(asset);
    asset.state = "queued";
    asset.retry_at = db.now;
    await assert.rejects(pipeline.process(id), /SCAN_PENDING/);
  }
  const asset = db.assetById(id);
  assert.ok(asset);
  assert.equal(asset.last_error, "SCAN_PENDING");
  assert.equal(asset.state, "retry");
});

test("temporary library failures use growing capped durable delays, survive restart and do not rehash published files", { timeout: 30000 }, async (t) => {
  const files = new Map<string, Buffer>();
  const { db, state, storage, pipeline, reads } = runtime(t, files);
  const title: Title = {
    id: "manga-temporary-retry",
    name: "Temporary Retry",
    year: 2024,
    kind: "manga",
    aliases: [],
  };
  await state.tx((client) => state.put(client, title));
  const book = await generateBook(
    { ...catalog[1], id: "demo-manga", name: title.name, year: title.year, generated: true },
    1,
  );
  const path = bookPath(title, 1);
  const filename = join(storage.root, ...path.parts, path.name);
  files.set(filename, book);
  const id = "00000000-0000-4000-8000-000000000098";
  const hash = digest(book);
  db.assets.push({
    id,
    title: title.id,
    season: 1,
    unit: 1,
    state: "published",
    attempts: 0,
    retry_at: db.now,
    bytes: book.length,
    hash,
    filename,
    report: { pages: 1, language: "en" },
    changed: db.now,
    last_error: null,
    covered_by: null,
  });
  db.sources.push({
    asset: id,
    hash,
    source_name: "temporary-retry-c001.cbz",
    size_bytes: String(book.length),
    evidence: {},
    volume_number: null,
    edition_id: null,
  });
  pipeline.library.verify = async () => {
    throw Error("SCAN_PENDING");
  };
  const delays = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 640_000];
  for (let i = 0; i < delays.length; i++) {
    await assert.rejects(pipeline.process(id), /SCAN_PENDING/);
    const asset = db.assetById(id);
    assert.ok(asset);
    assert.equal(asset.state, "retry");
    assert.equal(asset.last_error, "SCAN_PENDING");
    assert.equal(asset.attempts, i + 1);
    assert.equal(asset.retry_at.getTime() - db.now.getTime(), delays[i]);
    assert.equal(reads.calls, 1, "published file is hashed once and reused");
    if (i < delays.length - 1) db.advance(delays[i]);
  }
  const restarted = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
    state,
    storage: storage as unknown as Storage,
    library: pipeline.library,
    notify: undefined,
    queue: pipeline.queue,
  });
  const before = { ...db.assetById(id)! };
  await restarted.process(id);
  assert.equal(db.assetById(id)!.attempts, before.attempts, "not due before durable retry time");
  db.advance(640_000);
  await assert.rejects(restarted.process(id), /SCAN_PENDING/);
  const after = db.assetById(id)!;
  assert.equal(after.attempts, before.attempts + 1);
  assert.equal(after.retry_at.getTime() - db.now.getTime(), 640_000);
  assert.equal(reads.calls, 1, "restart still reuses the verified hash");
});
