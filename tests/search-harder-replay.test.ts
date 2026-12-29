import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import type { Title } from "../packages/core/catalog";
import { getcomicsQueries } from "../packages/core/discovery";
import { decide, queries, type Hit, type Target } from "../packages/core/selection";
import { loadVerifiedEditionCatalogSync } from "../packages/core/verified-editions";

// Saved real listings (GetComics search RSS/article pages and Nyaa RSS/detail
// pages) replayed through the app's own parse/decision code. Add a title by
// appending one case to tests/fixtures/search-harder-replay.json.
const fixture = JSON.parse(
  readFileSync(join(process.cwd(), "tests/fixtures/search-harder-replay.json"), "utf8"),
) as {
  cases: Array<{
    name: string;
    title: Title;
    units: number[];
    mangaCollection?: boolean;
    queriesMustInclude?: string[];
    expectedOrder?: string[];
    listings: Array<Hit & {
      expect: { outcome: "review" | "eligible"; full: boolean; offer: boolean; reason: string };
    }>;
  }>;
};
const catalog = loadVerifiedEditionCatalogSync();

test("wrong work with extra title words and incomplete part sets never auto-complete", () => {
  const cases: Array<[string, number, string[]]> = [
    ["The Boys", 2006, ["The Boys: Dear Becky #1-12 (2020) (Omnibus)"]],
    ["Civil War", 2006, ["Civil War II #1-8 (2016) (Collection)"]],
    ["Young Avengers", 2005, ["Young Avengers Presents #1-6 (2008) (TPB)"]],
    ["Hawkeye", 2012, ["Hawkeye: Freefall #1-5 (2020) (TPB)"]],
    ["Wolverine", 1982, ["Wolverine: Weapon X #1-16 (2009) (Omnibus)"]],
  ];
  for (const [name, year, listings] of cases) {
    const title: Title = {
      id: "comic:wrong-" + name,
      name,
      year,
      kind: "comic",
      aliases: [],
      finished: true,
    };
    const target: Target = { data: title, season: 1, units: [1] };
    const hits: Hit[] = listings.map((listing, index) => ({
      provider: "getcomics",
      ref: "/other-comics/wrong-" + index + "/",
      name: listing,
      bytes: 1_000_000,
    }));
    const verdicts = decide(target, hits, catalog).map((v) => bookDecision(target, v, catalog));
    const offer = bookOffer(target, hits[0]!, verdicts[0], false, catalog);
    assert.equal(offer?.plan.complete === true, false, name);
  }
  const y: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
    released: 60,
  };
  const target: Target = { data: y, season: 1, units: [1, 2, 3] };
  const partial: Hit = {
    provider: "getcomics",
    ref: "/dc/y-book-1-2/",
    name: "Y \u2013 The Last Man \u2013 Book 1 \u2013 2 (2014-2015)",
    bytes: 1_000_000,
  };
  const [verdict] = decide(target, [partial], catalog);
  const offer = bookOffer(target, partial, verdict, false, catalog);
  assert.notEqual(offer?.plan.complete, true);
});

for (const item of fixture.cases) {
  test(`saved listing replay: ${item.name}`, () => {
    const target: Target = {
      data: item.title,
      season: 1,
      units: item.units,
      ...(item.mangaCollection ? { mangaCollection: true } : {}),
    };
    const allQueries = item.title.kind === "comic" ? getcomicsQueries(item.title) : queries(target);
    for (const query of item.queriesMustInclude ?? []) assert.ok(allQueries.includes(query), query);
    const verdicts = decide(target, item.listings, catalog).map((verdict) =>
      bookDecision(target, verdict, catalog),
    );
    for (const listing of item.listings) {
      const verdict = verdicts.find((entry) => entry.hit.name === listing.name);
      assert.ok(verdict, listing.name);
      const expect = listing.expect;
      assert.equal(verdict.outcome, expect.outcome, `${listing.name}: ${verdict.reasons.join("; ")}`);
      const offer = bookOffer(target, verdict.hit, verdict, false, catalog);
      assert.equal(!!offer, expect.offer, listing.name);
      if (expect.full) assert.deepEqual(verdict.units, item.units, listing.name);
      assert.match(verdict.reasons.join("; "), new RegExp(expect.reason, "i"), listing.name);
    }
    if (item.expectedOrder) assert.deepEqual(verdicts.map((entry) => entry.hit.name), item.expectedOrder);
  });
}

