import assert from "node:assert/strict";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { authorizedHits, manifest, type Grant } from "../packages/core/grants";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { decide, fingerprint, type Hit } from "../packages/core/selection";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

const foundFilm = catalog.find((entry) => entry.id === "tmdb:1858");
assert.ok(foundFilm);
const film: Title = foundFilm;
const target = { data: film, season: 1, units: [1] };
const local = (file: string): Grant["via"] => ({ type: "local", file });

function movieGrant(
  name: string,
  file: string,
  bytes: number,
  sha256: string,
  extra: Partial<Grant> = {},
): Grant {
  return manifest([
    {
      title: film.id,
      year: film.year,
      kind: "movie",
      season: 1,
      unit: 1,
      name,
      authorized: true,
      bytes,
      sha256,
      via: local(file),
      issuer: "Example Studio",
      sidecar: "proof.json",
      ...extra,
    },
  ])[0];
}

async function seedRequest(
  state: State,
  titleId = "tmdb:1858",
  season = 1,
  unit = 1,
  enabled = false,
  actor = "local",
) {
  const id = crypto.randomUUID();
  await state.tx(async (db) => {
    await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,$5)", [
      id,
      actor,
      titleId,
      season,
      [unit],
    ]);
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,'searching',to_timestamp(0),now()+interval '30 days',0,0,now(),'',$2)",
      [id, enabled],
    );
    const assetId = crypto.randomUUID();
    const contentHash = crypto.randomUUID();
    await db.query(
      "insert into assets(id,title,season,unit,state,hash) values($1,$2,$3,$4,'needs_source',$5) on conflict(title,season,unit) do update set state='needs_source'",
      [assetId, titleId, season, unit, contentHash],
    );
    const asset = (
      await db.query("select id,hash from assets where title=$1 and season=$2 and unit=$3", [
        titleId,
        season,
        unit,
      ])
    ).rows[0];
    await db.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'fixture',0,'{}'::jsonb) on conflict(asset) do nothing",
      [asset.id, asset.hash],
    );
  });
  return id;
}

async function searchRow(state: State, request: string) {
  return (await state.pool.query("select * from searches where request=$1", [request])).rows[0];
}

async function discoveryRows(state: State, request: string) {
  return (
    await state.pool.query(
      "select * from discoveries where request=$1 order by priority,key",
      [request],
    )
  ).rows;
}

async function stepRows(state: State, request: string) {
  return (
    await state.pool.query(
      "select * from acquisition_steps where request=$1 order by asset",
      [request],
    )
  ).rows;
}

async function logRows(state: State, request: string) {
  return (
    await state.pool.query(
      "select id,code,detail from search_log where request=$1 order by id",
      [request],
    )
  ).rows;
}

async function alertRows(state: State, request: string) {
  return (
    await state.pool.query("select request,body from search_alerts where request=$1 order by id", [
      request,
    ])
  ).rows;
}

async function setup(
  state: State,
  grants: Grant[],
  hits: Hit[] = [],
  options: { trusted?: boolean } = {},
) {
  const request = await seedRequest(state, "tmdb:1858", 1, 1, true);
  if (options.trusted)
    await state.pool.query(
      "insert into trusted_sources(actor,kind,identity) values('local','movie','local/Example Studio')",
    );
  const discovery = new Discovery(state);
  let collectCalls = 0;
  discovery.collect = async () => {
    collectCalls++;
    return { hits: structuredClone(hits), notes: ["prowlarr · Transformers 2007 · synthetic"] };
  };
  const transfers: Job[] = [];
  let failureCode: string | undefined;
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      if (failureCode) {
        const code = failureCode;
        failureCode = undefined;
        throw Error(code);
      }
      return "bound";
    },
    stop: async () => {},
  };
  const load = async (): Promise<Grant[]> => grants;
  const searches = new Searches(state, transport, discovery, load);
  return {
    state,
    request,
    transfers,
    searches,
    collectCalls: () => collectCalls,
    failNext: (code: string) => {
      failureCode = code;
    },
  };
}

const betterReview: Hit = {
  provider: "prowlarr",
  origin: "1337x",
  ref: "7:top",
  name: "Transformers 2007 2160p HDR10",
  infoHash: "a".repeat(40),
  seeds: 12,
  bytes: 20 * 1024 ** 3,
};

test("movie selection ranks quality before grant availability while preserving ties, rejects and other media", () => {
  const lower = authorizedHits(target, [
    movieGrant("Transformers 2007 1080p WEB-DL", "lower.mkv", 40 * 1024 ** 3, "b".repeat(64)),
  ])[0];
  const wrongYear: Hit = {
    ...betterReview,
    ref: "7:wrong",
    infoHash: "c".repeat(40),
    name: "Transformers 1952 2160p HDR10",
  };
  const ranked = decide(target, [lower, wrongYear, betterReview]);
  assert.equal(ranked[0].hit.name, betterReview.name);
  assert.equal(ranked[0].outcome, "review");
  assert.equal(ranked[1].hit.name, lower.name);
  assert.equal(ranked[1].outcome, "eligible");
  assert.equal(ranked.at(-1)?.outcome, "reject");

  const equalGrant = authorizedHits(target, [
    movieGrant(betterReview.name, "same.mkv", 20 * 1024 ** 3, "d".repeat(64)),
  ])[0];
  const tie = decide(target, [betterReview, equalGrant]);
  assert.equal(tie[0].outcome, "eligible");
  assert.equal(tie[0].hit.grant, equalGrant.grant);
  assert.equal(tie[1].outcome, "review");

  const quality = decide(target, [
    { provider: "nyaa", ref: "/1", name: "Transformers 2007 1080p", bytes: 40 * 1024 ** 3 },
    { provider: "nyaa", ref: "/2", name: "Transformers 2007 2160p SDR", bytes: 8 * 1024 ** 3 },
    {
      provider: "nyaa",
      ref: "/3",
      name: "Transformers 2007 Criterion 2160p DV",
      bytes: 30 * 1024 ** 3,
    },
    {
      provider: "nyaa",
      ref: "/4",
      name: "Transformers 2007 2160p HDR10",
      bytes: 20 * 1024 ** 3,
    },
  ]);
  assert.deepEqual(
    quality.map((verdict) => verdict.hit.name),
    [
      "Transformers 2007 Criterion 2160p DV",
      "Transformers 2007 2160p HDR10",
      "Transformers 2007 1080p",
      "Transformers 2007 2160p SDR",
    ],
  );

  const series = catalog.find((entry) => entry.id === "demo-tv");
  assert.ok(series);
  const tvTarget = { data: series, season: 2, units: [2] };
  const tvLower = authorizedHits(tvTarget, [
    manifest([
      {
        title: series.id,
        year: series.year,
        kind: "tv",
        season: 2,
        unit: 2,
        name: "Harbor Lights S02E02 720p",
        authorized: true,
        bytes: 1_000_000,
        sha256: "e".repeat(64),
        via: local("episode.mkv"),
        issuer: "Example Studio",
        sidecar: "proof.json",
      },
    ])[0],
  ])[0];
  const tvBetter: Hit = {
    provider: "prowlarr",
    ref: "tv:top",
    name: "Harbor Lights S02E02 2160p HDR10",
    infoHash: "f".repeat(40),
    seeds: 20,
    bytes: 10 * 1024 ** 3,
  };
  const tvRanked = decide(tvTarget, [tvBetter, tvLower]);
  assert.equal(tvRanked[0].outcome, "eligible");
  assert.equal(tvRanked[0].hit.name, tvLower.name);
});

test("movie discovery keeps a better review candidate ahead of a lower eligible grant", async () => {
  await withSchema(async (state) => {
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { request, transfers, searches, collectCalls } = await setup(
      state,
      [lowerRule],
      [betterReview],
      { trusted: true },
    );
    await searches.run(request);
    assert.equal(collectCalls(), 1);
    assert.deepEqual(transfers, []);
    const search = await searchRow(state, request);
    assert.equal(search.phase, "review");
    assert.match(search.summary, /Review source and permissions with \/why/);
    const rows = await discoveryRows(state, request);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].release.name, betterReview.name);
    assert.equal(rows[0].decision.outcome, "review");
    assert.equal(rows[0].priority, 0);
    assert.equal(rows[1].release.name, "Transformers 2007 1080p WEB-DL");
    assert.equal(rows[1].decision.outcome, "eligible");
    assert.equal(rows[1].priority, 1);
    assert.equal((await stepRows(state, request)).length, 0);
  });
});

for (const code of ["QUALITY_REVIEW", "CHECKSUM"]) {
  test(`movie ${code} failures stop the candidate and evaluate the next approved release`, async () => {
    await withSchema(async (state) => {
      const topRule = movieGrant(
        "Transformers 2007 2160p HDR10",
        "top.mkv",
        20 * 1024 ** 3,
        "a".repeat(64),
      );
      const lowerRule = movieGrant(
        "Transformers 2007 1080p WEB-DL",
        "lower.mkv",
        40 * 1024 ** 3,
        "b".repeat(64),
      );
      const { request, transfers, searches, failNext } = await setup(
        state,
        [topRule, lowerRule],
        [],
        { trusted: true },
      );
      failNext(code);
      await searches.run(request);

      assert.deepEqual(
        transfers.map((job) => job.rule.name),
        ["Transformers 2007 2160p HDR10"],
      );
      let search = await searchRow(state, request);
      assert.ok(search);
      assert.equal(search.phase, "transferring");
      assert.equal(search.summary, "Evaluating alternatives after " + code);
      let rows = await discoveryRows(state, request);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].release.name, "Transformers 2007 2160p HDR10");
      assert.equal(rows[0].rejected, true);
      assert.equal(rows[1].release.name, "Transformers 2007 1080p WEB-DL");
      assert.equal(rows[1].rejected, false);
      let steps = await stepRows(state, request);
      assert.equal(steps.length, 1);
      const step = steps[0];
      assert.ok(step);
      assert.equal(step.state, "failed");
      assert.equal(step.error, code);
      const alerts = await alertRows(state, request);
      assert.equal(alerts.length, 1);
      assert.match(
        alerts[0].body,
        /rejected; not added to the Library\. Evaluating alternatives/,
      );
      assert.doesNotMatch(alerts[0].body, /File held/);
      const logs = await logRows(state, request);
      assert.ok(logs.some((entry) => entry.code === code));
      assert.ok(logs.some((entry) => entry.detail.includes("Evaluating alternatives")));

      await state.pool.query("update searches set due=to_timestamp(0) where request=$1", [request]);
      await searches.run(request);
      assert.deepEqual(
        transfers.map((job) => job.rule.name),
        ["Transformers 2007 2160p HDR10", "Transformers 2007 1080p WEB-DL"],
      );
      steps = await stepRows(state, request);
      assert.equal(steps[0].state, "bound");
      assert.equal(steps[0].key, rows[1].key);
      search = await searchRow(state, request);
      assert.equal(search.phase, "transferring");
      assert.match(search.summary, /Verified unit 1 queued for publication/);
    });
  });
}

test("content rejection message does not claim the rejected file is held", async () => {
  await withSchema(async (state) => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { request, searches, failNext } = await setup(state, [topRule, lowerRule], [], {
      trusted: true,
    });
    failNext("CONTENT_WRONG_WORK");
    await searches.run(request);
    const logged = (await logRows(state, request)).find(
      (entry) => entry.code === "CONTENT_WRONG_WORK",
    );
    assert.ok(logged);
    assert.match(logged.detail, /contains another work/);
    assert.match(logged.detail, /File rejected; not added to the Library\. Evaluating alternatives/);
    assert.doesNotMatch(logged.detail, /File held/);
  });
});

async function runBudgetSearch(state: State, details: string[], shared: Record<string, number> = {}) {
  const request = await seedRequest(state, "tmdb:1858", 1, 1, true);
  await state.tx(async (db) => {
    await db.query("update searches set attempt=5 where request=$1", [request]);
    for (const detail of details)
      await db.query("insert into search_log(request,code,detail) values($1,'QUERY',$2)", [
        request,
        detail,
      ]);
    for (const [host, used] of Object.entries(shared))
      await db.query(
        "insert into discovery_shared_budget(provider,day,used) values($1,current_date,$2) on conflict(provider,day) do update set used=excluded.used",
        [host, used],
      );
  });
  const engine = new Searches(
    state,
    {
      async transfer() {
        return "pending";
      },
      async stop() {},
    },
    { collect: async () => ({ hits: [], notes: [] }) } as never,
    async () => [],
  );
  await engine.run(request);
  const search = await searchRow(state, request);
  return { request, search };
}

test("BUDGET_SHARE summary describes this request's daily share, not the provider daily limit", async () => {
  await withSchema(async (state) => {
    const { search } = await runBudgetSearch(state, ["nyaa-rss · BLAME! · BUDGET_SHARE"]);
    assert.equal(search.phase, "waiting");
    assert.match(
      search.summary,
      /Limited search: this request's daily share of Nyaa searches is reserved for other work\./,
    );
    assert.doesNotMatch(search.summary, /daily Nyaa search limit reached/);
  });
});

test("per-request quota recorded as BUDGET stays a share while shared usage is below daily budget", async () => {
  await withSchema(async (state) => {
    const { search } = await runBudgetSearch(state, ["nyaa-rss · BLAME! · BUDGET"], {
      nyaa: 59,
    });
    assert.equal(search.phase, "waiting");
    assert.match(
      search.summary,
      /Limited search: this request's daily share of Nyaa searches is reserved for other work\./,
    );
    assert.doesNotMatch(search.summary, /daily Nyaa search limit reached/);
  });
});

test("mixed provider budgets keep daily and per-request share exhaustion distinct", async () => {
  await withSchema(async (state) => {
    const { search } = await runBudgetSearch(
      state,
      [
        "prowlarr · Transformers 2007 · BUDGET",
        "getcomics · Y: The Last Man · BUDGET_SHARE",
      ],
      { prowlarr: 30 },
    );
    assert.equal(search.phase, "waiting");
    assert.match(search.summary, /Limited search: daily Prowlarr search limit reached\./);
    assert.match(
      search.summary,
      /This request's daily share of GetComics searches is reserved for other work\./,
    );
    assert.doesNotMatch(search.summary, /daily Prowlarr and GetComics/);
    assert.doesNotMatch(search.summary, /daily GetComics/);
  });
});

test("provider-wide BUDGET at the shared daily limit keeps the reset message", async () => {
  await withSchema(async (state) => {
    const { search } = await runBudgetSearch(state, ["nyaa-rss · BLAME! · BUDGET"], {
      nyaa: 90,
    });
    assert.equal(search.phase, "waiting");
    assert.match(search.summary, /Limited search: daily Nyaa search limit reached\./);
    assert.match(
      search.summary,
      /Will try again at \d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Za-z0-9+-]+ when the limit resets\./,
    );
    assert.doesNotMatch(search.summary, /this request's daily share/i);
  });
});

test("explicit rejection of the preferred movie release allows the next approved candidate", async () => {
  await withSchema(async (state) => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { request, transfers, searches } = await setup(state, [topRule, lowerRule]);
    await searches.run(request);
    let rows = await discoveryRows(state, request);
    const top = rows.find((row) => row.priority === 0);
    const lower = rows.find((row) => row.priority === 1);
    assert.ok(top && lower);
    assert.equal((await searchRow(state, request)).phase, "review");
    assert.equal(transfers.length, 0);
    assert.equal(top.rejected, false);
    assert.match(
      await state.tx((db) =>
        control(db, "local", "/approve " + request + " " + lower.key),
      ),
      /^Approved /,
    );
    await searches.run(request);
    assert.equal((await searchRow(state, request)).phase, "review");
    assert.equal(transfers.length, 0);
    rows = await discoveryRows(state, request);
    assert.equal(rows.find((row) => row.key === top.key)?.rejected, false);
    const reply = await state.tx((db) =>
      control(db, "local", "/reject " + request + " " + top.key),
    );
    assert.match(reply, /^Rejected /);
    await searches.run(request);
    rows = await discoveryRows(state, request);
    assert.equal(rows.find((row) => row.key === top.key)?.rejected, true);
    assert.deepEqual(
      transfers.map((job) => job.rule.name),
      ["Transformers 2007 1080p WEB-DL"],
    );
    const [step] = await stepRows(state, request);
    assert.equal(step.state, "bound");
    assert.equal(step.key, lower.key);
    assert.equal((await searchRow(state, request)).summary, "Verified unit 1 queued for publication.");
  });
});

test("quality-first movie selection prompts approval for the best release without using a lower approval", async () => {
  await withSchema(async (state) => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { request, transfers, searches } = await setup(state, [topRule, lowerRule]);
    await searches.run(request);
    let search = await searchRow(state, request);
    assert.equal(search.phase, "review");
    assert.match(search.summary, /Approve once with \/approve/);
    assert.equal(transfers.length, 0);
    let rows = await discoveryRows(state, request);
    const lower = rows.find((row) => row.priority === 1);
    assert.ok(lower);
    await state.pool.query("update discoveries set accepted=true where request=$1 and key=$2", [
      request,
      lower.key,
    ]);
    await state.tx((db) => control(db, "local", "/retry " + request));
    await searches.run(request);
    assert.equal(transfers.length, 0);
    search = await searchRow(state, request);
    assert.match(search.summary, /Approve once with \/approve/);
    rows = await discoveryRows(state, request);
    const top = rows.find((row) => row.priority === 0);
    assert.ok(top);
    assert.equal(top.key, fingerprint(top.release));
    assert.match(
      await state.tx((db) =>
        control(db, "local", "/approve " + request + " " + top.key),
      ),
      /^Approved /,
    );
    await searches.run(request);
    assert.deepEqual(
      transfers.map((job) => job.rule.name),
      ["Transformers 2007 2160p HDR10"],
    );
    const [step] = await stepRows(state, request);
    assert.equal(step.state, "bound");
    assert.equal(step.key, top.key);
    assert.equal((await searchRow(state, request)).phase, "transferring");
  });
});

test("staged movie selection cannot be changed or bypassed by refresh, approval or retry", async () => {
  await withSchema(async (state) => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const lowerRule = movieGrant(
      "Transformers 2007 1080p WEB-DL",
      "lower.mkv",
      40 * 1024 ** 3,
      "b".repeat(64),
    );
    const { request, transfers, searches, collectCalls } = await setup(state, [
      topRule,
      lowerRule,
    ]);
    await searches.run(request);
    let search = await searchRow(state, request);
    assert.ok(search);
    assert.equal(search.phase, "review");
    assert.equal(transfers.length, 0);
    const rows = await discoveryRows(state, request);
    const top = rows.find((row) => row.priority === 0);
    const lower = rows.find((row) => row.priority === 1);
    assert.ok(top && lower);
    const asset = (
      await state.pool.query(
        "select * from assets where title='tmdb:1858' and season=1 and unit=1",
      )
    ).rows[0];
    assert.ok(asset);
    await state.tx(async (db) => {
      await db.query("update discoveries set accepted=true where request=$1 and key=$2", [
        request,
        top.key,
      ]);
      await db.query(
        "insert into acquisition_steps(asset,request,key,state,revision,progress,progress_at,error,failures) values($1,$2,$3,'prestaged',$4,$5,now(),null,0)",
        [asset.id, request, top.key, search.revision, 20 * 1024 ** 3],
      );
    });
    const collectBefore = collectCalls();
    const attemptBefore = search.attempt;
    await state.pool.query("update searches set due=to_timestamp(0) where request=$1", [request]);
    await searches.run(request);
    assert.equal(collectCalls(), collectBefore);
    search = await searchRow(state, request);
    assert.equal(search.attempt, attemptBefore);
    assert.equal(search.phase, "review");
    assert.equal(transfers.length, 0);
    assert.equal((await stepRows(state, request))[0].key, top.key);

    assert.match(
      await state.tx((db) =>
        control(db, "local", "/approve " + request + " " + lower.key),
      ),
      /^Approved /,
    );
    assert.equal(
      (
        await state.pool.query("select accepted from discoveries where request=$1 and key=$2", [
          request,
          lower.key,
        ])
      ).rows[0].accepted,
      true,
    );
    search = await searchRow(state, request);
    assert.ok(search.due.getTime() <= Date.now());
    await searches.run(request);
    assert.equal(transfers.length, 0);
    let steps = await stepRows(state, request);
    assert.equal(steps[0].key, top.key);
    assert.equal(steps[0].state, "prestaged");

    assert.equal(
      await state.tx((db) => control(db, "local", "/retry " + request)),
      "Search queued again.",
    );
    await searches.run(request);
    assert.equal(collectCalls(), collectBefore);
    assert.equal(transfers.length, 0);
    steps = await stepRows(state, request);
    assert.equal(steps[0].key, top.key);
    assert.equal(steps[0].state, "prestaged");
  });
});

test("preparing and predownloading staging block search refresh, preserve expiry and stop in-flight discovery upserts", async () => {
  const topRule = movieGrant(
    "Transformers 2007 2160p HDR10",
    "top.mkv",
    20 * 1024 ** 3,
    "a".repeat(64),
  );
  for (const stage of ["preparing", "predownloading"] as const) {
    await withSchema(async (memory) => {
      const { request, transfers, searches, collectCalls } = await setup(
        memory,
        [topRule],
        [],
        { trusted: true },
      );
      const asset = (
        await memory.pool.query(
          "select * from assets where title='tmdb:1858' and season=1 and unit=1",
        )
      ).rows[0];
      assert.ok(asset);
      let search = await searchRow(memory, request);
      assert.ok(search);
      await memory.tx(async (db) => {
        await db.query(
          "insert into discoveries(request,key,release,decision,priority,attempt) values($1,'staged-key','{}'::jsonb,'{}'::jsonb,0,0)",
          [request],
        );
        await db.query(
          "insert into acquisition_steps(asset,request,key,state,revision,progress,progress_at,error,failures) values($1,$2,'staged-key',$3,$4,0,now(),null,0)",
          [asset.id, request, stage, search.revision],
        );
      });
      await memory.pool.query("update searches set due=to_timestamp(0) where request=$1", [
        request,
      ]);
      await searches.run(request);
      assert.equal(collectCalls(), 0);
      assert.equal(transfers.length, 0);
      let steps = await stepRows(memory, request);
      assert.equal(steps[0].state, stage);
      assert.equal(steps[0].key, "staged-key");
      search = await searchRow(memory, request);
      assert.equal(search.attempt, 0);
      const discoveries = await discoveryRows(memory, request);
      assert.equal(discoveries.length, 1);
      assert.equal(discoveries[0].key, "staged-key");
      assert.equal(search.phase, "searching");

      await memory.pool.query(
        "update searches set expires=now()-interval '1 second',due=to_timestamp(0) where request=$1",
        [request],
      );
      await searches.run(request);
      search = await searchRow(memory, request);
      assert.equal(search.phase, "expired");
      steps = await stepRows(memory, request);
      assert.equal(steps[0].state, stage);
    });
  }

  await withSchema(async (state) => {
    const race = await setup(state, [topRule], [], { trusted: true });
    const asset = (
      await state.pool.query(
        "select * from assets where title='tmdb:1858' and season=1 and unit=1",
      )
    ).rows[0];
    assert.ok(asset);
    const search = await searchRow(state, race.request);
    assert.ok(search);
    const hit = authorizedHits(target, [topRule])[0];
    const internal = race.searches as unknown as {
      discovery: { collect: () => Promise<{ hits: Hit[]; notes: string[] }> };
    };
    internal.discovery.collect = async () => {
      await state.tx(async (db) => {
        await db.query(
          "insert into discoveries(request,key,release,decision,priority,attempt) values($1,'race-stage-key','{}'::jsonb,'{}'::jsonb,0,0)",
          [race.request],
        );
        await db.query(
          "insert into acquisition_steps(asset,request,key,state,revision,progress,progress_at,error,failures) values($1,$2,'race-stage-key','preparing',$3,0,now(),null,0)",
          [asset.id, race.request, search.revision],
        );
      });
      return { hits: [hit], notes: ["prowlarr · in-flight stage race"] };
    };
    await race.searches.run(race.request);
    assert.equal(race.transfers.length, 0);
    let steps = await stepRows(state, race.request);
    assert.equal(steps[0].state, "preparing");
    assert.equal(steps[0].key, "race-stage-key");
    const settled = await searchRow(state, race.request);
    assert.equal(settled.attempt, 0);
    const discoveries = await discoveryRows(state, race.request);
    assert.equal(discoveries.length, 1);
    assert.equal(discoveries[0].key, "race-stage-key");
    steps = await stepRows(state, race.request);
    assert.equal(steps[0].state, "preparing");
    assert.equal(settled.phase, "searching");
  });
});

test("normal downloading steps resume while active staging states still block fallback", async () => {
  await withSchema(async (state) => {
    const topRule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const env = await setup(state, [topRule], [], { trusted: true });
    await env.searches.run(env.request);
    assert.equal(env.transfers.length, 1);
    const asset = (
      await state.pool.query(
        "select * from assets where title='tmdb:1858' and season=1 and unit=1",
      )
    ).rows[0];
    assert.ok(asset);
    let step = (await stepRows(state, env.request))[0];
    assert.ok(step);
    assert.equal(step.state, "bound");
    const stepKey = step.key;

    for (const resumed of ["planned", "downloading"] as const) {
      await state.pool.query("update acquisition_steps set state=$2 where asset=$1", [
        asset.id,
        resumed,
      ]);
      await state.pool.query(
        "update searches set phase='transferring',due=to_timestamp(0) where request=$1",
        [env.request],
      );
      env.transfers.length = 0;
      await env.searches.run(env.request);
      assert.equal(env.transfers.length, 1);
      step = (await stepRows(state, env.request))[0];
      assert.equal(step.state, "bound");
      assert.equal(step.key, stepKey);
    }

    await state.pool.query("update acquisition_steps set state='preparing' where asset=$1", [
      asset.id,
    ]);
    await state.pool.query(
      "update searches set phase='transferring',due=to_timestamp(0) where request=$1",
      [env.request],
    );
    env.transfers.length = 0;
    await env.searches.run(env.request);
    assert.equal(env.transfers.length, 0);
    step = (await stepRows(state, env.request))[0];
    assert.equal(step.state, "preparing");

    await state.pool.query("update acquisition_steps set state='prestopped' where asset=$1", [
      asset.id,
    ]);
    await state.pool.query(
      "update searches set phase='transferring',due=to_timestamp(0) where request=$1",
      [env.request],
    );
    env.transfers.length = 0;
    await env.searches.run(env.request);
    assert.equal(env.transfers.length, 1);
    step = (await stepRows(state, env.request))[0];
    assert.equal(step.state, "bound");
  });
});

test("discovery upsert clears accepted for changed hashes and preserves explicit rejection or revocation", async () => {
  await withSchema(async (state) => {
    const rule = movieGrant(
      "Transformers 2007 2160p HDR10",
      "top.mkv",
      20 * 1024 ** 3,
      "a".repeat(64),
    );
    const env = await setup(state, [], []);
    const base = authorizedHits(target, [rule])[0];
    const first = { ...base, infoHash: "a".repeat(40) };
    let collected: Hit = first;
    const internal = env.searches as unknown as {
      discovery: { collect: () => Promise<{ hits: Hit[]; notes: string[] }> };
    };
    internal.discovery.collect = async () => ({
      hits: [collected],
      notes: ["prowlarr · hash identity"],
    });
    await env.searches.run(env.request);
    let rows = await discoveryRows(state, env.request);
    assert.equal(rows.length, 1);
    const key = rows[0].key;
    assert.equal(rows[0].release.infoHash, "a".repeat(40));
    assert.equal(rows[0].accepted, false);
    await state.pool.query("update discoveries set accepted=true where request=$1 and key=$2", [
      env.request,
      key,
    ]);
    collected = { ...base, infoHash: "b".repeat(40) };
    await state.pool.query("update searches set due=to_timestamp(0) where request=$1", [
      env.request,
    ]);
    await env.searches.run(env.request);
    rows = await discoveryRows(state, env.request);
    const updated = rows[0];
    assert.ok(updated);
    assert.equal(updated.key, key);
    assert.equal(updated.release.infoHash, "b".repeat(40));
    assert.equal(updated.accepted, false);
    assert.equal((await stepRows(state, env.request)).length, 0);
    assert.equal(env.transfers.length, 0);

    await state.pool.query(
      "update discoveries set rejected=true,reject_source='user' where request=$1 and key=$2",
      [env.request, key],
    );
    await state.pool.query("update searches set due=to_timestamp(0) where request=$1", [
      env.request,
    ]);
    await env.searches.run(env.request);
    rows = await discoveryRows(state, env.request);
    assert.equal(rows[0].rejected, true);
    assert.equal(rows[0].accepted, false);

    await state.pool.query(
      "update discoveries set rejected=false,reject_source=null,accepted=false where request=$1 and key=$2",
      [env.request, key],
    );
    await state.pool.query("update searches set due=to_timestamp(0) where request=$1", [
      env.request,
    ]);
    await env.searches.run(env.request);
    rows = await discoveryRows(state, env.request);
    assert.equal(rows[0].accepted, false);
    assert.equal(rows[0].rejected, false);
  });
});

test("movie ranking uses explicit bitrate, reliable source and noisy tags independently of subtitles", () => {
  const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "prowlarr",
    origin: "1337x",
    ref,
    name,
    seeds: 10,
    ...extra,
  });
  const gb = (n: number) => n * 1024 ** 3;

  const lowBitrate = hit("bitrate:low", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Video\nVideo Bitrate: 4 Mbps\nAudio: 640 kbps",
  });
  const highBitrate = hit("bitrate:high", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Video\nVideo Bitrate: 14 Mbps\nAudio: 640 kbps",
  });
  const bitrateRanked = decide(target, [lowBitrate, highBitrate]);
  assert.equal(bitrateRanked[0].hit.ref, "bitrate:high");
  assert.equal(bitrateRanked[0].ranking.evidence?.bitrateOrigin, "description");
  assert.equal(bitrateRanked[0].ranking.evidence?.bitrateKbps, 14000);
  assert.match(bitrateRanked[0].ranking.summary, /explicit 14 Mbps/);
  assert.ok(
    bitrateRanked[0].reasons.includes(
      "ranking: " + bitrateRanked[0].ranking.summary,
    ),
  );

  const subtitleBitrate = hit("bitrate:subs", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(12),
    description: "Subtitles: English 20 Mbps\nAudio: 640 kbps",
  });
  const [ignoredSubtitle] = decide(target, [subtitleBitrate]);
  assert.equal(ignoredSubtitle.ranking.evidence?.bitrateOrigin, undefined);
  assert.equal(ignoredSubtitle.ranking.evidence?.proxyOrigin, "size");

  const metadataBitrate = hit("bitrate:meta", "Transformers 2007 1080p BluRay", {
    bytes: gb(1),
    source: "BluRay",
    bitrateKbps: 20000,
    description: "Video Bitrate: 2 Mbps",
  });
  const [metadata] = decide(target, [metadataBitrate]);
  assert.equal(metadata.ranking.evidence?.source, "bluray");
  assert.equal(metadata.ranking.evidence?.sourceOrigin, "metadata");
  assert.equal(metadata.ranking.evidence?.bitrateOrigin, "metadata");
  assert.equal(metadata.ranking.evidence?.bitrateKbps, 20000);

  const descriptionSource = hit("source:desc", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(10),
    description: "Source: BluRay\nVideo Bitrate: 10 Mbps",
  });
  const [described] = decide(target, [descriptionSource]);
  assert.equal(described.ranking.evidence?.source, "bluray");
  assert.equal(described.ranking.evidence?.sourceOrigin, "description");

  const bluray = hit("source:bluray", "Transformers 2007 1080p BluRay", {
    bytes: gb(10),
    bitrateKbps: 10000,
  });
  const web = hit("source:web", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(10),
    bitrateKbps: 10000,
  });
  const sourceOrder = decide(target, [web, bluray]);
  assert.deepEqual(
    sourceOrder.map((row) => row.ranking.evidence?.source),
    ["bluray", "webdl"],
  );
  assert.ok(sourceOrder[0].quality > sourceOrder[1].quality);

  const noisy = hit("noise:negative", "Transformers 2007 1080p 1920x1080 NOT 2160p HDRip", {
    bytes: gb(20),
    bitrateKbps: 50000,
  });
  const restored = hit("noise:restored", "Transformers 2007 4K Restored 1080p", {
    bytes: gb(20),
  });
  const realHdr = hit("noise:hdr", "Transformers 2007 2160p HDR10", { bytes: gb(20) });
  const noisyRanked = decide(target, [realHdr, noisy, restored]);
  assert.equal(noisyRanked[0].hit.ref, "noise:hdr");
  const noisyRow = noisyRanked.find((row) => row.hit.ref === "noise:negative");
  const restoredRow = noisyRanked.find((row) => row.hit.ref === "noise:restored");
  assert.equal(noisyRow?.ranking.evidence?.resolution, "1080p");
  assert.equal(noisyRow?.ranking.evidence?.uhd, false);
  assert.equal(noisyRow?.ranking.evidence?.hdr, false);
  assert.equal(restoredRow?.ranking.evidence?.resolution, "1080p");
  assert.equal(restoredRow?.ranking.evidence?.uhd, false);

  const subtitleFree = hit("subtitle:free", "Transformers 2007 2160p HDR10", {
    bytes: gb(20),
    description: "Video Bitrate: 20 Mbps\nSubtitles: English, Spanish",
  });
  const subtitleMissing = {
    ...subtitleFree,
    ref: "subtitle:missing",
    infoHash: "1".repeat(40),
    subtitles: [],
    subtitleReady: false,
    subtitleReview: "SUBTITLE_REVIEW",
  } as unknown as Hit;
  const subtitlePresent = {
    ...subtitleFree,
    ref: "subtitle:present",
    infoHash: "2".repeat(40),
    subtitles: ["en", "es-419"],
    subtitleReady: true,
  } as unknown as Hit;
  const [withoutSubtitles] = decide(target, [subtitleMissing]);
  const [withSubtitles] = decide(target, [subtitlePresent]);
  assert.equal(withoutSubtitles.quality, withSubtitles.quality);
  assert.equal(withoutSubtitles.ranking.summary, withSubtitles.ranking.summary);
  assert.equal(withoutSubtitles.ranking.evidence?.bitrateKbps, 20000);

  const missing = decide(target, [
    { provider: "nyaa", ref: "meta:missing", name: "Transformers 2007" },
  ])[0];
  assert.ok(Number.isFinite(missing.quality));
  assert.equal(missing.ranking.evidence?.proxyOrigin, "missing");
  assert.equal(missing.ranking.evidence?.sourceOrigin, "missing");
  assert.ok(missing.ranking.evidence?.missing.includes("bitrate/size"));
  assert.ok(missing.ranking.evidence?.missing.includes("size"));
  assert.match(missing.ranking.summary, /bitrate\/size unknown/);
});

test("movie ranking avoids ambiguous titles and cut substitutions while preserving Criterion", () => {
  const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "prowlarr",
    ref,
    name,
    seeds: 10,
    ...extra,
  });
  const gb = (n: number) => n * 1024 ** 3;

  const titleRanked = decide(target, [
    hit("title:prime", "Transformers Prime 2007 2160p HDR10", { bytes: gb(30) }),
    hit("title:years", "Transformers 2007 2017 2160p HDR10", { bytes: gb(30) }),
    hit("title:valid", "Transformers 2007 1920x1080 1080p WEB-DL", { bytes: gb(8) }),
  ]);
  const ambiguousTitle = titleRanked.find((row) => row.hit.ref === "title:prime");
  const ambiguousYear = titleRanked.find((row) => row.hit.ref === "title:years");
  const validTitle = titleRanked.find((row) => row.hit.ref === "title:valid");
  assert.equal(ambiguousTitle?.outcome, "reject");
  assert.ok(ambiguousTitle?.reasons.includes("ambiguous title"));
  assert.equal(ambiguousYear?.outcome, "reject");
  assert.ok(ambiguousYear?.reasons.includes("ambiguous year"));
  assert.equal(validTitle?.outcome, "review");
  assert.ok(!validTitle?.reasons.includes("wrong year or run"));

  const editionTarget = { ...target, edition: "Director's Cut" };
  const editionRanked = decide(editionTarget, [
    hit("cut:match", "Transformers 2007 Directors Cut 1080p WEB-DL", { bytes: gb(10) }),
    hit("cut:theatrical", "Transformers 2007 Theatrical Cut 2160p HDR10", { bytes: gb(30) }),
    hit("cut:unlabeled", "Transformers 2007 2160p HDR10", { bytes: gb(30) }),
    hit("cut:ambiguous", "Transformers 2007 Final Cut Theatrical Cut 2160p HDR10", {
      bytes: gb(30),
    }),
    hit("cut:negated", "Transformers 2007 Theatrical Cut Not Final Cut 2160p HDR10", {
      bytes: gb(30),
    }),
  ]);
  assert.equal(editionRanked[0].hit.ref, "cut:match");
  assert.equal(editionRanked[0].ranking.evidence?.cut.state, "match");
  assert.equal(editionRanked[0].ranking.band, "edition-match");
  const theatrical = editionRanked.find((row) => row.hit.ref === "cut:theatrical");
  const unlabeled = editionRanked.find((row) => row.hit.ref === "cut:unlabeled");
  const ambiguousCut = editionRanked.find((row) => row.hit.ref === "cut:ambiguous");
  const negatedCut = editionRanked.find((row) => row.hit.ref === "cut:negated");
  assert.equal(theatrical?.ranking.evidence?.cut.state, "conflict");
  assert.ok(theatrical?.reasons.includes("alternate cut (theatrical)"));
  assert.equal(unlabeled?.ranking.evidence?.cut.state, "unknown");
  assert.ok(unlabeled?.reasons.includes("requested edition not confirmed"));
  assert.equal(ambiguousCut?.ranking.evidence?.cut.state, "ambiguous");
  assert.equal(ambiguousCut?.ranking.band, "edition-ambiguous");
  assert.equal(ambiguousCut?.outcome, "reject");
  assert.ok(ambiguousCut?.reasons.includes("ambiguous alternate cut"));
  assert.equal(negatedCut?.ranking.evidence?.cut.state, "conflict");
  assert.ok(editionRanked.indexOf(theatrical!) > editionRanked.indexOf(unlabeled!));

  const criterionTarget = { ...target, edition: "Final Cut" };
  const criterionRanked = decide(criterionTarget, [
    hit("criterion:1080", "Transformers 2007 Criterion 1080p", { bytes: gb(10) }),
    hit("cut:final", "Transformers 2007 Final Cut 2160p HDR10", { bytes: gb(30) }),
  ]);
  assert.equal(criterionRanked[0].hit.ref, "criterion:1080");
  assert.equal(criterionRanked[0].ranking.band, "criterion");

  const series = catalog.find((entry) => entry.id === "demo-tv");
  const comic = catalog.find((entry) => entry.id === "demo");
  const manga = catalog.find((entry) => entry.id === "demo-manga");
  assert.ok(series && comic && manga);
  const tvRanked = decide({ data: series, season: 2, units: [2] }, [
    hit("tv:1", "Harbor Lights S02E02 2160p HDR10", { bytes: gb(2) }),
    hit("tv:2", "Harbor Lights S02E02 720p", { bytes: gb(1) }),
  ]);
  assert.equal(tvRanked.length, 2);
  assert.ok(tvRanked.every((row) => row.outcome === "review"));
  const comicRanked = decide({ data: comic, season: 1, units: [1] }, [
    hit("comic:digital", "Signal Harbor #1 Digital"),
    hit("comic:scan", "Signal Harbor #1"),
  ]);
  assert.equal(comicRanked[0].hit.ref, "comic:digital");
  const mangaRanked = decide({ data: manga, season: 1, units: [1] }, [
    hit("manga:scan", "Paper Comet c001"),
    hit("manga:digital", "Paper Comet c001 Digital"),
  ]);
  const mangaReversed = decide({ data: manga, season: 1, units: [1] }, [
    hit("manga:digital", "Paper Comet c001 Digital"),
    hit("manga:scan", "Paper Comet c001"),
  ]);
  assert.deepEqual(
    mangaRanked.map((row) => row.hit.ref),
    mangaReversed.map((row) => row.hit.ref),
    "claim-only manga attempt order is deterministic and does not treat tags as measured quality",
  );
  assert.ok(mangaRanked.every((row) => row.quality === 0));
  assert.ok(mangaRanked.every((row) => /claim-only/.test(row.ranking.summary)));
});

test("real Searches.run persists movie ranking evidence and explanation without transferring", async () => {
  await withSchema(async (state) => {
    const { request, searches, transfers } = await setup(
      state,
      [],
      [
        {
          provider: "prowlarr",
          origin: "1337x",
          ref: "1:description-low",
          name: "Transformers 2007 1080p WEB-DL",
          infoHash: "3".repeat(40),
          bytes: 12 * 1024 ** 3,
          seeds: 20,
          description: "Video Bitrate: 4 Mbps",
        },
        {
          provider: "prowlarr",
          origin: "1337x",
          ref: "1:description-high",
          name: "Transformers 2007 1080p WEB-DL",
          infoHash: "4".repeat(40),
          bytes: 12 * 1024 ** 3,
          seeds: 20,
          description: "Video Bitrate: 14 Mbps",
        },
      ],
    );
    await searches.run(request);
    assert.equal((await searchRow(state, request)).phase, "review");
    assert.deepEqual(transfers, []);
    const rows = await discoveryRows(state, request);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].release.ref, "1:description-high");
    assert.equal(rows[0].decision.outcome, "review");
    assert.match(rows[0].decision.ranking?.summary ?? "", /explicit 14 Mbps/);
    assert.ok((rows[0].decision.reasons ?? []).some((reason: string) => reason.startsWith("ranking: ")));
    assert.equal(rows[1].release.ref, "1:description-low");
  });
});
