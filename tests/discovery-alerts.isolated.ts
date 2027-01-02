import assert from "node:assert/strict";
import test from "node:test";
import { Discovery } from "../packages/core/discovery";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

async function seedSearches(state: State, requests: string[]) {
  for (const request of requests) {
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'test',null,1,$2)",
      [request, [1]],
    );
    await state.pool.query("insert into searches(request,attempt) values($1,1)", [request]);
  }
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
  await withSchema(async (state) => {
    const requestA = crypto.randomUUID();
    const requestB = crypto.randomUUID();
    const requestC = crypto.randomUUID();
    const requestD = crypto.randomUUID();
    const requestE = crypto.randomUUID();
    await seedSearches(state, [requestA, requestB, requestC, requestD, requestE]);
    const fail = failureRecorder(state);
    const alerts = async () =>
      (
        await state.pool.query("select request,body from search_alerts order by id")
      ).rows as { request: string; body: string }[];
    await fail(requestA);
    await fail(requestA);
    assert.equal((await alerts()).length, 0);
    await fail(requestB);
    assert.equal((await alerts()).length, 1);
    assert.equal((await alerts())[0]?.request, requestB);
    await fail(requestC);
    assert.equal((await alerts()).length, 1);
    const row = (
      await state.pool.query("select failures,paused_until from discovery_health where provider=$1", [
        "getcomics-rss",
      ])
    ).rows[0] as { failures: number; paused_until: Date | null };
    assert.ok(row);
    await state.pool.query(
      "update discovery_health set paused_until=now()-interval '1 second' where provider=$1",
      ["getcomics-rss"],
    );
    await fail(requestD);
    assert.equal((await alerts()).length, 2);
    assert.equal((await alerts())[1]?.request, requestD);
    await fail(requestE);
    assert.equal((await alerts()).length, 2);
  });
});

test("LAYOUT_CHANGED does not alert while another pause is still active", async () => {
  await withSchema(async (state) => {
    const request = crypto.randomUUID();
    await seedSearches(state, [request]);
    await state.pool.query(
      "insert into discovery_health(provider,last_error,failures,paused_until) values($1,$2,$3,now()+interval '1 hour')",
      ["getcomics-rss", "RATE_LIMIT", 2],
    );
    const fail = failureRecorder(state);
    await fail(request);
    const alerts = await state.pool.query("select request from search_alerts");
    assert.equal(alerts.rowCount, 0);
  });
});

test("concurrent LAYOUT_CHANGED failures create one alert", async () => {
  await withSchema(async (state) => {
    const requests: string[] = ["r1", "r2", "r3", "r4", "r5"].map(() => crypto.randomUUID());
    await seedSearches(state, requests);
    const fail = failureRecorder(state);
    await Promise.all(requests.map((request) => fail(request)));
    const alerts = (
      await state.pool.query("select request from search_alerts order by id")
    ).rows as { request: string }[];
    assert.equal(alerts.length, 1);
    assert.ok(requests.includes(alerts[0]?.request ?? ""));
    const health = (
      await state.pool.query("select failures from discovery_health where provider=$1", [
        "getcomics-rss",
      ])
    ).rows[0] as { failures: number };
    assert.equal(health.failures, 5);
  });
});

test("comic intake LAYOUT_CHANGED pauses without creating a search alert", async () => {
  await withSchema(async (state) => {
    const fail = failureRecorder(state);
    for (let index = 0; index < 3; index++) await fail({ comicIntake: 1 });
    const alerts = await state.pool.query("select request from search_alerts");
    assert.equal(alerts.rowCount, 0);
    const health = (
      await state.pool.query("select paused_until from discovery_health where provider=$1", [
        "getcomics-rss",
      ])
    ).rows[0] as { paused_until: Date | null };
    assert.ok(health.paused_until);
    assert.ok(new Date(health.paused_until).getTime() > Date.now());
  });
});

test("recordFailure reuses a caller transaction instead of opening a nested one", async () => {
  await withSchema(async (state) => {
    const request = crypto.randomUUID();
    await seedSearches(state, [request]);
    const guarded = {
      pool: {
        query: async () => {
          throw Error("POOL_USED");
        },
      },
      tx: async () => {
        throw Error("NESTED_TX");
      },
    } as unknown as State;
    const discovery = new Discovery(guarded, (async () => {
      throw Error("UNEXPECTED_HTTP");
    }) as typeof fetch);
    const record = (
      discovery as unknown as {
        recordFailure: (
          provider: string,
          request: string,
          code: string,
          retry: number,
          db: { query: typeof state.pool.query },
        ) => Promise<void>;
      }
    ).recordFailure.bind(discovery);
    await state.tx(async (db) => {
      for (let index = 0; index < 3; index++)
        await record("getcomics-rss", request, "LAYOUT_CHANGED", 0, db);
      const alerts = await db.query("select request from search_alerts");
      assert.equal(alerts.rowCount, 1);
      assert.equal(alerts.rows[0]?.request, request);
      const health = await db.query("select failures from discovery_health where provider=$1", [
        "getcomics-rss",
      ]);
      assert.equal(health.rows[0]?.failures, 3);
    });
    const alerts = await state.pool.query("select request from search_alerts");
    assert.equal(alerts.rowCount, 1);
    assert.equal(alerts.rows[0]?.request, request);
    const health = await state.pool.query("select failures from discovery_health where provider=$1", [
      "getcomics-rss",
    ]);
    assert.equal(health.rows[0]?.failures, 3);
  });
});
