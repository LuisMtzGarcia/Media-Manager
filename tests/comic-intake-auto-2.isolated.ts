import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { digest, State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { consume, deliverReplies, type Messenger, type Update } from "../packages/core/telegram";
import {
  ComicIntakeWorker,
  intakeKey,
  recordComicIntake,
  type IntakeHit,
} from "../packages/core/comic-intake";
import { legacyNormalize, normalize } from "../packages/core/catalog";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { control } from "../packages/core/controls";
import { Requests } from "../packages/core/requests";
import { unseenAlerts } from "../apps/manager/chat";

async function withSchema<T>(
  fn: (state: State, reopen: () => Promise<State>) => Promise<T>,
): Promise<T> {
  assert.equal((globalThis as any).__READINESS_ISOLATION_ACTIVE__, true);
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 20000 && port !== 15432 && port !== 16379);
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  let current: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    current = state;
    const adopt = (s: State) => {
      const origClose = s.close.bind(s);
      let done = false;
      s.close = async () => {
        if (done) return;
        done = true;
        await origClose();
      };
      current = s;
    };
    adopt(state);
    const reopen = async () => {
      await current?.close();
      const s = new State(schema);
      await s.migrate();
      adopt(s);
      return s;
    };
    return await fn(state, reopen);
  } finally {
    try {
      if (current) await current.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}
const msg = (update_id: number, actor: number, text: string): Update => ({
  update_id,
  message: { text, from: { id: actor }, chat: { id: actor, type: "private" } },
});
const botFor = (updates: Update[]) => {
  const sends: { actor: string; body: string }[] = [];
  const bot: Messenger = {
    async poll(offset) {
      return updates.filter((u) => u.update_id >= offset);
    },
    async send(actor, body) {
      sends.push({ actor, body });
    },
  };
  return { bot, sends };
};
const count = async (state: State, sql: string, p: unknown[] = []) =>
  (await state.pool.query(sql, p)).rows[0].n;
const hit = (name: string, ref = "/other-comics/harbor-signal/", year?: number): IntakeHit => ({
  provider: "getcomics",
  ref,
  name,
  ...(year !== undefined ? { year } : {}),
});
const searchFixture = (state: State, hits: IntakeHit[]) => {
  const jobs: Job[] = [];
  const transport: Transport = {
    async transfer(job) {
      jobs.push(job);
      return "bound";
    },
    async stop() {},
  };
  const discovery = {
    collect: async () => ({ hits, notes: [] }),
  } as unknown as ConstructorParameters<typeof Searches>[2];
  const searches = new Searches(state, transport, discovery, async () => []);
  return { searches, jobs };
};
const requestId = async (state: State, actor = "telegram:42") =>
  (await state.pool.query("select id from requests where actor=$1 order by created desc limit 1", [actor]))
    .rows[0]?.id as string | undefined;
const exactIntake = async (
  state: State,
  text = "Download Harbor Signal comic #1",
  actor = 42,
  item = "Harbor Signal #1 (2026)",
) => {
  const { bot } = botFor([msg(1, actor, text)]);
  await consume(state, bot, new Set([String(actor)]));
  await withHttp(rssBody(item), () => new ComicIntakeWorker(state).runDue());
  return (await requestId(state, "telegram:" + actor))!;
};
const rssBody = (item: string) =>
  `<rss version="2.0"><channel><title>Audit fixture</title><item><title>${item}</title><link>https://getcomics.org/other-comics/harbor-signal/</link></item></channel></rss>`;
const withHttp = async <T>(body: string, fn: () => Promise<T>, calls?: { n: number }): Promise<T> => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (u: unknown) => {
    const url = new URL(String(u));
    if (url.origin !== "https://getcomics.org" || url.searchParams.get("feed") !== "rss2")
      throw Error("UNEXPECTED_HTTP");
    if (calls) calls.n++;
    return new Response(body, { headers: { "content-type": "application/rss+xml" } });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
};

test("exact intake reports existing asset states without approval or false start", async () => {
  const cases: Array<[string, string | null, RegExp, number]> = [
    ["held", "CHECKSUM", /on hold: the file checksum did not match/i, 1],
    ["queued", null, /downloading/i, 1],
    ["running", null, /downloading/i, 1],
    ["retry", null, /downloading/i, 1],
    ["prestaged", null, /being added to the library/i, 1],
    ["published", null, /being added to the library/i, 1],
    ["covered", null, /being added to the library/i, 1],
    ["available", null, /already in your library\. Nothing to download\./i, 0],
  ];
  for (const [assetState, error, expected, requests] of cases) {
    await withSchema(async (state) => {
      await state.pool.query("insert into titles(id,data) values($1,$2)", [
        "existing-harbor",
        { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
      ]);
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error) values('existing-harbor',1,1,$1,$2)",
        [assetState, error],
      );
      const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
      await consume(state, bot, new Set(["42"]));
      await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
      assert.equal(await count(state, "select count(*)::int n from requests"), requests, assetState);
      assert.equal(
        await count(state, "select count(*)::int n from requests where auto_approve"),
        0,
        assetState,
      );
      assert.equal(await count(state, "select count(*)::int n from searches"), 0, assetState);
      await deliverReplies(state, bot);
      const body = sends.map((s) => s.body).join("\n");
      assert.match(body, expected, assetState);
      assert.doesNotMatch(body, /Starting download/i, assetState);
    });
  }
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('existing-harbor',1,1,'available',null),('existing-harbor',1,2,'held','CHECKSUM')",
    );
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1-2")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1-2 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from requests where auto_approve"), 0);
    assert.equal(await count(state, "select count(*)::int n from searches"), 0);
    await deliverReplies(state, bot);
    const body = sends.map((s) => s.body).join("\n");
    assert.match(body, /already in library/i);
    assert.match(body, /on hold: the file checksum did not match/i);
    assert.doesNotMatch(body, /Starting download/i);
  });
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('existing-harbor',1,1,'available',null),('existing-harbor',1,2,'needs_source',null)",
    );
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1-2")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1-2 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests where auto_approve"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches where enabled"), 1);
    await deliverReplies(state, bot);
    const body = sends.map((s) => s.body).join("\n");
    assert.match(body, /already in library/i);
    assert.match(body, /searching/i);
    assert.doesNotMatch(body, /Starting download/i);
  });
});

test("exact intake only reuses an enabled active search for the exact units", async () => {
  const cases: Array<{ name: string; units: number[]; enabled: boolean; phase: string; reuse: boolean }> = [
    { name: "exact enabled searching", units: [1], enabled: true, phase: "searching", reuse: true },
    { name: "superset request", units: [1, 2], enabled: true, phase: "searching", reuse: false },
    { name: "disabled search", units: [1], enabled: false, phase: "searching", reuse: false },
    { name: "review search", units: [1], enabled: true, phase: "review", reuse: false },
  ];
  for (const c of cases) {
    await withSchema(async (state) => {
      await state.pool.query("insert into titles(id,data) values($1,$2)", [
        "existing-harbor",
        { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
      ]);
      await state.pool.query(
        "insert into assets(title,season,unit,state) select 'existing-harbor',1,n,'needs_source' from unnest($1::int[]) n",
        [c.units],
      );
      await state.pool.query(
        "insert into follows(actor,title,season,enabled,requested) values('telegram:42','existing-harbor',1,false,$1::int[])",
        [c.units],
      );
      const request = (
        await state.pool.query(
          "insert into requests(actor,title,season,units) values('telegram:42','existing-harbor',1,$1::int[]) returning id",
          [c.units],
        )
      ).rows[0].id as string;
      await state.pool.query(
        "insert into searches(request,phase,enabled,expires) values($1,$2,$3,now()+interval '30 days')",
        [request, c.phase, c.enabled],
      );
      const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
      await consume(state, bot, new Set(["42"]));
      await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
      await deliverReplies(state, bot);
      const body = sends.map((s) => s.body).join("\n");
      const row = (
        await state.pool.query("select auto_approve from requests where id=$1", [request])
      ).rows[0];
      assert.equal(row.auto_approve, c.reuse, c.name);
      assert.equal(await count(state, "select count(*)::int n from requests"), 1, c.name);
      if (c.reuse) assert.match(body, /Starting download: Harbor Signal \(2026\) #1/, c.name);
      else assert.doesNotMatch(body, /Starting download/i, c.name);
    });
  }
});

test("mixed exact intake auto-approves the exact missing issue", async () => {
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state) values('existing-harbor',1,1,'available'),('existing-harbor',1,2,'needs_source')",
    );
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1-2")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1-2 (2026)"), () => new ComicIntakeWorker(state).runDue());
    const id = await requestId(state);
    assert.ok(id);
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]),
      1,
    );
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1-2 (2026)", "/other-comics/harbor-signal-1-2/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (
      await state.pool.query("select phase,enabled from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(row.enabled, true);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      1,
    );
    assert.equal(
      await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]),
      1,
    );
  });
});

test("two actors asking for the same exact comic keep separate requests and searches", async () => {
  await withSchema(async (state) => {
    const first = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    const second = botFor([msg(2, 43, "Download Harbor Signal comic #1")]);
    await consume(state, first.bot, new Set(["42"]));
    await consume(state, second.bot, new Set(["43"]));
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 2);
    assert.equal(await count(state, "select count(*)::int n from requests where auto_approve"), 2);
    assert.equal(await count(state, "select count(*)::int n from searches where enabled"), 2);
    const actors = (await state.pool.query("select actor from requests order by actor")).rows.map(
      (row: { actor: string }) => row.actor,
    );
    assert.deepEqual(actors, ["telegram:42", "telegram:43"]);
    const delivered: { actor: string; body: string }[] = [];
    await deliverReplies(state, {
      send: async (actor, body) => {
        delivered.push({ actor, body });
      },
    });
    const starts = delivered.filter((s) => /Starting download: Harbor Signal \(2026\) #1/.test(s.body));
    assert.deepEqual(starts.map((s) => s.actor).sort(), ["telegram:42", "telegram:43"]);
  });
});

test("legacy comic intake keys dedupe and move to the new key without losing state", async () => {
  const legacyHash = (title: string, scope: Record<string, unknown>) => {
    const keys = Object.keys(scope).sort();
    return digest(
      legacyNormalize(title) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
    ).slice(0, 32);
  };
  await withSchema(async (state) => {
    const title = "SPY\u00d7FAMILY";
    const scope = { kind: "comic", issue: 1 };
    const inserted = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,last_error,attempts) values('local',$1,$2,$3::jsonb,$4,'ambiguous','unsure','years',2) returning id",
        [title, legacyNormalize(title), JSON.stringify(scope), legacyHash(title, scope)],
      )
    ).rows[0];
    const moved = await state.tx((db) => recordComicIntake(db, "local", title, scope));
    assert.equal(moved, false);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    const row = (
      await state.pool.query(
        "select id,normalized,scope_hash,state,classification,last_error,attempts from comic_intakes",
      )
    ).rows[0];
    assert.equal(row.id, inserted.id);
    assert.equal(row.normalized, normalize(title));
    assert.equal(row.scope_hash, intakeKey(title, scope));
    assert.equal(row.state, "ambiguous");
    assert.equal(row.classification, "unsure");
    assert.equal(row.last_error, "years");
    assert.equal(row.attempts, 2);
    assert.equal(await state.tx((db) => recordComicIntake(db, "local", title, scope)), false);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
  });
  await withSchema(async (state) => {
    const title = "SPY\u00d7FAMILY";
    const scope = { kind: "comic", issue: 1 };
    await state.pool.query(
      "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,last_error) values('local',$1,$2,$3::jsonb,$4,'ambiguous','legacy'),('local',$1,$5,$3::jsonb,$6,'pending',null)",
      [
        title,
        legacyNormalize(title),
        JSON.stringify(scope),
        legacyHash(title, scope),
        normalize(title),
        intakeKey(title, scope),
      ],
    );
    assert.equal(await state.tx((db) => recordComicIntake(db, "local", title, scope)), false);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 2);
    const states = (
      await state.pool.query("select state,last_error from comic_intakes order by state")
    ).rows;
    assert.deepEqual(states, [
      { state: "ambiguous", last_error: "legacy" },
      { state: "pending", last_error: null },
    ]);
  });
  await withSchema(async (state) => {
    const title = "Harbor Signal";
    const scope = { kind: "comic", issue: 1 };
    assert.equal(await state.tx((db) => recordComicIntake(db, "local", title, scope)), true);
    assert.equal(await state.tx((db) => recordComicIntake(db, "local", title, scope)), false);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
  });
});

test("legacy comic intake keys stay actor-scoped and handle ampersand with multiplication sign", async () => {
  const legacyHash = (title: string, scope: Record<string, unknown>) => {
    const keys = Object.keys(scope).sort();
    return digest(
      legacyNormalize(title) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
    ).slice(0, 32);
  };
  await withSchema(async (state) => {
    const title = "A & B \u00d7 C";
    const scope = { kind: "comic", issue: 1 };
    const inserted = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state) values('local',$1,$2,$3::jsonb,$4,'ambiguous') returning id",
        [title, legacyNormalize(title), JSON.stringify(scope), legacyHash(title, scope)],
      )
    ).rows[0];
    assert.equal(await state.tx((db) => recordComicIntake(db, "local", title, scope)), false);
    assert.equal(await state.tx((db) => recordComicIntake(db, "telegram:42", title, scope)), true);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 2);
    const row = (
      await state.pool.query("select normalized,scope_hash from comic_intakes where id=$1", [inserted.id])
    ).rows[0];
    assert.equal(row.normalized, normalize(title));
    assert.equal(row.scope_hash, intakeKey(title, scope));
  });
  await withSchema(async (state) => {
    const title = "SPY\u00d7FAMILY";
    const scope = { kind: "comic", issue: 1 };
    await state.pool.query(
      "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state) values('local',$1,$2,$3::jsonb,$4,'ambiguous')",
      [title, legacyNormalize(title), JSON.stringify(scope), legacyHash(title, scope)],
    );
    const results = await Promise.all([
      state.tx((db) => recordComicIntake(db, "local", title, scope)),
      state.tx((db) => recordComicIntake(db, "local", title, scope)),
    ]);
    assert.deepEqual(results, [false, false]);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    const row = (
      await state.pool.query("select normalized,scope_hash from comic_intakes")
    ).rows[0];
    assert.equal(row.normalized, normalize(title));
    assert.equal(row.scope_hash, intakeKey(title, scope));
  });
});

test("0125 applies twice and starts the display marker at migration time", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.pool.query("create table if not exists migrations(name text primary key, hash text not null)");
    const files = (await readdir("migrations")).filter((f) => f.endsWith(".sql") && f < "0125").sort();
    for (const file of files) {
      const sql = await readFile("migrations/" + file, "utf8");
      await state.pool.query(sql);
      await state.pool.query("insert into migrations values($1,$2)", [
        file,
        digest(sql.replaceAll("\r\n", "\n")),
      ]);
    }
    const request = (
      await state.pool.query(
        "insert into requests(actor,season,units) values('local',1,'{1}') returning id",
      )
    ).rows[0];
    await state.pool.query(
      "insert into notices(request,body,sent) values($1,'old-history',now()-interval '1 hour')",
      [request.id],
    );
    const sql = await readFile("migrations/0125_actor_display.sql", "utf8");
    await state.pool.query(sql);
    await state.pool.query(sql);
    const marker = (
      await state.pool.query(
        "select displayed_through>now()-interval '30 minutes' fresh from actor_display where actor='local'",
      )
    ).rows[0];
    assert.equal(marker.fresh, true);
    const next = (
      await state.pool.query(
        "insert into requests(actor,season,units) values('local',1,'{2}') returning id",
      )
    ).rows[0];
    await state.pool.query(
      "insert into notices(request,body,sent) values($1,'new-notice',clock_timestamp())",
      [next.id],
    );
    const alerts = await unseenAlerts(state);
    assert.deepEqual(alerts.map((alert) => alert.body), ["new-notice"]);
    await state.migrate();
    await state.migrate();
  } finally {
    if (state) await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
});

test("0119 applies to a populated database and twice in a row", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.pool.query("create table if not exists migrations(name text primary key, hash text not null)");
    const files = (await readdir("migrations")).filter((f) => f.endsWith(".sql") && f < "0119").sort();
    for (const file of files) {
      const sql = await readFile("migrations/" + file, "utf8");
      await state.pool.query(sql);
      await state.pool.query("insert into migrations values($1,$2)", [
        file,
        digest(sql.replaceAll("\r\n", "\n")),
      ]);
    }
    const intake = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values('local','Harbor Signal','harborsignal','{\"kind\":\"comic\"}','x') returning id",
      )
    ).rows[0];
    const request = (
      await state.pool.query("insert into requests(actor,season,units) values('local',1,'{1}') returning id")
    ).rows[0];
    const sql = await readFile("migrations/0119_comic_intake_auto.sql", "utf8");
    await state.pool.query(sql);
    await state.pool.query(sql);
    const columns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=$1 and table_name='comic_intakes'",
        [schema],
      )
    ).rows.map((r: { column_name: string }) => r.column_name);
    assert.ok(columns.includes("classification") && columns.includes("expires"));
    const row = (
      await state.pool.query(
        "select expires>now()+interval '29 days' future from comic_intakes where id=$1",
        [intake.id],
      )
    ).rows[0];
    assert.equal(row.future, true);
    const req = (
      await state.pool.query("select auto_approve,comic_intake from requests where id=$1", [request.id])
    ).rows[0];
    assert.equal(req.auto_approve, false);
    assert.equal(req.comic_intake, null);
    await state.migrate();
    await state.migrate();
  } finally {
    if (state) await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
});

test("pre-0119 writers still insert requests and comic intakes after 0119", async () => {
  await withSchema(async (state) => {
    const request = (
      await state.pool.query(
        "insert into requests(actor,season,units) values('old-code',1,'{1}') returning id,auto_approve",
      )
    ).rows[0];
    assert.equal(request.auto_approve, false);
    const intake = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values('old-code','Harbor Signal','harborsignal','{\"kind\":\"comic\"}','old') returning id,state,classification",
      )
    ).rows[0];
    assert.equal(intake.state, "pending");
    assert.equal(intake.classification, null);
    const old = (
      await state.pool.query("select id,actor,title,season,units from requests where id=$1", [request.id])
    ).rows[0];
    assert.equal(old.actor, "old-code");
  });
});

test("restarting a cancelled exact comic request restores automatic start for the same person", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state);
    await state.tx((db) => control(db, "telegram:42", `/cancel ${id.slice(0, 8)}`));
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]),
      0,
    );
    const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
    const ask = (mid: string, text: string) => requests.handle("telegram:42", mid, text);
    assert.match((await ask("restart-offer", "Download Harbor Signal issue 1")).text, /Harbor Signal/);
    const offer = await ask("restart-yes", "yes");
    assert.match(offer.text, /cancelled/i);
    assert.equal(offer.request, id);
    const restarted = await ask("restart-confirm", "yes");
    assert.equal(restarted.request, id);
    assert.match(restarted.text, /searching/i);
    assert.doesNotMatch(restarted.text, /approval will be needed/i);
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]),
      1,
    );
    const { searches, jobs } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      1,
    );
    assert.equal(
      await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]),
      1,
    );
  });
});

test("restart keeps approval needed for other people, rejected releases, revoked grants and stale matches", async () => {
  const cases: Array<{ name: string; setup: (state: State, id: string) => Promise<void> }> = [
    {
      name: "different person",
      setup: async (state, id) => {
        await state.pool.query("update comic_intakes set actor='telegram:43' where request=$1", [id]);
      },
    },
    {
      name: "expired match",
      setup: async (state, id) => {
        await state.pool.query("update comic_intakes set expires=now()-interval '1 day' where request=$1", [id]);
      },
    },
    {
      name: "rejected release",
      setup: async (state, id) => {
        const { searches } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
        await searches.run(id);
        await state.pool.query(
          "update discoveries set rejected=true,reject_source='user' where request=$1 and accepted",
          [id],
        );
      },
    },
    {
      name: "revoked grant",
      setup: async (state, id) => {
        const { searches } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
        await searches.run(id);
        const key = (await state.pool.query("select key from discoveries where request=$1 and accepted", [id])).rows[0].key;
        await state.tx((db) => control(db, "telegram:42", `/revoke ${id.slice(0, 8)} ${key}`));
      },
    },
  ];
  for (const c of cases) {
    await withSchema(async (state) => {
      const id = await exactIntake(state);
      await c.setup(state, id);
      await state.tx((db) => control(db, "telegram:42", `/cancel ${id.slice(0, 8)}`));
      const requests = new Requests(state, undefined, undefined, { suggest: async () => null });
      const ask = (mid: string, text: string) => requests.handle("telegram:42", mid, text);
      assert.match((await ask("restart-offer", "Download Harbor Signal issue 1")).text, /Harbor Signal/, c.name);
      const offer = await ask("restart-yes", "yes");
      assert.match(offer.text, /cancelled/i, c.name);
      const restarted = await ask("restart-confirm", "yes");
      assert.equal(restarted.request, id, c.name);
      assert.match(restarted.text, /searching/i, c.name);
      assert.match(restarted.text, /approval will be needed/i, c.name);
      assert.equal(
        await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]),
        0,
        c.name,
      );
    });
  }
});

test("held items notify each requester once per item and reason without touching ready notices", async () => {
  await withSchema(async (state, reopen) => {
    const { notifyHeldItems } = await import("../packages/core/item-notices.js");
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "held-harbor",
      { id: "held-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    const asset = (
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error) values('held-harbor',1,1,'held','CHECKSUM') returning id",
      )
    ).rows[0].id as string;
    const telegram = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('telegram:42','held-harbor',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    const local = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local','held-harbor',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    await notifyHeldItems(state);
    const outbox = await state.pool.query(
      "select actor,body,request from telegram_outbox where mid like 'held:%'",
    );
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].actor, "telegram:42");
    assert.equal(outbox.rows[0].request, telegram);
    assert.match(outbox.rows[0].body, /Harbor Signal \(2026\) #1 is on hold: the file checksum did not match/i);
    const localNotices = await state.pool.query(
      "select actor,body from actor_notices where actor='local' and mid like 'held:%'",
    );
    assert.equal(localNotices.rowCount, 1);
    assert.match(localNotices.rows[0].body, /Harbor Signal \(2026\) #1 is on hold: the file checksum did not match/i);
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=any($1::uuid[]) and notified", [[telegram, local]]),
      0,
    );
    assert.equal(await count(state, "select count(*)::int n from notices"), 0);
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('telegram:42','held-harbor',1,'{1}')",
    );
    await notifyHeldItems(state);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'held:%'"), 1);
    assert.equal(await count(state, "select count(*)::int n from actor_notices where mid like 'held:%'"), 1);
    const fresh = await reopen();
    await notifyHeldItems(fresh);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where mid like 'held:%'"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from actor_notices where mid like 'held:%'"), 1);
    await fresh.pool.query("update assets set last_error='SUBTITLE_REVIEW' where id=$1", [asset]);
    await notifyHeldItems(fresh);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where mid like 'held:%'"), 2);
    assert.equal(await count(fresh, "select count(*)::int n from actor_notices where mid like 'held:%'"), 2);
    const second = await fresh.pool.query(
      "select body from telegram_outbox where mid like 'held:%' order by id desc limit 1",
    );
    assert.match(second.rows[0].body, /subtitles need review/i);
  });
});

test("0127 records already-held items as known so first upgrade does not flood", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.pool.query("create table if not exists migrations(name text primary key, hash text not null)");
    const files = (await readdir("migrations")).filter((f) => f.endsWith(".sql") && f < "0127").sort();
    for (const file of files) {
      const sql = await readFile("migrations/" + file, "utf8");
      await state.pool.query(sql);
      await state.pool.query("insert into migrations values($1,$2)", [
        file,
        digest(sql.replaceAll("\r\n", "\n")),
      ]);
    }
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "old-held",
      { id: "old-held", name: "Old Hold", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('old-held',1,1,'held','CHECKSUM')",
    );
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('telegram:42','old-held',1,'{1}')",
    );
    const sql = await readFile("migrations/0127_restart_basis_and_item_notices.sql", "utf8");
    await state.pool.query(sql);
    await state.pool.query(sql);
    const { notifyHeldItems } = await import("../packages/core/item-notices.js");
    await notifyHeldItems(state);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'held:%'"), 0);
    assert.equal(await count(state, "select count(*)::int n from item_notices where kind='held'"), 1);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('old-held',1,2,'held','CHECKSUM')",
    );
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('telegram:42','old-held',1,'{2}')",
    );
    await notifyHeldItems(state);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'held:%'"), 1);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error,attempts) values('old-held',1,3,'retry','KOMGA_HTTP',4)",
    );
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('telegram:42','old-held',1,'{3}')",
    );
    await state.pool.query("delete from item_notices where kind='retry'");
    await state.pool.query(sql);
    const { notifyRetryItems } = await import("../packages/core/item-notices.js");
    await notifyRetryItems(state);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'retry:%'"), 0);
    assert.equal(await count(state, "select count(*)::int n from item_notices where kind='retry'"), 1);
  } finally {
    if (state) await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
});

test("temporary library retries become visible to requesters once after repeated failures", async () => {
  await withSchema(async (state, reopen) => {
    const { notifyRetryItems } = await import("../packages/core/item-notices.js");
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "retry-harbor",
      { id: "retry-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    const asset = (
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error,attempts) values('retry-harbor',1,1,'retry','KOMGA_HTTP',3) returning id",
      )
    ).rows[0].id as string;
    const telegram = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('telegram:42','retry-harbor',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    const local = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local','retry-harbor',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    await notifyRetryItems(state);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'retry:%'"), 0);
    assert.equal(await count(state, "select count(*)::int n from actor_notices where mid like 'retry:%'"), 0);
    await state.pool.query("update assets set attempts=4 where id=$1", [asset]);
    await notifyRetryItems(state);
    const outbox = await state.pool.query(
      "select actor,body,request from telegram_outbox where mid like 'retry:%'",
    );
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].actor, "telegram:42");
    assert.equal(outbox.rows[0].request, telegram);
    assert.match(outbox.rows[0].body, /Harbor Signal \(2026\) #1 is still waiting: the comic library did not respond/i);
    const localNotices = await state.pool.query(
      "select body from actor_notices where actor='local' and mid like 'retry:%'",
    );
    assert.equal(localNotices.rowCount, 1);
    assert.match(localNotices.rows[0].body, /the comic library did not respond/i);
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=any($1::uuid[]) and notified", [[telegram, local]]),
      0,
    );
    assert.equal(await count(state, "select count(*)::int n from notices"), 0);
    await notifyRetryItems(state);
    const fresh = await reopen();
    await notifyRetryItems(fresh);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where mid like 'retry:%'"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from actor_notices where mid like 'retry:%'"), 1);
    await fresh.pool.query("update assets set last_error='JELLY_HTTP' where id=$1", [asset]);
    await notifyRetryItems(fresh);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where mid like 'retry:%'"), 2);
    assert.equal(await count(fresh, "select count(*)::int n from actor_notices where mid like 'retry:%'"), 2);
  });
});

test("held item search review and item-notices send one message per requester across both paths, crash and new reason", async () => {
  await withSchema(async (state, reopen) => {
    const { notifyHeldItems } = await import("../packages/core/item-notices.js");
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "held-dedupe",
      { id: "held-dedupe", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    const asset = (
      await state.pool.query(
        "insert into assets(title,season,unit,state,last_error) values('held-dedupe',1,1,'held','CHECKSUM') returning id",
      )
    ).rows[0].id as string;
    const telegram = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('telegram:42','held-dedupe',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    const local = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local','held-dedupe',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    for (const id of [telegram, local])
      await state.pool.query(
        "insert into searches(request,phase,enabled,due,expires) values($1,'searching',true,now()-interval '1 minute',now()+interval '30 days')",
        [id],
      );
    const searches = new Searches(
      state,
      { transfer: async () => "pending", stop: async () => {} },
      { collect: async () => ({ hits: [], notes: [] }) } as never,
      async () => [],
    );
    await searches.run(telegram);
    await searches.run(local);
    await notifyHeldItems(state);
    assert.equal(await count(state, "select count(*)::int n from search_alerts"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where actor='telegram:42' and mid like 'held:%'"),
      1,
    );
    assert.equal(
      await count(state, "select count(*)::int n from actor_notices where actor='local' and mid like 'held:%'"),
      1,
    );
    const body = (
      await state.pool.query("select body from telegram_outbox where actor='telegram:42' and mid like 'held:%'")
    ).rows[0].body as string;
    assert.match(body, /Harbor Signal \(2026\) #1 is on hold: the file checksum did not match/i);
    assert.match(body, /\/retry or \/results/);
    const fresh = await reopen();
    await fresh.pool.query("update searches set due=now()-interval '1 minute'");
    const restarted = new Searches(
      fresh,
      { transfer: async () => "pending", stop: async () => {} },
      { collect: async () => ({ hits: [], notes: [] }) } as never,
      async () => [],
    );
    await restarted.run(telegram);
    await restarted.run(local);
    await notifyHeldItems(fresh);
    assert.equal(
      await count(fresh, "select count(*)::int n from telegram_outbox where actor='telegram:42' and mid like 'held:%'"),
      1,
    );
    assert.equal(
      await count(fresh, "select count(*)::int n from actor_notices where actor='local' and mid like 'held:%'"),
      1,
    );
    await fresh.pool.query("update assets set last_error='SUBTITLE_REVIEW' where id=$1", [asset]);
    await notifyHeldItems(fresh);
    assert.equal(
      await count(fresh, "select count(*)::int n from telegram_outbox where actor='telegram:42' and mid like 'held:%'"),
      2,
    );
    assert.equal(
      await count(fresh, "select count(*)::int n from actor_notices where actor='local' and mid like 'held:%'"),
      2,
    );
  });
});

test("disabled search queued for work does not call providers until re-enabled", async () => {
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "disabled-harbor",
      { id: "disabled-harbor", name: "Disabled Harbor", year: 2026, kind: "movie", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state) values('disabled-harbor',1,1,'needs_source')",
    );
    const id = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local','disabled-harbor',1,'{1}') returning id",
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into searches(request,phase,enabled,due,expires) values($1,'searching',true,now()-interval '1 minute',now()+interval '30 days')",
      [id],
    );
    const disabled = await state.tx((db) =>
      control(db, "local", "/unacquire " + id.slice(0, 8) + " 0"),
    );
    assert.match(disabled, /Acquisition disabled and discovery stopped/);
    let calls = 0;
    const searches = new Searches(
      state,
      { transfer: async () => "pending", stop: async () => {} },
      {
        collect: async () => {
          calls++;
          return { hits: [], notes: [] };
        },
      } as never,
      async () => [],
    );
    await searches.run(id);
    assert.equal(calls, 0);
    const row = (
      await state.pool.query("select phase,summary,enabled from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "cancelled");
    assert.equal(row.enabled, false);
    assert.equal(row.summary, disabled);
    assert.doesNotMatch(row.summary, /Discovery only|discovery remains active/i);
    assert.match(
      await state.tx((db) => control(db, "local", "/acquire " + id.slice(0, 8))),
      /closed.*\/retry/i,
    );
    assert.equal(
      (await state.pool.query("select enabled from searches where request=$1", [id])).rows[0]
        .enabled,
      false,
    );
    assert.match(
      await state.tx((db) => control(db, "local", "/retry " + id.slice(0, 8))),
      /Search queued again/,
    );
    await searches.run(id);
    assert.equal(calls, 1);
  });
});

test("held notice and item_notices row roll back together when notice delivery fails", async () => {
  await withSchema(async (state) => {
    const { notifyHeldItems } = await import("../packages/core/item-notices.js");
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "atomic-harbor",
      { id: "atomic-harbor", name: "Atomic Harbor", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,last_error) values('atomic-harbor',1,1,'held','CHECKSUM')",
    );
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('local','atomic-harbor',1,'{1}')",
    );
    await state.pool.query(
      "create or replace function fail_actor_notice() returns trigger language plpgsql as $$ begin raise exception 'FAIL_NOTICE'; end $$",
    );
    await state.pool.query(
      "create trigger fail_actor_notice before insert on actor_notices for each row execute function fail_actor_notice()",
    );
    await assert.rejects(notifyHeldItems(state), /FAIL_NOTICE/);
    assert.equal(await count(state, "select count(*)::int n from item_notices where kind='held'"), 0);
    assert.equal(await count(state, "select count(*)::int n from actor_notices where mid like 'held:%'"), 0);
  });
});
