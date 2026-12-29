import assert from "node:assert/strict";
import test from "node:test";
import { classifyIntake, formatIssues, listingUnits, parseListingName } from "../packages/core/comic-intake";
import type { IntakeHit } from "../packages/core/comic-intake";

const hit = (name: string, year?: number, ref = "/comics/" + name): IntakeHit => ({
  provider: "getcomics",
  ref,
  name,
  ...(year !== undefined ? { year } : {}),
});

test("real comic titles exact-match only the same title, year and issues", () => {
  const cases: Array<{ title: string; scope: Record<string, unknown>; name: string; units: number }> = [
    {
      title: "Civil War",
      scope: { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 },
      name: "Civil War #1 – 7 (2006-2007)",
      units: 7,
    },
    {
      title: "Marvel Zombies",
      scope: { kind: "comic", year: 2005, issueFrom: 1, issueTo: 5 },
      name: "Marvel Zombies #1 – 5 (2005)",
      units: 5,
    },
    {
      title: "Darth Vader",
      scope: { kind: "comic", year: 2017, issueFrom: 1, issueTo: 25 },
      name: "Darth Vader #1 – 25 (2017)",
      units: 25,
    },
    {
      title: "The Boys",
      scope: { kind: "comic", year: 2006, issueFrom: 1, issueTo: 72 },
      name: "The Boys #1 – 72 (2006-2021)",
      units: 72,
    },
    {
      title: "NYX",
      scope: { kind: "comic", year: 2003, issueFrom: 1, issueTo: 7 },
      name: "NYX #1 – 7 (2003-2005)",
      units: 7,
    },
  ];
  for (const c of cases) {
    const result = classifyIntake([hit(c.name, undefined, "/comics/" + c.title)], c.title, c.scope);
    assert.equal(result.kind, "exact", c.title);
    if (result.kind === "exact") {
      assert.equal(result.listing.name, c.name);
      assert.equal(result.units.length, c.units);
    }
  }
});

test("similar but different titles and runs are not accepted for another series", () => {
  const scope = { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 };
  const civilWar = classifyIntake(
    [
      hit("Civil War II #1 (2016)"),
      hit("Civil War – Front Line #1 – 11 (2006-2007)"),
      hit("Civil War: Front Line #1 (2006)"),
      hit("Civil War #1 – 7 (2015)"),
    ],
    "Civil War",
    scope,
  );
  assert.notEqual(civilWar.kind, "exact");
  assert.equal(civilWar.kind, "unsure");
  if (civilWar.kind === "unsure") {
    assert.ok(civilWar.choices.some((c) => c.year === 2015));
  }
  const zombies = classifyIntake([hit("Marvel Zombies 2 #1 (2007)")], "Marvel Zombies", {
    kind: "comic",
    year: 2005,
    issueFrom: 1,
    issueTo: 5,
  });
  assert.equal(zombies.kind, "none");
  const vader = classifyIntake([hit("Star Wars: Darth Vader #1 – 25 (2015)")], "Darth Vader", {
    kind: "comic",
    year: 2017,
    issueFrom: 1,
    issueTo: 25,
  });
  assert.equal(vader.kind, "unsure");
  if (vader.kind === "unsure") {
    assert.equal(vader.choices[0]?.year, 2015);
  }
});

test("collected editions, differing years and partial ranges ask instead of auto-starting", () => {
  const tpb = parseListingName(hit("30 Days of Night (TPB) (2002)"));
  assert.equal(tpb?.series, "30 Days of Night");
  assert.equal(tpb?.year, 2002);
  assert.equal(tpb?.format, "TPB");
  assert.equal(tpb?.kind, "edition");
  const unsure = classifyIntake([hit("30 Days of Night (TPB) (2002)")], "30 Days of Night", {
    kind: "comic",
  });
  assert.equal(unsure.kind, "unsure");
  if (unsure.kind === "unsure") {
    assert.equal(unsure.choices[0]?.year, 2002);
    assert.equal(unsure.choices[0]?.format, "TPB");
  }
  // Explicitly asking for the TPB edition can match it.
  const explicit = classifyIntake([hit("30 Days of Night (TPB) (2002)")], "30 Days of Night (TPB)", {
    kind: "comic",
  });
  assert.equal(explicit.kind, "exact");

  const volume = parseListingName(hit("30 Days of Night Vol. 1 – 3 (TPB) (2012-2013)"));
  assert.equal(volume?.series, "30 Days of Night");
  assert.equal(volume?.year, 2012);
  assert.equal(volume?.format, "TPB");
  assert.equal(volume?.volumeFrom, 1);
  assert.equal(volume?.volumeTo, 3);

  const arc = parseListingName(hit("Civil War (Complete Story Arc) + TPB + Extras (2006-2008)"));
  assert.equal(arc?.series, "Civil War");
  assert.equal(arc?.year, 2006);
  assert.equal(arc?.collected, true);
  assert.match(arc?.format ?? "", /TPB/);
  const arcOnly = classifyIntake(
    [hit("Civil War (Complete Story Arc) + TPB + Extras (2006-2008)")],
    "Civil War",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 },
  );
  assert.equal(arcOnly.kind, "unsure");

  const partial = classifyIntake([hit("Civil War #1 – 4 (2006)")], "Civil War", {
    kind: "comic",
    year: 2006,
    issueFrom: 1,
    issueTo: 7,
  });
  assert.equal(partial.kind, "unsure");
  if (partial.kind === "unsure") {
    assert.equal(partial.choices[0]?.year, 2006);
    assert.equal(partial.choices[0]?.issueFrom, 1);
    assert.equal(partial.choices[0]?.issueTo, 4);
  }

  const variant = parseListingName(hit("Civil War #2 Facsimile Edition (2025)"));
  assert.equal(variant?.series, "Civil War");
  assert.equal(variant?.collected, true);
  const variantOnly = classifyIntake([hit("Civil War #2 Facsimile Edition (2025)")], "Civil War", {
    kind: "comic",
    year: 2025,
    issue: 2,
  });
  assert.equal(variantOnly.kind, "unsure");
});

test("separate partial listings combine once without repeating issues", () => {
  const combined = classifyIntake(
    [hit("Civil War #1 – 3 (2006)"), hit("Civil War #4 – 7 (2006)")],
    "Civil War",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 },
  );
  assert.equal(combined.kind, "unsure");
  if (combined.kind === "unsure") {
    const combo = combined.choices.find((c) => c.listings && c.listings.length > 1);
    assert.ok(combo);
    assert.deepEqual(listingUnits(combo), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(combo.year, 2006);
    assert.equal(combo.listings?.length, 2);
  }
  const overlapping = classifyIntake(
    [hit("Civil War #1 – 5 (2006)"), hit("Civil War #3 – 7 (2006)")],
    "Civil War",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 },
  );
  assert.equal(overlapping.kind, "unsure");
  if (overlapping.kind === "unsure") {
    assert.ok(!overlapping.choices.some((c) => c.listings && c.listings.length > 1));
  }
});

test("issue dashes are real dashes in formatIssues and collected volume labels", () => {
  assert.equal(formatIssues([1, 2, 3, 4, 5, 6, 7]), "1–7");
  assert.equal(formatIssues([1, 2, 3]), "1–3");
  const p = parseListingName(hit("30 Days of Night Vol. 1 – 3 (TPB) (2012-2013)"));
  assert.equal(p?.format, "TPB");
  assert.equal(p?.volumeFrom, 1);
  assert.equal(p?.volumeTo, 3);
});

test("extras or larger packs ask and a plain listing is preferred", () => {
  const scope = { kind: "comic", year: 2006, issueFrom: 1, issueTo: 7 };
  const extras = classifyIntake([hit("Civil War #1 – 7 + TPBs (2006)")], "Civil War", scope);
  assert.equal(extras.kind, "unsure");
  if (extras.kind === "unsure") {
    assert.ok(extras.choices.some((c) => /TPB/i.test(c.format ?? "")));
  }
  const boys = classifyIntake(
    [hit("The Boys #1 – 72 + Omnibus + TPBs (2006-2021)")],
    "The Boys",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 72 },
  );
  assert.equal(boys.kind, "unsure");
  const plainWins = classifyIntake(
    [hit("Civil War #1 – 7 + TPBs (2006)"), hit("Civil War #1 – 7 (2006-2007)")],
    "Civil War",
    scope,
  );
  assert.equal(plainWins.kind, "exact");
  if (plainWins.kind === "exact") assert.equal(plainWins.listing.name, "Civil War #1 – 7 (2006-2007)");
});

test("a title tail match or other non-full-title match only asks", () => {
  const colon = classifyIntake([hit("Anything: Monsters (2021)")], "Monsters", {
    kind: "comic",
    year: 2021,
  });
  assert.notEqual(colon.kind, "exact");
  assert.equal(colon.kind, "unsure");
  const dash = classifyIntake([hit("Anything - Monsters (2021)")], "Monsters", {
    kind: "comic",
    year: 2021,
  });
  assert.notEqual(dash.kind, "exact");
  assert.equal(dash.kind, "unsure");
  const full = classifyIntake([hit("Monsters #1 – 12 (2021)")], "Monsters", {
    kind: "comic",
    year: 2021,
    issueFrom: 1,
    issueTo: 12,
  });
  assert.equal(full.kind, "exact");
});
