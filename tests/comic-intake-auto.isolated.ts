import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { consume, deliverReplies, type Messenger, type Update } from "../packages/core/telegram";
import { ComicIntakeWorker, type IntakeHit } from "../packages/core/comic-intake";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { control } from "../packages/core/controls";
import { Requests } from "../packages/core/requests";
import { say } from "../apps/manager/chat";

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
const rssItems = (items: string[]) =>
  `<rss version="2.0"><channel><title>Audit fixture</title>${items
    .map(
      (item) =>
        `<item><title>${item}</title><link>https://getcomics.org/other-comics/harbor-signal/</link></item>`,
    )
    .join("")}</channel></rss>`;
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

test("exact match end to end from Telegram message to one queued asset without /approve or /acquire", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets where state='needs_source'"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches where enabled"), 1);
    await deliverReplies(state, bot);
    assert.ok(sends.some((s) => /Starting download: Harbor Signal \(2026\) #1/.test(s.body)), JSON.stringify(sends));
  });
});

test("an intake question never hijacks a reply meant for another pending question", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const offer = await r.handle("telegram:42", "catalog-offer", "Download Harbor Lights");
    assert.match(offer.text, /Harbor Lights/);
    const accepted = await r.handle("telegram:42", "catalog-yes", "yes");
    assert.ok(accepted.request);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='telegram:42'"), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where request is not null"), 0);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
  });
});

test("a second conflicting offer in choose skips automatic approval and tells the user", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state, "Download Harbor Signal comic #1-5", 42, "Harbor Signal #1-5 (2026)");
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1-5 (2026)", "/other-comics/harbor-signal-a/"),
      hit("Harbor Signal #1-6 (2026)", "/other-comics/harbor-signal-b/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /Automatic approval skipped/);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 0);
    assert.equal(await count(state, "select count(*)::int n from search_alerts where request=$1 and body like '%Automatic approval skipped%'", [id]), 1);
  });
});

test("ordinary catalog comic, manga and movie still require approval", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    for (const text of [
      "Download Signal Harbor",
      "Download Paper Comet chapter 1",
      "Download Transformers 2007 movie",
    ]) {
      const offer = await r.handle("telegram:42", crypto.randomUUID(), text);
      assert.match(offer.text, /Reply yes to confirm, or cancel\./, text);
      const accepted = await r.handle("telegram:42", crypto.randomUUID(), "yes");
      assert.ok(accepted.request, text);
    }
    assert.equal(await count(state, "select count(*)::int n from requests where auto_approve"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 3);
    assert.equal(await count(state, "select count(*)::int n from searches where enabled"), 0);
  });
});

test("already installed comic says so and downloads nothing", async () => {
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query("insert into assets(title,season,unit,state) values('existing-harbor',1,1,'available')");
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from assets where title='existing-harbor'"), 1);
    assert.equal(await count(state, "select count(*)::int n from searches"), 0);
    assert.equal(await count(state, "select count(*)::int n from titles where id like 'getcomics:%'"), 0);
    assert.equal(await count(state, "select count(*)::int n from titles where id='existing-harbor'"), 1);
    await deliverReplies(state, bot);
    assert.ok(sends.some((s) => /already in your library\. Nothing to download\./.test(s.body)), JSON.stringify(sends));
  });
});

test("not-found tells once, backs off and expires after 30 days with one final message", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    const calls = { n: 0 };
    await withHttp(rssBody("Other Comic #1 (2026)"), () => new ComicIntakeWorker(state).runDue(), calls);
    assert.equal(calls.n, 1);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"), 1);
    const row = (await state.pool.query("select state,classification,last_error,next_attempt>now() future from comic_intakes")).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.classification, "none");
    assert.equal(row.last_error, "NO_MATCH");
    assert.equal(row.future, true);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await state.pool.query("delete from search_cache");
    await withHttp(rssBody("Other Comic #1 (2026)"), () => new ComicIntakeWorker(state).runDue(), calls);
    assert.equal(calls.n, 2);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"), 1);
    await state.pool.query("update comic_intakes set expires=now()-interval '1 day', next_attempt=now()+interval '1 hour'");
    await withHttp(rssBody("Other Comic #1 (2026)"), () => new ComicIntakeWorker(state).runDue(), calls);
    assert.equal(calls.n, 2);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='failed' and last_error='EXPIRED'"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:expired'"), 1);
    await withHttp(rssBody("Other Comic #1 (2026)"), () => new ComicIntakeWorker(state).runDue(), calls);
    assert.equal(calls.n, 2);
    await deliverReplies(state, bot);
    assert.equal(sends.filter((s) => /Still looking for/.test(s.body)).length, 1);
    assert.equal(sends.filter((s) => /after 30 days\. Discovery stopped\./.test(s.body)).length, 1);
  });
});

test("cancel, reject and revoke still win before and during automatic approval", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state);
    await state.tx((db) => control(db, "telegram:42", `/cancel ${id.slice(0, 8)}`));
    const { searches, jobs } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 0);
    assert.equal((await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase, "cancelled");
  });
  await withSchema(async (state) => {
    const id = await exactIntake(state);
    const { searches, jobs } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
    await searches.run(id);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 1);
    await state.tx((db) => control(db, "telegram:42", `/cancel ${id.slice(0, 8)}`));
    await searches.run(id);
    assert.equal(jobs.length, 0);
    assert.equal(await count(state, "select count(*)::int n from acquisition_steps where request=$1", [id]), 0);
  });
  await withSchema(async (state) => {
    const id = await exactIntake(state);
    const { searches } = searchFixture(state, [hit("Harbor Signal #1 (2026)")]);
    await searches.run(id);
    const key = (await state.pool.query("select key from discoveries where request=$1 and accepted", [id])).rows[0].key;
    await state.tx((db) => control(db, "telegram:42", `/revoke ${id.slice(0, 8)} ${key}`));
    assert.equal(await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]), 0);
    await searches.run(id);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 0);
    assert.equal((await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase, "review");
  });
  await withSchema(async (state) => {
    const id = await exactIntake(state, "Download Harbor Signal comic #1-5", 42, "Harbor Signal #1-5 (2026)");
    const { searches } = searchFixture(state, [
      hit("Harbor Signal #1-5 (2026)", "/other-comics/harbor-signal-a/"),
      hit("Harbor Signal #1-6 (2026)", "/other-comics/harbor-signal-b/"),
    ]);
    await searches.run(id);
    assert.equal((await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase, "review");
    const conflict = (await state.pool.query("select key from discoveries where request=$1 and release->>'name' like '%1-6%'", [id])).rows[0].key;
    await state.tx((db) => control(db, "telegram:42", `/reject ${id.slice(0, 8)} ${conflict}`));
    assert.equal(await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [id]), 0);
    await searches.run(id);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 0);
  });
});

test("replayed update, two workers and restart give one request and one message", async () => {
  await withSchema(async (state, reopen) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await state.pool.query("update offsets set pointer=0 where channel='telegram'");
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () =>
      Promise.all([
        new ComicIntakeWorker(state).runDue(),
        new ComicIntakeWorker(state).runDue(),
      ]),
    );
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets where state='needs_source'"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:exact'"), 1);
    const fresh = await reopen();
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(fresh).runDue());
    assert.equal(await count(fresh, "select count(*)::int n from requests"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where mid like 'intake:%:exact'"), 1);
    await deliverReplies(fresh, bot);
    assert.equal(sends.filter((s) => /Starting download: Harbor Signal/.test(s.body)).length, 1);
  });
});

test("choosing a number works after restart; wrong actor and out-of-range do not", async () => {
  await withSchema(async (state, reopen) => {
    const first = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, first.bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    await deliverReplies(state, first.bot);
    assert.ok(first.sends.some((s) => /1\. Harbor Signal \(2024\) #1/.test(s.body)));
    const fresh = await reopen();
    const wrong = botFor([msg(2, 99, "1")]);
    await consume(fresh, wrong.bot, new Set(["42", "99"]));
    assert.match(wrong.sends[0]!.body, /Choose a listed number or start a new search/);
    assert.equal(await count(fresh, "select count(*)::int n from requests"), 0);
    const out = botFor([msg(3, 42, "9")]);
    await consume(fresh, out.bot, new Set(["42"]));
    assert.match(out.sends[0]!.body, /Choose a listed number or start a new search/);
    assert.equal(await count(fresh, "select count(*)::int n from requests"), 0);
    assert.equal(await count(fresh, "select count(*)::int n from comic_intake_questions"), 1);
    const pick = botFor([msg(4, 42, "2")]);
    await consume(fresh, pick.bot, new Set(["42"]));
    assert.match(pick.sends[0]!.body, /Starting download: Harbor Signal \(2026\) #1/);
    assert.equal(await count(fresh, "select count(*)::int n from requests where auto_approve"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from assets where state='needs_source'"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from comic_intake_questions"), 0);
    const title = (await fresh.pool.query("select t.data from requests r join titles t on t.id=r.title")).rows[0].data;
    assert.equal(title.year, 2026);
    assert.deepEqual((await fresh.pool.query("select units from requests")).rows[0].units, [1]);
    await fresh.pool.query("update offsets set pointer=0 where channel='telegram'");
    await consume(fresh, pick.bot, new Set(["42"]));
    assert.equal(await count(fresh, "select count(*)::int n from requests"), 1);
    assert.equal(await count(fresh, "select count(*)::int n from telegram_outbox where actor='telegram:42' and mid='4'"), 1);
  });
});

test("yes confirms a single unsure choice and spaced-dash range exact match works", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1 (2026)")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1"), () => new ComicIntakeWorker(state).runDue());
    const yes = botFor([msg(2, 42, "yes")]);
    await consume(state, yes.bot, new Set(["42"]));
    assert.ok(yes.sends.some((s) => /Starting download: Harbor Signal \(2026\) #1/.test(s.body)));
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
  });
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Eden's Trail comic #1-5")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Eden's Trail #1 – 5 (2003)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    const row = (await state.pool.query("select r.units,t.data from requests r join titles t on t.id=r.title")).rows[0];
    assert.deepEqual(row.units, [1, 2, 3, 4, 5]);
    assert.equal(row.data.name, "Eden's Trail");
    assert.equal(row.data.year, 2003);
  });
});

test("each UNSURE reason asks with numbered choices and queues nothing", async () => {
  const cases: Array<{ label: string; text: string; items: string[]; expect: RegExp }> = [
    { label: "two years", text: "Download Harbor Signal comic #1", items: ["Harbor Signal #1 (2026)", "Harbor Signal #1 (2024)"], expect: /Harbor Signal \(2026\) #1/ },
    { label: "year missing", text: "Download Harbor Signal comic #1 (2026)", items: ["Harbor Signal #1"], expect: /Harbor Signal \(year unknown\) #1/ },
    { label: "coverage partial", text: "Download Harbor Signal comic #2-4", items: ["Harbor Signal #2 (2026)"], expect: /Harbor Signal \(2026\) #2/ },
    { label: "lone issue title-only", text: "Download Harbor Signal comic", items: ["Harbor Signal #1 (2026)"], expect: /Harbor Signal \(2026\) #1/ },
    { label: "several ranges", text: "Download Harbor Signal comic", items: ["Harbor Signal #1–5 (2026)", "Harbor Signal #1–3 (2026)"], expect: /#1–5/ },
    { label: "publisher possessive", text: "Download Marvel's Eden's Trail comic", items: ["Eden's Trail #1 – 5 (2003)"], expect: /Eden's Trail \(2003\) #1–5/ },
    { label: "several ranges fit", text: "Download Harbor Signal comic #2-4", items: ["Harbor Signal #2-4 (2026)", "Harbor Signal #1-4 (2026)"], expect: /#1–4/ },
  ];
  for (const c of cases) {
    await withSchema(async (state) => {
      const { bot, sends } = botFor([msg(1, 42, c.text)]);
      await consume(state, bot, new Set(["42"]));
      await withHttp(rssItems(c.items), () => new ComicIntakeWorker(state).runDue());
      assert.equal(await count(state, "select count(*)::int n from requests"), 0, c.label);
      assert.equal(await count(state, "select count(*)::int n from assets where title like 'getcomics:%'"), 0, c.label);
      assert.equal(await count(state, "select count(*)::int n from searches"), 0, c.label);
      assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ambiguous' and classification='unsure'"), 1, c.label);
      const outbox = (await state.pool.query("select body from telegram_outbox where mid like 'intake:%:choices'")).rows;
      assert.equal(outbox.length, 1, c.label);
      assert.match(outbox[0].body, /Reply with a number/, c.label);
      assert.match(outbox[0].body, c.expect, c.label);
      await deliverReplies(state, bot);
      assert.ok(sends.some((s) => s.body.includes("Reply with a number")), c.label);
    });
  }
});

test("exact match auto-approves in choose and transfers without /approve or /acquire", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    const id = await requestId(state);
    assert.ok(id);
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-a/"),
      hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-b/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (
      await state.pool.query("select phase,enabled,revision from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(row.enabled, true);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 1);
    assert.equal(await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]), 1);
    await searches.run(id);
    assert.equal(jobs.length, 1);
    assert.equal(await count(state, "select count(*)::int n from acquisition_steps where request=$1 and state='bound'", [id]), 1);
  });
});

test("local chat exact match stores notice for next message and creates one request", async () => {
  await withSchema(async (state) => {
    const first = await say(state, "Download Harbor Signal comic #1");
    assert.match(first.text, /Discovery started/);
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests where actor='local'"), 1);
    assert.equal(await count(state, "select count(*)::int n from actor_notices where actor='local' and delivered is null"), 1);
    const next = await say(state, "status");
    assert.match(next.text, /Starting download: Harbor Signal \(2026\) #1/);
    assert.equal(await count(state, "select count(*)::int n from actor_notices where actor='local' and delivered is null"), 0);
  });
});

test("local chat unsure choices survive and a number continues through exact start", async () => {
  await withSchema(async (state) => {
    await say(state, "Download Harbor Signal comic #1");
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    const shown = await say(state, "status");
    assert.match(shown.text, /1\. Harbor Signal \(2024\) #1/);
    assert.match(shown.text, /2\. Harbor Signal \(2026\) #1/);
    const chosen = await say(state, "2");
    assert.match(chosen.text, /Starting download: Harbor Signal \(2026\) #1/);
    assert.ok(chosen.request);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='local'"), 1);
    assert.equal(await count(state, "select count(*)::int n from assets where state='needs_source'"), 1);
  });
});
