import test from "node:test";
import assert from "node:assert/strict";
import { State } from "../packages/core/state";
import type { Title } from "../packages/core/catalog";
import { Discovery, archiveQueries, archiveResults, searchUrl } from "../packages/core/discovery";
import { rss } from "../packages/core/listings";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";

// Opt in only. One live metadata query per scenario. Reuse it for authorization checks.
test("five live discovery samples reach review only, with no jobs, permissions or imports", {
  timeout: 150000,
}, async (t) => {
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  try {
    await s.migrate();
    const r = new Requests(s),
      adapter = new Discovery(s);
    const samples: [Title["kind"], string, number, string][] = [
      ["comic", "Superior Spider-Man", 2013, "Superior Spider-Man 2013"],
      ["manga", "One Piece", 1997, "One Piece v01"],
      ["anime", "Frieren", 2023, "Frieren S01E01"],
      ["movie", "Big Buck Bunny", 2008, ""],
      ["tv", "Computer Chronicles", 1983, ""],
    ];
    for (const [kind, name, year, q] of samples) {
      const data: Title = {
        id: "example-" + kind,
        kind,
        name,
        year,
        aliases: ["The " + name],
        released: 1,
        ...(kind === "anime" || kind === "tv" ? { seasons: [{ total: 1, released: 1 }] } : {}),
      };
      await s.tx((db) => s.put(db, data));
      const actor = "sample-" + kind;
      const reply = await s.tx((db) =>
        r.accept(db, actor, { id: data.id, season: 1, units: [1], follow: false }),
      );
      const id = reply.request;
      assert.ok(id);
      const site = kind === "comic" ? "getcomics" : "nyaa",
        cat = kind === "manga" ? "3_1" : "1_2";
      const hits = q
        ? await adapter.fetchPage(id, site + "-rss", searchUrl(site, q, cat), (body) =>
            rss(site, body, cat),
          )
        : await adapter.fetchPage(
            id,
            "archive",
            archiveQueries({ data, season: 1, units: [1] })[0],
            archiveResults,
          );
      adapter.collect = async () => ({ hits, notes: ["one live metadata sample"] });
      const engine = new Searches(
        s,
        { transfer: async () => assert.fail(), stop: async () => assert.fail() },
        adapter,
        async () => [],
      );
      await engine.run(id);
      const reviews = await s.pool.query(
        "select key from discoveries where request=$1 and decision->>'outcome'='review'",
        [id],
      );
      t.diagnostic(kind + " · " + hits.length + " listings · " + reviews.rowCount + " for review");
      assert.ok(reviews.rowCount, kind);
      const key = reviews.rows[0].key;
      const ask = async (text: string) => (await r.handle(actor, crypto.randomUUID(), text)).text;
      const approval = await ask("/approve " + id + " " + key);
      if (kind === "comic" || kind === "manga") assert.match(approval, /Approved|Discovery only/);
      else assert.match(approval, /Discovery only/);
      await ask("/cancel " + id);
    }
    for (const table of ["trusted_sources", "acquisition_steps"])
      assert.equal((await s.pool.query("select * from " + table)).rowCount, 0);
    assert.equal((await s.pool.query("select * from assets where state<>'needs_source'")).rowCount, 0);
  } finally {
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
