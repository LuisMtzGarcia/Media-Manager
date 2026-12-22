import assert from "node:assert/strict";
import test from "node:test";
import {
  recommendEditionCollection,
  type EditionCollectionInput,
} from "../packages/core/collection";
import type { EditionInput } from "../packages/core/releases";

const issue = (
  id: string,
  start: number,
  quality: number,
  extra: Partial<EditionInput> = {},
): EditionInput => ({
  id,
  format: "issue",
  language: "en",
  quality,
  start,
  end: start,
  released: "2020-01-01",
  ...extra,
});

test("edition advice never recommends the same installed edition or treats unknown quality as zero", () => {
  const editions: EditionInput[] = [
    {
      id: "viz-en-v08",
      format: "volume",
      language: "en",
      quality: 85,
      start: 66,
      end: 74,
      released: "2020-01-01",
      volume: 8,
    },
  ];
  const same = recommendEditionCollection({
    editions,
    installed: [{ unit: 66, edition: "viz-en-v08" }],
    units: [66],
    manga: true,
    day: "2026-12-22",
  });
  assert.deepEqual(same.unchanged, [66]);
  assert.deepEqual(same.upgrades, []);
  assert.deepEqual(same.requiresReview, []);

  const unknown = recommendEditionCollection({
    editions: [
      ...editions,
      {
        ...editions[0],
        id: "viz-en-v08-hq",
        quality: 95,
      },
    ],
    installed: [{ unit: 66, quality: Number.NaN }],
    units: [66],
    manga: true,
    day: "2026-12-22",
  });
  assert.deepEqual(unknown.upgrades, [], "unknown installed quality is never treated as zero");
  assert.equal(unknown.requiresReview.length, 1);
});

test("edition collection advice reports missing units and strict advisory upgrades without downgrades", () => {
  const editions: EditionInput[] = [
    issue("regular-1", 1, 80),
    issue("hq-1", 1, 95),
    issue("regular-2", 2, 70),
    issue("annual-1", 1, 99, { format: "annual" }),
    issue("future-3", 3, 99, { released: "2030-01-01" }),
  ];
  const input: EditionCollectionInput = {
    editions,
    manga: false,
    day: "2026-01-01",
    units: [1, 2, 3],
    installed: [{ unit: 1, edition: "regular-1" }],
  };
  const snapshot = structuredClone(input);
  const advice = recommendEditionCollection(input);
  assert.deepEqual(input, snapshot, "edition advice must not mutate its inputs");
  assert.equal(advice.advisory, true);
  assert.equal(advice.automatic, false);
  assert.deepEqual(advice.availableUnits, [1, 2]);
  assert.deepEqual(advice.installedUnits, [1]);
  assert.equal(advice.upgrades.length, 1);
  const upgrade = advice.upgrades[0];
  assert.equal(upgrade.unit, 1);
  assert.equal(upgrade.edition.id, "hq-1");
  assert.equal(upgrade.installedEdition, "regular-1");
  assert.equal(upgrade.installedQuality, 80);
  assert.equal(upgrade.advisory, true);
  assert.equal(upgrade.automatic, false);
  assert.equal(upgrade.requiresConfirmation, true);
  assert.match(upgrade.reason, /Advisory review only/);
  assert.match(upgrade.reason, /no automatic replacement/);
  assert.match(upgrade.reason, /reading progress are preserved/);
  assert.match(upgrade.reason, /installed quality 80 \(installed edition regular-1\)/);

  assert.equal(advice.missing.length, 2);
  const missing2 = advice.missing.find((row) => row.unit === 2);
  assert.ok(missing2);
  assert.equal(missing2.edition?.id, "regular-2");
  assert.equal(missing2.advisory, true);
  assert.equal(missing2.automatic, false);
  const missing3 = advice.missing.find((row) => row.unit === 3);
  assert.ok(missing3);
  assert.equal(missing3.edition, undefined, "future editions are not offered as missing releases");
  assert.match(missing3.reason, /no eligible released edition/);
  assert.match(missing3.reason, /future, special or wrong-language editions are not offered/);

  const sameEdition = recommendEditionCollection({
    ...input,
    installed: [{ unit: 1, edition: "hq-1" }],
    units: [1],
  });
  assert.equal(sameEdition.upgrades.length, 0);
  assert.deepEqual(sameEdition.unchanged, [1]);

  const higherInstalled = recommendEditionCollection({
    ...input,
    installed: [{ unit: 1, edition: "regular-1", quality: 99 }],
    units: [1],
  });
  assert.equal(higherInstalled.upgrades.length, 0, "never recommend a lower-quality downgrade");
  assert.deepEqual(higherInstalled.unchanged, [1]);
  assert.ok(higherInstalled.notes.some((note) => /no downgrade/.test(note)));

  const metadataMissing = recommendEditionCollection({
    ...input,
    installed: [{ unit: 1, edition: "unknown-edition" }],
    units: [1],
  });
  assert.equal(metadataMissing.upgrades.length, 0);
  assert.equal(metadataMissing.requiresReview.length, 1);
  assert.equal(metadataMissing.requiresReview[0].unit, 1);
  assert.equal(metadataMissing.requiresReview[0].advisory, true);
  assert.equal(metadataMissing.requiresReview[0].automatic, false);
  assert.match(metadataMissing.requiresReview[0].reason, /cannot recommend an upgrade safely/);
  assert.match(
    metadataMissing.requiresReview[0].reason,
    /Record the installed edition or quality evidence before retrying/,
  );
});

test("edition collection advice keeps sparse issue units sparse and excludes future issues", () => {
  const editions: EditionInput[] = [
    issue("issue-1", 1, 80),
    issue("issue-25", 25, 80),
    issue("future-2", 2, 99, { released: "2030-01-01" }),
  ];
  const advice = recommendEditionCollection({
    editions,
    manga: false,
    day: "2026-01-01",
    units: [1, 25],
    installed: [{ unit: 1, edition: "issue-1" }],
  });
  assert.deepEqual(advice.desiredUnits, [1, 25]);
  assert.deepEqual(advice.availableUnits, [1, 25]);
  assert.deepEqual(advice.missing.map((row) => row.unit), [25]);
  assert.deepEqual(advice.unchanged, [1]);
  assert.ok(advice.missing.every((row) => row.advisory && !row.automatic));
  assert.ok(advice.missing.every((row) => row.edition?.id !== "future-2"));
});

test("manga edition collection advice respects eligible English volumes and keeps advisory boundaries", () => {
  const editions: EditionInput[] = [
    {
      id: "v1",
      format: "volume",
      volume: 1,
      start: 1,
      end: 6,
      language: "en",
      quality: 70,
      released: "2020-01-01",
    },
    {
      id: "v1-deluxe",
      format: "volume",
      volume: 1,
      start: 1,
      end: 6,
      language: "en",
      quality: 90,
      released: "2021-01-01",
    },
    {
      id: "v1-spanish",
      format: "volume",
      volume: 1,
      start: 1,
      end: 6,
      language: "es",
      quality: 99,
      released: "2021-01-01",
    },
    {
      id: "v2",
      format: "volume",
      volume: 2,
      start: 7,
      end: 12,
      language: "en",
      quality: 75,
      released: "2022-01-01",
    },
  ];
  const input: EditionCollectionInput = {
    editions,
    manga: true,
    day: "2026-01-01",
    units: [1, 2, 7],
    installed: [{ unit: 1, edition: "v1" }],
  };
  const snapshot = structuredClone(input);
  const advice = recommendEditionCollection(input);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(advice.availableUnits, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(advice.upgrades.length, 1);
  assert.equal(advice.upgrades[0].unit, 1);
  assert.equal(advice.upgrades[0].edition.id, "v1-deluxe");
  assert.equal(advice.upgrades[0].advisory, true);
  assert.equal(advice.upgrades[0].automatic, false);
  assert.equal(advice.missing.length, 2);
  const missing2 = advice.missing.find((row) => row.unit === 2);
  const missing7 = advice.missing.find((row) => row.unit === 7);
  assert.equal(missing2?.edition?.id, "v1-deluxe");
  assert.equal(missing7?.edition?.id, "v2");
  assert.ok(advice.missing.every((row) => row.advisory && !row.automatic));
});
