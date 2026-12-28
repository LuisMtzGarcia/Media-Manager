import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  sample,
  resolve,
  catalog,
  legacyNormalize,
  legacyTitleLookupKey,
  legacyTitleMatchKey,
  normalize,
  titleLookupKey,
  titleMatchKey,
} from "../packages/core/catalog";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";
test("multiple runs and typo never include Amazing", () => {
  assert.deepEqual(
    resolve("Download Superior Spidermna").map((t) => t.year),
    [2013, 2018, 2023],
  );
  assert.equal(resolve("Superior Spider-Man 2018")[0].id, "superior-2018");
});
test("ambiguous alias and explicit kinds", () => {
  assert.equal(resolve("Download the Transformers movie").length, 2);
  assert.equal(resolve("Download Fast and Furious 1")[0].year, 2001);
  assert.equal(resolve("Download Absolute Batman the comicbook")[0].id, "absolute");
  assert.deepEqual(resolve("nonsense"), []);
});
test("sampling bounds by season, availability and format", () => {
  assert.equal(sample(catalog[0]).length, 3);
  assert.equal(sample({ ...catalog[1], volumesOnly: true }).length, 1);
  assert.equal(sample(catalog[2]).length, 5);
  assert.equal(sample(catalog[2], 2).length, 4);
  assert.equal(sample({ ...catalog[2], seasons: [{ total: 24, released: 24 }] }).length, 6);
  assert.equal(sample({ ...catalog[2], seasons: [{ released: 12 }] }).length, 3);
  assert.equal(sample(catalog[2], 1, true).length, 9);
  assert.equal(sample(catalog[2], 3).length, 0);
});
test("legacy multiplication-sign keys remain recognizable for stored aliases", () => {
  assert.equal(legacyNormalize("SPY\u00d7FAMILY"), "spyfamily");
  assert.equal(legacyTitleMatchKey("SPY\u00d7FAMILY"), "spyfamily");
  assert.equal(legacyTitleLookupKey("SPY\u00d7FAMILY"), "spyfamily");
  assert.equal(normalize("SPY\u00d7FAMILY"), "spyxfamily");
  const spy = {
    id: "spy",
    name: "SPY\u00d7FAMILY",
    year: 2019,
    kind: "manga" as const,
    aliases: [],
  };
  for (const query of ["SPY\u00d7FAMILY", "SPY x FAMILY", "Spy x Family"])
    assert.equal(resolve(query, [spy])[0]?.id, "spy", query);
});

test("multiplication sign matches x in title comparison without merging fixture titles", () => {
  assert.equal(normalize("SPY\u00d7FAMILY"), normalize("Spy x Family"));
  assert.equal(titleMatchKey("SPY\u00d7FAMILY"), titleMatchKey("Spy x Family"));
  assert.equal(titleLookupKey("SPY\u00d7FAMILY"), titleLookupKey("Spy x Family"));
  const spy = {
    id: "spy",
    name: "SPY\u00d7FAMILY",
    year: 2019,
    kind: "manga" as const,
    aliases: [],
  };
  assert.equal(resolve("Spy x Family", [spy])[0]?.id, "spy");
  assert.equal(resolve("SPY\u00d7FAMILY", [spy])[0]?.id, "spy");
  assert.notEqual(normalize("SPY\u00d7FAMILY"), normalize("Spy x Family Deluxe"));
  const names = new Set<string>();
  for (const title of catalog) names.add(title.name);
  for (const series of loadVerifiedEditionCatalogSync().series) names.add(series.name);
  const fixture = JSON.parse(readFileSync("tests/fixtures/kagurabachi-quality.json", "utf8"));
  if (typeof fixture?.series?.name === "string") names.add(fixture.series.name);
  for (const keyFn of [normalize, titleMatchKey, titleLookupKey]) {
    const seen = new Map<string, string>();
    for (const name of names) {
      const key = keyFn(name);
      assert.ok(key, name);
      const prior = seen.get(key);
      if (prior !== undefined)
        assert.equal(prior, name, `${keyFn.name} merged ${prior} and ${name}`);
      seen.set(key, name);
    }
  }
});
