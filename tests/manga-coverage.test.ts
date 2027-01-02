import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import {
  parseMangaFile,
  parseMangaRelease,
} from "../packages/core/book-feed-match";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import {
  parseMangaIntent,
  planMangaCoverage,
  selectMangaCollection,
  verifiedMangaCoverageText,
  type MangaPublication,
} from "../packages/core/manga";
import { safeMangaListingRank } from "../packages/core/manga-selection";
import { MANGA_QUALITY_POLICY } from "../packages/core/manga-quality";
import {
  collectMangaEvidence,
  decide,
  type Hit,
  type Target,
} from "../packages/core/selection";
import {
  loadVerifiedEditionCatalog,
  validateVerifiedEditionCatalog,
  verifiedCatalogIdentity,
} from "../packages/core/verified-editions";
import type { EditionInput } from "../packages/core/releases";

const base: Title = {
  id: "manga:coverage",
  name: "Coverage Ledger",
  year: 2024,
  kind: "manga",
  aliases: [],
};

const volume = (number: number, start: number, end: number): EditionInput => ({
  id: "v" + number,
  format: "volume",
  language: "en",
  quality: 80,
  start,
  end,
  released: "2020-01-01",
  volume: number,
});

test("only installed chapter 120 stays honest: missing 1-119 and unresolved latest", () => {
  const plan = planMangaCoverage({
    title: base,
    assets: [{ unit: 120, state: "available" }],
    day: "2026-12-22",
  });
  assert.equal(plan.publicationVerified, false);
  assert.equal(plan.latestUnresolved, true);
  assert.equal(plan.unknownTotal, true);
  assert.equal(plan.publication, undefined);
  assert.deepEqual(plan.desiredUnits, Array.from({ length: 120 }, (_, index) => index + 1));
  assert.deepEqual(plan.installedUnits, [120]);
  assert.deepEqual(plan.missingUnits, Array.from({ length: 119 }, (_, index) => index + 1));
  assert.equal(plan.complete, false);
  assert.equal(plan.caughtUp, false);
});

test("verified volumes 1-65 plus exact files 66-120 reach publication endpoint 143 without duplicate 120", () => {
  const editions: EditionInput[] = [];
  for (let number = 1; number <= 64; number++) editions.push(volume(number, number, number));
  editions.push(volume(65, 65, 120));
  const assets = [];
  for (let number = 1; number <= 65; number++)
    assets.push({
      unit: number,
      state: "available",
      editionId: "v" + number,
      volumeNumber: number,
    });
  for (let unit = 66; unit <= 120; unit++) assets.push({ unit, state: "available" });
  // Overlapping/exact evidence for chapter 120 must deduplicate as well.
  assets.push({ unit: 120, state: "available" });
  const publication: MangaPublication = {
    through: 143,
    finished: false,
    source: "mangabaka",
  };
  const plan = planMangaCoverage({
    title: {
      ...base,
      publication,
      // Discovered/seen catalog units must not broaden or narrow the endpoint plan.
      units: [1, 2, 3, 120],
    },
    editions,
    assets,
    day: "2026-12-22",
  });
  assert.equal(plan.publicationVerified, true);
  assert.equal(plan.latestUnresolved, false);
  assert.equal(plan.unknownTotal, false);
  assert.deepEqual(plan.publication, publication);
  assert.deepEqual(plan.desiredUnits, Array.from({ length: 143 }, (_, index) => index + 1));
  assert.deepEqual(plan.installedUnits, Array.from({ length: 120 }, (_, index) => index + 1));
  assert.equal(plan.installedUnits.filter((unit) => unit === 120).length, 1);
  assert.deepEqual(plan.missingUnits, Array.from({ length: 23 }, (_, index) => index + 121));
  assert.ok(!plan.missingUnits.includes(120));
  assert.ok(plan.installedByUnit.every((entry, index) => entry.unit === index + 1));
  assert.equal(plan.complete, false);
  assert.equal(plan.caughtUp, false);
  assert.match(plan.notes.join(" "), /verified through chapter 143/);
  assert.match(plan.notes.join(" "), /coverage incomplete/);
});

test("completion requires a verified finished endpoint while ongoing catch-up is not complete", () => {
  const chapters = [1, 2, 3].map((unit) => ({ unit, state: "available" }));
  const finished = planMangaCoverage({
    title: {
      ...base,
      publication: { through: 3, finished: true, source: "mangabaka" },
      finished: true,
    },
    assets: chapters,
    day: "2026-12-22",
  });
  assert.equal(finished.complete, true);
  assert.equal(finished.caughtUp, true);
  assert.deepEqual(finished.missingUnits, []);

  const ongoing = planMangaCoverage({
    title: {
      ...base,
      publication: { through: 3, finished: false, source: "mangabaka" },
      finished: false,
    },
    assets: chapters,
    day: "2026-12-22",
  });
  assert.equal(ongoing.complete, false);
  assert.equal(ongoing.caughtUp, true);
  assert.match(ongoing.notes.join(" "), /not complete/);
  assert.ok(!/collection complete/.test(ongoing.notes.join(" ")));

  const unresolved = planMangaCoverage({
    title: { ...base, finished: true },
    assets: chapters,
    day: "2026-12-22",
  });
  assert.equal(unresolved.publicationVerified, false);
  assert.equal(unresolved.complete, false);
  assert.equal(unresolved.latestUnresolved, true);
});

test("edition mapping expands only with verified volume evidence and exact files stay exact", () => {
  const mapping = volume(1, 1, 4);
  const unverified = planMangaCoverage({
    title: base,
    editions: [mapping],
    assets: [{ unit: 1, state: "available", editionId: "v1" }],
    day: "2026-12-22",
  });
  assert.deepEqual(unverified.installedUnits, [1]);

  const verified = planMangaCoverage({
    title: base,
    editions: [mapping],
    assets: [{ unit: 1, state: "available", editionId: "v1", volumeNumber: 1 }],
    day: "2026-12-22",
  });
  assert.deepEqual(verified.installedUnits, [1, 2, 3, 4]);
});

function kaguraTarget(editions: EditionInput[]): Target {
  const data: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  return {
    data,
    season: 1,
    units: [...Array.from({ length: 119 }, (_, index) => index + 1), ...Array.from({ length: 23 }, (_, index) => index + 121)],
    requested: Array.from({ length: 143 }, (_, index) => index + 1),
    availableUnits: [120],
    mangaCollection: true,
    editions: editions.map((entry) => ({
      id: entry.id,
      format: entry.format,
      language: entry.language,
      quality: entry.quality,
      start: entry.start,
      end: entry.end,
      released: entry.released,
      ...(entry.volume ? { volume: entry.volume } : {}),
    })),
  };
}

function kaguraEditions(includeUpgradeVolumes = true): EditionInput[] {
  const ranges: [number, number, number][] = [
    [1, 1, 8],
    [2, 9, 18],
    [3, 19, 27],
    [4, 28, 37],
    [5, 38, 46],
    [6, 47, 56],
    [7, 57, 65],
  ];
  if (includeUpgradeVolumes) {
    ranges.push([8, 66, 74], [9, 75, 85]);
  }
  return ranges.map(([number, start, end]) => ({
    id: "kagura-v" + number,
    format: "volume",
    language: "en",
    quality: 85,
    start,
    end,
    released: "2024-01-01",
    volume: number,
  }));
}

function kaguraHits(): Hit[] {
  const fixture = JSON.parse(
    readFileSync("tests/fixtures/kagurabachi-quality.json", "utf8"),
  ) as {
    listings: {
      key: string;
      id: string;
      provider: string;
      title: string;
      submitter: string;
      groupClaim: string;
      infoHash: string;
      files: { name: string }[];
    }[];
  };
  return fixture.listings.map((listing) => ({
    provider: listing.provider,
    ref: "/view/" + listing.id,
    name: listing.title,
    infoHash: listing.infoHash,
    seeds: 12,
    issuer: listing.groupClaim ?? listing.submitter,
    language: "en",
    files: listing.files.map((file) => file.name),
    bytes: listing.files.length * 3_000_000,
  }));
}

test("synthetic Kagurabachi collection planner ranks volume upgrades, skips existing 120, keeps 121-143 missing and bonuses separate", () => {
  const target = kaguraTarget(kaguraEditions());
  const hits = kaguraHits();
  const evidence = collectMangaEvidence(target, hits);
  assert.ok(
    evidence.bonus.some(
      (item) => item.kind === "chapter" && item.whole === 92 && item.decimal === "1",
    ),
  );
  assert.ok(
    evidence.bonus.some(
      (item) => item.kind === "chapter" && item.whole === 58 && item.decimal === "1",
    ),
  );
  assert.equal(evidence.unresolved.length, 0);
  const plan = selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: [120],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
  const volumes = plan.selected.filter((entry) => entry.kind === "volume");
  const chapters = plan.selected.filter((entry) => entry.kind === "chapter");
  assert.deepEqual(
    volumes.map((entry) => entry.number),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.deepEqual(
    chapters.map((entry) => entry.number),
    Array.from({ length: 34 }, (_, index) => 86 + index),
  );
  const upgrade = plan.selected.filter((entry) => entry.kind === "volume" && entry.number >= 8);
  assert.ok(upgrade.every((entry) => entry.hitKey === evidence.candidates.find((c) => c.number === 8)?.hitKey));
  assert.ok(plan.selected.every((entry) => entry.file && /\.cbz$/.test(entry.file)));
  assert.ok(plan.selected.every((entry) => entry.coverage.every((unit) => entry.adds.includes(unit) || unit === 120 || plan.coveredUnits.includes(unit))));
  assert.deepEqual(plan.coveredUnits, Array.from({ length: 120 }, (_, index) => index + 1));
  assert.deepEqual(plan.missingUnits, Array.from({ length: 23 }, (_, index) => index + 121));
  assert.equal(plan.missingUnits.includes(120), false);
  assert.ok(!plan.selected.some((entry) => entry.kind === "chapter" && entry.number === 120));
  assert.ok(!plan.selected.some((entry) => entry.kind === "chapter" && entry.number >= 66 && entry.number <= 85));
  assert.match(plan.needs.join(" "), /Uncovered chapters 121-143/);
  const verdict = decide(target, hits);
  const main = verdict.find((entry) => entry.hit.ref === "/view/2106254");
  assert.ok(main);
  assert.equal(main.outcome, "review");
  assert.ok(main.units.includes(1));
  assert.ok(main.units.includes(65));
  assert.ok(main.units.includes(66));
  assert.ok(!main.units.includes(120));
  assert.ok(main.reasons.some((reason) => /bonus chapter 92\.1/.test(reason)));
});

test("missing or ambiguous volume mappings expose precise unresolved needs and never infer volume ranges", () => {
  const target = kaguraTarget(kaguraEditions(false));
  const hits = kaguraHits();
  const evidence = collectMangaEvidence(target, hits);
  const volumeNeeds = evidence.unresolved.filter((need) => need.kind === "volume");
  assert.ok(volumeNeeds.some((need) => need.number === 8 && /no verified English edition mapping/.test(need.reason)));
  assert.ok(volumeNeeds.some((need) => need.number === 9 && /no verified English edition mapping/.test(need.reason)));
  assert.ok(volumeNeeds.every((need) => need.file && need.file.includes("v0")));
  const plan = selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: [120],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
  assert.ok(plan.needs.some((need) => /Volume 8 .*no verified English edition mapping/.test(need)));
  // Only exact chapter files can cover 66-85 when the volume mapping is absent.
  assert.deepEqual(
    plan.selected.filter((entry) => entry.kind === "chapter").map((entry) => entry.number),
    Array.from({ length: 54 }, (_, index) => 66 + index),
  );
  assert.deepEqual(plan.missingUnits, Array.from({ length: 23 }, (_, index) => index + 121));

  const rangeHit: Hit = {
    provider: "nyaa",
    ref: "/view/7090",
    name: "Kagurabachi v01-07 (2024) (Digital)",
    infoHash: "c".repeat(40),
    seeds: 4,
    language: "en",
    bytes: 1024,
  };
  const rangeEvidence = collectMangaEvidence(target, [rangeHit]);
  assert.equal(rangeEvidence.candidates.length, 0);
  assert.ok(rangeEvidence.unresolved.some((need) => /not inferred/.test(need.reason)));
});

test("exact manga file parser distinguishes chapters, volumes, decimal bonuses and ranges", () => {
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  assert.deepEqual(parseMangaFile(title, "Kagurabachi c120.cbz"), {
    kind: "chapter",
    number: 120,
    canonical: "Kagurabachi c120.cbz",
  });
  assert.deepEqual(parseMangaFile(title, "Kagurabachi v08.cbz"), {
    kind: "volume",
    number: 8,
    canonical: "Kagurabachi v08.cbz",
  });
  assert.equal(parseMangaFile(title, "Kagurabachi c120.5.cbz")?.kind, "bonus");
  assert.equal(parseMangaFile(title, "Kagurabachi v08.5.cbz")?.kind, "bonus");
  assert.equal(parseMangaFile(title, "Kagurabachi v02-07.cbz")?.kind, "range");
  assert.equal(parseMangaFile(title, "Other Series v08.cbz"), undefined);
  assert.equal(parseMangaRelease(title, "Kagurabachi v08 (Digital)")?.kind, "volume");
  assert.equal(parseMangaRelease(title, "Kagurabachi 120.5 (Digital)")?.kind, "bonus");
  assert.equal(parseMangaRelease(title, "Kagurabachi v01-07 (Digital)")?.kind, "range");
});

test("claim-only manga listing selection uses quality claims without digital/v2 scores or unstable ties", () => {
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: title, season: 1, units: [98] };
  const release = (name: string, ref: string, extra: Partial<Hit> = {}): Hit => ({
    provider: "nyaa",
    ref,
    name,
    infoHash: (ref.includes("a") ? "a" : "b").repeat(40),
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: ["Kagurabachi c098.cbz"],
    bytes: 1024,
    ...extra,
  });
  const plain = release("[ScanGroup] Kagurabachi - Chapter 098 [English]", "/view/1a");
  const revision = release("[ScanGroup] Kagurabachi - Chapter 98 v2 [English]", "/view/2b");
  const digital = release("[ScanGroup] Kagurabachi - Chapter 097 [Digital] [English]", "/view/3b");
  assert.equal(safeMangaListingRank(revision)?.claims.volume, false);
  assert.equal(safeMangaListingRank(revision)?.status, "claim-only");
  assert.equal(safeMangaListingRank(revision)?.score, undefined);
  const forward = decide(target, [plain, revision]).map((entry) => entry.key);
  const reverse = decide(target, [revision, plain]).map((entry) => entry.key);
  assert.deepEqual(forward, reverse, "claim-only manga ordering is deterministic and input-order independent");
  const verdicts = decide(target, [plain, revision]);
  assert.ok(verdicts.every((entry) => entry.outcome !== "reject"));
  assert.ok(verdicts.every((entry) => entry.quality === 0));
  assert.ok(verdicts.every((entry) => /claim-only \(no measured score\)/.test(entry.ranking.summary)));
  assert.ok(verdicts.every((entry) => !/digital edition/.test(entry.ranking.summary)));
  const [digitalVerdict] = decide(
    { data: title, season: 1, units: [97] },
    [digital],
  );
  assert.equal(digitalVerdict.quality, 0);
  assert.match(digitalVerdict.ranking.summary, /claim-only \(no measured score\)/);
  assert.ok(!digitalVerdict.reasons.some((reason) => /quality 60|quality 40/.test(reason)));
  const evidence = collectMangaEvidence(kaguraTarget(kaguraEditions()), kaguraHits());
  assert.ok(evidence.candidates.every((candidate) => candidate.quality === 0));
  assert.ok(evidence.candidates.every((candidate) => typeof candidate.claimOrderKey === "string"));
  const planA = selectMangaCollection({
    desiredUnits: Array.from({ length: 143 }, (_, index) => index + 1),
    availableUnits: [120],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
  const reverseEvidence = collectMangaEvidence(kaguraTarget(kaguraEditions()), kaguraHits().reverse());
  const planB = selectMangaCollection({
    desiredUnits: Array.from({ length: 143 }, (_, index) => index + 1),
    availableUnits: [120],
    candidates: reverseEvidence.candidates,
    unresolved: reverseEvidence.unresolved,
    bonus: reverseEvidence.bonus,
  });
  assert.deepEqual(
    planA.selected.map((entry) => entry.key),
    planB.selected.map((entry) => entry.key),
    "claim-only collection selection is stable when discovery order is reversed",
  );
});

test("verified edition catalog exposes exact Kagurabachi volume boundaries and validates provenance", async () => {
  const catalog = await loadVerifiedEditionCatalog();
  assert.equal(catalog.version, 1);
  assert.ok(catalog.sources.some((source) => source.role === "publisher" && source.publisher.includes("VIZ")));
  assert.ok(catalog.sources.some((source) => source.role === "chapter-list"));
  const series = catalog.series.find((entry) => entry.title === "mangabaka:708");
  assert.ok(series);
  assert.deepEqual(
    series.editions.map((edition) => [edition.volume, edition.start, edition.end]),
    [
      [1, 1, 8],
      [2, 9, 18],
      [3, 19, 27],
      [4, 28, 37],
      [5, 38, 46],
      [6, 47, 56],
      [7, 57, 65],
      [8, 66, 74],
      [9, 75, 85],
    ],
  );
  assert.ok(series.editions.every((edition) => edition.format === "volume"));
  assert.ok(!series.editions.some((edition) => edition.format === "chapter"));
  assert.equal(
    verifiedCatalogIdentity(series, {
      id: "mangabaka:708",
      name: "Kagurabachi",
      year: 2023,
      kind: "manga",
    }),
    true,
  );
  assert.equal(
    verifiedCatalogIdentity(series, {
      id: "mangabaka:708",
      name: "Other Title",
      year: 2023,
      kind: "manga",
    }),
    false,
  );
  const raw = structuredClone(catalog) as unknown as {
    sources: { role: string; url: string }[];
    series: {
      provenance: string[];
      editions: { released: string; start: number; end: number; volume: number }[];
    }[];
  };
  assert.throws(
    () => validateVerifiedEditionCatalog({ ...raw, updated: "2999-01-01" }),
    /CATALOG_DATE/,
  );
  const missingChapterSource = structuredClone(raw);
  missingChapterSource.sources = missingChapterSource.sources.filter(
    (source) => source.role !== "chapter-list",
  );
  assert.throws(
    () => validateVerifiedEditionCatalog(missingChapterSource),
    /SOURCE_PROVENANCE/,
  );
  const badUrl = structuredClone(raw);
  badUrl.sources[0].url = "http://user:pass@example.org/x";
  assert.throws(() => validateVerifiedEditionCatalog(badUrl), /SOURCE_PROVENANCE/);
  const futureEdition = structuredClone(raw);
  futureEdition.series[0].editions[0].released = "2999-01-01";
  assert.throws(() => validateVerifiedEditionCatalog(futureEdition), /EDITION_DATE/);
  const overlap = structuredClone(raw);
  overlap.series[0].editions[1].start = 8;
  assert.throws(() => validateVerifiedEditionCatalog(overlap), /EDITION_CONFLICT/);
});

test("verified edition catalog maps Battle Angel Alita VIZ English volumes 1-9 to chapters 1-53", async () => {
  const catalog = await loadVerifiedEditionCatalog();
  const series = catalog.series.find((entry) => entry.title === "mangabaka:8221");
  assert.ok(series);
  assert.equal(series.name, "Battle Angel Alita");
  assert.equal(series.year, 1990);
  assert.equal(series.kind, "manga");
  assert.ok(series.provenance.some((id) => /^viz-/.test(id)));
  assert.ok(series.provenance.some((id) => /^wikipedia-/.test(id)));
  assert.deepEqual(
    series.editions.map((edition) => [edition.id, edition.volume, edition.start, edition.end]),
    [
      ["viz-en-v01", 1, 1, 7],
      ["viz-en-v02", 2, 8, 12],
      ["viz-en-v03", 3, 13, 17],
      ["viz-en-v04", 4, 18, 22],
      ["viz-en-v05", 5, 23, 29],
      ["viz-en-v06", 6, 30, 35],
      ["viz-en-v07", 7, 36, 41],
      ["viz-en-v08", 8, 42, 47],
      ["viz-en-v09", 9, 48, 53],
    ],
  );
  assert.ok(
    series.editions.every(
      (edition) =>
        edition.format === "volume" &&
        edition.language === "en" &&
        edition.quality === 90,
    ),
  );
  assert.equal(
    verifiedCatalogIdentity(series, {
      id: "mangabaka:8221",
      name: "Battle Angel Alita",
      year: 1990,
      kind: "manga",
    }),
    true,
  );
  const units = series.editions.flatMap((edition) =>
    Array.from({ length: edition.end - edition.start + 1 }, (_, index) => edition.start + index),
  );
  assert.deepEqual(
    units,
    Array.from({ length: 53 }, (_, index) => index + 1),
  );
});

function alitaTarget(): Target {
  const editions: EditionInput[] = [
    [1, 1, 7],
    [2, 8, 12],
    [3, 13, 17],
    [4, 18, 22],
    [5, 23, 29],
    [6, 30, 35],
    [7, 36, 41],
    [8, 42, 47],
    [9, 48, 53],
  ].map(([number, start, end]) => ({
    id: "viz-en-v0" + number,
    format: "volume",
    language: "en",
    quality: 90,
    start,
    end,
    released: "2017-01-01",
    volume: number,
  }));
  return {
    data: {
      id: "mangabaka:8221",
      name: "Battle Angel Alita",
      year: 1990,
      kind: "manga",
      aliases: ["GUNNM"],
      publication: { through: 53, finished: true, source: "mangabaka" },
      released: 53,
      finished: true,
    },
    season: 1,
    units: Array.from({ length: 53 }, (_, index) => index + 1),
    requested: Array.from({ length: 53 }, (_, index) => index + 1),
    mangaCollection: true,
    editions,
  };
}

function alitaFile(number: number) {
  return `Battle Angel Alita Vol. ${String(number).padStart(2, "0")} (2017, New Translation Edition) (digital) (Minutemen-Excelsior).cbz`;
}

function alitaPack(overrides: Partial<Hit> = {}): Hit {
  return {
    provider: "nyaa",
    ref: "/view/1286637",
    name: "Battle Angel Alita (v01-v09) (2017, New Translation Edition) (Digital) (Minutemen-Excelsior)",
    infoHash: "1".repeat(40),
    seeds: 54,
    issuer: "Minutemen-Excelsior",
    language: "en",
    files: Array.from({ length: 9 }, (_, index) => alitaFile(index + 1)),
    bytes: 9_000_000,
    ...overrides,
  };
}

function alitaSingle(number: number, id: number, overrides: Partial<Hit> = {}): Hit {
  return {
    provider: "nyaa",
    ref: "/view/" + id,
    name: `Battle Angel Alita volume ${String(number).padStart(2, "0")}`,
    infoHash: id.toString(16).padStart(40, "0"),
    seeds: 10,
    issuer: "Minutemen-Excelsior",
    language: "en",
    files: [alitaFile(number)],
    bytes: 1_000_000,
    ...overrides,
  };
}

function selectAlitaPlan(target: Target, hits: Hit[]) {
  const evidence = collectMangaEvidence(target, hits);
  return selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: target.availableUnits ?? [],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
}

test("verified multi-volume pack keeps all nine volumes over duplicate single-volume hits", () => {
  const target = alitaTarget();
  const pack = alitaPack();
  const singles = [
    [1, 1050001],
    [4, 1050002],
    [5, 1050005],
    [7, 1050000],
  ].map(([number, id]) => alitaSingle(number, id));
  const packKey = collectMangaEvidence(target, [pack]).candidates[0]?.hitKey;
  assert.ok(packKey);
  const plan = selectAlitaPlan(target, [pack, ...singles]);
  assert.deepEqual(
    plan.selected.map((entry) => entry.kind + ":" + entry.number),
    Array.from({ length: 9 }, (_, index) => "volume:" + (index + 1)),
  );
  assert.ok(
    plan.selected.every((entry) => entry.hitKey === packKey),
    "a verified pack must not be split across single-volume hits",
  );
  assert.deepEqual(plan.coveredUnits, Array.from({ length: 53 }, (_, index) => index + 1));
  assert.deepEqual(plan.missingUnits, []);
  const reverse = selectAlitaPlan(target, [...singles].reverse().concat(pack));
  assert.deepEqual(
    reverse.selected.map((entry) => entry.key),
    plan.selected.map((entry) => entry.key),
    "pack preference is independent of discovery order",
  );
});

test("pack precedence preserves measured quality ordering across packs", () => {
  const target = alitaTarget();
  const regular = alitaPack();
  const better = alitaPack({
    ref: "/view/1286638",
    infoHash: "2".repeat(40),
    seeds: 50,
    measured: {
      policy: MANGA_QUALITY_POLICY,
      status: "measured",
      profileHash: "a".repeat(64),
      score: 8000,
    },
  });
  const single = alitaSingle(4, 1050002);
  const betterKey = collectMangaEvidence(target, [better]).candidates[0]?.hitKey;
  assert.ok(betterKey);
  const plan = selectAlitaPlan(target, [regular, better, single]);
  assert.equal(plan.selected.length, 9);
  assert.ok(
    plan.selected.every((entry) => entry.hitKey === betterKey),
    "a lower-quality pack or single hit must not override the better measured pack",
  );
  assert.deepEqual(plan.missingUnits, []);
});

test("partial pack covers its own volumes while genuine gaps stay searchable", () => {
  const target = alitaTarget();
  const partial = alitaPack({
    files: Array.from({ length: 5 }, (_, index) => alitaFile(index + 1)),
  });
  const duplicateVolume2 = alitaSingle(2, 1050100);
  const gapVolume7 = alitaSingle(7, 1050107);
  const partialKey = collectMangaEvidence(target, [partial]).candidates[0]?.hitKey;
  const duplicateKey = collectMangaEvidence(target, [duplicateVolume2]).candidates[0]?.hitKey;
  const gapKey = collectMangaEvidence(target, [gapVolume7]).candidates[0]?.hitKey;
  assert.ok(partialKey);
  assert.ok(duplicateKey);
  assert.ok(gapKey);
  const plan = selectAlitaPlan(target, [partial, duplicateVolume2, gapVolume7]);
  const volumes = plan.selected.filter((entry) => entry.kind === "volume");
  assert.deepEqual(
    volumes.filter((entry) => entry.hitKey === partialKey).map((entry) => entry.number),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    volumes.filter((entry) => entry.hitKey === gapKey).map((entry) => entry.number),
    [7],
  );
  assert.ok(!volumes.some((entry) => entry.hitKey === duplicateKey));
  assert.deepEqual(
    plan.missingUnits,
    [
      ...Array.from({ length: 6 }, (_, index) => 30 + index),
      ...Array.from({ length: 12 }, (_, index) => 42 + index),
    ],
  );
});

test("verified edition volume listing maps missing chapters while wrong or range-only volumes never offer", () => {
  const title: Title = {
    id: "manga:mapping-ledger",
    name: "Mapping Ledger",
    year: 2020,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 8, finished: false, source: "test" },
  };
  const editions: EditionInput[] = [volume(1, 1, 4), volume(2, 5, 8)];
  const target: Target = {
    data: title,
    season: 1,
    units: [5, 6, 7, 8],
    requested: [1, 2, 3, 4, 5, 6, 7, 8],
    availableUnits: [1, 2, 3, 4],
    mangaCollection: true,
    editions,
  };
  const release = (n: number, hash: string, files?: string[]): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name: `Mapping Ledger v0${n} (2024) (Digital) (Oak)`,
    infoHash: hash.repeat(40),
    seeds: 10,
    language: "en",
    ...(files ? { files } : {}),
    bytes: 1024,
  });
  const volumeTwo = release(2, "a", [
    "Mapping Ledger v02 (2024) (Digital) (Oak).cbz (10.0 MiB)",
  ]);
  assert.equal(verifiedMangaCoverageText(editions), "1-8");
  const evidence = collectMangaEvidence(target, [volumeTwo]);
  assert.deepEqual(
    evidence.candidates.map((candidate) => [candidate.kind, candidate.number, candidate.coverage]),
    [["volume", 2, [5, 6, 7, 8]]],
  );
  const plan = selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: [1, 2, 3, 4],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
  });
  assert.deepEqual(plan.missingUnits, []);
  assert.deepEqual(
    plan.selected.map((entry) => [entry.number, entry.coverage, entry.adds]),
    [[2, [5, 6, 7, 8], [5, 6, 7, 8]]],
  );
  const [verdict] = decide(target, [volumeTwo]);
  const decision = bookDecision(target, verdict);
  const offer = bookOffer(target, volumeTwo, decision);
  assert.ok(offer);
  assert.equal(offer.unit, 5);
  assert.deepEqual(offer.plan.coverage, [5, 6, 7, 8]);
  assert.deepEqual(offer.plan.volume, { number: 2, first: 5, last: 8, edition: "v2" });
  const wrong = release(3, "b", ["Mapping Ledger v03 (2024) (Digital) (Oak).cbz (10.0 MiB)"]);
  const [wrongVerdict] = decide(target, [wrong]);
  assert.equal(bookOffer(target, wrong, bookDecision(target, wrongVerdict)), undefined);
  const range = release(1, "c");
  range.name = "Mapping Ledger v01-v02 (2024) (Digital) (Oak)";
  const [rangeVerdict] = decide(target, [range]);
  assert.equal(bookOffer(target, range, bookDecision(target, rangeVerdict)), undefined);
  assert.ok(
    collectMangaEvidence(target, [range]).unresolved.some((need) => /not inferred/.test(need.reason)),
  );
});

test("unrelated sequel range listings never become unresolved title needs", () => {
  const target = alitaTarget();
  const range = (name: string, hash: string): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name,
    infoHash: hash.repeat(40),
    seeds: 5,
    language: "en",
  });
  const evidence = collectMangaEvidence(target, [
    range(
      "Battle Angel Alita (v01-v09) (2017, New Translation Edition) (Digital) (Minutemen-Excelsior)",
      "a",
    ),
    range("Battle Angel Alita - Mars Chronicle v01-11 (2018-2026) (Digital) (danke-Empire)", "b"),
    range("Battle Angel Alita - Last Order Omnibus v01-04 (Digital) (danke-Empire)", "c"),
  ]);
  const reasons = evidence.unresolved.map((need) => need.reason).join(" | ");
  assert.match(reasons, /Battle Angel Alita \(v01-v09\)/);
  assert.doesNotMatch(reasons, /Mars Chronicle|Last Order/);
  assert.equal(verifiedMangaCoverageText(target.editions), "1-53");
});

test("metadata and group tags before a volume range still resolve to the title, never sequels", () => {
  const delicious: Title = {
    id: "mangabaka:6886",
    name: "Delicious in Dungeon",
    year: 2014,
    kind: "manga",
    aliases: ["Dungeon Meshi"],
  };
  const alita = alitaTarget();
  const cases: Array<[Title, string, number]> = [
    [delicious, "Delicious in Dungeon (2014) (Digital) v01-v05", 1],
    [delicious, "Delicious in Dungeon v01-v05 (2017) (Digital)", 1],
    [alita.data, "Battle Angel Alita (2017) (Digital) v01-v09", 1],
    [alita.data, "Battle Angel Alita [danke-Empire] v01-v09", 1],
    [alita.data, "Battle Angel Alita - Mars Chronicle v01-11 (2018-2026) (Digital)", 0],
    [alita.data, "Battle Angel Alita - Last Order Omnibus v01-04 (Digital)", 0],
  ];
  for (const [title, name, expected] of cases) {
    const evidence = collectMangaEvidence(
      { data: title, season: 1, units: [1], mangaCollection: true },
      [
        {
          provider: "nyaa",
          ref: "/view/range",
          name,
          infoHash: "d".repeat(40),
          seeds: 5,
          language: "en",
        },
      ],
    );
    assert.equal(evidence.unresolved.length, expected, name);
    if (expected)
      assert.match(evidence.unresolved[0].reason, /ranges are not inferred/, name);
  }
});

test("verified coverage text is bounded for many disjoint volumes and excludes ambiguous mappings", () => {
  const editions: EditionInput[] = Array.from({ length: 60 }, (_, index) => ({
    id: "v" + (index + 1),
    format: "volume",
    language: "en",
    quality: 80,
    start: (index + 1) * 10,
    end: (index + 1) * 10,
    released: "2020-01-01",
    volume: index + 1,
  }));
  const text = verifiedMangaCoverageText(editions);
  assert.ok(text.length <= 120, `coverage text length ${text.length}`);
  assert.match(text, /^10,20,/);
  assert.match(text, /…$/);
  assert.equal(verifiedMangaCoverageText(undefined), "");
  assert.equal(
    verifiedMangaCoverageText([
      { id: "a", format: "volume", language: "en", quality: 80, start: 25, end: 29, released: "2020-01-01", volume: 5 },
      { id: "b", format: "volume", language: "en", quality: 80, start: 25, end: 30, released: "2020-01-01", volume: 5 },
    ]),
    "",
  );
});

test("explicit conflicting edition tags on volumes are rejected while matching and neutral tags remain offerable", () => {
  const title: Title = {
    id: "manga:edition-tag-ledger",
    name: "Tag Ledger",
    year: 2020,
    kind: "manga",
    aliases: [],
  };
  const target: Target = {
    data: title,
    season: 1,
    units: [21],
    requested: [21],
    mangaCollection: true,
    editions: [
      {
        id: "kodansha-v5",
        format: "volume",
        language: "en",
        quality: 80,
        volume: 5,
        start: 21,
        end: 25,
        released: "2020-01-01",
      },
    ],
  };
  const hit = (name: string, hash: string, files?: string[]): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name,
    infoHash: hash.repeat(40),
    seeds: 10,
    language: "en",
    ...(files ? { files } : {}),
    bytes: 1024,
  });
  for (const tag of ["Tokyopop", "Master Edition", "Deluxe"]) {
    const file = `Tag Ledger v05 (${tag}) (Digital).cbz`;
    const release = hit(file.slice(0, -4), "1", [file]);
    assert.equal(collectMangaEvidence(target, [release]).candidates.length, 0, tag);
    assert.match(
      collectMangaEvidence(target, [release]).unresolved.map((need) => need.reason).join(" "),
      /conflicting edition tag/,
      tag,
    );
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict), undefined, tag);
    const releaseTagged = hit(`Tag Ledger v05 (${tag}) (Digital)`, "2", [
      "Tag Ledger v05.cbz",
    ]);
    assert.equal(collectMangaEvidence(target, [releaseTagged]).candidates.length, 0, tag);
    assert.equal(bookOffer(target, releaseTagged, decide(target, [releaseTagged])[0]), undefined, tag);
  }
  for (const [name, files] of [
    ["Tag Ledger v05 (Digital)", ["Tag Ledger v05 (Digital).cbz"]],
    ["Tag Ledger v05 (Kodansha) (Digital)", ["Tag Ledger v05 (Kodansha) (Digital).cbz"]],
    ["Tag Ledger v05 (New Translation Edition) (Digital)", ["Tag Ledger v05 (New Translation Edition) (Digital).cbz"]],
  ] as const) {
    const release = hit(name, "3", [...files]);
    const [verdict] = decide(target, [release]);
    const offer = bookOffer(target, release, verdict);
    assert.ok(offer, name);
    assert.equal(offer.plan.volume?.edition, "kodansha-v5", name);
    assert.deepEqual(offer.plan.coverage, [21], name);
  }
});

test("coverage over 500 chapters reports the missing tail truthfully", () => {
  const title: Title = {
    ...base,
    publication: { through: 600, finished: false, source: "mangabaka" },
  };
  const plan = planMangaCoverage({
    title,
    assets: Array.from({ length: 500 }, (_, index) => ({
      unit: index + 1,
      state: "available",
    })),
    day: "2026-12-22",
  });
  assert.equal(plan.desiredUnits.length, 500);
  assert.equal(plan.missingUnits.length, 100);
  assert.equal(plan.missingUnits[0], 501);
  assert.equal(plan.missingUnits.at(-1), 600);
  assert.equal(plan.complete, false);
  assert.equal(plan.caughtUp, false);
  assert.match(plan.notes.join(" "), /501-600/);
});

test("manga request intent parser distinguishes explicit chapter, sample, latest and future-only", () => {
  assert.deepEqual(parseMangaIntent("Download Coverage Ledger chapter 12"), {
    scope: "chapter",
    chapter: 12,
  });
  assert.deepEqual(parseMangaIntent("Download Coverage Ledger sample"), { scope: "sample" });
  assert.deepEqual(parseMangaIntent("Download Coverage Ledger latest chapter"), {
    scope: "latest",
  });
  assert.deepEqual(parseMangaIntent("Download Coverage Ledger future only"), {
    scope: "future",
  });
  assert.deepEqual(parseMangaIntent("Download Coverage Ledger"), { scope: "series" });
});
