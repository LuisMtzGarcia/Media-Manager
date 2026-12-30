import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { consume, deliverReplies, type Messenger, type Update } from "../packages/core/telegram";
import { ComicIntakeWorker, intakeScope, type IntakeHit } from "../packages/core/comic-intake";
import { COMIC_INTAKE_LOOKUP_LIMIT, Discovery } from "../packages/core/discovery";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { Acquisition } from "../packages/core/acquire";
import { bookPath, generateBook } from "../packages/core/books";
import { Storage } from "../packages/core/storage";
import { Pipeline } from "../packages/core/worker";
import { digest } from "../packages/core/state";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";

const withTimeout = async <T>(p: Promise<T>, ms = 8000): Promise<T> =>
  Promise.race([
    p,
    new Promise<never>((_, rej) => {
      const t = setTimeout(() => rej(Error("HELD_TIMEOUT")), ms);
      t.unref?.();
    }),
  ]);
async function withSchema<T>(
  fn: (state: State, reopen: () => Promise<State>) => Promise<T>,
): Promise<T> {
  assert.equal(
    (globalThis as any).__READINESS_ISOLATION_ACTIVE__,
    true,
    "readiness-isolation.cjs must activate before State",
  );
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(
    Number.isInteger(port) && port > 20000 && port !== 15432 && port !== 16379,
    "high ephemeral DB target required",
  );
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
const hit = (name = "Harbor Signal #1", ref = "/harbor-signal-1", year?: number): IntakeHit => ({
  provider: "getcomics",
  ref,
  name,
  ...(year !== undefined ? { year } : {}),
});
const count = async (state: State, sql: string, p: unknown[] = []) =>
  (await state.pool.query(sql, p)).rows[0].n;
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const rssBody = `<rss version="2.0"><channel><title>Audit fixture</title><item><title>Harbor Signal #1 (2026)</title><link>https://getcomics.org/other-comics/harbor-signal-1/</link></item></channel></rss>`;

test("scope parsing: # syntax, ranges, year, polite comicbook, decimals", () => {
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2"), { kind: "comic", issue: 2 });
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2-4"), {
    kind: "comic",
    issueFrom: 2,
    issueTo: 4,
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic issues 2 to 4"), {
    kind: "comic",
    issueFrom: 2,
    issueTo: 4,
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic issue 1"), { kind: "comic", issue: 1 });
  assert.deepEqual(intakeScope("Please download Harbor Signal comicbook issue #1"), {
    kind: "comic",
    issue: 1,
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic issue 1.5"), { kind: "comic", issue: 1.5 });
  assert.deepEqual(intakeScope("Download Harbor Signal (2026) comic issue 1"), {
    kind: "comic",
    year: 2026,
    issue: 1,
  });
  assert.equal(intakeScope("Download Harbor Signal comic issue 1").year, undefined);
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2-4.5"), {
    kind: "comic",
    invalid: "range",
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2-4A"), {
    kind: "comic",
    invalid: "range",
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic ISSUE 2-4.5"), {
    kind: "comic",
    invalid: "range",
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2-4B"), {
    kind: "comic",
    invalid: "range",
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2A"), {
    kind: "comic",
    invalid: "issue",
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic #2 to #4"), {
    kind: "comic",
    issueFrom: 2,
    issueTo: 4,
  });
  assert.deepEqual(intakeScope("Download Harbor Signal comic ISSUE 2 TO 4"), {
    kind: "comic",
    issueFrom: 2,
    issueTo: 4,
  });
});

test("scope parsing: combined, reversed and bare ranges ask instead of narrowing", () => {
  const scope = (s: string) => intakeScope("Download Harbor Signal comic " + s);
  for (const s of [
    "#2, #3",
    "#2-4 and #7",
    "#2-4, #7",
    "#114-154 plus Annual 2001",
    "issue 2 & annual 1",
  ])
    assert.deepEqual(
      { ...scope(s), year: undefined },
      { kind: "comic", invalid: "extra", year: undefined },
      s,
    );
  for (const s of ["#4-2", "2 to 4", "2-4"])
    assert.deepEqual(scope(s), { kind: "comic", invalid: "range" }, s);
  const range = { kind: "comic", issueFrom: 2, issueTo: 4 };
  for (const s of ["#2-4", "#2 to #4", "issues 2 to 4", "#2–4", "#2—4", "ISSUE 2-4", "#2-4 please"])
    assert.deepEqual(scope(s), range, s);
  assert.deepEqual(scope("#2-4 (2013)"), { ...range, year: 2013 });
  assert.deepEqual(scope("#2 2013"), { kind: "comic", issue: 2, year: 2013 });
  assert.deepEqual(intakeScope("Download Harbor Signal #2 comic book"), { kind: "comic", issue: 2 });
  for (const t of ["100 Bullets", "2000 AD", "Road to Perdition", "Batman 66"])
    assert.deepEqual(intakeScope(`Download ${t} comic`), { kind: "comic" }, t);
});
test("combined issue request asks for clarification and records nothing", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #2-4 and #7")]);
    await consume(state, bot, new Set(["42"]));
    assert.match(sends.map((s) => s.body).join("\n"), /one issue or range per message/i);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 0);
  });
});
test("fetchPage with comicIntake key: 3x LAYOUT_CHANGED pauses, no alerts, 4th blocked", async () => {
  await withSchema(async (state) => {
    const row = (
      await state.pool.query(
        `insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values('42','Harbor Signal','harborsignal','{"kind":"comic"}','x') returning id`,
      )
    ).rows[0];
    let calls = 0;
    const disc = new Discovery(state, (async () => {
      calls++;
      return new Response("malformed", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch);
    const attempt = () =>
      disc.fetchPage({ comicIntake: row.id }, "getcomics-rss", "https://getcomics.org/feed", () => {
        throw Error("MALFORMED");
      });
    for (let i = 0; i < 3; i++) await assert.rejects(attempt(), /LAYOUT_CHANGED/);
    const health = (
      await state.pool.query(
        "select failures,last_error,paused_until from discovery_health where provider='getcomics-rss'",
      )
    ).rows[0];
    assert.equal(health.failures, 3);
    assert.equal(health.last_error, "LAYOUT_CHANGED");
    assert.ok(health.paused_until);
    assert.equal(await count(state, "select count(*)::int n from search_alerts"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    await assert.rejects(attempt(), /COOLDOWN/);
    assert.equal(calls, 3);
  });
});

test("title-only comic consume records intake and announces discovery, no download", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    const row = (await state.pool.query("select title_text,normalized,scope from comic_intakes"))
      .rows[0];
    assert.equal(row.title_text, "Harbor Signal");
    assert.equal(row.normalized, "harborsignal");
    assert.deepEqual(row.scope, { kind: "comic" });
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.ok(
      sends.some(
        (s) =>
          /^Looking for "Harbor Signal"\. I'll start it if I find an exact match, and ask you if I'm not sure\.$/.test(
            s.body,
          ) && !/No reliable match/.test(s.body),
      ),
      JSON.stringify(sends),
    );
  });
});
test("production runDue: real Discovery fetchPage/RSS, HTTP stub only, budget, reopen", async () => {
  await withSchema(async (state, reopen) => {
    const { bot, sends } = botFor([
      msg(1, 42, "Download Harbor Signal comic issue 1"),
      msg(1, 42, "Download Harbor Signal comic issue 1"),
    ]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(sends.length, 1);
    const fresh = await reopen();
    try {
      let httpCalls = 0;
      const orig = globalThis.fetch;
      globalThis.fetch = async (u: unknown) => {
        const url = new URL(String(u));
        if (
          url.origin !== "https://getcomics.org" ||
          url.searchParams.get("feed") !== "rss2" ||
          url.searchParams.get("s") !== "Harbor Signal"
        )
          throw Error("UNEXPECTED_HTTP");
        httpCalls++;
        return new Response(rssBody, { headers: { "content-type": "application/rss+xml" } });
      };
      try {
        await new ComicIntakeWorker(fresh).runDue();
        assert.equal(httpCalls, 1);
        assert.equal(
          await count(
            fresh,
            "select count(*)::int n from comic_intake_discoveries where provider='getcomics'",
          ),
          1,
        );
        assert.equal(
          await count(fresh, "select count(*)::int n from comic_intakes where state='ready'"),
          1,
        );
        assert.equal(await count(fresh, "select count(*)::int n from requests"), 1);
        assert.equal(await count(fresh, "select count(*)::int n from assets where state='needs_source'"), 1);
        assert.equal(await count(fresh, "select count(*)::int n from searches where enabled"), 1);
        const budget = await fresh.pool.query("select used from comic_intake_budget");
        assert.equal(budget.rows[0].used, 1);
        await new ComicIntakeWorker(fresh).runDue();
        assert.equal(httpCalls, 1);
      } finally {
        globalThis.fetch = orig;
      }
    } finally {
      await fresh.close();
    }
  });
});

test("provider cooldown: 429 backs off, second attempt hits cooldown not HTTP", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 1")]);
    await consume(state, bot, new Set(["42"]));
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      calls++;
      return new Response("", { status: 429, headers: { "retry-after": "3600" } });
    };
    try {
      await new ComicIntakeWorker(state).runDue();
      assert.equal(calls, 1);
      const row = (await state.pool.query("select state,last_error from comic_intakes")).rows[0];
      assert.equal(row.state, "pending");
      assert.equal(row.last_error, "RATE_LIMIT");
      await state.pool.query("update comic_intakes set next_attempt=now()");
      await new ComicIntakeWorker(state).runDue();
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

test("reversed stale: A held, expired, B held, A returns first, B wins", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 1")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    const a = deferred<IntakeHit[]>(),
      b = deferred<IntakeHit[]>(),
      insideA = deferred<void>(),
      insideB = deferred<void>();
    const one = new ComicIntakeWorker(state).runDue(async () => {
      insideA.resolve();
      return a.promise;
    });
    await withTimeout(insideA.promise);
    assert.equal(
      await count(
        state,
        "select count(*)::int n from comic_intakes where state='running' and lease_token is not null and lease_until>now()",
      ),
      1,
    );
    await state.pool.query("update comic_intakes set lease_until=now()-interval '1 second'");
    const two = new ComicIntakeWorker(state).runDue(async () => {
      insideB.resolve();
      return b.promise;
    });
    await withTimeout(insideB.promise);
    try {
      a.resolve([hit("Harbor Signal #1", "/expired", 2026)]);
      await withTimeout(one);
    } finally {
      a.resolve([hit("Harbor Signal #1", "/expired", 2026)]);
    }
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    b.resolve([hit("Harbor Signal #1", "/winner", 2026)]);
    await two;
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 1);
    assert.equal(
      (await state.pool.query("select ref from comic_intake_discoveries")).rows[0].ref,
      "/winner",
    );
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ready'"), 1);
  });
});

test("opposite ordering: B completes first, stale A cannot overwrite", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 1")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    const a = deferred<IntakeHit[]>(),
      b = deferred<IntakeHit[]>(),
      insideA = deferred<void>(),
      insideB = deferred<void>();
    const one = new ComicIntakeWorker(state).runDue(async () => {
      insideA.resolve();
      return a.promise;
    });
    await withTimeout(insideA.promise);
    assert.equal(
      await count(
        state,
        "select count(*)::int n from comic_intakes where state='running' and lease_token is not null and lease_until>now()",
      ),
      1,
    );
    await state.pool.query("update comic_intakes set lease_until=now()-interval '1 second'");
    const two = new ComicIntakeWorker(state).runDue(async () => {
      insideB.resolve();
      return b.promise;
    });
    await withTimeout(insideB.promise);
    try {
      b.resolve([hit("Harbor Signal #1", "/winner", 2026)]);
      await withTimeout(two);
      a.resolve([hit("Harbor Signal #1", "/stale", 2026)]);
      await withTimeout(one);
    } finally {
      b.resolve([hit("Harbor Signal #1", "/winner", 2026)]);
      a.resolve([hit("Harbor Signal #1", "/stale", 2026)]);
    }
    assert.equal(
      (await state.pool.query("select ref from comic_intake_discoveries")).rows[0].ref,
      "/winner",
    );
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ready'"), 1);
  });
});

test("failure backoff, no-match, ambiguous, wrong actor, wrong issue stay gated", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([
      msg(1, 42, "Download Harbor Signal comic issue 1"),
      msg(2, 99, "Download Harbor Signal comic issue 1"),
    ]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    let calls = 0;
    await new ComicIntakeWorker(state).runDue(async () => {
      calls++;
      throw Error("https://secret.example?token=abc");
    });
    assert.equal(calls, 1);
    const row = (await state.pool.query("select last_error,next_attempt,state from comic_intakes"))
      .rows[0];
    assert.equal(row.last_error, "PROVIDER_HTTP");
    assert.ok(new Date(row.next_attempt) > new Date());
    await new ComicIntakeWorker(state).runDue(async () => {
      calls++;
      return [hit()];
    });
    assert.equal(calls, 1);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #2")]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #1", "/a", 2024),
      hit("Harbor Signal #1", "/b", 2026),
    ]);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"),
      1,
    );
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
});

test("consume: polite comicbook with # records intake; missing/wrong year held; range hit held", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Please download Harbor Signal comicbook #2")]);
    await consume(state, bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from comic_intakes"), 1);
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #2", "/x", 2024)]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 1);
  });
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 1 (2026)")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #1", "/no-year")]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"), 1);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 1 (2026)")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #1", "/wrong-year", 2025),
    ]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"), 1);
    const asked = (await state.pool.query("select body from telegram_outbox where mid like 'intake:%:choices'")).rows[0].body;
    assert.match(asked, /Harbor Signal \(2025\) #1/);
  });
});
test("range scope via provider HTTP: lone #2 is incomplete, exact #2-4 is gated evidence only", async () => {
  const run = async (item: string, expectReady: boolean) => {
    await withSchema(async (state) => {
      const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #2-4")]);
      await consume(state, bot, new Set(["42"]));
      assert.deepEqual((await state.pool.query("select scope from comic_intakes")).rows[0].scope, {
        kind: "comic",
        issueFrom: 2,
        issueTo: 4,
      });
      const orig = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(
          `<rss version="2.0"><channel><title>Audit fixture</title><item><title>${item}</title><link>https://getcomics.org/other-comics/harbor-signal/</link></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        );
      try {
        await new ComicIntakeWorker(state).runDue();
        assert.equal(
          await count(state, "select count(*)::int n from comic_intake_discoveries"),
          expectReady ? 1 : 0,
        );
        assert.equal(
          await count(state, "select count(*)::int n from comic_intakes where state='ready'"),
          expectReady ? 1 : 0,
        );
        assert.equal(
          await count(state, "select count(*)::int n from requests"),
          expectReady ? 1 : 0,
        );
      } finally {
        globalThis.fetch = orig;
      }
    });
  };
  await run("Harbor Signal #2 (2026)", false);
  await run("Harbor Signal #2-4 (2026)", true);
  await run("Harbor Signal #2-4.5 (2026)", false);
  await run("Harbor Signal #2-4A (2026)", false);
  await run("Harbor Signal #1-4 (2026)", false);
  await run("Harbor Signal #2-3 (2026)", false);
});
test("range scope via callback: wrong year, decimal and single hits are rejected", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal (2026) comic #2-4")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #2-4", "/wrong-year", 2025),
    ]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #2.5-4", "/decimal")]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #2", "/single", 2026)]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
  });
});
test("decimal trailing .5 is not an issue and range hit does not satisfy single", async () => {
  assert.deepEqual(intakeScope("Download Harbor Signal comic #.5"), { kind: "comic" });
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic issue 2")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #1-4", "/range")]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 0);
  });
});

const rssItemsBody = (items: string[]) =>
  '<rss version="2.0"><channel><title>GetComics</title>' +
  items
    .map(
      (title, i) =>
        '<item><title>' + title + '</title><link>https://getcomics.org/other/f-' + i + '/</link></item>',
    )
    .join("") +
  '</channel></rss>';
const emptyHtml = '<html><body><nav class="pagination-noresults"></nav></body></html>';
const filler = Array.from({ length: 10 }, (_, i) => 'Filler ' + i + ' #1 (2020)');

test("lookup uses paged and HTML search variants for real comic titles", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      const q = url.searchParams.get("s");
      const feed = url.searchParams.get("feed") === "rss2";
      const page = Number(url.searchParams.get("paged") ?? "1");
      if (q === "NYX" && feed && page === 1)
        return new Response(rssItemsBody(filler), { headers: { "content-type": "application/rss+xml" } });
      if (q === "NYX 2003" && feed)
        return new Response(rssItemsBody([]), { headers: { "content-type": "application/rss+xml" } });
      if (q === "NYX 2003" && !feed)
        return new Response(emptyHtml, { headers: { "content-type": "text/html" } });
      if (q === "NYX" && feed && page === 2)
        return new Response(rssItemsBody(["NYX #1 – 7 (2003-2005)"]), {
          headers: { "content-type": "application/rss+xml" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.ok(urls.length <= COMIC_INTAKE_LOOKUP_LIMIT, String(urls.length));
    assert.ok(urls.some((u) => new URL(u).searchParams.get("s") === "NYX 2003"));
    assert.ok(urls.some((u) => new URL(u).searchParams.get("paged") === "2"));
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    const row = (
      await state.pool.query(
        "select r.units,t.data from requests r join titles t on t.id=r.title",
      )
    ).rows[0];
    assert.equal(row.data.name, "NYX");
    assert.equal(row.data.year, 2003);
    assert.deepEqual(row.units, [1, 2, 3, 4, 5, 6, 7]);
  });
});

test("lookup stops at the fixed small per-attempt limit and reports no match once", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Star Wars: Darth Vader comic (2017) #1-25")]);
    await consume(state, bot, new Set(["42"]));
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.searchParams.get("feed") === "rss2")
        return new Response(rssItemsBody(filler), { headers: { "content-type": "application/rss+xml" } });
      return new Response(emptyHtml, { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(urls.length, COMIC_INTAKE_LOOKUP_LIMIT);
    const row = (
      await state.pool.query("select state,last_error,attempts from comic_intakes")
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.last_error, "NO_MATCH");
    assert.equal(row.attempts, 1);
    await deliverReplies(state, bot);
    const searching = sends.filter((s) => /No match found yet/.test(s.body));
    assert.equal(searching.length, 1);
    assert.match(searching[0]!.body, /Still looking for/);
    assert.doesNotMatch(searching[0]!.body, /Starting download/);
  });
});

test("collected editions ask with year, format and issues and never auto-start", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download 30 Days of Night comic")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("30 Days of Night (TPB) (2002)", "/other-comics/30-days-tpb-2002/"),
    ]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(await count(state, "select count(*)::int n from searches"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"),
      1,
    );
    const body = (
      await state.pool.query("select body from telegram_outbox where mid like 'intake:%:choices'")
    ).rows[0].body as string;
    assert.match(body, /30 Days of Night/);
    assert.match(body, /2002/);
    assert.match(body, /TPB/);
    assert.match(body, /issues/);
  });
});

test("combined listings ask once and the chosen combination is stored for search", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Civil War comic (2006) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Civil War #1 – 3 (2006)", "/marvel/cw-1-3/"),
      hit("Civil War #4 – 7 (2006)", "/marvel/cw-4-7/"),
    ]);
    assert.equal(await count(state, "select count(*)::int n from requests"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intakes where state='ambiguous'"),
      1,
    );
    const body = (
      await state.pool.query("select body from telegram_outbox where mid like 'intake:%:choices'")
    ).rows[0].body as string;
    assert.match(body, /2006/);
    assert.match(body, /issues/);
    assert.match(body, /#1–7/);
    assert.match(body, /2 listings/);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intake_choices where kind='combo'"),
      1,
    );
    await deliverReplies(state, bot);
    const pick = botFor([msg(2, 42, "3")]);
    await consume(state, pick.bot, new Set(["42"]));
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
    const request = (
      await state.pool.query("select id,units from requests where actor='telegram:42'")
    ).rows[0];
    assert.deepEqual(request.units, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intake_listings where intake_id=(select comic_intake from requests where id=$1)", [request.id]),
      2,
    );
  });
});

test("daily limit message explains the reason and retry time without claiming a download started", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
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
    const row = (
      await state.pool.query(
        "select state,last_error,next_attempt::date>current_date future from comic_intakes",
      )
    ).rows[0];
    assert.equal(row.state, "pending");
    assert.equal(row.last_error, "BUDGET");
    assert.equal(row.future, true);
    await deliverReplies(state, bot);
    const body = sends.map((s) => s.body).join("\n");
    assert.match(body, /daily GetComics request limit is reached/i);
    assert.match(body, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z]{2,5}/);
    assert.doesNotMatch(body, /Starting download/i);
  });
});

test("exact intake search reuses the found listing without a discovery query and keeps detail checks", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Civil War comic (2006) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Civil War #1 – 7 (2006-2007)", "/marvel/civil-war-1-7/"),
    ]);
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    assert.ok(id);
    const urls: string[] = [];
    const orig = globalThis.fetch;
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
      await searches.run(id);
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(urls.length, 1);
    assert.equal(new URL(urls[0]!).searchParams.get("s"), null);
    assert.equal(new URL(urls[0]!).pathname, "/marvel/civil-war-1-7/");
    assert.equal(jobs.length, 0);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      1,
    );
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [id])).rows[0].phase,
      "transferring",
    );
    const asset = (
      await state.pool.query(
        "select a.id from assets a join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units) where r.id=$1 limit 1",
        [id],
      )
    ).rows[0] as { id: string };
    const hash = "b".repeat(64);
    await state.pool.query("update assets set hash=$2 where id=$1", [asset.id, hash]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'verified',1,'{}'::jsonb)",
      [asset.id, hash],
    );
    const orig2 = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (url.origin === "https://getcomics.org" && url.pathname === "/marvel/civil-war-1-7/" && !url.search)
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      const searches = new Searches(state, transport, new Discovery(state), async () => []);
      await searches.run(id);
    } finally {
      globalThis.fetch = orig2;
    }
    assert.equal(jobs.length, 1);
  });
});

test("no-match lookups back off to daily after the first few tries", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt > 1) await state.pool.query("update comic_intakes set next_attempt=now()");
      await new ComicIntakeWorker(state).runDue(async () => []);
      const row = (
        await state.pool.query(
          "select extract(epoch from (next_attempt-now()))::int as delay from comic_intakes",
        )
      ).rows[0] as { delay: number };
      delays.push(Number(row.delay));
    }
    assert.ok(delays[0]! >= 50 && delays[0]! <= 70, String(delays));
    assert.ok(delays[1]! > delays[0]!, String(delays));
    assert.ok(delays[2]! > delays[1]!, String(delays));
    assert.ok(delays[3]! >= 86000, String(delays));
    assert.equal(
      await count(state, "select count(*)::int n from telegram_outbox where mid like 'intake:%:searching'"),
      1,
    );
  });
});

test("exact match on a spent daily limit does not claim a download started and search reports retry time", async () => {
  await withSchema(async (state) => {
    const { bot, sends } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values('getcomics',current_date,90) on conflict(provider,day) do update set used=90",
    );
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-1/"),
    ]);
    await deliverReplies(state, bot);
    const first = sends.map((s) => s.body).join("\n");
    assert.doesNotMatch(first, /Starting download/i);
    assert.match(first, /daily GetComics request limit is reached/i);
    assert.match(first, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z]{2,5}/);
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    assert.ok(id);
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      throw Error("UNEXPECTED_HTTP");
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
      await searches.run(id);
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(calls, 0);
    assert.equal(jobs.length, 0);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "waiting");
    assert.match(row.summary, /Limited search: daily GetComics search limit reached/);
    assert.match(row.summary, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z]{2,5}/);
    assert.equal(
      await count(state, "select count(*)::int n from search_alerts where request=$1 and body like '%daily GetComics search limit reached%'", [id]),
      1,
    );
  });
});

test("pre-0131 pending intake search still reuses its recorded discovery without a new query", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    const intake = (await state.pool.query("select id from comic_intakes")).rows[0].id;
    await state.pool.query("insert into titles(id,data) values($1,$2)", [
      "legacy-harbor",
      { id: "legacy-harbor", name: "Harbor Signal", year: 2026, kind: "comic", aliases: [] },
    ]);
    const request = (
      await state.pool.query(
        "insert into requests(actor,title,season,units,auto_approve,comic_intake) values('telegram:42','legacy-harbor',1,'{1}',true,$1) returning id",
        [intake],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into assets(title,season,unit,state) values('legacy-harbor',1,1,'needs_source')",
    );
    await state.pool.query(
      "insert into searches(request,phase,enabled,expires) values($1,'searching',true,now()+interval '30 days')",
      [request],
    );
    await state.pool.query(
      "update comic_intakes set state='ready',classification='exact',request=$2 where id=$1",
      [intake, request],
    );
    await state.pool.query(
      "insert into comic_intake_discoveries(intake_id,provider,name,year,ref,query) values($1,'getcomics','Harbor Signal #1 (2026)',2026,'/other-comics/harbor-signal-1/','Harbor Signal')",
      [intake],
    );
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.origin === "https://getcomics.org" && url.pathname === "/other-comics/harbor-signal-1/" && !url.search)
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      const searches = new Searches(
        state,
        { async transfer() { return "bound"; }, async stop() {} },
        new Discovery(state),
        async () => [],
      );
      await searches.run(request);
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(urls.length, 1);
    assert.equal(new URL(urls[0]!).searchParams.get("s"), null);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [request]),
      1,
    );
  });
});

test("a chosen combination uses both recorded listings without a discovery query", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Civil War comic (2006) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Civil War #1 \u2013 3 (2006)", "/marvel/cw-1-3/"),
      hit("Civil War #4 \u2013 7 (2006)", "/marvel/cw-4-7/"),
    ]);
    await deliverReplies(state, bot);
    const pick = botFor([msg(2, 42, "3")]);
    await consume(state, pick.bot, new Set(["42"]));
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.origin === "https://getcomics.org" && !url.search && /^\/marvel\/cw-/.test(url.pathname))
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      const searches = new Searches(
        state,
        { async transfer() { return "bound"; }, async stop() {} },
        new Discovery(state),
        async () => [],
      );
      await searches.run(id);
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(urls.length, 2);
    assert.ok(urls.every((u) => new URL(u).searchParams.get("s") === null));
    const row = (
      await state.pool.query("select phase from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      2,
    );
  });
});

test("dead recorded listing is remembered as rejected and next pass searches GetComics and Prowlarr", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download Harbor Signal comic #1")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("Harbor Signal #1 (2026)", "/other-comics/harbor-signal-1/"),
    ]);
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    const previous = process.env.PROWLARR_KEY;
    process.env.PROWLARR_KEY = "test-key";
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.origin === "https://getcomics.org" && url.pathname === "/other-comics/harbor-signal-1/" && !url.search)
        return new Response("<html><body>Gone</body></html>", {
          headers: { "content-type": "text/html" },
        });
      if (url.origin === "https://getcomics.org") {
        if (url.searchParams.get("feed") === "rss2")
          return new Response('<rss version="2.0"><channel><title>GetComics</title></channel></rss>', {
            headers: { "content-type": "application/rss+xml" },
          });
        return new Response(emptyHtml, { headers: { "content-type": "text/html" } });
      }
      if (url.origin === "http://127.0.0.1:9696") {
        if (url.pathname === "/api/v1/indexer")
          return Response.json([{ id: 7, protocol: "torrent", enable: true, name: "1337x" }]);
        return Response.json([]);
      }
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    try {
      const searches = new Searches(
        state,
        { async transfer() { return "bound"; }, async stop() {} },
        new Discovery(state),
        async () => [],
      );
      await searches.run(id);
      assert.equal(
        await count(state, "select count(*)::int n from discoveries where request=$1 and rejected", [id]),
        1,
      );
      assert.equal(
        urls.filter((u) => new URL(u).pathname === "/other-comics/harbor-signal-1/").length,
        1,
      );
      await state.pool.query("update searches set due=now() where request=$1", [id]);
      urls.length = 0;
      await searches.run(id);
    } finally {
      globalThis.fetch = orig;
      if (previous === undefined) delete process.env.PROWLARR_KEY;
      else process.env.PROWLARR_KEY = previous;
    }
    assert.ok(
      urls.some(
        (u) => new URL(u).origin === "https://getcomics.org" && new URL(u).searchParams.get("s"),
      ),
    );
    assert.ok(
      urls.some(
        (u) => new URL(u).origin === "http://127.0.0.1:9696" && new URL(u).pathname === "/api/v1/indexer",
      ),
    );
    assert.equal(
      urls.filter((u) => new URL(u).pathname === "/other-comics/harbor-signal-1/").length,
      0,
    );
  });
});

test("daily limit retry time follows the database time zone", async () => {
  await withSchema(async (state) => {
    await state.pool.query("set timezone='Asia/Tokyo'");
    const expected = (
      await state.pool.query(
        "select to_char(date_trunc('day', now()) + interval '1 day', 'YYYY-MM-DD HH24:MI TZ') as at",
      )
    ).rows[0].at as string;
    assert.match(expected, /JST$/);
    const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values('getcomics',current_date,90) on conflict(provider,day) do update set used=90",
    );
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw Error("UNEXPECTED_HTTP");
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
    } finally {
      globalThis.fetch = orig;
    }
    const body = (
      await state.pool.query("select body from telegram_outbox where mid like 'intake:%:budget'")
    ).rows[0].body as string;
    assert.ok(body.includes(expected), body);
    assert.doesNotMatch(body, /\bUTC\b/);
  });
});

test("share-limited comic lookup retries the same day after budget frees", async () => {
  const previousBudget = process.env.GETCOMICS_BUDGET;
  process.env.GETCOMICS_BUDGET = "2";
  try {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    for (let index = 0; index < 12; index++) {
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',1,now()+interval '30 minutes',now()+interval '30 days')",
        ["Waiting Intake " + index, "waitingintake" + index, "waiting-intake-" + index],
      );
    }
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls++;
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      return url.searchParams.get("feed") === "rss2"
        ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
        : new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
      const row = (
        await state.pool.query(
          "select last_error,extract(epoch from (next_attempt-now()))::int as delay from comic_intakes where actor='telegram:42'",
        )
      ).rows[0] as { last_error: string; delay: number };
      assert.equal(row.last_error, "BUDGET_SHARE");
      assert.ok(row.delay > 0 && row.delay <= 120, String(row.delay));
      const body = (
        await state.pool.query("select body from telegram_outbox where mid like 'intake:%:budget-share'")
      ).rows[0].body as string;
      assert.match(body, /reserved for other work/);
      const before = calls;
      await state.pool.query("update comic_intakes set state='ready' where actor='local'");
      await state.pool.query("update comic_intakes set next_attempt=now() where actor='telegram:42'");
      await new ComicIntakeWorker(state).runDue();
      assert.ok(calls > before, "lookup should retry and query after the share frees");
    } finally {
      globalThis.fetch = orig;
    }
  });
  } finally {
    if (previousBudget === undefined) delete process.env.GETCOMICS_BUDGET;
    else process.env.GETCOMICS_BUDGET = previousBudget;
  }
});

test("refused new comic intake stays new across midnight and uses the new pool", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
    await consume(state, bot, new Set(["42"]));
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,90),('getcomics:new',current_date,60),('getcomics:repeat',current_date,30)",
    );
    let calls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls++;
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      return url.searchParams.get("feed") === "rss2"
        ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
        : new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch;
    try {
      await new ComicIntakeWorker(state).runDue();
      const row = (
        await state.pool.query(
          "select attempts,last_error,state,next_attempt::date>current_date future from comic_intakes where actor='telegram:42'",
        )
      ).rows[0] as {
        attempts: number;
        last_error: string;
        state: string;
        future: boolean;
      };
      assert.equal(row.last_error, "BUDGET");
      assert.equal(row.state, "pending");
      assert.equal(row.attempts, 0);
      assert.equal(row.future, true);
      assert.equal(calls, 0);
      for (const table of [
        "discovery_shared_budget",
        "comic_intake_budget",
        "discovery_clock",
        "search_cache",
      ])
        await state.pool.query("delete from " + table);
      await state.pool.query("update comic_intakes set next_attempt=now() where actor='telegram:42'");
      await new ComicIntakeWorker(state).runDue();
      assert.ok(calls > 0, "new intake should query after midnight");
      const budgets = (
        await state.pool.query(
          "select provider,used from discovery_shared_budget where day=current_date and provider in ('getcomics:new','getcomics:repeat')",
        )
      ).rows as { provider: string; used: number }[];
      assert.ok((budgets.find((entry) => entry.provider === "getcomics:new")?.used ?? 0) > 0);
      assert.equal(budgets.find((entry) => entry.provider === "getcomics:repeat")?.used ?? 0, 0);
      const after = (
        await state.pool.query("select attempts from comic_intakes where actor='telegram:42'")
      ).rows[0] as { attempts: number };
      assert.equal(after.attempts, 1);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

test("intake with a real provider request keeps its attempt when BUDGET_SHARE stops the next fetch", async () => {
  const previousBudget = process.env.GETCOMICS_BUDGET;
  process.env.GETCOMICS_BUDGET = "90";
  try {
    await withSchema(async (state) => {
      const { bot } = botFor([msg(1, 42, "Download NYX comic (2003) #1-7")]);
      await consume(state, bot, new Set(["42"]));
      for (let index = 0; index < 22; index++) {
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,lease_until) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'running',2,date_trunc('day',now())+interval '23 hours',now()+interval '30 days',now()+interval '1 hour')",
          ["Waiting Repeat " + index, "waitingrepeat" + index, "waiting-repeat-" + index],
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
        return url.searchParams.get("feed") === "rss2"
          ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
          : new Response("<html><body>No results</body></html>", { status: 200 });
      }) as typeof fetch;
      try {
        await new ComicIntakeWorker(state).runDue();
        assert.equal(calls, 1, "only the first provider request may run");
        const row = (
          await state.pool.query(
            "select attempts,last_error,state,extract(epoch from (next_attempt-now()))::int as delay from comic_intakes where actor='telegram:42'",
          )
        ).rows[0] as { attempts: number; last_error: string; state: string; delay: number };
        assert.equal(row.state, "pending");
        assert.equal(row.last_error, "BUDGET_SHARE");
        assert.equal(row.attempts, 1, "real provider request must remain an attempt");
        assert.ok(row.delay > 0 && row.delay <= 120, String(row.delay));
        const budgets = (
          await state.pool.query(
            "select provider,used from discovery_shared_budget where day=current_date and provider in ('getcomics','getcomics:new','getcomics:repeat')",
          )
        ).rows as { provider: string; used: number }[];
        assert.equal(budgets.find((entry) => entry.provider === "getcomics")?.used, 30);
        assert.equal(budgets.find((entry) => entry.provider === "getcomics:new")?.used, 30);
        assert.equal(budgets.find((entry) => entry.provider === "getcomics:repeat")?.used, 0);
        assert.ok((budgets.find((entry) => entry.provider === "getcomics")?.used ?? 0) <= 90);
        await new ComicIntakeWorker(state).runDue();
        assert.equal(calls, 1, "no tight retry loop before next_attempt");
        assert.equal(
          (
            await state.pool.query(
              "select attempts from comic_intakes where actor='telegram:42'",
            )
          ).rows[0].attempts,
          1,
        );
      } finally {
        globalThis.fetch = orig;
      }
    });
  } finally {
    if (previousBudget === undefined) delete process.env.GETCOMICS_BUDGET;
    else process.env.GETCOMICS_BUDGET = previousBudget;
  }
});

test("choosing a collected edition from the question approves that exact listing", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download 30 Days of Night comic")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("30 Days of Night (TPB) (2002)", "/other-comics/30-days-of-night-tpb-2002/"),
    ]);
    await deliverReplies(state, bot);
    const yes = botFor([msg(2, 42, "yes")]);
    await consume(state, yes.bot, new Set(["42"]));
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    assert.ok(id);
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (
        url.origin === "https://getcomics.org" &&
        url.pathname === "/other-comics/30-days-of-night-tpb-2002/" &&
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
      await searches.run(id);
    } finally {
      globalThis.fetch = orig;
    }
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "transferring");
    assert.match(row.summary, /chosen comic listing/);
    assert.doesNotMatch(row.summary, /Review source|Automatic approval skipped/);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      1,
    );
    assert.equal(jobs.length, 0);
    const asset = (
      await state.pool.query(
        "select a.id from assets a join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units) where r.id=$1 limit 1",
        [id],
      )
    ).rows[0] as { id: string };
    const hash = "c".repeat(64);
    await state.pool.query("update assets set hash=$2 where id=$1", [asset.id, hash]);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'verified',1,'{}'::jsonb)",
      [asset.id, hash],
    );
    const orig2 = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (
        url.origin === "https://getcomics.org" &&
        url.pathname === "/other-comics/30-days-of-night-tpb-2002/" &&
        !url.search
      )
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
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
      await searches.run(id);
    } finally {
      globalThis.fetch = orig2;
    }
    assert.equal(jobs.length, 1);
  });
});

test("a chosen listing whose later content differs asks again instead of auto-approving", async () => {
  await withSchema(async (state) => {
    const { bot } = botFor([msg(1, 42, "Download 30 Days of Night comic")]);
    await consume(state, bot, new Set(["42"]));
    await new ComicIntakeWorker(state).runDue(async () => [
      hit("30 Days of Night (TPB) (2002)", "/other-comics/30-days-of-night-tpb-2002/"),
    ]);
    await deliverReplies(state, bot);
    const yes = botFor([msg(2, 42, "yes")]);
    await consume(state, yes.bot, new Set(["42"]));
    const id = (
      await state.pool.query("select id from requests where actor='telegram:42'")
    ).rows[0].id as string;
    const jobs: Job[] = [];
    const searches = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "bound";
        },
        async stop() {},
      },
      {
        collect: async () => ({
          hits: [hit("30 Days of Night (TPB) (2002)", "/other-comics/different-tpb/")],
          notes: [],
        }),
      } as never,
      async () => [],
    );
    await searches.run(id);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [id])
    ).rows[0];
    assert.equal(row.phase, "review");
    assert.match(row.summary, /does not match the chosen listing/);
    assert.match(row.summary, /Review source|Approve once/);
    assert.equal(jobs.length, 0);
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [id]),
      0,
    );
  });
});

test("Y: The Last Man complete pack is selected automatically, downloads and imports exactly one copy", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "comic:y-the-last-man-2002",
      kind: "comic" as const,
      name: "Y: The Last Man",
      year: 2002,
      aliases: ["Y The Last Man"],
      finished: true,
      released: 60,
    };
    await state.pool.query("insert into titles(id,data) values($1,$2::jsonb)", [
      title.id,
      JSON.stringify(title),
    ]);
    const request = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,array[1,2,3]) returning id",
        [title.id],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into assets(title,season,unit,state) select $1,1,n,'needs_source' from unnest(array[1,2,3]) n",
      [title.id],
    );
    await state.pool.query("insert into searches(request,enabled) values($1,true)", [request]);
    const listing = {
      provider: "getcomics",
      ref: "/other-comics/y-the-last-man-1-60-volume-1-10-extras-free-download/",
      name: "Y \u2013 The Last Man #1 \u2013 60 + TPB Vol. 1 \u2013 10 + Extras (2003-2008)",
      bytes: 2400000000,
      issuer: "The Comic Guy",
    };
    const discovery = { collect: async () => ({ hits: [listing], notes: [] }) } as never;
    const noJobs: Job[] = [];
    const firstTransport: Transport = {
      async transfer(job) { noJobs.push(job); return "bound"; },
      async stop() {},
    };
    const firstSearch = new Searches(state, firstTransport, discovery, async () => []);
    await firstSearch.run(request);
    assert.equal(
      await count(state, "select count(*)::int n from comic_intake_questions"),
      0,
    );
    assert.equal(
      await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [request]),
      1,
    );
    const sample = unzipSync(await generateBook({ ...title, id: "demo", generated: true }, 1));
    const samplePages = Object.entries(sample)
      .filter(([name]) => /\.(?:jpe?g|png|webp)$/i.test(name))
      .map(([, bytes]) => bytes);
    const packFiles: Record<string, Uint8Array> = {};
    for (let page = 0; page < 900; page++)
      packFiles[String(page + 1).padStart(4, "0") + ".jpg"] = samplePages[page % samplePages.length]!;
    packFiles["ComicInfo.xml"] = strToU8(
      "<ComicInfo><Series>Y: The Last Man</Series><Number>1</Number><Year>2002</Year><PageCount>900</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    );
    const book = Buffer.from(zipSync(packFiles, { level: 0, mtime: new Date(2020, 0, 1) }));
    const sha = digest(book);
    const base = await realpath(await mkdtemp(join(tmpdir(), "mm-y-last-man-")));
    for (const dir of ["Downloads/Complete", "Downloads/Incomplete", "Processing", "Quarantine", "Library"])
      await mkdir(join(base, dir), { recursive: true });
    const dest = bookPath({ ...title, volumesOnly: true }, 1);
    await mkdir(join(base, ...dest.parts), { recursive: true });
    const storage = new Storage(base);
    storage.verify = async () => ({ free: 10 ** 12, total: 2 * 10 ** 12 });
    const http = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin === "https://getcomics.org" && url.pathname === listing.ref)
        return new Response('<a href="https://pixeldrain.com/u/Test1234">mirror</a>', {
          headers: { "content-type": "text/html" },
        });
      if (url.href === "https://pixeldrain.com/api/file/Test1234/info")
        return Response.json({ name: "y-the-last-man.cbz", size: book.length, hash_sha256: sha });
      if (url.href === "https://pixeldrain.com/api/file/Test1234")
        return new Response(new Uint8Array(book), {
          status: 200,
          headers: { "content-length": String(book.length) },
        });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const pipeline = new Pipeline(state, { verify: async () => true } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;
    const acquisition = new Acquisition(state, storage, undefined, http);
    const engine = new Searches(state, acquisition, discovery, async () => []);
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
        const bound = await count(
          state,
          "select count(*)::int n from acquisition_steps where request=$1 and state='bound'",
          [request],
        );
        if (bound) break;
      }
      const step = (
        await state.pool.query("select asset,state,error from acquisition_steps where request=$1", [request])
      ).rows[0] as { asset: string; state: string; error: string | null };
      const diag = (
        await state.pool.query(
          "select s.phase,s.summary,s.revision,(select string_agg(code||':'||left(detail,120),' | ') from (select code,detail from search_log where request=$1 order by id desc limit 6) l) logs from searches s where s.request=$1",
          [request],
        )
      ).rows[0];
      assert.equal(step.state, "bound", JSON.stringify({ step, diag }));
      await pipeline.process(step.asset);
      const assets = (
        await state.pool.query(
          "select unit,state,covered_by from assets where title=$1 order by unit",
          [title.id],
        )
      ).rows as Array<{ unit: number; state: string; covered_by: string | null }>;
      assert.equal(assets.length, 60);
      assert.deepEqual(assets.slice(0, 3).map((a) => a.state), ["available", "available", "available"]);
      assert.ok(assets.slice(0, 3).every((a) => a.covered_by === null || a.covered_by === step.asset));
      assert.equal(assets[0]!.state, "available");
      assert.equal(assets.filter((a) => a.state === "available" && a.covered_by === null).length, 1);
      assert.equal(
        await count(state, "select count(*)::int n from sources where asset=$1", [step.asset]),
        1,
      );
      assert.equal(
        await count(state, "select count(*)::int n from requests where title=$1", [title.id]),
        1,
      );
      assert.equal(
        await count(state, "select count(*)::int n from searches where request=$1 and phase='complete'", [request]),
        0,
      );
    } finally {
      await pipeline.close();
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});