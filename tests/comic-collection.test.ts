import test from "node:test";
import assert from "node:assert/strict";
import type { Title } from "../packages/core/catalog";
import { decide, type Hit, type Target } from "../packages/core/selection";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import {
  parseComicCollectionRelease,
  validateVerifiedEditionCatalog,
  verifiedComicCollection,
  type VerifiedEditionCatalog,
} from "../packages/core/verified-editions";

const alias: Title = {
  id: "comic:alias-2001",
  name: "Alias",
  year: 2001,
  kind: "comic",
  aliases: ["Alias Jessica Jones"],
  finished: true,
  released: 28,
};

const sourceBase = {
  publisher: "Marvel",
  url: "https://www.marvel.com/comics/series/alias",
  checked: "2020-01-01",
};

function catalogWith(editions: Record<string, unknown>[]): VerifiedEditionCatalog {
  return validateVerifiedEditionCatalog({
    version: 1,
    updated: "2020-01-01",
    sources: [
      { id: "marvel-publisher", role: "publisher", ...sourceBase },
      { id: "marvel-collected", role: "collected-edition", ...sourceBase },
    ],
    series: [
      {
        title: alias.id,
        name: alias.name,
        year: alias.year,
        kind: "comic",
        provenance: ["marvel-publisher", "marvel-collected"],
        checked: "2020-01-01",
        editions,
      },
    ],
  });
}

function tpb(id: string, volume: number, start: number, end: number) {
  return {
    id,
    format: "collection",
    collection: "tpb",
    volume,
    language: "en",
    quality: 85,
    start,
    end,
    released: "2009-01-01",
  };
}

function getComics(name: string, extra: Partial<Hit> = {}): Hit {
  return {
    provider: "getcomics",
    ref: "/comics/alias-tpb/",
    name,
    issuer: "Zone-Empire",
    mirrors: ["pixeldrain:AliasTpb1"],
    bytes: 10_000_000,
    ...extra,
  };
}

function seriesTarget(units: number[], availableUnits?: number[]): Target {
  return {
    data: alias,
    season: 1,
    units,
    ...(availableUnits ? { availableUnits } : {}),
  };
}

test("verified TPB covering #1-6 is offered and approvable for a series request", () => {
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  const target = seriesTarget([1, 2, 3, 4, 5, 6]);
  const release = getComics("Alias (2001) TPB Vol. 1 (Digital) (Zone-Empire).cbz");
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict, false, catalog);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.equal(offer.plan.kind, "comic");
  assert.equal(offer.plan.source, "pixeldrain");
  assert.deepEqual(offer.plan.ids, ["AliasTpb1"]);
  assert.deepEqual(offer.plan.coverage, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 6,
    edition: "alias-tpb-v01",
  });
  assert.equal(offer.plan.quality, 85);

  const decided = bookDecision(target, verdict, catalog);
  assert.equal(decided.outcome, "review");
  assert.deepEqual(decided.units, [1, 2, 3, 4, 5, 6]);
  assert.ok(!decided.reasons.includes("collection instead of issues"));
  assert.ok(!decided.reasons.includes("spin-off or different title"));
  assert.ok(!decided.reasons.some((reason) => /alternate edition/i.test(reason)));

  const hash = "c".repeat(40);
  const torrent: Hit = {
    provider: "nyaa",
    ref: "/view/90",
    name: "Alias (2001) TPB Vol. 1 (Digital) (Group)",
    infoHash: hash,
    seeds: 4,
    issuer: "Group",
    language: "en",
    files: ["Alias TPB v01.cbz"],
    bytes: 5_000_000,
  };
  const [torrentVerdict] = decide(target, [torrent]);
  const torrentOffer = bookOffer(target, torrent, torrentVerdict, false, catalog);
  assert.ok(torrentOffer);
  assert.equal(torrentOffer.plan.source, "nyaa");
  assert.equal(torrentOffer.plan.infoHash, hash);

  // Multi-file packs, extras and explicit pack approval never bypass mapping.
  for (const blocked of [
    getComics("Alias (2001) TPB Vol. 1 (Digital)", {
      files: ["Alias TPB v01.cbz", "Alias extras.cbz"],
    }),
    getComics("Alias (2001) TPB Vol. 1 (Digital)", { extra: true }),
  ]) {
    const [blockedVerdict] = decide(target, [blocked]);
    assert.equal(bookOffer(target, blocked, blockedVerdict, false, catalog), undefined);
  }
  assert.equal(bookOffer(target, release, verdict, true, catalog), undefined);
});

test("unverified, wrong-edition and wrong-run collections do not map", () => {
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  const target = seriesTarget([1, 2, 3, 4, 5, 6]);

  // A bare uploader "collects #1-6" claim for an unverified edition is ignored.
  const unverified = getComics("Alias (2001) TPB Vol. 2 (collects #1-6)");
  const [unverifiedVerdict] = decide(target, [unverified]);
  assert.equal(bookOffer(target, unverified, unverifiedVerdict, false, catalog), undefined);
  assert.equal(bookDecision(target, unverifiedVerdict, catalog).outcome, "reject");

  // Verified TPB v1 does not satisfy an omnibus v1 or TPB v2 release name.
  for (const name of [
    "Alias (2001) Omnibus Vol. 1 (collects #1-6)",
    "Alias (2001) TPB Vol. 2 (collects #1-6)",
    "Alias (2001) TPB Vol. 1-2 (collects #1-6)",
  ]) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, name);
  }

  // Wrong run year is rejected even when the release carries a valid claim.
  const wrongYear = getComics("Alias (2019) TPB Vol. 1 (collects #1-6)");
  const [wrongYearVerdict] = decide(target, [wrongYear]);
  assert.equal(bookOffer(target, wrongYear, wrongYearVerdict, false, catalog), undefined);
  assert.equal(bookDecision(target, wrongYearVerdict, catalog).outcome, "reject");

  // A catalog for another series identity does not map this title.
  const other = validateVerifiedEditionCatalog({
    version: 1,
    updated: "2020-01-01",
    sources: [
      { id: "marvel-publisher", role: "publisher", ...sourceBase },
      { id: "marvel-collected", role: "collected-edition", ...sourceBase },
    ],
    series: [
      {
        title: "comic:alias-2019",
        name: "Alias",
        year: 2019,
        kind: "comic",
        provenance: ["marvel-publisher", "marvel-collected"],
        checked: "2020-01-01",
        editions: [tpb("alias-2019-tpb-v01", 1, 1, 6)],
      },
    ],
  });
  const release = getComics("Alias (2001) TPB Vol. 1");
  const [verdict] = decide(target, [release]);
  assert.equal(bookOffer(target, release, verdict, false, other), undefined);
});

test("verified collection contents map only verified issue units", () => {
  // Verified contents are #1-3 even though the uploader claims #1-6.
  const partialCatalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 3)]);
  const requested = seriesTarget([1, 2, 3, 4, 5, 6]);
  const release = getComics("Alias (2001) TPB Vol. 1 (collects #1-6)");
  const [verdict] = decide(requested, [release]);
  const offer = bookOffer(requested, release, verdict, false, partialCatalog);
  assert.ok(offer);
  assert.deepEqual(offer.plan.coverage, [1, 2, 3]);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 3,
    edition: "alias-tpb-v01",
  });
  assert.deepEqual(bookDecision(requested, verdict, partialCatalog).units, [1, 2, 3]);

  // Verified contents #1-6 but only #2-4 requested maps only requested units.
  const fullCatalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  const subset = seriesTarget([2, 3, 4]);
  const [subsetVerdict] = decide(subset, [release]);
  const subsetOffer = bookOffer(subset, release, subsetVerdict, false, fullCatalog);
  assert.ok(subsetOffer);
  assert.equal(subsetOffer.unit, 2);
  assert.deepEqual(subsetOffer.plan.coverage, [2, 3, 4]);

  // Installed units are never re-anchored; the first remaining unit anchors.
  const withAvailable = seriesTarget([2, 3, 4], [2]);
  const [availableVerdict] = decide(withAvailable, [release]);
  const availableOffer = bookOffer(
    withAvailable,
    release,
    availableVerdict,
    false,
    fullCatalog,
  );
  assert.ok(availableOffer);
  assert.equal(availableOffer.unit, 3);
});

test("comic collection verification requires explicit edition identity and provenance", () => {
  assert.deepEqual(
    parseComicCollectionRelease(alias, "Alias (2001) TPB Vol. 2 (Digital)"),
    { kind: "tpb", volume: 2 },
  );
  assert.equal(parseComicCollectionRelease(alias, "Alias (2001) TPB"), undefined);
  assert.equal(
    parseComicCollectionRelease(alias, "Alias (2001) TPB Vol. 1 Variant Cover"),
    undefined,
  );
  assert.throws(
    () =>
      catalogWith([
        {
          id: "alias-tpb-v01",
          format: "collection",
          volume: 1,
          language: "en",
          quality: 85,
          start: 1,
          end: 6,
          released: "2009-01-01",
        },
      ]),
    /EDITION_IDENTITY/,
  );
  // A chapter list remains a valid second source role; two publishers are not.
  const withChapterList = validateVerifiedEditionCatalog({
    version: 1,
    updated: "2020-01-01",
    sources: [
      { id: "marvel-publisher", role: "publisher", ...sourceBase },
      { id: "issue-list", role: "chapter-list", ...sourceBase },
    ],
    series: [
      {
        title: alias.id,
        name: alias.name,
        year: alias.year,
        kind: "comic",
        provenance: ["marvel-publisher", "issue-list"],
        checked: "2020-01-01",
        editions: [tpb("alias-tpb-v01", 1, 1, 6)],
      },
    ],
  });
  assert.equal(withChapterList.series[0].editions.length, 1);
  assert.throws(
    () =>
      validateVerifiedEditionCatalog({
        version: 1,
        updated: "2020-01-01",
        sources: [
          { id: "marvel-publisher", role: "publisher", ...sourceBase },
          { id: "marvel-publisher-2", role: "publisher", ...sourceBase },
        ],
        series: [
          {
            title: alias.id,
            name: alias.name,
            year: alias.year,
            kind: "comic",
            provenance: ["marvel-publisher", "marvel-publisher-2"],
            checked: "2020-01-01",
            editions: [tpb("alias-tpb-v01", 1, 1, 6)],
          },
        ],
      }),
    /SOURCE_PROVENANCE/,
  );
});

test("verified comic collection resolver rejects ambiguous editions", () => {
  const catalog = catalogWith([
    tpb("alias-tpb-v01a", 1, 1, 6),
    {
      ...tpb("alias-tpb-v01b", 1, 1, 6),
      quality: 80,
    },
  ]);
  const parsed = parseComicCollectionRelease(alias, "Alias (2001) TPB Vol. 1");
  assert.deepEqual(parsed, { kind: "tpb", volume: 1 });
  assert.ok(parsed);
  assert.equal(verifiedComicCollection(catalog, alias, parsed, "2026-12-23"), undefined);
});
