// Opt-in isolated PostgreSQL verification for the /collection chat command.
// Uses real migrations, production SQL and an in-memory Telegram simulator only.
// Every data connection is scoped to a generated temporary schema; no shared
// schema is modified and no Telegram credentials, network or media are used.
import assert from "node:assert/strict";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { consume, type Messenger, type Update } from "../packages/core/telegram";
import { Requests, type Reply } from "../packages/core/requests";
import { decide, type Hit, type Verdict } from "../packages/core/selection";
import { State } from "../packages/core/state";

const PRIVATE_SOURCE = "SYNTHETIC_PRIVATE_SOURCE_9f3";
const PRIVATE_REF = "SYNTHETIC_PRIVATE_REF_9f3";
const PRIVATE_HASH = "SYNTHETIC_PRIVATE_HASH_9f3";
const SKIP =
  process.env.COLLECTION_LIVE === "1"
    ? false
    : "Set COLLECTION_LIVE=1 to run isolated PostgreSQL checks.";

function generatedSchema() {
  return "test_" + crypto.randomUUID().replaceAll("-", "");
}

async function dropOwnedSchema(admin: State, schema: string, created: boolean) {
  if (!created) return;
  if (!/^test_[a-f0-9]{32}$/.test(schema)) throw Error("REFUSE_DROP_SCHEMA");
  await admin.pool.query("drop schema if exists " + schema + " cascade");
}

function controlState() {
  // Schema lifecycle/catalog queries never need application tables. Giving the
  // control pool its own unused generated search_path avoids public-first resolution.
  return new State(generatedSchema());
}

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = generatedSchema();
  const admin = controlState();
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    state = new State(schema);
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await dropOwnedSchema(admin, schema, created);
      } finally {
        await admin.close();
      }
    }
  }
}

type IsolationRow = { schema: string; search_path: string; resolved: string };

async function assertIsolated(state: State, schema: string) {
  const sql = `select current_schema() as schema,current_setting('search_path') as search_path,
    (select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.oid=to_regclass('titles')) as resolved`;
  const check = (row: IsolationRow) => {
    assert.equal(row.schema, schema);
    assert.equal(row.resolved, schema);
    const parts = row.search_path.split(",").map((part) => part.trim());
    assert.equal(parts[0], schema);
    assert.equal(parts[1], "public");
  };
  check((await state.pool.query(sql)).rows[0] as IsolationRow);
  check(await state.tx(async (db) => (await db.query(sql)).rows[0] as IsolationRow));
  const clients = await Promise.all([state.pool.connect(), state.pool.connect(), state.pool.connect()]);
  try {
    for (const client of clients) check((await client.query(sql)).rows[0] as IsolationRow);
  } finally {
    for (const client of clients) client.release();
  }
}

async function domainSnapshot(state: State) {
  const tables: [string, string][] = [
    ["titles", "id"],
    ["aliases", "title,name"],
    ["requests", "id"],
    ["follows", "actor,title,season"],
    ["searches", "request"],
    ["discoveries", "request,key"],
    ["assets", "title,season,unit"],
    ["sources", "asset"],
    ["editions", "title,id"],
    ["acquisition_steps", "asset"],
    ["trusted_sources", "actor,kind,identity"],
    ["search_log", "id"],
    ["search_alerts", "id"],
    ["events", "id"],
    ["notices", "request"],
    ["post_transfers", "asset"],
    ["local_offers", "key"],
    ["progress", "actor,title,season,unit"],
    ["reading_order", "title,unit"],
    ["acquisition_budget", "provider,request,day"],
    ["discovery_health", "provider"],
    ["search_cache", "cache_key"],
    ["migrations", "name"],
  ];
  const snapshot: Record<string, unknown> = {};
  for (const [table, order] of tables) {
    const row = await state.pool.query(
      `select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb) as data from (select * from ${table} order by ${order}) x`,
    );
    snapshot[table] = row.rows[0].data;
  }
  return JSON.stringify(snapshot);
}

function decisionOnly(verdict: Verdict) {
  const { hit, ...decision } = verdict;
  void hit;
  return decision;
}

function simulatedBot(batches: Update[][]) {
  const sent: { actor: string; body: string }[] = [];
  const polls: number[] = [];
  const bot: Messenger = {
    poll: async (offset) => {
      polls.push(offset);
      return structuredClone(batches.shift() ?? []);
    },
    send: async (actor, body) => {
      sent.push({ actor, body });
    },
  };
  return { bot, sent, polls };
}

function update(id: number, from: number, text: string): Update {
  return {
    update_id: id,
    message: { from: { id: from }, chat: { type: "private", id: from }, text },
  };
}

function catalogTitle(id: string): Title {
  const found = catalog.find((entry) => entry.id === id);
  assert.ok(found);
  return structuredClone(found);
}

async function seedOwnerCollection(state: State) {
  const tv = catalogTitle("demo-tv");
  const upgradeHit: Hit = {
    provider: "prowlarr",
    origin: "1337x",
    ref: PRIVATE_REF + ":upgrade",
    name: "Harbor Lights S02E01 2160p HDR10 BluRay",
    infoHash: PRIVATE_HASH + "a",
    bytes: 20 * 1024 ** 3,
    seeds: 12,
    issuer: "SyntheticCollectionIssuer",
    description: "Video Bitrate: 18 Mbps",
  };
  const missingHit: Hit = {
    provider: "prowlarr",
    origin: "1337x",
    ref: PRIVATE_REF + ":missing",
    name: "Harbor Lights S02E03 1080p WEB-DL",
    infoHash: PRIVATE_HASH + "b",
    bytes: 4 * 1024 ** 3,
    seeds: 8,
    issuer: "SyntheticCollectionIssuer",
  };
  const rejectedHit: Hit = {
    provider: "prowlarr",
    origin: "1337x",
    ref: PRIVATE_REF + ":rejected",
    name: "Harbor Lights S02E04 1080p WEB-DL",
    infoHash: PRIVATE_HASH + "c",
    bytes: 4 * 1024 ** 3,
    seeds: 4,
    issuer: "SyntheticCollectionIssuer",
  };
  const verdicts = decide({ data: tv, season: 2, units: [1, 2, 3, 4] }, [
    upgradeHit,
    missingHit,
    rejectedHit,
  ]);
  const upgrade = verdicts.find((row) => row.hit.infoHash === upgradeHit.infoHash);
  const missing = verdicts.find((row) => row.hit.infoHash === missingHit.infoHash);
  assert.ok(upgrade && missing);
  assert.deepEqual(upgrade.units, [1]);
  assert.deepEqual(missing.units, [3]);

  const batchHit: Hit = {
    provider: "prowlarr",
    origin: "1337x",
    ref: PRIVATE_REF + ":batch",
    name: "Harbor Lights Batch 1080p",
    infoHash: PRIVATE_HASH + "d",
    bytes: 9 * 1024 ** 3,
    seeds: 5,
    issuer: "SyntheticCollectionIssuer",
  };
  const batch = decide({ data: tv, season: 2, units: [1, 2, 3, 4] }, [batchHit])[0];
  assert.equal(batch.outcome, "review");
  assert.deepEqual(batch.units, []);

  const ownerRequest = crypto.randomUUID();
  const otherRequest = crypto.randomUUID();
  const mangaRequest = crypto.randomUUID();
  const tvUnitOne = crypto.randomUUID();
  const tvUnitTwo = crypto.randomUUID();
  const mangaUnitOne = crypto.randomUUID();
  const mangaUnitThree = crypto.randomUUID();
  await state.tx(async (db) => {
    await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,$5)", [
      ownerRequest,
      "telegram:42",
      "demo-tv",
      2,
      [1, 2, 3, 4],
    ]);
    // Another owner has a season-one request; it must not bleed into season two advice.
    await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,$5)", [
      otherRequest,
      "telegram:99",
      "demo-tv",
      1,
      [1],
    ]);
    await db.query(
      "insert into searches(request,phase,attempt,revision,changed,summary,enabled) values($1,'review',1,1,now(),$2,false)",
      [ownerRequest, "Synthetic review"],
    );
    await db.query(
      "insert into searches(request,phase,attempt,revision,changed,summary,enabled) values($1,'review',1,1,now(),$2,false)",
      [otherRequest, "Synthetic other review"],
    );
    await db.query(
      "insert into assets(id,title,season,unit,state,bytes) values($1,'demo-tv',2,1,'available',$2)",
      [tvUnitOne, 5_000_000_000],
    );
    await db.query(
      "insert into assets(id,title,season,unit,state,bytes) values($1,'demo-tv',2,2,'running',$2)",
      [tvUnitTwo, 1_234_567],
    );
    await db.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id) values($1,$2,$3,$4,$5,$6)",
      [
        tvUnitOne,
        "a".repeat(64),
        PRIVATE_SOURCE + "/Harbor Lights S02E01 720p WEB-DL.mkv",
        5_000_000_000,
        {},
        null,
      ],
    );
    const insertDiscovery = async (
      request: string,
      key: string,
      release: unknown,
      decision: unknown,
      priority: number,
      rejected = false,
    ) =>
      db.query(
        "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack,priority) values($1,$2,$3,$4,1,$5,false,false,$6)",
        [request, key, release, decision, rejected, priority],
      );
    await insertDiscovery(ownerRequest, "000000000000", {}, { outcome: "review" }, -1);
    await insertDiscovery(ownerRequest, upgrade.key, upgrade.hit, decisionOnly(upgrade), 0);
    await insertDiscovery(ownerRequest, missing.key, missing.hit, decisionOnly(missing), 1);
    await insertDiscovery(
      ownerRequest,
      "444444444444",
      rejectedHit,
      decisionOnly(decide({ data: tv, season: 2, units: [4] }, [rejectedHit])[0]),
      2,
      true,
    );
    await insertDiscovery(ownerRequest, batch.key, batch.hit, decisionOnly(batch), 3);
    const otherHit: Hit = {
      ...missingHit,
      ref: PRIVATE_REF + ":other-season",
      name: "Harbor Lights S01E03 1080p WEB-DL",
    };
    await insertDiscovery(
      otherRequest,
      "555555555555",
      otherHit,
      decisionOnly(decide({ data: tv, season: 1, units: [1] }, [otherHit])[0]),
      0,
    );

    await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,$5)", [
      mangaRequest,
      "telegram:42",
      "demo-manga",
      1,
      [1, 2, 3],
    ]);
    await db.query(
      "insert into assets(id,title,season,unit,state,bytes) values($1,$2,1,1,'available',$3)",
      [mangaUnitOne, "demo-manga", 7_000_000],
    );
    await db.query(
      "insert into assets(id,title,season,unit,state,bytes) values($1,$2,1,3,'available',$3)",
      [mangaUnitThree, "demo-manga", 7_100_000],
    );
    await db.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id) values($1,$2,$3,$4,$5,$6)",
      [mangaUnitOne, "b".repeat(64), PRIVATE_SOURCE + "/Paper Comet v1.cbz", 7_000_000, {}, "v1"],
    );
    await db.query(
      "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values('demo-manga','c1','chapter','en',65,1,1,'2020-01-01',null),('demo-manga','v1','volume','en',80,1,3,'2021-01-01',1),('demo-manga','v1-deluxe','volume','en',95,1,3,'2022-01-01',1),('demo-manga','future-v1','volume','en',99,1,3,'2999-01-01',1)",
    );
  });
  return { upgrade, missing, rejectedHit, ownerRequest, mangaRequest };
}

test("simulated Telegram /collection uses real isolated SQL, owner scoping, replay and read-only advice", {
  skip: SKIP,
}, async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    await state.migrate();
    const seeded = await seedOwnerCollection(state);
    const before = await domainSnapshot(state);
    const messagesBefore = Number(
      (await state.pool.query("select count(*)::int as n from messages")).rows[0].n,
    );
    assert.equal(messagesBefore, 0);

    const pairedRaw = Number(process.env.TELEGRAM_PAIRED_AFTER ?? 0);
    const paired = Number.isSafeInteger(pairedRaw) && pairedRaw > 0 ? pairedRaw : 0;
    const base = paired + 1000;
    const updates: Update[] = [
      update(base + 1, 42, "/collection Harbor Lights season 2"),
      update(base + 2, 99, "/collection Harbor Lights season 2"),
      update(base + 3, 42, "/collection Transformers"),
      update(base + 4, 42, "/collection Paper Comet"),
      update(base + 5, 42, "/collection tmdb:1858"),
    ];
    const first = simulatedBot([updates]);
    await consume(state, first.bot, new Set(["42", "99"]));
    assert.deepEqual(first.polls, [paired]);
    assert.equal(first.sent.length, 5);
    assert.ok(first.sent.every((entry) => !entry.body.includes("\nRequest ")));

    const ownerReply = first.sent[0];
    assert.equal(ownerReply.actor, "telegram:42");
    assert.match(ownerReply.body, /Harbor Lights \(2026, tv\) · season 2 · advisory only/);
    assert.match(
      ownerReply.body,
      /Read-only advice only: no download, approval, replacement or deletion is started\./,
    );
    assert.match(ownerReply.body, /Desired 1-4 · installed 1 · pending 2 · missing 3-4/);
    assert.match(
      ownerReply.body,
      new RegExp(
        "Upgrade unit 1:.*S02E01 2160p HDR10 BluRay.*key " +
          seeded.upgrade.key.slice(0, 12) +
          ".*no automatic replacement occurs",
      ),
    );
    assert.match(ownerReply.body, /existing media and progress are preserved/);
    assert.match(
      ownerReply.body,
      new RegExp(
        "Missing unit 3: candidate Harbor Lights S02E03 1080p WEB-DL · key " +
          seeded.missing.key.slice(0, 12) +
          ".*advisory only",
      ),
    );
    assert.match(ownerReply.body, /Missing unit 4: .*no compatible candidate was found/);
    assert.match(
      ownerReply.body,
      /Reviewed 3 stored candidate\(s\): 2 rejected or incompatible, 1 did not cover unit 4/,
    );
    assert.match(ownerReply.body, /Unit 2 is already pending; no duplicate recommendation/);
    assert.match(ownerReply.body, /stored discovery candidate\(s\) had unusable metadata/);
    assert.ok(!ownerReply.body.includes("S02E04"), "rejected discoveries are not recommended");
    for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
      assert.ok(!ownerReply.body.includes(marker), "private metadata must not appear in advice");

    const otherReply = first.sent[1];
    assert.equal(otherReply.actor, "telegram:99");
    assert.match(otherReply.body, /Desired 1-4 · installed none · pending none · missing 1-4/);
    assert.ok(!otherReply.body.includes("S02E03"));
    assert.ok(!/Upgrade unit/.test(otherReply.body));
    assert.ok(!/key [a-f0-9]{12}/.test(otherReply.body));
    for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
      assert.ok(!otherReply.body.includes(marker));

    const ambiguous = first.sent[2];
    assert.match(ambiguous.body, /Multiple catalog titles match/);
    assert.match(ambiguous.body, /tmdb:1858/);
    assert.match(ambiguous.body, /tmdb:1857/);
    assert.ok(!ambiguous.body.includes(PRIVATE_REF));

    const mangaReply = first.sent[3];
    assert.match(mangaReply.body, /Paper Comet \(2026, manga\) · season 1 · advisory only/);
    assert.match(
      mangaReply.body,
      /Edition upgrade unit 1: .*v1-deluxe.*quality 95.*installed quality 80.*installed edition v1/,
    );
    assert.match(mangaReply.body, /existing files and reading progress are preserved/);
    assert.match(
      mangaReply.body,
      /Edition missing unit 2: eligible edition v1-deluxe \(quality 95\) · volume · units 1-3 for review/,
    );
    assert.match(
      mangaReply.body,
      /Edition review unit 3: Installed quality for unit 3 is unknown; cannot recommend an upgrade safely/,
    );
    assert.match(mangaReply.body, /Unit 3: installed quality metadata is missing/);
    assert.ok(!mangaReply.body.includes("future-v1"), "future editions are not offered");
    assert.ok(!mangaReply.body.includes(PRIVATE_SOURCE));

    const exact = first.sent[4];
    assert.match(exact.body, /Transformers \(2007, movie\) · season 1 · advisory only/);
    assert.match(exact.body, /Missing unit 1: .*no compatible candidate was found/);
    assert.match(exact.body, /No stored candidates were found for this unit/);

    // Only replay/conversation and offset state may change; no collection action runs.
    assert.equal(await domainSnapshot(state), before);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from messages")).rows[0].n),
      5,
    );
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from conversations")).rows[0].n),
      2,
    );
    assert.equal(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0].pointer,
      String(base + 6),
    );
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from acquisition_steps")).rows[0].n),
      0,
    );
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n),
      0,
    );

    const ownerMid = String(base + 1);
    const storedOwnerReply = (
      await state.pool.query("select reply from messages where actor=$1 and mid=$2", [
        "telegram:42",
        ownerMid,
      ])
    ).rows[0].reply as Reply;
    assert.equal(ownerReply.body, storedOwnerReply.text);
    const requests = new Requests(state);
    const replay = await requests.handle("telegram:42", ownerMid, "/collection Harbor Lights season 2");
    assert.deepEqual(replay, storedOwnerReply);
    assert.equal(await domainSnapshot(state), before);

    // Replaying the same update batch after the stored offset must not deliver again.
    const duplicate = simulatedBot([updates]);
    await consume(state, duplicate.bot, new Set(["42", "99"]));
    assert.deepEqual(duplicate.polls, [base + 6]);
    assert.equal(duplicate.sent.length, 0);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from messages")).rows[0].n),
      5,
    );
    assert.equal(await domainSnapshot(state), before);

    const restarted = new State(schema);
    try {
      await assertIsolated(restarted, schema);
      const restartReplay = await new Requests(restarted).handle(
        "telegram:42",
        ownerMid,
        "/collection Harbor Lights season 2",
      );
      assert.deepEqual(restartReplay, storedOwnerReply);
      const afterRestart = await restarted.pool.query(
        "select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb) as data from (select * from requests order by id) x",
      );
      assert.ok(Array.isArray(afterRestart.rows[0].data));
    } finally {
      await restarted.close();
    }
    assert.equal(await domainSnapshot(state), before);
  });
});

test("isolated /collection counts verified owner volume coverage, isolates actors and keeps sparse chapters", {
  skip: SKIP,
}, async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    await state.migrate();
    const owner = "telegram:42";
    const other = "telegram:99";
    const peer = "telegram:77";
    const volumeTitle: Title = {
      id: "live-volume-manga",
      name: "Synthetic Volume Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      units: [1, 2, 3, 4, 5, 6, 7, 8],
      released: 8,
      volumesOnly: true,
      firstVolume: [1, 2, 3, 4, 5, 6, 7, 8],
    };
    const sparseTitle: Title = {
      id: "live-sparse-manga",
      name: "Synthetic Sparse Chapters",
      year: 2021,
      kind: "manga",
      aliases: [],
      units: [1, 3],
      released: 2,
      volumesOnly: true,
    };
    const parent = crypto.randomUUID();
    const sparseParent = crypto.randomUUID();
    await state.tx(async (db) => {
      await state.put(db, volumeTitle);
      await state.put(db, sparseTitle);
      await db.query("insert into requests(actor,title,season,units) values($1,$2,1,$3)", [
        owner,
        volumeTitle.id,
        [1, 2, 3],
      ]);
      await db.query(
        "insert into follows(actor,title,season,requested,downloaded) values($1,$2,1,$3,$4)",
        [owner, volumeTitle.id, [1, 2, 3], [1, 2, 3]],
      );
      await db.query("insert into requests(actor,title,season,units) values($1,$2,1,$3)", [
        peer,
        volumeTitle.id,
        [5],
      ]);
      await db.query("insert into requests(actor,title,season,units) values($1,$2,1,$3)", [
        owner,
        sparseTitle.id,
        [1],
      ]);
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes) values($1,$2,1,1,'available',50000000)",
        [parent, volumeTitle.id],
      );
      for (let unit = 2; unit <= 8; unit++)
        await db.query(
          "insert into assets(id,title,season,unit,state,bytes,covered_by) values($1,$2,1,$3,'available',50000000,$4)",
          [crypto.randomUUID(), volumeTitle.id, unit, parent],
        );
      await db.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,$3,$4,$5,$6,$7)",
        [
          parent,
          "d".repeat(64),
          PRIVATE_SOURCE + "/Volume Ledger v01.cbz",
          50_000_000,
          {},
          1,
          "viz-en-v01",
        ],
      );
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,'viz-en-v01','volume','en',85,1,8,'2020-01-01',1),($1,'viz-en-v02','volume','en',95,9,16,'2022-01-01',2)",
        [volumeTitle.id],
      );
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes) values($1,$2,1,1,'available',40000000)",
        [sparseParent, sparseTitle.id],
      );
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes,covered_by) values($1,$2,1,3,'available',40000000,$3)",
        [crypto.randomUUID(), sparseTitle.id, sparseParent],
      );
      await db.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,$3,$4,$5,$6,$7)",
        [
          sparseParent,
          "e".repeat(64),
          PRIVATE_SOURCE + "/Sparse Chapters v01.cbz",
          40_000_000,
          {},
          1,
          "sparse-v1",
        ],
      );
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,'sparse-v1','volume','en',80,1,3,'2021-01-01',1)",
        [sparseTitle.id],
      );
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);

    const ownerReply = await requests.handle(
      owner,
      "live-volume-owner-1",
      "/collection live-volume-manga",
    );
    assert.match(
      ownerReply.text,
      /Synthetic Volume Ledger \(2020, manga\) · season 1 · advisory only/,
    );
    assert.match(ownerReply.text, /Desired 1-8 · installed 1-8 · pending none · missing none/);
    assert.match(
      ownerReply.text,
      /Requested 1-3 · accessible volume coverage 1-8 \(adds 4-8\)\./,
    );
    assert.match(ownerReply.text, /No missing-unit or upgrade recommendations\./);
    assert.match(ownerReply.text, /Editions: missing 0 · upgrades 0 · review 0 · unchanged 8/);
    assert.ok(!/Missing unit|Edition missing|Edition upgrade/.test(ownerReply.text));
    assert.ok(!ownerReply.text.includes("viz-en-v02"));
    assert.ok(!ownerReply.text.includes(PRIVATE_SOURCE));

    const otherReply = await requests.handle(
      other,
      "live-volume-other-1",
      "/collection live-volume-manga",
    );
    assert.match(otherReply.text, /Desired 1-8 · installed none · pending none · missing 1-8/);
    assert.ok(!/Requested |accessible volume coverage/.test(otherReply.text));
    assert.ok(!otherReply.text.includes(PRIVATE_SOURCE));

    const peerReply = await requests.handle(
      peer,
      "live-volume-peer-1",
      "/collection live-volume-manga",
    );
    assert.match(peerReply.text, /Desired 1-8 · installed 5 · pending none · missing 1-4,6-8/);
    assert.ok(!/Requested |accessible volume coverage/.test(peerReply.text));
    assert.ok(!peerReply.text.includes(PRIVATE_SOURCE));

    const sparseReply = await requests.handle(
      owner,
      "live-sparse-owner-1",
      "/collection live-sparse-manga",
    );
    assert.match(sparseReply.text, /Desired 1,3 · installed 1,3 · pending none · missing none/);
    assert.match(sparseReply.text, /Requested 1 · accessible volume coverage 1,3 \(adds 3\)\./);
    assert.match(sparseReply.text, /Editions: missing 0 · upgrades 0 · review 0 · unchanged 2/);
    assert.ok(
      !/Missing unit 2|Missing unit 3|Edition missing unit 2|Edition missing unit 3/.test(
        sparseReply.text,
      ),
    );
    assert.ok(!sparseReply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("isolated manga intent validation, qualifiers, cancellation, linkage retention and >500 truthfulness", {
  skip: SKIP,
}, async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const requests = new Requests(state);
    const ask = (actor: string, text: string, mid: string = crypto.randomUUID()) =>
      requests.handle(actor, mid, text);
    const series = (id: string, name: string, through: number): Title => ({
      id,
      name,
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through, finished: false, source: "mangabaka" },
    });
    await state.tx(async (db) => {
      await state.put(db, series("manga:intent-ledger", "Intent Ledger", 143));
      await state.put(db, series("manga:invalid-check", "Invalid Check", 143));
      await state.put(db, series("manga:latest-exorcist", "Latest Exorcist", 143));
      await state.put(db, series("manga:sample-hero", "Sample Hero", 143));
      await state.put(db, series("manga:big-ledger", "Big Ledger", 600));
    });
    const intent = async (id: string) =>
      (
        await state.pool.query(
          "select actor,title,scope,chapter,status,request from manga_intents where actor='local' and title=$1 and season=1",
          [id],
        )
      ).rows[0];
    const counts = async () =>
      (
        await state.pool.query(
          "select (select count(*)::int from requests) requests,(select count(*)::int from assets) assets,(select count(*)::int from follows) follows",
        )
      ).rows[0];

    for (const input of [
      "Download Invalid Check chapter 0",
      "Download Invalid Check chapter 100001",
      "Download Invalid Check ch. 144",
    ]) {
      const reply = await ask("local", input);
      assert.match(reply.text, /Invalid chapter number|beyond the verified publication endpoint/);
      assert.ok(!/Reply yes/.test(reply.text));
    }
    assert.equal(await intent("manga:invalid-check"), undefined);
    assert.deepEqual(await counts(), { requests: 0, assets: 0, follows: 0 });

    const chOffer = await ask("local", "Download Intent Ledger ch. 12");
    assert.match(chOffer.text, /#12\b/);
    const confirmMid = "intent-ledger-ch12-yes";
    const accepted = await ask("local", "yes", confirmMid);
    assert.ok(accepted.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [accepted.request])).rows[0]
        .units,
      [12],
    );
    assert.equal((await intent("manga:intent-ledger"))?.status, "confirmed");
    assert.equal((await intent("manga:intent-ledger"))?.request, accepted.request);
    const replay = await ask("local", "yes", confirmMid);
    assert.equal(replay.request, accepted.request);
    assert.equal((await intent("manga:intent-ledger"))?.request, accepted.request);
    for (const bad of [
      "Download Intent Ledger chapter 0",
      "Download Intent Ledger chapter 100001",
      "Download Intent Ledger chapter 144",
    ]) {
      const reply = await ask("local", bad);
      assert.match(reply.text, /Invalid chapter number|beyond the verified publication endpoint/);
    }
    const unchanged = await intent("manga:intent-ledger");
    assert.equal(unchanged?.status, "confirmed");
    assert.equal(unchanged?.request, accepted.request);
    assert.equal(unchanged?.scope, "chapter");
    assert.equal(unchanged?.chapter, 12);

    // Draft/cancel/no cannot erase earlier confirmed linkage.
    const draft = await ask("local", "Download Intent Ledger sample");
    assert.match(draft.text, /#1–3\b/);
    const cancelled = await ask("local", "no");
    assert.match(cancelled.text, /Selection cleared/);
    const retained = await intent("manga:intent-ledger");
    assert.equal(retained?.status, "confirmed");
    assert.equal(retained?.request, accepted.request);
    assert.equal(retained?.scope, "chapter");

    // Duplicate offer/yes retains the confirmed request ID.
    const duplicateOffer = await ask("local", "Download Intent Ledger chapter 12");
    assert.match(duplicateOffer.text, /#12\b/);
    const duplicateYes = await ask("local", "yes");
    assert.match(duplicateYes.text, /Already requested/);
    assert.equal(duplicateYes.request, accepted.request);
    assert.equal((await intent("manga:intent-ledger"))?.request, accepted.request);

    // A standalone cancelled draft is stored as cancelled and can be reopened.
    const cancelTitle = "manga:cancel-state";
    await state.tx((db) => state.put(db, series(cancelTitle, "Cancel State", 3)));
    assert.match((await ask("local", "Download Cancel State")).text, /#1–3\b/);
    assert.equal((await intent(cancelTitle))?.status, "offered");
    assert.match((await ask("local", "cancel")).text, /Selection cleared/);
    assert.equal((await intent(cancelTitle))?.status, "cancelled");
    assert.match((await ask("local", "Download Cancel State")).text, /#1–3\b/);
    assert.equal((await intent(cancelTitle))?.status, "offered");

    // Qualifiers inside a matched title do not become request scopes.
    const latestTitle = await ask("local", "Download Latest Exorcist");
    assert.match(latestTitle.text, /1–143/);
    assert.equal((await intent("manga:latest-exorcist"))?.scope, "series");
    await ask("local", "no");
    const latestExplicit = await ask("local", "Download Latest Exorcist latest chapter");
    assert.match(latestExplicit.text, /#143\b/);
    assert.equal((await intent("manga:latest-exorcist"))?.scope, "latest");
    await ask("local", "no");
    const sampleTitle = await ask("local", "Download Sample Hero");
    assert.match(sampleTitle.text, /1–143/);
    assert.equal((await intent("manga:sample-hero"))?.scope, "series");
    await ask("local", "no");
    const sampleExplicit = await ask("local", "Download Sample Hero sample");
    assert.match(sampleExplicit.text, /1–3\b/);
    assert.equal((await intent("manga:sample-hero"))?.scope, "sample");
    await ask("local", "no");

    // Unresolved unqualified series preserve intent instead of silently sampling.
    const unresolvedTitle: Title = {
      id: "manga:unresolved-series",
      name: "Unresolved Series",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
    };
    await state.tx((db) => state.put(db, unresolvedTitle));
    const beforeUnresolved = await counts();
    const unresolved = await ask("local", "Download Unresolved Series");
    assert.match(
      unresolved.text,
      /publication endpoint is unresolved; series intent preserved and no sample was queued/,
    );
    assert.deepEqual(await counts(), beforeUnresolved);
    assert.equal((await intent("manga:unresolved-series"))?.scope, "series");
    assert.equal((await intent("manga:unresolved-series"))?.status, "offered");
    assert.match((await ask("local", "Download Unresolved Series sample")).text, /#1–3\b/);
    await ask("local", "no");

    // >500 endpoints truthfully disclose truncation and missing coverage.
    const bigOffer = await ask("local", "Download Big Ledger");
    assert.match(bigOffer.text, /1–500 of 600 \(truncated\)/);
    const bigAccepted = await ask("local", "yes");
    assert.ok(bigAccepted.request);
    const bigUnits = (
      await state.pool.query("select units from requests where id=$1", [bigAccepted.request])
    ).rows[0].units as number[];
    assert.equal(bigUnits.length, 500);
    assert.equal(bigUnits.at(-1), 500);
    const bigReply = await ask("local", "/collection Big Ledger");
    assert.match(bigReply.text, /Desired 1-500/);
    assert.match(bigReply.text, /missing 1-600/);
    assert.match(bigReply.text, /600/);
    assert.match(bigReply.text, /501-600|first 500|limited to/i);
  });
});

test("temporary collection schema teardown runs after SQL failure and never drops shared schemas", {
  skip: SKIP,
}, async () => {
  const check = controlState();
  try {
    await assert.rejects(dropOwnedSchema(check, "public", true), /REFUSE_DROP_SCHEMA/);
    const publicCount = await check.pool.query(
      "select count(*)::int as n from information_schema.schemata where schema_name='public'",
    );
    assert.equal(Number(publicCount.rows[0].n), 1);

    let failedSchema = "";
    await assert.rejects(
      withSchema(async (state, schema) => {
        failedSchema = schema;
        await assertIsolated(state, schema);
        await state.pool.query("insert into titles(id,data) values($1,$2)", [
          "failure-probe",
          { id: "failure-probe", name: "Failure Probe", year: 2026, kind: "movie", aliases: [] },
        ]);
        // A real PostgreSQL constraint error must still clean up the generated schema.
        await state.pool.query("insert into titles(id,data) values($1,$2)", [
          "failure-probe",
          { id: "failure-probe", name: "Failure Probe", year: 2026, kind: "movie", aliases: [] },
        ]);
      }),
      /duplicate key/,
    );
    assert.match(failedSchema, /^test_[a-f0-9]{32}$/);
    const remaining = await check.pool.query(
      "select count(*)::int as n from information_schema.schemata where schema_name=$1",
      [failedSchema],
    );
    assert.equal(Number(remaining.rows[0].n), 0);
    const objects = await check.pool.query(
      "select count(*)::int as n from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1",
      [failedSchema],
    );
    assert.equal(Number(objects.rows[0].n), 0);
    const publicStill = await check.pool.query(
      "select count(*)::int as n from information_schema.schemata where schema_name='public'",
    );
    assert.equal(Number(publicStill.rows[0].n), 1);
  } finally {
    await check.close();
  }
});
