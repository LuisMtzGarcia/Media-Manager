import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { Pipeline } from "../packages/core/worker";
import { control } from "../packages/core/controls";

test("search creation shares request transaction, replay and actor isolation", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await state.migrate();
    let calls = 0;
    const lookupRequests = new Requests(state, () => ({
      search: async (q) => {
        calls++;
        assert.equal(q, "Pacific Trails");
        return [
          {
            id: "anilist:135790",
            name: q,
            kind: "anime",
            year: 2026,
            aliases: ["Trails"],
            seasons: [{ total: 12, released: 4 }],
          },
        ];
      },
    }));
    const lookup = await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails");
    assert.match(lookup.text, /#1–4/);
    assert.deepEqual(
      await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails"),
      lookup,
    );
    assert.equal(calls, 1);
    assert.equal((await state.pool.query("select * from searches")).rowCount, 0);
    const r = new Requests(state);
    for (const actor of ["local", "telegram:12"]) {
      await r.handle(actor, "1", "Download Superior Spider-Man 2013");
      const [a, b] = await Promise.all([r.handle(actor, "2", "yes"), r.handle(actor, "2", "yes")]);
      assert.ok(a.request);
      assert.deepEqual(a, b);
    }
    assert.equal(
      (
        await state.pool.query(
          "select * from searches where phase='searching' and expires>now()+interval '29 days'",
        )
      ).rowCount,
      2,
    );
    assert.equal(
      (await state.pool.query("select * from assets where state='needs_source'")).rowCount,
      3,
    );
    await r.handle("local", "3", "Download Harbor Lights");
    await r.handle("local", "4", "yes");
    assert.equal((await state.pool.query("select * from searches")).rowCount, 2);
    const confirmed = await lookupRequests.handle("telegram:345", "2", "yes");
    assert.ok(confirmed.request);
    assert.equal(
      (await state.pool.query("select * from searches where request=$1", [confirmed.request])).rowCount,
      1,
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

type ReconcileAsset = {
  unit: number;
  state: string;
  hash?: string | null;
  source?: boolean;
  sourceHash?: string | false;
  coveredByUnit?: number;
};

async function reconcileFixture(
  state: State,
  units: number[],
  assets: ReconcileAsset[],
  options: {
    enabled?: boolean;
    expires?: string;
    step?: string;
    post?: string;
    actor?: string;
    data?: Record<string, unknown>;
    notified?: boolean;
    phase?: string;
    titleId?: string;
  } = {},
) {
  const id = crypto.randomUUID();
  const title = options.titleId ?? "rec-" + crypto.randomUUID().slice(0, 8);
  await state.pool.query(
    "insert into titles(id,data) values($1,$2) on conflict(id) do update set data=excluded.data",
    [title, JSON.stringify(options.data ?? {})],
  );
  await state.pool.query(
    "insert into requests(id,actor,title,season,units,notified) values($1,$2,$3,1,$4::int[],$5)",
    [id, options.actor ?? "local", title, `{${units.join(",")}}`, options.notified ?? false],
  );
  await state.pool.query(
    "insert into searches(request,phase,enabled,due,expires) values($1,$4,$2,now()-interval '1 hour',now()+$3::interval)",
    [id, options.enabled ?? true, options.expires ?? "30 days", options.phase ?? "processing"],
  );
  const ids = new Map<number, string>();
  for (const a of assets) {
    const aid = crypto.randomUUID();
    ids.set(a.unit, aid);
    const hash = a.hash === undefined ? title + "-" + a.unit : a.hash;
    const coveredBy = a.coveredByUnit === undefined ? null : ids.get(a.coveredByUnit);
    if (a.coveredByUnit !== undefined && !coveredBy) throw Error("MISSING_PARENT_FIXTURE");
    await state.pool.query(
      "insert into assets(id,title,season,unit,state,hash,covered_by) values($1,$2,1,$3,$4,$5,$6)",
      [aid, title, a.unit, a.state, hash, coveredBy],
    );
    if (a.source)
      await state.pool.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
        [aid, a.sourceHash === false ? title + "-mismatch" : (a.sourceHash ?? hash)],
      );
  }
  if (options.step || options.post) {
    const asset = [...ids.values()][0];
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}','{}',0)",
      [id],
    );
    await state.pool.query(
      "insert into acquisition_steps(asset,request,key,state) values($1,$2,'k',$3)",
      [asset, id, options.step ?? "bound"],
    );
    if (options.post)
      await state.pool.query(
        "insert into post_transfers(asset,request,key,revision,state) values($1,$2,'k',0,$3)",
        [asset, id, options.post],
      );
  }
  return id;
}

function reconcilePipeline(
  state: State,
  sent: { actor: string; body: string; id: string }[],
) {
  const pipeline = new Pipeline(
    state,
    { verify: async () => "verified" },
    async (actor, body, id) => {
      sent.push({ actor, body, id });
    },
  );
  pipeline.storage.verify = async () => ({ free: 1e11, total: 2e11 });
  return pipeline;
}

test("search reconcile completes only fulfilled stale processing, once, skipping locked rows", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const ready = { unit: 1, state: "available", source: true };
    const fulfilled = await reconcileFixture(
      state,
      [1, 2],
      [ready, { unit: 2, state: "available", source: true }],
    );
    const missing = await reconcileFixture(state, [1, 2], [ready]);
    const nonready = await reconcileFixture(state, [1, 2], [ready, { unit: 2, state: "held" }]);
    const needsSource = await reconcileFixture(state, [1], [{ unit: 1, state: "needs_source" }]);
    const noEvidence = await reconcileFixture(state, [1], [{ unit: 1, state: "available" }]);
    const badHash = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true, sourceHash: false }],
    );
    const disabled = await reconcileFixture(state, [1], [ready], { enabled: false });
    const expired = await reconcileFixture(state, [1], [ready], { expires: "-1 hour" });
    const s = new Searches(state, undefined as never);
    const lock = await state.pool.connect();
    try {
      await lock.query("begin");
      await lock.query("select request from searches where request=any($1::uuid[]) for update", [
        [fulfilled, disabled, expired],
      ]);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [fulfilled])).rows[0]
          .phase,
        "processing",
      );
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [expired])).rows[0]
          .phase,
        "processing",
      );
    } finally {
      await lock.query("rollback").catch(() => {});
      lock.release();
    }
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_log where code='COMPLETE'")).rows[0].n,
      0,
    );
    assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    // Two concurrent runs sharing the eligible rows.
    const [a, b] = await Promise.all([s.reconcile(), s.reconcile()]);
    assert.equal(a + b, 3);
    for (const id of [fulfilled, disabled])
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [expired])).rows[0].phase,
      "expired",
    );
    for (const id of [missing, nonready, needsSource, noEvidence, badHash])
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "processing",
      );
    assert.equal(await s.reconcile(), 0);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_log where code='COMPLETE'")).rows[0].n,
      2,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_log where code='EXPIRED'")).rows[0].n,
      1,
    );
    const alerts = await state.pool.query("select request from search_alerts");
    assert.equal(alerts.rowCount, 1);
    assert.equal(alerts.rows[0].request, expired);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile accepts terminal steps and covered children, excluding active work", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const ready = { unit: 1, state: "available", source: true };
    const completed: string[] = [];
    for (const step of ["bound", "failed", "stopped", "prestopped", "prefailed"])
      completed.push(await reconcileFixture(state, [1], [ready], { step }));
    for (const post of ["handed", "stopped"])
      completed.push(await reconcileFixture(state, [1], [ready], { step: "bound", post }));
    // A realistic volume/collection child: state='available' with null hash,
    // covered by an available parent with matching source evidence.
    completed.push(
      await reconcileFixture(
        state,
        [1, 2],
        [
          { unit: 1, state: "available", source: true },
          { unit: 2, state: "available", hash: null, coveredByUnit: 1 },
        ],
      ),
    );
    const pending: string[] = [];
    for (const step of [
      "preparing",
      "predownloading",
      "prestaged",
      "prestop",
      "planned",
      "downloading",
      "checking",
      "staging",
    ])
      pending.push(await reconcileFixture(state, [1], [ready], { step }));
    for (const post of ["pending", "working", "held"])
      pending.push(await reconcileFixture(state, [1], [ready], { step: "bound", post }));
    pending.push(
      await reconcileFixture(
        state,
        [1],
        [
          { unit: 2, state: "published", source: true },
          { unit: 1, state: "available", hash: null, coveredByUnit: 2 },
        ],
      ),
    );
    pending.push(
      await reconcileFixture(
        state,
        [1],
        [
          { unit: 2, state: "available", source: true, sourceHash: false },
          { unit: 1, state: "available", hash: null, coveredByUnit: 2 },
        ],
      ),
    );
    pending.push(
      await reconcileFixture(
        state,
        [1],
        [
          { unit: 2, state: "available" },
          { unit: 1, state: "available", hash: null, coveredByUnit: 2 },
        ],
      ),
    );
    const s = new Searches(state, undefined as never);
    assert.equal(await s.reconcile(), completed.length);
    for (const id of completed)
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
    for (const id of pending)
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "processing",
      );
    const logs = (await state.pool.query("select request from search_log where code='COMPLETE'")).rows
      .map((r) => r.request)
      .sort();
    assert.deepEqual(logs, [...completed].sort());
    assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    assert.equal(await s.reconcile(), 0);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_log where code='COMPLETE'")).rows[0].n,
      completed.length,
    );
    assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile leaves completion notification to deliver exactly once", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const data = { kind: "comic", name: "Probe", year: 2024, aliases: [] };
    const ready = { unit: 1, state: "available", source: true };
    const unnotified = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
    });
    const notified = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      notified: true,
    });
    const s = new Searches(state, undefined as never);
    assert.equal(await s.reconcile(), 2);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_log where code='COMPLETE'")).rows[0].n,
      2,
    );
    assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = new Pipeline(state, { verify: async () => "verified" }, async (actor, body, id) => {
      sent.push({ actor, body, id });
    });
    try {
      pipeline.storage.verify = async () => ({ free: 1e11, total: 2e11 });
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].actor, "telegram:probe");
      assert.equal(sent[0].id, unnotified);
      assert.match(sent[0].body, /Probe \(2024\) available/);
      assert.doesNotMatch(sent[0].body, /Library verified/);
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 1);
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [unnotified])).rows[0]
          .notified,
        true,
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [notified])).rows[0]
          .notified,
        true,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 1);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile deliver-first journals COMPLETE once with one notice", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      { actor: "telegram:probe", data: { kind: "comic", name: "Probe", year: 2024, aliases: [] } },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        true,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      await pipeline.deliver();
      assert.equal(await s.reconcile(), 0);
      assert.equal(sent.length, 1);
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile-first journals COMPLETE once with one notice", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      { actor: "telegram:probe", data: { kind: "comic", name: "Probe", year: 2024, aliases: [] } },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 1);
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 0);
      assert.equal(sent.length, 0);
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      await pipeline.deliver();
      assert.equal(sent.length, 1);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile skips deliver-locked completion and keeps one COMPLETE journal", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      { actor: "telegram:probe", data: { kind: "comic", name: "Probe", year: 2024, aliases: [] } },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    const blocker = await state.pool.connect();
    try {
      const s = new Searches(state, undefined as never);
      await blocker.query("begin");
      await blocker.query("lock table events in share mode");
      const delivery = pipeline.deliver();
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        const row = (
          await state.pool.query(
            "select 1 from pg_locks l join pg_class c on c.oid=l.relation join pg_namespace n on n.oid=c.relnamespace where not l.granted and c.relname='events' and n.nspname=$1 limit 1",
            [schema],
          )
        ).rows[0];
        if (row) {
          blocked = true;
          break;
        }
        await wait(10);
      }
      assert.equal(blocked, true);
      assert.equal(await s.reconcile(), 0);
      await blocker.query("rollback");
      await delivery;
      assert.equal(sent.length, 1);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    } finally {
      await blocker.query("rollback").catch(() => {});
      blocker.release();
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile cancelled-before-deliver stays cancelled without notice or COMPLETE journal", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const reply = await state.tx((db) => control(db, "telegram:probe", `/cancel ${id}`));
      assert.match(reply, /cancelled/i);
      await pipeline.deliver();
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 0);
      assert.equal(sent.length, 0);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "cancelled",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        false,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='CANCELLED'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile cancel interleaving before deliver search update stays cancelled", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let delivery: Promise<void> | undefined;
    try {
      pipeline.storage.verify = async () => {
        reached();
        await gate;
        return { free: 1e11, total: 2e11 };
      };
      delivery = pipeline.deliver();
      await blocked;
      const reply = await state.tx((db) => control(db, "telegram:probe", `/cancel ${id}`));
      assert.match(reply, /cancelled/i);
      open();
      await delivery;
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 0);
      assert.equal(sent.length, 0);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "cancelled",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        false,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='CANCELLED'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    } finally {
      open();
      await delivery?.catch(() => {});
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search run stale read cannot overwrite deliver completion or duplicate COMPLETE", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      const internals = s as unknown as {
        current(id: string): Promise<unknown>;
      };
      const original = internals.current.bind(s);
      let delivered = false;
      internals.current = async (request: string) => {
        const row = await original(request);
        if (!delivered) {
          delivered = true;
          await pipeline.deliver();
        }
        return row;
      };
      await s.run(id);
      assert.equal(delivered, true);
      assert.equal(sent.length, 1);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        true,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='PROCESSING'",
          [id],
        )).rows[0].n,
        0,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("deliver skips expired non-complete searches and settles disabled, discovery-only and completed notices", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const data = { kind: "comic", name: "Probe", year: 2024, aliases: [] };
    const ready = { unit: 1, state: "available", source: true };
    const expired = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "searching",
      expires: "-1 hour",
    });
    const expiredPhase = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "expired",
      expires: "1 hour",
    });
    const disabledProcessing = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "processing",
      enabled: false,
    });
    const discoveryOnly = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "searching",
      enabled: false,
    });
    const completedExpired = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "complete",
      expires: "-1 hour",
    });
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      await pipeline.deliver();
      assert.equal(sent.length, 3);
      const byId = new Map(sent.map((item) => [item.id, item]));
      for (const id of [disabledProcessing, discoveryOnly, completedExpired]) {
        const item = byId.get(id);
        assert.ok(item);
        assert.match(item.body, /Probe \(2024\) available/);
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          "complete",
        );
        assert.equal(
          (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
          true,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          1,
        );
      }
      for (const id of [disabledProcessing, discoveryOnly])
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          1,
        );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [completedExpired],
        )).rows[0].n,
        0,
      );
      for (const [id, phase] of [
        [expired, "searching"],
        [expiredPhase, "expired"],
      ] as const) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          phase,
        );
        assert.equal(
          (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
          false,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          0,
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          0,
        );
      }
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      await pipeline.deliver();
      assert.equal(sent.length, 3);
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 0);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("disabled searching settles complete with one notice through run and worker delivery", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
        enabled: false,
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      await s.run(id);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "processing",
      );
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].id, id);
      assert.match(sent[0].body, /Probe \(2024\) available/);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "complete",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        true,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      assert.equal(await s.reconcile(), 0);
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        1,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("expired searching becomes terminal expired before processing and gets no completion notice", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
        expires: "-1 hour",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      await s.run(id);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "expired",
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='EXPIRED'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal(await s.reconcile(), 0);
      await pipeline.deliver();
      assert.equal(
        sent.filter((item) => /available/.test(item.body)).length,
        0,
      );
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "expired",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        false,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        0,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("expired processing searches settle terminal expired for enabled, disabled and partial-held", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const data = { kind: "comic", name: "Probe", year: 2024, aliases: [] };
    const ready = { unit: 1, state: "available", source: true };
    const enabledExpired = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "processing",
      expires: "-1 hour",
    });
    const disabledExpired = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data,
      phase: "processing",
      enabled: false,
      expires: "-1 hour",
    });
    const partialHeld = await reconcileFixture(
      state,
      [1, 2],
      [ready, { unit: 2, state: "held" }],
      {
        actor: "telegram:probe",
        data,
        phase: "processing",
        expires: "-1 hour",
      },
    );
    const ids = [enabledExpired, disabledExpired, partialHeld];
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 3);
      for (const id of ids) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0]
            .phase,
          "expired",
        );
        assert.equal(
          (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
          false,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          0,
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          0,
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='EXPIRED'",
            [id],
          )).rows[0].n,
          1,
        );
      }
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 3);
      assert.equal(await s.reconcile(), 0);
      await pipeline.deliver();
      assert.equal(sent.length, 3);
      assert.ok(sent.every((item) => /Search expired/.test(item.body)));
      assert.ok(sent.every((item) => !/available/.test(item.body)));
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 0);
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where code='COMPLETE'",
        )).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where code='EXPIRED'",
        )).rows[0].n,
        3,
      );
      await pipeline.deliver();
      assert.equal(sent.length, 3);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("deliver rechecks expiry after a slow verification and settles expired", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "processing",
        expires: "2 seconds",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const verify = pipeline.storage.verify.bind(pipeline.storage);
      pipeline.storage.verify = async () => {
        await wait(2500);
        return verify();
      };
      await pipeline.deliver();
      assert.equal(
        sent.filter((item) => /available/.test(item.body)).length,
        0,
      );
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "expired",
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        false,
      );
      assert.equal(
        (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='EXPIRED'",
          [id],
        )).rows[0].n,
        1,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("retry clears pending expiry alert before completion notice", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "processing",
        expires: "-1 hour",
      },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 1);
      assert.equal(
        (await state.pool.query("select count(*)::int n from search_alerts where sent is null")).rows[0]
          .n,
        1,
      );
      const reply = await state.tx((db) => control(db, "telegram:probe", `/retry ${id}`));
      assert.match(reply, /queued again/i);
      assert.equal(
        (await state.pool.query("select count(*)::int n from search_alerts where sent is null")).rows[0]
          .n,
        0,
      );
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].id, id);
      assert.match(sent[0].body, /Probe \(2024\) available/);
      assert.doesNotMatch(sent[0].body, /Search expired/);
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 1);
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        1,
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("deliver requires reconcile source evidence for processing comics but accepts covered children", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const data = { kind: "comic", name: "Probe", year: 2024, aliases: [] };
    const missingSource = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available" }],
      { actor: "telegram:probe", data, phase: "processing" },
    );
    const mismatchSource = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true, sourceHash: false }],
      { actor: "telegram:probe", data, phase: "processing" },
    );
    const coveredChild = await reconcileFixture(
      state,
      [1, 2],
      [
        { unit: 1, state: "available", source: true },
        { unit: 2, state: "available", hash: null, coveredByUnit: 1 },
      ],
      { actor: "telegram:probe", data, phase: "processing" },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].id, coveredChild);
      assert.match(sent[0].body, /Probe \(2024\) available/);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [coveredChild]))
          .rows[0].phase,
        "complete",
      );
      for (const id of [missingSource, mismatchSource]) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          "processing",
        );
        assert.equal(
          (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
          false,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          0,
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          0,
        );
      }
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      const s = new Searches(state, undefined as never);
      assert.equal(await s.reconcile(), 0);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [missingSource])).rows[0]
          .phase,
        "processing",
      );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("reconcile settles expired when completion waits on locked assets past expiry", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "processing",
        expires: "1 second",
      },
    );
    const blocker = await state.pool.connect();
    try {
      const s = new Searches(state, undefined as never);
      await blocker.query("begin");
      await blocker.query("lock table assets in access exclusive mode");
      const pending = s.reconcile();
      await wait(1500);
      await blocker.query("rollback");
      assert.equal(await pending, 1);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        "expired",
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
          [id],
        )).rows[0].n,
        0,
      );
      assert.equal(
        (await state.pool.query(
          "select count(*)::int n from search_log where request=$1 and code='EXPIRED'",
          [id],
        )).rows[0].n,
        1,
      );
      assert.equal(
        (await state.pool.query("select notified from requests where id=$1", [id])).rows[0].notified,
        false,
      );
      assert.equal((await state.pool.query("select count(*)::int n from notices")).rows[0].n, 0);
      const alerts = await state.pool.query("select request from search_alerts");
      assert.equal(alerts.rowCount, 1);
      assert.equal(alerts.rows[0].request, id);
    } finally {
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("retry extends expiry using actual update time after waiting on locked search", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const id = await reconcileFixture(
      state,
      [1],
      [{ unit: 1, state: "available", source: true }],
      {
        actor: "telegram:probe",
        data: { kind: "comic", name: "Probe", year: 2024, aliases: [] },
        phase: "searching",
        expires: "1 second",
      },
    );
    const blocker = await state.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select request from searches where request=$1 for update", [id]);
      const retry = state.tx((db) => control(db, "telegram:probe", `/retry ${id}`));
      await wait(1500);
      await blocker.query("rollback");
      const reply = await retry;
      assert.match(reply, /queued again/i);
      const row = (
        await state.pool.query(
          "select phase,expires>clock_timestamp()+interval '29 days' as extended from searches where request=$1",
          [id],
        )
      ).rows[0];
      assert.equal(row.phase, "searching");
      assert.equal(row.extended, true);
      assert.equal(
        (await state.pool.query("select count(*)::int n from search_alerts where sent is null")).rows[0]
          .n,
        0,
      );
      const sent: { actor: string; body: string; id: string }[] = [];
      const pipeline = reconcilePipeline(state, sent);
      try {
        await pipeline.deliver();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].id, id);
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          "complete",
        );
      } finally {
        await pipeline.close();
      }
    } finally {
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("deliver requires source evidence for active comic and manga completion paths", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const data = { kind: "comic", name: "Probe", year: 2024, aliases: [] };
    const blocked: { id: string; phase: string }[] = [];
    for (const phase of ["searching", "waiting", "review", "transferring"]) {
      blocked.push({
        id: await reconcileFixture(
          state,
          [1],
          [{ unit: 1, state: "available" }],
          { actor: "telegram:probe", data, phase },
        ),
        phase,
      });
    }
    blocked.push({
      id: await reconcileFixture(
        state,
        [1],
        [{ unit: 1, state: "available", source: true, sourceHash: false }],
        { actor: "telegram:probe", data, phase: "transferring" },
      ),
      phase: "transferring",
    });
    const valid = await reconcileFixture(
      state,
      [1, 2],
      [
        { unit: 1, state: "available", source: true },
        { unit: 2, state: "available", hash: null, coveredByUnit: 1 },
      ],
      { actor: "telegram:probe", data, phase: "review" },
    );
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      await pipeline.deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].id, valid);
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [valid])).rows[0].phase,
        "complete",
      );
      for (const item of blocked) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [item.id])).rows[0]
            .phase,
          item.phase,
        );
        assert.equal(
          (await state.pool.query("select notified from requests where id=$1", [item.id])).rows[0]
            .notified,
          false,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [item.id]))
            .rows[0].n,
          0,
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [item.id],
          )).rows[0].n,
          0,
        );
      }
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("generated and xkcd processing searches complete consistently through deliver and reconcile", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const generatedData = {
      kind: "comic",
      name: "Probe",
      year: 2024,
      aliases: [],
      generated: true,
    };
    const xkcdData = {
      id: "xkcd:sample",
      kind: "comic",
      name: "xkcd",
      year: 2006,
      released: 4,
      aliases: [],
    };
    const ready = { unit: 1, state: "available" };
    const generated = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data: generatedData,
      phase: "processing",
    });
    const xkcd = await reconcileFixture(state, [1], [ready], {
      actor: "telegram:probe",
      data: xkcdData,
      phase: "processing",
      titleId: "xkcd:sample",
    });
    const sent: { actor: string; body: string; id: string }[] = [];
    const pipeline = reconcilePipeline(state, sent);
    try {
      const s = new Searches(state, undefined as never);
      await pipeline.deliver();
      assert.equal(sent.length, 2);
      for (const id of [generated, xkcd]) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          "complete",
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          1,
        );
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          1,
        );
      }
      assert.equal(await s.reconcile(), 0);
      const generated2 = await reconcileFixture(
        state,
        [1],
        [ready],
        { actor: "telegram:probe", data: generatedData, phase: "processing" },
      );
      const xkcd2 = await reconcileFixture(
        state,
        [2],
        [{ unit: 2, state: "available" }],
        {
          actor: "telegram:probe",
          data: xkcdData,
          phase: "processing",
          titleId: "xkcd:sample",
        },
      );
      assert.equal(await s.reconcile(), 2);
      for (const id of [generated2, xkcd2]) {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
          "complete",
        );
        assert.equal(
          (await state.pool.query(
            "select count(*)::int n from search_log where request=$1 and code='COMPLETE'",
            [id],
          )).rows[0].n,
          1,
        );
      }
      assert.equal((await state.pool.query("select count(*)::int n from search_alerts")).rows[0].n, 0);
      await pipeline.deliver();
      assert.equal(sent.length, 4);
      for (const id of [generated2, xkcd2])
        assert.equal(
          (await state.pool.query("select count(*)::int n from notices where request=$1", [id])).rows[0]
            .n,
          1,
        );
    } finally {
      await pipeline.close();
    }
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
