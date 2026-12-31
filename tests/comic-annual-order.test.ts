import assert from "node:assert/strict";
import test from "node:test";
import {
  type AnnualRecord,
  planAnnualRequests,
  resolveSeriesReadingOrder,
  validateAnnualCandidate,
} from "../packages/core/annuals";
import {
  annualBookPath,
  annualComicInfoFields,
  annualComicInfoXml,
  bookPath,
  parseAnnualComicInfo,
  parseComicInfo,
} from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { komgaAnnualMapping, komgaSeriesReadList } from "../packages/core/komga";

const series: Title = {
  id: "test-amazing-spider-man-2018",
  name: "The Amazing Spider-Man",
  year: 2018,
  kind: "comic",
  aliases: ["Amazing Spider-Man"],
};

function annual(overrides: Partial<AnnualRecord> = {}): AnnualRecord {
  return {
    id: "asm-2018-annual-1",
    parentTitle: series.id,
    annualNumber: 1,
    year: 2019,
    afterIssue: null,
    beforeIssue: null,
    required: true,
    orderRank: null,
    sortKey: null,
    state: "active",
    releaseDate: null,
    editionId: null,
    fileHash: null,
    fileName: null,
    source: "guide",
    provenance: {},
    ...overrides,
  };
}

test("#12 -> Annual -> #13 keeps issue units unchanged and places the annual at 12.5", () => {
  const issues = Array.from({ length: 15 }, (_, index) => index + 1);
  const placed = annual({ afterIssue: 12 });
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesName: series.name,
    seriesYear: series.year,
    issues,
    annuals: [placed],
  });
  assert.deepEqual(
    resolved.slots.slice(10, 14).map((slot) => `${slot.kind}#${slot.unit ?? slot.annualNumber}`),
    ["issue#11", "issue#12", "annual#1", "issue#13"],
  );
  assert.equal(resolved.slots.find((slot) => slot.kind === "annual")?.sortKey, 12.5);
  assert.deepEqual(
    resolved.slots.filter((slot) => slot.kind === "issue").map((slot) => slot.unit),
    issues,
    "annual insertion never renumbers or shifts main issue units",
  );
  assert.equal(resolved.slots.find((slot) => slot.kind === "issue" && slot.unit === 13)?.sortKey, 13);
  assert.deepEqual(resolved.unplaced, []);

  const beforeOnly = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues,
    annuals: [annual({ id: "asm-annual-before-13", beforeIssue: 13 })],
  });
  assert.equal(
    beforeOnly.slots.find((slot) => slot.kind === "annual")?.sortKey,
    12.5,
    "before_issue 13 is the same gap after issue 12",
  );
  const both = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues,
    annuals: [annual({ afterIssue: 12, beforeIssue: 13 })],
  });
  assert.equal(both.slots.find((slot) => slot.kind === "annual")?.sortKey, 12.5);
});

test("multiple annuals in the same year are distinct and same-gap placement must be explicit", () => {
  const issues = [11, 12, 13];
  const one = annual({ id: "annual-1-2024", annualNumber: 1, year: 2024, afterIssue: 12 });
  const two = annual({
    id: "annual-2-2024",
    annualNumber: 2,
    year: 2024,
    beforeIssue: 12,
  });
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesYear: 2018,
    issues,
    annuals: [one, two],
  });
  assert.deepEqual(
    resolved.annuals.map((slot) => [slot.id, slot.annualNumber, slot.sortKey]),
    [
      ["annual-2-2024", 2, 11.5],
      ["annual-1-2024", 1, 12.5],
    ],
  );
  assert.equal(resolved.slots.length, 5);

  const sameGap = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesYear: 2018,
    issues,
    annuals: [
      annual({ id: "rank-2", annualNumber: 2, year: 2024, afterIssue: 12, orderRank: 2 }),
      annual({ id: "rank-1", annualNumber: 1, year: 2024, afterIssue: 12, orderRank: 1 }),
    ],
  });
  assert.deepEqual(
    sameGap.annuals.map((slot) => [slot.id, slot.sortKey]),
    [
      ["rank-1", 12.333333],
      ["rank-2", 12.666667],
    ],
    "curated rank overrides annual number and release date",
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues,
        annuals: [
          annual({ id: "ambiguous-1", annualNumber: 1, year: 2024, afterIssue: 12 }),
          annual({ id: "ambiguous-2", annualNumber: 2, year: 2024, afterIssue: 12 }),
        ],
      }),
    /ANNUAL_AMBIGUOUS_PLACEMENT/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues,
        annuals: [
          annual({ id: "dup-rank-1", annualNumber: 1, year: 2024, afterIssue: 12, orderRank: 1 }),
          annual({ id: "dup-rank-2", annualNumber: 2, year: 2024, afterIssue: 12, orderRank: 1 }),
        ],
      }),
    /ANNUAL_AMBIGUOUS_PLACEMENT/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues,
        annuals: [
          annual({ id: "dup-identity-1", annualNumber: 1, year: 2024, afterIssue: 12 }),
          annual({ id: "dup-identity-2", annualNumber: 1, year: 2024, afterIssue: 13 }),
        ],
      }),
    /ANNUAL_DUPLICATE/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues,
        annuals: [annual({ afterIssue: 12, beforeIssue: 14 })],
      }),
    /ANNUAL_ANCHOR_CONFLICT/,
  );
});

test("unplaced annuals store a date suggestion only and never infer placement", () => {
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues: [11, 12, 13],
    annuals: [
      annual({
        id: "dated-annual",
        afterIssue: null,
        beforeIssue: null,
        releaseDate: "2019-01-01",
      }),
    ],
  });
  assert.deepEqual(
    resolved.slots.map((slot) => slot.sortKey),
    [11, 12, 13],
  );
  assert.equal(resolved.unplaced.length, 1);
  assert.equal(resolved.unplaced[0]?.id, "dated-annual");
  assert.equal(resolved.unplaced[0]?.sortKey, null);
  const plan = planAnnualRequests({
    parentTitle: series.id,
    issues: [11, 12, 13],
    annuals: [annual({ id: "dated-annual", releaseDate: "2019-01-01" })],
  });
  assert.deepEqual(plan.annuals, []);
  assert.equal(plan.unplaced.length, 1);
});

test("candidate identity accepts aliases and rejects wrong series, run year and annual number", () => {
  assert.doesNotThrow(() =>
    validateAnnualCandidate(series, { series: "Amazing Spider-Man", annualNumber: 1, year: 2019 }),
  );
  assert.throws(
    () => validateAnnualCandidate(series, { series: "Batman", annualNumber: 1, year: 2019 }),
    /ANNUAL_WRONG_SERIES/,
  );
  assert.throws(
    () => validateAnnualCandidate(series, { series: series.name, annualNumber: 1, year: 2014 }),
    /ANNUAL_WRONG_YEAR/,
  );
  assert.throws(
    () => validateAnnualCandidate(series, { series: series.name, annualNumber: 0, year: 2019 }),
    /ANNUAL_WRONG_ANNUAL/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues: [12],
        annuals: [annual({ parentTitle: "comic:batman", afterIssue: 12 })],
      }),
    /ANNUAL_WRONG_SERIES/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        seriesYear: 2018,
        issues: [12],
        annuals: [annual({ year: 2014, afterIssue: 12 })],
      }),
    /ANNUAL_WRONG_YEAR/,
  );
  const hash = "a".repeat(64);
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues: [12],
        annuals: [
          annual({ id: "copy-1", afterIssue: 12, fileHash: hash }),
          annual({ id: "copy-2", annualNumber: 2, afterIssue: 13, fileHash: hash }),
        ],
      }),
    /ANNUAL_DUPLICATE_FILE/,
  );
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues: [12],
        annuals: [
          annual({ id: "edition-1", afterIssue: 12, editionId: "annual-ed" }),
          annual({ id: "edition-2", annualNumber: 2, afterIssue: 13, editionId: "annual-ed" }),
        ],
      }),
    /ANNUAL_DUPLICATE_FILE/,
  );
});

test("required annuals enter a series request plan while optional ones need explicit selection", () => {
  const requiredAnnual = annual({
    id: "required-annual",
    annualNumber: 1,
    year: 2019,
    afterIssue: 12,
    orderRank: 1,
    required: true,
  });
  const optionalAnnual = annual({
    id: "optional-annual",
    annualNumber: 2,
    year: 2019,
    afterIssue: 12,
    orderRank: 2,
    required: false,
  });
  const base = {
    parentTitle: series.id,
    issues: [11, 12, 13],
    annuals: [requiredAnnual, optionalAnnual],
  };
  const plan = planAnnualRequests(base);
  assert.deepEqual(plan.issueUnits, [11, 12, 13]);
  assert.deepEqual(
    plan.annuals.map((entry) => entry.id),
    ["required-annual"],
  );
  assert.deepEqual(
    plan.optional.map((entry) => entry.id),
    ["optional-annual"],
  );
  const selected = planAnnualRequests({ ...base, selectedAnnualIds: ["optional-annual"] });
  assert.deepEqual(
    selected.annuals.map((entry) => entry.id),
    ["required-annual", "optional-annual"],
  );
  assert.deepEqual(selected.optional, []);

  const cancelled = planAnnualRequests({ ...base, titleStatus: "cancelled" });
  assert.equal(cancelled.stopped, true);
  assert.deepEqual(cancelled.issueUnits, []);
  assert.deepEqual(cancelled.annuals, []);
  assert.equal(cancelled.excluded.length, 2);
  const stopped = planAnnualRequests({ ...base, stopped: true });
  assert.equal(stopped.stopped, true);
  assert.deepEqual(stopped.annuals, []);

  const inactive = resolveSeriesReadingOrder({
    ...base,
    annuals: [
      annual({ id: "cancelled-annual", state: "cancelled", afterIssue: 12 }),
      annual({ id: "stopped-annual", annualNumber: 2, state: "stopped", afterIssue: 12 }),
    ],
  });
  assert.deepEqual(inactive.annuals, []);
  assert.deepEqual(
    inactive.excluded.map((entry) => entry.id),
    ["cancelled-annual", "stopped-annual"],
  );
});

test("annual storage, ComicInfo and Komga mappings keep parent series and fractional sort", () => {
  const placed = annual({ afterIssue: 12, sortKey: 12.5 });
  const issuePath = bookPath(series, 1);
  const annualPath = annualBookPath(series, placed);
  assert.deepEqual(annualPath.parts, issuePath.parts);
  assert.notEqual(annualPath.name, bookPath(series, 1).name);
  assert.match(annualPath.name, /Annual #0001 \(2019\)\.cbz$/);
  assert.ok(annualPath.name.length <= 120);
  assert.throws(() => annualBookPath(series, { ...placed, sortKey: 0 }), /ANNUAL_UNPLACED/);

  const xml = annualComicInfoXml(series, placed, 3, "en");
  const parsed = parseComicInfo(xml);
  assert.equal(parsed.Series, series.name);
  assert.equal(parsed.Number, 1);
  assert.equal(parsed.Year, 2019);
  assert.equal(parsed.PageCount, 3);
  const annualInfo = parseAnnualComicInfo(xml);
  assert.equal(annualInfo.parentSeries, series.name);
  assert.equal(annualInfo.parentTitle, series.id);
  assert.equal(annualInfo.readList, series.id);
  assert.equal(annualInfo.sortKey, 12.5);
  assert.equal(annualInfo.annualNumber, 1);
  assert.deepEqual(annualComicInfoFields(series, placed, 3), {
    parentSeries: series.name,
    parentTitle: series.id,
    annualNumber: 1,
    year: 2019,
    sortKey: 12.5,
    readList: series.id,
    pageCount: 3,
  });

  const mapping = komgaAnnualMapping(series, placed);
  assert.equal(mapping.collection, "Comics");
  assert.equal(mapping.folder, issuePath.parts[2]);
  assert.equal(mapping.filename, annualPath.name);
  assert.equal(mapping.book.seriesName, series.name);
  assert.equal(mapping.book.number, 1);
  assert.equal(mapping.book.numberSort, 12.5);
  assert.equal(mapping.readList.entries[0]?.kind, "annual");
  assert.equal(mapping.readList.entries[0]?.numberSort, 12.5);

  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues: [12, 13],
    annuals: [placed],
  });
  const readList = komgaSeriesReadList(series, resolved.slots);
  assert.deepEqual(
    readList.entries.map((entry) => [entry.kind, entry.numberSort]),
    [
      ["issue", 12],
      ["annual", 12.5],
      ["issue", 13],
    ],
  );
  assert.equal(readList.ordered, true);
});
