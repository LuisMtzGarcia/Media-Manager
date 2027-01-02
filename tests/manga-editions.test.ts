import assert from "node:assert/strict";
import test from "node:test";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import type { Title } from "../packages/core/catalog";
import { decide, type Hit, type Target } from "../packages/core/selection";
import { fileChapter, nyaaMixedPack, packChapters, parseMangaFile, parseMangaRelease, wrongLanguage } from "../packages/core/book-feed-match";
import { extractMangaClaims, rankMangaListing } from "../packages/core/manga-quality";
import { parseMangaResults } from "../packages/core/book-catalog";
import { wholeMangaEdition } from "../packages/core/manga";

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

test("whole edition rejects leading non-English tags before stripping", () => {
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      name: "[JP] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    }),
    undefined,
  );
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      name: "【RAW】 BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    }),
    undefined,
  );
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      name: "[JP Rillant] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    }),
    undefined,
  );
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      name: "[Raw Rillant] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    }),
    undefined,
  );
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      name: "[Jp Rillant] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    }),
    undefined,
  );
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      files: master.files?.map((file) => "[JP] " + file),
    }),
    undefined,
  );
});

test("whole edition rejects RAW path-prefixed files", () => {
  assert.equal(
    wholeMangaEdition(title, {
      ...master,
      files: master.files?.map((file) => "RAW/" + file),
    }),
    undefined,
  );
});

test("Manga file parser skips digital tag before volume marker", () => {
  const oshi: Title = {
    id: "manga:oshi-no-ko",
    name: "Oshi no Ko",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  assert.deepEqual(parseMangaFile(oshi, "Oshi no Ko (Digital) v01.cbz"), {
    kind: "volume",
    number: 1,
    canonical: "Oshi no Ko (Digital) v01.cbz",
  });
});

test("bracketed title release is accepted as English in selection", () => {
  const oshi: Title = {
    id: "manga:oshi-no-ko",
    name: "Oshi no Ko",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const hit: Hit = {
    provider: "nyaa",
    ref: "/view/9904",
    name: "[Oshi no Ko] v01 (2023) (Digital)",
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Yen Press",
    language: "en",
    files: ["[Oshi no Ko] v01 (2023) (Digital).cbz"],
  };
  const target: Target = {
    data: oshi,
    season: 1,
    units: [1],
    mangaCollection: true,
    editions: [
      {
        id: "oshi-v1",
        format: "volume",
        language: "en",
        quality: 80,
        volume: 1,
        start: 1,
        end: 10,
        released: "2024-01-01",
      },
    ],
  };
  const [verdict] = decide(target, [hit]);
  assert.notEqual(verdict.outcome, "reject");
  assert.ok(!verdict.reasons.includes("different title"));
  assert.deepEqual(verdict.units, [1]);
  const offer = bookOffer(target, hit, verdict);
  assert.ok(offer);
  assert.equal(offer.plan.volume?.number, 1);
  assert.equal(offer.plan.volume?.edition, "oshi-v1");
});

test("title It bare chapter remains offerable in English", () => {
  const title: Title = {
    id: "manga:it",
    name: "It",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/9907",
    name: "It 121 (2026) (Digital) (Rillant)",
    infoHash: "e".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: ["It 121 (2026) (Digital) (Rillant).cbz"],
    bytes: 1024,
  };
  const target: Target = { data: title, season: 1, units: [121] };
  assert.equal(wrongLanguage(release.name, title), false);
  const [verdict] = decide(target, [release]);
  assert.equal(verdict.outcome, "review");
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 121);
});

test("whole edition rejects extra language tags and paths", () => {
  const finished: Title = {
    id: "manga:whole-language",
    name: "Whole Ledger",
    year: 2023,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 3,
    volumeCount: 3,
    publication: { through: 3, finished: true, source: "test" },
  };
  const editionFiles = [1, 2, 3].map(
    (volume) =>
      `Whole Ledger Master Edition v0${volume} (2023) (Digital) (danke-Empire).cbz`,
  );
  for (const name of [
    "[SPA] Whole Ledger Master Edition v01-v03 (Complete)",
    "ESLATAM/Whole Ledger Master Edition v01-v03 (Complete)",
    "[日本語] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Japonesa] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Brazil] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Spain) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Spanisch] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ไทย] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Русский] Whole Ledger Master Edition v01-v03 (Complete)",
    "[हिन्दी] Whole Ledger Master Edition v01-v03 (Complete)",
    "[J\uFE0FP] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Non_English] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Francês] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Espanhol] Whole Ledger Master Edition v01-v03 (Complete)",
    "[LATAM] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Farsi] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Mandarin] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Cantonese] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Tiếng Việt] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Latino] Whole Ledger Master Edition v01-v03 (Complete)",
    "[VF] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Indo] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Version Japonaise] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Version Japonaise) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Latinoamérica] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Französisch] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Giapponese] Whole Ledger Master Edition v01-v03 (Complete)",
    "[VOSTFR] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Magyar] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Espagnol] Whole Ledger Master Edition v01-v03 (Complete)",
    "(Version Espagnole) Whole Ledger Master Edition v01-v03 (Complete)",
    "[Française] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Italienne] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Melayu] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Català] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ꜱᴘᴀɴɪꜱʜ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ɢᴇʀᴍᴀɴ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ᴘᴏʟɪꜱʜ] Whole Ledger Master Edition v01-v03 (Complete)",
    "Illustration Book/Whole Ledger Master Edition v01-v03 (Complete)",
    "[Čeština] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Română] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Srpski] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Lietuvių] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Tibetan] Whole Ledger Master Edition v01-v03 (Complete)",
    "[CHN] Whole Ledger Master Edition v01-v03 (Complete)",
    "[BRA] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ZHO] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Non–English] Whole Ledger Master Edition v01-v03 (Complete)",
    "Jp.Vol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Jp.v1/Whole Ledger Master Edition v01-v03 (Complete)",
    "JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "EsVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "JpV01/Whole Ledger Master Edition v01-v03 (Complete)",
    "EsTomo01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omake/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non_English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non–English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Variant/Whole Ledger Master Edition v01-v03 (Complete)",
    "Variants/Whole Ledger Master Edition v01-v03 (Complete)",
    "Tome 1/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omnibus/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScan/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScanlations/Whole Ledger Master Edition v01-v03 (Complete)",
    "EspanolScan/Whole Ledger Master Edition v01-v03 (Complete)",
    "FrenchScan/Whole Ledger Master Edition v01-v03 (Complete)",
    "Magyar/Whole Ledger Master Edition v01-v03 (Complete)",
    "FrTome01/Whole Ledger Master Edition v01-v03 (Complete)",
    "DeBand01/Whole Ledger Master Edition v01-v03 (Complete)",
    ".JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
  ]) {
    assert.equal(wrongLanguage(name, finished), true, name);
    assert.equal(
      wholeMangaEdition(finished, {
        provider: "nyaa",
        name,
        infoHash: "a".repeat(40),
        seeds: 5,
        language: "en",
        files: editionFiles,
      }),
      undefined,
      name,
    );
  }
  for (const prefix of [
    "Jp.Vol.01/",
    "JpVol.01/",
    "Non_English/",
    "Non–English/",
    "Variant/",
    "Variants/",
    "Tome 1/",
    "Omnibus/",
    "SpanishScan/",
    "SpanishScanlations/",
    "FrenchScan/",
    "Magyar/",
    "Illustration Book/",
    "FrTome01/",
    "DeBand01/",
    ".JpVol.01/",
  ]) {
    assert.equal(
      wholeMangaEdition(finished, {
        provider: "nyaa",
        name: "Whole Ledger Master Edition v01-v03 (Complete)",
        infoHash: "a".repeat(40),
        seeds: 5,
        language: "en",
        files: editionFiles.map((file) => prefix + file),
      }),
      undefined,
      prefix,
    );
  }
  const groupEdition = wholeMangaEdition(finished, {
    provider: "nyaa",
    name: "Whole Ledger Master Edition v01-v03 (Complete)",
    infoHash: "a".repeat(40),
    seeds: 5,
    language: "en",
    files: editionFiles.map((file) => "[danke-Empire] " + file),
  });
  assert.ok(groupEdition);
  assert.equal(groupEdition.volumes, 3);
  for (const marker of [
    "Art Book",
    "Art-Book",
    "Illustration Book",
    "Extras",
    "Special",
    "Special Edition",
    "SP",
    "Bonus",
    "Omake",
  ]) {
    assert.equal(
      wholeMangaEdition(finished, {
        provider: "nyaa",
        name: `Whole Ledger Master Edition v01-v03 (Complete) (${marker})`,
        infoHash: "a".repeat(40),
        seeds: 5,
        language: "en",
        files: editionFiles,
      }),
      undefined,
      marker,
    );
  }
  for (const suffix of [
    "(Bonus1)",
    "(SP1)",
    "(Parte Uno)",
    "(Split)",
  ]) {
    assert.equal(
      wholeMangaEdition(finished, {
        provider: "nyaa",
        name: "Whole Ledger Master Edition v01-v03 (Complete)",
        infoHash: "a".repeat(40),
        seeds: 5,
        language: "en",
        files: editionFiles.map((file) => file.replace("(Digital)", suffix)),
      }),
      undefined,
      suffix,
    );
  }
});

test("parenthesized part bonus and spin-off chapter files are rejected", () => {
  const manga: Title = {
    id: "manga:kagura-special",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  for (const suffix of [
    "(Part 1)",
    "(Part-1)",
    "(Bonus)",
    "(Spin-Off)",
    "(Spin Off)",
    "(Spin_Off)",
    "(Omake)",
    "(Omakes)",
    "(Side Story)",
    "(Side Stories)",
    "(Spin-Offs)",
    "(SP)",
    "(Art Book)",
    "(Pilot)",
    "(Book 1)",
    "(Book_1)",
    "(Omake_1)",
    "(SP_1)",
    "(Tome_1)",
    "(Art_Book_1)",
    "(Bonus1)",
    "(SP1)",
    "(Spin_Off1)",
    "(Parte Uno)",
    "(Split)",
    "(Volume One)",
    "(Prologue)",
  ]) {
    const file = `Kagurabachi 121 (2026) ${suffix}.cbz`;
    assert.equal(parseMangaFile(manga, file), undefined, file);
    assert.equal(fileChapter(manga, file), undefined, file);
    assert.equal(packChapters(manga, [file]).size, 0, file);
    const release = file.replace(/\.cbz$/, "");
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9908",
      name: release,
      infoHash: "c".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const target: Target = { data: manga, season: 1, units: [121] };
    const [verdict] = decide(target, [hit]);
    assert.equal(bookOffer(target, hit, verdict), undefined, file);
  }
});

test("fileChapter enforces matching year before chapter marker", () => {
  const currentYear = new Date().getFullYear();
  const otherYear = currentYear === 1999 ? 1998 : 1999;
  const title: Title = {
    id: "manga:kagura-year",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  for (const file of [
    `Kagurabachi ${otherYear} 121.cbz`,
    `Kagurabachi (${otherYear}) 121.cbz`,
  ]) {
    assert.equal(fileChapter(title, file), undefined, file);
    assert.equal(parseMangaFile(title, file), undefined, file);
    assert.equal(packChapters(title, [file]).size, 0, file);
  }
  for (const file of [
    "Kagurabachi 2023 121.cbz",
    `Kagurabachi ${currentYear} 121.cbz`,
  ]) {
    assert.equal(fileChapter(title, file), 121, file);
    const parsed = parseMangaFile(title, file);
    assert.equal(parsed?.kind, "chapter", file);
    assert.equal(parsed?.kind === "chapter" ? parsed.number : undefined, 121, file);
    assert.equal(packChapters(title, [file]).get(121)?.[0], file, file);
  }
  const packName = `Kagurabachi v08-09 + 120-122 (${currentYear}) (Digital) (Rillant)`;
  const target: Target = { data: title, season: 1, units: [121] };
  for (const [file, offered] of [
    [`Kagurabachi ${otherYear} 121.cbz`, false],
    [`Kagurabachi ${currentYear} 121.cbz`, true],
  ] as const) {
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9919",
      name: packName,
      infoHash: "9".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file, "Kagurabachi v09.cbz"],
      bytes: 2048,
    };
    const [verdict] = decide(target, [hit]);
    const offer = bookOffer(target, hit, verdict);
    assert.equal(!!offer, offered, file);
    if (offer) assert.equal(offer.unit, 121, file);
  }
});

test("mixed pack dash-separated scan-group chapter remains offerable", () => {
  const title: Title = {
    id: "manga:kagura-mixed-group",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const packName = "Kagurabachi v08-09 + 120-122 (2026) (Digital) (Rillant)";
  const file = "[TitanScans] Kagurabachi - Chapter 121 [English].cbz";
  const plainFile = "Kagurabachi - Chapter 121 [English].cbz";
  assert.equal(nyaaMixedPack(packName, title), true);
  assert.equal(fileChapter(title, file), 121);
  assert.equal(fileChapter(title, plainFile), 121);
  assert.equal(packChapters(title, [file]).get(121)?.[0], file);
  const hit: Hit = {
    provider: "nyaa",
    ref: "/view/9918",
    name: packName,
    infoHash: "1".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: [file, "Kagurabachi v09.cbz"],
    bytes: 2048,
  };
  const target: Target = { data: title, season: 1, units: [121] };
  const [verdict] = decide(target, [hit]);
  const offer = bookOffer(target, hit, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 121);
});

test("scan-group tagged chapter files remain offerable", () => {
  const title: Title = {
    id: "manga:kagura-group",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const file = "[Rillant] Kagurabachi 121 [English].cbz";
  assert.equal(wrongLanguage(file, title), false);
  assert.equal(fileChapter(title, file), 121);
  const parsed = parseMangaFile(title, file);
  assert.equal(parsed?.kind, "chapter");
  assert.equal(parsed?.kind === "chapter" ? parsed.number : undefined, 121);
  assert.equal(packChapters(title, [file]).get(121)?.[0], file);
  const hit: Hit = {
    provider: "nyaa",
    ref: "/view/9917",
    name: "[Rillant] Kagurabachi 121 [English]",
    infoHash: "2".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: [file],
    bytes: 1024,
  };
  const target: Target = { data: title, season: 1, units: [121] };
  const [verdict] = decide(target, [hit]);
  const offer = bookOffer(target, hit, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 121);
});

test("English subtitle Straw Hat and Next of Kin remain offerable", () => {
  const title: Title = {
    id: "manga:one-piece",
    name: "One Piece",
    year: 1997,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: title, season: 1, units: [1130] };
  for (const releaseName of [
    "One Piece 1130 (2026) - The Sun - Straw Hat",
    "One Piece 1130 (2026) - Next of Kin",
  ]) {
    const file = releaseName + ".cbz";
    assert.equal(wrongLanguage(file, title), false, file);
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9916",
      name: releaseName,
      infoHash: "3".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const [verdict] = decide(target, [hit]);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, releaseName);
    assert.equal(offer.unit, 1130, releaseName);
  }
});

test("bracketed chapter range mixed volumes detect and offer exact chapter", () => {
  const manga: Title = {
    id: "manga:kagura-bracket-mixed",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  for (const name of [
    "Kagurabachi v01-v03 [Ch 121-130] (2026)",
    "Kagurabachi v01-v03 (Ch. 121-130) (2026)",
    "Kagurabachi v01-v03 [Ch #121-130] (2026)",
    "Kagurabachi v01-v03 [Chap. 121-130] (2026)",
    "Kagurabachi v01-v03 [Chaps. 121-130] (2026)",
  ]) {
    assert.equal(nyaaMixedPack(name, manga), true, name);
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9915",
      name,
      infoHash: "4".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: ["Kagurabachi c121.cbz", "Kagurabachi c122.cbz"],
      bytes: 2048,
    };
    const target: Target = { data: manga, season: 1, units: [121] };
    const [verdict] = decide(target, [hit]);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, name);
    assert.equal(offer.unit, 121, name);
  }
});

test("combined and decimal chapter markers never offer an exact chapter", () => {
  const manga: Title = {
    id: "manga:kagura-combined",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: manga, season: 1, units: [120] };
  for (const file of [
    "Kagurabachi c120+121.cbz",
    "Kagurabachi c120.5.cbz",
    "Kagurabachi c120 - 121.cbz",
  ]) {
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9914",
      name: file.replace(/\.cbz$/, ""),
      infoHash: "5".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const [verdict] = decide(target, [hit]);
    assert.equal(bookOffer(target, hit, verdict), undefined, file);
  }
});

test("dash special and partial chapter tails are rejected", () => {
  const manga: Title = {
    id: "manga:kagura-dash-special",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: manga, season: 1, units: [121] };
  for (const suffix of [
    "Part 2",
    "Part 2 of 2",
    "Part 2 (Final)",
    "Part 2 (Finale)",
    "Part 2 - The Sun",
    "Part 2 of 2 - The Sun",
    "Part One",
    "Volume One",
    "Volume One - The Sun",
    "Final Part",
    "Bonus Chapter",
    "Bonus Chapter - The Sun",
    "Omake - The Sun",
    "Gaiden - The Sun",
    "Illustration Book",
    "Prologue Chapter",
    "Official Art Works",
    "Jump Festa Special",
    "Split",
    "Pilot",
    "Special",
    "Artwork",
    "Character Book",
    "Picture Book",
    "Extras Collection",
    "Artbook Collection",
    "The Sun - Artbook Deluxe",
    "The Sun - Art Book",
    "Side Story - The Sun",
    "Omake",
    "Split",
    "Bonus",
  ]) {
    const file = `Kagurabachi 121 (2026) - ${suffix}.cbz`;
    assert.equal(parseMangaFile(manga, file), undefined, file);
    assert.equal(fileChapter(manga, file), undefined, file);
    assert.equal(packChapters(manga, [file]).size, 0, file);
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9913",
      name: file.replace(/\.cbz$/, ""),
      infoHash: "6".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const [verdict] = decide(target, [hit]);
    assert.equal(bookOffer(target, hit, verdict), undefined, file);
  }
});

test("single-file Nyaa path language gate blocks non-English offers", () => {
  const title: Title = {
    id: "manga:kagura-path",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: title, season: 1, units: [121] };
  for (const file of [
    "Jp-Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp v1/Kagurabachi 121 (2026) (Digital).cbz",
    "Es vol 1/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp.Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp.v1/Kagurabachi 121 (2026) (Digital).cbz",
    "Es.Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Es.v1/Kagurabachi 121 (2026) (Digital).cbz",
    "JpVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "EsVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "JpV01/Kagurabachi 121 (2026) (Digital).cbz",
    "EsTomo01/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi_c121_Spanish.cbz",
    "Espanol_LATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Español_Scan/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi c121 (2026) [Spanish_Scan].cbz",
    "Omake/Kagurabachi 121 (2026) (Digital).cbz",
    "Variant/Kagurabachi 121 (2026) (Digital).cbz",
    "Variants/Kagurabachi 121 (2026) (Digital).cbz",
    "Tome 1/Kagurabachi 121 (2026) (Digital).cbz",
    "Omnibus/Kagurabachi 121 (2026) (Digital).cbz",
    "SpanishScan/Kagurabachi 121 (2026) (Digital).cbz",
    "EspanolScan/Kagurabachi 121 (2026) (Digital).cbz",
    "FrenchScan/Kagurabachi 121 (2026) (Digital).cbz",
    "Non_English/Kagurabachi 121 (2026) (Digital).cbz",
    "FrTome01/Kagurabachi 121 (2026) (Digital).cbz",
    "DeBand01/Kagurabachi 121 (2026) (Digital).cbz",
    ".JpVol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) Non_English.cbz",
    "Kagurabachi 121 (2026) - Spanish.cbz",
    "Kagurabachi 121 (2026) - Español Scan.cbz",
    "Kagurabachi 121 (2026) - Non_English.cbz",
    "Kagurabachi 121 (2026): Non_English.cbz",
    "Kagurabachi 121 (2026) -_ Non_English.cbz",
    "Kagurabachi 121 (2026) - Non-English.cbz",
    "Kagurabachi 121 (2026) - Multi_Language.cbz",
    "Kagurabachi 121 (2026): Multi Language.cbz",
    "Kagurabachi 121 (2026) - Spanish by Rillant.cbz",
    "Kagurabachi 121 (2026) - Español by Rillant.cbz",
    "Kagurabachi 121 (2026) - By Rillant Spanish.cbz",
    "Kagurabachi 121 (2026) - Translated by Rillant Spanish.cbz",
    "Kagurabachi 121 (2026) - Spanish The Sun.cbz",
    "Kagurabachi 121 (2026) - Spanish v2.cbz",
    "Kagurabachi 121 (2026) - Spanish HQ.cbz",
    "Kagurabachi 121 (2026): Spanish v2.cbz",
    "Kagurabachi 121 (2026) - The Sun - Spanish.cbz",
    "Kagurabachi 121 (2026) - The Sun Spanish.cbz",
    "Kagurabachi 121 (2026) - Scan by Spanish Team.cbz",
    "Kagurabachi 121 (2026) - The Sun - es.cbz",
    "Kagurabachi 121 (2026) - The Sun - fr.cbz",
    "Kagurabachi 121 (2026) - The Sun - jp.cbz",
    "Kagurabachi 121 (2026) - The Sun - de.cbz",
    "Kagurabachi 121 (2026) - The Sun - spa.cbz",
    "Kagurabachi 121 (2026) - The Sun - es HD.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p BluRay.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTV.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTVRip.cbz",
    "Kagurabachi 121 (2026) - The Sun - es DDP5.1 TrueHD Atmos AV1.cbz",
    "Kagurabachi 121 (2026) - The Sun - pt 1080p.cbz",
    "Kagurabachi 121 (2026) - it 1080p.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 1080p Blu-Ray.cbz",
    "Kagurabachi 121 (2026) - The Sun - fr 1080p x264.cbz",
    "Kagurabachi 121 (2026) - The Sun - es 720p WEB-DL.cbz",
    "Kagurabachi 121 (2026) - The Sun - afr.cbz",
    "Kagurabachi 121 (2026) - The Sun - amh.cbz",
    "Kagurabachi 121 (2026) - The Sun - zul.cbz",
    "Kagurabachi 121 (2026) - The Sun - xho.cbz",
    "Kagurabachi 121 (2026) - The Sun - yid.cbz",
    "Kagurabachi 121 (2026) - The Sun - ltz.cbz",
    "Kagurabachi 121 (2026) - The Sun - swa.cbz",
    "Kagurabachi 121 (2026) - The Sun - Chichewa.cbz",
    "Kagurabachi 121 (2026) - The Sun - Oromo.cbz",
    "Kagurabachi 121 (2026) - The Sun - es-419.cbz",
    "Kagurabachi 121 (2026) - Nail Polish - es-419.cbz",
    "Kagurabachi 121 (2026) - Made in Japan - es HD.cbz",
    "Kagurabachi 121 (2026) - The Sun in Spanish.cbz",
    "Kagurabachi 121 (2026) - Spanish Rillant.cbz",
    "Kagurabachi 121 (2026) - French Danke.cbz",
    "Kagurabachi 121 (2026) – Non–English.cbz",
    "Kagurabachi 121 (2026) Non–English.cbz",
    "Kagurabachi 121 (2026) Non—English.cbz",
    "Kagurabachi 121 (2026) [Latino].cbz",
    "Kagurabachi 121 (2026) [VF].cbz",
    "Kagurabachi 121 (2026) [Indo].cbz",
    "Kagurabachi 121 (2026) [afr].cbz",
    "Kagurabachi 121 (2026) [Chichewa].cbz",
    "Kagurabachi 121 (2026) [Oromo].cbz",
    "Kagurabachi 121 (2026) [Version Japonaise].cbz",
    "Kagurabachi 121 (2026) [Latinoamérica].cbz",
    "Kagurabachi 121 (2026) [Französisch].cbz",
    "Kagurabachi 121 (2026) [Giapponese].cbz",
    "Kagurabachi 121 (2026) [Japanisch].cbz",
    "Kagurabachi 121 (2026) [Chinesisch].cbz",
    "Kagurabachi 121 (2026) [Russisch].cbz",
    "Kagurabachi 121 (2026) [Polnisch].cbz",
    "Kagurabachi 121 (2026) [Türkisch].cbz",
    "Kagurabachi 121 (2026) [Version Russe].cbz",
    "Kagurabachi 121 (2026) [Version Chinoise].cbz",
    "Kagurabachi 121 (2026) [Version Coréen].cbz",
    "Kagurabachi 121 (2026) [Version Vietnamien].cbz",
    "Kagurabachi 121 (2026) [Version Turc].cbz",
    "Kagurabachi 121 (2026) [Version Polonais].cbz",
    "Kagurabachi 121 (2026) [VOSTFR].cbz",
    "Kagurabachi 121 (2026) [Magyar].cbz",
    "Kagurabachi 121 (2026) [Espagnol].cbz",
    "Kagurabachi 121 (2026) (Version Espagnole).cbz",
    "Kagurabachi 121 (2026) [Française].cbz",
    "Kagurabachi 121 (2026) [Italienne].cbz",
    "Kagurabachi 121 (2026) [Melayu].cbz",
    "Kagurabachi 121 (2026) [Català].cbz",
    "Kagurabachi 121 (2026) [ꜱᴘᴀɴɪꜱʜ].cbz",
    "Kagurabachi 121 (2026) [ɢᴇʀᴍᴀɴ].cbz",
    "Kagurabachi 121 (2026) [ᴘᴏʟɪꜱʜ].cbz",
    "Illustration Book/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [Čeština].cbz",
    "Kagurabachi 121 (2026) [Română].cbz",
    "Kagurabachi 121 (2026) [Srpski].cbz",
    "Kagurabachi 121 (2026) [Lietuvių].cbz",
    "Magyar/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [Tibetan].cbz",
    "Kagurabachi 121 (2026) [CHN].cbz",
    "Kagurabachi 121 (2026) [BRA].cbz",
    "Kagurabachi 121 (2026) [ZHO].cbz",
    "SpanishScanlations/Kagurabachi 121 (2026) (Digital).cbz",
    "Non–English/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [Farsi].cbz",
    "Kagurabachi 121 (2026) [Mandarin].cbz",
    "Kagurabachi 121 (2026) [Cantonese].cbz",
    "Kagurabachi 121 (2026) [Tiếng Việt].cbz",
    "Kagurabachi 121 (2026) [Non_English].cbz",
    "Kagurabachi 121 (2026) [Francês].cbz",
    "Kagurabachi 121 (2026) [Espanhol].cbz",
    "Kagurabachi 121 (2026) [Alemão].cbz",
    "Kagurabachi 121 (2026) [LATAM].cbz",
    "Kagurabachi 121 (2026) (Malayalam).cbz",
    "Kagurabachi 121 (2026) (Kannada).cbz",
    "Kagurabachi 121 (2026) (Marathi).cbz",
    "Kagurabachi 121 (2026) (Punjabi).cbz",
    "Kagurabachi 121 (2026) (Gujarati).cbz",
    "Kagurabachi 121 (2026) FRA.cbz",
    "Kagurabachi 121 (2026) [AR].cbz",
    "Kagurabachi 121 (2026) (Digital) (Japonês).cbz",
    "Kagurabachi 121 (2026) (Japonesa).cbz",
    "Kagurabachi 121 (2026) (Digital) [ไทย].cbz",
    "Kagurabachi 121 (2026) (Digital) [Русский].cbz",
    "Kagurabachi 121 (2026) (Digital) [हिन्दी].cbz",
    "Kagurabachi 121 (2026) [TH].cbz",
    "Kagurabachi 121 (2026) [VI].cbz",
    "Kagurabachi 121 (2026) [PL].cbz",
    "Kagurabachi 121 (2026) [NL].cbz",
    "Kagurabachi 121 (2026) [Brazil].cbz",
    "Kagurabachi 121 (2026) (Spain).cbz",
    "Kagurabachi 121 (2026) [Spanisch].cbz",
    "Kagurabachi 121 (2026) (Digital) [J\uFE0FP].cbz",
    "Thai/Kagurabachi 121 (2026) (Digital).cbz",
    "France/Kagurabachi 121 (2026) (Digital).cbz",
    "Русский/Kagurabachi 121 (2026) (Digital).cbz",
  ]) {
    assert.equal(wrongLanguage(file, title), true, file);
    const release: Hit = {
      provider: "nyaa",
      ref: "/view/9906",
      name: "Kagurabachi 121 (2026) (Digital)",
      infoHash: "d".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const [verdict] = decide(target, [release]);
    assert.equal(bookOffer(target, release, verdict), undefined, file);
  }
});

test("non-Latin title alias files still fail the script gate", () => {
  const aliased: Title = {
    id: "manga:kagura-alias",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: ["カグラバチ"],
  };
  for (const file of [
    "カグラバチ 121 (2026) (Digital).cbz",
    "カグラバチ 121.cbz",
  ]) {
    assert.equal(wrongLanguage(file, aliased), true, file);
    assert.equal(parseMangaFile(aliased, file), undefined, file);
    assert.equal(fileChapter(aliased, file), undefined, file);
  }
  const hit: Hit = {
    provider: "nyaa",
    ref: "/view/9910",
    name: "カグラバチ 121 (2026) (Digital)",
    infoHash: "9".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: ["カグラバチ 121 (2026) (Digital).cbz"],
    bytes: 1024,
  };
  const [verdict] = decide({ data: aliased, season: 1, units: [121] }, [hit]);
  assert.equal(
    bookOffer({ data: aliased, season: 1, units: [121] }, hit, verdict),
    undefined,
  );
});

test("English region tags and dash subtitles remain offerable", () => {
  const title: Title = {
    id: "manga:kagura-english",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const target: Target = { data: title, season: 1, units: [121] };
  for (const file of [
    "Kagurabachi 121 (2026) [UK].cbz",
    "Kagurabachi 121 (2026) EN-UK.cbz",
    "UK/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) (Digital) - The Sun.cbz",
    "Kagurabachi 121 (2026) (Digital) - Nail Polish.cbz",
    "Kagurabachi 121 (2026) (Digital) - Cat and Mouse.cbz",
    "Kagurabachi 121 (2026) - Under the Sun.cbz",
    "Kagurabachi 121 (2026) - The Ice Queen.cbz",
    "Kagurabachi 121 (2026) - May Showers.cbz",
    "Kagurabachi 121 (2026) - Part of Me.cbz",
    "Kagurabachi 121 (2026) - Book of Days.cbz",
    "Kagurabachi 121 (2026) - Special Delivery.cbz",
    "Kagurabachi 121 (2026) - Pilot Light.cbz",
    "Kagurabachi 121 (2026) - Extra Credit.cbz",
    "Kagurabachi 121 (2026) (Digital) - The Book of Vengeance.cbz",
    "Kagurabachi 121 (2026) (Digital) - Special Delivery.cbz",
    "Kagurabachi 121 (2026) (Digital) - Part of Me.cbz",
    "Kagurabachi 121 (2026) (Digital) - Pilot Light.cbz",
    "Kagurabachi 121 (2026) (Digital) - Extra Credit.cbz",
    "Kagurabachi 121 (2026) - Raw Deal.cbz",
    "Kagurabachi 121 (2026) - French Toast.cbz",
    "Kagurabachi 121 (2026) - Turkey Shoot.cbz",
    "Kagurabachi 121 (2026) - The Turkey Shoot.cbz",
    "Kagurabachi 121 (2026) - Made in Japan.cbz",
    "Kagurabachi 121 (2026) - The French Dispatch.cbz",
    "Kagurabachi 121 (2026) - My French Toast.cbz",
    "Kagurabachi 121 (2026) - The Spanish Princess.cbz",
    "Kagurabachi 121 (2026) - Split Second.cbz",
    "Kagurabachi 121 (2026) - Special One.cbz",
    "Kagurabachi 121 (2026) - Pilot One.cbz",
    "Kagurabachi 121 (2026) - The Sun - ice.cbz",
    "Kagurabachi 121 (2026) - The Sun - ice 1080p.cbz",
    "Kagurabachi 121 (2026) - The Sun - sun.cbz",
    "Kagurabachi 121 (2026) - The Sun - Fin.cbz",
    "Kagurabachi 121 (2026) - The Sun - Pan.cbz",
    "Kagurabachi 121 (2026) - The Sun - Arm.cbz",
    "Kagurabachi 121 (2026) - The Sun - Lit.cbz",
    "Kagurabachi 121 (2026) - The Sun - Per.cbz",
    "Kagurabachi 121 (2026) - The Sun - Nor.cbz",
    "Kagurabachi 121 (2026) - Nail Polish.cbz",
    "Kagurabachi 121 (2026) - Nail Polish (Digital) v2.cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) v2.cbz",
    "[Rillant] Kagurabachi 121 [English] v2.cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) (v2).cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) [v2].cbz",
    "Kagurabachi 121 (2026) v2.cbz",
    "Kagurabachi - Chap. 121 [English].cbz",
    "Kagurabachi_121_(2026)_-_The_Sun.cbz",
    "Kagurabachi_121_(2026)_-_Nail_Polish.cbz",
    "Kagurabachi 121 (2026) -The Sun.cbz",
    "KAGURABACHI 121 (2026) - IT ENDS HERE.cbz",
    "KAGURABACHI 121 (2026) - NO WAY BACK.cbz",
    "KAGURABACHI 121 (2026) - TO THE TOP.cbz",
    "KAGURABACHI 121 (2026) - AS IT WAS.cbz",
  ]) {
    assert.equal(wrongLanguage(file, title), false, file);
    const release = (file.split("/").at(-1) ?? file).replace(/\.cbz$/, "");
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9911",
      name: release,
      infoHash: "8".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const [verdict] = decide(target, [hit]);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, file);
    assert.equal(offer.unit, 121, file);
  }
});

test("colon subtitles remain accepted by the language gate", () => {
  const title: Title = {
    id: "manga:kagura-colon",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  for (const release of [
    "Kagurabachi 121 (2026): The Sun",
    "Kagurabachi 121 (2026): No Way Back",
    "Kagurabachi 121 (2026): Nail Polish",
    "Kagurabachi 121 (2026) (Digital): Nail Polish",
  ]) {
    assert.equal(wrongLanguage(release, title), false, release);
    assert.equal(wrongLanguage(release + ".cbz", title), false, release);
  }
});

test("group tag before title It remains offerable in English", () => {
  const title: Title = {
    id: "manga:it",
    name: "It",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/9912",
    name: "[Rillant] It 121 (2026) (Digital)",
    infoHash: "7".repeat(40),
    seeds: 5,
    issuer: "Rillant",
    language: "en",
    files: ["[Rillant] It 121 (2026) (Digital).cbz"],
    bytes: 1024,
  };
  const target: Target = { data: title, season: 1, units: [121] };
  assert.equal(wrongLanguage(release.name, title), false);
  const [verdict] = decide(target, [release]);
  assert.equal(verdict.outcome, "review");
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 121);
});

test("title subtitle It words remain offerable in English", () => {
  for (const [releaseName, titleName] of [
    ["Oshi no Ko 121 (2026) - It Ends Here", "Oshi no Ko"],
    ["Raw Hero 121 (2026) - It Ends Here", "Raw Hero"],
  ] as const) {
    const title: Title = {
      id: "manga:" + titleName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: titleName,
      year: 2023,
      kind: "manga",
      aliases: [],
    };
    const file = releaseName + ".cbz";
    assert.equal(wrongLanguage(file, title), false, file);
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9909",
      name: releaseName,
      infoHash: "f".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [file],
      bytes: 1024,
    };
    const target: Target = { data: title, season: 1, units: [121] };
    const [verdict] = decide(target, [hit]);
    assert.equal(verdict.outcome, "review", releaseName);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, releaseName);
    assert.equal(offer.unit, 121, releaseName);
  }
});

test("bracket-wrapped title chapter releases remain offerable in English", () => {
  for (const [releaseName, titleName] of [
    ["Oshi no Ko Chapter 121", "Oshi no Ko"],
    ["Raw Hero 121", "Raw Hero"],
    ["It Seems the Hero Is Dead Ch. 121", "It Seems the Hero Is Dead"],
  ] as const) {
    const title: Title = {
      id: "manga:" + titleName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name: titleName,
      year: 2023,
      kind: "manga",
      aliases: [],
    };
    const fullName = `[${releaseName}] (2023) (Digital) (Rillant)`;
    const hit: Hit = {
      provider: "nyaa",
      ref: "/view/9905",
      name: fullName,
      infoHash: "b".repeat(40),
      seeds: 5,
      issuer: "Rillant",
      language: "en",
      files: [fullName + ".cbz"],
      bytes: 1024,
    };
    const target: Target = { data: title, season: 1, units: [121] };
    const [verdict] = decide(target, [hit]);
    assert.equal(verdict.outcome, "review", releaseName);
    const offer = bookOffer(target, hit, verdict);
    assert.ok(offer, releaseName);
    assert.equal(offer.unit, 121, releaseName);
  }
});

test("whole edition accepts It Seems title-particle release", () => {
  const title: Title = {
    id: "manga:it-seems",
    name: "It Seems the Hero Is Dead",
    year: 2023,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 3,
    volumeCount: 3,
    publication: { through: 3, finished: true, source: "test" },
  };
  const files = [1, 2, 3].map(
    (volume) => `It Seems the Hero Is Dead v0${volume} (2023) (Digital) (Yen Press).cbz`,
  );
  const edition = wholeMangaEdition(title, {
    provider: "nyaa",
    name: "It Seems the Hero Is Dead Complete Edition v01-v03 (Complete)",
    infoHash: "d".repeat(40),
    seeds: 5,
    language: "en",
    files,
  });
  assert.ok(edition);
  assert.equal(edition.volumes, 3);
});

test("whole edition accepts Raw Hero edition tags while rejecting raw group names", () => {
  const rawHero: Title = {
    id: "manga:raw-hero",
    name: "Raw Hero",
    year: 2023,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 3,
    volumeCount: 3,
    publication: { through: 3, finished: true, source: "test" },
  };
  const releaseFiles = [1, 2, 3].map(
    (volume) =>
      `Raw Hero [Full] v0${volume} (2023) (Digital) (Yen Press).cbz`,
  );
  for (const name of [
    "Raw Hero [Full] v01-v03 (Complete)",
    "Raw Hero Complete Edition v01-v03 (Complete)",
  ]) {
    const edition = wholeMangaEdition(rawHero, {
      provider: "nyaa",
      name,
      infoHash: "f".repeat(40),
      seeds: 5,
      language: "en",
      files: releaseFiles,
    });
    assert.ok(edition, name);
    assert.equal(edition.volumes, 3);
  }
  assert.equal(
    wholeMangaEdition(rawHero, {
      provider: "nyaa",
      name: "Raw Rillant v01-v03 (Complete)",
      infoHash: "e".repeat(40),
      seeds: 5,
      language: "en",
      files: releaseFiles,
    }),
    undefined,
  );
});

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

test("manga listing claims read mixed names, bare chapter ranges and compilations; audiobooks and light novels are not manga", () => {
  const listing = (name: string) => ({ name, provider: "nyaa", id: name, language: "English" });
  const sakamoto = extractMangaClaims(
    listing("Sakamoto Days v01-21 + 191-251 (2022-2026) (Digital) (1r0n)"),
  );
  assert.equal(sakamoto.claimedSeries, "Sakamoto Days");
  assert.deepEqual(sakamoto.volumeRanges, [{ first: 1, last: 21 }]);
  assert.deepEqual(sakamoto.chapterRanges, [{ first: 191, last: 251 }]);
  assert.ok(sakamoto.claimedUnits.includes(191) && sakamoto.claimedUnits.includes(251));
  assert.ok(!sakamoto.claimedUnits.includes(1));
  const kagura = extractMangaClaims(
    listing("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)"),
  );
  assert.equal(kagura.claimedSeries, "Kagurabachi");
  assert.deepEqual(kagura.volumeRanges, [{ first: 1, last: 7 }]);
  assert.deepEqual(kagura.chapterRanges, [{ first: 66, last: 120 }]);
  assert.deepEqual(kagura.claimedUnits, Array.from({ length: 55 }, (_, index) => index + 66));
  const blue = extractMangaClaims(listing("Blue Period 062-067 (2023-2024) (Digital) (Rillant)"));
  assert.equal(blue.claimedSeries, "Blue Period");
  assert.equal(blue.volume, false);
  assert.deepEqual(blue.chapterRanges, [{ first: 62, last: 67 }]);
  assert.deepEqual(blue.claimedUnits, [62, 63, 64, 65, 66, 67]);
  const bare = extractMangaClaims(listing("Coverage Ledger 001-051 (2024) (Digital) (Oak)"));
  assert.equal(bare.volume, false);
  assert.deepEqual(bare.chapterRanges, [{ first: 1, last: 51 }]);
  assert.equal(bare.claimedUnits.length, 51);
  const compilation = extractMangaClaims(
    listing(
      "The After-School Bullying Trial is Now in Session! 001-025 as v01-05 (Digital-Compilation) (Oak) [Complete]",
    ),
  );
  assert.deepEqual(compilation.chapterRanges, [{ first: 1, last: 25 }]);
  assert.deepEqual(compilation.volumeRanges, [{ first: 1, last: 5 }]);
  assert.equal(compilation.claimedUnits.length, 25);
  for (const nonComic of [
    "Monster v01-07 [Audiobook] [Seven Seas Siren]",
    "Monster v01 [Light Novel]",
    "Monster (Novel) v01",
  ]) {
    assert.equal(parseMangaRelease(title, nonComic), undefined, nonComic);
    assert.equal(
      parseMangaFile(title, nonComic.replace(" ", " v01 ").replace(" v01  v01", " v01") + ".cbz"),
      undefined,
      nonComic,
    );
    assert.equal(rankMangaListing(listing(nonComic)).disposition, "reject", nonComic);
    const [verdict] = decide({ ...target, data: { ...title, name: "Monster", aliases: [] } }, [
      {
        provider: "nyaa",
        ref: "/view/" + nonComic.length,
        name: nonComic,
        infoHash: "1".repeat(40),
        seeds: 50,
        language: "en",
        files: [`Monster v01 (2020) (Digital) (Oak).cbz (10.0 MiB)`],
      },
    ]);
    assert.equal(verdict.outcome, "reject", nonComic);
  }
});

test("partial stated ranges need independent support and MangaBaka final_volume fills the catalogue count", () => {
  const partialSeries: Title = {
    id: "manga:partial-range-ledger",
    name: "Partial Range Ledger",
    year: 2018,
    kind: "manga",
    aliases: [],
    finished: true,
    status: "finished",
    released: 27,
    publication: { through: 27, finished: true, source: "test" },
  };
  const units = Array.from({ length: 27 }, (_, index) => index + 1);
  const ledgerTarget: Target = {
    data: partialSeries,
    season: 1,
    units,
    mangaCollection: true,
  };
  const partialFiles = Array.from(
    { length: 20 },
    (_, index) =>
      `Partial Range Ledger v${String(index + 1).padStart(2, "0")} (2018) (Digital) (Oak).cbz (100.0 MiB)`,
  );
  const partialHit = (hash: string): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name: "Partial Range Ledger v01-20 (2018-2022) (Digital) (Oak)",
    infoHash: hash.repeat(40),
    seeds: 90,
    language: "en",
    files: partialFiles,
  });
  const looseSibling: Hit = {
    provider: "nyaa",
    ref: "/view/loose",
    name: "Partial Range Ledger v01-20 + 187-230 (2022-2026) (Digital) (LuCaZ)",
    infoHash: "7".repeat(40),
    seeds: 4,
    language: "en",
  };
  const [blockedLoose] = decide(ledgerTarget, [partialHit("1"), looseSibling]);
  assert.equal(blockedLoose.wholeEdition, undefined);
  assert.equal(
    bookOffer(ledgerTarget, partialHit("1"), bookDecision(ledgerTarget, blockedLoose)),
    undefined,
  );
  const higherSibling: Hit = {
    provider: "nyaa",
    ref: "/view/higher",
    name: "Partial Range Ledger v01-27 (2018-2024) (Digital) (Oak)",
    infoHash: "8".repeat(40),
    seeds: 4,
    language: "en",
  };
  const [blockedHigher] = decide(ledgerTarget, [partialHit("1"), higherSibling]);
  assert.equal(blockedHigher.wholeEdition, undefined);
  const catalogueTarget: Target = {
    ...ledgerTarget,
    data: { ...partialSeries, volumeCount: 27 },
  };
  const [blockedCatalogue] = decide(catalogueTarget, [partialHit("1")]);
  assert.equal(blockedCatalogue.wholeEdition, undefined);
  const sixMaster = {
    provider: "nyaa",
    ref: "/view/master6",
    name: "Partial Range Ledger Master Edition (2018-2022) (Digital) (Oak)",
    infoHash: "9".repeat(40),
    seeds: 90,
    language: "en",
    files: partialFiles.slice(0, 6),
  } satisfies Hit;
  const catalogueTenTarget: Target = {
    ...ledgerTarget,
    data: { ...partialSeries, volumeCount: 10 },
  };
  const [masterSix] = decide(catalogueTenTarget, [sixMaster]);
  assert.equal(masterSix.wholeEdition?.volumes, 6);
  assert.equal(masterSix.wholeEdition?.label, "Master Edition");
  const parsed = parseMangaResults("BLAME!", {
    data: [
      {
        id: 12030,
        type: "manga",
        status: "completed",
        final_volume: 10,
        total_chapters: 66,
        published: { start_date: "1997-01-25" },
        titles: [{ title: "BLAME!", language: "en", is_primary: true }],
      },
    ],
  });
  assert.equal(parsed[0]?.volumeCount, 10);
});

test("owned units prevent whole-edition replacement and missing chapters remain selectable", () => {
  const ownedSeries: Title = {
    id: "manga:owned-ledger",
    name: "Owned Ledger",
    year: 2024,
    kind: "manga",
    aliases: [],
    finished: true,
    status: "finished",
    released: 10,
    publication: { through: 10, finished: true, source: "test" },
  };
  const ownedTarget: Target = {
    data: ownedSeries,
    season: 1,
    units: [2, 3, 4, 5, 6, 7, 8, 9, 10],
    requested: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    availableUnits: [1],
    mangaCollection: true,
  };
  const wholeHit: Hit = {
    provider: "nyaa",
    ref: "/view/owned-whole",
    name: "Owned Ledger Master Edition (2024-2025) (Digital) (Oak)",
    infoHash: "2".repeat(40),
    seeds: 100,
    language: "en",
    files: Array.from(
      { length: 3 },
      (_, index) =>
        `Owned Ledger Master Edition v${String(index + 1).padStart(2, "0")} (2024) (Digital) (Oak).cbz (100.0 MiB)`,
    ),
  };
  const [wholeVerdict] = decide(ownedTarget, [wholeHit]);
  assert.equal(wholeVerdict.wholeEdition, undefined);
  assert.equal(bookOffer(ownedTarget, wholeHit, bookDecision(ownedTarget, wholeVerdict)), undefined);
  const chapters: Hit = {
    provider: "nyaa",
    ref: "/view/owned-chapters",
    name: "Owned Ledger c002-010 (2024) (Digital) (Oak)",
    infoHash: "3".repeat(40),
    seeds: 30,
    language: "en",
    files: Array.from(
      { length: 9 },
      (_, index) =>
        `Owned Ledger c${String(index + 2).padStart(3, "0")}.cbz (10.0 MiB)`,
    ),
  };
  const [chapterVerdict] = decide(ownedTarget, [chapters]);
  const chapterOffer = bookOffer(ownedTarget, chapters, bookDecision(ownedTarget, chapterVerdict));
  assert.ok(chapterOffer);
  assert.ok((chapterOffer.plan.coverage ?? []).every((unit) => unit >= 2));
  assert.ok(!(chapterOffer.plan.coverage ?? []).includes(1));
});

test("title words such as Academy, Magazine, Perfect, Master, Library and Novel are removed before edition checks", () => {
  const series = (name: string): Title => ({
    id: "manga:title-word-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name,
    year: 2020,
    kind: "manga",
    aliases: [],
    finished: true,
    status: "finished",
    released: 6,
    publication: { through: 6, finished: true, source: "test" },
  });
  const makeHit = (name: string, releaseName: string, hash: string): Hit => ({
    provider: "nyaa",
    ref: "/view/" + hash,
    name: releaseName,
    infoHash: hash.repeat(40),
    seeds: 50,
    language: "en",
    files: Array.from(
      { length: 3 },
      (_, index) =>
        `${name} v${String(index + 1).padStart(2, "0")} (2020) (Digital) (Oak).cbz (10.0 MiB)`,
    ),
  });
  const cases: Array<[Title, string, string]> = [
    [series("Academy"), "Academy Master Edition (2020-2021) (Digital) (Oak)", "Master Edition"],
    [series("Magazine"), "Magazine v01-03 (2020-2021) [Complete] (Digital) (Oak)", "Complete Edition"],
    [series("Perfect Master Library"), "Perfect Master Library Master Edition (2020-2021) (Digital) (Oak)", "Master Edition"],
    [series("Novel"), "Novel (Tokyopop ver.) [Full]", "Tokyopop Edition"],
  ];
  for (const [title, releaseName, label] of cases) {
    const hit = makeHit(title.name, releaseName, "4");
    const [verdict] = decide({ data: title, season: 1, units: [1, 2, 3, 4, 5, 6], mangaCollection: true }, [hit]);
    assert.ok(verdict.wholeEdition, title.name + ": " + verdict.reasons.join("; "));
    assert.equal(verdict.wholeEdition?.label, label, title.name);
    const decision = bookDecision({ data: title, season: 1, units: [1, 2, 3, 4, 5, 6], mangaCollection: true }, verdict);
    assert.ok(bookOffer({ data: title, season: 1, units: [1, 2, 3, 4, 5, 6], mangaCollection: true }, hit, decision), title.name);
  }
  const blameAcademy = makeHit(
    "BLAME!",
    "BLAME! Academy and So On (2017) (Digital) (danke-Empire)",
    "5",
  );
  assert.equal(wholeMangaEdition(title, blameAcademy), undefined);
});

test("chapter listings never block a volume edition; only mixed continuation packs do", () => {
  const finished: Title = {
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
  const chapterPack: Hit = {
    provider: "nyaa",
    ref: "/view/chapters",
    name: "BLAME! c001-066 (2005) (Digital) (Group)",
    infoHash: "c".repeat(40),
    seeds: 80,
    language: "en",
  };
  const verdicts = decide(
    { data: finished, season: 1, units, mangaCollection: true },
    [master, tokyopop, chapterPack, partial, academy, movie],
  );
  const masterVerdict = verdicts.find((entry) => entry.hit === master);
  assert.ok(masterVerdict?.wholeEdition);
  assert.equal(masterVerdict.wholeEdition.volumes, 6);
  const ledger: Title = {
    id: "manga:continuation-ledger",
    name: "Continuation Ledger",
    year: 2018,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 20,
    volumeCount: 20,
    publication: { through: 20, finished: true, source: "test" },
  };
  const volumeFiles = Array.from(
    { length: 20 },
    (_, index) =>
      `Continuation Ledger v${String(index + 1).padStart(2, "0")} (2018) (Digital) (Oak).cbz (10.0 MiB)`,
  );
  const plain: Hit = {
    provider: "nyaa",
    ref: "/view/plain",
    name: "Continuation Ledger v01-20 (2018-2022) (Digital) (Oak)",
    infoHash: "d".repeat(40),
    seeds: 50,
    language: "en",
    files: volumeFiles,
  };
  const mixed: Hit = {
    provider: "nyaa",
    ref: "/view/mixed",
    name: "Continuation Ledger v01-20 + 187-230 (2022-2026) (Digital) (LuCaZ)",
    infoHash: "e".repeat(40),
    seeds: 5,
    language: "en",
  };
  const target: Target = {
    data: ledger,
    season: 1,
    units: Array.from({ length: 20 }, (_, index) => index + 1),
    mangaCollection: true,
  };
  const [blocked] = decide(target, [plain, mixed]);
  assert.equal(blocked.wholeEdition, undefined);
  const [plainOnly] = decide(target, [plain]);
  assert.ok(plainOnly.wholeEdition);
});

test("partial special editions need stated-range support while unstated special editions survive different catalogue counts", () => {
  const series: Title = {
    id: "manga:partial-special-ledger",
    name: "Partial Special Ledger",
    year: 2016,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 60,
    volumeCount: 6,
    publication: { through: 60, finished: true, source: "test" },
  };
  const units = Array.from({ length: 60 }, (_, index) => index + 1);
  const target: Target = { data: series, season: 1, units, mangaCollection: true };
  const volumeFile = (n: number) =>
    `Partial Special Ledger Master Edition v${String(n).padStart(2, "0")} (2016) (Digital) (Oak).cbz (10.0 MiB)`;
  const partialHit: Hit = {
    provider: "nyaa",
    ref: "/view/partial-special",
    name: "Partial Special Ledger Master Edition v01-03 (2016-2017) (Digital) (Oak)",
    infoHash: "1".repeat(40),
    seeds: 80,
    language: "en",
    files: [1, 2, 3].map(volumeFile),
  };
  const [partial] = decide(target, [partialHit]);
  assert.equal(partial.wholeEdition, undefined);
  const completeHit: Hit = {
    ...partialHit,
    ref: "/view/complete-special",
    name: "Partial Special Ledger Master Edition v01-03 (2016-2017) [Complete] (Digital) (Oak)",
  };
  const [complete] = decide(target, [completeHit]);
  assert.equal(complete.wholeEdition?.volumes, 3);
  const catalogueThree: Target = {
    ...target,
    data: { ...series, volumeCount: 3 } as Title,
  };
  const [catalogue] = decide(catalogueThree, [partialHit]);
  assert.equal(catalogue.wholeEdition?.volumes, 3);
  const supportingSibling: Hit = {
    provider: "nyaa",
    ref: "/view/sibling-special",
    name: "Partial Special Ledger Master Edition v01-03 (Complete)",
    infoHash: "2".repeat(40),
    seeds: 4,
    language: "en",
  };
  const [sibling] = decide(target, [partialHit, supportingSibling]);
  assert.equal(sibling.wholeEdition?.volumes, 3);
  const sixFiles: Hit = {
    provider: "nyaa",
    ref: "/view/master-six",
    name: "Partial Special Ledger Master Edition (2016-2017) (Digital) (Oak)",
    infoHash: "3".repeat(40),
    seeds: 80,
    language: "en",
    files: [1, 2, 3, 4, 5, 6].map(volumeFile),
  };
  const catalogueTen: Target = {
    ...target,
    data: { ...series, volumeCount: 10 } as Title,
  };
  const [special] = decide(catalogueTen, [sixFiles]);
  assert.equal(special.wholeEdition?.volumes, 6);
  const moreVolumes: Hit = {
    provider: "nyaa",
    ref: "/view/master-ten",
    name: "Partial Special Ledger Master Edition v01-10 (2016-2017) (Digital) (Oak)",
    infoHash: "4".repeat(40),
    seeds: 4,
    language: "en",
  };
  const [blockedByMore] = decide(catalogueTen, [sixFiles, moreVolumes]);
  assert.equal(blockedByMore.wholeEdition, undefined);
  const unreadableArchive: Hit = {
    ...sixFiles,
    files: [...sixFiles.files!, "Partial Special Ledger Academy v01 (2017) (Digital) (Oak).cbz (10.0 MiB)"],
  };
  const [hidden] = decide(catalogueTen, [unreadableArchive]);
  assert.equal(hidden.wholeEdition, undefined);
  const nonArchiveExtra: Hit = {
    ...sixFiles,
    files: [...sixFiles.files!, "readme.txt (1.0 KiB)"],
  };
  const [extra] = decide(catalogueTen, [nonArchiveExtra]);
  assert.equal(extra.wholeEdition?.volumes, 6);
});

test("whole-edition parsing accepts spaced volume forms in release and file names", () => {
  const series: Title = {
    id: "manga:spaced-ledger",
    name: "Spaced Ledger",
    year: 2020,
    kind: "manga",
    aliases: [],
    status: "finished",
    finished: true,
    released: 3,
    publication: { through: 3, finished: true, source: "test" },
  };
  const spaced: Hit = {
    provider: "nyaa",
    ref: "/view/spaced",
    name: "Spaced Ledger Master Edition - Volume 01 (2020-2021) (Digital) (Oak)",
    infoHash: "5".repeat(40),
    seeds: 60,
    language: "en",
    files: [
      "Spaced Ledger Vol. 01 (2020) (Digital) (Oak).cbz (10.0 MiB)",
      "Spaced Ledger Vol 02 (2020) (Digital) (Oak).cbz (10.0 MiB)",
      "Spaced Ledger v 03 (2020) (Digital) (Oak).cbz (10.0 MiB)",
    ],
  };
  const target: Target = { data: series, season: 1, units: [1, 2, 3], mangaCollection: true };
  const [verdict] = decide(target, [spaced]);
  assert.ok(verdict.wholeEdition, verdict.reasons.join("; "));
  assert.equal(verdict.wholeEdition.volumes, 3);
  const offer = bookOffer(target, spaced, bookDecision(target, verdict));
  assert.ok(offer);
  assert.equal(offer.plan.wholeEdition?.volumes, 3);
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
    "Whole Ledger v01-03 (2020-2021)",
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
