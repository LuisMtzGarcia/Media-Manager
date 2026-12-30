import test from "node:test";
import assert from "node:assert/strict";
import type { Title } from "../packages/core/catalog";
import { decide, type Hit, type Target } from "../packages/core/selection";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import { comicListingFit } from "../packages/core/comic-intake";
import {
  loadVerifiedEditionCatalogSync,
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

test("GetComics listings that state the requested issue run are trusted as verified contents", () => {
  const manWithoutFear: Title = {
    id: "comic:daredevil-man-without-fear",
    name: "Daredevil: The Man Without Fear",
    year: 1993,
    kind: "comic",
    aliases: ["Daredevil Man Without Fear"],
    finished: true,
  };
  const target: Target = { data: manWithoutFear, season: 1, units: [1, 2, 3, 4, 5] };
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  const cases: [string, string][] = [
    ["Daredevil: The Man Without Fear #1-5 (1993) (Digital)", "listing-collection-1-5"],
    ["Daredevil: The Man Without Fear (1993) (TPB) (collects #1-5)", "listing-tpb-1-5"],
    ["Daredevil: The Man Without Fear collects #1-5 (1993)", "listing-collection-1-5"],
  ];
  for (const [name, edition] of cases) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict, false, catalog);
    assert.ok(offer, name);
    assert.equal(offer.unit, 1, name);
    assert.deepEqual(offer.plan.coverage, [1, 2, 3, 4, 5], name);
    assert.deepEqual(
      offer.plan.volume,
      {
        number: 1,
        first: 1,
        last: 5,
        edition,
      },
      name,
    );
    const decided = bookDecision(target, verdict, catalog);
    assert.equal(decided.outcome, "review", name);
    assert.deepEqual(decided.units, [1, 2, 3, 4, 5], name);
    assert.ok(!decided.reasons.includes("collection instead of issues"), name);
  }
  // Different or incomplete stated ranges and run years remain rejected.
  for (const name of [
    "Daredevil: The Man Without Fear #1-4 (1993)",
    "Daredevil: The Man Without Fear #2-5 (1993)",
    "Daredevil: The Man Without Fear #1-5 (2019)",
    "Daredevil: The Man Without Fear (1993) (TPB) (collects #1-3)",
  ]) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, name);
  }
});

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

  // A listing that states the exact requested issue run is trusted as verified
  // contents even without a catalog entry.
  const unverified = getComics("Alias (2001) TPB Vol. 2 (collects #1-6)");
  const [unverifiedVerdict] = decide(target, [unverified]);
  const unverifiedOffer = bookOffer(target, unverified, unverifiedVerdict, false, catalog);
  assert.ok(unverifiedOffer);
  assert.deepEqual(unverifiedOffer.plan.coverage, [1, 2, 3, 4, 5, 6]);
  assert.equal(unverifiedOffer.plan.volume?.number, 2);
  assert.equal(unverifiedOffer.plan.volume?.edition, "listing-tpb-1-6");
  assert.equal(unverifiedOffer.plan.quality, 0);
  assert.equal(bookDecision(target, unverifiedVerdict, catalog).outcome, "review");

  // The same stated run is accepted for another collection kind; ambiguous
  // multi-volume claims and differing ranges stay blocked.
  for (const name of [
    "Alias (2001) Omnibus Vol. 1 (collects #1-6)",
    "Alias (2001) TPB Vol. 2 (collects #1-6)",
    "Alias (2001) TPB Vol. 1-2 (collects #1-6)",
  ]) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.ok(bookOffer(target, release, verdict, false, catalog), name);
  }
  for (const name of [
    "Alias (2001) TPB Vol. 2 (collects #2-12)",
    "Alias (2001) TPB Vol. 2 (collects #2-6)",
  ]) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, name);
  }

  // A wrong-run issue listing is still rejected; an edition listing may carry
  // its own later edition year for a single-run series.
  const wrongYear = getComics("Alias #1-6 (2019)");
  const [wrongYearVerdict] = decide(target, [wrongYear]);
  assert.equal(bookOffer(target, wrongYear, wrongYearVerdict, false, catalog), undefined);
  assert.equal(bookDecision(target, wrongYearVerdict, catalog).outcome, "reject");
  const editionYear = getComics("Alias (2019) TPB Vol. 1 (collects #1-6)");
  const [editionYearVerdict] = decide(target, [editionYear]);
  assert.ok(bookOffer(target, editionYear, editionYearVerdict, false, catalog));
  assert.equal(bookDecision(target, editionYearVerdict, catalog).outcome, "review");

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

test("GetComics listed runs cover requested units, allow #0 extras and share one collection for split requests", () => {
  const marvels: Title = {
    id: "comic:marvels-1994",
    name: "Marvels",
    year: 1994,
    kind: "comic",
    aliases: ["Marvels 1994", "Marvels Kurt Busiek", "Marvels Alex Ross"],
    finished: true,
  };
  const kingdom: Title = {
    id: "comic:kingdom-come-1996",
    name: "Kingdom Come",
    year: 1996,
    kind: "comic",
    aliases: ["Kingdom Come 1996", "Kingdom Come Mark Waid", "Kingdom Come Alex Ross"],
    finished: true,
  };
  const target = (data: Title, units: number[]): Target => ({ data, season: 1, units });
  const catalog = loadVerifiedEditionCatalogSync();

  // A stated #1-4 collection covers both split slices (1-3 and 4).
  const kingdomRelease = getComics("Kingdom Come #1-4 (1996) (Digital).cbz");
  assert.deepEqual(parseComicCollectionRelease(kingdom, kingdomRelease.name), {
    issues: [1, 2, 3, 4],
  });
  const kingdomSplit = target(kingdom, [1, 2, 3]);
  const kingdomSibling = target(kingdom, [4]);
  const [kingdomVerdict] = decide(kingdomSplit, [kingdomRelease]);
  const [kingdomSiblingVerdict] = decide(kingdomSibling, [kingdomRelease]);
  const kingdomOffer = bookOffer(kingdomSplit, kingdomRelease, kingdomVerdict, false, catalog);
  const kingdomSiblingOffer = bookOffer(
    kingdomSibling,
    kingdomRelease,
    kingdomSiblingVerdict,
    false,
    catalog,
  );
  assert.ok(kingdomOffer && kingdomSiblingOffer);
  assert.deepEqual(kingdomOffer.plan.coverage, [1, 2, 3]);
  assert.deepEqual(kingdomSiblingOffer.plan.coverage, [4]);
  assert.equal(kingdomSiblingOffer.unit, 4);
  assert.deepEqual(kingdomOffer.plan.volume, {
    number: 1,
    first: 1,
    last: 4,
    edition: "listing-collection-1-4",
  });
  assert.deepEqual(kingdomSiblingOffer.plan.volume, kingdomOffer.plan.volume);
  assert.equal(kingdomSiblingOffer.plan.ref, kingdomOffer.plan.ref);
  assert.deepEqual(kingdomSiblingOffer.plan.ids, kingdomOffer.plan.ids);
  assert.equal(bookDecision(kingdomSplit, kingdomVerdict, catalog).outcome, "review");
  assert.deepEqual(bookDecision(kingdomSplit, kingdomVerdict, catalog).units, [1, 2, 3]);
  assert.equal(bookDecision(kingdomSibling, kingdomSiblingVerdict, catalog).outcome, "review");
  assert.deepEqual(bookDecision(kingdomSibling, kingdomSiblingVerdict, catalog).units, [4]);

  // Marvels #0-4 includes an extra #0 but covers the requested #1-4 run.
  const marvelsRelease = getComics("Marvels #0-4 (1994) (Digital).cbz");
  assert.deepEqual(parseComicCollectionRelease(marvels, marvelsRelease.name), {
    issues: [0, 1, 2, 3, 4],
  });
  const marvelsTarget = target(marvels, [1, 2, 3, 4]);
  const [marvelsVerdict] = decide(marvelsTarget, [marvelsRelease]);
  const marvelsOffer = bookOffer(marvelsTarget, marvelsRelease, marvelsVerdict, false, catalog);
  assert.ok(marvelsOffer);
  assert.deepEqual(marvelsOffer.plan.coverage, [1, 2, 3, 4]);
  assert.deepEqual(marvelsOffer.plan.volume, {
    number: 1,
    first: 1,
    last: 4,
    edition: "listing-collection-1-4",
  });
  assert.equal(bookDecision(marvelsTarget, marvelsVerdict, catalog).outcome, "review");
  assert.deepEqual(bookDecision(marvelsTarget, marvelsVerdict, catalog).units, [1, 2, 3, 4]);

  // A listed run missing any requested unit stays rejected.
  const incomplete = getComics("Marvels #1-3 (1994) (Digital).cbz");
  const [incompleteVerdict] = decide(marvelsTarget, [incomplete]);
  assert.equal(bookOffer(marvelsTarget, incomplete, incompleteVerdict, false, catalog), undefined);
  for (const name of [
    "Marvels #0-3 (1994) (Digital).cbz",
    "Kingdom Come #2-4 (1996) (Digital).cbz",
  ]) {
    const release = getComics(name, { ref: "/comics/kingdom-come-1-4/" });
    const title = name.startsWith("Marvels") ? marvels : kingdom;
    const units = target(title, [1, 2, 3, 4]);
    const [verdict] = decide(units, [release]);
    assert.equal(bookOffer(units, release, verdict, false, catalog), undefined, name);
  }

  // Wrong run year is rejected even when the listed range covers the request.
  const wrongYear = getComics("Kingdom Come #1-4 (2019) (Digital).cbz");
  const [wrongYearVerdict] = decide(kingdomSplit, [wrongYear]);
  assert.equal(
    bookOffer(kingdomSplit, wrongYear, wrongYearVerdict, false, catalog),
    undefined,
  );

  // A verified collection covering #1-4 also serves split requests from one edition.
  const verified = catalogWith([tpb("alias-tpb-v01", 1, 1, 4)]);
  const split = seriesTarget([1, 2, 3]);
  const sibling = seriesTarget([4]);
  const verifiedRelease = getComics("Alias (2001) TPB Vol. 1 (Digital).cbz");
  const [splitVerdict] = decide(split, [verifiedRelease]);
  const [siblingVerdict] = decide(sibling, [verifiedRelease]);
  const splitOffer = bookOffer(split, verifiedRelease, splitVerdict, false, verified);
  const siblingOffer = bookOffer(sibling, verifiedRelease, siblingVerdict, false, verified);
  assert.ok(splitOffer && siblingOffer);
  assert.equal(splitOffer.plan.volume?.edition, "alias-tpb-v01");
  assert.deepEqual(siblingOffer.plan.volume, splitOffer.plan.volume);
  assert.deepEqual(siblingOffer.plan.ids, splitOffer.plan.ids);
  assert.deepEqual(splitOffer.plan.coverage, [1, 2, 3]);
  assert.deepEqual(siblingOffer.plan.coverage, [4]);
});

test("cover/split collection plans approve GetComics releases without stored mirror hints", () => {
  const catalog = loadVerifiedEditionCatalogSync();
  const manWithoutFear: Title = {
    id: "comic:daredevil-man-without-fear",
    name: "Daredevil: The Man Without Fear",
    year: 1993,
    kind: "comic",
    aliases: ["Daredevil Man Without Fear", "Daredevil: Man Without Fear"],
    finished: true,
  };
  const blue: Title = {
    id: "comic:spider-man-blue-2002",
    name: "Spider-Man: Blue",
    year: 2002,
    kind: "comic",
    aliases: ["Spider-Man Blue", "Spider Man: Blue"],
    finished: true,
    released: 6,
  };
  const warMachine: Title = {
    id: "comic:us-war-machine-2-0-2003",
    name: "U.S. War Machine 2.0",
    year: 2003,
    kind: "comic",
    aliases: ["US War Machine 2.0", "us war machine 2.0"],
    finished: true,
    released: 3,
  };
  const mirrorless = (ref: string, name: string): Hit => ({
    provider: "getcomics",
    ref,
    name,
    issuer: "The Comic Guy",
    bytes: 10_000_000,
  });
  const target = (data: Title, units: number[]): Target => ({ data, season: 1, units });

  const cases: {
    title: Title;
    release: Hit;
    slices: number[][];
    coverage: number[];
    edition: string;
    first: number;
    last: number;
  }[] = [
    {
      title: manWithoutFear,
      release: mirrorless(
        "/marvel/daredevil-the-man-without-fear-1-5/",
        "Daredevil \u2013 The Man Without Fear #1 \u2013 5 (1993-1994)",
      ),
      slices: [
        [1, 2, 3],
        [4, 5],
      ],
      coverage: [1, 2, 3, 4, 5],
      edition: "listing-collection-1-5",
      first: 1,
      last: 5,
    },
    {
      title: blue,
      release: mirrorless(
        "/marvel/spider-man-blue-1-6/",
        "Spider-Man \u2013 Blue #1 \u2013 6 (2002-2003)",
      ),
      slices: [
        [1, 2, 3],
        [4, 5, 6],
      ],
      coverage: [1, 2, 3, 4, 5, 6],
      edition: "listing-collection-1-6",
      first: 1,
      last: 6,
    },
    {
      title: warMachine,
      release: mirrorless(
        "/marvel/u-s-war-machine-2-0-1-3-2003/",
        "U.S. War Machine 2.0 #1 \u2013 3 (2003)",
      ),
      slices: [[1, 2, 3]],
      coverage: [1, 2, 3],
      edition: "us-war-machine-2-0-collection-v01",
      first: 1,
      last: 3,
    },
  ];
  for (const item of cases) {
    for (const units of item.slices) {
      const request = target(item.title, units);
      const [verdict] = decide(request, [item.release]);
      const offer = bookOffer(request, item.release, verdict, false, catalog);
      assert.ok(offer, `${item.title.name} ${units.join(",")}`);
      assert.equal(offer.plan.source, "getcomics");
      assert.equal(offer.plan.provider, "getcomics");
      assert.equal(offer.plan.ref, item.release.ref);
      assert.equal(offer.plan.mirrors, undefined);
      assert.deepEqual(offer.plan.coverage, units);
      assert.deepEqual(offer.plan.volume, {
        number: 1,
        first: item.first,
        last: item.last,
        edition: item.edition,
      });
      const decided = bookDecision(request, verdict, catalog);
      assert.equal(decided.outcome, "review");
      assert.deepEqual(decided.units, units);
      assert.ok(!decided.reasons.includes("collection instead of issues"));
    }
  }

  // Wrong run years and incomplete cover runs remain rejected without mirrors.
  for (const [title, release, units] of [
    [
      manWithoutFear,
      mirrorless("/marvel/daredevil-the-man-without-fear-1-5/", "Daredevil: The Man Without Fear #1-5 (2019)"),
      [1, 2, 3, 4, 5],
    ],
    [
      blue,
      mirrorless("/marvel/spider-man-blue-1-5/", "Spider-Man: Blue #1-5 (2002-2003)"),
      [1, 2, 3, 4, 5, 6],
    ],
    [
      warMachine,
      mirrorless("/marvel/u-s-war-machine-1-2/", "U.S. War Machine 2.0 #1-3 (2019)"),
      [1, 2, 3],
    ],
  ] as [Title, Hit, number[]][]) {
    const request = target(title, units);
    const [verdict] = decide(request, [release]);
    assert.equal(bookOffer(request, release, verdict, false, catalog), undefined);
  }
});

test("comic collection verification requires explicit edition identity and provenance", () => {
  assert.deepEqual(
    parseComicCollectionRelease(alias, "Alias (2001) TPB Vol. 2 (Digital)"),
    { kind: "tpb", volume: 2 },
  );
  assert.deepEqual(parseComicCollectionRelease(alias, "Alias (2001) TPB"), { kind: "tpb" });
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

  // A missing volume marker resolves only a single verified edition of that kind.
  const noVolume = parseComicCollectionRelease(alias, "Alias (2001) TPB");
  assert.deepEqual(noVolume, { kind: "tpb" });
  assert.ok(noVolume);
  assert.equal(verifiedComicCollection(catalog, alias, noVolume, "2026-12-23"), undefined);
  const unique = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  assert.equal(
    verifiedComicCollection(unique, alias, noVolume, "2026-12-23")?.edition.id,
    "alias-tpb-v01",
  );
});

test("real GetComics collections resolve with catalog-verified release years and unique editions", () => {
  const catalog = loadVerifiedEditionCatalogSync();
  const daredevil: Title = {
    id: "comic:daredevil-born-again",
    name: "Daredevil: Born Again",
    year: 1986,
    kind: "comic",
    aliases: ["Daredevil Born Again", "Daredevil"],
    finished: true,
  };
  const quality: Title = {
    id: "comic:spider-man-quality-of-life",
    name: "Spider-Man: Quality of Life",
    year: 2002,
    kind: "comic",
    aliases: ["Spider-Man Quality of Life"],
    finished: true,
  };
  const justice: Title = {
    id: "comic:batman-digital-justice",
    name: "Batman: Digital Justice",
    year: 1990,
    kind: "comic",
    aliases: ["Batman Digital Justice", "Digital Justice"],
    finished: true,
  };
  const crash: Title = {
    id: "comic:iron-man-crash",
    name: "Iron Man: Crash",
    year: 1988,
    kind: "comic",
    aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
    finished: true,
  };
  const yLastMan: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man", "Y The Last Man Brian Vaughan", "Y: The Last Man Vaughan"],
    finished: true,
  };

  const cases: {
    title: Title;
    units: number[];
    release: string;
    edition: string;
    volume: number;
    first: number;
    last: number;
  }[] = [
    {
      title: yLastMan,
      units: Array.from({ length: 60 }, (_, index) => index + 1),
      release: "Y â€“ The Last Man Omnibus (Fan Made) (2019)",
      edition: "y-last-man-omnibus-fan-v01",
      volume: 1,
      first: 1,
      last: 60,
    },
    {
      title: daredevil,
      units: [227, 228, 229, 230, 231, 232, 233],
      release: "Daredevil â€“ Born Again (TPB) (1987)",
      edition: "daredevil-born-again-tpb-v01",
      volume: 1,
      first: 227,
      last: 233,
    },
    {
      title: quality,
      units: [1, 2, 3, 4],
      release: "Spider-Man â€“ Quality of Life (TPB) (2002)",
      edition: "spider-man-quality-of-life-collection-v01",
      volume: 1,
      first: 1,
      last: 4,
    },
    {
      title: justice,
      units: [1],
      release: "Batman â€“ Digital Justice (1990)",
      edition: "batman-digital-justice-hardcover-v01",
      volume: 1,
      first: 1,
      last: 1,
    },
    {
      title: crash,
      units: [1],
      release: "Iron Man â€“ Crash (1988, 2019) (GN)",
      edition: "iron-man-crash-collection-v01",
      volume: 1,
      first: 1,
      last: 1,
    },
  ];

  for (const item of cases) {
    const target: Target = { data: item.title, season: 1, units: item.units };
    const release = getComics(item.release);
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict, false, catalog);
    assert.ok(offer, item.release);
    assert.deepEqual(offer.plan.coverage, item.units);
    assert.deepEqual(offer.plan.volume, {
      number: item.volume,
      first: item.first,
      last: item.last,
      edition: item.edition,
    });
    const decided = bookDecision(target, verdict, catalog);
    assert.equal(decided.outcome, "review", item.release);
    assert.deepEqual(decided.units, item.units);
  }

  assert.deepEqual(
    parseComicCollectionRelease(daredevil, "Daredevil â€“ Born Again (TPB) (1987)"),
    { kind: "tpb" },
  );
  assert.deepEqual(
    parseComicCollectionRelease(yLastMan, "Y â€“ The Last Man Omnibus (Fan Made) (2019)"),
    { kind: "omnibus" },
  );
  assert.deepEqual(parseComicCollectionRelease(justice, "Batman â€“ Digital Justice (1990)"), {});
  assert.deepEqual(
    parseComicCollectionRelease(crash, "Iron Man â€“ Crash (1988, 2019) (GN)"),
    { kind: "collection" },
  );
  // The evidenced mojibake en-dash (U+00E2 U+20AC U+201C) parses identically.
  assert.deepEqual(
    parseComicCollectionRelease(justice, "Batman \u00e2\u20ac\u201c Digital Justice (1990)"),
    {},
  );
  assert.deepEqual(
    parseComicCollectionRelease(crash, "Iron Man \u00e2\u20ac\u201c Crash (1988, 2019) (GN)"),
    { kind: "collection" },
  );
  // Conflicting series or a bare issue number stay rejected.
  assert.equal(
    parseComicCollectionRelease(justice, "Iron Man â€“ Crash (1988, 2019) (GN)"),
    undefined,
  );
  assert.equal(
    parseComicCollectionRelease(crash, "Iron Man â€“ Crash (1988, 2019) (GN) #5"),
    undefined,
  );

  // Wrong-run, wrong-year, wrong-edition, colorized fan-made and multi-volume
  // claims stay blocked.
  const blocked: [Title, string][] = [
    [daredevil, "Daredevil by Charles Soule Vol. 1 â€“ Back In Black (TPB) (1987)"],
    [daredevil, "Daredevil by Charles Soule Vol. 1 â€“ Back In Black (TPB) (2026)"],
    [daredevil, "Daredevil â€“ Born Again (2010)"],
    [daredevil, "Marvel Premier Collection â€“ Daredevil â€“ Born Again (TPB) (2025)"],
    [justice, "Batman â€“ Digital Justice (1991)"],
  ];
  for (const [title, name] of blocked) {
    const target: Target = {
      data: title,
      season: 1,
      units: title.id === daredevil.id ? [227, 228, 229, 230, 231, 232, 233] : [1, 2, 3, 4],
    };
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, name);
  }

  const aliasReal: Title = {
    id: "comic:alias-2001",
    name: "Alias",
    year: 2001,
    kind: "comic",
    aliases: ["Alias Jessica Jones"],
    finished: true,
  };
  const walkingDead: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: ["Walking Dead", "The Walking Dead 2003"],
    finished: true,
  };
  for (const [title, name] of [
    [aliasReal, "Alias Ultimate Collection Vol. 1 â€“ 2 (2009-2010)"],
    [aliasReal, "Alias by Brian Michael Bendis Omnibus (2006) (Fan-Made)"],
    [walkingDead, "The Walking Dead Deluxe Vol. 1 â€“ Days Gone Bye (2021) (Fan Made TPB)"],
    [walkingDead, "The Walking Dead Deluxe Compendium Vol. 1 (2022) (Fan Made TPB)"],
    [walkingDead, "The Walking Dead Deluxe Compendium Vol. 3 (TPB) (2026)"],
    [walkingDead, "The Walking Dead Vol. 1 â€“ 32 (TPB) + Extras (Ultimate Collection) (2004-2019)"],
  ] as [Title, string][]) {
    assert.equal(parseComicCollectionRelease(title, name), undefined, name);
  }
  // A GetComics pack that explicitly states its issue range exposes those
  // issues for the exact-run trust check.
  assert.deepEqual(parseComicCollectionRelease(aliasReal, "Alias #1 â€“ 28 (2001)"), {
    issues: Array.from({ length: 28 }, (_, index) => index + 1),
  });
});

test("one-shot graphic novels map to a single book without a catalog entry", () => {
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  const titles: [Title, string, string[]][] = [
    [
      {
        id: "comic:batman-digital-justice",
        name: "Batman: Digital Justice",
        year: 1990,
        kind: "comic",
        aliases: ["Batman Digital Justice", "Digital Justice"],
        finished: true,
      },
      "Batman â€“ Digital Justice (1990) (GN) (Digital)",
      ["Batman â€“ Digital Justice (1991) (GN) (Digital)"],
    ],
    [
      {
        id: "comic:iron-man-crash",
        name: "Iron Man: Crash",
        year: 1988,
        kind: "comic",
        aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
        finished: true,
      },
      "Iron Man â€“ Crash (1988) (One-Shot) (GN)",
      ["Iron Man â€“ Crash (1990) (GN)"],
    ],
    [
      {
        id: "comic:batman-arkham-asylum-1989",
        name: "Batman: Arkham Asylum â€“ A Serious House on Serious Earth",
        year: 1989,
        kind: "comic",
        aliases: [
          "Batman: Arkham Asylum",
          "Batman Arkham Asylum",
          "Batman: Arkham Asylum - A Serious House on Serious Earth",
          "Arkham Asylum: A Serious House on Serious Earth",
          "Arkham Asylum",
        ],
        finished: true,
      },
      "Batman â€“ Arkham Asylum (1989) (Graphic Novel) (Digital)",
      ["Batman â€“ Arkham Asylum (1990) (GN)"],
    ],
  ];
  for (const [title, name, wrongYears] of titles) {
    assert.deepEqual(parseComicCollectionRelease(title, name), { kind: "collection" }, name);
    const target: Target = { data: title, season: 1, units: [1] };
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict, false, catalog);
    assert.ok(offer, name);
    assert.equal(offer.unit, 1, name);
    assert.deepEqual(offer.plan.coverage, [1], name);
    assert.deepEqual(
      offer.plan.volume,
      { number: 1, first: 1, last: 1, edition: "listing-collection-1-1" },
      name,
    );
    const decided = bookDecision(target, verdict, catalog);
    assert.equal(decided.outcome, "review", name);
    assert.deepEqual(decided.units, [1], name);
    assert.ok(!decided.reasons.includes("collection instead of issues"), name);
    // A later edition year is the edition's own year for a single-run GN.
    for (const later of wrongYears) {
      const release = getComics(later);
      const [verdict] = decide(target, [release]);
      assert.ok(bookOffer(target, release, verdict, false, catalog), later);
    }
    const multiTarget: Target = { data: title, season: 1, units: [1, 2] };
    const multiRelease = getComics(name);
    const [multiVerdict] = decide(multiTarget, [multiRelease]);
    assert.equal(bookOffer(multiTarget, multiRelease, multiVerdict, false, catalog), undefined);
  }
});

test("markerless exact-title/year listings map single-work graphic novels and reject wrong years or runs", () => {
  const arkham: Title = {
    id: "comic:batman-arkham-asylum-1989",
    name: "Batman: Arkham Asylum â€“ A Serious House on Serious Earth",
    year: 1989,
    kind: "comic",
    aliases: [
      "Batman: Arkham Asylum",
      "Batman Arkham Asylum",
      "Batman: Arkham Asylum - A Serious House on Serious Earth",
      "Arkham Asylum: A Serious House on Serious Earth",
      "Arkham Asylum",
    ],
    finished: true,
    released: 1,
  };
  const target: Target = { data: arkham, season: 1, units: [1] };
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 1, 6)]);
  for (const name of [
    "Arkham Asylum â€“ A Serious House on Serious Earth (1989)",
    "Arkham Asylum â€“ A Serious House on Serious Earth (1989) (Digital)",
    "Batman â€“ Arkham Asylum (1989)",
  ]) {
    const release = getComics(name, { mirrors: [] });
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict, false, catalog);
    assert.ok(offer, name);
    assert.equal(offer.unit, 1, name);
    assert.equal(offer.plan.source, "getcomics", name);
    assert.equal(offer.plan.ref, "/comics/alias-tpb/", name);
    assert.equal(offer.plan.mirrors, undefined, name);
    assert.deepEqual(offer.plan.coverage, [1], name);
    assert.deepEqual(
      offer.plan.volume,
      { number: 1, first: 1, last: 1, edition: "listing-collection-1-1" },
      name,
    );
    const decided = bookDecision(target, verdict, catalog);
    assert.equal(decided.outcome, "review", name);
    assert.deepEqual(decided.units, [1], name);
    assert.ok(!decided.reasons.includes("spin-off or different title"), name);
    assert.ok(!decided.reasons.includes("unit mapping required"), name);
  }
  for (const wrong of [
    "Arkham Asylum â€“ A Serious House on Serious Earth (1990)",
    "Batman â€“ Arkham Asylum New Edition (2020)",
    "Arkham Asylum â€“ A Serious House on Serious Earth Vol. 1 (1989)",
  ]) {
    const release = getComics(wrong, { mirrors: [] });
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, wrong);
  }
  // A markerless listing for a serialized run is still not a single-work GN.
  const serialized = getComics("Alias (2001)");
  const [serializedVerdict] = decide(seriesTarget([1]), [serialized]);
  assert.equal(bookOffer(seriesTarget([1]), serialized, serializedVerdict), undefined);
  // An ongoing series that happens to have one released issue is not a GN either.
  const ongoingTarget: Target = {
    data: { ...alias, finished: false, released: 1 },
    season: 1,
    units: [1],
  };
  const ongoingRelease = getComics("Alias (2001)", { mirrors: [] });
  const [ongoingVerdict] = decide(ongoingTarget, [ongoingRelease]);
  assert.equal(bookOffer(ongoingTarget, ongoingRelease, ongoingVerdict), undefined);
});

test("single collected-volume catalog titles map exact GetComics listings including year-suffixed aliases", () => {
  const titles: [Title, string][] = [
    [
      {
        id: "comic:space-relic-hunters-2026",
        name: "Space Relic Hunters",
        year: 2026,
        kind: "comic",
        aliases: ["Space Relic Hunters Runberg", "Runberg Space Relic Hunters"],
        finished: true,
        released: 1,
      },
      "Space Relic Hunters (2026)",
    ],
    [
      {
        id: "comic:superman-by-grant-morrison-omnibus-2021",
        name: "Superman by Grant Morrison Omnibus",
        year: 2021,
        kind: "comic",
        aliases: [
          "Superman by Grant Morrison Omnibus (2021)",
          "Superman Grant Morrison Omnibus",
          "Superman by Grant Morrison",
          "Grant Morrison Superman Omnibus",
        ],
        finished: true,
        released: 1,
      },
      "Superman by Grant Morrison Omnibus (2021)",
    ],
    [
      {
        id: "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
        name: "Iron Man Epic Collection Vol. 1: The Golden Avenger",
        year: 2014,
        kind: "comic",
        aliases: [
          "Iron Man Epic Collection Vol. 1 The Golden Avenger",
          "Iron Man Epic Collection Vol 1 The Golden Avenger",
          "Iron Man Epic Collection Volume 1 The Golden Avenger",
          "Iron Man Epic Collection: The Golden Avenger",
        ],
        finished: true,
        released: 1,
      },
      "Iron Man Epic Collection Vol. 1 â€“ The Golden Avenger (2014)",
    ],
    [
      {
        id: "comic:deicidium-vol-1-returned-2026",
        name: "Deicidium Vol. 1: Returned",
        year: 2026,
        kind: "comic",
        aliases: [
          "Deicidium",
          "Deicidium Vol. 1 Returned",
          "Deicidium Vol 1 Returned",
          "Deicidium Volume 1 Returned",
          "Deicidium Vol. 1: Returned TP",
        ],
        finished: true,
        released: 1,
      },
      "Deicidium Vol. 1 â€“ Returned (2026)",
    ],
    [
      {
        id: "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
        name: "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
        year: 2014,
        kind: "comic",
        aliases: [
          "Amazing Spider-Man Epic Collection Vol. 1 Great Power",
          "Amazing Spider-Man Epic Collection Vol 1 Great Power",
          "Amazing Spider-Man Epic Collection Volume 1 Great Power",
          "Amazing Spider-Man Epic Collection: Great Power",
          "The Amazing Spider-Man Epic Collection Vol. 1: Great Power",
        ],
        finished: true,
        released: 1,
      },
      "Amazing Spider-Man Epic Collection Vol. 1 â€“ Great Power (2014)",
    ],
  ];
  for (const [title, name] of titles) {
    const target: Target = { data: title, season: 1, units: [1] };
    const release = getComics(name, { mirrors: [] });
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict);
    assert.ok(offer, name);
    assert.equal(offer.unit, 1, name);
    assert.equal(offer.plan.source, "getcomics", name);
    assert.deepEqual(offer.plan.coverage, [1], name);
    assert.deepEqual(
      offer.plan.volume,
      { number: 1, first: 1, last: 1, edition: "listing-collection-1-1" },
      name,
    );
    const decided = bookDecision(target, verdict);
    assert.equal(decided.outcome, "review", name);
    assert.deepEqual(decided.units, [1], name);
  }
  // Alias-with-year matching still rejects wrong listing years and volumes.
  const superman = titles[1] as [Title, string];
  for (const wrong of [
    "Superman by Grant Morrison Omnibus Vol. 2 (2021)",
  ]) {
    const release = getComics(wrong, { mirrors: [] });
    const target: Target = { data: superman[0], season: 1, units: [1] };
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict), undefined, wrong);
  }
  const laterEdition = getComics("Superman by Grant Morrison Omnibus (2022)", { mirrors: [] });
  const laterTarget: Target = { data: superman[0], season: 1, units: [1] };
  const [laterVerdict] = decide(laterTarget, [laterEdition]);
  assert.ok(bookOffer(laterTarget, laterEdition, laterVerdict));
});

test("GetComics-stated TPB runs are trusted despite conflicting catalog collections", () => {
  const daredevil: Title = {
    id: "comic:daredevil-born-again",
    name: "Daredevil: Born Again",
    year: 1986,
    kind: "comic",
    aliases: ["Daredevil Born Again", "Daredevil"],
    finished: true,
  };
  const source = {
    publisher: "Marvel",
    url: "https://www.marvel.com/comics/series/daredevil",
    checked: "2020-01-01",
  };
  const catalog = validateVerifiedEditionCatalog({
    version: 1,
    updated: "2020-01-01",
    sources: [
      { id: "marvel-publisher", role: "publisher", ...source },
      { id: "marvel-collected", role: "collected-edition", ...source },
    ],
    series: [
      {
        title: daredevil.id,
        name: daredevil.name,
        year: daredevil.year,
        kind: "comic",
        provenance: ["marvel-publisher", "marvel-collected"],
        checked: "2020-01-01",
        editions: [
          { ...tpb("daredevil-born-again-tpb-v01", 1, 227, 233), released: "1987-01-01" },
          { ...tpb("daredevil-born-again-tpb-v02", 1, 227, 233), released: "1990-01-01" },
          { ...tpb("daredevil-born-again-tpb-v03", 1, 227, 233), released: "1995-01-01" },
        ],
      },
    ],
  });
  const units = [227, 228, 229, 230, 231, 232, 233];
  const target: Target = { data: daredevil, season: 1, units };
  for (const name of [
    "Daredevil â€“ Born Again (TPB) (1987) (#227-233)",
    "Daredevil â€“ Born Again (TPB) (1987) (collects #227-233)",
    "Daredevil â€“ Born Again TPB (1987) (Digital) (Zone-Empire) (#227-233)",
  ]) {
    assert.deepEqual(parseComicCollectionRelease(daredevil, name), {
      kind: "tpb",
      issues: units,
    });
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict, false, catalog);
    assert.ok(offer, name);
    assert.equal(offer.unit, 227, name);
    assert.deepEqual(offer.plan.coverage, units, name);
    assert.deepEqual(
      offer.plan.volume,
      { number: 1, first: 227, last: 233, edition: "listing-tpb-227-233" },
      name,
    );
    const decided = bookDecision(target, verdict, catalog);
    assert.equal(decided.outcome, "review", name);
    assert.deepEqual(decided.units, units, name);
    assert.ok(!decided.reasons.includes("collection instead of issues"), name);
  }
  // Wrong-run, pre-series, incomplete and unstated runs remain rejected; a
  // later edition year with a stated complete range is allowed.
  for (const name of [
    "Daredevil - Born Again (TPB) (1985) (#227-233)",
    "Daredevil - Born Again (TPB) (1987) (collects #227-232)",
    "Daredevil - Born Again (TPB) (1987)",
  ]) {
    const release = getComics(name);
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict, false, catalog), undefined, name);
  }
  const laterEdition = getComics("Daredevil - Born Again (TPB) (2010) (collects #227-233)");
  const [laterVerdict] = decide(target, [laterEdition]);
  assert.ok(bookOffer(target, laterEdition, laterVerdict, false, catalog));
});

test("covering Born Again TPB outranks and suppresses individual issue candidates", () => {
  const daredevil: Title = {
    id: "comic:daredevil-born-again",
    name: "Daredevil: Born Again",
    year: 1986,
    kind: "comic",
    aliases: ["Daredevil Born Again", "Daredevil"],
    finished: true,
  };
  const catalog = loadVerifiedEditionCatalogSync();
  const bornAgainTpb = getComics("Daredevil â€“ Born Again (TPB) (1987)", {
    ref: "/marvel/daredevil-born-again-tpb-1987/",
    mirrors: ["pixeldrain:BornAgainTpb"],
  });
  const singles = Array.from({ length: 7 }, (_, index) => {
    const unit = 227 + index;
    return getComics(`Daredevil #${unit} (1986) (Digital)`, {
      ref: `/marvel/daredevil-${unit}/`,
      mirrors: [`pixeldrain:Daredevil${unit}`],
    });
  });
  const units = singles.map((_, index) => 227 + index);
  for (const requested of [units, [227, 228, 229], [230, 231, 232, 233]]) {
    const target: Target = { data: daredevil, season: 1, units: requested };
    const rows = decide(target, [...singles, bornAgainTpb], catalog);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.hit, bornAgainTpb);
    const decided = bookDecision(target, rows[0]!, catalog);
    assert.equal(decided.outcome, "review");
    assert.deepEqual(decided.units, requested);
    const offer = bookOffer(target, bornAgainTpb, rows[0]!, false, catalog);
    assert.ok(offer?.plan.volume);
    assert.equal(offer.plan.volume.first, 227);
    assert.equal(offer.plan.volume.last, 233);
  }

  // Without a covering collection, individual issues remain selectable.
  const partial = catalogWith([tpb("alias-tpb-v01", 1, 1, 3)]);
  const partialTarget = seriesTarget([1, 2, 3, 4, 5, 6]);
  const partialSingles = [4, 5, 6].map((unit) =>
    getComics(`Alias #${unit} (2001) (Digital)`, {
      ref: `/comics/alias-${unit}/`,
      mirrors: [`pixeldrain:Alias${unit}`],
    }),
  );
  const partialRows = decide(partialTarget, partialSingles, partial);
  assert.equal(partialRows.length, 3);
  assert.deepEqual(partialRows.map((row) => row.units[0]).sort((a, b) => a! - b!), [4, 5, 6]);
  for (const row of partialRows) {
    assert.equal(bookDecision(partialTarget, row, partial).outcome, "review");
    assert.ok(bookOffer(partialTarget, row.hit, row, false, partial));
  }
  // A collection that does not cover all requested units does not suppress them.
  const partialCollection = getComics("Alias (2001) TPB Vol. 1 (Digital)", {
    ref: "/comics/alias-tpb-1/",
    mirrors: ["pixeldrain:AliasTpb1"],
  });
  const mixed = decide(partialTarget, [...partialSingles, partialCollection], partial);
  assert.equal(mixed.length, 4);
  assert.ok(mixed.some((row) => row.hit === partialCollection));
  assert.ok(mixed.some((row) => row.hit === partialSingles[0]));
});

test("partial verified collections approve covered units while uncovered requested units remain selectable", () => {
  // Verified collection maps issues 4-54 of a requested 4-72 run. Covered
  // units use the collection; remaining units stay independently acquirable.
  const covered = Array.from({ length: 51 }, (_, index) => index + 4);
  const catalog = catalogWith([tpb("alias-tpb-v01", 1, 4, 54)]);
  const requested = Array.from({ length: 69 }, (_, index) => index + 4);
  const target = seriesTarget(requested);
  const collection = getComics("Alias (2001) TPB Vol. 1 (Digital).cbz", {
    ref: "/comics/alias-tpb-1/",
    mirrors: ["pixeldrain:AliasTpb1"],
  });
  const singles = [4, 55, 70, 71, 72].map((unit) =>
    getComics(`Alias #${unit} (2001) (Digital)`, {
      ref: `/comics/alias-${unit}/`,
      mirrors: [`pixeldrain:Alias${unit}`],
    }),
  );
  const [verdict] = decide(target, [collection]);
  const offer = bookOffer(target, collection, verdict, false, catalog);
  assert.ok(offer);
  assert.equal(offer.unit, 4);
  assert.deepEqual(offer.plan.coverage, covered);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 4,
    last: 54,
    edition: "alias-tpb-v01",
  });
  const decided = bookDecision(target, verdict, catalog);
  assert.equal(decided.outcome, "review");
  assert.deepEqual(decided.units, covered);

  // The collection suppresses singles only for covered units. Uncovered 55
  // and 70-72 remain selectable candidates alongside the collection.
  const rows = decide(target, [...singles, collection], catalog);
  assert.ok(rows.some((row) => row.hit === collection));
  assert.ok(!rows.some((row) => row.hit === singles[0]));
  for (const single of singles.slice(1)) assert.ok(rows.some((row) => row.hit === single));

  // Wrong-run issue years remain rejected even alongside a partial mapping.
  const wrongYear = getComics("Alias #4-72 (2019) (Digital).cbz", {
    ref: "/comics/alias-4-72/",
    mirrors: ["pixeldrain:AliasTpb1"],
  });
  const [wrongVerdict] = decide(target, [wrongYear]);
  assert.equal(bookOffer(target, wrongYear, wrongVerdict, false, catalog), undefined);
  // A verified collection with no overlap with the requested units is not offered.
  const disjoint = catalogWith([tpb("alias-tpb-v01", 1, 1, 3)]);
  const disjointTarget = seriesTarget([55, 56, 57]);
  const [disjointVerdict] = decide(disjointTarget, [collection]);
  assert.equal(bookOffer(disjointTarget, collection, disjointVerdict, false, disjoint), undefined);
});

test("Walking Dead Comics heading parses and offers the stated issue run", () => {
  const walkingDead: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: ["Walking Dead", "The Walking Dead 2003"],
    finished: true,
    released: 12,
  };
  const hit = getComics("The Walking Dead Comics #1 \u2013 193 (2003-2019)", {
    ref: "/comics/walking-dead/",
    mirrors: ["pixeldrain:WalkingDead1"],
  });
  const units = Array.from({ length: 12 }, (_, index) => index + 1);
  const target = { data: walkingDead, season: 1, units };
  const [verdict] = decide(target, [hit]);
  assert.equal(verdict.outcome, "review");
  assert.deepEqual(verdict.units, units);
  const parsed = parseComicCollectionRelease(walkingDead, hit.name);
  assert.deepEqual(parsed, { issues: Array.from({ length: 193 }, (_, index) => index + 1) });
  const catalog = loadVerifiedEditionCatalogSync();
  assert.equal(verifiedComicCollection(catalog, walkingDead, parsed as never), undefined);
  const offer = bookOffer(target, hit, verdict, false, catalog);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.deepEqual(offer.plan.coverage, units);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 193,
    edition: "listing-collection-1-193",
  });
  const decision = bookDecision(target, verdict, catalog);
  assert.equal(decision.outcome, "review");
  assert.deepEqual(decision.units, units);
  for (const name of [
    "The Walking Dead Deluxe #1 - 193 (2003-2019)",
    "The Walking Dead Comics: Survivors #1 - 193 (2003-2019)",
    "The Walking Dead Comics Comics #1 - 193 (2003-2019)",
    "The Walking Dead Comics #1 - 193 (2004-2019)",
    "The Walking Dead Comics #1 - 193",
  ])
    assert.equal(parseComicCollectionRelease(walkingDead, name), undefined, name);
});

test("live MONSTERS (2021) markerless single-book listing starts and can be approved", () => {
  const monsters: Title = {
    id: "getcomics:monsters:2021",
    name: "MONSTERS",
    year: 2021,
    kind: "comic",
    aliases: [],
  };
  const release = getComics("MONSTERS (2021)", {
    ref: "/other-comics/monsters-2021/",
    mirrors: ["pixeldrain:dygvLP19"],
    bytes: undefined,
  });
  const target: Target = { data: monsters, season: 1, units: [1] };
  const fit = comicListingFit(monsters, release, [1]);
  assert.equal(fit.workMatch, true);
  assert.equal(fit.yearOk, true);
  assert.equal(fit.full, true);
  assert.equal(fit.autoSafe, true);
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict, false, loadVerifiedEditionCatalogSync());
  assert.ok(offer);
  assert.equal(offer.unit, 1);
  assert.equal(offer.plan.complete, true);
  assert.deepEqual(offer.plan.coverage, [1]);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 1,
    edition: "listing-collection-1-1",
  });
});

test("live Marvel Zombies Complete Collection Vol. 1-3 maps verified #1-5", () => {
  const zombies: Title = {
    id: "getcomics:marvelzombies:2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
  };
  const name = "Marvel Zombies \u2013 The Complete Collection Vol. 1 \u2013 3 (2013-2014)";
  const release = getComics(name, {
    ref: "/marvel/marvel-zombies-the-complete-collection-vol-1-2-2013-2014/",
    mirrors: ["pixeldrain:MarvelZombies1"],
    bytes: 2300000000,
  });
  const catalog = loadVerifiedEditionCatalogSync();
  const verified = verifiedComicCollection(
    catalog,
    zombies,
    { kind: "collection", volume: 1 },
    "2026-12-30",
  );
  assert.equal(verified?.edition.id, "marvel-zombies-complete-collection-v01");
  assert.deepEqual(verified?.units, [1, 2, 3, 4, 5]);
  const target: Target = { data: zombies, season: 1, units: [1, 2, 3, 4, 5] };
  const fit = comicListingFit(zombies, release, target.units);
  assert.equal(fit.workMatch, true);
  assert.equal(fit.yearOk, true);
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, verdict, false, catalog);
  assert.ok(offer);
  assert.equal(offer.plan.complete, true);
  assert.deepEqual(offer.plan.coverage, [1, 2, 3, 4, 5]);
  assert.deepEqual(offer.plan.volume, {
    number: 1,
    first: 1,
    last: 5,
    edition: "marvel-zombies-complete-collection-v01",
  });
});

test("markerless listings stay out when the catalog, database or same search shows a series", () => {
  const markerless = (name: string, year: number): Title => ({
    id: "getcomics:" + name.toLowerCase() + ":" + year,
    name,
    year,
    kind: "comic",
    aliases: [],
  });
  const decision = { key: "k", outcome: "review" as const, units: [] as number[], reasons: [] as string[] };
  for (const [name, year, context] of [
    ["Nightwing", 2016, { otherListings: ["Nightwing #1 (2016)"] }],
    ["Batman", 2016, { otherListings: ["Batman Vol. 1 (2016)"] }],
    ["Hawkeye", 2012, { otherListings: ["Hawkeye #1-22 (2012-2015)"] }],
    ["Hawkeye", 2012, { otherRunYears: [2016] }],
    ["Saga", 2012, {}],
  ] as const) {
    const title = markerless(name, year);
    const release = getComics(`${name} (${year})`, {
      ref: "/other-comics/" + name.toLowerCase() + "-" + year + "/",
    });
    const target: Target = { data: title, season: 1, units: [1] };
    const fit = comicListingFit(title, release, [1], context);
    assert.equal(fit.workMatch, true, name);
    assert.equal(fit.autoSafe, false, name + " must not auto-approve as a whole work");
    assert.equal(fit.markerless, false, name);
    assert.equal(bookOffer(target, release, decision, false, undefined, context), undefined, name);
  }
  const monsters = markerless("MONSTERS", 2021);
  const monstersRelease = getComics("MONSTERS (2021)", {
    ref: "/other-comics/monsters-2021/",
    mirrors: ["pixeldrain:dygvLP19"],
    bytes: undefined,
  });
  const offer = bookOffer(
    { data: monsters, season: 1, units: [1] },
    monstersRelease,
    decision,
  );
  assert.ok(offer);
  assert.equal(offer.plan.markerless, true);
});
