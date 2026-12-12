import test from "node:test";
import assert from "node:assert/strict";
import { chooseEditions, episodeList, type EditionInput } from "../packages/core/releases";
import { sample, catalog } from "../packages/core/catalog";
test("ignore special, future and unknown air dates, preserve episode gaps", () => {
  const e = episodeList(
    [0, 1, 4, 6, 8].map((n) => ({
      episode_number: n,
      air_date: n === 6 ? null : n === 8 ? "2080-09-10" : "2024-01-01",
    })),
    "2025-01-01",
  );
  assert.deepEqual(sample({ ...catalog[2], seasons: [e] }), [1, 4]);
});
test("annuals, variants, collections and future issues excluded from numbered sample", () => {
  const base: EditionInput = {
    id: "regular",
    start: 1,
    end: 1,
    format: "issue",
    language: "en",
    released: "2020-01-01",
    quality: 1,
  };
  const more = (["annual", "variant", "collection"] as const).map((format) => ({
    ...base,
    format,
    id: format,
    quality: 99,
  }));
  const choices = chooseEditions(
    [base, ...more, { ...base, start: 2, end: 2, released: "2100-10-10" }],
    false,
  );
  assert.deepEqual([...choices], [[1, "regular"]]);
});
