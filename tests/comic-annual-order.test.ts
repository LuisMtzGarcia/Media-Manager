import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import {
  type AnnualRecord,
  parseAnnualPosition,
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
  repackAnnualBook,
} from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import {
  annualReadListName,
  komgaAnnualMapping,
  komgaSeriesReadList,
} from "../packages/core/komga";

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
    required: false,
    orderRank: null,
    sortKey: null,
    state: "active",
    releaseDate: null,
    editionId: null,
    fileHash: null,
    fileName: null,
    komgaBookId: null,
    komgaNumberSort: null,
    komgaNumberSortLocked: false,
    source: "guide",
    provenance: {},
    ...overrides,
  };
}

test("#12 -> Annual -> #13 keeps issue units unchanged and places the annual at 12.5", () => {
  const issues = Array.from({ length: 15 }, (_, index) => index + 1);
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesName: series.name,
    seriesYear: series.year,
    issues,
    annuals: [annual({ afterIssue: 12 })],
  });
  assert.deepEqual(
    resolved.slots.slice(10, 14).map((slot) => `${slot.kind}#${slot.unit ?? slot.annualNumber}`),
    ["issue#11", "issue#12", "annual#1", "issue#13"],
  );
  assert.equal(resolved.slots.find((slot) => slot.kind === "annual")?.sortKey, 12.5);
  assert.equal(resolved.slots.find((slot) => slot.kind === "issue" && slot.unit === 13)?.sortKey, 13);
  assert.deepEqual(
    resolved.slots.filter((slot) => slot.kind === "issue").map((slot) => slot.unit),
    issues,
  );
  assert.equal(resolved.annuals[0]?.required, false);
  const beforeOnly = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues,
    annuals: [annual({ id: "asm-annual-before-13", beforeIssue: 13 })],
  });
  assert.equal(beforeOnly.slots.find((slot) => slot.kind === "annual")?.sortKey, 12.5);
  const both = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues,
    annuals: [annual({ afterIssue: 12, beforeIssue: 13 })],
  });
  assert.equal(both.slots.find((slot) => slot.kind === "annual")?.sortKey, 12.5);
  const hidden = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues: [11, 12, 13],
    annuals: [annual({ id: "future-anchor", afterIssue: 99 })],
  });
  assert.deepEqual(hidden.hidden.map((entry) => entry.id), ["future-anchor"]);
  assert.equal(hidden.slots.some((slot) => slot.kind === "annual"), false);
});

test("multiple annuals same year are distinct, append-only keys never renumber siblings", () => {
  const issues = [11, 12, 13];
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesYear: 2018,
    issues,
    annuals: [
      annual({ id: "annual-1-2024", annualNumber: 1, year: 2024, afterIssue: 12 }),
      annual({ id: "annual-2-2024", annualNumber: 2, year: 2024, beforeIssue: 12 }),
    ],
  });
  assert.deepEqual(
    resolved.annuals.map((slot) => [slot.id, slot.sortKey]),
    [
      ["annual-2-2024", 11.5],
      ["annual-1-2024", 12.5],
    ],
  );

  const sameGap = resolveSeriesReadingOrder({
    parentTitle: series.id,
    seriesYear: 2018,
    issues,
    annuals: [
      annual({ id: "rank-1", annualNumber: 1, year: 2024, afterIssue: 12, orderRank: 1 }),
      annual({ id: "rank-2", annualNumber: 2, year: 2024, afterIssue: 12, orderRank: 2 }),
    ],
  });
  assert.deepEqual(
    sameGap.annuals.map((slot) => [slot.id, slot.sortKey]),
    [
      ["rank-1", 12.5],
      ["rank-2", 12.75],
    ],
    "the existing rank-1 key stays 12.5 and rank-2 appends without renumbering",
  );
  const stableSibling = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues,
    annuals: [
      annual({
        id: "existing",
        annualNumber: 1,
        year: 2024,
        afterIssue: 12,
        orderRank: 1,
        sortKey: 12.5,
      }),
      annual({ id: "new", annualNumber: 2, year: 2024, afterIssue: 12, orderRank: 2 }),
    ],
  });
  assert.deepEqual(
    stableSibling.annuals.map((slot) => [slot.id, slot.sortKey]),
    [
      ["existing", 12.5],
      ["new", 12.75],
    ],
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
  assert.throws(
    () =>
      resolveSeriesReadingOrder({
        parentTitle: series.id,
        issues,
        annuals: [annual({ id: "before-one", beforeIssue: 1 })],
      }),
    /ANNUAL_ANCHOR_INVALID/,
  );
});

test("unplaced annuals store a date suggestion only and never infer placement", () => {
  const resolved = resolveSeriesReadingOrder({
    parentTitle: series.id,
    issues: [11, 12, 13],
    annuals: [annual({ id: "dated-annual", releaseDate: "2019-01-01" })],
  });
  assert.deepEqual(
    resolved.slots.map((slot) => slot.sortKey),
    [11, 12, 13],
  );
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

test("candidate identity and mixed-series annuals are rejected", () => {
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
        issues: [11, 12, 13],
        annuals: [
          annual({ id: "A", parentTitle: "series-a", afterIssue: 12 }),
          annual({ id: "B", annualNumber: 2, parentTitle: "series-b", afterIssue: 11 }),
        ],
      }),
    /ANNUAL_WRONG_SERIES/,
  );
  assert.throws(
    () =>
      planAnnualRequests({
        issues: [11, 12, 13],
        annuals: [
          annual({ id: "A", parentTitle: "series-a", afterIssue: 12 }),
          annual({ id: "B", annualNumber: 2, parentTitle: "series-b", afterIssue: 11 }),
        ],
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
          annual({ id: "name-1", afterIssue: 12, fileName: "Same.cbz" }),
          annual({ id: "name-2", annualNumber: 2, afterIssue: 13, fileName: "same.cbz" }),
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

test("required annuals attach only to explicit complete-run plans, never single/annual requests", () => {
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
    seriesYear: 2018,
    issues: [11, 12, 13],
    annuals: [requiredAnnual, optionalAnnual],
  };
  const single = planAnnualRequests({ ...base, issues: [13], scope: "single" });
  assert.deepEqual(single.annuals, []);
  assert.deepEqual(single.issueUnits, [13]);
  const range = planAnnualRequests({ ...base, issues: [12, 13], scope: "range" });
  assert.deepEqual(range.annuals, []);
  const annualOnly = planAnnualRequests({ ...base, issues: [], scope: "annuals" });
  assert.deepEqual(annualOnly.annuals, []);
  const display = planAnnualRequests(base);
  assert.deepEqual(display.annuals, []);
  assert.deepEqual(
    display.optional.map((entry) => entry.id),
    ["optional-annual"],
  );
  assert.deepEqual(
    display.omitted.map((entry) => entry.id),
    ["required-annual"],
  );
  const complete = planAnnualRequests({ ...base, complete: true });
  assert.equal(complete.complete, true);
  assert.deepEqual(
    complete.annuals.map((entry) => entry.id),
    ["required-annual"],
  );
  assert.deepEqual(
    complete.optional.map((entry) => entry.id),
    ["optional-annual"],
  );
  const selectedOptional = planAnnualRequests({ ...base, selectedAnnualIds: ["optional-annual"] });
  assert.deepEqual(
    selectedOptional.annuals.map((entry) => entry.id),
    ["optional-annual"],
  );
  const completeSelected = planAnnualRequests({
    ...base,
    complete: true,
    selectedAnnualIds: ["optional-annual"],
  });
  assert.deepEqual(
    completeSelected.annuals.map((entry) => entry.id),
    ["required-annual", "optional-annual"],
  );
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

test("Annual ComicInfo uses decimal Number, Title, SeriesGroup and StoryArc only for crossovers", () => {
  const placed = annual({ afterIssue: 12, sortKey: 12.5 });
  const issuePath = bookPath(series, 1);
  const annualPath = annualBookPath(series, placed);
  assert.deepEqual(annualPath.parts, issuePath.parts);
  assert.notEqual(annualPath.name, issuePath.name);
  assert.match(annualPath.name, /Annual #0001 \(2019\)\.cbz$/);
  assert.ok(annualPath.name.length <= 120);
  assert.throws(() => annualBookPath(series, { ...placed, sortKey: 0 }), /ANNUAL_UNPLACED/);
  assert.throws(
    () => annualBookPath(series, { ...placed, parentTitle: "comic:batman" }),
    /ANNUAL_WRONG_SERIES/,
  );
  assert.throws(
    () => annualComicInfoXml(series, { ...placed, parentTitle: "comic:batman" }, 3),
    /ANNUAL_WRONG_SERIES/,
  );
  assert.throws(() => annualBookPath(series, { ...placed, year: 2014 }), /ANNUAL_WRONG_YEAR/);
  assert.throws(
    () => annualBookPath(series, { ...placed, annualNumber: 100001 }),
    /ANNUAL_WRONG_ANNUAL/,
  );

  const xml = annualComicInfoXml(series, placed, 3, "en");
  assert.match(xml, /<Series>The Amazing Spider-Man<\/Series>/);
  assert.match(xml, /<Number>12\.5<\/Number>/);
  assert.match(xml, /<Title>Annual #1<\/Title>/);
  assert.match(xml, /<SeriesGroup>The Amazing Spider-Man \(2018\)<\/SeriesGroup>/);
  assert.doesNotMatch(xml, /<StoryArc>/);
  assert.doesNotMatch(xml, /<SortKey>|<ReadList>/);
  assert.match(xml, /<AnnualNumber>1<\/AnnualNumber>/);
  const parsed = parseComicInfo(xml);
  assert.equal(parsed.Series, series.name);
  assert.equal(parsed.Number, 12.5);
  assert.equal(parsed.Year, 2019);
  assert.equal(parsed.PageCount, 3);
  assert.equal(parsed.Title, "Annual #1");
  const annualInfo = parseAnnualComicInfo(xml, { parent: series });
  assert.equal(annualInfo.parentSeries, series.name);
  assert.equal(annualInfo.parentTitle, series.id);
  assert.equal(annualInfo.seriesGroup, "The Amazing Spider-Man (2018)");
  assert.equal(annualInfo.title, "Annual #1");
  assert.equal(annualInfo.number, 12.5);
  assert.equal(annualInfo.numberSort, 12.5);
  assert.equal(annualInfo.sortKey, 12.5);
  assert.equal(annualInfo.annualNumber, 1);
  assert.equal(annualInfo.year, 2019);
  assert.equal(annualInfo.pageCount, 3);
  assert.deepEqual(annualComicInfoFields(series, placed, 3), {
    parentSeries: series.name,
    parentTitle: series.id,
    seriesGroup: "The Amazing Spider-Man (2018)",
    title: "Annual #1",
    label: "Annual #1",
    annualNumber: 1,
    year: 2019,
    number: 12.5,
    numberSort: 12.5,
    sortKey: 12.5,
    pageCount: 3,
  });

  assert.throws(
    () => annualComicInfoXml(series, placed, 3, "en", { label: "Annual 2019" }),
    /BAD_METADATA/,
  );
  assert.throws(
    () => annualComicInfoXml(series, placed, 3, "en", { label: "Summer Special" }),
    /BAD_METADATA/,
  );
  assert.match(
    annualComicInfoXml(series, placed, 3, "en", { label: "Annual #1 (2019)" }),
    /<Title>Annual #1 \(2019\)<\/Title>/,
  );
  const multiTokenXml = annualComicInfoXml(series, placed, 3, "en", {
    label: "Annual #2 / Annual #1",
  });
  assert.match(multiTokenXml, /<AnnualNumber>1<\/AnnualNumber>/);
  assert.equal(parseAnnualComicInfo(multiTokenXml).annualNumber, 1);
  assert.equal(parseAnnualComicInfo(multiTokenXml).title, "Annual #2 / Annual #1");
  const ampersandXml = annualComicInfoXml(series, placed, 3, "en", {
    label: "Annual #1 & Special",
  });
  assert.match(ampersandXml, /<Title>Annual #1 &amp; Special<\/Title>/);
  assert.equal(parseAnnualComicInfo(ampersandXml).title, "Annual #1 & Special");
  assert.equal(parseAnnualComicInfo(ampersandXml).label, "Annual #1 & Special");
  const longParent = { ...series, name: "P".repeat(220) };
  const longParentXml = annualComicInfoXml(longParent, placed, 3, "en");
  const parsedLong = parseAnnualComicInfo(longParentXml);
  assert.ok(parsedLong.seriesGroup.length <= 220);
  assert.match(parsedLong.seriesGroup, /\(2018\)$/);
  for (const specialName of [
    "A".repeat(100) + " & " + "B".repeat(111),
    "A".repeat(100) + " < " + "B".repeat(111),
    "A".repeat(100) + " > " + "B".repeat(111),
    "&".repeat(40),
    "A".repeat(210) + "&".repeat(10),
    "<&>\"'".repeat(40),
    "'".repeat(200) + " & " + '"'.repeat(10),
  ]) {
    assert.ok(specialName.length <= 220);
    const specialParent = { ...series, name: specialName };
    const specialXml = annualComicInfoXml(specialParent, placed, 3, "en");
    const groupContent = specialXml.match(/<SeriesGroup>([\s\S]*?)<\/SeriesGroup>/)?.[1] ?? "";
    assert.ok(groupContent.length <= 220, "raw SeriesGroup XML must stay <=220");
    const parsedSpecial = parseAnnualComicInfo(specialXml);
    assert.equal(parsedSpecial.parentSeries, specialName);
    assert.ok(parsedSpecial.seriesGroup.length <= 220);
    assert.match(parsedSpecial.seriesGroup, /\(2018\)$/);
  }
  const labelXml = annualComicInfoXml(series, placed, 3, "en", {
    label: "Annual #1 (2019)",
  });
  assert.equal(parseAnnualComicInfo(labelXml).title, "Annual #1 (2019)");
  assert.equal(parseAnnualComicInfo(labelXml).annualNumber, 1);
  const labelMapping = komgaAnnualMapping(series, { ...placed, label: "Annual #1 & Special" });
  assert.equal(labelMapping.book.title, "Annual #1 & Special");
  const labelReadList = komgaSeriesReadList(series, [
    {
      kind: "annual",
      id: "asm-2018-annual-1",
      unit: null,
      annualNumber: 1,
      year: 2019,
      required: false,
      sortKey: 12.5,
      label: "Annual #1 & Special",
    },
  ]);
  assert.equal(labelReadList.entries[0]?.title, "Annual #1 & Special");
  const crossoverXml = annualComicInfoXml(series, placed, 3, "en", {
    crossover: { name: "Infinite Destinies", order: 3 },
  });
  assert.match(crossoverXml, /<StoryArc>Infinite Destinies<\/StoryArc>/);
  assert.match(crossoverXml, /<StoryArcNumber>3<\/StoryArcNumber>/);
  const crossoverInfo = parseAnnualComicInfo(crossoverXml);
  assert.deepEqual(crossoverInfo.crossover, { name: "Infinite Destinies", order: 3 });

  for (const bad of [
    "<ComicInfo><Series>The Amazing Spider-Man</Series><Number>12.5</Number><Title>Annual #1</Title><Year>1799</Year><PageCount>3</PageCount></ComicInfo>",
    "<ComicInfo><Series>The Amazing Spider-Man</Series><Number>12.5</Number><Title>Annual #1</Title><Year>2201</Year><PageCount>3</PageCount></ComicInfo>",
    "<ComicInfo><Series>The Amazing Spider-Man</Series><Number>12.5</Number><Title>Annual #1</Title><Year>2019</Year><AnnualNumber>100001</AnnualNumber><PageCount>3</PageCount></ComicInfo>",
    "<ComicInfo><Series>The Amazing Spider-Man</Series><Number>12.5</Number><Title>Annual #1</Title><Year>2019</Year><SortKey>1000001</SortKey><PageCount>3</PageCount></ComicInfo>",
  ])
    assert.throws(() => parseAnnualComicInfo(bad), /BAD_METADATA/);
  assert.throws(
    () => annualBookPath(series, { ...placed, parentTitle: "comic:batman" }),
    /ANNUAL_WRONG_SERIES/,
  );
});

test("Komga mappings keep parent folder and fractional sort with optional default", () => {
  const placed = annual({ afterIssue: 12, sortKey: 12.5 });
  const issuePath = bookPath(series, 1);
  const mapping = komgaAnnualMapping(series, placed);
  assert.equal(mapping.collection, "Comics");
  assert.equal(mapping.folder, issuePath.parts[2]);
  assert.equal(mapping.filename, annualBookPath(series, placed).name);
  assert.equal(mapping.book.title, "Annual #1");
  assert.equal(mapping.book.seriesName, series.name);
  assert.equal(mapping.book.number, 12.5);
  assert.equal(mapping.book.numberSort, 12.5);
  assert.equal(mapping.readList.entries[0]?.numberSort, 12.5);
  assert.equal(mapping.readList.entries[0]?.required, false);
  assert.match(mapping.readList.name, /Reading Order$/);
  const longName = annualReadListName({
    ...series,
    name: "N".repeat(220),
  });
  assert.ok(longName.length <= 240);
  assert.match(longName, /\(2018\) — Reading Order$/);
  const unicodeName = annualReadListName({ ...series, name: "N".repeat(216) + "😀" });
  assert.ok(unicodeName.length <= 240);
  assert.doesNotMatch(unicodeName, /[\uD800-\uDFFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  const longA = annualReadListName({ ...series, name: "L".repeat(217) + "AAA" });
  const longB = annualReadListName({ ...series, name: "L".repeat(217) + "BBB" });
  assert.notEqual(longA, longB);
  assert.ok(longA.length <= 240 && longB.length <= 240);
  assert.throws(
    () => komgaAnnualMapping(series, { ...placed, parentTitle: "comic:batman" }),
    /ANNUAL_WRONG_SERIES/,
  );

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

test("parseAnnualPosition accepts only before/after", () => {
  assert.deepEqual(parseAnnualPosition("after", "12"), { afterIssue: 12 });
  assert.deepEqual(parseAnnualPosition("before", 13), { beforeIssue: 13 });
  assert.throws(() => parseAnnualPosition("sideways", "12"), /ANNUAL_ANCHOR_INVALID/);
  assert.throws(() => parseAnnualPosition("", "12"), /ANNUAL_ANCHOR_INVALID/);
});

test("repackAnnualBook enforces the archive entry-count limit", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const entries: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 6001; index++)
    entries[String(index).padStart(4, "0") + ".png"] = png;
  const oversized = Buffer.from(zipSync(entries, { level: 0 }));
  await assert.rejects(
    () =>
      repackAnnualBook(oversized, series, {
        id: "annual-entry-limit",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      }),
    /UNSAFE_ARCHIVE/,
  );
});
