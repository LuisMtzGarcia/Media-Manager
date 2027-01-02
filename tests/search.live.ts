import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { seedReadinessFixtures } from "./readiness-fixtures";
import {
  Searches,
  classifyTransferFailure,
  type Job,
  type Transport,
} from "../packages/core/search";
import { Acquisition } from "../packages/core/acquire";
import { control } from "../packages/core/controls";
import { manifest, authorizedHits } from "../packages/core/grants";
import { fingerprint } from "../packages/core/selection";
import type { Title } from "../packages/core/catalog";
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
      if (opts.enabled === false)
        await state.pool.query(
          "insert into search_log(request,code,detail) values($1,'ACQUISITION_DISABLED','Acquisition disabled for this request only; discovery remains active and follows are unchanged.')",
          [id],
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

test("hash ownership busy checks include active staging states and ignore bound steps", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:busy-ownership",
      name: "Busy Ownership",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const seed = async (
      unit: number,
      step: string,
      opts: { phase?: string; release?: unknown; key?: string; accepted?: boolean } = {},
    ) => {
      const request = crypto.randomUUID();
      const asset = crypto.randomUUID();
      const discoveryKey = opts.key ?? "k-" + unit;
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [request, title.id, `{${unit}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,$2,true,now()-interval '1 hour',now()+interval '30 days',1,0)",
        [request, opts.phase ?? "transferring"],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
        [asset, title.id, unit],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,$5)",
        [
          request,
          discoveryKey,
          JSON.stringify(opts.release ?? {}),
          JSON.stringify({ key: discoveryKey, outcome: "accept", reasons: [], units: [unit], quality: 0 }),
          opts.accepted ?? true,
        ],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,$3,$4,0)",
        [asset, request, discoveryKey, step],
      );
      return { request, asset };
    };
    let unit = 1;
    let caseIndex = 0;
    for (const active of ["preparing", "predownloading", "prestaged", "prestop"]) {
      const hash = "b".repeat(39) + (caseIndex++).toString(16);
      const targetUnit = unit++;
      const otherUnit = unit++;
      const grant = manifest([
        {
          title: title.id,
          year: 2026,
          kind: "movie",
          season: 1,
          unit: targetUnit,
          issuer: "Synthetic Studio",
          authorized: true,
          name: "Busy Ownership 2026 1080p",
          bytes: 100,
          sha256: "a".repeat(64),
          via: { type: "torrent", hash, index: 0, path: "Busy.Ownership.2026.mkv" },
        },
      ])[0];
      const hit = authorizedHits({ data: title, season: 1, units: [targetUnit] }, [grant])[0];
      const key = fingerprint(hit);
      const target = await seed(targetUnit, "planned", { release: hit, key, accepted: true });
      await seed(otherUnit, active, {
        release: { infoHash: hash, provider: "prowlarr", seeds: 5 },
        key: "other-" + active,
        accepted: true,
      });
      const jobs: Job[] = [];
      const transport: Transport = {
        transfer: async (job) => {
          jobs.push(job);
          return "pending";
        },
        stop: async () => undefined,
      };
      const searches = new Searches(state, transport, undefined, async () => [grant]);
      await searches.run(target.request);
      assert.equal(jobs.length, 0, active);
      const summary = (
        await state.pool.query("select summary from searches where request=$1", [target.request])
      ).rows[0].summary as string;
      assert.match(summary, /Another transfer or pre-verification staging step/, active);
    }
    const hash = "b".repeat(39) + (caseIndex++).toString(16);
    const targetUnit = unit++;
    const otherUnit = unit++;
    const grant = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: targetUnit,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Busy Ownership 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash, index: 0, path: "Busy.Ownership.2026.mkv" },
      },
    ])[0];
    const hit = authorizedHits({ data: title, season: 1, units: [targetUnit] }, [grant])[0];
    const key = fingerprint(hit);
    const target = await seed(targetUnit, "planned", { release: hit, key, accepted: true });
    await seed(otherUnit, "bound", {
      release: { infoHash: hash, provider: "prowlarr", seeds: 5 },
      key: "other-bound",
      accepted: true,
    });
    const jobs: Job[] = [];
    const transport: Transport = {
      transfer: async (job) => {
        jobs.push(job);
        return "pending";
      },
      stop: async () => undefined,
    };
    await new Searches(state, transport, undefined, async () => [grant]).run(target.request);
    assert.equal(jobs.length, 1);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("processing searches expire first, recheck bounded, and report held or unverified units", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const mk = async (opts: {
      phase?: string;
      expired?: boolean;
      asset: { state: string; hash?: string | null; source?: boolean; last_error?: string | null };
      parentAsset?: { state: string; hash?: string | null; source?: boolean };
      covered?: boolean;
      step?: string;
    }) => {
      const id = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
        [id, title],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,$2,true,now()-interval '1 hour',case when $3 then now()-interval '1 hour' else now()+interval '30 days' end)",
        [id, opts.phase ?? "processing", opts.expired ?? false],
      );
      let parentId: string | undefined;
      if (opts.parentAsset) {
        parentId = crypto.randomUUID();
        const hash = opts.parentAsset.hash === undefined ? title + "-parent" : opts.parentAsset.hash;
        await state.pool.query(
          "insert into assets(id,title,season,unit,state,hash) values($1,$2,1,2,$3,$4)",
          [parentId, title, opts.parentAsset.state, hash],
        );
        if (opts.parentAsset.source && hash)
          await state.pool.query(
            "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
            [parentId, hash],
          );
      }
      const assetId = crypto.randomUUID();
      const hash = opts.asset.hash === undefined ? title + "-asset" : opts.asset.hash;
      await state.pool.query(
        "insert into assets(id,title,season,unit,state,hash,last_error,covered_by) values($1,$2,1,1,$3,$4,$5,$6)",
        [assetId, title, opts.asset.state, hash, opts.asset.last_error ?? null, opts.covered ? parentId : null],
      );
      if (opts.asset.source && hash)
        await state.pool.query(
          "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
          [assetId, hash],
        );
      if (opts.step) {
        await state.pool.query(
          "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}','{}',0)",
          [id],
        );
        await state.pool.query(
          "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,'k',$3,0)",
          [assetId, id, opts.step],
        );
      }
      return id;
    };
    const searches = new Searches(state, undefined as never);
    const expired = await mk({
      phase: "waiting",
      expired: true,
      asset: { state: "held", last_error: "CHECKSUM" },
    });
    await searches.run(expired);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [expired])).rows[0]
        .phase,
      "expired",
    );
    const held = await mk({ asset: { state: "held", last_error: "CHECKSUM" } });
    await searches.run(held);
    const heldRow = (
      await state.pool.query("select phase,summary,due>now() future from searches where request=$1", [
        held,
      ])
    ).rows[0];
    assert.equal(heldRow.phase, "review");
    assert.match(heldRow.summary, /held|CHECKSUM/i);
    assert.equal(heldRow.future, true);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_alerts where request=$1", [held]))
        .rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from item_notices where kind='held'")).rows[0]
        .n,
      1,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and mid like 'held:%'",
        )
      ).rows[0].n,
      1,
    );
    await state.pool.query("update searches set due=now()-interval '1 hour' where request=$1", [
      held,
    ]);
    await searches.run(held);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_alerts where request=$1", [held]))
        .rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int n from item_notices where kind='held'")).rows[0]
        .n,
      1,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from actor_notices where actor='local' and mid like 'held:%'",
        )
      ).rows[0].n,
      1,
    );
    const unverified = await mk({ asset: { state: "available", source: false } });
    await searches.run(unverified);
    const unverifiedRow = (
      await state.pool.query("select phase,summary from searches where request=$1", [unverified])
    ).rows[0];
    assert.equal(unverifiedRow.phase, "review");
    assert.match(unverifiedRow.summary, /verif/i);
    const covered = await mk({
      asset: { state: "available", hash: null },
      parentAsset: { state: "available", source: true },
      covered: true,
    });
    await searches.run(covered);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [covered])).rows[0]
        .phase,
      "complete",
    );
    const coveredHeld = await mk({
      asset: { state: "available", hash: null },
      parentAsset: { state: "held", source: true },
      covered: true,
    });
    await searches.run(coveredHeld);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [coveredHeld]))
        .rows[0].phase,
      "review",
    );
    const active = await mk({ asset: { state: "queued" }, step: "planned" });
    await searches.run(active);
    const activeRow = (
      await state.pool.query("select phase,summary,due>now() future from searches where request=$1", [
        active,
      ])
    ).rows[0];
    assert.equal(activeRow.phase, "processing");
    assert.equal(activeRow.future, true);
    assert.match(activeRow.summary, /Waiting for library verification/);
    assert.equal(
      (await state.pool.query("select count(*)::int n from search_alerts where request=$1", [
        active,
      ])).rows[0].n,
      0,
    );
    const queued = await mk({ asset: { state: "queued" } });
    await searches.run(queued);
    const queuedRow = (
      await state.pool.query("select phase,due>now() future from searches where request=$1", [
        queued,
      ])
    ).rows[0];
    assert.equal(queuedRow.phase, "processing");
    assert.equal(queuedRow.future, true);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("search reconcile accepts covered units only through a verified available parent", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const mk = async (opts: {
      units: number[];
      parent: {
        state: string;
        hash?: string | null;
        source?: "match" | "wrong" | "none";
        season?: number;
      };
      child: { state: string; hash?: string | null; covered?: boolean };
      step?: { state: string };
    }) => {
      const id = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [id, title, `{${opts.units.join(",")}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,'processing',true,now()-interval '1 hour',now()+interval '30 days')",
        [id],
      );
      const parentId = crypto.randomUUID();
      const parentHash = opts.parent.hash === undefined ? title + "-parent" : opts.parent.hash;
      await state.pool.query(
        "insert into assets(id,title,season,unit,state,hash) values($1,$2,$5,1,$3,$4)",
        [parentId, title, opts.parent.state, parentHash, opts.parent.season ?? 1],
      );
      if (opts.parent.source && opts.parent.source !== "none" && parentHash)
        await state.pool.query(
          "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'t',1,'{}')",
          [parentId, opts.parent.source === "match" ? parentHash : "wrong-" + parentHash],
        );
      const childId = crypto.randomUUID();
      const childHash = opts.child.hash === undefined ? title + "-child" : opts.child.hash;
      await state.pool.query(
        "insert into assets(id,title,season,unit,state,hash,covered_by) values($1,$2,1,2,$3,$4,$5)",
        [childId, title, opts.child.state, childHash, opts.child.covered === false ? null : parentId],
      );
      if (opts.step) {
        await state.pool.query(
          "insert into discoveries(request,key,release,decision,attempt) values($1,'k','{}','{}',0)",
          [id],
        );
        await state.pool.query(
          "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,'k',$3,0)",
          [childId, id, opts.step.state],
        );
      }
      return id;
    };
    const readyParent = { state: "available", source: "match" as const };
    const coveredChild = { state: "available", hash: null, covered: true };
    const both = await mk({ units: [1, 2], parent: readyParent, child: coveredChild });
    const childOnly = await mk({ units: [2], parent: readyParent, child: coveredChild });
    const parentHeld = await mk({
      units: [2],
      parent: { state: "held", source: "match" },
      child: coveredChild,
    });
    const parentNoHash = await mk({
      units: [2],
      parent: { state: "available", hash: null, source: "none" },
      child: coveredChild,
    });
    const parentWrongSource = await mk({
      units: [2],
      parent: { state: "available", source: "wrong" },
      child: coveredChild,
    });
    const parentWrongSeason = await mk({
      units: [2],
      parent: { state: "available", source: "match", season: 2 },
      child: coveredChild,
    });
    const childHeld = await mk({
      units: [2],
      parent: readyParent,
      child: { state: "held", hash: null, covered: true },
    });
    const failedStep = await mk({
      units: [2],
      parent: readyParent,
      child: coveredChild,
      step: { state: "failed" },
    });
    const activeStep = await mk({
      units: [2],
      parent: readyParent,
      child: coveredChild,
      step: { state: "planned" },
    });
    const s = new Searches(state, undefined as never);
    const completed = await s.reconcile();
    assert.equal(completed, 3);
    for (const id of [both, childOnly, failedStep])
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0]
          .phase,
        "complete",
      );
    for (const id of [
      parentHeld,
      parentNoHash,
      parentWrongSource,
      parentWrongSeason,
      childHeld,
      activeStep,
    ])
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [id])).rows[0]
          .phase,
        "processing",
      );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("terminal staging steps do not block search retry while active and owner-stopped steps do", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:terminal-staging",
      name: "Terminal Staging",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    let unit = 1;
    const seed = async (step: string, error: string | null) => {
      const targetUnit = unit++;
      const hash = "e".repeat(39) + targetUnit.toString(16);
      const grant = manifest([
        {
          title: title.id,
          year: 2026,
          kind: "movie",
          season: 1,
          unit: targetUnit,
          issuer: "Synthetic Studio",
          authorized: true,
          name: "Terminal Staging 2026 1080p",
          bytes: 100,
          sha256: "a".repeat(64),
          via: { type: "torrent", hash, index: 0, path: "Terminal.Staging.2026.mkv" },
        },
      ])[0];
      const hit = authorizedHits({ data: title, season: 1, units: [targetUnit] }, [grant])[0];
      const key = fingerprint(hit);
      const request = crypto.randomUUID();
      const asset = crypto.randomUUID();
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [request, title.id, `{${targetUnit}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
        [request],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
        [asset, title.id, targetUnit],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
        [
          request,
          key,
          JSON.stringify(hit),
          JSON.stringify({ key, outcome: "accept", reasons: [], units: [targetUnit], quality: 0 }),
        ],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,revision,error) values($1,$2,$3,$4,0,$5)",
        [asset, request, key, step, error],
      );
      return { request, asset, grant };
    };
    for (const terminal of ["prestopped", "prefailed"]) {
      const seeded = await seed(terminal, terminal === "prefailed" ? "STALLED" : null);
      const jobs: Job[] = [];
      const transport: Transport = {
        transfer: async (job) => {
          jobs.push(job);
          return "pending";
        },
        stop: async () => undefined,
      };
      await new Searches(state, transport, undefined, async () => [seeded.grant]).run(
        seeded.request,
      );
      assert.equal(jobs.length, 1, terminal);
      assert.equal(
        (
          await state.pool.query("select state from acquisition_steps where asset=$1", [
            seeded.asset,
          ])
        ).rows[0].state,
        "planned",
        terminal,
      );
    }
    const active = await seed("preparing", null);
    const activeJobs: Job[] = [];
    await new Searches(
      state,
      {
        transfer: async (job) => {
          activeJobs.push(job);
          return "pending";
        },
        stop: async () => undefined,
      },
      undefined,
      async () => [active.grant],
    ).run(active.request);
    assert.equal(activeJobs.length, 0);
    const stopped = await seed("prestopped", "REVOKED");
    const stoppedJobs: Job[] = [];
    await new Searches(
      state,
      {
        transfer: async (job) => {
          stoppedJobs.push(job);
          return "pending";
        },
        stop: async () => undefined,
      },
      undefined,
      async () => [stopped.grant],
    ).run(stopped.request);
    assert.equal(stoppedJobs.length, 0);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [stopped.request]))
        .rows[0].phase,
      "review",
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("temporary transfer errors retry with growing minute delays and final errors reject", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:transfer-classifier",
      name: "Transfer Classifier",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    let unit = 1;
    const seed = async () => {
      const targetUnit = unit++;
      const hash = "f".repeat(39) + targetUnit.toString(16);
      const grant = manifest([
        {
          title: title.id,
          year: 2026,
          kind: "movie",
          season: 1,
          unit: targetUnit,
          issuer: "Synthetic Studio",
          authorized: true,
          name: "Transfer Classifier 2026 1080p",
          bytes: 100,
          sha256: "a".repeat(64),
          via: { type: "torrent", hash, index: 0, path: "Transfer.Classifier.2026.mkv" },
        },
      ])[0];
      const hit = authorizedHits({ data: title, season: 1, units: [targetUnit] }, [grant])[0];
      const key = fingerprint(hit);
      const request = crypto.randomUUID();
      const asset = crypto.randomUUID();
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [request, title.id, `{${targetUnit}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
        [request],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
        [asset, title.id, targetUnit],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
        [
          request,
          key,
          JSON.stringify(hit),
          JSON.stringify({ key, outcome: "accept", reasons: [], units: [targetUnit], quality: 0 }),
        ],
      );
      return { request, asset, grant, key };
    };
    const stops: string[] = [];
    const runWith = async (seeded: Awaited<ReturnType<typeof seed>>, code: string) => {
      const transport: Transport = {
        transfer: async () => {
          throw Error(code);
        },
        stop: async (job) => {
          stops.push(job.key);
        },
      };
      await new Searches(state, transport, undefined, async () => [seeded.grant]).run(
        seeded.request,
      );
    };
    const temporary = await seed();
    const expectedDelays = [300, 600, 1200, 2400, 4800, 9600, 14400, 14400];
    for (let attempt = 1; attempt <= expectedDelays.length; attempt++) {
      await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
        temporary.request,
      ]);
      await runWith(temporary, "PROVIDER_HTTP_5XX");
      const row = (
        await state.pool.query(
          "select s.phase,s.summary,extract(epoch from s.due-now())::int delay,d.rejected,d.reject_source,d.priority,a.failures,a.error,a.state step_state,(select count(*)::int from search_alerts where request=s.request) alerts from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
          [temporary.request, temporary.key],
        )
      ).rows[0];
      assert.equal(row.phase, "transferring");
      assert.equal(row.rejected, false, String(attempt));
      assert.equal(row.failures, attempt, String(attempt));
      assert.notEqual(row.step_state, "failed", String(attempt));
      assert.ok(
        row.delay >= expectedDelays[attempt - 1] - 10 &&
          row.delay <= expectedDelays[attempt - 1] + 2,
        "attempt " + attempt + " delay " + row.delay,
      );
      if (attempt < expectedDelays.length) {
        assert.match(row.summary, new RegExp("retry " + attempt));
        assert.equal(row.priority, 0);
        assert.equal(row.alerts, 0);
      } else {
        assert.equal(row.error, "PROVIDER_TEMPORARY");
        assert.equal(row.priority, 1000);
        assert.match(row.summary, /temporarily unavailable/i);
        assert.equal(row.alerts, 1);
      }
    }
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      temporary.request,
    ]);
    await runWith(temporary, "PROVIDER_HTTP_5XX");
    const repeated = (
      await state.pool.query(
        "select d.rejected,d.priority,a.error,(select count(*)::int from search_alerts where request=s.request) alerts from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [temporary.request, temporary.key],
      )
    ).rows[0];
    assert.equal(repeated.rejected, false);
    assert.equal(repeated.error, "PROVIDER_TEMPORARY");
    assert.equal(repeated.priority, 1000);
    assert.equal(repeated.alerts, 1, "owner is told once");
    assert.deepEqual(stops, [], "slow retry of the only source must not stop it");
    for (const code of [
      "PROVIDER_HTTP_4XX",
      "BAD_MAGIC_NO_LENGTH",
      "BAD_MAGIC_WRONG_TYPE",
      "BAD_MAGIC",
      "CHECKSUM",
      "BAD_MANIFEST",
      "UNSAFE_FILE",
    ]) {
      const seeded = await seed();
      await runWith(seeded, code);
      const row = (
        await state.pool.query(
          "select s.phase,s.summary,d.rejected,d.reject_source,a.state step_state,a.error,a.failures,a.progress from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
          [seeded.request, seeded.key],
        )
      ).rows[0];
      assert.equal(row.rejected, true, code);
      assert.equal(row.reject_source, "auto", code);
      assert.equal(row.step_state, "failed", code);
      assert.equal(row.error, code, code);
      assert.equal(row.failures, 0, code);
      assert.equal(Number(row.progress), 0, code);
      assert.equal(row.phase, "transferring", code);
      assert.match(
        row.summary,
        code === "PROVIDER_HTTP_4XX"
          ? /Evaluating alternatives after a permanent provider HTTP error/
          : new RegExp("Evaluating alternatives after " + code),
        code,
      );
    }
    for (const code of [
      "PROVIDER_HTTP",
      "BAD_MAGIC_HTML",
      "INTERRUPTED",
      "TRANSFER_INTERRUPTED",
      "PROVIDER_AUTH",
    ]) {
      const seeded = await seed();
      await runWith(seeded, code);
      const row = (
        await state.pool.query(
          "select s.summary,extract(epoch from s.due-now())::int delay,d.rejected,a.failures from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
          [seeded.request, seeded.key],
        )
      ).rows[0];
      assert.match(row.summary, /retry 1/, code);
      assert.ok(row.delay >= 290, code + " delay " + row.delay);
      assert.equal(row.rejected, false, code);
      assert.equal(row.failures, 1, code);
    }
    const providerHttp = await seed();
    await runWith(providerHttp, "PROVIDER_HTTP");
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      providerHttp.request,
    ]);
    await runWith(providerHttp, "PROVIDER_HTTP");
    const backingOff = (
      await state.pool.query(
        "select s.phase,s.summary,extract(epoch from s.due-now())::int delay,d.rejected,a.state step_state,a.error,a.failures from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [providerHttp.request, providerHttp.key],
      )
    ).rows[0];
    assert.equal(backingOff.phase, "transferring");
    assert.equal(backingOff.rejected, false);
    assert.equal(backingOff.step_state, "planned");
    assert.equal(backingOff.error, "PROVIDER_HTTP");
    assert.equal(backingOff.failures, 2);
    assert.match(backingOff.summary, /PROVIDER_HTTP · retry 2/);
    assert.ok(backingOff.delay >= 590, "second delay " + backingOff.delay);
    const recoveredHash = crypto.randomUUID().replaceAll("-", "").repeat(2);
    await state.pool.query("update assets set hash=$2 where id=$1", [
      providerHttp.asset,
      recoveredHash,
    ]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'Synthetic',100,'{}')",
      [providerHttp.asset, recoveredHash],
    );
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      providerHttp.request,
    ]);
    const recovered: Transport = {
      transfer: async () => "bound",
      stop: async () => undefined,
    };
    await new Searches(state, recovered, undefined, async () => [providerHttp.grant]).run(
      providerHttp.request,
    );
    const bound = (
      await state.pool.query(
        "select s.summary,d.rejected,a.state step_state,a.error,a.failures from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [providerHttp.request, providerHttp.key],
      )
    ).rows[0];
    assert.equal(bound.step_state, "bound");
    assert.equal(bound.error, null);
    assert.equal(bound.failures, 0);
    assert.equal(bound.rejected, false);
    assert.match(bound.summary, /Verified unit \d+ queued for publication/);
    const exhausted = await seed();
    await runWith(exhausted, "PROVIDER_HTTP_5XX");
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      exhausted.request,
    ]);
    await runWith(exhausted, "PROVIDER_HTTP_5XX");
    const beforePermanent = (
      await state.pool.query(
        "select failures,error,state from acquisition_steps where asset=$1",
        [exhausted.asset],
      )
    ).rows[0];
    assert.equal(beforePermanent.failures, 2);
    assert.equal(beforePermanent.error, "PROVIDER_HTTP_5XX");
    assert.notEqual(beforePermanent.state, "failed");
    await state.pool.query("update acquisition_steps set progress=2048 where asset=$1", [
      exhausted.asset,
    ]);
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      exhausted.request,
    ]);
    await runWith(exhausted, "PROVIDER_HTTP_4XX");
    const permanent = (
      await state.pool.query(
        `select s.phase,s.summary,d.rejected,d.reject_source,a.state step_state,a.error,a.failures,a.progress,
                (select detail from search_log where request=s.request and code='PROVIDER_HTTP_4XX' order by id desc limit 1) detail
         from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1`,
        [exhausted.request, exhausted.key],
      )
    ).rows[0];
    assert.equal(permanent.phase, "transferring");
    assert.equal(permanent.rejected, true);
    assert.equal(permanent.reject_source, "auto");
    assert.equal(permanent.step_state, "failed");
    assert.equal(permanent.error, "PROVIDER_HTTP_4XX");
    assert.equal(permanent.failures, 0);
    assert.equal(Number(permanent.progress), 0);
    assert.match(permanent.summary, /Evaluating alternatives after a permanent provider HTTP error/);
    assert.match(permanent.detail, /the provider returned a permanent HTTP error/);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("PROVIDER_TEMPORARY tries another allowed source, asks the owner, or waits slowly", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:temporary-alternatives",
      name: "Temporary Alternatives",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const grants = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Temporary Alternatives 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash: "b".repeat(40), index: 0, path: "Temporary.Alternatives.2026.mkv" },
      },
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Temporary Alternatives 2026 720p",
        bytes: 90,
        sha256: "c".repeat(64),
        via: { type: "torrent", hash: "d".repeat(40), index: 0, path: "Temporary.Alternatives.2026.720p.mkv" },
      },
    ]);
    const [hit, otherHit] = authorizedHits({ data: title, season: 1, units: [1] }, grants);
    const key = fingerprint(hit);
    const otherKey = fingerprint(otherHit);
    assert.notEqual(key, otherKey);
    const request = crypto.randomUUID();
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
      [request],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted,priority) values($1,$2,$3,$4,1,true,0),($1,$5,$6,$7,1,false,500)",
      [
        request,
        key,
        JSON.stringify(hit),
        JSON.stringify({ key, outcome: "accept", reasons: [], units: [1], quality: 0 }),
        otherKey,
        JSON.stringify(otherHit),
        JSON.stringify({ key: otherKey, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    const calls: string[] = [];
    const transport: Transport = {
      transfer: async (job) => {
        calls.push(job.key);
        if (job.key === key) {
          await state.pool.query(
            "update discoveries set priority=priority+1000 where request=$1 and key=$2",
            [request, key],
          );
          throw Error("PROVIDER_TEMPORARY");
        }
        return "bound";
      },
      stop: async () => undefined,
    };
    const searches = new Searches(state, transport, undefined, async () => grants);
    await searches.run(request);
    const first = (
      await state.pool.query(
        "select s.phase,s.summary,d.rejected from searches s join discoveries d on d.request=s.request and d.key=$2 where s.request=$1",
        [request, key],
      )
    ).rows[0];
    assert.equal(first.phase, "transferring");
    assert.match(first.summary, /Evaluating alternatives after PROVIDER_TEMPORARY/);
    assert.equal(first.rejected, false);
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      request,
    ]);
    await searches.run(request);
    const asked = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0];
    assert.equal(asked.phase, "review");
    assert.match(asked.summary, /Approve once with \/approve/);
    assert.deepEqual(calls, [key], "unapproved alternative must not start");
    await state.pool.query(
      "update discoveries set accepted=true where request=$1 and key=$2",
      [request, otherKey],
    );
    await state.pool.query(
      "update searches set phase='transferring',due=now()-interval '1 second' where request=$1",
      [request],
    );
    await searches.run(request);
    const after = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0];
    assert.deepEqual(calls, [key, otherKey], JSON.stringify(after));

    const soloTitle: Title = {
      id: "tmdb:temporary-solo",
      name: "Temporary Solo",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, soloTitle));
    const soloGrant = manifest([
      {
        title: soloTitle.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Temporary Solo 2026 1080p",
        bytes: 100,
        sha256: "e".repeat(64),
        via: { type: "torrent", hash: "f".repeat(40), index: 0, path: "Temporary.Solo.2026.mkv" },
      },
    ])[0];
    const soloHit = authorizedHits({ data: soloTitle, season: 1, units: [1] }, [soloGrant])[0];
    const soloKey = fingerprint(soloHit);
    const soloRequest = crypto.randomUUID();
    const soloAsset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [soloRequest, soloTitle.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
      [soloRequest],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [soloAsset, soloTitle.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
      [
        soloRequest,
        soloKey,
        JSON.stringify(soloHit),
        JSON.stringify({ key: soloKey, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    await state.pool.query(
      "insert into acquisition_steps(asset,request,key,state,revision,failures,error,changed) values($1,$2,$3,'planned',0,8,'PROVIDER_TEMPORARY',now()+interval '4 hours')",
      [soloAsset, soloRequest, soloKey],
    );
    const solo: Transport = {
      transfer: async () => {
        throw Error("PROVIDER_TEMPORARY");
      },
      stop: async () => undefined,
    };
    await new Searches(state, solo, undefined, async () => [soloGrant]).run(soloRequest);
    const waiting = (
      await state.pool.query(
        "select s.summary,extract(epoch from s.due-now())::int delay,d.rejected,a.failures,(select count(*)::int from search_alerts where request=s.request) alerts from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [soloRequest, soloKey],
      )
    ).rows[0];
    assert.equal(waiting.rejected, false);
    assert.equal(waiting.failures, 8, "exhausted failure is not counted twice");
    assert.match(waiting.summary, /temporarily unavailable/i);
    assert.ok(waiting.delay >= 14000, "slow retry follows stored time: " + waiting.delay);
    assert.equal(waiting.alerts, 1);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("acquisition reconcile hash ownership includes active staging states", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const hash = "c".repeat(40);
    const seed = async (unit: number, step: string, phase: string, releaseHash = hash) => {
      const request = crypto.randomUUID();
      const asset = crypto.randomUUID();
      const title = "rec-" + crypto.randomUUID().slice(0, 8);
      await state.pool.query("insert into titles(id,data) values($1,'{}')", [title]);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
        [request, title, `{${unit}}`],
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,$2,true,now(),now()+interval '30 days')",
        [request, phase],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
        [asset, title, unit],
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,'k',$2,'{}',0,true)",
        [request, JSON.stringify({ infoHash: releaseHash, provider: "prowlarr", seeds: 5 })],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,'k',$3,0)",
        [asset, request, step],
      );
      return { request, asset };
    };
    for (const active of ["preparing", "predownloading", "prestaged", "prestop"]) {
      const invalid = await seed(1, "checking", "cancelled");
      await seed(2, active, "transferring");
      const stops: string[] = [];
      const acquisition = new Acquisition(
        state,
        {} as Storage,
        { stop: async (_storage: unknown, value: string) => stops.push(value) } as unknown as QBittorrent,
      );
      await acquisition.reconcile();
      assert.deepEqual(stops, [], active);
      assert.equal(
        (
          await state.pool.query("select state from acquisition_steps where asset=$1", [
            invalid.asset,
          ])
        ).rows[0].state,
        "stopped",
      );
    }
    const boundHash = "d".repeat(40);
    const invalid = await seed(1, "checking", "cancelled", boundHash);
    await seed(2, "bound", "transferring", boundHash);
    const stops: string[] = [];
    const acquisition = new Acquisition(
      state,
      {} as Storage,
      { stop: async (_storage: unknown, value: string) => stops.push(value) } as unknown as QBittorrent,
    );
    await acquisition.reconcile();
    assert.deepEqual(stops, [boundHash]);
    assert.equal(
      (await state.pool.query("select state from acquisition_steps where asset=$1", [invalid.asset]))
        .rows[0].state,
      "stopped",
    );
    const unmanaged = await seed(1, "checking", "cancelled", "f".repeat(40));
    const unmanagedAcquisition = new Acquisition(
      state,
      {} as Storage,
      {
        stop: async () => {
          throw Error("UNMANAGED_TORRENT");
        },
      } as unknown as QBittorrent,
    );
    await unmanagedAcquisition.reconcile();
    assert.equal(
      (await state.pool.query("select state from acquisition_steps where asset=$1", [unmanaged.asset]))
        .rows[0].state,
      "stopped",
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("transfer failure classification treats network, disk and session failures as temporary", () => {
  for (const code of [
    "ENOTFOUND",
    "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "ENOSPC",
    "EBUSY",
    "EPERM",
    "QBIT_AUTH",
    "PIXELDRAIN_AUTH",
    "PROVIDER_AUTH",
    "PROVIDER_HTTP_5XX",
    "PROVIDER_TIMEOUT",
    "PROVIDER_DNS",
    "PROVIDER_TEMPORARY",
    "TORRENT_MISSING",
    "STOP_REQUIRED",
    "STALLED",
    "PROVIDER_HTTP",
    "BAD_MAGIC_HTML",
    "INTERRUPTED",
    "TRANSFER_INTERRUPTED",
  ])
    assert.equal(classifyTransferFailure(code), "temporary", code);
  for (const code of [
    "LOW_SPACE",
    "VOLUME_OFFLINE",
    "RATE_LIMIT",
    "COOLDOWN",
    "BUDGET",
    "PIXELDRAIN_BUDGET",
    "PIXELDRAIN_QUOTA",
    "TRANSFER_BUSY",
    "QBIT_CONFIG",
    "MEGA_CONFIG",
  ])
    assert.equal(classifyTransferFailure(code), "retry", code);
  for (const code of [
    "PROVIDER_HTTP_4XX",
    "BAD_MAGIC_NO_LENGTH",
    "BAD_MAGIC_WRONG_TYPE",
    "CHECKSUM",
    "BAD_MANIFEST",
    "UNSAFE_PATH",
    "TORRENT_INVALID",
    "PROVIDER_REFUSED",
    "QUARANTINED",
  ])
    assert.equal(classifyTransferFailure(code), "final", code);
  assert.equal(classifyTransferFailure("CHECKING_TIMEOUT"), "review");
});

test("a day-long network outage retries without auto-rejecting a good release", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:day-outage",
      name: "Day Outage",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const grant = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Day Outage 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash: "a".repeat(40), index: 0, path: "Day.Outage.2026.mkv" },
      },
    ])[0];
    const hit = authorizedHits({ data: title, season: 1, units: [1] }, [grant])[0];
    const key = fingerprint(hit);
    const request = crypto.randomUUID();
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
      [request],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
      [
        request,
        key,
        JSON.stringify(hit),
        JSON.stringify({ key, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    const network = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND pixeldrain.com"), {
        code: "ENOTFOUND",
      }),
    });
    const outage: Transport = {
      transfer: async () => {
        throw network;
      },
      stop: async () => undefined,
    };
    const searches = new Searches(state, outage, undefined, async () => [grant]);
    const expectedDelays = [300, 600, 1200, 2400, 4800, 9600, 14400, 14400];
    for (let attempt = 1; attempt <= expectedDelays.length; attempt++) {
      await searches.run(request);
      const row = (
        await state.pool.query(
          "select s.summary,extract(epoch from s.due-now())::int delay,d.rejected,d.priority,a.failures,a.error,a.state step_state from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
          [request, key],
        )
      ).rows[0];
      assert.equal(row.rejected, false);
      assert.equal(row.failures, attempt);
      assert.notEqual(row.step_state, "failed");
      assert.ok(
        row.delay >= expectedDelays[attempt - 1] - 10 &&
          row.delay <= expectedDelays[attempt - 1] + 2,
        "attempt " + attempt + " delay " + row.delay,
      );
      if (attempt < expectedDelays.length) assert.match(row.summary, new RegExp("ENOTFOUND · retry " + attempt));
      else {
        assert.equal(row.error, "PROVIDER_TEMPORARY");
        assert.equal(row.priority, 1000);
        assert.match(row.summary, /temporarily unavailable/i);
      }
      await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
        request,
      ]);
    }
    const recovered: Transport = {
      transfer: async () => "bound",
      stop: async () => undefined,
    };
    await new Searches(state, recovered, undefined, async () => [grant]).run(request);
    const after = (
      await state.pool.query(
        "select s.phase,s.summary,d.rejected,d.priority,a.state step_state from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [request, key],
      )
    ).rows[0];
    assert.equal(after.rejected, false);
    assert.notEqual(after.step_state, "failed");
    assert.equal(after.priority, 0, "priority restored after the source recovers");
    assert.match(after.summary, /Verified unit 1 queued for publication/);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("book step waiting follows stored retry time and reset keeps failures until /retry", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:stored-retry-time",
      name: "Stored Retry Time",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const grant = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Stored Retry Time 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash: "a".repeat(40), index: 0, path: "Stored.Retry.Time.2026.mkv" },
      },
    ])[0];
    const hit = authorizedHits({ data: title, season: 1, units: [1] }, [grant])[0];
    const key = fingerprint(hit);
    const request = crypto.randomUUID();
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
      [request],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted,priority) values($1,$2,$3,$4,1,true,1000)",
      [
        request,
        key,
        JSON.stringify(hit),
        JSON.stringify({ key, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    await state.pool.query(
      "insert into acquisition_steps(asset,request,key,state,revision,failures,error,changed) values($1,$2,$3,'planned',0,2,'PROVIDER_HTTP_5XX',now()+interval '10 minutes')",
      [asset, request, key],
    );
    const transport: Transport = {
      transfer: async () => "pending",
      stop: async () => undefined,
    };
    const searches = new Searches(state, transport, undefined, async () => [grant]);
    await searches.run(request);
    const waiting = (
      await state.pool.query(
        "select s.phase,s.summary,extract(epoch from s.due-now())::int delay,a.failures,a.error from searches s join acquisition_steps a on a.request=s.request where s.request=$1",
        [request],
      )
    ).rows[0];
    assert.equal(waiting.phase, "transferring");
    assert.match(waiting.summary, /PROVIDER_HTTP_5XX · retry 2/);
    assert.ok(waiting.delay >= 590 && waiting.delay <= 601, "stored retry delay: " + waiting.delay);
    assert.equal(waiting.failures, 2, "pending wait must not count the failure twice");
    assert.equal(waiting.error, "PROVIDER_HTTP_5XX");

    await state.pool.query(
      "update acquisition_steps set state='failed',error='PROVIDER_HTTP_5XX',changed=now() where asset=$1",
      [asset],
    );
    await state.pool.query("update searches set due=now()-interval '1 second' where request=$1", [
      request,
    ]);
    await searches.run(request);
    const reset = (
      await state.pool.query("select state,failures from acquisition_steps where asset=$1", [asset])
    ).rows[0];
    assert.equal(reset.state, "planned");
    assert.equal(reset.failures, 2, "reset to planned keeps failure history");

    assert.match(
      await control(state.pool as unknown as PoolClient, "local", "/retry " + request),
      /Search queued again/,
    );
    const retried = (
      await state.pool.query("select failures from acquisition_steps where asset=$1", [asset])
    ).rows[0];
    assert.equal(retried.failures, 0, "owner /retry clears failure history");
    const failing = {
      collect: async () => {
        throw Error("PROVIDER_HTTP_5XX");
      },
    } as never;
    await new Searches(state, transport, failing, async () => [grant]).run(request);
    const priority = (
      await state.pool.query("select priority from discoveries where request=$1 and key=$2", [
        request,
        key,
      ])
    ).rows[0];
    assert.equal(priority.priority, 0, "owner /retry restores demoted priority");
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("checking timeout moves the step to owner review without rejecting the release", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:checking-timeout",
      name: "Checking Timeout",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const grant = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Checking Timeout 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash: "a".repeat(40), index: 0, path: "Checking.Timeout.2026.mkv" },
      },
    ])[0];
    const hit = authorizedHits({ data: title, season: 1, units: [1] }, [grant])[0];
    const key = fingerprint(hit);
    const request = crypto.randomUUID();
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,0)",
      [request],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
      [
        request,
        key,
        JSON.stringify(hit),
        JSON.stringify({ key, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    const stops: string[] = [];
    const timeout: Transport = {
      transfer: async () => {
        throw Error("CHECKING_TIMEOUT");
      },
      stop: async (job) => {
        stops.push(job.asset);
      },
    };
    await new Searches(state, timeout, undefined, async () => [grant]).run(request);
    const row = (
      await state.pool.query(
        "select s.phase,s.summary,d.rejected,a.state step_state,a.error from searches s join discoveries d on d.request=s.request and d.key=$2 join acquisition_steps a on a.request=s.request where s.request=$1",
        [request, key],
      )
    ).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /Checking exceeded 6 hours/);
    assert.equal(row.rejected, false);
    assert.equal(row.step_state, "stopped");
    assert.equal(row.error, "CHECKING_TIMEOUT");
    assert.deepEqual(stops, [asset]);
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("additive search revisions keep the same active transfer without swapping releases", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const title: Title = {
      id: "tmdb:additive-revision",
      name: "Additive Revision",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const grant = manifest([
      {
        title: title.id,
        year: 2026,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Synthetic Studio",
        authorized: true,
        name: "Additive Revision 2026 1080p",
        bytes: 100,
        sha256: "a".repeat(64),
        via: { type: "torrent", hash: "a".repeat(40), index: 0, path: "Additive.Revision.2026.mkv" },
      },
    ])[0];
    const hit = authorizedHits({ data: title, season: 1, units: [1] }, [grant])[0];
    const key = fingerprint(hit);
    const request = crypto.randomUUID();
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,'{1}')",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires,attempt,revision) values($1,'transferring',true,now()-interval '1 hour',now()+interval '30 days',1,1)",
      [request],
    );
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3,$4,1,true)",
      [
        request,
        key,
        JSON.stringify(hit),
        JSON.stringify({ key, outcome: "accept", reasons: [], units: [1], quality: 0 }),
      ],
    );
    await state.pool.query(
      "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,$3,'downloading',0)",
      [asset, request, key],
    );
    const jobs: Job[] = [];
    const transport: Transport = {
      transfer: async (job) => {
        jobs.push(job);
        return "pending";
      },
      stop: async () => undefined,
    };
    await new Searches(state, transport, undefined, async () => [grant]).run(request);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].revision, 1);
    assert.equal(jobs[0].key, key);
    const step = (
      await state.pool.query(
        "select state,revision from acquisition_steps where asset=$1",
        [asset],
      )
    ).rows[0];
    assert.equal(step.state, "downloading");
    assert.equal(Number(step.revision), 1);
    const stops: string[] = [];
    const acquisition = new Acquisition(
      state,
      {} as Storage,
      { stop: async (_storage: unknown, value: string) => stops.push(value) } as unknown as QBittorrent,
    );
    await acquisition.reconcile();
    assert.deepEqual(stops, []);
    assert.equal(
      (await state.pool.query("select state from acquisition_steps where asset=$1", [asset]))
        .rows[0].state,
      "downloading",
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});

test("migration 0139 recovers legacy PROVIDER_HTTP steps once and preserves guarded rows", async () => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  try {
    await state.migrate();
    const migration = readFileSync("migrations/0139_provider_http_recovery.sql", "utf8");
    const titleFor = async (id: string, name: string, year: number): Promise<Title> => {
      const title: Title = { id, name, year, kind: "comic", aliases: [] };
      await state.tx((db) => state.put(db, title));
      return title;
    };
    const titles = {
      captain: await titleFor("test:legacy-captain-america", "Captain America", 2025),
      batman: await titleFor("test:legacy-arkham-asylum", "Batman: Arkham Asylum", 1989),
      saga: await titleFor("test:legacy-saga", "Saga", 2012),
      radiant: await titleFor("test:legacy-radiant-black", "Radiant Black", 2021),
      fivexx: await titleFor("test:legacy-provider-5xx", "Provider 5XX", 2025),
      otherContent: await titleFor("test:legacy-content-other", "Content Other", 2025),
      permanent: await titleFor("test:guard-permanent", "Guard Permanent", 2025),
      userRejected: await titleFor("test:guard-user", "Guard User", 2025),
      content: await titleFor("test:guard-content", "Guard Content", 2025),
      cancelled: await titleFor("test:guard-cancelled", "Guard Cancelled", 2025),
      complete: await titleFor("test:guard-complete", "Guard Complete", 2025),
      expired: await titleFor("test:guard-expired", "Guard Expired", 2025),
      covered: await titleFor("test:guard-covered", "Guard Covered", 2025),
      queued: await titleFor("test:guard-queued", "Guard Queued", 2025),
      available: await titleFor("test:guard-available", "Guard Available", 2025),
      processing: await titleFor("test:guard-processing", "Guard Processing", 2025),
      disabled: await titleFor("test:guard-disabled", "Guard Disabled", 2025),
      outcomeReject: await titleFor("test:guard-outcome-reject", "Guard Outcome Reject", 2025),
      revoked: await titleFor("test:guard-revoked", "Guard Revoked", 2025),
      hashContent: await titleFor("test:guard-hash-content", "Guard Hash Content", 2025),
    };
    const seed = async (input: {
      title: Title;
      phase?: string;
      expired?: boolean;
      summary?: string;
      assetState?: string;
      releaseRef?: string;
      releaseName?: string;
      release?: Record<string, unknown>;
      decision?: Record<string, unknown>;
      accepted?: boolean;
      rejected?: boolean;
      rejectSource?: string | null;
      priority?: number;
      error?: string;
      failures?: number;
      progress?: number;
      stepState?: string;
      legacyLog?: boolean;
    }) => {
      const request = crypto.randomUUID();
      const asset = crypto.randomUUID();
      const key = "candidate-" + request.slice(0, 8);
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'telegram:701',$2,1,'{1}')",
        [request, input.title.id],
      );
      const expires = new Date(
        Date.now() + (input.expired ? -60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000),
      );
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires,attempt,revision,summary) values($1,$2,true,now()-interval '1 hour',$3,1,0,$4)",
        [request, input.phase ?? "waiting", expires, input.summary ?? "Legacy summary"],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,1,$3)",
        [asset, input.title.id, input.assetState ?? "needs_source"],
      );
      const ref = input.releaseRef ?? "/comics/legacy-" + request.slice(0, 8) + "/";
      const name = input.releaseName ?? input.title.name + " #1";
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted,rejected,reject_source,priority) values($1,$2,$3,$4,1,$5,$6,$7,$8)",
        [
          request,
          key,
          JSON.stringify(
            input.release ?? {
              provider: "getcomics",
              ref,
              name,
            },
          ),
          JSON.stringify(input.decision ?? {}),
          input.accepted ?? false,
          input.rejected ?? true,
          input.rejectSource === undefined ? "auto" : input.rejectSource,
          input.priority ?? 0,
        ],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state,progress,error,failures,revision,changed) values($1,$2,$3,$4,$5,$6,$7,0,now()-interval '1 day')",
        [
          asset,
          request,
          key,
          input.stepState ?? "failed",
          input.progress ?? 2048,
          input.error ?? "PROVIDER_HTTP",
          input.failures ?? 4,
        ],
      );
      if (input.legacyLog)
        await state.pool.query(
          "insert into search_log(request,code,detail) values($1,'PROVIDER_HTTP','Approved download dropped for legacy fixture; evaluating alternatives.')",
          [request],
        );
      return { request, asset, key };
    };
    const legacy = [
      await seed({ title: titles.captain, phase: "waiting", legacyLog: true }),
      await seed({ title: titles.batman, phase: "transferring", priority: 1000, legacyLog: true }),
      await seed({ title: titles.saga, phase: "review", legacyLog: true }),
      await seed({ title: titles.radiant, phase: "searching", legacyLog: true }),
    ];
    const fivexx = await seed({
      title: titles.fivexx,
      phase: "waiting",
      error: "PROVIDER_HTTP_5XX",
      failures: 3,
    });
    const otherContent = await seed({
      title: titles.otherContent,
      phase: "waiting",
      releaseRef: "/comics/good-release/",
      releaseName: "Good Release #1",
    });
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       values($1,$2,1,'getcomics','/comics/bad-release/','Bad Release #1','CONTENT_MISMATCH','wrong book')`,
      [otherContent.request, titles.otherContent.id],
    );
    const hashOnly = "c".repeat(64);
    const guards = {
      permanent: await seed({
        title: titles.permanent,
        phase: "transferring",
        error: "PROVIDER_HTTP_4XX",
        failures: 0,
      }),
      userRejected: await seed({
        title: titles.userRejected,
        phase: "waiting",
        rejectSource: "user",
        accepted: false,
      }),
      content: await seed({
        title: titles.content,
        phase: "waiting",
        releaseRef: "/comics/content-rejected/",
        releaseName: "Content Rejected #1",
      }),
      cancelled: await seed({ title: titles.cancelled, phase: "cancelled" }),
      complete: await seed({ title: titles.complete, phase: "complete" }),
      expired: await seed({ title: titles.expired, phase: "waiting", expired: true }),
      covered: await seed({ title: titles.covered, phase: "waiting", assetState: "covered" }),
      queued: await seed({ title: titles.queued, phase: "waiting", assetState: "queued" }),
      available: await seed({ title: titles.available, phase: "waiting", assetState: "available" }),
      processing: await seed({ title: titles.processing, phase: "processing" }),
      disabled: await seed({ title: titles.disabled, phase: "waiting" }),
      outcomeReject: await seed({
        title: titles.outcomeReject,
        phase: "waiting",
        decision: { outcome: "reject" },
      }),
      revoked: await seed({
        title: titles.revoked,
        phase: "waiting",
        rejected: false,
        rejectSource: null,
        accepted: false,
      }),
      hashContent: await seed({
        title: titles.hashContent,
        phase: "waiting",
        releaseRef: "/comics/hash-content/",
        releaseName: "Hash Content #1",
        release: {
          provider: "getcomics",
          ref: "/comics/hash-content/",
          name: "Hash Content #1",
          sha256: hashOnly,
        },
      }),
    };
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       values($1,$2,1,'getcomics','/comics/content-rejected/','Content Rejected #1','BAD_METADATA','wrong issue')`,
      [guards.content.request, titles.content.id],
    );
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,info_hash,content_hash,code,reason)
       values($1,$2,1,'other','/other/','Other release','',$3,'BAD_METADATA','prior content hash')`,
      [guards.hashContent.request, titles.hashContent.id, hashOnly],
    );
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'ACQUISITION_DISABLED','Acquisition disabled for this request only; discovery remains active and follows are unchanged.')",
      [guards.disabled.request],
    );
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'REVOKED',$2)",
      [guards.revoked.request, guards.revoked.key],
    );
    const snapshot = async (row: { request: string; asset: string }) =>
      JSON.stringify(
        (
          await state.pool.query(
            `select s.phase,s.summary,s.expires<=now() expired,d.rejected,d.reject_source,d.accepted,d.priority,
                    d.decision->>'outcome' decision_outcome,
                    a.state step_state,a.progress,a.error,a.failures,ast.state asset_state
             from searches s
             join discoveries d on d.request=s.request
             join acquisition_steps a on a.request=s.request
             join assets ast on ast.id=a.asset
             where s.request=$1 and a.asset=$2`,
            [row.request, row.asset],
          )
        ).rows[0],
      );
    const beforeGuards = new Map(
      await Promise.all(
        (Object.entries(guards) as Array<[string, { request: string; asset: string }]>).map(
          async ([name, row]) => [name, await snapshot(row)] as const,
        ),
      ),
    );
    const first = await state.pool.query(migration);
    assert.equal(first.rowCount, 6, "four legacy rows plus two recoverable variants");
    const second = await state.pool.query(migration);
    assert.equal(second.rowCount, 0, "reapply is a no-op");
    for (const row of [...legacy, fivexx, otherContent]) {
      const recovered = (
        await state.pool.query(
          `select s.phase,s.due<=now() due,s.summary,d.rejected,d.reject_source,d.accepted,d.priority,
                  a.state step_state,a.progress,a.error,a.failures,a.changed<now() step_changed
           from searches s
           join discoveries d on d.request=s.request
           join acquisition_steps a on a.request=s.request
           where s.request=$1`,
          [row.request],
        )
      ).rows[0];
      assert.equal(recovered.phase, "transferring");
      assert.equal(recovered.due, true);
      assert.equal(recovered.summary, "Retrying after temporary provider failure");
      assert.equal(recovered.rejected, false);
      assert.equal(recovered.reject_source, null);
      assert.equal(recovered.accepted, true);
      assert.equal(recovered.priority, 0);
      assert.equal(recovered.step_state, "planned");
      assert.equal(Number(recovered.progress), 0);
      assert.equal(recovered.error, null);
      assert.equal(recovered.failures, 0);
      assert.equal(recovered.step_changed, true);
    }
    for (const [name, row] of Object.entries(guards)) {
      assert.equal(await snapshot(row), beforeGuards.get(name), name);
    }
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from search_log where code='PROVIDER_HTTP_RECOVERY'",
        )
      ).rows[0].n,
      6,
      "recovery log is written once per recovered request",
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from content_rejections where title_id=$1",
          [titles.content.id],
        )
      ).rows[0].n,
      1,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from content_rejections where title_id=$1 and content_hash=$2",
          [titles.hashContent.id, hashOnly],
        )
      ).rows[0].n,
      1,
    );
  } finally {
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
