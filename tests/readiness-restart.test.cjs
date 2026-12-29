"use strict";
// Each phase runs in a fresh process with the same disposable PostgreSQL
// database and Memurai. Telegram delivery and provider HTTP are fixtures.
const { spawnSync } = require("node:child_process");
const assert = require("node:assert/strict");
const test = require("node:test");
const { isolate } = require("../scripts/readiness-queue.cjs");

async function exercise(phase) {
  const { seen, pg, queue } = isolate();
  const { State } = require("../dist/packages/core/state.js");
  const { consume } = require("../dist/packages/core/telegram.js");
  const { Pipeline } = require("../dist/packages/core/worker.js");
  assert.equal(process.env.METRON_USERNAME, undefined);
  assert.equal(process.env.TELEGRAM_TOKEN, undefined);
  const state = new State();
  let replies = 0,
    hits = 0;
  const unexpected = [];
  const update = {
    update_id: 701,
    message: {
      from: { id: 42 },
      chat: { id: 42, type: "private" },
      text: "Download Harbor Signal comic #1",
    },
  };
  const bot = {
    async poll() {
      return [update, update];
    },
    async send(actor, text) {
      assert.equal(actor, "telegram:42");
      assert.match(text, /Discovery started|Starting download|Looking for/i);
      replies++;
    },
  };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1" && url.port === "8080") throw Error("AI_OFFLINE");
    if (
      url.origin === "https://getcomics.org" &&
      url.searchParams.get("feed") === "rss2" &&
      (url.searchParams.get("s") ?? "").startsWith("Harbor Signal")
    ) {
      hits++;
      return new Response(
        '<rss version="2.0"><channel><title>Controlled feed</title><item><title>Harbor Signal #1 (2026)</title><link>https://getcomics.org/other-comics/harbor-signal-1/</link></item></channel></rss>',
        { headers: { "content-type": "application/rss+xml" } },
      );
    }
    if (url.origin === "https://getcomics.org" && url.pathname === "/other-comics/harbor-signal-1/") {
      return new Response(
        '<html><body><a href="https://getcomics.org/dls/abcd1234">Download</a></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    }
    unexpected.push(url.href);
    throw Error("READINESS_NETWORK_BLOCKED");
  };
  try {
    await consume(state, bot, new Set(["42"]));
    assert.equal(replies, phase === "recover" ? 0 : 1);
    if (phase !== "intake") {
      const worker = new Pipeline(state);
      try {
        await worker.run(true);
        assert.equal(await worker.queue.getJobSchedulersCount(), 1);
        const schedulers = await worker.queue.getJobSchedulers();
        assert.equal(schedulers[0].name, "monitor");
        assert.equal(Number(schedulers[0].every), 3600000);
        assert.equal(await worker.queue.getFailedCount(), 0);
      } finally {
        await worker.close();
      }
      assert.ok(seen.has(queue));
    }
    const result = (
      await state.pool.query(
        "select (select count(*)::int from comic_intakes) as intakes,(select count(*)::int from comic_intake_discoveries) as discoveries,(select count(*)::int from requests) as requests,(select count(*)::int from assets) as assets,(select coalesce(sum(used),0)::int from comic_intake_budget) as budget,(select pointer::int from offsets where channel='telegram') as offset_value",
      )
    ).rows[0];
    const done = Number(phase !== "intake");
    assert.deepEqual(result, {
      intakes: 1,
      discoveries: done,
      requests: done,
      assets: done,
      budget: done,
      offset_value: 702,
    });
    assert.ok(seen.has(pg));
    // A matched intake reuses its recorded listing, so replay performs no new
    // GetComics discovery query; only the first lookup counts as a hit.
    if (phase === "replay") assert.equal(hits, 0);
    else assert.equal(hits, phase === "recover" ? 1 : 0);
    assert.equal(unexpected.length, 0);
    console.log("QUEUE_PHASE", JSON.stringify({ phase, replies, hits, ...result, scheduler: done }));
  } finally {
    await state.close();
  }
}
const phase = process.argv[2];
if (["intake", "recover", "replay"].includes(phase)) {
  exercise(phase).catch((e) => {
    console.error(
      "QUEUE_PHASE_ERROR",
      phase,
      e.code || e.name,
      /readiness-restart\.test\.cjs:(\d+)/.exec(e.stack || "")?.[1] || 0,
      /^[A-Z_]{3,70}$/.test(e.message) ? e.message : "",
    );
    process.exitCode = 1;
  });
} else {
  test("Telegram intake survives a process restart and a real queue consumer restart exactly once", () => {
    assert.ok(
      process.env.READINESS_QUEUE_PORT && process.env.READINESS_PG_PORT,
      "Use the queue readiness launcher",
    );
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const step of ["intake", "recover", "replay"]) {
      const result = spawnSync(process.execPath, [__filename, step], {
        env,
        timeout: 45000,
        windowsHide: true,
        encoding: "utf8",
      });
      const text = (result.stdout || "") + (result.stderr || "");
      for (const line of text.split(/\r?\n/)) if (/^QUEUE_PHASE(_ERROR)? /.test(line)) console.log(line);
      assert.equal(result.status, 0, step + " failed: " + (result.error?.code || "child"));
      assert.ok(text.includes("QUEUE_PHASE {"), step);
    }
  });
}
