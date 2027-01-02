import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { collectionLimits, collectionUsage } from "../packages/core/collection-commands";
import { command, control } from "../packages/core/controls";
import { Requests } from "../packages/core/requests";
import type { Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

const PRIVATE_SOURCE = "PRIVATE_SOURCE_TOKEN_9f3";
const PRIVATE_REF = "PRIVATE_REF_TOKEN_9f3";
const PRIVATE_HASH = "PRIVATE_HASH_TOKEN_9f3";

async function putTitle(state: State, title: Title) {
  await state.tx((db) => state.put(db, title));
}

async function withCollectionSchema<T>(fn: (state: State) => Promise<T>) {
  return withSchema(async (state) => {
    await state.pool.query(
      "update titles set data=data-'retired' where id=any($1::text[])",
      [["demo", "demo-manga", "demo-tv"]],
    );
    return fn(state);
  });
}

async function addRequest(
  state: State,
  actor: string,
  title: string,
  season: number,
  units: number[],
) {
  const id = crypto.randomUUID();
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,$5)",
    [id, actor, title, season, units],
  );
  return id;
}

async function addFollow(
  state: State,
  actor: string,
  title: string,
  season: number,
  requested: number[],
  downloaded: number[] = [],
  watched: number[] = [],
) {
  await state.pool.query(
    "insert into follows(actor,title,season,enabled,requested,downloaded,watched) values($1,$2,$3,true,$4,$5,$6)",
    [actor, title, season, requested, downloaded, watched],
  );
}

async function addSearch(state: State, request: string, attempt = 1, changed = 1) {
  await state.pool.query(
    "insert into searches(request,phase,attempt,changed) values($1,'review',$2,to_timestamp($3))",
    [request, attempt, changed],
  );
  return { request, attempt, changed, phase: "review" };
}

async function addDiscovery(
  state: State,
  request: string,
  key: string,
  release: unknown,
  decision: { outcome?: string } | null,
  priority = 0,
  extra: { attempt?: number; rejected?: boolean } = {},
) {
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,priority,attempt,rejected,reject_source) values($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8)",
    [
      request,
      key,
      JSON.stringify(release),
      JSON.stringify(decision),
      priority,
      extra.attempt ?? 1,
      extra.rejected ?? false,
      extra.rejected ? "user" : null,
    ],
  );
}

async function addAsset(
  state: State,
  row: {
    id?: string;
    title: string;
    season: number;
    unit: number;
    state: string;
    bytes?: string | number | null;
    covered_by?: string | null;
  },
) {
  const id = row.id ?? crypto.randomUUID();
  await state.pool.query(
    "insert into assets(id,title,season,unit,state,bytes,covered_by) values($1,$2,$3,$4,$5,$6,$7)",
    [id, row.title, row.season, row.unit, row.state, row.bytes ?? 0, row.covered_by ?? null],
  );
  return { ...row, id };
}

async function addSource(
  state: State,
  asset: string,
  source_name: string,
  edition_id?: string,
  volume_number?: number,
) {
  await state.pool.query(
    "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id,volume_number) values($1,$2,$3,0,'{}'::jsonb,$4,$5)",
    [
      asset,
      crypto.randomUUID(),
      source_name,
      edition_id ?? null,
      volume_number ?? null,
    ],
  );
}

async function addStep(
  state: State,
  asset: string,
  request: string,
  stepState: string,
  key: string,
  revision = 0,
) {
  await state.pool.query(
    "insert into acquisition_steps(asset,request,key,state,revision,progress,progress_at,error,failures) values($1,$2,$3,$4,$5,0,now(),null,0)",
    [asset, request, key, stepState, revision],
  );
}

async function addPostTransfer(
  state: State,
  asset: string,
  request: string,
  state_: string,
  error: string | undefined,
  key: string,
  revision = 0,
) {
  await state.pool.query(
    "insert into post_transfers(asset,request,key,revision,state,error) values($1,$2,$3,$4,$5,$6)",
    [asset, request, key, revision, state_, error ?? null],
  );
}

async function addEdition(
  state: State,
  edition: {
    title: string;
    id: string;
    format: string;
    language: string;
    quality: number;
    volume_number?: number | null;
    first_unit: number;
    last_unit: number;
    released: string;
  },
) {
  await state.pool.query(
    "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,$2,$3,$4,$5,$6,$7,$8::date,$9)",
    [
      edition.title,
      edition.id,
      edition.format,
      edition.language,
      edition.quality,
      edition.first_unit,
      edition.last_unit,
      edition.released,
      edition.volume_number ?? null,
    ],
  );
}

async function addProgress(
  state: State,
  row: { actor: string; title: string; season: number; unit: number; position: number; completed: boolean },
) {
  await state.pool.query(
    "insert into progress(actor,title,season,unit,position,completed) values($1,$2,$3,$4,$5,$6)",
    [row.actor, row.title, row.season, row.unit, row.position, row.completed],
  );
}

async function addReadingOrder(
  state: State,
  title: string,
  unit: number,
  edition: string,
) {
  await state.pool.query(
    "insert into reading_order(title,unit,edition) values($1,$2,$3)",
    [title, unit, edition],
  );
}

async function domainSnapshot(state: State) {
  const queries: [string, string][] = [
    ["titles", "select id,data from titles order by id"],
    ["requests", "select * from requests order by id"],
    ["follows", "select * from follows order by actor,title,season"],
    ["searches", "select * from searches order by request"],
    ["discoveries", "select * from discoveries order by request,key"],
    ["assets", "select * from assets order by id"],
    ["sources", "select * from sources order by asset"],
    ["steps", "select * from acquisition_steps order by asset"],
    ["postTransfers", "select * from post_transfers order by asset"],
    ["editions", "select * from editions order by title,id"],
    ["progress", "select * from progress order by actor,title,season,unit"],
    ["readingOrder", "select * from reading_order order by title,unit"],
  ];
  const snapshot: Record<string, unknown[]> = {};
  for (const [name, sql] of queries) snapshot[name] = (await state.pool.query(sql)).rows;
  return JSON.stringify(snapshot);
}

const runControl = (state: State, actor: string, input: string) =>
  state.tx((db) => control(db, actor, input));

const hit = (name: string, ref: string, extra: Partial<Hit> = {}): Hit => ({
  provider: "prowlarr",
  origin: "1337x",
  ref: PRIVATE_REF + ":" + ref,
  name,
  seeds: 12,
  ...extra,
});

async function seedTv(state: State, actor: string) {
  const request = await addRequest(state, actor, "demo-tv", 2, [1]);
  await addFollow(state, actor, "demo-tv", 2, [2]);
  await addSearch(state, request, 1, 20);
  const available = await addAsset(state, {
    title: "demo-tv",
    season: 2,
    unit: 1,
    state: "available",
    bytes: "5000000000",
  });
  await addSource(state, available.id, PRIVATE_SOURCE + "/Harbor Lights S02E01 720p WEB-DL.mkv");
  await addAsset(state, {
    title: "demo-tv",
    season: 2,
    unit: 2,
    state: "running",
    bytes: "1234567",
  });
  await addDiscovery(
    state,
    request,
    "111111111111",
    hit("Harbor Lights S02E01 2160p HDR10 BluRay", "upgrade", {
      infoHash: PRIVATE_HASH + "a",
      bytes: 20 * 1024 ** 3,
      description: "Video Bitrate: 18 Mbps",
    }),
    { outcome: "review" },
    0,
  );
  await addDiscovery(
    state,
    request,
    "333333333333",
    hit("Harbor Lights S02E03 1080p WEB-DL", "missing", {
      infoHash: PRIVATE_HASH + "b",
      bytes: 4 * 1024 ** 3,
    }),
    { outcome: "review" },
    1,
  );
  await addDiscovery(
    state,
    request,
    "444444444444",
    hit("Harbor Lights S02E04 1080p WEB-DL", "rejected", {
      infoHash: PRIVATE_HASH + "c",
    }),
    { outcome: "review" },
    2,
    { rejected: true },
  );
}

test("local and Telegram collection commands are bounded, advisory and leak no private metadata", async () => {
  await withCollectionSchema(async (state) => {
    await seedTv(state, "local");
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const local = await requests.handle(
      "local",
      "local-collection-1",
      "/collection Harbor Lights season 2",
    );
    assert.match(local.text, /Harbor Lights \(2026, tv\) · season 2 · advisory only/);
    assert.match(
      local.text,
      /Read-only advice only: no download, approval, replacement or deletion is started/,
    );
    assert.match(local.text, /Desired 1-4 · installed 1 · pending 2 · missing 3-4/);
    assert.match(
      local.text,
      /Upgrade unit 1: installed Harbor Lights S02E01 720p WEB-DL\.mkv · quality \d+ candidate Harbor Lights S02E01 2160p HDR10 BluRay · key [a-f0-9]{12} · review · quality \d+/,
    );
    assert.match(local.text, /no automatic replacement/);
    assert.match(local.text, /existing media and progress are preserved/);
    assert.match(local.text, /candidate Harbor Lights S02E03 1080p WEB-DL/);
    assert.match(local.text, /Verify permissions and authorization before acquisition/);
    assert.match(local.text, /Missing unit 4:/);
    assert.match(local.text, /no compatible candidate/);
    assert.match(local.text, /Reviewed 2 stored candidate\(s\): 2 rejected or incompatible/);
    assert.match(local.text, /Unit 2 is already pending; no duplicate recommendation/);
    assert.ok(!/Upgrade unit 2|Missing unit 2/.test(local.text));
    for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
      assert.ok(!local.text.includes(marker), "private metadata must not appear in advice");
    assert.equal(await domainSnapshot(state), before, "local command must not mutate domain data");
  });

  // Telegram entry path uses the same read-only command with its own actor scope.
  await withCollectionSchema(async (telegramState) => {
    await seedTv(telegramState, "telegram:42");
    const telegramBefore = await domainSnapshot(telegramState);
    const telegram = new Requests(telegramState);
    const reply = await telegram.handle("telegram:42", "tg-collection-1", "/collection demo-tv season 2");
    assert.match(reply.text, /Upgrade unit 1:/);
    assert.match(reply.text, /Missing unit 3: candidate Harbor Lights S02E03 1080p WEB-DL/);
    assert.ok(!reply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(telegramState), telegramBefore);
    const replay = await telegram.handle("telegram:42", "tg-collection-1", "/collection demo-tv season 2");
    assert.deepEqual(replay, reply);
    assert.equal(await domainSnapshot(telegramState), telegramBefore);
  });
});

test("collection commands isolate actors, follows and discoveries across local and Telegram", async () => {
  await withCollectionSchema(async (state) => {
    await seedTv(state, "telegram:42");
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const otherTelegram = await requests.handle(
      "telegram:99",
      "tg-other-1",
      "/collection Harbor Lights season 2",
    );
    assert.match(otherTelegram.text, /Desired 1-4 · installed none · pending none · missing 1-4/);
    assert.ok(!otherTelegram.text.includes("Harbor Lights S02E03"));
    assert.ok(!/Upgrade unit/.test(otherTelegram.text));
    assert.ok(!/key [a-f0-9]{12}/.test(otherTelegram.text));
    for (const marker of [PRIVATE_SOURCE, PRIVATE_REF, PRIVATE_HASH])
      assert.ok(!otherTelegram.text.includes(marker));
    const otherLocal = await requests.handle("local", "local-other-1", "/collection demo-tv season 2");
    assert.match(otherLocal.text, /installed none · pending none · missing 1-4/);
    assert.ok(!otherLocal.text.includes("Harbor Lights S02E03"));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("edition advice distinguishes upgrade reasons and unknown installed evidence", async () => {
  await withCollectionSchema(async (state) => {
    const request = await addRequest(state, "local", "demo-manga", 1, [1, 3]);
    await addSearch(state, request, 1, 10);
    const volume = await addAsset(state, {
      title: "demo-manga",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "7000000",
    });
    await addSource(state, volume.id, PRIVATE_SOURCE + "/Paper Comet v1.cbz", "v1");
    await addAsset(state, {
      title: "demo-manga",
      season: 1,
      unit: 3,
      state: "available",
      bytes: "7100000",
    });
    await addEdition(state, {
      title: "demo-manga",
      id: "c1",
      format: "chapter",
      language: "en",
      quality: 65,
      volume_number: null,
      first_unit: 1,
      last_unit: 1,
      released: "2020-01-01",
    });
    await addEdition(state, {
      title: "demo-manga",
      id: "v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 3,
      released: "2021-01-01",
    });
    await addEdition(state, {
      title: "demo-manga",
      id: "v1-deluxe",
      format: "volume",
      language: "en",
      quality: 95,
      volume_number: 1,
      first_unit: 1,
      last_unit: 3,
      released: "2022-01-01",
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const reply = await requests.handle("local", "edition-1", "/collection demo-manga");
    assert.match(reply.text, /Paper Comet \(2026, manga\) · season 1 · advisory only/);
    assert.match(reply.text, /Edition upgrade unit 1: .*v1-deluxe.*quality 95.*installed quality 80/);
    assert.match(reply.text, /existing files and reading progress are preserved/);
    assert.match(reply.text, /Edition missing unit 2: eligible edition v1-deluxe \(quality 95\)/);
    assert.match(reply.text, /Edition review unit 3: Installed quality for unit 3 is unknown/);
    assert.match(reply.text, /Unit 3: installed quality metadata is missing; upgrade not recommended/);
    assert.ok(!reply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection advice reports evidence gaps and ignores unusable stored discoveries", async () => {
  await withCollectionSchema(async (state) => {
    const request = await addRequest(state, "local", "demo-tv", 2, [1]);
    await addSearch(state, request, 1, 10);
    await addAsset(state, {
      title: "demo-tv",
      season: 2,
      unit: 1,
      state: "available",
      bytes: "4000000000",
    });
    await addDiscovery(state, request, "000-malformed", null, { outcome: "review" }, -1);
    const candidate = hit("Harbor Lights S02E03 1080p WEB-DL", "valid", {
      infoHash: PRIVATE_HASH + "d",
      bytes: 4 * 1024 ** 3,
    });
    for (let index = 0; index < collectionLimits.discoveries; index++)
      await addDiscovery(
        state,
        request,
        "candidate-" + String(index).padStart(4, "0"),
        candidate,
        { outcome: "review" },
        index,
      );
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const reply = await requests.handle("local", "gap-1", "/collection demo-tv season 2");
    assert.match(reply.text, /Unit 1: installed quality metadata is missing; upgrade not recommended/);
    assert.ok(!/Upgrade unit 1/.test(reply.text));
    assert.match(reply.text, /stored discovery candidate\(s\) had unusable metadata and were ignored/);
    assert.match(reply.text, /Candidate inspection was limited to the first 80 stored discoveries/);
    assert.match(reply.text, /Missing unit 3: candidate Harbor Lights S02E03 1080p WEB-DL/);
    assert.match(reply.text, /Missing unit 4:/);
    assert.ok(reply.text.length <= collectionLimits.outputChars);
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection input validation rejects malformed commands and ambiguous titles without writes", async () => {
  await withCollectionSchema(async (state) => {
    await putTitle(state, {
      id: "retired-title",
      name: "Retired Title",
      year: 2020,
      kind: "movie",
      aliases: [],
      retired: true,
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    for (const input of [
      "/collection",
      "/collection   ",
      "/collection demo-tv season 0",
      "/collection demo-tv season 201",
      "/collection demo-tv season abc",
      "/collection demo-tv season 2 extra",
      "/collection demo-tv\nseason 2",
      "/collection " + "x".repeat(collectionLimits.titleQuery + 1),
    ]) {
      const reply = await requests.handle("local", crypto.randomUUID(), input);
      assert.equal(reply.text, collectionUsage, input);
    }
    assert.equal(
      await runControl(state, "", "/collection demo-tv"),
      "Collection advice unavailable.",
    );
    assert.equal(
      await runControl(state, "local", "/collection " + "x".repeat(600)),
      collectionUsage,
    );
    const missing = await requests.handle("local", "missing-1", "/collection does-not-exist");
    assert.match(missing.text, /No matching catalog title/);
    const retired = await requests.handle("local", "retired-1", "/collection retired-title");
    assert.match(retired.text, /No matching catalog title/);
    const season = await requests.handle("local", "season-1", "/collection demo-tv season 3");
    assert.match(
      season.text,
      /Season 3 is not listed for Harbor Lights \(2026, tv\)\. Available seasons: 1-2\./,
    );
    const ambiguous = await requests.handle("local", "ambiguous-1", "/collection Transformers");
    assert.match(ambiguous.text, /Multiple catalog titles match/);
    assert.match(ambiguous.text, /tmdb:1858/);
    assert.match(ambiguous.text, /tmdb:1857/);
    assert.ok(command.test("/collection Harbor Lights"));
    assert.ok(command.test("/collection"));
    assert.ok(!command.test("/collectionx Harbor Lights"));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection advice handles season words, empty seasons, held units and malformed edition dates", async () => {
  await withCollectionSchema(async (state) => {
    await putTitle(state, {
      id: "season-title",
      name: "A Season to Remember",
      year: 2026,
      kind: "movie",
      aliases: [],
    });
    await putTitle(state, {
      id: "empty-seasons",
      name: "Empty Seasons",
      year: 2026,
      kind: "tv",
      aliases: [],
      seasons: [],
    });
    await putTitle(state, {
      id: "held-show",
      name: "Held Show",
      year: 2026,
      kind: "tv",
      aliases: [],
      seasons: [{ released: 2 }],
    });
    const heldRequest = await addRequest(state, "local", "held-show", 1, [1]);
    await addSearch(state, heldRequest, 1, 10);
    await addAsset(state, {
      title: "held-show",
      season: 1,
      unit: 1,
      state: "held",
      bytes: "1000",
    });
    const mangaRequest = await addRequest(state, "local", "demo-manga", 1, [1]);
    await addSearch(state, mangaRequest, 1, 10);
    const mangaVolume = await addAsset(state, {
      title: "demo-manga",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "7000000",
    });
    await addSource(state, mangaVolume.id, "synthetic/Paper Comet v1.cbz", "v1");
    await addEdition(state, {
      title: "demo-manga",
      id: "v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 1,
      released: "2021-01-01",
    });
    await addEdition(state, {
      title: "demo-manga",
      id: "bad-date",
      format: "volume",
      language: "en",
      quality: 99,
      volume_number: 2,
      first_unit: 2,
      last_unit: 2,
      released: "0001-01-01",
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const seasonal = await requests.handle("local", "season-word-1", "/collection A Season to Remember");
    assert.match(seasonal.text, /A Season to Remember \(2026, movie\) · season 1 · advisory only/);
    assert.match(seasonal.text, /Missing unit 1:/);
    const empty = await requests.handle("local", "empty-seasons-1", "/collection Empty Seasons");
    assert.match(empty.text, /Empty Seasons \(2026, tv\) has no listed seasons/);
    assert.ok(!/Available seasons: 1-0/.test(empty.text));
    const held = await requests.handle("local", "held-unit-1", "/collection Held Show");
    assert.match(
      held.text,
      /Desired 1-2 · installed none · pending 1 · missing 2/,
    );
    assert.match(
      held.text,
      /Unit 1 is already pending; no duplicate recommendation\. Current state: held\. Resolve the hold before retrying\./,
    );
    assert.match(held.text, /Missing unit 2:/);
    const dated = await requests.handle("local", "bad-date-1", "/collection Paper Comet");
    assert.match(dated.text, /1 stored edition row\(s\) had unusable metadata and were ignored/);
    assert.ok(!dated.text.includes("bad-date"));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection reports owner-scoped staged held movie state without marking it missing or leaking to another actor", async () => {
  await withCollectionSchema(async (state) => {
    const owner = "telegram:42";
    const other = "telegram:99";
    const ownerRequest = await addRequest(state, owner, "tmdb:1858", 1, [1]);
    await addSearch(state, ownerRequest, 1, 10);
    const otherRequest = await addRequest(state, other, "tmdb:1858", 1, [1]);
    await addSearch(state, otherRequest, 1, 10);
    const asset = await addAsset(state, {
      title: "tmdb:1858",
      season: 1,
      unit: 1,
      state: "needs_source",
      bytes: "0",
    });
    const key = "held-step-key";
    await addDiscovery(state, ownerRequest, key, null, { outcome: "reject" }, 0);
    await addStep(state, asset.id, ownerRequest, "prestaged", key);
    await addPostTransfer(state, asset.id, ownerRequest, "held", "RIGHTS_REVIEW", key);
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const ownerReply = await requests.handle(owner, "held-movie-1", "/collection tmdb:1858");
    assert.match(ownerReply.text, /Transformers \(2007, movie\) · season 1 · advisory only/);
    assert.match(ownerReply.text, /Desired 1 · installed none · pending 1 · missing none/);
    assert.match(ownerReply.text, /No missing-unit or upgrade recommendations/);
    assert.ok(!/Missing unit 1/.test(ownerReply.text));
    assert.ok(!/no compatible candidate/.test(ownerReply.text));
    assert.match(ownerReply.text, /Unit 1 is already pending; no duplicate recommendation/);
    assert.match(
      ownerReply.text,
      /Transfer staged\/completed: acquisition step prestaged; post-transfer held/,
    );
    assert.match(ownerReply.text, /Hold reason: RIGHTS_REVIEW/);
    assert.match(ownerReply.text, /Not missing; resolve the hold before retrying/);
    assert.equal(await domainSnapshot(state), before);

    const otherReply = await requests.handle(other, "held-movie-other-1", "/collection tmdb:1858");
    assert.match(otherReply.text, /Desired 1 · installed none · pending none · missing 1/);
    assert.match(otherReply.text, /Missing unit 1:/);
    assert.ok(
      !/prestaged|RIGHTS_REVIEW|post-transfer held|Transfer staged|already pending/.test(otherReply.text),
    );
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection advice shows installed sparse issues with unknown counts and excludes future editions per actor", async () => {
  await withCollectionSchema(async (state) => {
    const owner = "telegram:42";
    const other = "telegram:99";
    const ownerRequest = await addRequest(state, owner, "absolute", 1, [1]);
    const otherRequest = await addRequest(state, other, "absolute", 1, [25]);
    await addSearch(state, ownerRequest, 1, 10);
    await addSearch(state, otherRequest, 1, 10);
    const installedOne = await addAsset(state, {
      title: "absolute",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "45000000",
    });
    await addSource(state, installedOne.id, PRIVATE_SOURCE + "/Absolute Batman 001.cbz", "abs-1");
    const otherInstalled = await addAsset(state, {
      title: "absolute",
      season: 1,
      unit: 25,
      state: "available",
      bytes: "46000000",
    });
    await addSource(state, otherInstalled.id, PRIVATE_SOURCE + "/Absolute Batman 025.cbz", "abs-25");
    await addProgress(state, {
      actor: owner,
      title: "absolute",
      season: 1,
      unit: 1,
      position: 3,
      completed: false,
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);

    const missingMetadata = await requests.handle(owner, "absolute-no-editions-1", "/collection Absolute Batman");
    assert.match(missingMetadata.text, /Absolute Batman \(2024, comic\) · season 1 · advisory only/);
    assert.match(
      missingMetadata.text,
      /Desired none · installed 1 · pending none · missing none/,
    );
    assert.match(missingMetadata.text, /Release coverage has an unknown total/);
    assert.match(missingMetadata.text, /installed issues are not counted as validated releases/);
    assert.ok(!/No released units are listed/.test(missingMetadata.text));
    assert.ok(!/Missing unit/.test(missingMetadata.text));
    assert.ok(!missingMetadata.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);

    await addEdition(state, {
      title: "absolute",
      id: "abs-1",
      format: "issue",
      language: "en",
      quality: 80,
      volume_number: null,
      first_unit: 1,
      last_unit: 1,
      released: "2024-10-09",
    });
    await addEdition(state, {
      title: "absolute",
      id: "abs-25",
      format: "issue",
      language: "en",
      quality: 80,
      volume_number: null,
      first_unit: 25,
      last_unit: 25,
      released: "2025-01-01",
    });
    await addEdition(state, {
      title: "absolute",
      id: "abs-2-future",
      format: "issue",
      language: "en",
      quality: 99,
      volume_number: null,
      first_unit: 2,
      last_unit: 2,
      released: "2999-01-01",
    });
    await addEdition(state, {
      title: "absolute",
      id: "abs-24-annual",
      format: "annual",
      language: "en",
      quality: 99,
      volume_number: null,
      first_unit: 24,
      last_unit: 24,
      released: "2025-01-01",
    });
    await addReadingOrder(state, "absolute", 1, "abs-1");
    const beforeEditions = await domainSnapshot(state);
    const sparse = await requests.handle(owner, "absolute-sparse-1", "/collection Absolute Batman");
    assert.match(sparse.text, /Desired 1,25 · installed 1 · pending none · missing 25/);
    assert.match(sparse.text, /Edition missing unit 25: eligible edition abs-25 \(quality 80\).*units 25 for review/);
    assert.match(sparse.text, /Release coverage has an unknown total/);
    assert.ok(!/missing 2\b|missing 2-24|2-24/.test(sparse.text));
    assert.ok(!/Missing unit 2(?:-|:|\b)/.test(sparse.text));
    assert.ok(!sparse.text.includes("abs-2-future"));
    assert.ok(!sparse.text.includes("abs-24-annual"));
    assert.ok(!sparse.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), beforeEditions);

    const isolated = await requests.handle(other, "absolute-other-1", "/collection Absolute Batman");
    assert.match(isolated.text, /Desired 1,25 · installed 25 · pending none · missing 1/);
    assert.match(isolated.text, /Edition missing unit 1: eligible edition abs-1 \(quality 80\)/);
    assert.ok(!/Missing unit 2(?:-|:|\b)|2-24/.test(isolated.text));
    assert.ok(!isolated.text.includes("abs-2-future"));
    assert.ok(!isolated.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), beforeEditions);
  });
});

test("collection reports verified owner volume coverage, deduplicates advice and isolates actors", async () => {
  await withCollectionSchema(async (state) => {
    const owner = "telegram:42";
    const other = "telegram:99";
    const peer = "telegram:77";
    await putTitle(state, {
      id: "spirit-ledger",
      name: "Spirit Ledger",
      year: 1990,
      kind: "manga",
      aliases: [],
      units: [1, 2, 3, 4, 5, 6, 7, 8],
      released: 8,
      volumesOnly: true,
      firstVolume: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    const ownerRequest = await addRequest(state, owner, "spirit-ledger", 1, [1, 2, 3]);
    await addFollow(state, owner, "spirit-ledger", 1, [1, 2, 3], [1, 2, 3]);
    await addSearch(state, ownerRequest, 1, 10);
    const peerRequest = await addRequest(state, peer, "spirit-ledger", 1, [5]);
    await addSearch(state, peerRequest, 1, 10);
    const parent = await addAsset(state, {
      title: "spirit-ledger",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "50000000",
    });
    for (let unit = 2; unit <= 8; unit++)
      await addAsset(state, {
        title: "spirit-ledger",
        season: 1,
        unit,
        state: "available",
        bytes: "50000000",
        covered_by: parent.id,
      });
    await addSource(state, parent.id, PRIVATE_SOURCE + "/Spirit Ledger v01.cbz", "viz-en-v01");
    await addEdition(state, {
      title: "spirit-ledger",
      id: "viz-en-v01",
      format: "volume",
      language: "en",
      quality: 85,
      volume_number: 1,
      first_unit: 1,
      last_unit: 8,
      released: "2010-01-01",
    });
    await addEdition(state, {
      title: "spirit-ledger",
      id: "viz-en-v02",
      format: "volume",
      language: "en",
      quality: 95,
      volume_number: 2,
      first_unit: 9,
      last_unit: 16,
      released: "2012-01-01",
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);

    const ownerReply = await requests.handle(owner, "volume-owner-1", "/collection spirit-ledger");
    assert.match(ownerReply.text, /Spirit Ledger \(1990, manga\) · season 1 · advisory only/);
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
    assert.equal(await domainSnapshot(state), before);

    const otherReply = await requests.handle(other, "volume-other-1", "/collection spirit-ledger");
    assert.match(otherReply.text, /Desired 1-8 · installed none · pending none · missing 1-8/);
    assert.ok(!/Requested |accessible volume coverage/.test(otherReply.text));
    assert.ok(!otherReply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);

    const peerReply = await requests.handle(peer, "volume-peer-1", "/collection spirit-ledger");
    assert.match(peerReply.text, /Desired 1-8 · installed 5 · pending none · missing 1-4,6-8/);
    assert.ok(!/Requested |accessible volume coverage/.test(peerReply.text));
    assert.ok(!peerReply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection keeps sparse volume chapters sparse and never infers coverage from filenames or unrelated editions", async () => {
  await withCollectionSchema(async (state) => {
    const owner = "telegram:42";
    await putTitle(state, {
      id: "sparse-manga",
      name: "Sparse Manga",
      year: 2020,
      kind: "manga",
      aliases: [],
      units: [1, 3],
      released: 2,
      volumesOnly: true,
    });
    const sparseRequest = await addRequest(state, owner, "sparse-manga", 1, [1]);
    await addSearch(state, sparseRequest, 1, 10);
    const sparseParent = await addAsset(state, {
      title: "sparse-manga",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "50000000",
    });
    await addAsset(state, {
      title: "sparse-manga",
      season: 1,
      unit: 3,
      state: "available",
      bytes: "50000000",
      covered_by: sparseParent.id,
    });
    await addSource(state, sparseParent.id, PRIVATE_SOURCE + "/Sparse Manga v01.cbz", "sparse-v1");
    await addEdition(state, {
      title: "sparse-manga",
      id: "sparse-v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 3,
      released: "2020-01-01",
    });

    await putTitle(state, {
      id: "filename-manga",
      name: "Filename Manga",
      year: 2020,
      kind: "manga",
      aliases: [],
      units: [1, 2, 3, 4],
      released: 4,
    });
    const filenameRequest = await addRequest(state, owner, "filename-manga", 1, [1, 2]);
    await addSearch(state, filenameRequest, 1, 10);
    const filenameOne = await addAsset(state, {
      title: "filename-manga",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "50000000",
    });
    for (const unit of [2, 3, 4])
      await addAsset(state, {
        title: "filename-manga",
        season: 1,
        unit,
        state: "available",
        bytes: "50000000",
      });
    await addSource(state, filenameOne.id, PRIVATE_SOURCE + "/Filename Manga v01 1-4.cbz", "filename-v1");
    await addEdition(state, {
      title: "filename-manga",
      id: "filename-v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 4,
      released: "2020-01-01",
    });

    await putTitle(state, {
      id: "unrelated-manga",
      name: "Unrelated Manga",
      year: 2020,
      kind: "manga",
      aliases: [],
      units: [1, 2],
      released: 2,
    });
    const unrelatedRequest = await addRequest(state, owner, "unrelated-manga", 1, [1]);
    await addSearch(state, unrelatedRequest, 1, 10);
    const unrelatedParent = await addAsset(state, {
      title: "unrelated-manga",
      season: 1,
      unit: 1,
      state: "available",
      bytes: "50000000",
    });
    await addAsset(state, {
      title: "unrelated-manga",
      season: 1,
      unit: 2,
      state: "available",
      bytes: "50000000",
      covered_by: unrelatedParent.id,
    });
    await addSource(state, unrelatedParent.id, PRIVATE_SOURCE + "/Unrelated Manga.cbz", "unrelated-v2");
    await addEdition(state, {
      title: "unrelated-manga",
      id: "unrelated-v1",
      format: "volume",
      language: "en",
      quality: 80,
      volume_number: 1,
      first_unit: 1,
      last_unit: 2,
      released: "2020-01-01",
    });
    await addEdition(state, {
      title: "unrelated-manga",
      id: "unrelated-v2",
      format: "volume",
      language: "en",
      quality: 99,
      volume_number: 2,
      first_unit: 3,
      last_unit: 4,
      released: "2021-01-01",
    });
    const before = await domainSnapshot(state);
    const requests = new Requests(state);

    const sparse = await requests.handle(owner, "sparse-volume-1", "/collection sparse-manga");
    assert.match(sparse.text, /Desired 1,3 · installed 1,3 · pending none · missing none/);
    assert.match(
      sparse.text,
      /Requested 1 · accessible volume coverage 1,3 \(adds 3\)\./,
    );
    assert.match(sparse.text, /Editions: missing 0 · upgrades 0 · review 0 · unchanged 2/);
    assert.ok(!/Missing unit 2|Edition missing unit 2|Missing unit 3|Edition missing unit 3/.test(sparse.text));
    assert.ok(!sparse.text.includes(PRIVATE_SOURCE));

    const filename = await requests.handle(
      owner,
      "filename-volume-1",
      "/collection filename-manga",
    );
    assert.match(filename.text, /Desired 1-4 · installed 1-2 · pending none · missing 3-4/);
    assert.ok(!/accessible volume coverage|Requested /.test(filename.text));
    assert.match(filename.text, /Missing unit 3:/);
    assert.ok(!filename.text.includes(PRIVATE_SOURCE));

    const unrelated = await requests.handle(
      owner,
      "unrelated-volume-1",
      "/collection unrelated-manga",
    );
    assert.match(unrelated.text, /Desired 1-2 · installed 1-2 · pending none · missing none/);
    assert.match(
      unrelated.text,
      /Requested 1 · accessible volume coverage 1-2 \(adds 2\)\./,
    );
    assert.match(unrelated.text, /Editions: missing 0 · upgrades 0 · review 2 · unchanged 0/);
    assert.match(unrelated.text, /Edition review unit 1: Installed quality for unit 1 is unknown/);
    assert.match(unrelated.text, /Edition review unit 2: Installed quality for unit 2 is unknown/);
    assert.ok(!/Edition missing|Edition upgrade/.test(unrelated.text));
    assert.ok(!unrelated.text.includes("unrelated-v2"));
    assert.ok(!unrelated.text.includes(PRIVATE_SOURCE));

    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection reports only installed chapter 120 as missing 1-119 with unresolved latest", async () => {
  await withCollectionSchema(async (state) => {
    await putTitle(state, {
      id: "only-120",
      name: "Only Latest",
      year: 2025,
      kind: "manga",
      aliases: [],
    });
    const request = await addRequest(state, "local", "only-120", 1, [120]);
    await addSearch(state, request, 1, 10);
    const asset = await addAsset(state, {
      title: "only-120",
      season: 1,
      unit: 120,
      state: "available",
      bytes: "50000000",
    });
    await addSource(state, asset.id, PRIVATE_SOURCE + "/Only Latest c120.cbz");
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const reply = await requests.handle("local", "only-120-1", "/collection only-120");
    assert.match(reply.text, /Desired 1-120 · installed 120 · pending none · missing 1-119/);
    assert.match(reply.text, /Latest published chapter is unresolved/);
    assert.match(reply.text, /not confirmed complete/);
    assert.ok(!/collection complete/i.test(reply.text));
    assert.ok(!/Missing unit 12[1-9]|Missing unit 1[3-9][0-9]/.test(reply.text));
    assert.ok(!reply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection plans verified volumes 1-65 plus files 66-120 against published 143 without duplicate 120", async () => {
  await withCollectionSchema(async (state) => {
    const title = "volume-publication";
    await putTitle(state, {
      id: title,
      name: "Verified Volumes",
      year: 2024,
      kind: "manga",
      aliases: [],
      publication: { through: 143, finished: false, source: "mangabaka" },
    });
    const units = Array.from({ length: 120 }, (_, index) => index + 1);
    const request = await addRequest(state, "local", title, 1, units);
    await addSearch(state, request, 1, 10);
    for (let number = 1; number <= 64; number++) {
      await addEdition(state, {
        title,
        id: "v" + number,
        format: "volume",
        language: "en",
        quality: 85,
        volume_number: number,
        first_unit: number,
        last_unit: number,
        released: "2020-01-01",
      });
    }
    await addEdition(state, {
      title,
      id: "v65",
      format: "volume",
      language: "en",
      quality: 85,
      volume_number: 65,
      first_unit: 65,
      last_unit: 120,
      released: "2020-01-01",
    });
    for (let number = 1; number <= 65; number++) {
      const asset = await addAsset(state, {
        title,
        season: 1,
        unit: number,
        state: "available",
        bytes: "50000000",
      });
      await addSource(
        state,
        asset.id,
        PRIVATE_SOURCE + "/Verified Volumes v" + number + ".cbz",
        "v" + number,
        number,
      );
    }
    for (let unit = 66; unit <= 120; unit++) {
      const asset = await addAsset(state, {
        title,
        season: 1,
        unit,
        state: "available",
        bytes: "5000000",
      });
      await addSource(state, asset.id, PRIVATE_SOURCE + "/Verified Volumes c" + unit + ".cbz");
    }
    const before = await domainSnapshot(state);
    const requests = new Requests(state);
    const reply = await requests.handle("local", "volume-publication-1", "/collection " + title);
    assert.match(
      reply.text,
      /Desired 1-143 · installed 1-120 · pending none · missing 121-143/,
    );
    assert.match(
      reply.text,
      /Publication independently verified through 143 \(ongoing via mangabaka\) · 23 published chapter\(s\) missing; coverage incomplete\./,
    );
    assert.ok(!/collection complete/i.test(reply.text));
    assert.ok(!/Missing unit 120\b/.test(reply.text));
    assert.match(reply.text, /Missing unit 121:/);
    assert.ok(!reply.text.includes(PRIVATE_SOURCE));
    assert.equal(await domainSnapshot(state), before);
  });
});

test("collection reports book status distinctions without conflating cancelled, hiatus or unknown", async () => {
  await withCollectionSchema(async (state) => {
    const cases = [
      ["status-finished", "finished", /Status: finished \(completed\)\./],
      ["status-cancelled", "cancelled", /Status: cancelled \(not complete; monitoring stops\)\./],
      ["status-hiatus", "hiatus", /Status: hiatus \(not finished; monitoring continues without declaring completion\)\./],
      ["status-ongoing", "ongoing", /Status: ongoing\./],
      ["status-unknown", "unknown", /Status: unknown \(completion is not assumed\)\./],
    ] as const;
    for (const [id, status] of cases) {
      await putTitle(state, {
        id,
        name: "Status Book " + status,
        year: 2024,
        kind: "comic",
        aliases: [],
        released: 2,
        status,
      });
    }
    const requests = new Requests(state);
    for (const [id, , expected] of cases) {
      const reply = await requests.handle("local", "status-" + id, "/collection " + id);
      assert.match(reply.text, expected, id);
      assert.ok(!/collection complete/i.test(reply.text), id);
    }
  });
});

test("collection limits cap desired units, queries and output for oversized titles", async () => {
  await withCollectionSchema(async (state) => {
    await putTitle(state, {
      id: "huge-run",
      name: "Huge Run",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 100000,
    });
    await putTitle(state, {
      id: "edition-cap",
      name: "Edition Cap",
      year: 2026,
      kind: "manga",
      aliases: [],
      units: [1],
      released: 1,
      volumesOnly: true,
      firstVolume: [1],
    });
    await addRequest(state, "local", "edition-cap", 1, [1]);
    for (let index = 0; index < collectionLimits.editions; index++)
      await addEdition(state, {
        title: "edition-cap",
        id: "a" + String(index).padStart(4, "0"),
        format: "volume",
        language: "en",
        quality: 10,
        volume_number: 1,
        first_unit: 1,
        last_unit: 1,
        released: "2020-01-01",
      });
    await addEdition(state, {
      title: "edition-cap",
      id: "zzz-best",
      format: "volume",
      language: "en",
      quality: 99,
      volume_number: 1,
      first_unit: 1,
      last_unit: 1,
      released: "2021-01-01",
    });
    const before = await domainSnapshot(state);
    const reply = await runControl(state, "local", "/collection huge-run");
    assert.match(reply, /Desired 1-500 · installed none · pending none · missing 1-500/);
    assert.match(reply, /more recommendation\(s\) not shown/);
    assert.match(reply, /Desired units were limited to the first 500 released units/);
    assert.ok(reply.length <= collectionLimits.outputChars);
    assert.ok(reply.split("\n").length < 30);
    const capped = await runControl(state, "local", "/collection edition-cap");
    assert.match(capped, /Edition missing unit 1: eligible edition a0000 \(quality 10\)/);
    assert.ok(!capped.includes("zzz-best"));
    assert.equal(await domainSnapshot(state), before);
  });
});
