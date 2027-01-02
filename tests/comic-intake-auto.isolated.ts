import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { digest, State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { consume, deliverReplies, type Messenger, type Update } from "../packages/core/telegram";
import {
  answerIntakeQuestion,
  classifyIntake,
  ComicIntakeWorker,
  intakeKey,
  parseListingName,
  recordComicIntake,
  type IntakeHit,
} from "../packages/core/comic-intake";
import { legacyNormalize, normalize } from "../packages/core/catalog";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { Discovery } from "../packages/core/discovery";
import { control } from "../packages/core/controls";
import { Requests } from "../packages/core/requests";
import { say, unseenAlerts } from "../apps/manager/chat";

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
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"),
      1,
    );
  });
});

test("two complete forms of the same work pick one without asking", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state, "Download Harbor Signal comic #1-5", 42, "Harbor Signal #1-5 (2026)");
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1-5 (2026)", "/other-comics/harbor-signal-a/"),
      hit("Harbor Signal #1-6 (2026)", "/other-comics/harbor-signal-b/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 1);
    assert.equal(await count(state, "select count(*)::int n from search_alerts where request=$1 and body like '%Automatic approval skipped%'", [id]), 0);
    await searches.run(id);
    assert.equal(jobs.length, 1);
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
    await state.pool.query(
      "update titles set data=jsonb_set(jsonb_set(data,'{ongoing}','true'),'{aliases}','[\"Signal Harbor\"]') where id=(select title from requests where id=$1)",
      [id],
    );
    const { searches } = searchFixture(state, [
      hit("Harbor Signal #1-5 (2026)", "/other-comics/harbor-signal-a/"),
      hit("Signal Harbor #1-5 (2026)", "/other-comics/harbor-signal-b/"),
    ]);
    await searches.run(id);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /Automatic approval skipped/);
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
    await deliverReplies(state, bot);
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
    { label: "several ranges fit", text: "Download Harbor Signal comic #2-4", items: ["Harbor Signal #1-4 (2026)"], expect: /#1–4/ },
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
      assert.match(outbox[0].body, /Reply 1 or/, c.label);
      assert.match(outbox[0].body, c.expect, c.label);
      await deliverReplies(state, bot);
      assert.ok(sends.some((s) => s.body.includes("Reply 1 or")), c.label);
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
    const asset = (
      await state.pool.query(
        "select a.id from assets a join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units) where r.id=$1",
        [id],
      )
    ).rows[0] as { id: string };
    const hash = "a".repeat(64);
    await state.pool.query("update assets set hash=$2 where id=$1", [asset.id, hash]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'verified',1,'{}'::jsonb)",
      [asset.id, hash],
    );
    await searches.run(id);
    assert.equal(jobs.length, 1);
    assert.equal(await count(state, "select count(*)::int n from acquisition_steps where request=$1 and state='bound'", [id]), 1);
  });
});

test("local chat exact match stores notice for next message and creates one request", async () => {
  await withSchema(async (state) => {
    const first = await say(state, "Download Harbor Signal comic #1");
    assert.match(first.text, /^Looking for "Harbor Signal" #1\. I'll start it if I find an exact match/);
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

test("yearless listing never invents the current year and asks for the year", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1"), () => new ComicIntakeWorker(state).runDue());
    await deliverReplies(state, bot);
    const pick = botFor([msg(2, 42, "1")]);
    await consume(state, pick.bot, new Set(["42"]));
    assert.match(pick.sends[0]!.body, /does not state a year/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from titles where id like 'getcomics:%'"), 0);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    const year = botFor([msg(3, 42, "2026")]);
    await consume(state, year.bot, new Set(["42"]));
    assert.match(year.sends[0]!.body, /Starting download: Harbor Signal \(2026\) #1/);
    const title = (await state.pool.query("select t.data from requests r join titles t on t.id=r.title")).rows[0].data;
    assert.equal(title.year, 2026);
  });
});

test("GetComics year ranges use the start year and keep series and issue range", () => {
  for (const name of [
    "Y – The Last Man #1 – 60 (2003-2008)",
    "Y – The Last Man #1 – 60 (2003 – 2008)",
    "Y – The Last Man #1 – 60 (2003–2008)",
  ]) {
    const p = parseListingName(hit(name));
    assert.ok(p, name);
    assert.equal(p.year, 2003, name);
    assert.equal(p.series, "Y – The Last Man", name);
    assert.equal(p.kind, "range", name);
    assert.equal(p.issueFrom, 1, name);
    assert.equal(p.issueTo, 60, name);
  }
  const x = parseListingName(hit("New X-Men #114 – 154 (2001-2004)"));
  assert.equal(x?.year, 2001);
  assert.equal(x?.series, "New X-Men");
  assert.equal(x?.issueFrom, 114);
  assert.equal(x?.issueTo, 154);
  const edition = parseListingName(hit("Y – The Last Man (2003-2008)"));
  assert.equal(edition?.year, 2003);
  assert.equal(edition?.series, "Y – The Last Man");
  assert.equal(edition?.kind, "edition");
  const exact = classifyIntake(
    [hit("Y – The Last Man #1 – 60 (2003-2008)")],
    "Y – The Last Man",
    { kind: "comic", year: 2003, issueFrom: 1, issueTo: 60 },
  );
  assert.equal(exact.kind, "exact");
  if (exact.kind === "exact") assert.equal(exact.units.length, 60);
});

test("unanswered ambiguous intake expires after 30 days with one message", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    await deliverReplies(state, bot);
    await state.pool.query("update comic_intakes set expires=now()-interval '1 day'");
    let calls = 0;
    await new ComicIntakeWorker(state).runDue(async () => {
      calls++;
      return [];
    });
    assert.equal(calls, 0);
    const row = (await state.pool.query("select state,last_error from comic_intakes")).rows[0];
    assert.equal(row.state, "failed");
    assert.equal(row.last_error, "EXPIRED");
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:expired'"), 1);
    await new ComicIntakeWorker(state).runDue(async () => {
      calls++;
      return [];
    });
    assert.equal(calls, 0);
    await deliverReplies(state, bot);
    assert.equal(sends.filter((s) => /expired after 30 days without a choice/.test(s.body)).length, 1);
  });
});

test("cancel and no end only the delivered intake question and say so", async () => {
  for (const word of ["cancel", "no"]) {
    await withSchema(async (state) => {
      const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
      await consume(state, bot, new Set(["42"]));
      await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
      await deliverReplies(state, bot);
      const stop = botFor([msg(2, 42, word)]);
      await consume(state, stop.bot, new Set(["42"]));
      assert.match(stop.sends[0]!.body, /Cancelled the comic request for "Harbor Signal"/);
      const row = (await state.pool.query("select state,classification,last_error from comic_intakes")).rows[0];
      assert.equal(row.state, "failed");
      assert.equal(row.classification, "cancelled");
      assert.equal(row.last_error, "CANCELLED");
      assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
      assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    });
  }
});

test("cancelling catalog choices keeps the pending intake question and re-asks it", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    await deliverReplies(state, bot);
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const offer = await r.handle("telegram:42", "catalog-offer", "Download Harbor Lights");
    assert.match(offer.text, /Harbor Lights/);
    const cancelled = await r.handle("telegram:42", "catalog-cancel", "cancel");
    assert.match(cancelled.text, /Selection cleared/);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"), 2);
  });
});

test("two pending intake questions are asked one at a time and bind to the delivered one", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([
      msg(1, 42, "Download Harbor Signal comic #1"),
      msg(2, 42, "Download Harbor Signal comic #2"),
    ]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(
      rssItems([
        "Harbor Signal #1 (2024)",
        "Harbor Signal #1 (2026)",
        "Harbor Signal #2 (2024)",
        "Harbor Signal #2 (2026)",
      ]),
      () => new ComicIntakeWorker(state).runDue(),
    );
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 2);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where asked_at is not null"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"), 1);
    await deliverReplies(state, bot);
    const first = botFor([msg(3, 42, "2")]);
    await consume(state, first.bot, new Set(["42"]));
    assert.ok(first.sends.some((s) => /Starting download: Harbor Signal \(2026\) #1/.test(s.body)));
    assert.ok(first.sends.some((s) => /Harbor Signal \(2026\) #2/.test(s.body)));
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"), 2);
    const second = botFor([msg(4, 42, "2")]);
    await consume(state, second.bot, new Set(["42"]));
    assert.match(second.sends[0]!.body, /Starting download: Harbor Signal \(2026\) #2/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 2);
  });
});

test("intake question arriving while catalog choices are open is held until catalog resolves", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const offer = await r.handle("telegram:42", "catalog-offer", "Download Harbor Lights");
    assert.match(offer.text, /Harbor Lights/);
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where asked_at is not null"), 0);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"), 0);
    const accepted = await r.handle("telegram:42", "catalog-yes", "yes");
    assert.ok(accepted.request);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where asked_at is not null"), 1);
    assert.equal(await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:choices%'"), 1);
  });
});

test("answers bind to the last delivered question, not an unseen one", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const unseen = await r.handle("telegram:42", "answer-before-delivery", "1");
    assert.match(unseen.text, /Choose a listed number or start a new search/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, bot);
    const seen = await r.handle("telegram:42", "answer-after-delivery", "2");
    assert.match(seen.text, /Starting download: Harbor Signal \(2026\) #1/);
  });
});

test("a delivered intake question wins over an undelivered catalog reply", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    await deliverReplies(state, bot);
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const offer = await r.handle("telegram:42", "catalog-offer", "Download Harbor Lights");
    assert.match(offer.text, /Harbor Lights/);
    await state.pool.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values('telegram:42','catalog-offer',0,$1,now())",
      [offer.text],
    );
    const answer = await r.handle("telegram:42", "answer-intake", "2");
    assert.match(answer.text, /Starting download: Harbor Signal \(2026\) #1/);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='telegram:42'"), 1);
    await state.pool.query("update telegram_outbox set state='sent',sent_at=now() where mid='catalog-offer'");
    const catalog = await r.handle("telegram:42", "answer-catalog", "yes");
    assert.ok(catalog.request);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='telegram:42'"), 2);
  });
});

test("edition match does not mark an ongoing series finished with one issue", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    const title = (await state.pool.query("select t.data from requests r join titles t on t.id=r.title")).rows[0].data;
    assert.notEqual(title.finished, true);
    assert.equal(title.released, undefined);
    assert.equal(title.year, 2026);
  });
});

test("existing catalog title with same name and year is reused", async () => {
  await withSchema(async (state) => {
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1 (2026)"), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from requests where title='existing-harbor'"), 1);
    assert.equal(await count(state, "select count(*)::int n from titles where id like 'getcomics:%'"), 0);
  });
});

test("arrived issues do not make an exact range match ask again", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1-5 (2026)")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssBody("Harbor Signal #1-5 (2026)"), () => new ComicIntakeWorker(state).runDue());
    const id = await requestId(state);
    assert.ok(id);
    await state.pool.query(
      "update assets set state='available' where title=(select title from requests where id=$1) and unit=1",
      [id],
    );
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1-5 (2026)", "/other-comics/harbor-signal/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 1);
    assert.equal(await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]), 1);
  });
});

test("partial range is not auto-approved", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state, "Download Harbor Signal comic #1-5 (2026)", 42, "Harbor Signal #1-5 (2026)");
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1-4 (2026)", "/other-comics/harbor-signal-partial/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /Automatic approval skipped/);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]), 0);
  });
});

test("after a failed first release the next exact release is checked and auto-approved", async () => {
  await withSchema(async (state) => {
    const id = await exactIntake(state);
    let attempts = 0;
    const transport: Transport = {
      async transfer() {
        attempts++;
        if (attempts === 1) throw Error("DENIED");
        return "bound";
      },
      async stop() {},
    };
    const discovery = {
      collect: async () => ({
        hits: [
          hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-a/"),
          hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-b/"),
        ],
        notes: [],
      }),
    } as unknown as ConstructorParameters<typeof Searches>[2];
    const searches = new Searches(state, transport, discovery, async () => []);
    for (let i = 0; i < 4; i++) {
      await state.pool.query("update searches set due=now() where request=$1", [id]);
      await searches.run(id);
    }
    assert.equal(attempts, 2);
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and rejected", [id]), 1);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted and not rejected", [id]),
      1,
    );
    assert.equal(await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]), 2);
  });
});

test("local and telegram intake questions stay isolated", async () => {
  await withSchema(async (state) => {
    await say(state, "Download Harbor Signal comic #1");
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await withHttp(rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]), () => new ComicIntakeWorker(state).runDue());
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where actor='local'"), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where actor='telegram:42'"), 1);
    const shown = await say(state, "status");
    assert.match(shown.text, /Which \*/);
    const chosen = await say(state, "2");
    assert.match(chosen.text, /Starting download: Harbor Signal \(2026\) #1/);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='local'"), 1);
    assert.equal(await count(state, "select count(*)::int n from requests where actor='telegram:42'"), 0);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions where actor='telegram:42'"), 1);
  });
});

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

test("natural comic requests start clear ones, ask on guesses and keep creator hints out of titles", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const ask = (actor: string, mid: string, text: string) => r.handle(actor, mid, text);
    const clear = await ask("telegram:50", "n1", "the boys comicbook");
    assert.match(clear.text, /^Looking for "the boys"\. I'll start it if I find an exact match, and ask you if I'm not sure\.$/);
    const boys = (await state.pool.query("select title_text,scope from comic_intakes where actor='telegram:50'")).rows[0];
    assert.equal(boys.title_text, "the boys");
    assert.deepEqual(boys.scope, { kind: "comic" });

    assert.match(
      (await ask("telegram:51", "n2", "download 30 days of night the comicobok")).text,
      /^Looking for "30 days of night"\. I'll start it/,
    );
    assert.equal(
      (await state.pool.query("select title_text from comic_intakes where actor='telegram:51'")).rows[0].title_text,
      "30 days of night",
    );
    assert.match(
      (await ask("telegram:52", "n3", "Add Ultimate fantastic four to the download queue, the old one")).text,
      /^Looking for "Ultimate fantastic four"\. I'll start it/,
    );
    assert.equal(
      (await state.pool.query("select title_text from comic_intakes where actor='telegram:52'")).rows[0].title_text,
      "Ultimate fantastic four",
    );
    assert.match(
      (
        await ask(
          "telegram:53",
          "n4",
          "darth vader comic book i think its from charles soule, the best regarding one",
        )
      ).text,
      /^Looking for "darth vader"\. I'll start it/,
    );
    const darth = (await state.pool.query("select title_text,scope from comic_intakes where actor='telegram:53'")).rows[0];
    assert.equal(darth.title_text, "darth vader");
    assert.equal(darth.scope.creator, "Charles Soule");
    assert.ok(!/charles|soule/i.test(darth.title_text));

    const guesses: Array<[string, string, string, string]> = [
      ["telegram:54", "marvel civil war", "marvel civil war", ""],
      ["telegram:55", "hawkeve by matt fraciton", "hawkeve", "Matt Fraciton"],
      ["telegram:56", "wolverine the origin", "wolverine the origin", ""],
      ["telegram:57", "monster by barry windsor smith", "monster", "Barry Windsor Smith"],
      ["telegram:58", "Mister Miracle John Doe comic", "Mister Miracle", "John Doe"],
    ];
    for (const [actor, text, title, creator] of guesses) {
      const question = await ask(actor, "q-" + actor, text);
      assert.match(question.text, /Reply comic, manga, movie, tv, anime or cancel\./, text);
      if (creator) assert.ok(question.text.includes(creator), question.text);
      assert.equal(
        await count(state, "select count(*)::int n from comic_intakes where actor=$1", [actor]),
        0,
        text,
      );
      const answered = await ask(actor, "a-" + actor, "comic");
      assert.match(answered.text, new RegExp(`^Looking for "${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), text);
      const row = (
        await state.pool.query("select title_text,scope from comic_intakes where actor=$1", [actor])
      ).rows[0];
      assert.equal(row.title_text, title, text);
      if (creator) assert.equal(row.scope.creator, creator, text);
      assert.equal(await count(state, "select count(*)::int n from requests"), 0, text);
    }
  });
});

test("rephrasing an already searching comic request says so instead of No reliable match", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:60";
    const first = await r.handle(actor, "r1", "Download Y: The Last Man comic #1-60");
    assert.match(first.text, /^Looking for "Y: The Last Man" #1-60\. I'll start it/);
    const again = await r.handle(actor, "r2", "Y: The Last Man comicbook #1-60");
    assert.match(again.text, /Already looking for Y: The Last Man #1-60\./);
    assert.doesNotMatch(again.text, /No reliable match/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [actor]), 1);
    assert.equal(
      (await state.pool.query("select title_text from comic_intakes where actor=$1", [actor])).rows[0].title_text,
      "Y: The Last Man",
    );
  });
});

test("pending comic lookups are listed, cancellable by title and isolated per person", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const a = "telegram:81";
    const b = "telegram:82";
    await r.handle(a, "c1", "The Boys comicbook");
    await r.handle(b, "c2", "Omega Men dc comics");
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 2);
    const plain = await r.handle(a, "c3", "cancel");
    assert.match(plain.text, /pending comic lookups/i);
    assert.match(plain.text, /The Boys/);
    assert.match(plain.text, /cancel <title>/);
    assert.doesNotMatch(plain.text, /Selection cleared/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state in ('pending','running','ambiguous')"), 2);
    const status = await r.handle(a, "c4", "status");
    assert.match(status.text, /The Boys/);
    assert.match(status.text, /cancel <title>/);
    assert.doesNotMatch(status.text, /Omega Men/);
    const cancelled = await r.handle(a, "c5", "cancel The Boys");
    assert.match(cancelled.text, /Cancelled the comic request for "The Boys"\. Nothing was downloaded\./);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1 and state='failed'", [a]), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1 and state='pending'", [b]), 1);
    const none = await r.handle(a, "c6", "cancel Omega Men");
    assert.match(none.text, /No pending comic lookup matches/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1 and state='pending'", [b]), 1);
  });
});

test("pending clarification answers bind to the right person, new requests replace questions and ordinary chat starts no lookup", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const c = "telegram:90";
    const d = "telegram:91";
    assert.match((await r.handle(c, "p1", "wolverine the origin")).text, /Reply comic/);
    assert.match((await r.handle(d, "p2", "Monster by Barry Windsor Smith")).text, /Barry Windsor Smith/);
    assert.match((await r.handle(c, "p3", "comic")).text, /^Looking for "wolverine the origin"/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [c]), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [d]), 0);
    assert.match((await r.handle(d, "p4", "cancel")).text, /Cancelled the comic request for "Monster"/);
    assert.match((await r.handle(d, "p5", "comic")).text, /No reliable match/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [d]), 0);

    const e = "telegram:92";
    assert.match((await r.handle(e, "n1", "wolverine the origin")).text, /Reply comic/);
    assert.match((await r.handle(e, "n2", "Saga comic")).text, /^Looking for "Saga"/);
    assert.match((await r.handle(e, "n3", "comic")).text, /No reliable match/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [e]), 1);
    assert.equal(
      (await state.pool.query("select title_text from comic_intakes where actor=$1", [e])).rows[0].title_text,
      "Saga",
    );

    const messages = [
      "what is new?",
      "status",
      "thanks",
      "yes",
      "2",
      "cancel",
      "never mind",
      "The Boys TV show",
      "Civil War movie",
      "Monster anime",
      "Download Paper Comet chapter 1",
      "Download Transformers 2007 movie",
      "Download Storage Wars",
      "hola",
      "gracias",
    ];
    for (const [index, text] of messages.entries()) {
      const actor = `telegram:${100 + index}`;
      await r.handle(actor, "o" + index, text);
      assert.equal(
        await count(state, "select count(*)::int n from comic_intakes where actor=$1", [actor]),
        0,
        text,
      );
      assert.equal(
        await count(state, "select count(*)::int n from requests where actor=$1", [actor]),
        0,
        text,
      );
    }
  });
});

test("manga requests use the manga lookup route, not the GetComics comic intake", async () => {
  await withSchema(async (state) => {
    const calls: string[] = [];
    const titles: Record<string, Array<{ id: string; name: string; year: number; kind: "manga"; aliases: string[]; finished: boolean; released: number }>> = {
      "blame!": [{ id: "mangabaka:blame", name: "BLAME!", year: 2018, kind: "manga", aliases: [], finished: true, released: 6 }],
    };
    const r = new Requests(state, (name) => ({
      search: async (query: string) => {
        calls.push(`${name}:${query}`);
        return (titles[query] ?? []) as never;
      },
    }), undefined, { suggest: async () => null });
    const offer = await r.handle("telegram:200", "m1", "blame! manga");
    assert.deepEqual(calls, ["manga:blame!"]);
    assert.match(offer.text, /BLAME! \(2018, manga\)/);
    assert.match(offer.text, /Reply yes to confirm, or cancel\./);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    const none = await r.handle("telegram:200", "m2", "Vinland Saga manga");
    assert.deepEqual(calls, ["manga:blame!", "manga:Vinland Saga"]);
    assert.match(none.text, /No reliable match/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
  });
});

test("pending clarification media answers run the movie, tv, anime and manga lookups with the title", async () => {
  await withSchema(async (state) => {
    const calls: string[] = [];
    const results: Record<string, Array<{ id: string; name: string; year: number; kind: string; aliases: string[]; seasons?: { released: number }[]; finished?: boolean; released?: number }>> = {
      "movie:wolverine the origin": [{ id: "test:movie-wolverine", name: "wolverine the origin", year: 2025, kind: "movie", aliases: [] }],
      "tmdb:marvel civil war": [{ id: "test:tv-civil-war", name: "marvel civil war", year: 2025, kind: "tv", aliases: [], seasons: [{ released: 3 }] }],
      "anime:monster": [{ id: "test:anime-monster", name: "monster", year: 2025, kind: "anime", aliases: [], seasons: [{ released: 3 }] }],
      "manga:wolverine the origin": [{ id: "test:manga-wolverine", name: "wolverine the origin", year: 2025, kind: "manga", aliases: [], finished: true, released: 3 }],
    };
    const r = new Requests(state, (name) => ({
      search: async (query: string) => {
        calls.push(`${name}:${query}`);
        return (results[`${name}:${query}`] ?? []) as never;
      },
    }), undefined, { suggest: async () => null });
    const ask = (actor: string, mid: string, text: string) => r.handle(actor, mid, text);

    assert.match((await ask("telegram:210", "a1", "wolverine the origin")).text, /Reply comic/);
    const movie = await ask("telegram:210", "a2", "movie");
    assert.match(movie.text, /wolverine the origin \(2025, movie\)/);
    assert.match(movie.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(movie.text, /Nothing was queued/);

    assert.match((await ask("telegram:211", "b1", "marvel civil war")).text, /Reply comic/);
    const tv = await ask("telegram:211", "b2", "tv");
    assert.match(tv.text, /marvel civil war \(2025, tv\)/);
    assert.doesNotMatch(tv.text, /Nothing was queued/);

    assert.match((await ask("telegram:212", "c1", "monster by barry windsor smith")).text, /Reply comic/);
    const anime = await ask("telegram:212", "c2", "anime");
    assert.match(anime.text, /monster \(2025, anime\)/);
    assert.doesNotMatch(anime.text, /Nothing was queued/);

    assert.match((await ask("telegram:213", "d1", "wolverine the origin")).text, /Reply comic/);
    const manga = await ask("telegram:213", "d2", "manga");
    assert.match(manga.text, /wolverine the origin \(2025, manga\)/);
    assert.doesNotMatch(manga.text, /Nothing was queued/);

    assert.deepEqual(calls.sort(), [
      "anime:monster",
      "manga:wolverine the origin",
      "movie:wolverine the origin",
      "tmdb:marvel civil war",
    ]);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
  });
});

test("probable misspelling hint appears only in the question", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, {
      suggest: async (_task, input) => (input.includes("hawkeve") ? "Hawkeye" : null),
    });
    const question = await r.handle("telegram:220", "h1", "hawkeve by matt fraciton");
    assert.match(question.text, /Hawkeye/);
    assert.match(question.text, /Matt Fraciton/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
    const started = await r.handle("telegram:220", "h2", "comic");
    assert.match(started.text, /^Looking for "hawkeve"\. I'll start it/);
    assert.equal(
      (await state.pool.query("select title_text from comic_intakes where actor='telegram:220'")).rows[0].title_text,
      "hawkeve",
    );
  });
});

const rssFeed = (items: Array<[string, string]>) =>
  `<rss version="2.0"><channel><title>Audit fixture</title>${items
    .map(([title, link]) => `<item><title>${title}</title><link>https://getcomics.org${link}</link></item>`)
    .join("")}</channel></rss>`;

test("comic answer to a publisher guess searches the cleaned title and auto-approves the run", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:70";
    assert.match((await r.handle(actor, "cw1", "marvel civil war")).text, /Reply comic/);
    assert.match((await r.handle(actor, "cw2", "comic")).text, /^Looking for "marvel civil war"/);
    const queries: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      queries.push(url.searchParams.get("s") ?? "");
      if (url.searchParams.get("s") === "Civil War" && url.searchParams.get("feed") === "rss2")
        return new Response(
          rssFeed([["Civil War #1 \u2013 7 (2006-2007)", "/marvel/civil-war-1-7/"]]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.deepEqual(queries, ["Civil War"]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /1\. Civil War \(2006\) #1\u20137 \(issues\)/);
    const answered = await r.handle(actor, "cw3", "1");
    assert.match(answered.text, /Civil War \(2006\) #1\u20137/);
    const request = (
      await state.pool.query(
        "select r.id,r.units,r.auto_approve,r.auto_approve_basis,t.data from requests r join titles t on t.id=r.title where r.actor=$1",
        [actor],
      )
    ).rows[0];
    assert.equal(request.data.name, "Civil War");
    assert.equal(request.data.year, 2006);
    assert.deepEqual(request.units, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(request.auto_approve, true);
    assert.equal(request.auto_approve_basis, "comic_exact");
    const urls: string[] = [];
    const orig2 = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.origin === "https://getcomics.org" && url.pathname === "/marvel/civil-war-1-7/" && !url.search)
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const jobs: Job[] = [];
    const transport: Transport = {
      async transfer(job) {
        jobs.push(job);
        return "bound";
      },
      async stop() {},
    };
    try {
      const searches = new Searches(state, transport, new Discovery(state), async () => []);
      await searches.run(request.id);
    } finally {
      globalThis.fetch = orig2;
    }
    assert.equal(urls.length, 1);
    assert.equal(new URL(urls[0]!).searchParams.get("s"), null);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase from searches where request=$1", [request.id])).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [request.id]), 1);
    assert.equal(await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [request.id]), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
  });
});

test("chosen run survives restart and auto-approves the chosen listing without another question", async () => {
  await withSchema(async (state, reopen) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:71";
    assert.match((await r.handle(actor, "mm1", "mister miracle tom king")).text, /Reply comic/);
    assert.match((await r.handle(actor, "mm2", "comic")).text, /^Looking for "mister miracle"/);
    const page1: Array<[string, string]> = [
      ["Mister Miracle by J. M. DeMatteis The Complete Collection (2026) (Fan-Made Omnibus)", "/dc/mm-1/"],
      ["Mister Miracle \u2013 The Source of Freedom (TPB) (2022)", "/dc/mm-2/"],
      ["Mister Miracle \u2013 The Deluxe Edition (2020)", "/dc/mm-3/"],
      ["Mister Miracle \u2013 The Great Escape (2022)", "/dc/mm-4/"],
      ["Mister Miracle \u2013 The Source of Freedom #6 (2021)", "/dc/mm-5/"],
      ["Mister Miracle \u2013 The Source of Freedom #5 (2021)", "/dc/mm-6/"],
      ["Mister Miracle \u2013 The Source of Freedom #4 (2021)", "/dc/mm-7/"],
      ["Mister Miracle \u2013 The Source of Freedom #3 (2021)", "/dc/mm-8/"],
      ["Mister Miracle \u2013 The Source of Freedom #2 (2021)", "/dc/mm-9/"],
      ["Mister Miracle \u2013 The Source of Freedom #1 (2021)", "/dc/mm-10/"],
    ];
    const page2: Array<[string, string]> = [
      ["Mister Miracle Vol. 1 \u2013 4 + Special (1971-2018)", "/dc/mm-11/"],
      ["Mister Miracle #1 \u2013 25 (1971-1978)", "/dc/mm-12/"],
      ["Mister Miracle Special #1 (1987)", "/dc/mm-13/"],
      ["Mister Miracle Vol. 2 #1 \u2013 28 (1988-1991)", "/dc/mm-14/"],
      ["Mister Miracle Vol. 3 #1 \u2013 7 (1996)", "/dc/mm-15/"],
      ["Mister Miracle Vol. 4 #1 \u2013 12 (2017-2018)", "/dc/mm-vol4/"],
      ["Mister Miracle #12 (2018)", "/dc/mm-16/"],
      ["Mister Miracle #11 (2018)", "/dc/mm-17/"],
      ["Mister Miracle #10 (2018)", "/dc/mm-18/"],
      ["Mister Miracle #9 (2018)", "/dc/mm-19/"],
      ["Mister Miracle #8 (2018)", "/dc/mm-20/"],
      ["Mister Miracle by Jack Kirby (2017)", "/dc/mm-21/"],
    ];
    const page3: Array<[string, string]> = [
      ["Mister Miracle #7 (2018)", "/dc/mm-22/"],
      ["Mister Miracle Director\u2019s Cut #1 (2018)", "/dc/mm-23/"],
      ["Mister Miracle #6 (2018)", "/dc/mm-24/"],
      ["Mister Miracle #5 (2017)", "/dc/mm-25/"],
      ["Mister Miracle #4 (2017)", "/dc/mm-26/"],
      ["Mister Miracle #3 (2017)", "/dc/mm-27/"],
      ["Mister Miracle #2 (2017)", "/dc/mm-28/"],
      ["Mister Miracle #1 Extended Preview (2017)", "/dc/mm-29/"],
      ["Mister Miracle #1 (2017)", "/dc/mm-30/"],
    ];
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.searchParams.get("s") !== "mister miracle" || url.searchParams.get("feed") !== "rss2")
        throw Error("UNEXPECTED_HTTP " + url.href);
      const page = Number(url.searchParams.get("paged") ?? "1");
      const rows = page === 1 ? page1 : page === 2 ? page2 : page === 3 ? page3 : [];
      return new Response(rssFeed(rows), { headers: { "content-type": "application/rss+xml" } });
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.ok(urls.length <= 8, String(urls.length));
    assert.ok(urls.some((u) => new URL(u).searchParams.get("paged") === "2"));
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query("select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'", [actor])
    ).rows[0].body as string;
    const lines = question.split("\n");
    assert.ok(
      lines.some((line) => /1\. Mister Miracle \(2017\) #1\u201312 \(Vol\. 4 issues\)/.test(line)),
      question,
    );
    assert.equal(new Set(lines.filter((line) => /^\d+\./.test(line))).size, lines.filter((line) => /^\d+\./.test(line)).length);
    const answered = await r.handle(actor, "mm3", "1");
    assert.match(answered.text, /Mister Miracle \(2017\) #1\u201312/);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
    const fresh = await reopen();
    const request = (
      await fresh.pool.query(
        "select r.id,r.units,r.auto_approve,t.data from requests r join titles t on t.id=r.title where r.actor=$1",
        [actor],
      )
    ).rows[0];
    assert.equal(request.data.name, "Mister Miracle");
    assert.equal(request.data.year, 2017);
    assert.deepEqual(request.units, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(request.auto_approve, true);
    const chosen = (
      await fresh.pool.query(
        "select l.name,l.chosen from comic_intake_listings l join comic_intakes i on i.id=l.intake_id where i.request=$1",
        [request.id],
      )
    ).rows;
    assert.equal(chosen.length, 1);
    assert.equal(chosen[0].name, "Mister Miracle Vol. 4 #1 \u2013 12 (2017-2018)");
    assert.equal(chosen[0].chosen, true);
    const searchUrls: string[] = [];
    const orig2 = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      searchUrls.push(url.href);
      if (url.origin === "https://getcomics.org" && url.pathname === "/dc/mm-vol4/" && !url.search)
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const jobs: Job[] = [];
    const transport: Transport = {
      async transfer(job) {
        jobs.push(job);
        return "bound";
      },
      async stop() {},
    };
    try {
      const searches = new Searches(fresh, transport, new Discovery(fresh), async () => []);
      await searches.run(request.id);
    } finally {
      globalThis.fetch = orig2;
    }
    assert.ok(searchUrls.every((u) => new URL(u).searchParams.get("s") === null), JSON.stringify(searchUrls));
    assert.equal(jobs.length, 0);
    assert.equal(
      (await fresh.pool.query("select phase from searches where request=$1", [request.id])).rows[0].phase,
      "transferring",
    );
    assert.equal(
      await count(fresh, "select count(*)::int n from discoveries where request=$1 and accepted", [request.id]),
      1,
    );
    assert.equal(await count(fresh, "select count(*)::int n from comic_intake_questions"), 0);
  });
});

test("manga lookup miss offers comic search and cancel leaves no intake", async () => {
  await withSchema(async (state) => {
    const provider = () => ({ search: async () => [] });
    const r = new Requests(state, provider, undefined, { suggest: async () => null });
    const actor = "telegram:72";
    const miss = await r.handle(actor, "sn1", "wolverine snikt the japanese manga");
    assert.match(miss.text, /No reliable match in manga for "wolverine snikt"/);
    assert.match(miss.text, /Reply comic to search comics for it, or cancel\./);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
    const started = await r.handle(actor, "sn2", "comic");
    assert.match(started.text, /^Looking for "wolverine snikt"/);
    const row = (await state.pool.query("select title_text,scope from comic_intakes where actor=$1", [actor])).rows[0];
    assert.equal(row.title_text, "wolverine snikt");
    assert.deepEqual(row.scope, { kind: "comic", language: "japanese" });
    const queries: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      queries.push(url.searchParams.get("s") ?? "");
      if (url.searchParams.get("s")?.toLowerCase() === "wolverine snikt" && url.searchParams.get("feed") === "rss2")
        return new Response(
          rssFeed([["Wolverine \u2013 Snikt! #1 \u2013 5 (2003)", "/marvel/wolverine-snikt-1-5-2003/"]]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.deepEqual(queries, ["wolverine snikt"]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /1\. Wolverine \u2013 Snikt! \(2003\) #1\u20135 \(issues\)/);
    assert.match(question, /could not confirm the language \(japanese\)/i);
    const answered = await r.handle(actor, "sn5", "1");
    assert.match(answered.text, /Wolverine \u2013 Snikt! \(2003\) #1\u20135/);
    const request = (
      await state.pool.query(
        "select r.units,r.auto_approve,t.data from requests r join titles t on t.id=r.title where r.actor=$1",
        [actor],
      )
    ).rows[0];
    assert.equal(request.data.name, "Wolverine \u2013 Snikt!");
    assert.equal(request.data.year, 2003);
    assert.deepEqual(request.units, [1, 2, 3, 4, 5]);
    assert.equal(request.auto_approve, true);
    const other = "telegram:73";
    assert.match((await r.handle(other, "sn3", "wolverine snikt the japanese manga")).text, /Reply comic/);
    assert.match((await r.handle(other, "sn4", "cancel")).text, /Cancelled the comic request for "wolverine snikt"/);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where actor=$1", [other]), 0);
  });
});

test("ambiguous intake questions can be cancelled by title before delivery", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:74";
    assert.match((await r.handle(actor, "tb1", "the boys comicbook")).text, /^Looking for "the boys"/);
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("The Boys #1 \u2013 72 + Omnibus + TPBs (2006-2021)", "/other-comics/the-boys/"),
    ]);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"), 1);
    const cancelled = await r.handle(actor, "tb2", "cancel The Boys");
    assert.match(cancelled.text, /Cancelled the comic request for "the boys"\. Nothing was downloaded\./);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='failed' and classification='cancelled'"), 1);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
});

test("publisher-prefixed natural request reaches page four of its title search within the budget", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:75";
    assert.match((await r.handle(actor, "nx1", "marvel nyx the first appearance of x23")).text, /Reply comic/);
    assert.match((await r.handle(actor, "nx2", "comic")).text, /^Looking for "marvel nyx"/);
    const fillerItems: Array<[string, string]> = Array.from({ length: 10 }, (_, i) => [
      `Filler ${i} #1 (2020)`,
      `/other-comics/filler-${i}/`,
    ]);
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      const q = (url.searchParams.get("s") ?? "").toLowerCase();
      const feed = url.searchParams.get("feed") === "rss2";
      if (q === "marvel nyx") {
        if (feed)
          return new Response(rssFeed([]), { headers: { "content-type": "application/rss+xml" } });
        return new Response('<html><body><nav class="pagination-noresults"></nav></body></html>', {
          headers: { "content-type": "text/html" },
        });
      }
      if (q === "nyx" && feed) {
        const page = Number(url.searchParams.get("paged") ?? "1");
        const rows = page === 4 ? [["NYX #1 \u2013 7 (2003-2005)", "/marvel/nyx-1-7/"]] : fillerItems;
        return new Response(rssFeed(rows as Array<[string, string]>), {
          headers: { "content-type": "application/rss+xml" },
        });
      }
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.ok(urls.length <= 8, String(urls.length));
    assert.ok(urls.some((u) => new URL(u).searchParams.get("paged") === "4"));
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /1\. NYX \(2003\) #1\u20137 \(issues\)/);
    assert.match(question, /Reply 1 or/);
    const answered = await r.handle(actor, "nx3", "1");
    assert.match(answered.text, /NYX \(2003\) #1\u20137/);
    const request = (
      await state.pool.query(
        "select r.units,r.auto_approve,t.data from requests r join titles t on t.id=r.title where r.actor=$1",
        [actor],
      )
    ).rows[0];
    assert.equal(request.data.name, "NYX");
    assert.equal(request.data.year, 2003);
    assert.deepEqual(request.units, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(request.auto_approve, true);
  });
});

test("release candidate migrations stay ordered and re-apply safely", async () => {
  await withSchema(async (state) => {
    const files = (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort();
    const order = ["0128_web_chat.sql", "0130_import_moves.sql", "0131_comic_finding.sql"];
    const indexes = order.map((name) => files.indexOf(name));
    assert.ok(indexes.every((index) => index >= 0), JSON.stringify(indexes));
    assert.ok(indexes[0]! < indexes[1]! && indexes[1]! < indexes[2]!, JSON.stringify(indexes));
    for (const name of order) {
      const sql = await readFile("migrations/" + name, "utf8");
      await state.pool.query(sql);
      await state.pool.query(sql);
    }
    const columns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=current_schema() and table_name='comic_intake_listings' order by column_name",
      )
    ).rows.map((row: { column_name: string }) => row.column_name);
    assert.ok(columns.includes("chosen"));
    assert.equal(
      await count(state, "select count(*)::int n from information_schema.tables where table_schema=current_schema() and table_name='import_moves'"),
      1,
    );
  });
});

test("unconfirmed creator keeps a single run as a question and says what was not confirmed", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:80";
    assert.match((await r.handle(actor, "mm1", "mister miracle tom king")).text, /Reply comic/);
    assert.match((await r.handle(actor, "mm2", "comic")).text, /^Looking for "mister miracle"/);
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (
        url.searchParams.get("s")?.toLowerCase() === "mister miracle" &&
        url.searchParams.get("feed") === "rss2"
      )
        return new Response(
          rssFeed([["Mister Miracle Vol. 2 #1 \u2013 28 (1988-1991)", "/dc/mm-vol2/"]]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /Mister Miracle \(1988\) #1\u201328/);
    assert.match(question, /could not confirm the creator \(Tom King\)/i);
  });
});

test("budget-truncated title results ask instead of starting one visible run", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:81";
    assert.match((await r.handle(actor, "hs1", "Download Harbor Signal comic #1-5")).text, /^Looking for "Harbor Signal" #1-5/);
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      const page = Number(url.searchParams.get("paged") ?? "1");
      if (
        url.searchParams.get("s")?.toLowerCase() === "harbor signal" &&
        url.searchParams.get("feed") === "rss2"
      ) {
        const rows: Array<[string, string]> = [
          [
            page === 1 ? "Harbor Signal #1 \u2013 5 (2026)" : `Harbor Signal Filler ${page} #1 (2020)`,
            `/other-comics/hs-${page}/`,
          ],
          ...Array.from({ length: 9 }, (_, i) => [
            `Filler ${page}-${i} #1 (2020)`,
            `/other-comics/filler-${page}-${i}/`,
          ]) as Array<[string, string]>,
        ];
        return new Response(rssFeed(rows), {
          headers: { "content-type": "application/rss+xml" },
        });
      }
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.ok(urls.length <= 8, String(urls.length));
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /Harbor Signal \(2026\) #1\u20135/);
    assert.match(question, /incomplete within the lookup budget/i);
  });
});

test("chosen listing with one issue already available approves only the missing issue", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1-2")]);
    await consume(state, bot, new Set(["42"]));
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "existing-harbor",
      { id: "existing-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    await state.pool.query(
      "insert into assets(title,season,unit,state) values('existing-harbor',1,1,'available')",
    );
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #1 \u2013 2 (2024)", "/other-comics/harbor-signal-2024/"),
      hit("Harbor Signal #1 \u2013 2 (2026)", "/other-comics/harbor-signal-2026/"),
    ]);
    await deliverReplies(state, bot);
    const pick = botFor([msg(2, 42, "1")]);
    await consume(state, pick.bot, new Set(["42"]));
    assert.match(pick.sends[0]!.body, /Harbor Signal \(2026\) #1\u20132/);
    const id = await requestId(state);
    assert.ok(id);
    const { searches, jobs } = searchFixture(state, [
      hit("Harbor Signal #1 \u2013 2 (2026)", "/other-comics/harbor-signal-2026/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "transferring");
    assert.doesNotMatch(row.summary, /does not match the chosen listing|Automatic approval skipped/);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      1,
    );
    assert.equal(
      await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [id]),
      1,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from acquisition_steps a join assets x on x.id=a.asset where a.request=$1 and x.unit=1",
        [id],
      ),
      0,
    );
    const assets = (
      await state.pool.query(
        "select x.unit,x.state from assets x join requests r on r.title=x.title and r.season=x.season and x.unit=any(r.units) where r.id=$1 order by x.unit",
        [id],
      )
    ).rows;
    assert.deepEqual(assets, [
      { unit: 1, state: "available" },
      { unit: 2, state: "needs_source" },
    ]);
  });
});

test("volume choices stay distinct and the chosen volume is compared at approval", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Batman comic #1-5 (2011)")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Batman Vol. 2 #1 \u2013 5 (2011)", "/dc/batman-vol2/"),
      hit("Batman Vol. 3 #1 \u2013 5 (2011)", "/dc/batman-vol3/"),
    ]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await deliverReplies(state, bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor='telegram:42' and mid like 'intake:%:choices'",
      )
    ).rows[0].body as string;
    assert.match(question, /1\. Batman \(2011\) #1\u20135 \(Vol\. 2 issues\)/);
    assert.match(question, /2\. Batman \(2011\) #1\u20135 \(Vol\. 3 issues\)/);
    const pick = botFor([msg(2, 42, "1")]);
    await consume(state, pick.bot, new Set(["42"]));
    assert.match(pick.sends[0]!.body, /Batman \(2011\) #1\u20135/);
    const id = await requestId(state);
    assert.ok(id);
    const chosen = (
      await state.pool.query(
        "select l.name,l.format from comic_intake_listings l join comic_intakes i on i.id=l.intake_id where i.request=$1",
        [id],
      )
    ).rows;
    assert.equal(chosen.length, 1);
    assert.equal(chosen[0].name, "Batman Vol. 2 #1 \u2013 5 (2011)");
    assert.match(chosen[0].format, /Vol\. 2/);
    const { searches, jobs } = searchFixture(state, [
      hit("Batman Vol. 3 #1 \u2013 5 (2011)", "/dc/batman-vol3/"),
    ]);
    await searches.run(id);
    assert.equal(jobs.length, 0);
    const row = (await state.pool.query("select phase,summary from searches where request=$1", [id])).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /does not match the chosen listing/);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      0,
    );
  });
});

test("an old numbered answer cannot reopen a cancelled request and #1-60 is accepted for #1-3", async () => {
  await withSchema(async (state) => {
    const seedQuestion = async (
      titleId: string,
      phase: string,
      choiceName: string,
      issueFrom: number,
      issueTo: number,
    ) => {
      await state.pool.query("insert into titles(id,data) values($1,$2::jsonb)", [
        titleId,
        JSON.stringify({
          id: titleId,
          name: "Y: The Last Man",
          year: 2002,
          kind: "comic",
          aliases: [],
          finished: true,
          released: 60,
        }),
      ]);
      const request = (
        await state.pool.query(
          "insert into requests(actor,title,season,units) values('local',$1,1,array[1,2,3]) returning id",
          [titleId],
        )
      ).rows[0].id as string;
      await state.pool.query(
        "insert into assets(title,season,unit,state) select $1,1,n,'needs_source' from unnest(array[1,2,3]) n",
        [titleId],
      );
      await state.pool.query(
        "insert into searches(request,enabled,phase,revision,summary) values($1,true,$2,1,'seed')",
        [request, phase],
      );
      const intakeId = (
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,last_error,request,attempts,next_attempt,expires) values('local','Y: The Last Man','ythelastman','{\"kind\":\"comic\",\"year\":2002}'::jsonb,$1,'ambiguous','unsure','choice',$2,2,now(),now()+interval '30 days') returning id",
          ["scope-" + titleId, request],
        )
      ).rows[0].id as number;
      await state.pool.query(
        "insert into comic_intake_choices(intake_id,idx,provider,name,series,year,ref,kind,issue_from,issue_to) values($1,1,'getcomics',$2,'Y - The Last Man',2003,'/other-comics/y-the-last-man/', 'range',$3,$4)",
        [intakeId, choiceName, issueFrom, issueTo],
      );
      const mid = "intake:" + intakeId + ":choices";
      await state.pool.query(
        "insert into comic_intake_questions(intake_id,actor,created,asked_at,ask_count,mid) values($1,'local',now(),now(),1,$2)",
        [intakeId, mid],
      );
      await state.pool.query(
        "insert into actor_notices(actor,mid,body,delivered) values('local',$1,'question',now())",
        [mid],
      );
      return request;
    };
    const cancelled = await seedQuestion(
      "comic:y-answer-cancelled",
      "cancelled",
      "Y – The Last Man #1 – 60 + TPB Vol. 1 – 10 + Extras (2003-2008)",
      1,
      60,
    );
    await state.tx((db) => answerIntakeQuestion(db, "local", "1"));
    const cancelledRow = (
      await state.pool.query("select phase,revision from searches where request=$1", [cancelled])
    ).rows[0];
    assert.equal(cancelledRow.phase, "cancelled");
    assert.equal(Number(cancelledRow.revision), 1);

    const open = await seedQuestion(
      "comic:y-answer-open",
      "searching",
      "Y – The Last Man #1 – 60 + TPB Vol. 1 – 10 + Extras (2003-2008)",
      1,
      60,
    );
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       select $1,title,season,'getcomics','/old/','Y #1','BAD_METADATA','wrong issue'
       from requests where id=$1`,
      [open],
    );
    const answered = await state.tx((db) => answerIntakeQuestion(db, "local", "1"));
    assert.match(answered?.text ?? "", /Using Y/);
    assert.equal(
      await count(state, "select count(*)::int n from content_rejections where request=$1", [open]),
      0,
    );
    assert.equal(
      await count(state, "select count(*)::int n from requests where id=$1 and auto_approve", [open]),
      1,
    );
    const { searches, jobs } = searchFixture(state, [
      hit(
        "Y – The Last Man #1 – 60 + TPB Vol. 1 – 10 + Extras (2003-2008)",
        "/other-comics/y-the-last-man/",
      ),
    ]);
    await searches.run(open);
    assert.equal(jobs.length, 0);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [open])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [open]),
      1,
    );
    assert.doesNotMatch(row.summary, /Automatic approval skipped|does not match the chosen listing/);
  });
});

test("obvious primary TPB auto-selects, records the chosen listing and auto-approves search in either hit order", async () => {
  const dash = "\u2013";
  const primary = hit(
    `Wolverine ${dash} Weapon X (TPB) (2007)`,
    "/marvel/wolverine-weapon-x-tpb-2007/",
  );
  const numbered = hit(
    `Wolverine ${dash} Weapon X Vol. 1 ${dash} 3 (TPB) (2010-2011)`,
    "/marvel/wolverine-weapon-x-vol-1-3/",
  );
  for (const order of [
    [primary, numbered],
    [numbered, primary],
  ]) {
    await withSchema(async (state) => {
      const r = new Requests(state, undefined, undefined, { suggest: async () => null });
      const actor = "telegram:82";
      assert.match(
        (await r.handle(actor, "wx1", "Download Wolverine Weapon X comic #72-84 (1991)")).text,
        /^Looking for "Wolverine Weapon X"/,
      );
      const hits = order.map((entry) => ({ ...entry }));
      await new ComicIntakeWorker(state).runDue(async () => hits);
      assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
      assert.equal(
        await count(state, "select count(*)::int n from telegram_outbox where actor=$1 and mid like 'intake:%:choices%'", [
          actor,
        ]),
        0,
      );
      const intake = (
        await state.pool.query(
          "select id,state,classification,request from comic_intakes where actor=$1",
          [actor],
        )
      ).rows[0];
      assert.equal(intake.state, "ready");
      assert.equal(intake.classification, "exact");
      assert.ok(intake.request);
      const chosen = (
        await state.pool.query(
          "select name,series,year,kind,format,chosen from comic_intake_listings where intake_id=$1",
          [intake.id],
        )
      ).rows;
      assert.equal(chosen.length, 1);
      assert.equal(chosen[0].name, `Wolverine ${dash} Weapon X (TPB) (2007)`);
      assert.equal(chosen[0].year, 2007);
      assert.equal(chosen[0].format, "TPB");
      assert.equal(chosen[0].chosen, true);
      const request = (
        await state.pool.query("select id,auto_approve,comic_intake from requests where id=$1", [
          intake.request,
        ])
      ).rows[0];
      assert.equal(request.auto_approve, true);
      assert.equal(Number(request.comic_intake), Number(intake.id));
      const { searches, jobs } = searchFixture(state, [primary]);
      await searches.run(request.id);
      assert.equal(jobs.length, 0);
      const row = (
        await state.pool.query("select phase,summary from searches where request=$1", [request.id])
      ).rows[0];
      assert.equal(row.phase, "transferring");
      assert.match(row.summary, /chosen comic listing/i);
      assert.doesNotMatch(row.summary, /Automatic approval skipped|does not match the chosen listing/);
      assert.equal(
        await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [
          request.id,
        ]),
        1,
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'",
          [request.id],
        ),
        1,
      );
    });
  }
});

test("ambiguous collected-edition run intake still asks instead of auto-starting", async () => {
  const dash = "\u2013";
  const scenarios: Array<{ label: string; hits: IntakeHit[] }> = [
    {
      label: "numbered editions only",
      hits: [
        hit(
          `Wolverine ${dash} Weapon X Vol. 1 ${dash} 3 (TPB) (2010-2011)`,
          "/marvel/wolverine-weapon-x-vol-1-3/",
        ),
      ],
    },
    {
      label: "two plain collected editions compete",
      hits: [
        hit(`Wolverine ${dash} Weapon X (TPB) (2007)`, "/marvel/wolverine-weapon-x-tpb-2007/"),
        hit(`Wolverine ${dash} Weapon X (Hardcover) (2011)`, "/marvel/wolverine-weapon-x-hc/"),
      ],
    },
    {
      label: "only edition predates the requested year",
      hits: [hit(`Wolverine ${dash} Weapon X (TPB) (1988)`, "/marvel/wolverine-weapon-x-tpb-1988/")],
    },
    {
      label: "competing issue run present",
      hits: [
        hit(`Wolverine ${dash} Weapon X (TPB) (2007)`, "/marvel/wolverine-weapon-x-tpb-2007/"),
        hit("Wolverine Weapon X #1 \u2013 12 (2010)", "/marvel/wolverine-weapon-x-1-12/"),
      ],
    },
  ];
  for (const scenario of scenarios) {
    await withSchema(async (state) => {
      const r = new Requests(state, undefined, undefined, { suggest: async () => null });
      const actor = "telegram:83";
      assert.match(
        (await r.handle(actor, "wxn1", "Download Wolverine Weapon X comic #72-84 (1991)")).text,
        /^Looking for "Wolverine Weapon X"/,
        scenario.label,
      );
      await new ComicIntakeWorker(state).runDue(async () => scenario.hits);
      assert.equal(await count(state, "select count(*)::int n from requests"), 0, scenario.label);
      assert.equal(
        await count(state, "select count(*)::int n from comic_intakes where state='ambiguous' and classification='unsure'"),
        1,
        scenario.label,
      );
      assert.equal(
        await count(state, "select count(*)::int n from comic_intake_questions where asked_at is not null"),
        1,
        scenario.label,
      );
    });
  }
});

test("primary TPB lookup pages for a competing plain edition instead of early-exiting", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:84";
    assert.match(
      (await r.handle(actor, "wxp1", "Download Wolverine Weapon X comic #72-84 (1991)")).text,
      /^Looking for "Wolverine Weapon X"/,
    );
    const page1: Array<[string, string]> = [
      ["Wolverine \u2013 Weapon X (TPB) (2007)", "/marvel/wolverine-weapon-x-tpb-2007/"],
      ["Wolverine \u2013 Weapon X Vol. 1 \u2013 3 (TPB) (2010-2011)", "/marvel/wolverine-weapon-x-vol-1-3/"],
      ...Array.from({ length: 8 }, (_, i): [string, string] => [
        `Other Comic ${i} #1 (2020)`,
        `/other-comics/other-${i}/`,
      ]),
    ];
    const pages: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      const feed = url.searchParams.get("feed") === "rss2";
      const q = (url.searchParams.get("s") ?? "").toLowerCase();
      pages.push(`${q}|${feed}|${url.searchParams.get("paged") ?? "1"}`);
      if (!feed)
        return new Response("<html><body></body></html>", {
          headers: { "content-type": "text/html" },
        });
      if (q === "wolverine weapon x") {
        const page = Number(url.searchParams.get("paged") ?? "1");
        const items: Array<[string, string]> =
          page === 1
            ? page1
            : page === 2
              ? [["Wolverine \u2013 Weapon X (Hardcover) (2011)", "/marvel/wolverine-weapon-x-hc/"]]
              : [];
        return new Response(rssFeed(items), {
          headers: { "content-type": "application/rss+xml" },
        });
      }
      return new Response(
        rssFeed([["Other Comic 99 #1 (2020)", "/other-comics/other-99/"]]),
        {
          headers: { "content-type": "application/rss+xml" },
        },
      );
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.ok(pages.includes("wolverine weapon x|true|2"), JSON.stringify(pages));
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intakes where state='ambiguous' and classification='unsure'"),
      1,
    );
    assert.equal(
      await count(state, "select count(*)::int n from comic_intake_listings"),
      0,
    );
    assert.equal(
      await count(state, "select count(*)::int n from comic_intake_questions where asked_at is not null"),
      1,
    );
  });
});

test("chosen TPB auto-approval keeps a year supplied only as hit metadata", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:85";
    assert.match(
      (await r.handle(actor, "wxm1", "Download Wolverine Weapon X comic #72-84 (1991)")).text,
      /^Looking for "Wolverine Weapon X"/,
    );
    const named = hit(
      "Wolverine \u2013 Weapon X (TPB)",
      "/marvel/wolverine-weapon-x-tpb/",
    );
    await new ComicIntakeWorker(state).runDue(async () => [{ ...named, year: 2007 }]);
    const intake = (
      await state.pool.query(
        "select id,state,classification,request from comic_intakes where actor=$1",
        [actor],
      )
    ).rows[0];
    assert.equal(intake.state, "ready");
    assert.equal(intake.classification, "exact");
    assert.ok(intake.request);
    const stored = (
      await state.pool.query(
        "select name,year,chosen from comic_intake_listings where intake_id=$1",
        [intake.id],
      )
    ).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, "Wolverine \u2013 Weapon X (TPB)");
    assert.equal(stored[0].year, 2007);
    assert.equal(stored[0].chosen, true);
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (
        url.origin === "https://getcomics.org" &&
        url.pathname === "/marvel/wolverine-weapon-x-tpb/" &&
        !url.search
      )
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const jobs: Job[] = [];
    try {
      const searches = new Searches(
        state,
        {
          async transfer(job) {
            jobs.push(job);
            return "bound";
          },
          async stop() {},
        },
        new Discovery(state),
        async () => [],
      );
      await searches.run(intake.request);
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(jobs.length, 0);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [intake.request])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.match(row.summary, /chosen comic listing/);
    assert.doesNotMatch(row.summary, /does not match the chosen listing|Automatic approval skipped/);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [
        intake.request,
      ]),
      1,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'",
        [intake.request],
      ),
      1,
    );
  });
});

test("Darth Vader and The Boys extras bundles are top primary choices", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const vaderActor = "telegram:91";
    const boysActor = "telegram:92";
    assert.match(
      (await r.handle(vaderActor, "dv1", "Download Darth Vader comic (2017) #1-25")).text,
      /^Looking for "Darth Vader"/,
    );
    assert.match(
      (await r.handle(boysActor, "tb1", "Download The Boys comic (2006) #1-72")).text,
      /^Looking for "The Boys"/,
    );
    await new ComicIntakeWorker(state).runDue(async (_id, title) =>
      /boys/i.test(title)
        ? [
            hit("The Boys Omnibus (2019)", "/other-comics/the-boys-omnibus/"),
            hit("The Boys #1 \u2013 72 + Omnibus + TPBs (2006-2021)", "/other-comics/the-boys-1-72/"),
            hit("The Boys Omnibus Vol. 1 (2008)", "/other-comics/the-boys-omnibus-1/"),
          ]
        : [
            hit(
              "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)",
              "/other-comics/darth-vader-1-25/",
            ),
          ],
    );
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    const vader = (
      await state.pool.query(
        "select i.state,i.classification,i.last_error,c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intakes i join comic_intake_choices c on c.intake_id=i.id where i.actor=$1 order by c.idx",
        [vaderActor],
      )
    ).rows[0];
    assert.equal(vader.state, "ambiguous");
    assert.equal(vader.classification, "unsure");
    assert.match(vader.last_error, /extras/);
    assert.equal(vader.idx, 1);
    assert.equal(vader.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
    assert.equal(vader.issue_from, 1);
    assert.equal(vader.issue_to, 25);
    assert.match(vader.format, /TPB/);
    const boys = (
      await state.pool.query(
        "select c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intake_choices c join comic_intakes i on i.id=c.intake_id where i.actor=$1 order by c.idx",
        [boysActor],
      )
    ).rows as Array<{
      idx: number;
      name: string;
      format: string | null;
      issue_from: number | null;
      issue_to: number | null;
    }>;
    assert.equal(boys[0]?.idx, 1);
    assert.equal(boys[0]?.name, "The Boys #1 \u2013 72 + Omnibus + TPBs (2006-2021)");
    assert.equal(boys[0]?.issue_from, 1);
    assert.equal(boys[0]?.issue_to, 72);
    assert.match(boys[0]?.format ?? "", /Omnibus/);
    assert.match(boys[0]?.format ?? "", /TPB/);
    assert.ok(boys.slice(1).every((c) => /Omnibus/i.test(c.format ?? "")));
    const boysRow = (
      await state.pool.query("select state,classification,last_error from comic_intakes where actor=$1", [
        boysActor,
      ])
    ).rows[0];
    assert.equal(boysRow.state, "ambiguous");
    assert.equal(boysRow.classification, "unsure");
    assert.match(boysRow.last_error, /extras/);
    await deliverReplies(state, botFor([]).bot);
    const vaderBody = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [vaderActor],
      )
    ).rows[0].body as string;
    assert.match(vaderBody, /Darth Vader \(2017\) #1\u201325 \(Vol\. 2 issues \+ TPB\)/);
    const boysBody = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [boysActor],
      )
    ).rows[0].body as string;
    assert.match(boysBody, /The Boys \(2006\) #1\u201372 \(issues \+ Omnibus \+ TPB\)/);
    assert.doesNotMatch(vaderBody + boysBody, /No match found yet|Still looking/);
  });
});

test("requested-year bundle is the top question choice over a wrong-year run", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:97";
    assert.match(
      (await r.handle(actor, "dv5", "Download Darth Vader comic (2017) #1-25")).text,
      /^Looking for "Darth Vader"/,
    );
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Darth Vader #1 \u2013 25 (2015-2016)", "/other-comics/darth-vader-2015/"),
      hit(
        "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)",
        "/other-comics/darth-vader-2017/",
      ),
    ]);
    const choices = (
      await state.pool.query(
        "select c.idx,c.year,c.name,c.format from comic_intake_choices c join comic_intakes i on i.id=c.intake_id where i.actor=$1 order by c.idx",
        [actor],
      )
    ).rows as Array<{ idx: number; year: number; name: string; format: string | null }>;
    assert.equal(choices[0]?.idx, 1);
    assert.equal(choices[0]?.year, 2017);
    assert.equal(choices[0]?.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
    assert.match(choices[0]?.format ?? "", /TPB/);
    await deliverReplies(state, botFor([]).bot);
    const question = (
      await state.pool.query(
        "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
        [actor],
      )
    ).rows[0].body as string;
    assert.match(question, /1\. Darth Vader \(2017\) #1\u201325 \(Vol\. 2 issues \+ TPB\)/);
  });
});

test("BUDGET keeps pending intake budget state and classifies after reset", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const vaderActor = "telegram:93";
    const boysActor = "telegram:94";
    await r.handle(vaderActor, "dv2", "Download Darth Vader comic (2017) #1-25");
    await r.handle(boysActor, "tb2", "Download The Boys comic (2006) #1-72");
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values('getcomics',current_date,90) on conflict(provider,day) do update set used=90",
    );
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      throw Error("UNEXPECTED_HTTP");
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(calls, 0);
    const rows = (
      await state.pool.query(
        "select state,classification,last_error,attempts,next_attempt>now() future from comic_intakes order by actor",
      )
    ).rows as Array<{
      state: string;
      classification: string | null;
      last_error: string | null;
      attempts: number;
      future: boolean;
    }>;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.state, "pending");
      assert.equal(row.classification, null);
      assert.equal(row.last_error, "BUDGET");
      assert.equal(row.attempts, 0);
      assert.equal(row.future, true);
    }
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"),
      0,
    );
    const budgets = (
      await state.pool.query("select body from telegram_outbox where mid like 'intake:%:budget'")
    ).rows.map((row: { body: string }) => row.body);
    assert.equal(budgets.length, 2);
    for (const body of budgets) {
      assert.match(body, /daily GetComics request limit is reached/i);
      assert.match(body, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z]{2,5}/);
      assert.doesNotMatch(body, /No match found yet|Still looking/);
    }
    for (const table of [
      "discovery_shared_budget",
      "comic_intake_budget",
      "discovery_clock",
      "search_cache",
    ])
      await state.pool.query("delete from " + table);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      const q = (url.searchParams.get("s") ?? "").toLowerCase();
      const rows: Array<[string, string]> = q.includes("boys")
        ? [["The Boys #1 \u2013 72 + Omnibus + TPBs (2006-2021)", "/other-comics/the-boys-1-72/"]]
        : q.includes("darth")
          ? [["Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)", "/other-comics/darth-vader-1-25/"]]
          : [];
      if (!rows.length) throw Error("UNEXPECTED_HTTP " + url.href);
      return new Response(rssFeed(rows), {
        headers: { "content-type": "application/rss+xml" },
      });
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    const vaderChoice = (
      await state.pool.query(
        "select i.state,i.classification,c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intakes i join comic_intake_choices c on c.intake_id=i.id where i.actor=$1 order by c.idx limit 1",
        [vaderActor],
      )
    ).rows[0];
    assert.equal(vaderChoice.state, "ambiguous");
    assert.equal(vaderChoice.classification, "unsure");
    assert.equal(vaderChoice.idx, 1);
    assert.equal(vaderChoice.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
    assert.equal(vaderChoice.issue_from, 1);
    assert.equal(vaderChoice.issue_to, 25);
    assert.match(vaderChoice.format, /TPB/);
    const boysChoice = (
      await state.pool.query(
        "select i.state,i.classification,c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intakes i join comic_intake_choices c on c.intake_id=i.id where i.actor=$1 order by c.idx limit 1",
        [boysActor],
      )
    ).rows[0];
    assert.equal(boysChoice.state, "ambiguous");
    assert.equal(boysChoice.classification, "unsure");
    assert.equal(boysChoice.idx, 1);
    assert.equal(boysChoice.name, "The Boys #1 \u2013 72 + Omnibus + TPBs (2006-2021)");
    assert.equal(boysChoice.issue_from, 1);
    assert.equal(boysChoice.issue_to, 72);
    assert.match(boysChoice.format, /TPB/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"),
      0,
    );
  });
});

test("BUDGET_SHARE with zero provider requests preserves budget state and recovers", async () => {
  await withSchema(async (state) => {
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const actor = "telegram:95";
    await r.handle(actor, "dv3", "Download Darth Vader comic (2017) #1-25");
    for (let index = 0; index < 10; index++) {
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,last_error) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',1,now()+interval '30 minutes',now()+interval '30 days','BUDGET')",
        ["Waiting New " + index, "waitingnew" + index, "waiting-new-" + index],
      );
    }
    for (let index = 0; index < 2; index++) {
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,lease_token,lease_until,last_error) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'running',2,now(),now()+interval '30 days',$4,now()+interval '1 hour','BUDGET')",
        ["Waiting Repeat " + index, "waitingrepeat" + index, "waiting-repeat-" + index, "lease-" + index],
      );
    }
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,89),('getcomics:new',current_date,0),('getcomics:repeat',current_date,0)",
    );
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      throw Error("UNEXPECTED_HTTP");
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(calls, 0);
    const row = (
      await state.pool.query(
        "select state,classification,last_error,attempts,extract(epoch from (next_attempt-now()))::int as delay from comic_intakes where actor=$1",
        [actor],
      )
    ).rows[0] as {
      state: string;
      classification: string | null;
      last_error: string;
      attempts: number;
      delay: number;
    };
    assert.equal(row.state, "pending");
    assert.equal(row.classification, null);
    assert.equal(row.last_error, "BUDGET_SHARE");
    assert.equal(row.attempts, 0);
    assert.ok(row.delay > 0 && row.delay <= 120, String(row.delay));
    const body = (
      await state.pool.query("select body from telegram_outbox where mid like 'intake:%:budget-share'")
    ).rows[0].body as string;
    assert.match(body, /reserved for other work/);
    assert.doesNotMatch(body, /No match found yet|Still looking/);
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"),
      0,
    );
    await state.pool.query("update comic_intakes set state='ready' where actor='local'");
    await state.pool.query("delete from discovery_shared_budget where day=current_date");
    await state.pool.query("update comic_intakes set next_attempt=now() where actor=$1", [actor]);
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      return new Response(
        rssFeed([
          ["Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)", "/other-comics/darth-vader-1-25/"],
        ]),
        { headers: { "content-type": "application/rss+xml" } },
      );
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    const choice = (
      await state.pool.query(
        "select i.state,i.classification,c.idx,c.name,c.format from comic_intakes i join comic_intake_choices c on c.intake_id=i.id where i.actor=$1 order by c.idx limit 1",
        [actor],
      )
    ).rows[0];
    assert.equal(choice.state, "ambiguous");
    assert.equal(choice.classification, "unsure");
    assert.equal(choice.idx, 1);
    assert.equal(choice.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
    assert.match(choice.format, /TPB/);
  });
});

test("BUDGET_SHARE mid-lookup keeps already-fetched bundled run choices", async () => {
  const previousBudget = process.env.GETCOMICS_BUDGET;
  process.env.GETCOMICS_BUDGET = "90";
  try {
    await withSchema(async (state) => {
      const r = new Requests(state, undefined, undefined, { suggest: async () => null });
      const actor = "telegram:96";
      await r.handle(actor, "dv4", "Download Darth Vader comic (2017) #1-25");
      for (let index = 0; index < 22; index++) {
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,lease_until) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'running',2,date_trunc('day',now())+interval '23 hours',now()+interval '30 days',now()+interval '1 hour')",
          ["Waiting Partial " + index, "waitingpartial" + index, "waiting-partial-" + index],
        );
      }
      await state.pool.query(
        "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,29),('getcomics:new',current_date,29),('getcomics:repeat',current_date,0)",
      );
      let calls = 0;
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calls++;
        const url = new URL(String(input));
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return new Response(
          rssFeed([
            ["Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)", "/other-comics/darth-vader-1-25/"],
          ]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      }) as typeof fetch;
      try {
        await new ComicIntakeWorker(state).runDue();
      } finally {
        globalThis.fetch = orig;
      }
      assert.equal(calls, 1);
      const row = (
        await state.pool.query(
          "select state,classification,last_error,attempts from comic_intakes where actor=$1",
          [actor],
        )
      ).rows[0] as {
        state: string;
        classification: string | null;
        last_error: string | null;
        attempts: number;
      };
      assert.equal(row.state, "ambiguous");
      assert.equal(row.classification, "unsure");
      assert.match(row.last_error ?? "", /extras/);
      assert.equal(row.attempts, 1);
      const choice = (
        await state.pool.query(
          "select c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intake_choices c join comic_intakes i on i.id=c.intake_id where i.actor=$1 order by c.idx limit 1",
          [actor],
        )
      ).rows[0];
      assert.equal(choice.idx, 1);
      assert.equal(choice.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
      assert.equal(choice.issue_from, 1);
      assert.equal(choice.issue_to, 25);
      assert.match(choice.format, /TPB/);
      assert.equal(await count(state, "select count(*)::int n from requests"), 0);
      assert.equal(
        await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:budget-share'"),
        0,
      );
      assert.equal(
        await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"),
        0,
      );
    });
  } finally {
    if (previousBudget === undefined) delete process.env.GETCOMICS_BUDGET;
    else process.env.GETCOMICS_BUDGET = previousBudget;
  }
});

test("BUDGET_SHARE mid-lookup with only wrong-year hits keeps budget state and asks after retry", async () => {
  const previousBudget = process.env.GETCOMICS_BUDGET;
  process.env.GETCOMICS_BUDGET = "90";
  try {
    await withSchema(async (state) => {
      const r = new Requests(state, undefined, undefined, { suggest: async () => null });
      const actor = "telegram:98";
      await r.handle(actor, "dv6", "Download Darth Vader comic (2017) #1-25");
      for (let index = 0; index < 22; index++) {
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,lease_until) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'running',2,date_trunc('day',now())+interval '23 hours',now()+interval '30 days',now()+interval '1 hour')",
          ["Waiting Wrong Year " + index, "waitingwrongyear" + index, "waiting-wrong-year-" + index],
        );
      }
      await state.pool.query(
        "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,29),('getcomics:new',current_date,29),('getcomics:repeat',current_date,0)",
      );
      let calls = 0;
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calls++;
        const url = new URL(String(input));
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return new Response(
          rssFeed([
            ["Darth Vader #1 \u2013 25 (2015-2016)", "/other-comics/darth-vader-2015/"],
          ]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      }) as typeof fetch;
      try {
        await new ComicIntakeWorker(state).runDue();
      } finally {
        globalThis.fetch = orig;
      }
      assert.equal(calls, 1);
      const row = (
        await state.pool.query(
          "select id,state,classification,last_error,attempts,extract(epoch from (next_attempt-now()))::int as delay from comic_intakes where actor=$1",
          [actor],
        )
      ).rows[0] as {
        id: number;
        state: string;
        classification: string | null;
        last_error: string;
        attempts: number;
        delay: number;
      };
      assert.equal(row.state, "pending");
      assert.equal(row.classification, null);
      assert.equal(row.last_error, "BUDGET_SHARE");
      assert.equal(row.attempts, 1);
      assert.ok(row.delay > 0 && row.delay <= 120, String(row.delay));
      assert.equal(
        await count(state, "select count(*)::int n from comic_intake_choices where intake_id=$1", [row.id]),
        0,
      );
      assert.equal(
        await count(state, "select count(*)::int n from comic_intake_questions where intake_id=$1", [row.id]),
        0,
      );
      const budgetBody = (
        await state.pool.query(
          "select body from telegram_outbox where actor=$1 and mid like 'intake:%:budget-share'",
          [actor],
        )
      ).rows[0]?.body as string | undefined;
      assert.ok(budgetBody);
      assert.match(budgetBody, /reserved for other work/);
      assert.equal(
        await count(
          state,
          "select count(*)::int n from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
          [actor],
        ),
        0,
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from telegram_outbox where actor=$1 and mid like 'intake:%:searching'",
          [actor],
        ),
        0,
      );
      await state.pool.query("update comic_intakes set state='ready' where actor='local'");
      for (const table of [
        "discovery_shared_budget",
        "comic_intake_budget",
        "discovery_clock",
        "search_cache",
      ])
        await state.pool.query("delete from " + table);
      await state.pool.query("update comic_intakes set next_attempt=now() where actor=$1", [actor]);
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return new Response(
          rssFeed([
            [
              "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)",
              "/other-comics/darth-vader-2017/",
            ],
          ]),
          { headers: { "content-type": "application/rss+xml" } },
        );
      }) as typeof fetch;
      try {
        await new ComicIntakeWorker(state).runDue();
      } finally {
        globalThis.fetch = orig;
      }
      const choice = (
        await state.pool.query(
          "select i.state,i.classification,i.last_error,c.idx,c.name,c.format,c.issue_from,c.issue_to from comic_intakes i join comic_intake_choices c on c.intake_id=i.id where i.actor=$1 order by c.idx limit 1",
          [actor],
        )
      ).rows[0];
      assert.equal(choice.state, "ambiguous");
      assert.equal(choice.classification, "unsure");
      assert.match(choice.last_error ?? "", /extras/);
      assert.equal(choice.idx, 1);
      assert.equal(choice.name, "Darth Vader Vol. 2 #1 \u2013 25 + TPBs (2017-2018)");
      assert.equal(choice.issue_from, 1);
      assert.equal(choice.issue_to, 25);
      assert.match(choice.format, /TPB/);
      await deliverReplies(state, botFor([]).bot);
      const question = (
        await state.pool.query(
          "select body from telegram_outbox where actor=$1 and mid like 'intake:%:choices'",
          [actor],
        )
      ).rows[0].body as string;
      assert.match(question, /Darth Vader \(2017\) #1\u201325 \(Vol\. 2 issues \+ TPB\)/);
      assert.doesNotMatch(question, /2015/);
    });
  } finally {
    if (previousBudget === undefined) delete process.env.GETCOMICS_BUDGET;
    else process.env.GETCOMICS_BUDGET = previousBudget;
  }
});
