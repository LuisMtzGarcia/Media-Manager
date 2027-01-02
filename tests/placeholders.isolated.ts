import assert from "node:assert/strict";
import test from "node:test";
import { catalog, isPlaceholderTitle, type Title } from "../packages/core/catalog";
import { samples } from "../packages/core/local-offers";
import { Pipeline } from "../packages/core/worker";
import { withSchema } from "./helpers/pg";

test("generated demos, sample titles and xkcd are retired placeholders", () => {
  const retired = [...catalog.filter((t) => t.generated || t.id === "xkcd:sample"), ...samples];
  assert.deepEqual(
    retired.map((t) => t.id).sort(),
    [
      "demo",
      "demo-manga",
      "demo-tv",
      "sample:anime",
      "sample:manga",
      "sample:movie",
      "xkcd:sample",
    ],
  );
  for (const title of retired) assert.equal(isPlaceholderTitle(title), true, title.id);
  assert.equal(
    isPlaceholderTitle({ id: "demo", name: "Signal Harbor", year: 2026, generated: true }),
    true,
  );
  assert.equal(isPlaceholderTitle({ id: "other", name: "xkcd", year: 2006 }), true);
  assert.equal(
    isPlaceholderTitle({ id: "comic:real", name: "Absolute Batman", year: 2024 }),
    false,
  );
  const real = catalog.find((t) => t.id === "absolute");
  assert.ok(real);
  assert.equal(isPlaceholderTitle(real), false);
});

test("publication refuses placeholders and retired titles before touching the library", async () => {
  const real = catalog.find((t) => t.id === "absolute");
  assert.ok(real);
  const blocked: Title[] = [
    ...catalog.filter((t) => t.generated || t.id === "xkcd:sample"),
    ...samples,
    { ...real, retired: true },
  ];
  await withSchema(async (state) => {
    for (const title of blocked) {
      const assetId = crypto.randomUUID();
      await state.pool.query(
        "insert into titles(id,data) values($1,$2::jsonb) on conflict(id) do update set data=excluded.data",
        [title.id, JSON.stringify(title)],
      );
      await state.pool.query(
        "insert into assets(id,title,season,unit,state) values($1,$2,1,1,'queued')",
        [assetId, title.id],
      );
      let libraryCalls = 0;
      const library = {
        verify: async () => {
          libraryCalls++;
          return "remote";
        },
      };
      const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
        state,
        library,
      });
      await assert.rejects(pipeline.process(assetId), /RETIRED/);
      assert.equal(libraryCalls, 0, title.id);
      const events = await state.pool.query(
        "select code from events where trace=$1 order by id",
        [assetId],
      );
      assert.deepEqual(
        events.rows.map((row: { code: string }) => row.code),
        ["RETIRED"],
        title.id,
      );
      const asset = (
        await state.pool.query("select state,last_error,attempts from assets where id=$1", [
          assetId,
        ])
      ).rows[0] as { state: string; last_error: string; attempts: number };
      assert.equal(asset.state, "held", title.id);
      assert.equal(asset.last_error, "RETIRED", title.id);
      assert.equal(asset.attempts, 1, title.id);
    }
  });
});
