import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { manifest, authorizedHits, type Grant } from "../packages/core/grants";
import { Searches, type Transport } from "../packages/core/search";
import { decide } from "../packages/core/selection";
import { State } from "../packages/core/state";

test("isolated PG /retry clears hard-failure rejection but preserves explicit /reject", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();

    const title: Title = {
      id: "movie:reject-probe",
      name: "Reject Probe",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    const requestId = crypto.randomUUID();
    const actor = "telegram:4242";
    const hash = "d".repeat(40);
    const rawGrant = {
      title: title.id,
      year: title.year,
      kind: title.kind,
      season: 1,
      unit: 1,
      authorized: true,
      name: "Reject Probe 2026 2160p HDR10",
      bytes: 20,
      sha256: "a".repeat(64),
      via: { type: "torrent", hash, index: 0, path: "Reject.Probe.2026.mkv" },
    };
    const [grant] = manifest([rawGrant]) as Grant[];
    const target = { data: title, season: 1, units: [1] };
    const [hit] = authorizedHits(target, [grant]);
    assert.ok(hit);
    const [verdict] = decide(target, [hit]);
    assert.ok(verdict && verdict.outcome !== "reject");
    const key = verdict.key;
    const decision = {
      key: verdict.key,
      outcome: verdict.outcome,
      units: verdict.units,
      reasons: verdict.reasons,
      quality: verdict.quality,
    };

    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)",
        [requestId, actor, title.id, [1]],
      );
      await db.query("insert into assets(title,season,unit,state) values($1,1,1,'needs_source')", [
        title.id,
      ]);
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'transferring',now()-interval '1 second',now()+interval '1 day',1,1,true,'')",
        [requestId],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,priority,attempt,rejected,accepted,pack) values($1,$2,$3,$4,0,1,false,true,false)",
        [requestId, key, JSON.stringify(hit), JSON.stringify(decision)],
      );
    });

    const transport: Transport = {
      transfer: async () => {
        throw Error("UNSAFE_ARCHIVE");
      },
      stop: async () => undefined,
    };
    const load = async (_request: string, _title: string): Promise<Grant[]> => [grant];
    const searches = new Searches(state, transport, new Discovery(state), load);
    await searches.run(requestId);

    const held = (
      await state.pool.query(
        "select rejected,reject_source,accepted from discoveries where request=$1 and key=$2",
        [requestId, key],
      )
    ).rows[0];
    assert.deepEqual(held, { rejected: true, reject_source: "auto", accepted: true });
    const journal = (
      await state.pool.query(
        "select code from search_log where request=$1 and code='UNSAFE_ARCHIVE' limit 1",
        [requestId],
      )
    ).rows[0];
    assert.equal(journal.code, "UNSAFE_ARCHIVE");

    const refusedBeforeRetry = await state.tx((db: PoolClient) =>
      control(db, actor, `/approve ${requestId} ${key}`),
    );
    assert.match(refusedBeforeRetry, /Incompatible or rejected release\./);

    const retried = await state.tx((db: PoolClient) =>
      control(db, actor, `/retry ${requestId.slice(0, 8)}`),
    );
    assert.match(retried, /Search queued again/);
    const cleared = (
      await state.pool.query(
        "select rejected,reject_source,accepted,attempt from discoveries where request=$1 and key=$2",
        [requestId, key],
      )
    ).rows[0];
    assert.deepEqual(cleared, { rejected: false, reject_source: null, accepted: true, attempt: 1 });

    const approved = await state.tx((db: PoolClient) =>
      control(db, actor, `/approve ${requestId} ${key}`),
    );
    assert.match(approved, /^Approved /);
    assert.equal(
      (
        await state.pool.query("select accepted from discoveries where request=$1 and key=$2", [
          requestId,
          key,
        ])
      ).rows[0].accepted,
      true,
    );

    const rejected = await state.tx((db: PoolClient) =>
      control(db, actor, `/reject ${requestId} ${key}`),
    );
    assert.match(rejected, /^Rejected /);
    const explicit = (
      await state.pool.query(
        "select rejected,reject_source,accepted from discoveries where request=$1 and key=$2",
        [requestId, key],
      )
    ).rows[0];
    assert.deepEqual(explicit, { rejected: true, reject_source: "user", accepted: false });

    await state.tx((db: PoolClient) => control(db, actor, `/retry ${requestId.slice(0, 8)}`));
    const preserved = (
      await state.pool.query(
        "select rejected,reject_source,accepted from discoveries where request=$1 and key=$2",
        [requestId, key],
      )
    ).rows[0];
    assert.deepEqual(preserved, { rejected: true, reject_source: "user", accepted: false });
    const refusedAfterReject = await state.tx((db: PoolClient) =>
      control(db, actor, `/approve ${requestId} ${key}`),
    );
    assert.match(refusedAfterReject, /Incompatible or rejected release\./);
  } finally {
    await state.close().catch(() => undefined);
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});
