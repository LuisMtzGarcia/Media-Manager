import assert from "node:assert/strict";
import test from "node:test";
import { control } from "../packages/core/controls";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State } from "../packages/core/state";

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const parent = new State();
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    return await fn(state);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

async function seedRequest(
  state: State,
  options: {
    id: string;
    actor: string;
    enabled: boolean;
    revision: number;
    phase?: string;
    summary?: string;
    attempt?: number;
  },
) {
  await state.tx(async (db) => {
    await db.query(
      "insert into requests(id,actor,title,season,units) values($1,$2,'demo',1,array[1])",
      [options.id, options.actor],
    );
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,$2,now()+interval '2 hours',now()+interval '10 days',$3,$4,now()-interval '3 minutes',$5,$6)",
      [
        options.id,
        options.phase ?? "review",
        options.attempt ?? 3,
        options.revision,
        options.summary ?? "Fixture review",
        options.enabled,
      ],
    );
  });
}

const run = (state: State, actor: string, input: string) =>
  state.tx((db) => control(db, actor, input));

async function searchRow(state: State, id: string) {
  return (
    await state.pool.query(
      "select phase,due,expires,attempt,revision,changed,summary,enabled from searches where request=$1",
      [id],
    )
  ).rows[0];
}

async function logRows(state: State, id: string) {
  return (
    await state.pool.query(
      "select id,code,detail from search_log where request=$1 order by id",
      [id],
    )
  ).rows;
}

test("isolated owner-scoped /unacquire disables only exact audited permission and fails closed", async () => {
  await withSchema(async (state) => {
    const owner = "local";
    const target = "11111111-1111-4111-8111-111111111111";
    const otherActor = "telegram:9999";
    const otherSearch = "22222222-2222-4222-8222-222222222222";
    const unrelated = "33333333-3333-4333-8333-333333333333";
    await seedRequest(state, { id: target, actor: owner, enabled: true, revision: 7 });
    await seedRequest(state, { id: otherSearch, actor: otherActor, enabled: true, revision: 3 });
    await seedRequest(state, { id: unrelated, actor: owner, enabled: true, revision: 5 });
    await state.tx(async (db) => {
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt) values($1,'unaccepted-key','{}'::jsonb,'{}'::jsonb,1)",
        [target],
      );
      await db.query(
        "insert into follows(actor,title,season,enabled,requested,downloaded) values($1,'demo',1,true,array[1],array[1])",
        [owner],
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values($1,'demo',1,'active',array[1],false,true,'{\"mode\":\"follow\"}'::jsonb)",
        [owner],
      );
      await db.query(
        "insert into search_log(request,code,detail) values($1,'REVIEW','Acquisition enabled for this request only. Source and pack approvals still apply.')",
        [target],
      );
      await db.query(
        "insert into search_log(request,code,detail) values($1,'QUERY','Prior search evidence remains.')",
        [target],
      );
    });
    const before = await searchRow(state, target);
    const beforeLogs = await logRows(state, target);
    const beforeDiscovery = (
      await state.pool.query("select * from discoveries where request=$1", [target])
    ).rows;
    const beforeFollow = (
      await state.pool.query(
        "select * from follows where actor=$1 and title='demo' and season=1",
        [owner],
      )
    ).rows;
    const beforeMonitor = (
      await state.pool.query(
        "select * from book_monitors where actor=$1 and title='demo' and season=1",
        [owner],
      )
    ).rows;

    assert.match(
      await run(state, owner, "/unacquire 11111111"),
      /No changes made/,
    );
    assert.match(
      await run(state, owner, "/unacquire 11111111 7 extra"),
      /No changes made/,
    );
    assert.match(await run(state, otherActor, "/unacquire 11111111 7"), /No matching request/);
    assert.match(await run(state, owner, "/unacquire 11111111 6"), /revision changed/i);
    assert.deepEqual(await searchRow(state, target), before);
    assert.deepEqual(await logRows(state, target), beforeLogs);

    const disabledReply = await run(state, owner, "/unacquire 11111111 7");
    assert.match(disabledReply, /Acquisition disabled and discovery stopped/i);
    assert.doesNotMatch(disabledReply, /discovery remains active/i);
    const after = await searchRow(state, target);
    assert.equal(after.enabled, false);
    assert.equal(after.revision, 8);
    assert.equal(after.phase, "cancelled");
    assert.deepEqual(after.due, before.due);
    assert.deepEqual(after.expires, before.expires);
    assert.equal(after.attempt, before.attempt);
    assert.equal(after.summary, disabledReply);
    assert.doesNotMatch(after.summary, /discovery remains active|Fixture review/i);
    const afterLogs = await logRows(state, target);
    assert.equal(afterLogs.length, beforeLogs.length + 1);
    assert.deepEqual(afterLogs.slice(0, beforeLogs.length), beforeLogs);
    assert.equal(afterLogs.at(-1).code, "ACQUISITION_DISABLED");
    assert.equal(afterLogs.at(-1).detail, disabledReply);
    assert.doesNotMatch(afterLogs.at(-1).detail, /discovery remains active/i);
    assert.deepEqual(
      (await state.pool.query("select * from discoveries where request=$1", [target])).rows,
      beforeDiscovery,
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select * from follows where actor=$1 and title='demo' and season=1",
          [owner],
        )
      ).rows,
      beforeFollow,
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select * from book_monitors where actor=$1 and title='demo' and season=1",
          [owner],
        )
      ).rows,
      beforeMonitor,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from acquisition_steps where request=$1",
          [target],
        )
      ).rows[0].n,
      0,
    );
    const already = await run(state, owner, "/unacquire 11111111 8");
    assert.match(already, /already disabled and discovery is stopped/i);
    assert.equal((await searchRow(state, target)).revision, 8);
    assert.equal((await logRows(state, target)).length, afterLogs.length);

    const untouchedOther = await searchRow(state, otherSearch);
    assert.equal(untouchedOther.enabled, true);
    assert.equal(untouchedOther.revision, 3);
    const untouchedUnrelated = await searchRow(state, unrelated);
    assert.equal(untouchedUnrelated.enabled, true);
    assert.equal(untouchedUnrelated.revision, 5);

    const ambiguousA = "aaaaaaaa-1111-4111-8111-111111111111";
    const ambiguousB = "aaaaaaaa-2222-4222-8222-222222222222";
    await seedRequest(state, { id: ambiguousA, actor: owner, enabled: true, revision: 2 });
    await seedRequest(state, { id: ambiguousB, actor: owner, enabled: true, revision: 2 });
    assert.match(
      await run(state, owner, "/unacquire aaaaaaaa 2"),
      /ambiguous/i,
    );
    assert.equal((await searchRow(state, ambiguousA)).enabled, true);
    assert.equal((await searchRow(state, ambiguousB)).enabled, true);
    assert.equal((await logRows(state, ambiguousA)).length, 0);
    assert.equal((await logRows(state, ambiguousB)).length, 0);

    const accepted = "44444444-4444-4444-8444-444444444444";
    const packed = "55555555-5555-4555-8555-555555555555";
    const stepped = "66666666-6666-4666-8666-666666666666";
    const posted = "77777777-7777-4777-8777-777777777777";
    for (const id of [accepted, packed, stepped, posted])
      await seedRequest(state, { id, actor: owner, enabled: true, revision: 4 });
    await state.tx(async (db) => {
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,'k','{}'::jsonb,'{}'::jsonb,1,true)",
        [accepted],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt,pack) values($1,'k','{}'::jsonb,'{}'::jsonb,1,true)",
        [packed],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}'::jsonb,'{}'::jsonb,1)",
        [stepped],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}'::jsonb,'{}'::jsonb,1)",
        [posted],
      );
      await db.query(
        "insert into assets(title,season,unit,state) values('demo',1,901,'queued'),('demo',1,902,'queued')",
      );
      const assets = (
        await db.query("select id,unit from assets where title='demo' and unit in (901,902) order by unit")
      ).rows;
      await db.query(
        "insert into acquisition_steps(asset,request,key,state) values($1,$2,'k','planned')",
        [assets[0].id, stepped],
      );
      await db.query(
        "insert into post_transfers(asset,request,key,revision,state) values($1,$2,'k',4,'pending')",
        [assets[1].id, posted],
      );
    });
    for (const id of [accepted, packed, stepped, posted]) {
      assert.match(
        await run(state, owner, "/unacquire " + id.slice(0, 8) + " 4"),
        /Approval, pack or transfer/,
      );
      const row = await searchRow(state, id);
      assert.equal(row.enabled, true);
      assert.equal(row.revision, 4);
      assert.equal((await logRows(state, id)).length, 0);
    }
    assert.equal(
      (await run(state, owner, "/unacquire 44444444 4")).includes("Approval, pack or transfer"),
      true,
    );
  });
});

test("unacquire settles a stale waiting search as discovery stopped and never dispatches it", async () => {
  await withSchema(async (state) => {
    await state.tx((db) =>
      state.put(db, {
        id: "demo",
        name: "Stale Harbor",
        year: 2026,
        kind: "movie" as const,
        aliases: [],
      }),
    );
    const id = "acacacac-0000-4000-8000-000000000001";
    await seedRequest(state, {
      id,
      actor: "local",
      enabled: true,
      revision: 4,
      phase: "waiting",
      summary: "Retrying daily for new results.",
      attempt: 2,
    });
    await state.pool.query(
      "update searches set due=now()-interval '1 day',expires=now()+interval '10 days' where request=$1",
      [id],
    );
    let collectCalls = 0;
    const searches = new Searches(
      state,
      { transfer: async () => "pending", stop: async () => {} },
      {
        collect: async () => {
          collectCalls++;
          return { hits: [], notes: [] };
        },
      } as never,
      async () => [],
    );
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
    );
    const reply = await run(state, "local", "/unacquire " + id.slice(0, 8) + " 4");
    assert.match(reply, /Acquisition disabled and discovery stopped/i);
    assert.match(reply, /Use \/retry acacacac to search again/);
    const after = await searchRow(state, id);
    assert.equal(after.enabled, false);
    assert.equal(after.phase, "cancelled");
    assert.equal(after.revision, 5);
    assert.equal(after.summary, reply);
    assert.doesNotMatch(after.summary, /Retrying daily|discovery remains active/i);
    const logs = await logRows(state, id);
    assert.equal(logs.at(-1).code, "ACQUISITION_DISABLED");
    assert.equal(logs.at(-1).detail, reply);
    assert.deepEqual(await searches.due(), []);
    await searches.run(id);
    assert.equal(collectCalls, 0);
    const settled = await searchRow(state, id);
    assert.equal(settled.phase, "cancelled");
    assert.equal(settled.summary, reply);
    const results = await run(state, "local", "/results " + id.slice(0, 8));
    assert.match(results, /cancelled · acquisition disabled · discovery stopped/);
    assert.match(results, /discovery stopped.*Use \/retry acacacac/i);
    assert.match(await run(state, "local", "/acquire " + id.slice(0, 8)), /closed.*\/retry/i);
    assert.equal((await searchRow(state, id)).enabled, false);
    assert.match(
      await run(state, "local", "/unacquire " + id.slice(0, 8) + " 5"),
      /already disabled and discovery is stopped/i,
    );
    assert.equal((await searchRow(state, id)).revision, 5);
  });
});

test("unacquire stops a never-enabled discovery-only search", async () => {
  await withSchema(async (state) => {
    const id = "bdbdbdbd-0000-4000-8000-000000000001";
    await seedRequest(state, {
      id,
      actor: "local",
      enabled: false,
      revision: 2,
      phase: "searching",
      summary: "Searching for new results.",
      attempt: 0,
    });
    await state.pool.query("update searches set due=now()-interval '1 minute' where request=$1", [id]);
    const searches = new Searches(state, {
      transfer: async () => "pending",
      stop: async () => {},
    });
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
    );
    const reply = await run(state, "local", "/unacquire " + id.slice(0, 8) + " 2");
    assert.match(reply, /Acquisition disabled and discovery stopped/i);
    const after = await searchRow(state, id);
    assert.equal(after.enabled, false);
    assert.equal(after.phase, "cancelled");
    assert.equal(after.revision, 3);
    assert.equal(after.summary, reply);
    assert.equal((await logRows(state, id)).at(-1).code, "ACQUISITION_DISABLED");
    assert.deepEqual(await searches.due(), []);
    assert.match(
      await run(state, "local", "/retry " + id.slice(0, 8)),
      /Search queued again/,
    );
    assert.equal((await searchRow(state, id)).enabled, true);
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
    );
  });
});

test("follow repair creates a never-enabled search that due dispatches until /unacquire disables it", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "tv:repair-disabled",
      name: "Repair Harbor",
      year: 2026,
      kind: "tv" as const,
      aliases: [],
      seasons: [{ released: 1, total: 1 }],
    };
    await state.tx((db) => state.put(db, title));
    await state.pool.query(
      "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{}','{}',now()-interval '2 hours')",
      [title.id],
    );
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    assert.equal(await requests.reconcile(), 1);
    const created = (
      await state.pool.query(
        "select r.id,s.enabled,s.phase,s.revision from requests r join searches s on s.request=r.id where r.title=$1",
        [title.id],
      )
    ).rows;
    assert.equal(created.length, 1);
    assert.equal(created[0].enabled, false);
    const searches = new Searches(state, {
      transfer: async () => "pending",
      stop: async () => {},
    });
    const id = String(created[0].id);
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
      "a never-enabled follow-repair search is dispatched by due",
    );
    assert.match(
      await state.tx((db) => control(db, "local", "/acquire " + id.slice(0, 8))),
      /Acquisition enabled/,
    );
    const enabledRevision = (await searchRow(state, id)).revision;
    assert.match(
      await state.tx((db) =>
        control(db, "local", "/unacquire " + id.slice(0, 8) + " " + enabledRevision),
      ),
      /Acquisition disabled/,
    );
    assert.deepEqual(await searches.due(), []);
    assert.match(
      await state.tx((db) => control(db, "local", "/retry " + id.slice(0, 8))),
      /Search queued again/,
    );
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
    );
  });
});

test("ordinary confirmed request never enabled is dispatched by due and runs discovery without acquiring", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "movie:ordinary-harbor",
      name: "Ordinary Harbor",
      year: 2026,
      kind: "movie" as const,
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const reply = await state.tx((db) =>
      requests.accept(db, "local", { id: title.id, season: 1, units: [1], follow: false }),
    );
    assert.ok(reply.request);
    const id = String(reply.request);
    const row = (
      await state.pool.query(
        "select enabled,phase from searches where request=$1",
        [id],
      )
    ).rows[0];
    assert.equal(row.enabled, false);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='ACQUISITION_DISABLED'",
          [id],
        )
      ).rows[0].n,
      0,
    );
    const searches = new Searches(state, {
      transfer: async () => "pending",
      stop: async () => {},
    });
    assert.deepEqual(
      (await searches.due()).map((entry) => entry.request),
      [id],
    );
    let collectCalls = 0;
    const discovery = {
      collect: async () => {
        collectCalls++;
        return {
          hits: [
            {
              provider: "prowlarr",
              origin: "1337x",
              ref: "7:ordinary",
              name: "Ordinary Harbor 2026 1080p WEB-DL",
              infoHash: "a".repeat(40),
              seeds: 12,
              bytes: 8 * 1024 ** 3,
            },
          ],
          notes: [],
        };
      },
    };
    const runner = new Searches(
      state,
      { transfer: async () => "pending", stop: async () => {} },
      discovery as never,
      async () => [],
    );
    await runner.run(id);
    assert.equal(collectCalls, 1);
    const after = (
      await state.pool.query("select enabled,phase,summary from searches where request=$1", [id])
    ).rows[0];
    assert.equal(after.enabled, false);
    assert.equal(after.phase, "review");
    assert.match(after.summary, /Review source and permissions/);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from acquisition_steps where request=$1",
          [id],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from discoveries where request=$1 and accepted",
          [id],
        )
      ).rows[0].n,
      0,
    );
  });
});

test("retry resumes a disabled search and due dispatches it again", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into titles(id,data) values('demo',$1) on conflict(id) do nothing",
      [{ id: "demo", name: "Demo", year: 2026, kind: "movie", aliases: [] }],
    );
    const id = "88888888-8888-4888-8888-888888888888";
    await seedRequest(state, { id, actor: "local", enabled: true, revision: 1, phase: "review" });
    await state.pool.query("update searches set due=now()-interval '1 minute' where request=$1", [id]);
    const searches = new Searches(state, {
      transfer: async () => "pending",
      stop: async () => {},
    });
    assert.match(await run(state, "local", "/unacquire " + id.slice(0, 8) + " 1"), /disabled/i);
    assert.equal((await searchRow(state, id)).enabled, false);
    assert.deepEqual(await searches.due(), []);
    assert.match(await run(state, "local", "/retry " + id.slice(0, 8)), /Search queued again/);
    assert.equal((await searchRow(state, id)).enabled, true);
    assert.deepEqual(
      (await searches.due()).map((row) => row.request),
      [id],
    );
    const never = "99999999-9999-4999-8999-999999999999";
    await seedRequest(state, { id: never, actor: "local", enabled: false, revision: 1, phase: "review" });
    await state.pool.query("update searches set due=now()-interval '1 minute' where request=$1", [never]);
    assert.match(await run(state, "local", "/retry " + never.slice(0, 8)), /Search queued again/);
    assert.equal((await searchRow(state, never)).enabled, false);
  });
});
