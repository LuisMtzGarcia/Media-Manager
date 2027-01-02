import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import {
  classifyIntake,
  comicListingFit,
  comicListingRejected,
  formatIssues,
  listingUnits,
  parseListingName,
} from "../packages/core/comic-intake";
import type { IntakeHit } from "../packages/core/comic-intake";
import { decide, type Hit } from "../packages/core/selection";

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

test("complete issue runs bundled with extras stay top primary choices", () => {
  const vader = classifyIntake(
    [hit("Darth Vader Vol. 2 #1 – 25 + TPBs (2017-2018)")],
    "Darth Vader",
    { kind: "comic", year: 2017, issueFrom: 1, issueTo: 25 },
  );
  assert.equal(vader.kind, "unsure");
  if (vader.kind === "unsure") {
    assert.match(vader.reason, /extras/);
    const top = vader.choices[0]!;
    assert.equal(top.name, "Darth Vader Vol. 2 #1 – 25 + TPBs (2017-2018)");
    assert.equal(top.year, 2017);
    assert.equal(top.issueFrom, 1);
    assert.equal(top.issueTo, 25);
    assert.match(top.format ?? "", /TPB/i);
  }
  const boys = classifyIntake(
    [
      hit("The Boys Omnibus (2019)"),
      hit("The Boys #1 – 72 + Omnibus + TPBs (2006-2021)"),
      hit("The Boys Omnibus Vol. 1 (2008)"),
    ],
    "The Boys",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 72 },
  );
  assert.equal(boys.kind, "unsure");
  if (boys.kind === "unsure") {
    assert.match(boys.reason, /extras/);
    assert.equal(boys.choices[0]?.name, "The Boys #1 – 72 + Omnibus + TPBs (2006-2021)");
    assert.equal(boys.choices[0]?.issueFrom, 1);
    assert.equal(boys.choices[0]?.issueTo, 72);
    assert.match(boys.choices[0]?.format ?? "", /Omnibus.*TPB/i);
    assert.ok(boys.choices.slice(1).some((c) => c.kind === "edition" && /Omnibus/i.test(c.format ?? "")));
  }
  const omnibusOnly = classifyIntake(
    [hit("The Boys Omnibus (2019)"), hit("The Boys Omnibus (2006)")],
    "The Boys",
    { kind: "comic" },
  );
  assert.equal(omnibusOnly.kind, "unsure");
});

test("plain issue runs outrank extras bundles while wrong years still ask", () => {
  const ranked = classifyIntake(
    [hit("Civil War #1 – 7 + TPBs (2006)"), hit("Civil War #1 – 7 (2005)")],
    "Civil War",
    { kind: "comic", issueFrom: 1, issueTo: 7 },
  );
  assert.equal(ranked.kind, "unsure");
  if (ranked.kind === "unsure") {
    assert.equal(ranked.choices[0]?.year, 2005);
    assert.equal(ranked.choices[0]?.extras, false);
    assert.ok(ranked.choices.some((c) => c.extras && c.year === 2006));
  }
  const wrongYear = classifyIntake([hit("Civil War #1 – 7 (2015)")], "Civil War", {
    kind: "comic",
    year: 2006,
    issueFrom: 1,
    issueTo: 7,
  });
  assert.equal(wrongYear.kind, "unsure");
});

test("requested year keeps matching bundles ahead of wrong-year competitors", () => {
  const vader = classifyIntake(
    [
      hit("Darth Vader #1 – 25 (2015-2016)"),
      hit("Darth Vader Vol. 2 #1 – 25 + TPBs (2017-2018)"),
    ],
    "Darth Vader",
    { kind: "comic", year: 2017, issueFrom: 1, issueTo: 25 },
  );
  assert.equal(vader.kind, "unsure");
  if (vader.kind === "unsure") {
    assert.equal(vader.choices[0]?.year, 2017);
    assert.equal(vader.choices[0]?.name, "Darth Vader Vol. 2 #1 – 25 + TPBs (2017-2018)");
    assert.equal(vader.choices[0]?.extras, true);
    assert.equal(vader.choices[1]?.year, 2015);
  }
  const boys = classifyIntake(
    [
      hit("The Boys #1 – 72 + Omnibus + TPBs (2019-2021)"),
      hit("The Boys #1 – 72 + Omnibus + TPBs (2006-2021)"),
    ],
    "The Boys",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 72 },
  );
  assert.equal(boys.kind, "unsure");
  if (boys.kind === "unsure") {
    assert.equal(boys.choices[0]?.year, 2006);
    assert.equal(boys.choices[0]?.name, "The Boys #1 – 72 + Omnibus + TPBs (2006-2021)");
    assert.equal(boys.choices[1]?.year, 2019);
  }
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

test("real GetComics listings keep runs distinct and include the intended run in choices", () => {
  const dash = "\u2013";
  const vol4 = parseListingName(hit(`Mister Miracle Vol. 4 #1 ${dash} 12 (2017-2018)`));
  assert.equal(vol4?.series, "Mister Miracle");
  assert.equal(vol4?.year, 2017);
  assert.equal(vol4?.kind, "range");
  assert.equal(vol4?.issueFrom, 1);
  assert.equal(vol4?.issueTo, 12);

  const young = parseListingName(hit(`Young Avengers Vol. 1 #1 ${dash} 12 (2005-2006)`));
  assert.equal(young?.series, "Young Avengers");
  assert.equal(young?.issueFrom, 1);
  assert.equal(young?.issueTo, 12);

  const vader = parseListingName(hit(`Darth Vader Vol. 2 #1 ${dash} 25 + TPBs (2017-2018)`));
  assert.equal(vader?.series, "Darth Vader");
  assert.equal(vader?.issueFrom, 1);
  assert.equal(vader?.issueTo, 25);
  assert.equal(vader?.extras, true);

  const zombies = parseListingName(
    hit("Marvel Zombies (+Extras) (Story Arc " + dash + " Chronological Order) (2005-2006)"),
  );
  assert.equal(zombies?.series, "Marvel Zombies");
  assert.equal(zombies?.year, 2005);
  assert.equal(zombies?.extras, true);
  assert.equal(zombies?.collected, true);

  const ultimate = classifyIntake(
    [hit(`Ultimate Fantastic Four #1 ${dash} 60 + Extras (2004-2009)`)],
    "Ultimate fantastic four",
    { kind: "comic" },
  );
  assert.equal(ultimate.kind, "unsure");
  if (ultimate.kind === "unsure") {
    assert.ok(ultimate.choices.some((c) => c.year === 2004 && c.issueFrom === 1 && c.issueTo === 60));
  }

  const nyx = classifyIntake(
    [
      hit(`NYX #10 (2025)`),
      hit(`NYX #1 ${dash} 7 (2003-2005)`),
      hit(`Nyx Vol. 2 ${dash} Family Matters (TPB) (2024)`),
    ],
    "marvel nyx",
    { kind: "comic" },
  );
  assert.equal(nyx.kind, "unsure");
  if (nyx.kind === "unsure") {
    assert.equal(nyx.choices[0]?.year, 2003);
    assert.equal(nyx.choices[0]?.issueFrom, 1);
    assert.equal(nyx.choices[0]?.issueTo, 7);
  }

  const omega = classifyIntake(
    [
      hit(`The Omega Men #1 ${dash} 38 + Annual #1 ${dash} 2 (1983-1986)`),
      hit(`Omega Men #1 ${dash} 12 (2015-2016)`),
      hit(`The Omega Men #12`),
    ],
    "omega men",
    { kind: "comic" },
  );
  assert.equal(omega.kind, "unsure");
  if (omega.kind === "unsure") {
    assert.equal(omega.choices[0]?.year, 2015);
    assert.equal(omega.choices[0]?.issueFrom, 1);
    assert.equal(omega.choices[0]?.issueTo, 12);
  }

  const miracle = classifyIntake(
    [
      hit("Mister Miracle (TPB) (2019)"),
      hit(`Mister Miracle Vol. 1 ${dash} 4 + Special (1971-2018)`),
      hit(`Mister Miracle #1 ${dash} 25 (1971-1978)`),
      hit(`Mister Miracle Vol. 2 #1 ${dash} 28 (1988-1991)`),
      hit(`Mister Miracle Vol. 3 #1 ${dash} 7 (1996)`),
      hit(`Mister Miracle Vol. 4 #1 ${dash} 12 (2017-2018)`),
    ],
    "mister miracle",
    { kind: "comic", creator: "Tom King" },
  );
  assert.equal(miracle.kind, "unsure");
  if (miracle.kind === "unsure") {
    assert.equal(miracle.choices[0]?.year, 2017);
    assert.equal(miracle.choices[0]?.issueFrom, 1);
    assert.equal(miracle.choices[0]?.issueTo, 12);
    const labels = miracle.choices.map((c) => `${c.series}|${c.year}|${c.format}|${c.issueFrom}|${c.issueTo}`);
    assert.equal(new Set(labels).size, labels.length);
  }

  const avengers = classifyIntake(
    [
      hit(`Young Avengers Vol. 2 #1 ${dash} 15 + TPB Vol. 1 ${dash} 3 (2013-2015)`),
      hit(`Dark Reign ${dash} Young Avengers #1 ${dash} 5 (2009)`),
      hit(`Young Avengers Vol. 1 #1 ${dash} 12 (2005-2006)`),
    ],
    "marvel young avengers",
    { kind: "comic" },
  );
  assert.equal(avengers.kind, "unsure");
  if (avengers.kind === "unsure") {
    assert.ok(avengers.choices.some((c) => c.year === 2005 && c.issueFrom === 1 && c.issueTo === 12));
  }

  const hawkeye = classifyIntake(
    [hit("Hawkeye by Matt Fraction and David Aja (2015)")],
    "Hawkeye",
    { kind: "comic", creator: "Matt Fraciton" },
  );
  assert.equal(hawkeye.kind, "unsure");
  if (hawkeye.kind === "unsure") {
    assert.equal(hawkeye.choices[0]?.year, 2015);
    assert.equal(hawkeye.choices[0]?.creatorMatched, true);
  }

  const monsters = classifyIntake([hit("Monsters (2021)")], "monster", { kind: "comic" });
  assert.equal(monsters.kind, "unsure");
  if (monsters.kind === "unsure") assert.equal(monsters.choices[0]?.year, 2021);

  const origin = classifyIntake(
    [
      hit(`Wolverine Origin #1 ${dash} 6 (2001-2002)`),
      hit(`Wolverine ${dash} Origin Deluxe Edition (TPB) (2023)`),
    ],
    "wolverine the origin",
    { kind: "comic" },
  );
  assert.equal(origin.kind, "unsure");
  if (origin.kind === "unsure") {
    assert.equal(origin.choices[0]?.year, 2001);
    assert.equal(origin.choices[0]?.issueFrom, 1);
    assert.equal(origin.choices[0]?.issueTo, 6);
  }

  const nights = classifyIntake(
    [
      hit(`30 Days of Night #1 ${dash} 6 (2017-2018)`),
      hit(`30 Days of Night #1 ${dash} 3 (2002)`),
      hit("30 Days of Night (TPB) (2002)"),
    ],
    "30 days of night",
    { kind: "comic" },
  );
  assert.equal(nights.kind, "unsure");
  if (nights.kind === "unsure") {
    assert.ok(nights.choices.some((c) => c.year === 2002 && c.issueFrom === 1 && c.issueTo === 3));
  }

  const snikt = classifyIntake(
    [hit(`Wolverine ${dash} Snikt! #1 ${dash} 5 (2003)`)],
    "wolverine snikt",
    { kind: "comic" },
  );
  assert.equal(snikt.kind, "exact");
});

test("publisher words match only as whole words and publisher-adjusted matches ask", () => {
  const dash = "\u2013";
  const zombies = classifyIntake([hit(`Marvel Zombies #1 ${dash} 5 (2005)`)], "Zombies", {
    kind: "comic",
  });
  assert.notEqual(zombies.kind, "exact");
  assert.equal(zombies.kind, "unsure");
  if (zombies.kind === "unsure")
    assert.ok(zombies.choices.some((c) => c.series === "Marvel Zombies"));

  const knights = classifyIntake([hit(`Marvel Knights #1 ${dash} 4 (2000)`)], "Knights", {
    kind: "comic",
  });
  assert.notEqual(knights.kind, "exact");
  assert.equal(knights.kind, "unsure");

  assert.equal(
    classifyIntake([hit("Marvels #1 (1994)")], "Titans", { kind: "comic" }).kind,
    "none",
  );
  assert.equal(
    classifyIntake([hit("Titans #1 (2000)")], "Marvels", { kind: "comic" }).kind,
    "none",
  );
  assert.equal(
    classifyIntake([hit("Marvels #1 (1994)")], "Boomerang", { kind: "comic" }).kind,
    "none",
  );
  assert.equal(
    classifyIntake([hit("Marvels #1 (1994)")], "S", { kind: "comic" }).kind,
    "none",
  );
  assert.equal(
    classifyIntake([hit(`Boomerang #1 ${dash} 3 (2000)`)], "Boomerang", { kind: "comic" }).kind,
    "exact",
  );

  const civil = classifyIntake([hit(`Civil War #1 ${dash} 7 (2006-2007)`)], "marvel civil war", {
    kind: "comic",
  });
  assert.notEqual(civil.kind, "exact");
  assert.equal(civil.kind, "unsure");

  const zombiesDirect = classifyIntake(
    [hit(`Marvel Zombies #1 ${dash} 5 (2005)`)],
    "marvel zombies",
    { kind: "comic" },
  );
  assert.equal(zombiesDirect.kind, "exact");

  const zombiesRemoved = classifyIntake([hit(`Zombies #1 ${dash} 5 (2005)`)], "marvel zombies", {
    kind: "comic",
  });
  assert.notEqual(zombiesRemoved.kind, "exact");
  assert.equal(zombiesRemoved.kind, "unsure");
});

test("unconfirmed hints and incomplete results ask instead of auto-starting", () => {
  const dash = "\u2013";
  const vol2 = hit(`Mister Miracle Vol. 2 #1 ${dash} 28 (1988-1991)`);
  const creator = classifyIntake([vol2], "mister miracle", {
    kind: "comic",
    creator: "Tom King",
  });
  assert.equal(creator.kind, "unsure");
  if (creator.kind === "unsure") {
    assert.match(creator.reason, /unconfirmed-creator/);
    assert.ok(creator.choices.some((c) => c.year === 1988));
  }
  const incomplete = classifyIntake([vol2], "mister miracle", { kind: "comic" }, { complete: false });
  assert.equal(incomplete.kind, "unsure");
  if (incomplete.kind === "unsure") assert.match(incomplete.reason, /incomplete/);
  const complete = classifyIntake([vol2], "mister miracle", { kind: "comic" }, { complete: true });
  assert.equal(complete.kind, "exact");

  const era = classifyIntake(
    [hit(`Mister Miracle #1 ${dash} 12 (2017-2018)`)],
    "mister miracle",
    { kind: "comic", era: "old" },
  );
  assert.equal(era.kind, "unsure");
  if (era.kind === "unsure") assert.match(era.reason, /unconfirmed-era/);

  const language = classifyIntake(
    [hit(`Wolverine ${dash} Snikt! #1 ${dash} 5 (2003)`)],
    "wolverine snikt",
    { kind: "comic", language: "japanese" },
  );
  assert.equal(language.kind, "unsure");
  if (language.kind === "unsure") assert.match(language.reason, /unconfirmed-language/);

  const publisherConfirmed = classifyIntake(
    [hit(`Marvel Zombies #1 ${dash} 5 (2005)`)],
    "marvel zombies",
    { kind: "comic", publisher: "Marvel" },
  );
  assert.equal(publisherConfirmed.kind, "exact");
  const publisherUnconfirmed = classifyIntake(
    [hit(`Omega Men #1 ${dash} 12 (2015-2016)`)],
    "omega men",
    { kind: "comic", publisher: "DC Comics" },
  );
  assert.equal(publisherUnconfirmed.kind, "unsure");
  if (publisherUnconfirmed.kind === "unsure")
    assert.match(publisherUnconfirmed.reason, /unconfirmed-publisher/);

  const statedYearCreator = classifyIntake(
    [hit(`Hawkeye #1 ${dash} 22 (2003-2004)`)],
    "hawkeye",
    { kind: "comic", year: 2003, creator: "Matt Fraction" },
  );
  assert.equal(statedYearCreator.kind, "unsure");
  if (statedYearCreator.kind === "unsure")
    assert.match(statedYearCreator.reason, /unconfirmed-creator/);

  const statedYearRange = classifyIntake(
    [hit(`NYX #1 ${dash} 7 (2003-2005)`)],
    "NYX",
    { kind: "comic", year: 2003, issueFrom: 1, issueTo: 7 },
    { complete: false },
  );
  assert.equal(statedYearRange.kind, "exact");
});

test("series volume numbers are kept, shown and never merged", () => {
  const dash = "\u2013";
  const v2Name = `Batman Vol. 2 #1 ${dash} 5 (2011)`;
  const v3Name = `Batman Vol. 3 #1 ${dash} 5 (2011)`;
  const v2 = parseListingName(hit(v2Name));
  const v3 = parseListingName(hit(v3Name));
  assert.equal(v2?.series, "Batman");
  assert.equal((v2 as { seriesVolume?: number } | undefined)?.seriesVolume, 2);
  assert.match(v2?.format ?? "", /Vol\. 2/);
  assert.equal(v3?.series, "Batman");
  assert.equal((v3 as { seriesVolume?: number } | undefined)?.seriesVolume, 3);
  assert.match(v3?.format ?? "", /Vol\. 3/);

  const scope = { kind: "comic", year: 2011, issueFrom: 1, issueTo: 5 };
  const two = classifyIntake([hit(v2Name), hit(v3Name)], "Batman", scope);
  assert.equal(two.kind, "unsure");
  if (two.kind === "unsure") {
    assert.equal(two.choices.length, 2);
    assert.match(two.choices[0]?.format ?? "", /Vol\. 2/);
    assert.match(two.choices[1]?.format ?? "", /Vol\. 3/);
  }
  const one = classifyIntake([hit(v2Name)], "Batman", scope);
  assert.equal(one.kind, "exact");
  if (one.kind === "exact") assert.match(one.listing.format ?? "", /Vol\. 2/);
  assert.equal(classifyIntake([hit(v2Name), hit(v3Name)], "Batman", { kind: "comic" }).kind, "unsure");
});

test("odd listing names, one-word and numeric titles stay safe", () => {
  const dash = "\u2013";
  assert.equal(
    classifyIntake([hit(`S #1 ${dash} 3 (2020)`)], "S", { kind: "comic" }).kind,
    "exact",
  );
  assert.equal(
    classifyIntake([hit(`Marvel 1602 #1 ${dash} 5 (2004)`)], "Marvel 1602", { kind: "comic" }).kind,
    "exact",
  );
  const strippedNumber = classifyIntake(
    [hit(`Marvel 1602 #1 ${dash} 5 (2004)`)],
    "1602",
    { kind: "comic" },
  );
  assert.notEqual(strippedNumber.kind, "exact");
  assert.equal(strippedNumber.kind, "unsure");
  assert.equal(
    classifyIntake([hit(`300 #1 ${dash} 5 (1998)`)], "300", { kind: "comic" }).kind,
    "exact",
  );

  const scope = { kind: "comic", year: 2011, issueFrom: 1, issueTo: 5 };
  const numericVolumes = classifyIntake(
    [
      hit(`Batman Vol. 2 #1 ${dash} 5 (2011)`),
      hit(`Batman Vol. 20 #1 ${dash} 5 (2011)`),
    ],
    "Batman",
    scope,
  );
  assert.equal(numericVolumes.kind, "unsure");
  if (numericVolumes.kind === "unsure") {
    assert.equal(numericVolumes.choices.length, 2);
    assert.match(numericVolumes.choices[0]?.format ?? "", /Vol\. 2 /);
    assert.match(numericVolumes.choices[1]?.format ?? "", /Vol\. 20 /);
  }

  const hostileName = "Batman Vol. 2 #1 \u2013 5 \u0000 <script>alert(1)</script>";
  const hostile = parseListingName(hit(hostileName));
  assert.ok(hostile);
  assert.equal(hostile?.yearStated, false);
  assert.equal(hostile?.series, "Batman");
  assert.equal(hostile?.seriesVolume, 2);
  const hostileResult = classifyIntake([hit(hostileName)], "Batman", { kind: "comic" });
  assert.notEqual(hostileResult.kind, "exact");
  assert.equal(hostileResult.kind, "unsure");

  const longName = parseListingName(hit(`Batman Vol. 2 #1 ${dash} 5 (2011) ` + "x".repeat(500)));
  assert.ok(longName);
  assert.equal(longName?.series, "Batman");
  assert.equal(longName?.seriesVolume, 2);
});

test("obvious primary single collected edition auto-selects over numbered volumes in either hit order", () => {
  const dash = "\u2013";
  const single = "Wolverine \u2013 Weapon X (TPB) (2007)";
  const numbered = `Wolverine \u2013 Weapon X Vol. 1 ${dash} 3 (TPB) (2010-2011)`;
  const scope = { kind: "comic", year: 1991, issueFrom: 72, issueTo: 84 };
  for (const hits of [
    [hit(single), hit(numbered)],
    [hit(numbered), hit(single)],
  ]) {
    const result = classifyIntake(hits, "Wolverine Weapon X", scope);
    assert.equal(result.kind, "exact");
    if (result.kind === "exact") {
      assert.equal(result.listing.name, single);
      assert.equal(result.listing.format, "TPB");
      assert.equal(result.chosen, true);
      assert.deepEqual(result.units, [1]);
    }
  }
});

test("real GetComics TPB listings offer review for generated intake titles", () => {
  const generated = (name: string, year: number): Title => ({
    id: "getcomics:" + name.toLowerCase().replace(/\s+/g, "-") + ":" + year,
    name,
    year,
    kind: "comic",
    aliases: [],
  });
  const release = (name: string, ref: string): Hit => ({
    provider: "getcomics",
    ref,
    name,
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  });
  const cases: Array<{
    title: Title;
    listing: string;
    units: number[];
  }> = [
    {
      title: generated("Mister Miracle", 2017),
      listing: "Mister Miracle (TPB) (2019)",
      units: Array.from({ length: 12 }, (_, index) => index + 1),
    },
    {
      title: generated("30 Days of Night", 2002),
      listing: "30 Days of Night (TPB) (2002)",
      units: [1, 2, 3],
    },
  ];
  for (const item of cases) {
    const hit = release(item.listing, "/comics/tpb-real/");
    const fit = comicListingFit(item.title, hit, item.units);
    assert.equal(fit.workMatch, true, item.listing);
    assert.equal(fit.full, true, item.listing);
    assert.equal(fit.autoSafe, false, item.listing);
    assert.equal(fit.rejected, undefined, item.listing);
    assert.equal(fit.titlePartial, undefined, item.listing);
    const target = { data: item.title, season: 1, units: item.units };
    const [verdict] = decide(target, [hit]);
    assert.equal(verdict.outcome, "review", item.listing);
    assert.deepEqual(verdict.units, item.units, item.listing);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, item.listing);
    assert.equal(offer.plan.complete, true, item.listing);
    assert.deepEqual(offer.plan.coverage, item.units, item.listing);
    assert.equal(bookDecision(target, verdict).outcome, "review", item.listing);
  }
  const hawkeye = generated("Hawkeye", 2012);
  const hawkeyeUnits = Array.from({ length: 22 }, (_, index) => index + 1);
  const hawkeyeHit = release(
    "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
    "/comics/hawkeye-by/",
  );
  const hawkeyeFit = comicListingFit(hawkeye, hawkeyeHit, hawkeyeUnits);
  assert.equal(hawkeyeFit.workMatch, true);
  assert.equal(hawkeyeFit.titlePartial, true);
  assert.equal(hawkeyeFit.full, false);
  assert.equal(hawkeyeFit.covered.length, 0);
  assert.equal(hawkeyeFit.autoSafe, false);
  const hawkeyeTarget = { data: hawkeye, season: 1, units: hawkeyeUnits };
  const [hawkeyeVerdict] = decide(hawkeyeTarget, [hawkeyeHit]);
  assert.equal(hawkeyeVerdict.outcome, "reject");
  assert.equal(bookOffer(hawkeyeTarget, hawkeyeHit, hawkeyeVerdict), undefined);
  const hawkeyeCreatorFit = comicListingFit(hawkeye, hawkeyeHit, hawkeyeUnits, {
    creator: "Fraction & Aja",
  });
  assert.equal(hawkeyeCreatorFit.workMatch, true);
  assert.equal(hawkeyeCreatorFit.titlePartial, true);
  assert.equal(hawkeyeCreatorFit.full, true);
  assert.equal(hawkeyeCreatorFit.autoSafe, false);
  const hawkeyeCreatorContext = { creator: "Fraction & Aja" };
  const [hawkeyeCreatorVerdict] = decide(
    hawkeyeTarget,
    [hawkeyeHit],
    undefined,
    hawkeyeCreatorContext,
  );
  assert.equal(hawkeyeCreatorVerdict.outcome, "review");
  assert.ok(
    bookOffer(
      hawkeyeTarget,
      hawkeyeHit,
      hawkeyeCreatorVerdict,
      false,
      undefined,
      hawkeyeCreatorContext,
    )?.plan.complete,
  );
  const hawkeyeKnown = { ...hawkeye, finished: true, released: 22 };
  assert.equal(
    comicListingFit(hawkeyeKnown, hawkeyeHit, hawkeyeUnits).full,
    true,
    "original whole-work metadata keeps full coverage",
  );
  const batman = generated("Batman", 2016);
  const batmanUnits = Array.from({ length: 50 }, (_, index) => index + 1);
  const batmanHit = release("Batman by Scott Snyder (TPB) (2017)", "/comics/batman-by/");
  const batmanFit = comicListingFit(batman, batmanHit, batmanUnits);
  assert.equal(batmanFit.workMatch, true);
  assert.equal(batmanFit.titlePartial, true);
  assert.equal(batmanFit.full, false);
  assert.equal(batmanFit.covered.length, 0);
  assert.equal(batmanFit.autoSafe, false);
  const batmanTarget = { data: batman, season: 1, units: batmanUnits };
  const [batmanVerdict] = decide(batmanTarget, [batmanHit]);
  assert.equal(batmanVerdict.outcome, "reject");
  assert.equal(batmanVerdict.units.length, 0);
  assert.equal(bookOffer(batmanTarget, batmanHit, batmanVerdict), undefined);
  const wrongCreator = comicListingFit(batman, batmanHit, batmanUnits, {
    creator: "Someone Else",
  });
  assert.equal(wrongCreator.rejected, "wrong creator");
  assert.equal(wrongCreator.workMatch, false);
  assert.equal(wrongCreator.full, false);
  const matchedCreator = comicListingFit(batman, batmanHit, batmanUnits, {
    creator: "Scott Snyder",
  });
  assert.equal(matchedCreator.workMatch, true);
  assert.equal(matchedCreator.full, true);
  assert.equal(matchedCreator.autoSafe, false);
  const miracle = generated("Mister Miracle", 2017);
  const rangeHit = release("Mister Miracle Vol. 4 #1 \u2013 12 (2017-2018)", "/comics/mm-v4/");
  const rangeUnits = Array.from({ length: 12 }, (_, index) => index + 1);
  const rangeFit = comicListingFit(miracle, rangeHit, rangeUnits);
  assert.equal(rangeFit.workMatch, true);
  assert.equal(rangeFit.full, true);
  assert.equal(rangeFit.range?.[0], 1);
  assert.equal(rangeFit.range?.[1], 12);
  const rangeTarget = { data: miracle, season: 1, units: rangeUnits };
  const [rangeVerdict] = decide(rangeTarget, [rangeHit]);
  assert.equal(rangeVerdict.outcome, "review");
  assert.ok(bookOffer(rangeTarget, rangeHit, rangeVerdict));
  assert.equal(
    classifyIntake(
      [hit("Mister Miracle (TPB) (2019)"), hit("Mister Miracle Vol. 4 #1 \u2013 12 (2017-2018)")],
      "Mister Miracle",
      { kind: "comic", year: 2017, issueFrom: 1, issueTo: 12 },
    ).kind === "none",
    false,
  );
  // Existing whole-work shapes on generated titles keep base auto-approval.
  const zombies = generated("Marvel Zombies", 2005);
  const completeHit = release(
    "Marvel Zombies \u2013 The Complete Collection Vol. 1 \u2013 3 (2013-2014)",
    "/marvel/marvel-zombies-complete-collection/",
  );
  const completeFit = comicListingFit(zombies, completeHit, [1]);
  assert.equal(completeFit.workMatch, true);
  assert.equal(completeFit.whole, true);
  assert.equal(completeFit.full, true);
  assert.equal(completeFit.autoSafe, true);
  const completeTarget = { data: zombies, season: 1, units: [1] };
  const [completeVerdict] = decide(completeTarget, [completeHit]);
  assert.equal(completeVerdict.outcome, "review");
  assert.ok(bookOffer(completeTarget, completeHit, completeVerdict)?.plan.complete);
});

test("creator-suffixed listings ask without creator and reject wrong creators", () => {
  const listing = hit(
    "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
  );
  const noCreator = classifyIntake([listing], "Hawkeye", { kind: "comic", year: 2012 });
  assert.equal(noCreator.kind, "unsure");
  if (noCreator.kind === "unsure") {
    assert.equal(noCreator.choices[0]?.titlePartial, true);
    assert.notEqual(noCreator.choices[0]?.creatorMatched, true);
  }
  const matched = classifyIntake([listing], "Hawkeye", {
    kind: "comic",
    year: 2012,
    creator: "Fraction & Aja",
  });
  assert.equal(matched.kind, "unsure");
  if (matched.kind === "unsure") {
    assert.equal(matched.choices[0]?.titlePartial, true);
    assert.equal(matched.choices[0]?.creatorMatched, true);
  }
  const wrong = classifyIntake([listing], "Hawkeye", {
    kind: "comic",
    year: 2012,
    creator: "Someone Else",
  });
  assert.equal(wrong.kind, "none");
  const vader: Title = {
    id: "comic:vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 25,
  };
  const spinOff = comicListingFit(
    vader,
    hit("Darth Vader: Dark Lord #1 (2017)"),
    [1],
  );
  assert.equal(spinOff.workMatch, false);
  assert.equal(
    classifyIntake([hit("Darth Vader: Dark Lord #1 (2017)")], "Darth Vader", {
      kind: "comic",
      year: 2017,
    }).kind,
    "none",
  );
});

test("creator-suffixed English listings with language-code creator names stay valid", () => {
  const titles: Title[] = [
    { id: "getcomics:silver-surfer:1968", name: "Silver Surfer", year: 1968, kind: "comic", aliases: [] },
    { id: "getcomics:immortal-hulk:2018", name: "Immortal Hulk", year: 2018, kind: "comic", aliases: [] },
    { id: "getcomics:batman:2016", name: "Batman", year: 2016, kind: "comic", aliases: [] },
  ];
  const listings = [
    "Silver Surfer by Dan Slott (TPB) (2016)",
    "Immortal Hulk by Al Ewing (TPB) (2019)",
    "Batman by Dan Slott (TPB) (2017)",
  ];
  for (let index = 0; index < titles.length; index++) {
    const title = titles[index]!;
    const listing = listings[index]!;
    assert.equal(comicListingRejected(listing, title), undefined, listing);
    const result = classifyIntake([hit(listing)], title.name, { kind: "comic" });
    assert.equal(result.kind, "unsure", listing);
  }
  assert.equal(
    comicListingRejected("Silver Surfer #1 (1968) (Italian)", titles[0]),
    "wrong language",
  );
});

test("wrong-language and PDF comic listings are rejected before offering", () => {
  const threeHundred: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    finished: true,
    released: 5,
  };
  const units = [1, 2, 3, 4, 5];
  const release = (name: string): Hit => ({
    provider: "getcomics",
    ref: "/comics/three-hundred/",
    name,
    issuer: "getcomics-uploader",
    mirrors: ["pixeldrain:Abcd1234"],
    bytes: 2048,
  });
  const italian = "300 #1 \u2013 5 (1998) (Italian) (PDF)";
  const pdf = "300 #1 \u2013 5 (1998) (PDF)";
  const barePdf = "300 #1 \u2013 5 (1998) PDF";
  const bareEpub = "300 #1 \u2013 5 (1998) ePub";
  const valid = "300 #1 \u2013 5 (1998)";
  for (const badName of [italian, pdf, barePdf, bareEpub])
    assert.equal(
      classifyIntake([hit(badName)], "300", { kind: "comic", year: 1998 }).kind,
      "none",
      badName,
    );
  const mixed = classifyIntake([hit(italian), hit(valid)], "300", {
    kind: "comic",
    year: 1998,
    issueFrom: 1,
    issueTo: 5,
  });
  assert.equal(mixed.kind, "exact");
  if (mixed.kind === "exact") assert.equal(mixed.listing.name, valid);
  const target = { data: threeHundred, season: 1, units };
  for (const name of [italian, pdf, barePdf, bareEpub]) {
    const bad = release(name);
    const fit = comicListingFit(threeHundred, bad, units);
    assert.ok(fit.rejected, name);
    assert.equal(fit.workMatch, false, name);
    assert.equal(fit.autoSafe, false, name);
    const [verdict] = decide(target, [bad]);
    assert.equal(verdict.outcome, "reject", name);
    assert.ok(verdict.reasons.includes(fit.rejected!), name);
    assert.equal(bookOffer(target, bad, verdict), undefined, name);
    assert.equal(
      bookOffer(target, bad, {
        ...verdict,
        outcome: "review",
        reasons: [],
      }),
      undefined,
      name,
    );
    assert.equal(bookDecision(target, verdict).outcome, "reject", name);
  }
  assert.equal(
    comicListingRejected(barePdf, threeHundred),
    "unsupported format",
  );
  assert.equal(comicListingRejected(valid, threeHundred), undefined);
  const good = release(valid);
  const [goodVerdict] = decide(target, [good]);
  assert.equal(goodVerdict.outcome, "review");
  assert.ok(bookOffer(target, good, goodVerdict));
});

test("primary edition auto-selection still asks for ambiguous, competing, earlier or hinted cases", () => {
  const dash = "\u2013";
  const single = "Wolverine \u2013 Weapon X (TPB) (2007)";
  const numbered = `Wolverine \u2013 Weapon X Vol. 1 ${dash} 3 (TPB) (2010-2011)`;
  const scope = { kind: "comic", year: 1991, issueFrom: 72, issueTo: 84 };
  const assertUnsure = (
    hits: IntakeHit[],
    reason?: RegExp,
    titleText = "Wolverine Weapon X",
    requestScope: Record<string, unknown> = scope,
  ) => {
    const result = classifyIntake(hits, titleText, requestScope);
    assert.equal(result.kind, "unsure");
    if (result.kind === "unsure" && reason) assert.match(result.reason, reason);
  };

  // Only numbered editions exist.
  assertUnsure([hit(numbered)]);
  // Two unnumbered plain collected editions compete, including yearless or earlier ones.
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (Hardcover) (2011)")]);
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (Hardcover)")]);
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (TPB) (1988)")]);
  // A lone unnumbered Omnibus (or other non-TPB whole-work edition) stays a question.
  assertUnsure([hit("Wolverine \u2013 Weapon X Omnibus (2011)")]);
  // Other unnumbered edition labels and unlabeled single books still compete.
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (Fan-Made TPB) (2011)")]);
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (Digital Edition) (2011)")]);
  assertUnsure([hit(single), hit("Wolverine \u2013 Weapon X (Variant) (2011)")]);
  assertUnsure([hit(single), hit("Wolverine Weapon X (2010)")]);
  // Numbered or issue-bearing editions hidden inside edition parentheticals still ask.
  assertUnsure([hit("Wolverine \u2013 Weapon X (Vol. 1 TPB) (2007)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (Volumes 1-3 TPB) (2010)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (Books 1-3 TPB) (2010)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (Book One TPB) (2007)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (Volume One TPB) (2007)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (Omnibus Vol. 1) (2007)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (TPB #1) (2007)")]);
  assertUnsure([hit("Wolverine \u2013 Weapon X (TPB #72-84) (2007)")]);
  // Truncated lookups ask instead of auto-selecting the primary edition.
  const incomplete = classifyIntake([hit(single)], "Wolverine Weapon X", scope, { complete: false });
  assert.equal(incomplete.kind, "unsure");
  // A single-issue range is treated like a single issue, not a whole run.
  assertUnsure([hit(single)], undefined, "Wolverine Weapon X", {
    kind: "comic",
    year: 1991,
    issueFrom: 72,
    issueTo: 72,
  });
  // A competing issue run (wrong year or different range) or extras listing is present.
  assertUnsure([hit(single), hit("Wolverine Weapon X #1 \u2013 12 (2010)")]);
  assertUnsure([hit(single), hit("Wolverine Weapon X #72 \u2013 84 (1990)")]);
  assertUnsure([hit(single), hit("Wolverine Weapon X (TPB) + Extras (2007)")]);
  // The only edition predates the requested year.
  assertUnsure([hit("Wolverine \u2013 Weapon X (TPB) (1988)")]);
  assertUnsure([hit(single)], undefined, "Wolverine Weapon X", {
    ...scope,
    year: 2008,
  });
  // A single issue request is not widened to a collected edition.
  assertUnsure([hit(single)], undefined, "Wolverine Weapon X", {
    kind: "comic",
    year: 1991,
    issue: 72,
  });
  // Unconfirmed creator, era, language or publisher hints keep the question.
  assertUnsure([hit(single)], /unconfirmed-creator/, "Wolverine Weapon X", {
    ...scope,
    creator: "Barry Windsor-Smith",
  });
  assertUnsure([hit(single)], /unconfirmed-era/, "Wolverine Weapon X", {
    ...scope,
    era: "original",
  });
  assertUnsure([hit(single)], /unconfirmed-language/, "Wolverine Weapon X", {
    ...scope,
    language: "english",
  });
  assertUnsure([hit(single)], /unconfirmed-publisher/, "Wolverine Weapon X", {
    ...scope,
    publisher: "Marvel",
  });
  // The unnumbered Boys Omnibus entries stay ambiguous for the bundled run request.
  assertUnsure(
    [hit("The Boys \u2013 Omnibus (2019)")],
    undefined,
    "The Boys",
    { kind: "comic", year: 2006, issueFrom: 1, issueTo: 72 },
  );
  // Explicitly requested matching format still auto-selects.
  const explicit = classifyIntake([hit(single), hit(numbered)], "Wolverine Weapon X (TPB)", scope);
  assert.equal(explicit.kind, "exact");
  // A competing unnumbered plain edition still asks even when a format is explicit.
  assertUnsure(
    [hit(single), hit("Wolverine \u2013 Weapon X (Hardcover) (2011)")],
    undefined,
    "Wolverine Weapon X (TPB)",
  );
});
