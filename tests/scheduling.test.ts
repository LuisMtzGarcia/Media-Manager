import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { catalog, type Title } from "../packages/core/catalog";
import { scheduleUnits } from "../packages/core/releases";
import { Searches } from "../packages/core/search";
import type { State } from "../packages/core/state";

const title = catalog.find((entry) => entry.id === "absolute") as Title;

class ScheduleDb {
  follows = new Map<string, { requested: number[]; enabled: boolean }>();
  requests: { id: string; actor: string; title: string; season: number; units: number[] }[] = [];
  assets = new Map<string, { unit: number; state: string }>();
  searches = new Map<string, { request: string; enabled: boolean }>();
  events: { trace: string; code: string }[] = [];
  queries: string[] = [];
  private nextRequest = 0;

  private ok(rows: unknown[] = [], rowCount = rows.length) {
    return { rows, rowCount };
  }

  private key(params: unknown[]) {
    return [String(params[0]), String(params[1]), Number(params[2])].join("|");
  }

  async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    this.queries.push(sql);
    const lower = sql.toLowerCase();
    if (lower.startsWith("insert into follows(actor,title,season) values($1,$2,$3) on conflict do nothing")) {
      if (!this.follows.has(this.key(params)))
        this.follows.set(this.key(params), { requested: [], enabled: false });
      return this.ok([], 1);
    }
    if (
      lower.startsWith(
        "select requested from follows where actor=$1 and title=$2 and season=$3 for update",
      )
    ) {
      const follow = this.follows.get(this.key(params));
      if (!follow) return this.ok([], 0);
      return this.ok([{ requested: [...follow.requested] }], 1);
    }
    if (
      lower.startsWith(
        "update follows set requested=requested||$4::int[],enabled=enabled or $5,checked=now()",
      )
    ) {
      const follow = this.follows.get(this.key(params));
      if (!follow) return this.ok([], 0);
      follow.requested.push(...(params[3] as number[]));
      follow.enabled = follow.enabled || Boolean(params[4]);
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into requests(actor,title,season,units) values($1,$2,$3,$4)")) {
      const id = "request-" + ++this.nextRequest;
      this.requests.push({
        id,
        actor: String(params[0]),
        title: String(params[1]),
        season: Number(params[2]),
        units: [...(params[3] as number[])],
      });
      return this.ok([{ id }], 1);
    }
    if (
      lower.startsWith(
        "insert into assets(title,season,unit,state) select $1,$2,n,$4 from unnest($3::int[]) n on conflict do nothing",
      )
    ) {
      const [id, season, units, state] = [
        String(params[0]),
        Number(params[1]),
        params[2] as number[],
        String(params[3]),
      ];
      let count = 0;
      for (const unit of units) {
        const assetKey = [id, season, unit].join("|");
        if (this.assets.has(assetKey)) continue;
        this.assets.set(assetKey, { unit, state });
        count++;
      }
      return this.ok([], count);
    }
    if (
      lower.startsWith("select unit,state") &&
      lower.includes("from assets where title=$1 and season=$2 and unit=any($3::int[])")
    ) {
      const [id, season, units] = [
        String(params[0]),
        Number(params[1]),
        params[2] as number[],
      ];
      const rows = units
        .map((unit) => this.assets.get([id, season, unit].join("|")))
        .filter((row): row is { unit: number; state: string } => !!row)
        .map((row) => ({ unit: row.unit, state: row.state, last_error: null }))
        .sort((a, b) => a.unit - b.unit);
      return this.ok(rows);
    }
    if (lower.startsWith("update follows set downloaded=array(select distinct unnest(downloaded||$4::int[]))")) {
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into searches(request) values($1)")) {
      const request = String(params[0]);
      if (!this.searches.has(request)) this.searches.set(request, { request, enabled: false });
      return this.ok([], 1);
    }
    if (lower.startsWith("update searches set enabled=true where request=$1")) {
      const search = this.searches.get(String(params[0]));
      if (!search) return this.ok([], 0);
      search.enabled = true;
      return this.ok([], 1);
    }
    if (lower.startsWith("insert into events(trace,code) values($1,'confirmed')")) {
      this.events.push({ trace: String(params[0]), code: "CONFIRMED" });
      return this.ok([], 1);
    }
    throw Error("unexpected scheduling sql: " + sql);
  }
}

for (const state of ["held", "prestaged"]) {
  test(`scheduleUnits reports an existing ${state} asset without creating a search`, async () => {
    const db = new ScheduleDb();
    db.assets.set("absolute|1|1", { unit: 1, state });
    const result = await scheduleUnits(
      db as unknown as PoolClient,
      title,
      "local",
      1,
      [1],
      true,
      false,
    );
    assert.equal(result.discover, false);
    assert.equal(result.status, "needs_source");
    assert.deepEqual(result.units, [1]);
    assert.deepEqual(result.assets, [{ unit: 1, state, last_error: null }]);
    assert.equal(db.searches.size, 0);
    assert.deepEqual(db.events, [{ trace: result.request, code: "CONFIRMED" }]);
  });
}

for (const state of ["queued", "running", "retry", "published", "covered"]) {
  test(`scheduleUnits reports an existing ${state} asset without creating a search`, async () => {
    const db = new ScheduleDb();
    db.assets.set("absolute|1|1", { unit: 1, state });
    const result = await scheduleUnits(
      db as unknown as PoolClient,
      title,
      "local",
      1,
      [1],
      true,
      false,
    );
    assert.equal(result.discover, false);
    assert.deepEqual(result.assets, [{ unit: 1, state, last_error: null }]);
    assert.equal(db.searches.size, 0);
  });
}

test("scheduleUnits creates a search for needs_source and mixed available/needs_source units", async () => {
  const db = new ScheduleDb();
  db.assets.set("absolute|1|1", { unit: 1, state: "available" });
  db.assets.set("absolute|1|2", { unit: 2, state: "needs_source" });
  const result = await scheduleUnits(
    db as unknown as PoolClient,
    title,
    "local",
    1,
    [1, 2],
    true,
    false,
  );
  assert.equal(result.discover, true);
  assert.deepEqual(result.available, [1]);
  assert.deepEqual(result.assets, [
    { unit: 1, state: "available", last_error: null },
    { unit: 2, state: "needs_source", last_error: null },
  ]);
  assert.equal(db.searches.size, 1);
  assert.equal(db.searches.get(result.request as string)?.enabled, false);
});

test("scheduleUnits creates a search for a newly inserted needs_source asset", async () => {
  const db = new ScheduleDb();
  const result = await scheduleUnits(
    db as unknown as PoolClient,
    title,
    "local",
    1,
    [1],
    true,
    true,
  );
  assert.equal(result.discover, true);
  assert.equal(db.searches.size, 1);
  assert.equal(db.searches.get(result.request as string)?.enabled, true);
});

test("scheduleUnits asset queries order units explicitly", async () => {
  const db = new ScheduleDb();
  await scheduleUnits(db as unknown as PoolClient, title, "local", 1, [1], true, false);
  db.follows.set("absolute|1|1", { requested: [1], enabled: false });
  await scheduleUnits(db as unknown as PoolClient, title, "local", 1, [1], true, false);
  const assetQueries = db.queries.filter((sql) =>
    sql.toLowerCase().startsWith("select unit,state"),
  );
  assert.equal(assetQueries.length, 2);
  for (const sql of assetQueries) assert.match(sql, /order by unit\b/i);
});

test("scheduleUnits keeps available assets out of discovery and never enables acquisition", async () => {
  const db = new ScheduleDb();
  db.assets.set("absolute|1|1", { unit: 1, state: "available" });
  const result = await scheduleUnits(
    db as unknown as PoolClient,
    title,
    "local",
    1,
    [1],
    true,
    false,
  );
  assert.equal(result.discover, false);
  assert.deepEqual(result.available, [1]);
  assert.equal(db.searches.size, 0);
});

class DueState {
  searches: { request: string; phase: string; due: Date; expires: Date }[] = [];
  steps: { request: string; state: string }[] = [];
  async query(sqlText: string, _params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const lower = sql.toLowerCase();
    if (!lower.startsWith("select request from searches where phase in")) {
      throw Error("unexpected due sql: " + sql);
    }
    const now = Date.now();
    const active = new Set(["preparing", "predownloading", "prestaged", "prestop"]);
    const excludesStaging = lower.includes("acquisition_steps");
    const limit = Number(sql.match(/limit (\d+)/i)?.[1] ?? 20);
    const rows = this.searches
      .filter(
        (row) =>
          ["waiting", "searching", "transferring", "review"].includes(row.phase) &&
          (row.due.getTime() <= now || row.expires.getTime() <= now),
      )
      .filter(
        (row) =>
          !excludesStaging ||
          !this.steps.some((step) => step.request === row.request && active.has(step.state)),
      )
      .sort((a, b) => a.due.getTime() - b.due.getTime())
      .slice(0, limit)
      .map((row) => ({ request: row.request }));
    return { rows, rowCount: rows.length };
  }
}

test("due selection is not starved by twenty stage-gated searches ahead of plain work", async () => {
  const memory = new DueState();
  const now = Date.now();
  const active = ["preparing", "predownloading", "prestaged", "prestop"];
  for (let i = 0; i < 20; i++) {
    const request = "stage-" + i;
    memory.searches.push({
      request,
      phase: "waiting",
      due: new Date(now - 60000 + i),
      expires: new Date(now + 86400000),
    });
    memory.steps.push({ request, state: active[i % active.length] as string });
  }
  memory.searches.push({
    request: "plain",
    phase: "waiting",
    due: new Date(now - 1000),
    expires: new Date(now + 86400000),
  });
  const searches = new Searches(
    { pool: memory } as unknown as State,
    {
      transfer: async () => {
        throw Error("not used");
      },
      stop: async () => {},
    },
  );
  const due = await searches.due();
  assert.deepEqual(
    due.map((row) => row.request),
    ["plain"],
  );
});

test("run defers due when another worker holds the search lock", async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const state = {
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.toLowerCase().startsWith("select pg_try_advisory_lock"))
            return { rows: [{ ok: false }], rowCount: 1 };
          throw Error("unexpected lock sql: " + sql);
        },
        release: () => {},
      }),
    },
  };
  const searches = new Searches(state as unknown as State, {
    transfer: async () => {
      throw Error("not used");
    },
    stop: async () => {},
  });
  await searches.run("locked-request");
  assert.ok(
    calls.some(
      (call) =>
        call.sql.toLowerCase().startsWith("update searches set due") &&
        call.params[0] === "locked-request",
    ),
    "lock-skipped search must advance its due so it cannot starve the batch",
  );
});
