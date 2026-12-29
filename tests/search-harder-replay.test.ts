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

