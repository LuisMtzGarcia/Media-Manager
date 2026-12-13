import test from "node:test";
import assert from "node:assert/strict";
import { Diagnostics } from "../packages/core/diagnostics";
import { State } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Discovery } from "../packages/core/discovery";
import { Searches } from "../packages/core/search";
import { manifest } from "../packages/core/grants";
import { deliverAlerts } from "../packages/core/controls";

async function sandbox(fn: (s: State) => Promise<void>) {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.migrate();
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  try {
    await s.migrate();
    await fn(s);
  } finally {
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
}
test("review is actor scoped, gated by permission, separate pack consent, activation and revocation", () =>
  sandbox(async (s) => {
    const r = new Requests(s);
    const actor = "telegram:101";
    const ask = async (text: string) => (await r.handle(actor, crypto.randomUUID(), text)).text;
    await ask("Download Superior Spider-Man 2013 issue 1");
    const id = (await r.handle(actor, "yes", "yes")).request;
    assert.ok(id);
    const release = {
      title: "superior-2013",
      kind: "comic",
      year: 2013,
      season: 1,
      unit: 1,
      name: "Authorized collected archive",
      issuer: "Publisher",
      authorized: true,
      bytes: 100,
      sha256: "a".repeat(64),
      via: { type: "local", file: "archive.zip" },
      archive: { format: "zip", member: "001.cbz", sha256: "b".repeat(64) },
    };
    let count = 0;
    const engine = new Searches(
      s,
      {
        transfer: async (_, active) => {
          assert.ok(await active());
          count++;
          return "bound";
        },
        stop: async () => {},
      },
      undefined,
      async () => manifest([release]),
    );
    await engine.run(id);
    const result = await ask("/results " + id);
    assert.match(result, /100 bytes/);
    const key = (await s.pool.query("select key from discoveries")).rows[0].key.slice(0, 12);
    assert.match((await r.handle("other", "other", "/results " + id)).text, /unique/);
    const args = id.slice(0, 8) + " " + key;
    await ask("/acquire " + id);
    await engine.run(id);
    await ask("/trust " + args);
    await engine.run(id);
    await ask("/revoke " + args);
    await ask("/pack " + args);
    await engine.run(id);
    assert.equal(count, 0);
    await ask("/approve " + args);
    await Promise.all([engine.run(id), engine.run(id)]);
    assert.equal(count, 1);
    assert.match(await ask("/history " + id), /Selected/);
    assert.ok((await ask("/why " + args)).includes("Publisher"));
    const diag = new Diagnostics(s);
    const events = await diag.report({ view: "trace", trace: id });
    assert.ok(
      Array.isArray(events) && events.some((e) => e.code === "PLANNED" && e.source === "search"),
    );
    const pending = await diag.report({ view: "searches", trace: id });
    assert.ok(Array.isArray(pending) && pending[0].enabled);
    const transfer = await diag.report({ view: "transfers", trace: id });
    assert.ok(Array.isArray(transfer) && transfer[0].state === "bound" && !transfer[0].stalled);
    assert.deepEqual(await diag.report({ view: "transfers", trace: crypto.randomUUID() }), []);
    assert.deepEqual(await diag.report({ view: "searches", offset: 1, limit: 1 }), []);
    assert.doesNotMatch(
      JSON.stringify([events, pending, transfer]),
      /Publisher|telegram:101|archive.zip|issuer|detail|summary|source_name|infoHash/i,
    );
    let alerts = 0;
    await deliverAlerts(s, async (a) => {
      assert.equal(a, actor);
      alerts++;
    });
    assert.ok(alerts > 0);
    await ask("/cancel " + id);
    assert.deepEqual(await engine.due(), []);
  }));
test("daily retries expire, retry reopens and layout drift opens independent breaker", () =>
  sandbox(async (s) => {
    const r = new Requests(s);
    await r.handle("local", "1", "Download Transformers 2007");
    const id = (await r.handle("local", "2", "yes")).request;
    assert.ok(id);
    let calls = 0;
    const source = new Discovery(s, async () => {
      calls++;
      return new Response("invalid");
    });
    source.collect = async () => ({ hits: [], notes: ["no result"] });
    const ask = async (input: string) => (await r.handle("local", crypto.randomUUID(), input)).text;
    const engine = new Searches(
      s,
      { transfer: async () => assert.fail(), stop: async () => {} },
      source,
      async () => [],
    );
    await engine.run(id);
    assert.equal(
      (
        await s.pool.query(
          "select * from searches where due>now()+interval '23 hours' and phase='waiting'",
        )
      ).rowCount,
      1,
    );
    await s.pool.query("update searches set expires=now()-interval '1 second'");
    await engine.run(id);
    assert.equal((await s.pool.query("select phase from searches")).rows[0].phase, "expired");
    await r.handle("local", "3", "/retry " + id);
    assert.equal((await engine.due()).length, 1);
    source.collect = async () => ({
      hits: [{ provider: "prowlarr", name: "Transformers 2007", ref: "123", infoHash: "a".repeat(40) }],
      notes: [],
    });
    await engine.run(id);
    const key = (await s.pool.query("select key from discoveries")).rows[0].key;
    const draft = JSON.parse(
      (await ask("/template " + id + " " + key + " 1")).split("\n").slice(1).join("\n"),
    );
    assert.equal(draft.authorized, false);
    assert.equal(draft.via.hash, "a".repeat(40));
    assert.equal(draft.year, 2007);
    assert.throws(() => manifest([draft]));
    assert.match(await ask("/trust " + id + " " + key), /Discovery only/);
    const invoke = () =>
      source.fetchPage(id, "test-feed", "https://example.invalid", () => {
        throw Error("bad");
      });
    for (let i = 0; i < 3; i++) await assert.rejects(invoke(), /LAYOUT_CHANGED/);
    await assert.rejects(invoke(), /COOLDOWN/);
    assert.equal(calls, 3);
    await source.fetchPage(id, "test-html", "https://example.invalid", () => []);
    await source.fetchPage(id, "test-html", "https://example.invalid", () => []);
    assert.equal(calls, 4);
    const health = await new Diagnostics(s).report({ view: "providers", limit: 1 });
    assert.ok(
      Array.isArray(health) &&
        health.length === 1 &&
        health[0].provider === "test-feed" &&
        health[0].last_error === "LAYOUT_CHANGED",
    );
  }));
test("failed trusted releases fall back in quality order, then expand discovery without reviving a rejection", () =>
  sandbox(async (s) => {
    const r = new Requests(s),
      actor = "local";
    const ask = async (text: string) => r.handle(actor, crypto.randomUUID(), text);
    await ask("Download Superior Spider-Man 2013 issue 1");
    const id = (await ask("yes")).request;
    assert.ok(id);
    const entries = manifest(
      [10, 20].map((quality) => ({
        title: "superior-2013",
        year: 2013,
        kind: "comic",
        season: 1,
        unit: 1,
        name: "Issue " + quality,
        authorized: true,
        bytes: 90,
        issuer: "Example",
        via: { type: "local", file: "comic" + quality + ".cbz" },
        sha256: String(quality).repeat(32),
        quality,
      })),
    );
    const discovery = new Discovery(s);
    let searches = 0;
    discovery.collect = async () => {
      searches++;
      return {
        hits: [
          { provider: "getcomics", ref: "/test/alternative/", name: "Superior Spider-Man #1 (2013)" },
        ],
        notes: [],
      };
    };
    const transfers: number[] = [];
    const engine = new Searches(
      s,
      {
        transfer: async (job) => {
          transfers.push(Number(job.rule.quality));
          throw Error("CHECKSUM");
        },
        stop: async () => {},
      },
      discovery,
      async () => entries,
    );
    await engine.run(id);
    const key = (await s.pool.query("select key from discoveries order by priority limit 1")).rows[0]
      .key;
    await ask("/trust " + id + " " + key);
    await ask("/acquire " + id);
    for (let i = 0; i < 4; i++) {
      await s.pool.query("update searches set due=now()");
      await engine.run(id);
    }
    assert.deepEqual(transfers, [20, 10]);
    assert.equal(searches, 1);
    assert.equal((await s.pool.query("select phase from searches")).rows[0].phase, "review");
    assert.equal((await s.pool.query("select * from discoveries where rejected")).rowCount, 2);
  }));
test("provider failure still searches aliases, packs, alternate indexers and the web without sending grants", () =>
  sandbox(async (s) => {
    const oldP = process.env.PROWLARR_KEY,
      oldW = process.env.BRAVE_SEARCH_KEY;
    process.env.PROWLARR_KEY = "private-test";
    process.env.BRAVE_SEARCH_KEY = "private-web";
    try {
      const d = new Discovery(s);
      const urls: URL[] = [];
      d.fetchPage = async (_request, provider, url, parse, headers) => {
        urls.push(new URL(url));
        if (provider.startsWith("getcomics")) throw Error("ACCESS_REQUIRED");
        if (provider === "prowlarr-directory")
          return parse(
            JSON.stringify([
              { id: 4, protocol: "torrent", enable: true, name: "Example" },
              { id: 5, protocol: "torrent", enable: false, name: "Disabled" },
            ]),
          );
        if (provider === "web") {
          assert.equal(headers?.["X-Api-Key"], undefined);
          return parse(
            JSON.stringify({
              web: {
                results: [{ url: "https://example.org/item?secret=abc", title: "Signal Harbor #1" }],
              },
            }),
          );
        }
        assert.equal(headers?.["X-Api-Key"], "private-test");
        return parse("[]");
      };
      const result = await d.collect(
        crypto.randomUUID(),
        {
          data: { id: "a", name: "Signal Harbor", aliases: ["Port Signals"], kind: "comic", year: 2026 },
          season: 1,
          units: [1],
        },
        async () => true,
      );
      assert.ok(urls.some((u) => u.searchParams.get("query") === "Port Signals"));
      assert.ok(urls.some((u) => u.searchParams.get("query") === "Signal Harbor Complete"));
      assert.ok(urls.every((u) => !u.searchParams.getAll("indexerIds").includes("5")));
      assert.ok(result.hits.some((h) => h.origin === "example.org" && !h.grant));
      assert.doesNotMatch(JSON.stringify(result), /secret|private-test|private-web/);
    } finally {
      if (oldP === undefined) delete process.env.PROWLARR_KEY;
      else process.env.PROWLARR_KEY = oldP;
      if (oldW === undefined) delete process.env.BRAVE_SEARCH_KEY;
      else process.env.BRAVE_SEARCH_KEY = oldW;
    }
  }));
