import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { planMangaCoverage, selectMangaCollection } from "../packages/core/manga";
import { collectMangaEvidence, type Hit, type Target } from "../packages/core/selection";
import { selectPack } from "../packages/core/transfer";

const title: Title = {
  id: "manga:readiness-pack",
  name: "Readiness Pack",
  year: 2024,
  kind: "manga",
  aliases: [],
  publication: { through: 5, finished: true, source: "mangabaka" },
  finished: true,
};

function hit(lastChapter: number, overrides: Partial<Hit> = {}): Hit {
  return {
    provider: "nyaa",
    ref: "/view/pack-" + lastChapter,
    name: "Readiness Pack (2024) Chapters 1-" + lastChapter + " English",
    infoHash: String(lastChapter).repeat(40),
    seeds: 10,
    language: "en",
    files: Array.from(
      { length: lastChapter },
      (_, i) => `Readiness Pack Chapter ${String(i + 1).padStart(2, "0")}.cbz`,
    ),
    bytes: lastChapter * 1000,
    ...overrides,
  };
}

function selected(target: Target, candidate: Hit, installedUnits: number[]) {
  const evidence = collectMangaEvidence(target, [candidate]);
  return selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: installedUnits,
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
}

test("finished series pack completion selects only missing files and replay selects none", () => {
  const target: Target = {
    data: title,
    season: 1,
    units: [1, 2, 3, 4, 5],
    requested: [1, 2, 3, 4, 5],
    availableUnits: [3],
  };
  const initial = planMangaCoverage({
    title,
    assets: [{ unit: 3, state: "available" }],
    day: "2026-12-26",
  });
  assert.deepEqual(initial.missingUnits, [1, 2, 4, 5]);
  assert.equal(initial.complete, false);

  const partial = hit(4);
  const partialPlan = selected(target, partial, [3]);
  assert.deepEqual(
    partialPlan.selected.map((entry) => entry.number),
    [1, 2, 4],
  );
  assert.deepEqual(partialPlan.missingUnits, [5]);
  const partialIndexes = partialPlan.selected.map((entry) => partial.files!.indexOf(entry.file!));
  assert.deepEqual(partialIndexes, [0, 1, 3]);
  assert.deepEqual(
    selectPack(
      partial.files!.map((name, index) => ({ name, index, size: 1000 })),
      partialIndexes,
    ),
    {
      bytes: 3000,
      wanted: "0|1|3",
      unwanted: "2",
    },
  );

  const complete = hit(5);
  const wrongSeries = hit(5, {
    name: "Different Series (2024) Chapters 1-5 English",
    files: Array.from({ length: 5 }, (_, i) => `Different Series Chapter ${i + 1}.cbz`),
    infoHash: "9".repeat(40),
  });
  const rejectedPlan = selected(target, wrongSeries, [3]);
  assert.deepEqual(rejectedPlan.selected, []);
  assert.deepEqual(rejectedPlan.missingUnits, [1, 2, 4, 5]);

  const directPlan = selected(target, complete, [3]);
  const directIndexes = directPlan.selected.map((entry) => complete.files!.indexOf(entry.file!));
  assert.deepEqual(directIndexes, [0, 1, 3, 4]);
  assert.deepEqual(
    selectPack(
      complete.files!.map((name, index) => ({ name, index, size: 1000 })),
      directIndexes,
    ),
    { bytes: 4000, wanted: "0|1|3|4", unwanted: "2" },
  );

  const completedPlan = selected(target, complete, partialPlan.coveredUnits);
  const completeIndexes = completedPlan.selected.map((entry) => complete.files!.indexOf(entry.file!));
  assert.deepEqual(
    completedPlan.selected.map((entry) => entry.number),
    [5],
  );
  assert.deepEqual(completeIndexes, [4]);
  assert.deepEqual(
    selectPack(
      complete.files!.map((name, index) => ({ name, index, size: 1000 })),
      completeIndexes,
    ),
    {
      bytes: 1000,
      wanted: "4",
      unwanted: "0|1|2|3",
    },
  );
  assert.deepEqual(completedPlan.coveredUnits, [1, 2, 3, 4, 5]);
  assert.deepEqual(completedPlan.missingUnits, []);
  assert.equal(
    planMangaCoverage({
      title,
      assets: completedPlan.coveredUnits.map((unit) => ({ unit, state: "available" })),
      day: "2026-12-26",
    }).complete,
    true,
  );
  const replayPlan = selected(target, complete, completedPlan.coveredUnits);
  assert.deepEqual(replayPlan.selected, []);
  assert.deepEqual(replayPlan.missingUnits, []);

  const completedCoverage = planMangaCoverage({
    title,
    assets: [1, 2, 3, 4, 5].map((unit) => ({ unit, state: "available" })),
    day: "2026-12-26",
  });
  assert.deepEqual(completedCoverage.missingUnits, []);
  assert.equal(completedCoverage.complete, true);
});
