import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import type { Title } from "../packages/core/catalog";
import { ComicIntakeWorker } from "../packages/core/comic-intake";
import { handleWebMessage } from "../packages/core/web-outbox";
import { createSession, pruneWebState } from "../packages/core/web-auth";
import { Requests } from "../packages/core/requests";
import { dailySummaryBody, needsAnswer } from "../packages/core/request-messages";
import { say } from "../apps/manager/chat";
import { seedReadinessFixtures } from "./readiness-fixtures";

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  assert.equal((globalThis as any).__READINESS_ISOLATION_ACTIVE__, true);
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 20000 && port !== 15432 && port !== 16379);
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    return await fn(state);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

const count = async (state: State, sql: string, params: unknown[] = []) =>
  (await state.pool.query(sql, params)).rows[0].n as number;

async function putTitles(state: State, titles: Title[]) {
  await state.tx(async (db) => {
    for (const entry of titles) await state.put(db, entry);
  });
}

function manga(id: string, name: string, year: number, aliases: string[] = []): Title {
  return {
    id,
    name,
    year,
    kind: "manga",
    aliases,
    finished: true,
    released: 3,
    publication: { through: 3, finished: true, source: "isolated-fixture" },
  };
}

function anime(id: string, name: string, year: number, aliases: string[] = []): Title {
  return {
    id,
    name,
    year,
    kind: "anime",
    aliases,
    seasons: [{ total: 12, released: 12 }],
  };
}

async function seedCollision(
  state: State,
  key: string,
  name: string,
  options: { mangaYear?: number; animeYear?: number; aliases?: string[] } = {},
) {
  await putTitles(state, [
    manga(`${key}-manga`, name, options.mangaYear ?? 2018, options.aliases ?? []),
    anime(`${key}-anime`, name, options.animeYear ?? 2019),
  ]);
}

const contextFor = async (state: State, actor: string) =>
  (await state.pool.query("select context from conversations where actor=$1", [actor])).rows[0]
    ?.context as Record<string, any> | undefined;

const webSend = async (state: State, actor: string, mid: string, text: string) => {
  const result = await handleWebMessage(state, actor, mid, text);
  assert.ok(result, `${actor} ${mid}`);
  return result;
};

const assertNoPreferenceState = async (state: State, actor: string) => {
  const context = await contextFor(state, actor);
  assert.equal(context?.mediaPreferences, undefined);
  if (context) {
    assert.equal("mediaPreferences" in context, false);
    assert.equal(JSON.stringify(context).toLowerCase().includes("preference"), false);
    const pending = context.pendingMediaChoice as Record<string, unknown> | undefined;
    if (pending) {
      assert.equal("keys" in pending, false);
      assert.equal("preference" in pending, false);
    }
  }
};

const markWebDelivered = async (state: State, actor: string, mid: string) => {
  await state.pool.query(
    "update web_outbox set state='sent',sent_at=now() where actor=$1 and mid=$2 and direction='out'",
    [actor, mid],
  );
};

const rssItems = (items: string[]) =>
  `<rss version="2.0"><channel><title>Audit fixture</title>${items
    .map(
      (item) =>
        `<item><title>${item}</title><link>https://getcomics.org/other-comics/harbor-signal/</link></item>`,
    )
    .join("")}</channel></rss>`;

const withHttp = async <T>(body: string, fn: () => Promise<T>): Promise<T> => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: unknown) => {
    const url = new URL(String(input));
    if (url.origin !== "https://getcomics.org" || url.searchParams.get("feed") !== "rss2")
      throw Error("UNEXPECTED_HTTP");
    return new Response(body, { headers: { "content-type": "application/rss+xml" } });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
};

test("local bare collision asks compact choice, preserves it across unrelated chat, answers and has no memory", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const first = await say(state, "Download Solo Leveling");
    assert.match(
      first.text,
      /"Solo Leveling" is available as both manga and anime\. Reply 1 Manga, 2 Anime, cancel\./,
    );
    assert.doesNotMatch(first.text, /\(2018, manga\)|\(2019, anime\)/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");

    const greeting = await say(state, "hello");
    assert.match(greeting.text, /Send Download/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");
    const status = await say(state, "status");
    assert.match(status.text, /No requests yet\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");
    const unrelated = await say(state, "banana");
    assert.doesNotMatch(unrelated.text, /Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");

    const chosen = await say(state, "2");
    assert.match(chosen.text, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(chosen.text, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(chosen.text, /1 Manga, 2 Anime/);
    assert.match(chosen.text, /Reply yes to confirm, or cancel\./);
    const afterChoice = await contextFor(state, "local");
    assert.equal(afterChoice?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, "local");

    const accepted = await say(state, "yes");
    assert.ok(accepted.request);
    assert.equal(
      await count(state, "select count(*)::int n from requests where actor='local' and title='solo-anime'"),
      1,
    );

    const reused = await say(state, "Download Solo Leveling");
    assert.match(reused.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(reused.text, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");
    await assertNoPreferenceState(state, "local");
  });
});

test("local compact answers accept 1, manga, 2 and anime with per-question mapping", async () => {
  for (const [answer, expected, other] of [
    ["1", /Solo Leveling \(2018, manga\)/, /Solo Leveling \(2019, anime\)/],
    ["manga", /Solo Leveling \(2018, manga\)/, /Solo Leveling \(2019, anime\)/],
    ["2", /Solo Leveling \(2019, anime\)/, /Solo Leveling \(2018, manga\)/],
    ["anime", /Solo Leveling \(2019, anime\)/, /Solo Leveling \(2018, manga\)/],
  ] as const) {
    await withSchema(async (state) => {
      await seedCollision(state, "solo", "Solo Leveling");
      const asked = await say(state, "Download Solo Leveling");
      assert.match(asked.text, /1 Manga, 2 Anime, cancel/);
      const chosen = await say(state, answer);
      assert.match(chosen.text, expected, answer);
      assert.doesNotMatch(chosen.text, other, answer);
      assert.doesNotMatch(chosen.text, /1 Manga, 2 Anime/, answer);
      assert.match(chosen.text, /Reply yes to confirm, or cancel\./, answer);
    });
  }
});

test("local compact cancel clears only the pending choice and starts nothing", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    assert.match((await say(state, "Download Solo Leveling")).text, /1 Manga, 2 Anime, cancel/);
    const cancelled = await say(state, "cancel");
    assert.match(cancelled.text, /Cancelled the request for "Solo Leveling"\. Nothing was downloaded\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    const after = await say(state, "2");
    assert.doesNotMatch(after.text, /Solo Leveling \(2019, anime\)/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
});

test("local read/watch cues resolve matching kind, conflicts ask compact, and Watchmen is not a watch cue", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    await seedCollision(state, "frieren", "Frieren");
    await seedCollision(state, "watchmen", "Watchmen");
    await seedCollision(state, "berserk", "Berserk", { mangaYear: 2019, animeYear: 2020 });

    const read = await say(state, "read Solo Leveling");
    assert.match(read.text, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(read.text, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(read.text, /1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");

    const bareAgain = await say(state, "Download Solo Leveling");
    assert.match(bareAgain.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bareAgain.text, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");

    const watch = await say(state, "watching Solo Leveling episodes");
    assert.match(watch.text, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(watch.text, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(watch.text, /1 Manga, 2 Anime/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, "local");

    const reRead = await say(state, "read Solo Leveling");
    assert.match(reRead.text, /Solo Leveling \(2018, manga\)/);
    await assertNoPreferenceState(state, "local");

    const readWatch = await say(state, "read and watch Frieren");
    assert.match(readWatch.text, /"Frieren" is available as both manga and anime/);
    assert.doesNotMatch(readWatch.text, /Frieren \(2018, manga\)|Frieren \(2019, anime\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Frieren");
    assert.match((await say(state, "cancel")).text, /Cancelled the request for "Frieren"/);

    const conflictingWords = await say(state, "Download Frieren manga anime");
    assert.match(conflictingWords.text, /"Frieren" is available as both manga and anime/);
    assert.doesNotMatch(conflictingWords.text, /Frieren \(2018, manga\)|Frieren \(2019, anime\)/);
    assert.match((await say(state, "cancel")).text, /Cancelled the request for "Frieren"/);

    const watchmen = await say(state, "Download Watchmen");
    assert.match(watchmen.text, /"Watchmen" is available as both manga and anime/);
    assert.doesNotMatch(watchmen.text, /Watchmen \(2018, manga\)|Watchmen \(2019, anime\)/);
    const watchmenChoice = await say(state, "1");
    assert.match(watchmenChoice.text, /Watchmen \(2018, manga\)/);
    assert.doesNotMatch(watchmenChoice.text, /Watchmen \(2019, anime\)/);

    const singleKind = await say(state, "Download Paper Comet");
    assert.match(singleKind.text, /Paper Comet \(2026, manga\)/);
    assert.doesNotMatch(singleKind.text, /1 Manga, 2 Anime/);

    const yearAnime = await say(state, "Download Berserk 2020");
    assert.match(yearAnime.text, /Berserk \(2020, anime\)/);
    assert.doesNotMatch(yearAnime.text, /Berserk \(2019, manga\)/);
    assert.doesNotMatch(yearAnime.text, /1 Manga, 2 Anime/);
    const yearManga = await say(state, "Download Berserk 2019");
    assert.match(yearManga.text, /Berserk \(2019, manga\)/);
    assert.doesNotMatch(yearManga.text, /Berserk \(2020, anime\)/);
    assert.doesNotMatch(yearManga.text, /1 Manga, 2 Anime/);
  });
});

test("local explicit kind resolves that request only and is not remembered", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const explicitAnime = await say(state, "Download Solo Leveling anime");
    assert.match(explicitAnime.text, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(explicitAnime.text, /1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");

    const bareAnime = await say(state, "Download Solo Leveling");
    assert.match(bareAnime.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bareAnime.text, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    assert.match((await say(state, "cancel")).text, /Cancelled the request for "Solo Leveling"/);

    const explicitManga = await say(state, "Download Solo Leveling manga");
    assert.match(explicitManga.text, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(explicitManga.text, /1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");

    const bareManga = await say(state, "Download Solo Leveling");
    assert.match(bareManga.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bareManga.text, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);

    // A web actor is independent and asks the same compact question.
    await createSession(state, "web:owner", "Isolation Phone");
    const web = await webSend(state, "web:owner", "web-isolation-1", "Download Solo Leveling");
    assert.match(web.outbound.body, /"Solo Leveling" is available as both manga and anime/);
    assert.doesNotMatch(web.outbound.body, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    await assertNoPreferenceState(state, "web:owner");
  });
});

test("compact media choice never hijacks a delivered intake question that arrived later", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    assert.match((await say(state, "Download Harbor Signal comic #1")).text, /^Looking for "Harbor Signal" #1/);
    const compact = await say(state, "Download Solo Leveling");
    assert.match(compact.text, /"Solo Leveling" is available as both manga and anime/);

    await withHttp(
      rssItems(["Harbor Signal #1 (2024)", "Harbor Signal #1 (2026)"]),
      () => new ComicIntakeWorker(state).runDue(),
    );
    const shown = await say(state, "status");
    assert.match(shown.text, /1\. Harbor Signal \(2024\) #1/);
    assert.match(shown.text, /2\. Harbor Signal \(2026\) #1/);

    const intakeChoice = await say(state, "2");
    assert.match(intakeChoice.text, /Starting download: Harbor Signal \(2026\) #1/);
    assert.doesNotMatch(intakeChoice.text, /Solo Leveling \(2019, anime\)/);
    assert.equal(
      await count(state, "select count(*)::int n from requests where actor='local' and title like 'getcomics:%'"),
      1,
    );
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");

    const compactChoice = await say(state, "2");
    assert.match(compactChoice.text, /Solo Leveling \(2019, anime\)/);
    assert.match(compactChoice.text, /Reply yes to confirm, or cancel\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, "local");
  });
});

test("web compact choice waits for delivery, answers and does not remember across requests", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    await seedCollision(state, "frieren", "Frieren");
    const actorA = "web:owner";
    const actorB = "web:guest";
    await createSession(state, actorA, "Phone A");
    await createSession(state, actorB, "Phone B");
    const first = await webSend(state, actorA, "web-bare-1", "Download Solo Leveling");
    assert.match(first.outbound.body, /"Solo Leveling" is available as both manga and anime\. Reply 1 Manga, 2 Anime, cancel\./);
    assert.equal((await contextFor(state, actorA))?.pendingMediaChoice?.title, "Solo Leveling");
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);

    const early = await webSend(state, actorA, "web-early-1", "2");
    assert.doesNotMatch(early.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.match(early.outbound.body, /Choose a listed number or start a new search/);
    assert.equal((await contextFor(state, actorA))?.pendingMediaChoice?.title, "Solo Leveling");

    await markWebDelivered(state, actorA, "web-bare-1");
    const answered = await webSend(state, actorA, "web-answer-1", "anime");
    assert.match(answered.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(answered.outbound.body, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(answered.outbound.body, /1 Manga, 2 Anime/);
    const afterAnswer = await contextFor(state, actorA);
    assert.equal(afterAnswer?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, actorA);

    const again = await webSend(state, actorA, "web-bare-2", "Download Solo Leveling");
    assert.match(again.outbound.body, /"Solo Leveling" is available as both manga and anime/);
    assert.doesNotMatch(again.outbound.body, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, actorA))?.pendingMediaChoice?.title, "Solo Leveling");

    const explicitManga = await webSend(state, actorA, "web-over-1", "Download Solo Leveling manga");
    assert.match(explicitManga.outbound.body, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(explicitManga.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.doesNotMatch(explicitManga.outbound.body, /1 Manga, 2 Anime/);
    assert.equal((await contextFor(state, actorA))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, actorA);
    const afterExplicit = await webSend(state, actorA, "web-bare-3", "Download Solo Leveling");
    assert.match(afterExplicit.outbound.body, /"Solo Leveling" is available as both manga and anime/);
    assert.doesNotMatch(afterExplicit.outbound.body, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);

    const other = await webSend(state, actorB, "web-guest-1", "Download Solo Leveling");
    assert.match(other.outbound.body, /"Solo Leveling" is available as both manga and anime/);
    assert.doesNotMatch(other.outbound.body, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    await assertNoPreferenceState(state, actorB);

    const read = await webSend(state, actorA, "web-read-1", "read Frieren");
    assert.match(read.outbound.body, /Frieren \(2018, manga\)/);
    assert.doesNotMatch(read.outbound.body, /Frieren \(2019, anime\)/);
    assert.doesNotMatch(read.outbound.body, /1 Manga, 2 Anime/);
    const watch = await webSend(state, actorB, "web-watch-1", "watching Frieren episodes");
    assert.match(watch.outbound.body, /Frieren \(2019, anime\)/);
    assert.doesNotMatch(watch.outbound.body, /Frieren \(2018, manga\)/);
    assert.doesNotMatch(watch.outbound.body, /1 Manga, 2 Anime/);

    const conflict = await webSend(state, actorA, "web-conflict-1", "read and watch Frieren");
    assert.match(conflict.outbound.body, /"Frieren" is available as both manga and anime/);
    assert.doesNotMatch(conflict.outbound.body, /Frieren \(2018, manga\)|Frieren \(2019, anime\)/);
    await markWebDelivered(state, actorA, "web-conflict-1");
    const cancelled = await webSend(state, actorA, "web-cancel-1", "cancel");
    assert.match(cancelled.outbound.body, /Cancelled the request for "Frieren"/);
    assert.equal((await contextFor(state, actorA))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, actorA);
    await assertNoPreferenceState(state, actorB);
  });
});

test("web missing, failed and pruned outbound rows never consume compact choices or lose protection", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const actor = "web:owner";
    await createSession(state, actor, "Phone");
    const first = await webSend(state, actor, "web-miss-1", "Download Solo Leveling");
    assert.match(first.outbound.body, /"Solo Leveling" is available as both manga and anime/);
    await state.pool.query(
      "delete from web_outbox where actor=$1 and mid=$2 and direction='out'",
      [actor, "web-miss-1"],
    );
    const earlyMissing = await webSend(state, actor, "web-early-miss-1", "2");
    assert.doesNotMatch(earlyMissing.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.match(earlyMissing.outbound.body, /Choose a listed number or start a new search/);
    assert.equal((await contextFor(state, actor))?.pendingMediaChoice?.title, "Solo Leveling");
    await assertNoPreferenceState(state, actor);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);

    const second = await webSend(state, actor, "web-fail-1", "Download Solo Leveling");
    assert.match(second.outbound.body, /1 Manga, 2 Anime, cancel/);
    await state.pool.query(
      "update web_outbox set state='failed',last_error='DELIVERY_FAILED' where actor=$1 and mid=$2 and direction='out'",
      [actor, "web-fail-1"],
    );
    const earlyFailed = await webSend(state, actor, "web-early-fail-1", "2");
    assert.doesNotMatch(earlyFailed.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, actor))?.pendingMediaChoice?.title, "Solo Leveling");
    await assertNoPreferenceState(state, actor);

    await state.pool.query(
      "update web_outbox set state='sent',sent_at=now(),last_error=null where actor=$1 and mid=$2 and direction='out'",
      [actor, "web-fail-1"],
    );
    const answered = await webSend(state, actor, "web-after-fail-1", "2");
    assert.match(answered.outbound.body, /Solo Leveling \(2019, anime\)/);
    assert.equal((await contextFor(state, actor))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, actor);
  });
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const actor = "web:owner";
    await createSession(state, actor, "Phone");
    const first = await webSend(state, actor, "web-prune-1", "Download Solo Leveling");
    assert.match(first.outbound.body, /1 Manga, 2 Anime, cancel/);
    await state.pool.query(
      "update web_outbox set state='sent',sent_at=now(),created=now()-interval '31 days' where actor=$1 and mid=$2 and direction='out'",
      [actor, "web-prune-1"],
    );
    await pruneWebState(state);
    assert.equal(
      await count(state, "select count(*)::int n from web_outbox where actor=$1 and mid=$2 and direction='out'", [
        actor,
        "web-prune-1",
      ]),
      1,
    );
    const answered = await webSend(state, actor, "web-prune-answer-1", "2");
    assert.match(answered.outbound.body, /Solo Leveling \(2019, anime\)/);
  });
});

test("alias collision and misspelled explicit kind resolve per request without memory", async () => {
  await withSchema(async (state) => {
    await putTitles(state, [
      manga("alias-manga", "Solo Leveling", 2018),
      anime("alias-anime", "I Alone Level-Up", 2019, ["Solo Leveling"]),
    ]);
    const asked = await say(state, "Download Solo Leveling");
    assert.match(asked.text, /"Solo Leveling" is available as both manga and anime/);
    const chosen = await say(state, "2");
    assert.match(chosen.text, /I Alone Level-Up \(2019, anime\)/);
    assert.doesNotMatch(chosen.text, /Solo Leveling \(2018, manga\)/);
    await assertNoPreferenceState(state, "local");
    const bareAgain = await say(state, "Download Solo Leveling");
    assert.match(bareAgain.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bareAgain.text, /I Alone Level-Up \(2019, anime\)|Solo Leveling \(2018, manga\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");

    const explicit = await say(state, "Download Solo Leveling anime");
    assert.match(explicit.text, /I Alone Level-Up \(2019, anime\)/);
    assert.doesNotMatch(explicit.text, /1 Manga, 2 Anime/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, "local");
    const afterExplicit = await say(state, "Download Solo Leveling");
    assert.match(afterExplicit.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(afterExplicit.text, /I Alone Level-Up \(2019, anime\)|Solo Leveling \(2018, manga\)/);
  });
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const explicit = await say(state, "Download Solo Levling manga");
    assert.match(explicit.text, /Solo Leveling \(2018, manga\)/);
    assert.doesNotMatch(explicit.text, /1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
    const bare = await say(state, "Download Solo Leveling");
    assert.match(bare.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bare.text, /Solo Leveling \(2018, manga\)|Solo Leveling \(2019, anime\)/);
    await assertNoPreferenceState(state, "local");
  });
});

test("numbered volume read cues resolve manga locally and keep qualifiers through the compact answer", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    await seedCollision(state, "frieren", "Frieren");
    const volume = await say(state, "read Solo Leveling volume 3");
    assert.match(volume.text, /Solo Leveling \(2018, manga\) #3/);
    assert.doesNotMatch(
      volume.text,
      /No reliable match|Solo Leveling \(2019, anime\)|1 Manga, 2 Anime|#1–3/,
    );
    const reading = await say(state, "reading Frieren volume 3");
    assert.match(reading.text, /Frieren \(2018, manga\) #3/);
    assert.doesNotMatch(
      reading.text,
      /No reliable match|Frieren \(2019, anime\)|1 Manga, 2 Anime|#1–3/,
    );
    await assertNoPreferenceState(state, "local");

    const future = await say(state, "Download Solo Leveling future chapters only");
    assert.match(future.text, /1 Manga, 2 Anime, cancel/);
    const futureChoice = await say(state, "1");
    assert.match(futureChoice.text, /Solo Leveling \(2018, manga\) future chapters only/);
    assert.match(futureChoice.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(futureChoice.text, /1 Manga, 2 Anime|No matching released units/);

    const episode = await say(state, "read and watch Solo Leveling episode 5");
    assert.match(episode.text, /1 Manga, 2 Anime, cancel/);
    const episodeChoice = await say(state, "2");
    assert.match(episodeChoice.text, /Solo Leveling \(2019, anime\) S1 #5/);
    assert.match(episodeChoice.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(episodeChoice.text, /1 Manga, 2 Anime|#1–/);

    const volumeRequest = await say(state, "Download Solo Leveling volume 3");
    assert.match(volumeRequest.text, /1 Manga, 2 Anime, cancel/);
    const volumeChoice = await say(state, "1");
    assert.match(volumeChoice.text, /Solo Leveling \(2018, manga\) #3/);
    assert.match(volumeChoice.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(volumeChoice.text, /Solo Leveling \(2019, anime\)|#1–3|1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
  });
});

test("year-qualified compact answer resolves matching year for both kinds", async () => {
  await withSchema(async (state) => {
    await putTitles(state, [
      manga("berserk-manga-2019", "Berserk", 2019),
      anime("berserk-anime-2019", "Berserk", 2019),
      manga("berserk-manga-2020", "Berserk", 2020),
    ]);
    const asked = await say(state, "Download Berserk 2019");
    assert.match(asked.text, /"Berserk" is available as both manga and anime/);
    const mangaChoice = await say(state, "1");
    assert.match(mangaChoice.text, /Berserk \(2019, manga\)/);
    assert.doesNotMatch(mangaChoice.text, /Berserk \(2019, anime\)|Berserk \(2020, manga\)|1 Manga, 2 Anime/);
    assert.match(mangaChoice.text, /Reply yes to confirm, or cancel\./);
    await assertNoPreferenceState(state, "local");

    const askedAgain = await say(state, "Download Berserk 2019");
    assert.match(askedAgain.text, /"Berserk" is available as both manga and anime/);
    const animeChoice = await say(state, "2");
    assert.match(animeChoice.text, /Berserk \(2019, anime\)/);
    assert.doesNotMatch(animeChoice.text, /Berserk \(2019, manga\)|Berserk \(2020, manga\)|1 Manga, 2 Anime/);
    assert.match(animeChoice.text, /Reply yes to confirm, or cancel\./);
    await assertNoPreferenceState(state, "local");
  });
});

test("shared-alias collision asks with the matched alias and resolves both answers", async () => {
  await withSchema(async (state) => {
    await putTitles(state, [
      manga("shared-manga", "Manga Canon", 2018, ["Shared Alias"]),
      anime("shared-anime", "Anime Canon", 2019, ["Shared Alias"]),
    ]);
    const asked = await say(state, "Download Shared Alias");
    assert.match(asked.text, /"Shared Alias" is available as both manga and anime/);
    assert.doesNotMatch(asked.text, /Manga Canon|Anime Canon/);
    const animeChoice = await say(state, "2");
    assert.match(animeChoice.text, /Anime Canon \(2019, anime\)/);
    assert.doesNotMatch(animeChoice.text, /Manga Canon|1 Manga, 2 Anime|No matching released units/);
    assert.match(animeChoice.text, /Reply yes to confirm, or cancel\./);
    await assertNoPreferenceState(state, "local");

    const askedAgain = await say(state, "Download Shared Alias");
    assert.match(askedAgain.text, /"Shared Alias" is available as both manga and anime/);
    const mangaChoice = await say(state, "1");
    assert.match(mangaChoice.text, /Manga Canon \(2018, manga\)/);
    assert.doesNotMatch(mangaChoice.text, /Anime Canon|1 Manga, 2 Anime|No matching released units/);
    assert.match(mangaChoice.text, /Reply yes to confirm, or cancel\./);
    await assertNoPreferenceState(state, "local");
  });
});

test("needsAnswer includes a pending compact media choice in daily summaries", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    assert.equal(await needsAnswer(state.pool, "local"), false);
    assert.match(
      dailySummaryBody({ ready: 0, downloading: 0, searching: 0, needsAnswer: false }),
      /Nothing needs an answer from you\./,
    );
    assert.match((await say(state, "Download Solo Leveling")).text, /1 Manga, 2 Anime, cancel/);
    assert.equal(await needsAnswer(state.pool, "local"), true);
    assert.doesNotMatch(
      dailySummaryBody({ ready: 0, downloading: 0, searching: 0, needsAnswer: true }),
      /Nothing needs an answer from you\./,
    );
    assert.match((await say(state, "cancel")).text, /Cancelled the request for "Solo Leveling"/);
    assert.equal(await needsAnswer(state.pool, "local"), false);
  });
});

test("explicit kind requests and misses write no preference state", async () => {
  await withSchema(async (state) => {
    await putTitles(state, [anime("berserk-anime", "Berserk", 2020)]);
    const explicit = await say(state, "Download Berserk anime");
    assert.match(explicit.text, /Berserk \(2020, anime\)/);
    await assertNoPreferenceState(state, "local");
    const miss = await say(state, "Download Berserk manga");
    assert.doesNotMatch(miss.text, /Berserk \(2019, manga\)|1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
    const freshMiss = await say(state, "Download Berserk manga");
    assert.doesNotMatch(freshMiss.text, /Berserk \(2019, manga\)|1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
  });
});

test("targeted cancel clears matching pending media choices including media-word and year titles", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    assert.match((await say(state, "Download Solo Leveling")).text, /1 Manga, 2 Anime, cancel/);
    const other = await say(state, "cancel Other");
    assert.match(other.text, /No pending comic lookup matches "Other"/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Solo Leveling");
    const cancelled = await say(state, "cancel Solo Leveling");
    assert.match(cancelled.text, /Cancelled the request for "Solo Leveling"\. Nothing was downloaded\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    const after = await say(state, "2");
    assert.doesNotMatch(after.text, /Solo Leveling \(2019, anime\)/);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
  await withSchema(async (state) => {
    await putTitles(state, [
      manga("comic-party-manga", "Comic Party", 2018),
      anime("comic-party-anime", "Comic Party", 2019),
    ]);
    assert.match((await say(state, "Download Comic Party")).text, /"Comic Party" is available as both manga and anime/);
    const cancelled = await say(state, "cancel Comic Party");
    assert.match(cancelled.text, /Cancelled the request for "Comic Party"\. Nothing was downloaded\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    assert.match((await say(state, "Download Comic Party")).text, /1 Manga, 2 Anime, cancel/);
    const unrelated = await say(state, "cancel Other");
    assert.match(unrelated.text, /No pending comic lookup matches "Other"/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Comic Party");
    await assertNoPreferenceState(state, "local");
  });
  await withSchema(async (state) => {
    await seedCollision(state, "berserk", "Berserk", { mangaYear: 2019, animeYear: 2019 });
    assert.match((await say(state, "Download Berserk 2019")).text, /"Berserk" is available as both manga and anime/);
    const wrongYear = await say(state, "cancel Berserk 2020");
    assert.match(wrongYear.text, /No pending comic lookup matches "Berserk 2020"/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice?.title, "Berserk");
    const cancelled = await say(state, "cancel Berserk 2019");
    assert.match(cancelled.text, /Cancelled the request for "Berserk"\. Nothing was downloaded\./);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
    await assertNoPreferenceState(state, "local");
  });
});

test("media words inside a title still reach compact choice without stored preference", async () => {
  await withSchema(async (state) => {
    await putTitles(state, [
      manga("comic-party-manga", "Comic Party", 2018),
      anime("comic-party-anime", "Comic Party", 2019),
    ]);
    const asked = await say(state, "Download Comic Party");
    assert.match(asked.text, /"Comic Party" is available as both manga and anime/);
    assert.doesNotMatch(asked.text, /^Looking for/);
    const chosen = await say(state, "1");
    assert.match(chosen.text, /Comic Party \(2018, manga\)/);
    assert.doesNotMatch(chosen.text, /Comic Party \(2019, anime\)|1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
    const bareAgain = await say(state, "Download Comic Party");
    assert.match(bareAgain.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(bareAgain.text, /Comic Party \(2018, manga\)|Comic Party \(2019, anime\)/);
    const explicitAnime = await say(state, "Download Comic Party anime");
    assert.match(explicitAnime.text, /Comic Party \(2019, anime\)/);
    assert.doesNotMatch(explicitAnime.text, /Comic Party \(2018, manga\)|1 Manga, 2 Anime/);
    await assertNoPreferenceState(state, "local");
    const afterExplicit = await say(state, "Download Comic Party");
    assert.match(afterExplicit.text, /1 Manga, 2 Anime, cancel/);
    assert.doesNotMatch(afterExplicit.text, /Comic Party \(2018, manga\)|Comic Party \(2019, anime\)/);
  });
});

test("lookup commands and existing pendingComic cancel precedence stay unchanged", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const soloAnime = anime("solo-anime", "Solo Leveling", 2019);
    const r = new Requests(
      state,
      (name) => {
        assert.equal(name, "anime");
        return { search: async () => [soloAnime] };
      },
      undefined,
      { suggest: async () => null },
    );
    const lookup = await r.handle("local", "lookup-anime-1", "/lookup anime Solo Leveling");
    assert.match(lookup.text, /Solo Leveling \(2019, anime\)/);
    assert.match(lookup.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(lookup.text, /1 Manga, 2 Anime/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);

    const pending = await r.handle("local", "pending-comic-1", "wolverine the origin");
    assert.match(pending.text, /Reply comic, manga, movie, tv, anime or cancel\./);
    const cancelled = await r.handle("local", "pending-comic-2", "cancel");
    assert.match(cancelled.text, /Cancelled the comic request for "wolverine the origin"/);
    const again = await r.handle("local", "pending-comic-3", "wolverine the origin");
    assert.match(again.text, /Reply comic, manga, movie, tv, anime or cancel\./);
    const mangaAnswer = await r.handle("local", "pending-comic-4", "2");
    assert.doesNotMatch(mangaAnswer.text, /1 Manga, 2 Anime|Solo Leveling \(2019, anime\)/);
    assert.match(mangaAnswer.text, /No reliable match in manga/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
  });
});

test("single-kind and lookup style requests stay unchanged while compact pending is not needed", async () => {
  await withSchema(async (state) => {
    await seedCollision(state, "solo", "Solo Leveling");
    const r = new Requests(state, undefined, undefined, { suggest: async () => null });
    const tv = await r.handle("local", "single-tv-1", "Download Harbor Lights");
    assert.match(tv.text, /Harbor Lights \(2026, tv\)/);
    assert.match(tv.text, /Reply yes to confirm, or cancel\./);
    assert.doesNotMatch(tv.text, /1 Manga, 2 Anime/);
    const manga = await r.handle("local", "single-manga-1", "Download Paper Comet chapter 1");
    assert.match(manga.text, /Paper Comet \(2026, manga\)/);
    assert.doesNotMatch(manga.text, /1 Manga, 2 Anime/);
    const compact = await r.handle("local", "compact-1", "Download Solo Leveling");
    assert.match(compact.text, /1 Manga, 2 Anime, cancel/);
    const newRequest = await r.handle("local", "new-tv-1", "Download Harbor Lights");
    assert.match(newRequest.text, /Harbor Lights \(2026, tv\)/);
    assert.equal((await contextFor(state, "local"))?.pendingMediaChoice, undefined);
  });
});
