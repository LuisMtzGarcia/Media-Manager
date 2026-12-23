import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("isolated PG 0115 backfill marks hard-failure rejections auto and explicit rejections user", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();

    const title: Title = {
      id: "movie:backfill-probe",
      name: "Backfill Probe",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    const requestId = crypto.randomUUID();
    const actor = "telegram:4242";
    const autoKey = "a".repeat(12);
    const userKey = "b".repeat(12);
    const openKey = "c".repeat(12);

    // Simulate pre-0115 rows, then apply the migration file itself.
    await state.tx(async (db) => {
      await db.query("alter table discoveries drop constraint discoveries_reject_source_consistent");
      await db.query("alter table discoveries drop column reject_source");
      await state.put(db, title);
      await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)", [
        requestId,
        actor,
        title.id,
        [1],
      ]);
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'transferring',now()-interval '1 second',now()+interval '1 day',1,1,true,'')",
        [requestId],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,priority,attempt,rejected,accepted,pack) values ($1,$2,'{}'::jsonb,'{}'::jsonb,0,1,true,false,false), ($1,$3,'{}'::jsonb,'{}'::jsonb,0,1,true,false,false), ($1,$4,'{}'::jsonb,'{}'::jsonb,0,1,false,true,false)",
        [requestId, autoKey, userKey, openKey],
      );
      await db.query(
        "insert into search_log(request,code,detail) values ($1,'UNSAFE_ARCHIVE',$2), ($1,'REVIEW',$3)",
        [
          requestId,
          "Release " + autoKey + " held. Evaluating alternatives.",
          "Rejected " + userKey + ".",
        ],
      );
    });

    const migration = readFileSync("migrations/0115_discovery_reject_source.sql", "utf8");
    await state.tx(async (db) => {
      await db.query(migration);
    });

    const backfilled = (
      await state.pool.query(
        "select key,rejected,reject_source from discoveries where request=$1 order by key",
        [requestId],
      )
    ).rows;
    assert.deepEqual(backfilled, [
      { key: autoKey, rejected: true, reject_source: "auto" },
      { key: userKey, rejected: true, reject_source: "user" },
      { key: openKey, rejected: false, reject_source: null },
    ]);

    await assert.rejects(
      state.pool.query("update discoveries set rejected=false where request=$1 and key=$2", [
        requestId,
        userKey,
      ]),
      /discoveries_reject_source_consistent/,
    );

    const retried = await state.tx((db: PoolClient) =>
      control(db, actor, `/retry ${requestId.slice(0, 8)}`),
    );
    assert.match(retried, /Search queued again/);
    const afterRetry = (
      await state.pool.query(
        "select key,rejected,reject_source from discoveries where request=$1 order by key",
        [requestId],
      )
    ).rows;
    assert.deepEqual(afterRetry, [
      { key: autoKey, rejected: false, reject_source: null },
      { key: userKey, rejected: true, reject_source: "user" },
      { key: openKey, rejected: false, reject_source: null },
    ]);
  } finally {
    await state.close().catch(() => undefined);
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});

test("isolated PG 0116 backfill matches request8 and key12 release details", async () => {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new State();
  const state = new State(schema);
  try {
    await admin.pool.query("create schema " + schema);
    await state.migrate();

    const title: Title = {
      id: "movie:backfill-0116-probe",
      name: "Backfill 0116 Probe",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    const requestId = crypto.randomUUID();
    const actor = "telegram:4242";
    const autoKey = "a".repeat(24);
    const userKey = "b".repeat(24);
    const legacyKey = "c".repeat(24);
    const openKey = "d".repeat(24);

    // Simulate the post-0115 state where genuine 0115 log matches were mislabeled user.
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)", [
        requestId,
        actor,
        title.id,
        [1],
      ]);
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'transferring',now()-interval '1 second',now()+interval '1 day',1,1,true,'')",
        [requestId],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,priority,attempt,rejected,accepted,pack,reject_source) values ($1,$2,'{}'::jsonb,'{}'::jsonb,0,1,true,false,false,'user'), ($1,$3,'{}'::jsonb,'{}'::jsonb,0,1,true,false,false,'user'), ($1,$4,'{}'::jsonb,'{}'::jsonb,0,1,true,false,false,'user'), ($1,$5,'{}'::jsonb,'{}'::jsonb,0,1,false,true,false,null)",
        [requestId, autoKey, userKey, legacyKey, openKey],
      );
      await db.query(
        "insert into search_log(request,code,detail) values ($1,'UNSAFE_ARCHIVE',$2), ($1,'UNSAFE_ARCHIVE',$3)",
        [
          requestId,
          "Release " +
            requestId.slice(0, 8) +
            " " +
            autoKey.slice(0, 12) +
            " held. Evaluating alternatives.",
          "Release " + legacyKey + " held. Evaluating alternatives.",
        ],
      );
    });

    const migration = readFileSync("migrations/0116_discovery_reject_source_backfill.sql", "utf8");
    await state.tx(async (db) => {
      await db.query(migration);
    });

    const backfilled = (
      await state.pool.query(
        "select key,rejected,reject_source from discoveries where request=$1 order by key",
        [requestId],
      )
    ).rows;
    assert.deepEqual(backfilled, [
      { key: autoKey, rejected: true, reject_source: "auto" },
      { key: userKey, rejected: true, reject_source: "user" },
      { key: legacyKey, rejected: true, reject_source: "user" },
      { key: openKey, rejected: false, reject_source: null },
    ]);

    await assert.rejects(
      state.pool.query("update discoveries set rejected=false where request=$1 and key=$2", [
        requestId,
        autoKey,
      ]),
      /discoveries_reject_source_consistent/,
    );
  } finally {
    await state.close().catch(() => undefined);
    await admin.pool.query("drop schema if exists " + schema + " cascade");
    await admin.close();
  }
});
