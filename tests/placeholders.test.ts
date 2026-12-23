import assert from "node:assert/strict";
import test from "node:test";
import { catalog, isPlaceholderTitle, type Title } from "../packages/core/catalog";
import { samples } from "../packages/core/local-offers";
import { Pipeline } from "../packages/core/worker";
import type { State } from "../packages/core/state";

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
  for (const title of blocked) {
    let libraryCalls = 0;
    const updates: string[] = [];
    const db = {
      query: async (sql: string) => {
        if (sql.startsWith("select pg_try_advisory_lock")) return { rows: [{ ok: true }] };
        if (sql.startsWith("select a.*,t.data"))
          return {
            rows: [
              {
                id: "asset",
                title: title.id,
                season: 1,
                unit: 1,
                state: "queued",
                data: title,
              },
            ],
          };
        if (sql.startsWith("update assets set last_error")) {
          updates.push(sql);
          return { rowCount: 1 };
        }
        throw Error("unexpected sql: " + sql);
      },
      release: () => {},
    };
    const events: string[] = [];
    const state = {
      pool: { connect: async () => db },
      event: async (code: string) => {
        events.push(code);
      },
    } as unknown as State;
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
    await assert.rejects(pipeline.process("asset"), /RETIRED/);
    assert.equal(libraryCalls, 0, title.id);
    assert.equal(updates.length, 1, title.id);
    assert.deepEqual(events, ["RETIRED"], title.id);
  }
});
