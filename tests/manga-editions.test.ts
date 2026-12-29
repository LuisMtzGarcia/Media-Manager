import assert from "node:assert/strict";
import test from "node:test";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import type { Title } from "../packages/core/catalog";
import { decide, type Hit, type Target } from "../packages/core/selection";

const title: Title = {
  id: "mangabaka:12030",
  name: "BLAME!",
  year: 1997,
  kind: "manga",
  aliases: [],
  status: "finished",
  finished: true,
  released: 66,
  publication: { through: 66, finished: true, source: "mangabaka" },
};
const units = Array.from({ length: 66 }, (_, index) => index + 1);
const target: Target = { data: title, season: 1, units, mangaCollection: true };

function files(prefix: string, count: number) {
  return Array.from(
    { length: count },
    (_, index) =>
      `${prefix} v${String(index + 1).padStart(2, "0")} (2016) (Digital) (danke-Empire).cbz (800.0 MiB)`,
  );
}

const master: Hit = {
  provider: "nyaa",
  ref: "/view/987156",
  name: "BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
  infoHash: "a".repeat(40),
  seeds: 197,
  language: "en",
  files: files("BLAME! Master Edition", 6),
};
const tokyopop: Hit = {
  provider: "nyaa",
  ref: "/view/927156",
  name: "BLAME! (Tokyopop ver.) [Full]",
  infoHash: "b".repeat(40),
  seeds: 23,
  language: "en",
  files: Array.from(
    { length: 10 },
    (_, index) =>
      `Blame - (v${String(index + 1).padStart(2, "0")}) [2005] [Tokyopop] [case-DCP].cbz (120.0 MiB)`,
  ),
};
const partial: Hit = {
  provider: "nyaa",
  ref: "/view/1",
  name: "BLAME! Master Edition Vol.01-03 (fixed black)",
  infoHash: "c".repeat(40),
  seeds: 4,
  language: "en",
  files: files("BLAME! Master Edition", 3),
};
const academy: Hit = {
  provider: "nyaa",
  ref: "/view/2",
  name: "BLAME! Academy and So On (2017) (Digital) (danke-Empire)",
  infoHash: "d".repeat(40),
  seeds: 37,
  language: "en",
  files: ["BLAME! Academy and So On v01 (2017) (Digital) (danke-Empire).cbz (200.0 MiB)"],
};
const movie: Hit = {
  provider: "nyaa",
  ref: "/view/3",
  name: "BLAME! Movie Edition: The Electrofishers' Escape (2019) (Digital) (XRA-Empire)",
  infoHash: "e".repeat(40),
  seeds: 17,
  language: "en",
  files: ["BLAME! Movie Edition v01 (2019) (Digital) (XRA-Empire).cbz (500.0 MiB)"],
};

test("finished manga whole edition is selected without a chapter map and ranks Master before Tokyopop", () => {
  const verdicts = decide(target, [partial, academy, movie, tokyopop, master]);
  const masterVerdict = verdicts.find((entry) => entry.hit === master);
  assert.ok(masterVerdict);
  assert.equal(masterVerdict.outcome, "review");
  assert.deepEqual(masterVerdict.units, units);
  assert.equal(masterVerdict.wholeEdition?.volumes, 6);
  assert.equal(masterVerdict.wholeEdition?.label, "Master Edition");
  assert.match(masterVerdict.reasons.join("; "), /complete by edition/i);
  const masterDecision = bookDecision(target, masterVerdict);
  assert.equal(masterDecision.outcome, "review");
  const masterOffer = bookOffer(target, master, masterDecision);
  assert.equal(masterOffer?.plan.complete, true);
  assert.equal(masterOffer?.plan.wholeEdition?.volumes, 6);
  assert.deepEqual(masterOffer?.plan.coverage, units);
  assert.equal(masterOffer?.plan.volume, undefined);
  for (const blocked of [partial, academy, movie]) {
    const verdict = verdicts.find((entry) => entry.hit === blocked);
    assert.ok(verdict);
    const decision = bookDecision(target, verdict);
    assert.equal(bookOffer(target, blocked, decision), undefined, blocked.name);
  }
  const tokyopopVerdict = verdicts.find((entry) => entry.hit === tokyopop);
  assert.ok(tokyopopVerdict);
  const tokyopopOffer = bookOffer(
    target,
    tokyopop,
    bookDecision(target, tokyopopVerdict),
  );
  assert.equal(tokyopopOffer?.plan.wholeEdition?.volumes, 10);
  assert.ok((masterOffer?.plan.quality ?? 0) > (tokyopopOffer?.plan.quality ?? 0));
  assert.ok(verdicts.indexOf(masterVerdict) < verdicts.indexOf(tokyopopVerdict));
});

test("whole edition choice prefers quality before seeders and falls to the next complete edition after a gap", () => {
  const popularTokyopop = { ...tokyopop, seeds: 999 };
  const verdicts = decide(target, [popularTokyopop, master]);
  assert.equal(verdicts[0]?.hit, master);
  const gapped = { ...master, files: master.files?.filter((file) => !file.includes(" v03 ")) };
  const gappedVerdicts = decide(target, [gapped, tokyopop]);
  const gappedMaster = gappedVerdicts.find((entry) => entry.hit === gapped);
  assert.ok(gappedMaster);
  assert.equal(
    bookOffer(target, gapped, bookDecision(target, gappedMaster)),
    undefined,
  );
  const next = gappedVerdicts.find((entry) => entry.hit === tokyopop);
  assert.ok(next);
  const nextOffer = bookOffer(target, tokyopop, bookDecision(target, next));
  assert.equal(nextOffer?.plan.wholeEdition?.volumes, 10);
});

test("ongoing manga never counts as a whole finished edition", () => {
  const ongoing = { ...title, finished: false, status: "ongoing" as const };
  const ongoingTarget: Target = { ...target, data: ongoing };
  const [verdict] = decide(ongoingTarget, [master]);
  assert.equal(verdict.wholeEdition, undefined);
  assert.equal(bookOffer(ongoingTarget, master, bookDecision(ongoingTarget, verdict)), undefined);
});

test("whole edition needs a complete contiguous volume list and honest N evidence", () => {
  const series: Title = {
    id: "manga:whole-ledger",
    name: "Whole Ledger",
    year: 2020,
    kind: "manga",
    aliases: [],
    finished: true,
    status: "finished",
    publication: { through: 12, finished: true, source: "test" },
  };
  const ledgerTarget: Target = {
    data: series,
    season: 1,
    units: Array.from({ length: 12 }, (_, index) => index + 1),
    mangaCollection: true,
  };
  const hit = (name: string, list: string[], hash: string, seeds = 50): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name,
    infoHash: hash.repeat(40),
    seeds,
    language: "en",
    files: list.map((file) => file + " (100.0 MiB)"),
  });
  const volume = (n: number) => `Whole Ledger v${String(n).padStart(2, "0")}.cbz`;
  const gap = hit("Whole Ledger Master Edition (2020-2021)", [volume(1), volume(2), volume(4)], "1");
  const [gapVerdict] = decide(ledgerTarget, [gap]);
  assert.equal(gapVerdict.wholeEdition, undefined);
  assert.equal(bookOffer(ledgerTarget, gap, bookDecision(ledgerTarget, gapVerdict)), undefined);

  const noEvidence = hit("Whole Ledger Master Edition", [volume(1), volume(2), volume(3)], "2");
  const [noEvidenceVerdict] = decide(ledgerTarget, [noEvidence]);
  assert.equal(noEvidenceVerdict.wholeEdition?.basis, "complete-by-edition");
  assert.equal(noEvidenceVerdict.wholeEdition?.volumes, 3);
  assert.match(noEvidenceVerdict.wholeEdition?.note ?? "", /complete by edition/i);

  const catalogueTarget: Target = {
    ...ledgerTarget,
    data: { ...series, volumeCount: 3 } as Title,
  };
  const [catalogueVerdict] = decide(catalogueTarget, [noEvidence]);
  assert.equal(catalogueVerdict.wholeEdition?.basis, "catalogue");
  assert.equal(catalogueVerdict.wholeEdition?.volumes, 3);
  const catalogueGap = hit(
    "Whole Ledger Master Edition",
    [volume(1), volume(2), volume(3)],
    "3",
  );
  const [wrongTotal] = decide(
    { ...ledgerTarget, data: { ...series, volumeCount: 4 } as Title },
    [catalogueGap],
  );
  assert.equal(wrongTotal.wholeEdition, undefined);

  const sibling = hit("Whole Ledger Master Edition v01-v04 (Complete)", [], "4", 2);
  const complete = hit("Whole Ledger Master Edition", [volume(1), volume(2), volume(3), volume(4)], "5");
  const [siblingVerdict] = decide(ledgerTarget, [complete, sibling]);
  assert.equal(siblingVerdict.wholeEdition?.basis, "sibling");
  assert.equal(siblingVerdict.wholeEdition?.volumes, 4);
  const partialSibling = hit("Whole Ledger Master Edition", [volume(1), volume(2), volume(3)], "6");
  const [partialVerdict] = decide(ledgerTarget, [partialSibling, sibling]);
  assert.equal(partialVerdict.wholeEdition, undefined);
});
