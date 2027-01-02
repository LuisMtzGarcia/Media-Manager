import test from "node:test";
import assert from "node:assert/strict";
import { catalog, type Title } from "../packages/core/catalog";
import { scheduleUnits } from "../packages/core/releases";
import { Searches } from "../packages/core/search";
import { withSchema } from "./helpers/pg";

const title = catalog.find((entry) => entry.id === "absolute") as Title;

for (const assetState of ["held", "prestaged"]) {
  test(`scheduleUnits reports an existing ${assetState} asset without creating a search`, async () => {
    await withSchema(async (state) => {
      await state.pool.query("insert into assets(title,season,unit,state) values($1,1,1,$2)", [
        title.id,
        assetState,
      ]);
      const result = await state.tx((db) =>
        scheduleUnits(db, title, "local", 1, [1], true, false),
      );
      assert.equal(result.discover, false);
      assert.equal(result.status, "needs_source");
      assert.deepEqual(result.units, [1]);
      assert.deepEqual(result.assets, [{ unit: 1, state: assetState, last_error: null }]);
      assert.equal(
        Number(
          (
            await state.pool.query(
              "select count(*)::int n from searches where request=$1",
              [result.request],
            )
          ).rows[0].n,
        ),
        0,
      );
      const events = (
        await state.pool.query("select trace,code from events order by id")
      ).rows.map((row: { trace: string | null; code: string }) => ({
        trace: row.trace,
        code: row.code,
      }));
      assert.deepEqual(events, [{ trace: result.request, code: "CONFIRMED" }]);
    });
  });
}

for (const assetState of ["queued", "running", "retry", "published", "covered"]) {
  test(`scheduleUnits reports an existing ${assetState} asset without creating a search`, async () => {
    await withSchema(async (state) => {
      await state.pool.query("insert into assets(title,season,unit,state) values($1,1,1,$2)", [
        title.id,
        assetState,
      ]);
      const result = await state.tx((db) =>
        scheduleUnits(db, title, "local", 1, [1], true, false),
      );
      assert.equal(result.discover, false);
      assert.deepEqual(result.assets, [{ unit: 1, state: assetState, last_error: null }]);
      assert.equal(
        Number(
          ((await state.pool.query("select count(*)::int n from searches")).rows[0] as { n: number })
            .n,
        ),
        0,
      );
    });
  });
}

test("scheduleUnits creates a search for needs_source and mixed available/needs_source units", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into assets(title,season,unit,state) values($1,1,1,'available'),($1,1,2,'needs_source')",
      [title.id],
    );
    const result = await state.tx((db) =>
      scheduleUnits(db, title, "local", 1, [1, 2], true, false),
    );
    assert.equal(result.discover, true);
    assert.deepEqual(result.available, [1]);
    assert.deepEqual(result.assets, [
      { unit: 1, state: "available", last_error: null },
      { unit: 2, state: "needs_source", last_error: null },
    ]);
    const searches = (
      await state.pool.query("select request,enabled from searches where request=$1", [
        result.request,
      ])
    ).rows as { request: string; enabled: boolean }[];
    assert.equal(searches.length, 1);
    assert.equal(searches[0]!.enabled, false);
  });
});

test("scheduleUnits creates a search for a newly inserted needs_source asset", async () => {
  await withSchema(async (state) => {
    const result = await state.tx((db) =>
      scheduleUnits(db, title, "local", 1, [1], true, true),
    );
    assert.equal(result.discover, true);
    const searches = (
      await state.pool.query("select request,enabled from searches where request=$1", [
        result.request,
      ])
    ).rows as { request: string; enabled: boolean }[];
    assert.equal(searches.length, 1);
    assert.equal(searches[0]!.enabled, true);
    const assets = (
      await state.pool.query("select unit,state from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows;
    assert.deepEqual(assets, [{ unit: 1, state: "needs_source" }]);
  });
});

test("scheduleUnits asset queries order units explicitly", async () => {
  await withSchema(async (state) => {
    await state.pool.query(
      "insert into assets(title,season,unit,state) values($1,1,3,'queued'),($1,1,1,'available')",
      [title.id],
    );
    const first = await state.tx((db) =>
      scheduleUnits(db, title, "local", 1, [3, 1], true, false),
    );
    assert.deepEqual(first.assets?.map((asset) => asset.unit), [1, 3]);
    assert.deepEqual(first.available, [1]);
    const second = await state.tx((db) =>
      scheduleUnits(db, title, "local", 1, [3, 1], true, false),
    );
    assert.deepEqual(second.units, []);
    assert.deepEqual(second.assets?.map((asset) => asset.unit), [1, 3]);
    assert.equal(second.discover, false);
    assert.equal(
      Number(
        (
          (await state.pool.query(
            "select count(*)::int n from requests where actor='local' and title=$1",
            [title.id],
          )).rows[0] as { n: number }
        ).n,
      ),
      1,
    );
  });
});

test("scheduleUnits keeps available assets out of discovery and never enables acquisition", async () => {
  await withSchema(async (state) => {
    await state.pool.query("insert into assets(title,season,unit,state) values($1,1,1,'available')", [
      title.id,
    ]);
    const result = await state.tx((db) =>
      scheduleUnits(db, title, "local", 1, [1], true, false),
    );
    assert.equal(result.discover, false);
    assert.deepEqual(result.available, [1]);
    assert.equal(
      Number(
        ((await state.pool.query("select count(*)::int n from searches")).rows[0] as { n: number })
          .n,
      ),
      0,
    );
  });
});

test("due selection is not starved by twenty stage-gated searches ahead of plain work", async () => {
  await withSchema(async (state) => {
    const now = Date.now();
    const active = ["preparing", "predownloading", "prestaged", "prestop"];
    for (let i = 0; i < 20; i++) {
      const request = "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0");
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,array[1])",
        [request, title.id],
      );
      await state.pool.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'waiting',$2,$3,1,0,true,'')",
        [request, new Date(now - 60000 + i), new Date(now + 86400000)],
      );
      const asset = (
        await state.pool.query(
          "insert into assets(title,season,unit,state) values($1,1,$2,'queued') returning id",
          [title.id, i + 1],
        )
      ).rows[0].id as string;
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt) values($1,'abcdef0123456789abcdef01','{}'::jsonb,'{}'::jsonb,1)",
        [request],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state) values($1,$2,'abcdef0123456789abcdef01',$3)",
        [asset, request, active[i % active.length]],
      );
    }
    const plain = "00000000-0000-4000-8000-000000000021";
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,array[1])",
      [plain, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'waiting',$2,$3,1,0,true,'')",
      [plain, new Date(now - 1000), new Date(now + 86400000)],
    );
    const searches = new Searches(state, {
      transfer: async () => {
        throw Error("not used");
      },
      stop: async () => {},
    });
    const due = await searches.due();
    assert.deepEqual(
      due.map((row) => row.request),
      [plain],
    );
  });
});

test("run defers due when another worker holds the search lock", async () => {
  await withSchema(async (state) => {
    const request = "11111111-1111-4111-8111-111111111111";
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,array[1])",
      [request, title.id],
    );
    await state.pool.query(
      "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'waiting',now()-interval '1 hour',now()+interval '1 day',1,0,true,'')",
      [request],
    );
    const holder = await state.pool.connect();
    try {
      await holder.query("select pg_advisory_lock(hashtextextended($1,55))", [request]);
      const searches = new Searches(state, {
        transfer: async () => {
          throw Error("not used");
        },
        stop: async () => {},
      });
      await searches.run(request);
      const row = (
        await state.pool.query("select due,phase,summary from searches where request=$1", [
          request,
        ])
      ).rows[0] as { due: Date; phase: string; summary: string };
      assert.ok(
        new Date(row.due).getTime() > Date.now() + 5000,
        "lock-skipped search must advance its due so it cannot starve the batch",
      );
      assert.equal(row.phase, "waiting");
      assert.equal(row.summary, "");
      assert.equal(
        Number(
          (
            (await state.pool.query(
              "select count(*)::int n from events where trace=$1",
              [request],
            )).rows[0] as { n: number }
          ).n,
        ),
        0,
      );
      assert.equal(
        Number(
          (
            (await state.pool.query(
              "select count(*)::int n from search_log where request=$1",
              [request],
            )).rows[0] as { n: number }
          ).n,
        ),
        0,
      );
    } finally {
      await holder
        .query("select pg_advisory_unlock(hashtextextended($1,55))", [request])
        .catch(() => undefined);
      holder.release();
    }
  });
});
