import assert from "node:assert/strict";
import test from "node:test";
import { State } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { consume, type Messenger, type Update } from "../packages/core/telegram";
import { ComicIntakeWorker, intakeScope, type IntakeHit } from "../packages/core/comic-intake";
import { Discovery } from "../packages/core/discovery";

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
    await state.pool.query("update comic_intakes set next_attempt=now()");
    await new ComicIntakeWorker(state).runDue(async () => [hit("Harbor Signal #1", "/ok", 2026)]);
    assert.equal(await count(state, "select count(*)::int n from comic_intake_discoveries"), 1);
    assert.equal(await count(state, "select count(*)::int n from requests"), 1);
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
