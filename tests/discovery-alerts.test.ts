import assert from "node:assert/strict";
import test from "node:test";
import { Discovery } from "../packages/core/discovery";
import type { State } from "../packages/core/state";

type HealthRow = { failures: number; pausedUntil: number | null; lastError?: string };

function fakeState() {
  const health = new Map<string, HealthRow>();
  const alerts: { request: string; body: string }[] = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("select pg_advisory_xact_lock")) return { rowCount: 1, rows: [{}] };
    if (q.startsWith("select failures, paused_until")) {
      const row = health.get(String(params[0]));
      if (!row) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [
          {
            failures: row.failures,
            paused_until: row.pausedUntil ? new Date(row.pausedUntil) : null,
            paused: row.pausedUntil !== null && row.pausedUntil > Date.now(),
          },
        ],
      };
    }
    if (q.startsWith("insert into discovery_health(provider,last_error")) {
      const provider = String(params[0]);
      const code = String(params[1]);
      const increment = Number(params[2]);
      const retry = Number(params[3]);
      const previous = health.get(provider);
      const failures = (previous?.failures ?? 0) + increment;
      let pausedUntil: number | null = null;
      if (retry > 0) pausedUntil = Date.now() + retry * 1000;
      else if (failures >= 3) pausedUntil = Date.now() + 3600 * 1000;
      health.set(provider, { failures, pausedUntil, lastError: code });
      return {
        rowCount: 1,
        rows: [
          {
            failures,
            paused_until: pausedUntil ? new Date(pausedUntil) : null,
            paused: pausedUntil !== null && pausedUntil > Date.now(),
          },
        ],
      };
    }
    if (q.startsWith("insert into search_alerts")) {
      alerts.push({ request: String(params[0]), body: String(params[1]) });
      return { rowCount: 1, rows: [] };
    }
    throw Error("UNEXPECTED_SQL " + q);
  };
  let queue = Promise.resolve();
  const tx = async <T>(fn: (db: { query: typeof handle }) => Promise<T>) => {
    const run = queue.then(() => fn({ query: handle }));
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    state: { pool: { query: handle }, tx } as unknown as State,
    health,
    alerts,
    handle,
  };
}

function failureRecorder(state: State) {
  const discovery = new Discovery(state, (async () => {
    throw Error("UNEXPECTED_HTTP");
  }) as typeof fetch);
  return (
    request: string | { comicIntake: number },
    code = "LAYOUT_CHANGED",
    retry = 0,
  ) =>
    (
      discovery as unknown as {
        recordFailure: (
          provider: string,
          request: string | { comicIntake: number },
          code: string,
          retry: number,
        ) => Promise<void>;
      }
    ).recordFailure("getcomics-rss", request, code, retry);
}

test("LAYOUT_CHANGED alerts once per new pause for the causing request", async () => {
  const mock = fakeState();
  const fail = failureRecorder(mock.state);
  await fail("request-a");
  await fail("request-a");
  assert.equal(mock.alerts.length, 0);
  await fail("request-b");
  assert.equal(mock.alerts.length, 1);
  assert.equal(mock.alerts[0]?.request, "request-b");
  await fail("request-c");
  assert.equal(mock.alerts.length, 1);
  const row = mock.health.get("getcomics-rss");
  assert.ok(row);
  row.pausedUntil = Date.now() - 1000;
  await fail("request-d");
  assert.equal(mock.alerts.length, 2);
  assert.equal(mock.alerts[1]?.request, "request-d");
  await fail("request-e");
  assert.equal(mock.alerts.length, 2);
});

test("LAYOUT_CHANGED does not alert while another pause is still active", async () => {
  const mock = fakeState();
  mock.health.set("getcomics-rss", {
    failures: 2,
    pausedUntil: Date.now() + 3600_000,
    lastError: "RATE_LIMIT",
  });
  const fail = failureRecorder(mock.state);
  await fail("request-a");
  assert.equal(mock.alerts.length, 0);
});

test("concurrent LAYOUT_CHANGED failures create one alert", async () => {
  const mock = fakeState();
  const fail = failureRecorder(mock.state);
  await Promise.all(["r1", "r2", "r3", "r4", "r5"].map((request) => fail(request)));
  assert.equal(mock.alerts.length, 1);
  assert.ok(["r1", "r2", "r3", "r4", "r5"].includes(mock.alerts[0]?.request ?? ""));
  assert.equal(mock.health.get("getcomics-rss")?.failures, 5);
});

test("comic intake LAYOUT_CHANGED pauses without creating a search alert", async () => {
  const mock = fakeState();
  const fail = failureRecorder(mock.state);
  for (let index = 0; index < 3; index++)
    await fail({ comicIntake: 1 });
  assert.equal(mock.alerts.length, 0);
  assert.ok(mock.health.get("getcomics-rss")?.pausedUntil);
});

test("recordFailure reuses a caller transaction instead of opening a nested one", async () => {
  const mock = fakeState();
  const state = {
    pool: {
      query: async () => {
        throw Error("POOL_USED");
      },
    },
    tx: async () => {
      throw Error("NESTED_TX");
    },
  } as unknown as State;
  const discovery = new Discovery(state, (async () => {
    throw Error("UNEXPECTED_HTTP");
  }) as typeof fetch);
  const record = (
    discovery as unknown as {
      recordFailure: (
        provider: string,
        request: string,
        code: string,
        retry: number,
        db: { query: typeof mock.handle },
      ) => Promise<void>;
    }
  ).recordFailure.bind(discovery);
  for (let index = 0; index < 3; index++)
    await record("getcomics-rss", "request-a", "LAYOUT_CHANGED", 0, { query: mock.handle });
  assert.equal(mock.alerts.length, 1);
  assert.equal(mock.alerts[0]?.request, "request-a");
  assert.equal(mock.health.get("getcomics-rss")?.failures, 3);
});
