import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import {
  parseMangaIntent,
  planMangaCoverage,
  type MangaPublication,
} from "../packages/core/manga";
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
