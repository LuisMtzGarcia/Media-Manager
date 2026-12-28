import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { Searches } from "../packages/core/search";
import { Acquisition } from "../packages/core/acquire";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

test("search creation shares request transaction, replay and actor isolation", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    await state.migrate();
    await seedReadinessFixtures(state);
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
    }), undefined, { suggest: async () => null });
    const lookup = await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails");
    assert.match(lookup.text, /#1–4/);
    assert.deepEqual(
      await lookupRequests.handle("telegram:345", "1", "/lookup anilist Pacific Trails"),
      lookup,
    );
    assert.equal(calls, 1);
    assert.equal((await state.pool.query("select * from searches")).rowCount, 0);
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const actor of ["local", "telegram:12"]) {
      const first = await r.handle(actor, "1", "Download Superior Spider-Man 2013 comic");
      const choice = first.text.split("\n").find((line) => line.includes("2013"));
      assert.ok(choice, "expected a 2013 choice in: " + first.text);
      const pick = choice.match(/^(\d+)\./)?.[1];
      assert.ok(pick, "expected a numbered 2013 choice in: " + first.text);
      const [a, b] = await Promise.all([r.handle(actor, "2", pick), r.handle(actor, "2", pick)]);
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

test("search reconcile completes only fulfilled stale processing, idempotently", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const mk = async (units: number[], assets: { unit: number; state: string; source?: boolean; hashMatch?: boolean }[]) => {
      const id = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query("insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])", [id, title, `{${units.join(",")}}`]);
      await state.pool.query("insert into searches(request,phase,enabled,due) values($1,'processing',true,now()-interval '1 hour')", [id]);
      for (const a of assets) {
        const aid = crypto.randomUUID();
        await state.pool.query("insert into assets(id,title,season,unit,state,hash) values($1,$2,1,$3,$4,$5)", [aid, title, a.unit, a.state, title + "-" + a.unit]);
        if (a.source) await state.pool.query("insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')", [aid, a.hashMatch === false ? "wrong" : title + "-" + a.unit]);
      }
      return id;
    };
    const ready = { unit: 1, state: "available", source: true };
    const fulfilled = await mk([1, 2], [ready, { unit: 2, state: "available", source: true }]);
    const missing = await mk([1, 2], [ready]);
    const nonready = await mk([1, 2], [ready, { unit: 2, state: "held" }]);
    const needsSource = await mk([1], [{ unit: 1, state: "needs_source" }]);
    const noEvidence = await mk([1], [{ unit: 1, state: "available" }]);
    const badHash = await mk([1], [{ unit: 1, state: "available", source: true, hashMatch: false }]);
    const s = new Searches(state, undefined as never);
    // Two concurrent runs competing for the single eligible row.
    const [a, b] = await Promise.all([s.reconcile(), s.reconcile()]);
    assert.equal(a + b, 1);
    assert.equal((await state.pool.query("select phase from searches where request=$1", [fulfilled])).rows[0].phase, "complete");
    for (const id of [missing, nonready, needsSource, noEvidence, badHash])
      assert.equal((await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase, "processing");
    assert.equal(await s.reconcile(), 0);
    assert.equal((await state.pool.query("select count(*)::int n from search_log where code='COMPLETE'")).rows[0].n, 1);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile treats bound as finished but blocks active imports and unverified units", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    type AssetSpec = { unit: number; state: string; source?: boolean; hashMatch?: boolean };
    const mk = async (
      units: number[],
      assets: AssetSpec[],
      opts: {
        phase?: string;
        enabled?: boolean;
        expired?: boolean;
        steps?: { unit: number; state: string }[];
        posts?: { unit: number; state: string }[];
      } = {},
    ) => {
      const id = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [id, title, `{${units.join(",")}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,$2,$3,now()-interval '1 hour',case when $4 then now()-interval '1 hour' else now()+interval '30 days' end)",
        [id, opts.phase ?? "processing", opts.enabled ?? true, opts.expired ?? false],
      );
      const byUnit = new Map<number, string>();
      for (const a of assets) {
        const aid = crypto.randomUUID();
        byUnit.set(a.unit, aid);
        await state.pool.query(
          "insert into assets(id,title,season,unit,state,hash) values($1,$2,1,$3,$4,$5)",
          [aid, title, a.unit, a.state, title + "-" + a.unit],
        );
        if (a.source)
          await state.pool.query(
            "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
            [aid, a.hashMatch === false ? "wrong" : title + "-" + a.unit],
          );
      }
      if (opts.steps?.length || opts.posts?.length)
        await state.pool.query(
          "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}','{}',0)",
          [id],
        );
      for (const st of opts.steps ?? [])
        await state.pool.query(
          "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,'k',$3,0)",
          [byUnit.get(st.unit), id, st.state],
        );
      for (const pt of opts.posts ?? [])
        await state.pool.query(
          "insert into post_transfers(asset,request,key,revision,state) values($1,$2,'k',0,$3)",
          [byUnit.get(pt.unit), id, pt.state],
        );
      return id;
    };
    const ready: AssetSpec = { unit: 1, state: "available", source: true };
    const finished = await mk([1], [ready], { steps: [{ unit: 1, state: "bound" }] });
    const activePost = await mk([1], [ready], {
      steps: [{ unit: 1, state: "bound" }],
      posts: [{ unit: 1, state: "working" }],
    });
    const activeStep = await mk(
      [1, 2],
      [ready, { unit: 2, state: "available", source: true }],
      { steps: [{ unit: 1, state: "bound" }, { unit: 2, state: "planned" }] },
    );
    const missing = await mk([1, 2], [ready], { steps: [{ unit: 1, state: "bound" }] });
    const failed = await mk([1], [{ unit: 1, state: "held", source: true }], {
      steps: [{ unit: 1, state: "bound" }],
    });
    const queued = await mk([1], [{ unit: 1, state: "queued", source: true }], {
      steps: [{ unit: 1, state: "bound" }],
    });
    const cancelled = await mk([1], [ready], {
      phase: "cancelled",
      steps: [{ unit: 1, state: "bound" }],
    });
    const disabled = await mk([1], [ready], {
      enabled: false,
      steps: [{ unit: 1, state: "bound" }],
    });
    const expired = await mk([1], [ready], {
      expired: true,
      steps: [{ unit: 1, state: "bound" }],
    });
    const s = new Searches(state, undefined as never);
    const [a, b] = await Promise.all([s.reconcile(), s.reconcile()]);
    assert.equal(a + b, 1);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [finished])).rows[0].phase,
      "complete",
    );
    for (const id of [activePost, activeStep, missing, failed, queued, cancelled, disabled, expired])
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
        id === cancelled ? "cancelled" : "processing",
      );
    assert.equal(await s.reconcile(), 0);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("acquisition reconcile repairs bound rows only with verified asset and source evidence", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const mk = async (opts: {
      step: string;
      asset: string;
      source?: "match" | "wrong" | "none";
      hash?: string;
    }) => {
      const id = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      const hash = opts.hash ?? title + "-hash";
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
        [id, title],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,'transferring',true,now(),now()+interval '30 days')",
        [id],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,'k',$2,'{}',0,true)",
        [id, JSON.stringify({ infoHash: "a".repeat(40), provider: "prowlarr", seeds: 5 })],
      );
      const asset = crypto.randomUUID();
      await state.pool.query(
        "insert into assets(id,title,season,unit,state,hash) values($1,$2,1,1,$3,$4)",
        [asset, title, opts.asset, hash],
      );
      if (opts.source && opts.source !== "none")
        await state.pool.query(
          "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
          [asset, opts.source === "match" ? hash : "wrong-" + hash],
        );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,'k',$3,0)",
        [asset, id, opts.step],
      );
      return { request: id, asset };
    };
    const repairedQueued = await mk({ step: "checking", asset: "queued", source: "match" });
    const repairedAvailable = await mk({ step: "checking", asset: "available", source: "match" });
    const missingSource = await mk({ step: "checking", asset: "queued", source: "none" });
    const wrongSource = await mk({ step: "checking", asset: "queued", source: "wrong" });
    const stillNeeds = await mk({ step: "checking", asset: "needs_source", source: "match" });
    const stopped = await mk({ step: "stopped", asset: "queued", source: "match" });
    const failed = await mk({ step: "failed", asset: "queued", source: "match" });
    const acquisition = new Acquisition(
      state,
      {} as Storage,
      { stop: async () => undefined } as unknown as QBittorrent,
    );
    await acquisition.reconcile();
    const stepOf = async (asset: string) =>
      (await state.pool.query("select state from acquisition_steps where asset=$1", [asset]))
        .rows[0].state as string;
    assert.equal(await stepOf(repairedQueued.asset), "bound");
    assert.equal(await stepOf(repairedAvailable.asset), "bound");
    assert.equal(await stepOf(missingSource.asset), "checking");
    assert.equal(await stepOf(wrongSource.asset), "checking");
    assert.equal(await stepOf(stillNeeds.asset), "checking");
    assert.equal(await stepOf(stopped.asset), "stopped");
    assert.equal(await stepOf(failed.asset), "failed");
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
