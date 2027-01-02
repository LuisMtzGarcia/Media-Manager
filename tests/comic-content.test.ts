import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { strToU8, zipSync } from "fflate";
import type { Title } from "../packages/core/catalog";
import {
  extractComicContentPages,
  inspectComicContent,
} from "../packages/core/comic-content";
import { volumeMarkers } from "../packages/core/volume-marker";

const title: Title = {
  id: "comic:y-the-last-man-2002",
  name: "Y: The Last Man",
  year: 2002,
  kind: "comic",
  aliases: ["Y The Last Man"],
  finished: true,
  released: 60,
};

const page = (name: string) => [name, strToU8("jpeg-page-" + name)] as const;
const pages = (prefix: string, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => page(`${prefix}${index + 1}.jpg`)));

function zip(files: Record<string, Uint8Array>) {
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function info(series: string, number: number, pageCount: number, year = 2002) {
  return strToU8(
    `<ComicInfo><Series>${series}</Series><Number>${number}</Number><Year>${year}</Year><PageCount>${pageCount}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
  );
}

function issueCbz(number: number, pageCount = 4, series = "Y: The Last Man") {
  return zip({
    ...pages("p", pageCount),
    "ComicInfo.xml": info(series, number, pageCount),
  });
}

function pack(members: Record<string, Buffer | Uint8Array>) {
  return zip(members);
}

async function animatedGif(colors: string[], width = 24, height = 36) {
  const channels = 3;
  const raw = Buffer.alloc(width * height * colors.length * channels);
  colors.forEach((color, frame) => {
    const value = color.replace("#", "");
    const rgb = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
    for (let pixel = 0; pixel < width * height; pixel++) {
      const offset = (frame * width * height + pixel) * channels;
      raw[offset] = rgb[0]!;
      raw[offset + 1] = rgb[1]!;
      raw[offset + 2] = rgb[2]!;
    }
  });
  return sharp(raw, {
    raw: { width, height: height * colors.length, channels, pageHeight: height },
  })
    .gif({ loop: 0, delay: colors.map(() => 100) })
    .toBuffer();
}

test("single flat issue with matching ComicInfo is accepted", async () => {
  const archive = issueCbz(1);
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "single");
  assert.equal(report.completeByEdition, false);
});

test("odd file name with matching ComicInfo number and title is accepted", async () => {
  const archive = issueCbz(1);
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, true);
});

test("nested issue skips harmless unusual entries and keeps only checked pages", async () => {
  const archive = pack({
    "Run/Y #1.cbz": zip({
      ...pages("p", 4),
      "whobutdrew.gif": strToU8("GIF89a"),
      "notes.db": strToU8("db"),
      ".DS_Store": strToU8("mac"),
      "__MACOSX/._001.jpg": strToU8("resource"),
      "Extras/Deep Folder/read me.txt": strToU8("notes"),
      ["Extras/Deep Folder/" + "x".repeat(260) + ".nfo"]: strToU8("nfo"),
    }),
  });
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, true);
  assert.equal(report.pages, 4);
  const extracted = await extractComicContentPages(archive, report);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]!.pages.length, 4);
  assert.equal(
    extracted[0]!.pages.some((item) => !item.name.endsWith(".jpg")),
    false,
  );
});

test("issue selection prefers the exact series over a derivative title", async () => {
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const archive = pack({
    "Run/15 - Marvel Zombies #5 of 5.cbz": zip(pages("good", 4)),
    "Run/69 - Marvel Zombies - Destroy #5 of 5.cbz": zip(pages("other", 4)),
  });
  const report = await inspectComicContent(archive, zombie, { units: [5] });
  assert.equal(report.ok, true);
  assert.deepEqual(report.issues, [5]);
  assert.match(report.candidates[0]!.path, /Marvel Zombies #5 of 5/);
});

test("unsupported image types inside a page sequence are refused with rule and entry", async () => {
  const sequence: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    sequence[`00${index}.jpg`] = strToU8("j" + index);
  sequence["005.gif"] = strToU8("GIF89a");
  sequence["006.bmp"] = strToU8("BM");
  const report = await inspectComicContent(
    pack({ "Run/Y #1.cbz": zip(sequence) }),
    title,
    { units: [1] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /unsupported image page/);
  assert.equal(report.rule, "unsupported-image-page");
  assert.match(report.entry ?? "", /005\.gif$/);

  const majority = pack({
    "Run/Y #2.cbz": zip({
      "001.gif": strToU8("g1"),
      "002.gif": strToU8("g2"),
      "003.gif": strToU8("g3"),
      "004.gif": strToU8("g4"),
      "cover.jpg": strToU8("j"),
    }),
  });
  const majorityReport = await inspectComicContent(majority, title, { units: [2] });
  assert.equal(majorityReport.ok, false);
  assert.equal(majorityReport.rule, "unsupported-image-page");
});

test("valid page-like GIF frames count as consecutive pages and extract in order", async () => {
  const gifBytes = await animatedGif(["#ff0000", "#00ff00", "#0000ff"]);
  const sequence: Record<string, Uint8Array> = {
    "001.jpg": strToU8("j1"),
    "002.jpg": strToU8("j2"),
    "003.jpg": strToU8("j3"),
    "004.jpg": strToU8("j4"),
    "005.gif": gifBytes,
    "006.jpg": strToU8("j6"),
  };
  const archive = pack({ "Run/Y #1.cbz": zip(sequence) });
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.pages, 8);
  assert.equal(report.candidates[0]!.pages, 8);
  const extracted = await extractComicContentPages(archive, report);
  assert.equal(extracted.length, 1);
  assert.deepEqual(
    extracted[0]!.pages.map((page) => page.name),
    ["001.jpg", "002.jpg", "003.jpg", "004.jpg", "005.gif", "006.jpg"],
  );
  assert.deepEqual(
    Buffer.from(extracted[0]!.pages[4]!.bytes),
    gifBytes,
  );
});

test("a valid GIF page does not hide an unsupported BMP page in the same sequence", async () => {
  const archive = pack({
    "Run/Y #1.cbz": zip({
      "001.jpg": strToU8("j1"),
      "002.gif": await animatedGif(["#ff0000", "#00ff00"]),
      "003.bmp": strToU8("BM"),
    }),
  });
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, false);
  assert.equal(report.rule, "unsupported-image-page");
  assert.match(report.entry ?? "", /003\.bmp$/);
});

test("issue selection compares exact series and stated year and ignores order prefixes", async () => {
  const civil: Title = {
    id: "comic:civil-war",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 7,
  };
  const civilReport = await inspectComicContent(
    pack({
      "Run/Civil War II #5.cbz": zip(pages("bad", 30)),
      "Run/Civil War (2006) #5.cbz": zip(pages("good", 4)),
    }),
    civil,
    { units: [5] },
  );
  assert.equal(civilReport.ok, true, civilReport.reason);
  assert.match(civilReport.candidates[0]!.path, /Civil War \(2006\) #5/);

  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const zombieReport = await inspectComicContent(
    pack({
      "Run/69 - Marvel Zombies Destroy! #5 of 5.cbz": zip(pages("bad", 30)),
      "Run/15 - Marvel Zombies (2005) #5 of 5.cbz": zip(pages("good", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(zombieReport.ok, true, zombieReport.reason);
  assert.match(zombieReport.candidates[0]!.path, /15 - Marvel Zombies \(2005\) #5 of 5/);

  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const hawkeyeReport = await inspectComicContent(
    pack({
      "Run/Hawkeye (2016) #5.cbz": zip(pages("bad", 30)),
      "Run/Hawkeye (2012) #5.cbz": zip(pages("good", 4)),
    }),
    hawkeye,
    { units: [5] },
  );
  assert.equal(hawkeyeReport.ok, true, hawkeyeReport.reason);
  assert.match(hawkeyeReport.candidates[0]!.path, /Hawkeye \(2012\) #5/);
});

test("explicit issue markers never bypass exact series and year ranking", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 7,
  };
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const cases: Array<{ title: Title; unit: number; wrong: string; correct: string }> = [
    {
      title: civil,
      unit: 1,
      wrong: "Civil War II #001 (2016).cbz",
      correct: "Civil War 001 (2006).cbz",
    },
    {
      title: civil,
      unit: 1,
      wrong: "Civil War II 001 (2016).cbz",
      correct: "Civil War 001 (2006).cbz",
    },
    {
      title: civil,
      unit: 1,
      wrong: "15 - Civil War II #001 (2016).cbz",
      correct: "22 - Civil War 001 (2006).cbz",
    },
    {
      title: zombie,
      unit: 5,
      wrong: "Marvel Zombies Destroy! #005.cbz",
      correct: "Marvel Zombies 005 (2005).cbz",
    },
    {
      title: zombie,
      unit: 5,
      wrong: "Marvel Zombies Destroy! 005.cbz",
      correct: "Marvel Zombies 005 (2005).cbz",
    },
    {
      title: zombie,
      unit: 5,
      wrong: "69 - Marvel Zombies Destroy! #005.cbz",
      correct: "16 - Marvel Zombies 005 (2005).cbz",
    },
    {
      title: hawkeye,
      unit: 1,
      wrong: "Hawkeye #001 (2016).cbz",
      correct: "Hawkeye 001 (2012).cbz",
    },
    {
      title: hawkeye,
      unit: 1,
      wrong: "Hawkeye 001 (2016).cbz",
      correct: "Hawkeye 001 (2012).cbz",
    },
    {
      title: hawkeye,
      unit: 1,
      wrong: "15 - Hawkeye #001 (2016).cbz",
      correct: "16 - Hawkeye 001 (2012).cbz",
    },
  ];
  for (const item of cases) {
    const report = await inspectComicContent(
      pack({
        [`Run/${item.wrong}`]: zip(pages("bad", 30)),
        [`Run/${item.correct}`]: zip(pages("good", 4)),
      }),
      item.title,
      { units: [item.unit] },
    );
    assert.equal(report.ok, true, `${item.wrong}: ${report.reason}`);
    assert.equal(report.candidates[0]!.path, `Run/${item.correct}`, item.wrong);
  }
});

test("wrong series with matching or neutral year never beats exact series", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 7,
  };
  const civilReport = await inspectComicContent(
    pack({
      "Run/Civil War II #001 (2006).cbz": zip(pages("bad", 30)),
      "Run/Civil War 001.cbz": zip(pages("good", 4)),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(civilReport.ok, true, civilReport.reason);
  assert.equal(civilReport.candidates[0]!.path, "Run/Civil War 001.cbz");

  const civilWrongYear = await inspectComicContent(
    pack({
      "Run/Civil War II #001.cbz": zip(pages("bad", 30)),
      "Run/Civil War 001 (2005).cbz": zip(pages("good", 4)),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(civilWrongYear.ok, false);

  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const zombieReport = await inspectComicContent(
    pack({
      "Run/Marvel Zombies Destroy! #005 (2005).cbz": zip(pages("bad", 30)),
      "Run/Marvel Zombies 005.cbz": zip(pages("good", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(zombieReport.ok, true, zombieReport.reason);
  assert.equal(zombieReport.candidates[0]!.path, "Run/Marvel Zombies 005.cbz");

  const zombieWrongYear = await inspectComicContent(
    pack({
      "Run/Marvel Zombies Destroy! #005.cbz": zip(pages("bad", 30)),
      "Run/Marvel Zombies 005 (2004).cbz": zip(pages("good", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(zombieWrongYear.ok, false);
});

test("explicit markers do not break wrong-year or yearless ties", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongYears = await inspectComicContent(
    pack({
      "Hawkeye #001 (2011).cbz": zip(pages("bad", 30)),
      "Hawkeye 001 (1999).cbz": zip(pages("good", 4)),
    }),
    hawkeye,
    { units: [1] },
  );
  assert.equal(wrongYears.ok, false);
  assert.match(wrongYears.reason ?? "", /ambiguous/);

  const noYears = await inspectComicContent(
    pack({
      "Hawkeye #001.cbz": zip(pages("bad", 30)),
      "Hawkeye 001.cbz": zip(pages("good", 4)),
    }),
    hawkeye,
    { units: [1] },
  );
  assert.equal(noYears.ok, false);
  assert.match(noYears.reason ?? "", /ambiguous/);
});

test("volume-labelled v01 files are refused as single issues", async () => {
  // Volume-labelled files are not single issues; never guess.
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const withInfo = await inspectComicContent(
    pack({
      "Darth Vader v01.cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": info("Darth Vader", 1, 4, 2017),
      }),
    }),
    vader,
    { units: [1] },
  );
  assert.equal(withInfo.ok, false);

  const withoutInfo = await inspectComicContent(
    pack({ "Darth Vader v01.cbz": zip(pages("p", 4)) }),
    vader,
    { units: [1] },
  );
  assert.equal(withoutInfo.ok, false);

  const pair = await inspectComicContent(
    pack({
      "Darth Vader Dark Lord of the Sith #001 (2017).cbz": zip(pages("bad", 30)),
      "Darth Vader v01.cbz": zip(pages("good", 4)),
    }),
    vader,
    { units: [1] },
  );
  assert.equal(pair.ok, false);

  const wrongYear = await inspectComicContent(
    pack({
      "Darth Vader Dark Lord of the Sith #001 (2017).cbz": zip(pages("bad", 30)),
      "Darth Vader v01 (2014).cbz": zip(pages("good", 4)),
    }),
    vader,
    { units: [1] },
  );
  assert.equal(wrongYear.ok, false);
});

test("shorter derivative series never replaces exact series with wrong year", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 7,
  };
  for (const wrong of ["War #001 (2006).cbz", "War #001.cbz"]) {
    const report = await inspectComicContent(
      pack({
        [`Run/${wrong}`]: zip(pages("bad", 30)),
        "Run/Civil War 001 (2005).cbz": zip(pages("good", 4)),
      }),
      civil,
      { units: [1] },
    );
    assert.equal(report.ok, false, wrong);
  }
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const zombieReport = await inspectComicContent(
    pack({
      "Run/Marvel #005 (2005).cbz": zip(pages("bad", 30)),
      "Run/Marvel Zombies 005 (2004).cbz": zip(pages("good", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(zombieReport.ok, false);
});

test("v01 guard applies to multi-issue packs", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongSeries = await inspectComicContent(
    pack({
      "Darth Vader Dark Lord of the Sith v01.cbz": zip(pages("bad", 30)),
      "Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
    }),
    vader,
    { units: [1, 2] },
  );
  assert.equal(wrongSeries.ok, false);
  const wrongYear = await inspectComicContent(
    pack({
      "Darth Vader v01 (2014).cbz": zip(pages("bad", 30)),
      "Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
    }),
    vader,
    { units: [1, 2] },
  );
  assert.equal(wrongYear.ok, false);
  const good = await inspectComicContent(
    pack({
      "Darth Vader v01.cbz": zip(pages("good", 4)),
      "Darth Vader #002 (2017).cbz": zip(pages("other", 4)),
    }),
    vader,
    { units: [1, 2] },
  );
  assert.equal(good.ok, false);
});

test("hyphen, underscore, dot and leading-zero volume labels refuse like volume 1", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const labels = [
    "volume-1",
    "vol-1",
    "book-1",
    "v-01",
    "volume_01",
    "vol_1",
    "book_01",
    "v_01",
    "volume.1",
    "vol.01",
    "book.1",
    "v.01",
    "volume-001",
    "vol-001",
    "book-001",
    "v-001",
    "vol#1",
    "vol #1",
    "volume#1",
    "volume #1",
    "book#1",
    "book #1",
    "vol.#1",
    "vol_#1",
    "volume#001",
    "v#1",
    "v #1",
    "volume(1)",
    "book(1)",
    "vol(1)",
    "volume_no_1",
    "volume no. 1",
    "volume\u20131",
    "volume\u20141",
    "volume,1",
    "volume_no. 01",
    "book no. 1",
    "book(01)",
  ];
  for (const label of labels) {
    const wrongSeries = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 30)),
      }),
      vader,
      { units: [1] },
    );
    assert.equal(wrongSeries.ok, false, `single wrong series ${label}`);
    const wrongYear = await inspectComicContent(
      pack({ [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 30)) }),
      vader,
      { units: [1] },
    );
    assert.equal(wrongYear.ok, false, `single wrong year ${label}`);
    const packWrongSeries = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 30)),
        "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(packWrongSeries.ok, false, `pack wrong series ${label}`);
    const packWrongYear = await inspectComicContent(
      pack({
        [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 30)),
        "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(packWrongYear.ok, false, `pack wrong year ${label}`);
  }
});

test("volume markers handle arbitrary punctuation separators and fail closed", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const separators = [
    "",
    " ",
    ";",
    ":",
    ",",
    ".",
    "_",
    "-",
    "\u2013",
    "\u2014",
    "\u2011",
    "\u2012",
    "\u2015",
    "\u2212",
    "\uFF0D",
    "\uFF0C",
    "\uFF1B",
    "\u3001",
    "[",
    "]",
    "(",
    ")",
    "{",
    "}",
    "/",
    "\\",
    "|",
    " ; [ . ] ",
    " -- # ",
    " _ . ",
  ];
  const archiveSeparators = separators.filter(
    (separator) => !/[\\/:*?"<>|]/.test(separator),
  );
  for (const word of ["volume", "vol", "book", "v", "VOLUME", "Book"]) {
    for (const separator of separators) {
      assert.equal(
        volumeMarkers(`${word}${separator}001`)[0]?.value,
        1,
        `parser ${word}${separator}001`,
      );
      for (const connector of ["no", "no.", "number", "#"]) {
        assert.equal(
          volumeMarkers(`${word}${separator}${connector}${separator}01`)[0]?.value,
          1,
          `parser ${word}${separator}${connector}${separator}01`,
        );
      }
    }
  }
  const labels = new Set<string>();
  for (const word of ["volume", "vol", "book", "v"]) {
    for (const separator of archiveSeparators) {
      labels.add(`${word}${separator}1`);
      labels.add(`${word}${separator}001`);
    }
  }
  for (const separator of archiveSeparators) {
    for (const word of ["volume", "v"]) {
      for (const connector of ["no", "no.", "number", "#"]) {
        labels.add(`${word}${separator}${connector}${separator}1`);
      }
    }
  }
  for (const separator of [";", "[", "\u2011"]) {
    labels.add(`VOLUME${separator}1`);
    labels.add(`Book${separator}No.${separator}01`);
  }
  labels.add("VOLUME NUMBER 1");
  labels.add("Book No. 01");
  for (const label of labels) {
    const wrongSeries = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
      }),
      vader,
      { units: [1] },
    );
    assert.equal(wrongSeries.ok, false, `single wrong series ${label}`);
    const wrongYear = await inspectComicContent(
      pack({ [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 4)) }),
      vader,
      { units: [1] },
    );
    assert.equal(wrongYear.ok, false, `single wrong year ${label}`);
    const packWrongSeries = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
        "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(packWrongSeries.ok, false, `pack wrong series ${label}`);
    const packWrongYear = await inspectComicContent(
      pack({
        [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 4)),
        "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(packWrongYear.ok, false, `pack wrong year ${label}`);
  }
  for (const separator of archiveSeparators) {
    for (const connector of ["", "no", "number", "#"]) {
      const label = (number: number) =>
        `volume${separator}${connector ? connector + separator : ""}${number}`;
      const wrongSeries = await inspectComicContent(
        pack({
          [`Run/Darth Vader Dark Lord of the Sith ${label(1)}.cbz`]: zip(pages("bad1", 15)),
          [`Run/Darth Vader Dark Lord of the Sith ${label(2)}.cbz`]: zip(pages("bad2", 15)),
        }),
        vader,
        { units: [1, 2] },
      );
      assert.equal(wrongSeries.ok, false, `set wrong series ${label(1)}`);
      const wrongYear = await inspectComicContent(
        pack({
          [`Run/Darth Vader ${label(1)} (2014).cbz`]: zip(pages("bad1", 15)),
          [`Run/Darth Vader ${label(2)} (2014).cbz`]: zip(pages("bad2", 15)),
        }),
        vader,
        { units: [1, 2] },
      );
      assert.equal(wrongYear.ok, false, `set wrong year ${label(1)}`);
    }
  }
  const accepted = await inspectComicContent(
    pack({ "Darth Vader v1 (2017).cbz": zip(pages("good", 4)) }),
    vader,
    { units: [1] },
  );
  assert.equal(accepted.ok, false);
});

test("malformed volume labels with intervening words fail closed", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const malformed = [
    "volume x 1",
    "volume numbered 1",
    "volume abc 1",
    "volume issue 1",
    "volume one",
    "volume two",
  ];
  for (const label of malformed) {
    const single = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
      }),
      vader,
      { units: [1] },
    );
    assert.equal(single.ok, false, `single ${label}`);
    const wrongYear = await inspectComicContent(
      pack({ [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 4)) }),
      vader,
      { units: [1] },
    );
    assert.equal(wrongYear.ok, false, `year ${label}`);
    const packWrong = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
        "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(packWrong.ok, false, `pack ${label}`);
  }
  for (const base of ["volume x", "volume numbered", "volume abc", "volume issue"]) {
    const set = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${base} 1.cbz`]: zip(pages("bad1", 15)),
        [`Run/Darth Vader Dark Lord of the Sith ${base} 2.cbz`]: zip(pages("bad2", 15)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(set.ok, false, `set ${base}`);
  }
  const book: Title = {
    id: "comic:book-of-death",
    name: "Book of Death",
    year: 2015,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const bookReport = await inspectComicContent(
    pack({ "Book of Death #1.cbz": zip(pages("good", 4)) }),
    book,
    { units: [1] },
  );
  assert.equal(bookReport.ok, true, bookReport.reason);
  const volumeOne: Title = {
    id: "comic:volume-one",
    name: "Volume One",
    year: 2015,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const volumeReport = await inspectComicContent(
    pack({ "Volume One #1.cbz": zip(pages("good", 4)) }),
    volumeOne,
    { units: [1] },
  );
  assert.equal(volumeReport.ok, true, volumeReport.reason);
});

test("malformed v and plural volume labels with arbitrary intervening words fail closed", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const words = [
    "v",
    "vol",
    "volume",
    "book",
    "vols",
    "volumes",
    "books",
    "v's",
    "vol's",
    "volume's",
    "book's",
  ];
  const suffixes = [
    " x 1",
    " abc 1",
    " one 1",
    ". x 1",
    "-x 1",
    "_x 1",
    " no x 1",
    " number x 1",
  ];
  for (const word of words) {
    for (const suffix of suffixes) {
      const label = `${word}${suffix}`;
      const single = await inspectComicContent(
        pack({
          [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
        }),
        vader,
        { units: [1] },
      );
      assert.equal(single.ok, false, `single ${label}`);
      const wrongYear = await inspectComicContent(
        pack({ [`Run/Darth Vader ${label} (2014).cbz`]: zip(pages("bad", 4)) }),
        vader,
        { units: [1] },
      );
      assert.equal(wrongYear.ok, false, `year ${label}`);
      const packWrong = await inspectComicContent(
        pack({
          [`Run/Darth Vader Dark Lord of the Sith ${label}.cbz`]: zip(pages("bad", 4)),
          "Run/Darth Vader #002 (2017).cbz": zip(pages("good", 4)),
        }),
        vader,
        { units: [1, 2] },
      );
      assert.equal(packWrong.ok, false, `pack ${label}`);
    }
    for (const base of [`${word} x`, `${word} abc`, `${word} one`]) {
      const set = await inspectComicContent(
        pack({
          [`Run/Darth Vader Dark Lord of the Sith ${base} 1.cbz`]: zip(pages("bad1", 15)),
          [`Run/Darth Vader Dark Lord of the Sith ${base} 2.cbz`]: zip(pages("bad2", 15)),
        }),
        vader,
        { units: [1, 2] },
      );
      assert.equal(set.ok, false, `set ${base}`);
    }
  }
  for (const clean of [
    "Darth Vader #001.cbz",
    "Darth Vader 001.cbz",
    "Darth Vader - 001.cbz",
    "Darth Vader (2017) #001.cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [clean]: zip(pages("good", 4)) }),
      vader,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${clean}: ${report.reason}`);
  }
});

test("wrong-series or wrong-year volume sets are refused as editions", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of ["volume", "vol", "book", "v"]) {
    const wrongSeries = await inspectComicContent(
      pack({
        [`Run/Darth Vader Dark Lord of the Sith ${label}-1.cbz`]: zip(pages("bad1", 30)),
        [`Run/Darth Vader Dark Lord of the Sith ${label}-2.cbz`]: zip(pages("bad2", 30)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(wrongSeries.ok, false, `wrong series ${label}`);
    const wrongYear = await inspectComicContent(
      pack({
        [`Run/Darth Vader ${label}-1 (2014).cbz`]: zip(pages("bad1", 30)),
        [`Run/Darth Vader ${label}-2 (2014).cbz`]: zip(pages("bad2", 30)),
      }),
      vader,
      { units: [1, 2] },
    );
    assert.equal(wrongYear.ok, false, `wrong year ${label}`);
  }
});

test("equally good candidates from different series are refused instead of picking by size", async () => {
  const civil: Title = {
    id: "comic:civil-war-ambiguous",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Run/Civil War II #5.cbz": zip(pages("bad", 30)),
      "Run/Civil War III #5.cbz": zip(pages("good", 4)),
    }),
    civil,
    { units: [5] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /ambiguous series/);
});

test("skipped zip entries count toward total size, entry count and ratio limits", async () => {
  const archive = (extra: Record<string, Uint8Array>, level: 0 | 6) =>
    Buffer.from(
      zipSync(
        { "Run/Y #1.cbz": issueCbz(1), ...extra },
        { level, mtime: new Date(2020, 0, 1) },
      ),
    );
  await assert.rejects(
    inspectComicContent(
      archive({ "notes.txt": new Uint8Array(1024 * 1024) }, 6),
      title,
      { units: [1] },
    ),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(
    inspectComicContent(
      archive({ "big.txt": new Uint8Array(65 * 1024 * 1024) }, 6),
      title,
      { units: [1] },
    ),
    /UNSAFE_ARCHIVE/,
  );
  const many: Record<string, Uint8Array> = {};
  for (let index = 0; index < 6000; index++) many[`side${index}.txt`] = strToU8("x");
  await assert.rejects(
    inspectComicContent(archive(many, 0), title, { units: [1] }),
    /UNSAFE_ARCHIVE/,
  );
});

test("nested issue pack ignores TPB copies and extras and extracts only wanted issues", async () => {
  const archive = pack({
    "Y #1-60 + TPB Vol 1-10 + Extras/Y #1.cbz": issueCbz(1),
    "Y #1-60 + TPB Vol 1-10 + Extras/Y #2.cbz": issueCbz(2),
    "Y #1-60 + TPB Vol 1-10 + Extras/Y #3.cbz": issueCbz(3),
    "Y #1-60 + TPB Vol 1-10 + Extras/TPB Vol 1.cbz": issueCbz(1, 9),
    "Y #1-60 + TPB Vol 1-10 + Extras/Extras.cbz": issueCbz(99, 4),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "issues");
  assert.deepEqual(report.issues, [1, 2, 3]);
  assert.equal(report.pages, 12);
  const extracted = await extractComicContentPages(archive, report);
  assert.deepEqual(
    extracted.map((entry) => entry.unit),
    [1, 2, 3],
  );
  assert.equal(
    extracted.some((entry) => entry.pages.some((item) => Buffer.from(item.bytes).toString().includes("p9"))),
    false,
  );
});

test("per-issue folders without ComicInfo are accepted by folder number", async () => {
  const archive = pack({
    "Y The Last Man #1/001.jpg": strToU8("a"), "Y The Last Man #1/002.jpg": strToU8("b"), "Y The Last Man #1/003.jpg": strToU8("c"), "Y The Last Man #1/004.jpg": strToU8("d"),
    "Y The Last Man #2/001.jpg": strToU8("e"), "Y The Last Man #2/002.jpg": strToU8("f"), "Y The Last Man #2/003.jpg": strToU8("g"), "Y The Last Man #2/004.jpg": strToU8("h"),
    "Y The Last Man #3/001.jpg": strToU8("i"), "Y The Last Man #3/002.jpg": strToU8("j"), "Y The Last Man #3/003.jpg": strToU8("k"), "Y The Last Man #3/004.jpg": strToU8("l"),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "issues");
  assert.deepEqual(report.issues, [1, 2, 3]);
});

test("issue 1 inside a Vol. 1 folder is still found as issue 1, but Vol. 1 alone is not issue 1", async () => {
  const inside = pack({
    "Y The Last Man Vol. 1/Y #1.cbz": issueCbz(1),
  });
  const accepted = await inspectComicContent(inside, title, { units: [1] });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.issues, [1]);

  const onlyVolume = pack({
    "Y The Last Man Vol. 1.cbz": issueCbz(1, 12),
  });
  const rejected = await inspectComicContent(onlyVolume, title, { units: [1] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason ?? "", /wrong issue/);
});

test("omnibus flat book is complete by edition when page count is plausible", async () => {
  const archive = zip({
    ...pages("y-", 180),
    "ComicInfo.xml": info("Y: The Last Man", 1, 180),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "edition");
  assert.equal(report.completeByEdition, true);
});

test("book set volumes without gaps is complete by edition", async () => {
  const archive = pack({
    "Y The Last Man/Book 1.cbz": issueCbz(1, 15),
    "Y The Last Man/Book 2.cbz": issueCbz(2, 15),
    "Y The Last Man/Book 3.cbz": issueCbz(3, 15),
    "Y The Last Man/Book 4.cbz": issueCbz(4, 15),
    "Y The Last Man/Book 5.cbz": issueCbz(5, 15),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3, 4, 5] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "edition");
  assert.equal(report.completeByEdition, true);
  assert.deepEqual(report.volumes, [1, 2, 3, 4, 5]);
});

test("book set with a missing volume is rejected", async () => {
  const archive = pack({
    "Y/Book 1.cbz": issueCbz(1),
    "Y/Book 3.cbz": issueCbz(3),
    "Y/Book 4.cbz": issueCbz(4),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3, 4] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing volume 2/);
});

test("run pack with a missing issue is rejected and keeps the gap reason", async () => {
  const archive = pack({
    "Y #1.cbz": issueCbz(1),
    "Y #3.cbz": issueCbz(3),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing issues 2/);
});

test("pack containing another work is rejected", async () => {
  const archive = pack({
    "Y #1.cbz": issueCbz(1, 4, "Batman"),
    "Y #2.cbz": issueCbz(2),
    "Y #3.cbz": issueCbz(3),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("single issue with a tiny page count is rejected", async () => {
  const archive = issueCbz(1, 1);
  const report = await inspectComicContent(archive, title, { units: [1] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /tiny page count/);
});

test("omnibus with too few pages for the requested issues is rejected", async () => {
  const archive = zip({
    ...pages("y-", 3),
    "ComicInfo.xml": info("Y: The Last Man", 1, 3),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /tiny page count/);
});

test("oddly named nested issues are accepted when ComicInfo has the right title and numbers", async () => {
  const archive = pack({
    "release/a.cbz": issueCbz(1),
    "release/b.cbz": issueCbz(2),
    "release/c.cbz": issueCbz(3),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true);
  assert.equal(report.mode, "issues");
  assert.deepEqual(report.issues, [1, 2, 3]);
});

test("hostile archive paths are rejected", async () => {
  const archive = zip({
    "../evil.jpg": strToU8("x"),
    "Y #1/001.jpg": strToU8("y"),
  });
  await assert.rejects(inspectComicContent(archive, title, { units: [1] }), /UNSAFE_ARCHIVE/);
  for (const name of ["p?1.jpg", "p*1.jpg", "p|1.jpg"]) {
    await assert.rejects(
      inspectComicContent(
        zip({ [name]: strToU8("x"), "Y #1/001.jpg": strToU8("y") }),
        title,
        { units: [1] },
      ),
      /UNSAFE_(ARCHIVE|PATH)/,
      name,
    );
  }
  const validPages: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    validPages[`Y #1/${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  for (const name of ["001.jpg.", "CON.jpg"]) {
    await assert.rejects(
      inspectComicContent(zip({ ...validPages, [name]: strToU8("x") }), title, { units: [1] }),
      /UNSAFE_(ARCHIVE|PATH)/,
      name,
    );
  }
});

test("edition page counts must be realistic: a 22-page issue is not a #1-10 run and 120 pages is not Y #1-60", async () => {
  const issue = zip({
    ...pages("p-", 22),
    "ComicInfo.xml": info("Y: The Last Man", 1, 22),
  });
  const lone = await inspectComicContent(issue, title, { units: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  assert.equal(lone.ok, false);
  assert.match(lone.reason ?? "", /tiny page count/);
  const shortOmnibus = zip({
    ...pages("y-", 120),
    "ComicInfo.xml": info("Y: The Last Man", 1, 120),
  });
  const omnibus = await inspectComicContent(shortOmnibus, title, {
    units: Array.from({ length: 60 }, (_, index) => index + 1),
    releaseName: "Y - The Last Man Omnibus (Fan Made) (2019)",
  });
  assert.equal(omnibus.ok, false);
  assert.match(omnibus.reason ?? "", /tiny page count/);
});

test("releaseName volume range refuses a missing last volume and one volume never covers a run", async () => {
  const partial = pack({
    "Y/Book 1.cbz": issueCbz(1, 20),
    "Y/Book 2.cbz": issueCbz(2, 20),
    "Y/Book 3.cbz": issueCbz(3, 20),
    "Y/Book 4.cbz": issueCbz(4, 20),
  });
  const missingLast = await inspectComicContent(partial, title, {
    units: [1, 2, 3, 4, 5],
    releaseName: "Y - The Last Man - Book 1 - 5 (2014-2015)",
  });
  assert.equal(missingLast.ok, false);
  assert.match(missingLast.reason ?? "", /missing volume 5/);
  const oneIssue = pack({ "Y/Y #1.cbz": issueCbz(1, 30) });
  const issueRun = await inspectComicContent(oneIssue, title, { units: [1, 2, 3] });
  assert.equal(issueRun.ok, false);
  const oneVolume = pack({ "Y/Book 1.cbz": issueCbz(1, 150) });
  const volumeRun = await inspectComicContent(oneVolume, title, {
    units: [1, 2, 3, 4, 5],
    releaseName: "Y - The Last Man - Book 1 - 5 (2014-2015)",
  });
  assert.equal(volumeRun.ok, false);
});

test("collected sets are used when no complete single-issue run exists", async () => {
  const omnibusSet = pack({
    "Y The Last Man Omnibus 1.cbz": issueCbz(1, 30),
    "Y The Last Man Omnibus 2.cbz": issueCbz(2, 30),
    "Y The Last Man Omnibus 3.cbz": issueCbz(3, 30),
  });
  const omnis = await inspectComicContent(omnibusSet, title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus 1 - 3",
  });
  assert.equal(omnis.ok, true, omnis.reason);
  assert.equal(omnis.mode, "edition");
  assert.equal(omnis.completeByEdition, true);
  assert.deepEqual(omnis.volumes, [1, 2, 3]);

  const deluxeSet = pack({
    "Y The Last Man Deluxe Edition Book 1.cbz": issueCbz(1, 15),
    "Y The Last Man Deluxe Edition Book 2.cbz": issueCbz(2, 15),
    "Y The Last Man Deluxe Edition Book 3.cbz": issueCbz(3, 15),
    "Y The Last Man Deluxe Edition Book 4.cbz": issueCbz(4, 15),
    "Y The Last Man Deluxe Edition Book 5.cbz": issueCbz(5, 15),
  });
  const deluxe = await inspectComicContent(deluxeSet, title, {
    units: [1, 2, 3, 4, 5],
    releaseName: "Y - The Last Man - Deluxe Edition Book 1 - 5",
  });
  assert.equal(deluxe.ok, true, deluxe.reason);
  assert.equal(deluxe.mode, "edition");
  assert.deepEqual(deluxe.volumes, [1, 2, 3, 4, 5]);

  const tpbMembers: Record<string, Buffer> = {};
  for (let volume = 1; volume <= 10; volume++)
    tpbMembers[`Y/TPB Vol ${volume}.cbz`] = issueCbz(volume, 90);
  const tpbSet = pack(tpbMembers);
  const tpbs = await inspectComicContent(tpbSet, title, {
    units: Array.from({ length: 60 }, (_, index) => index + 1),
    releaseName: "Y - The Last Man TPB Vol. 1 - 10",
  });
  assert.equal(tpbs.ok, true, tpbs.reason);
  assert.equal(tpbs.mode, "edition");
  assert.deepEqual(tpbs.volumes, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a single omnibus with side folders covers and chapters passes", async () => {
  const archive = pack({
    "Y The Last Man Omnibus.cbz": issueCbz(1, 45),
    "Covers/001.jpg": strToU8("cover"),
    "Extras/001.jpg": strToU8("extra"),
    "Chapters/001.jpg": strToU8("chapter-side"),
  });
  const report = await inspectComicContent(archive, title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus (Fan Made)",
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.equal(report.completeByEdition, true);
});

test("complete single-issue run ignores collected copies", async () => {
  const archive = pack({
    "Y/Y #1.cbz": issueCbz(1, 4),
    "Y/Y #2.cbz": issueCbz(2, 4),
    "Y/Y #3.cbz": issueCbz(3, 4),
    "Y/Y TPB Vol 1.cbz": issueCbz(1, 20),
    "Y/Y Deluxe Edition Book 1.cbz": issueCbz(1, 20),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "issues");
  assert.deepEqual(report.issues, [1, 2, 3]);
  assert.equal(report.pages, 12);
});

test("oddly named unknown members are guessed by order only when the count matches exactly", async () => {
  const noInfo = (tag: string) => zip({ "001.jpg": strToU8("a-" + tag), "002.jpg": strToU8("b-" + tag), "003.jpg": strToU8("c-" + tag), "004.jpg": strToU8("d-" + tag) });
  const tooMany = pack({
    "release/a.cbz": noInfo("a"),
    "release/b.cbz": noInfo("b"),
    "release/c.cbz": noInfo("c"),
    "release/d.cbz": noInfo("d"),
  });
  const extra = await inspectComicContent(tooMany, title, { units: [1, 2, 3] });
  assert.equal(extra.ok, false);
  assert.match(extra.reason ?? "", /cannot tell issues apart|too many|exactly/);
  const exact = pack({
    "release/a.cbz": noInfo("a"),
    "release/b.cbz": noInfo("b"),
    "release/c.cbz": noInfo("c"),
  });
  const accepted = await inspectComicContent(exact, title, { units: [1, 2, 3] });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.deepEqual(accepted.issues, [1, 2, 3]);
});

test("one top folder named with an issue range is read as a range", async () => {
  const folderPages: Record<string, Uint8Array> = {};
  for (let pageNumber = 1; pageNumber <= 900; pageNumber++)
    folderPages[`Y - The Last Man #1-60 (2002-2008)/${String(pageNumber).padStart(4, "0")}.jpg`] = strToU8("p" + pageNumber);
  const archive = zip(folderPages);
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const report = await inspectComicContent(archive, title, {
    units: wanted,
    releaseName: "Y - The Last Man #1-60 (2002-2008)",
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.equal(report.completeByEdition, true);

  const bareFolder: Record<string, Uint8Array> = {};
  for (let pageNumber = 1; pageNumber <= 900; pageNumber++)
    bareFolder[`Y The Last Man 001-060/${String(pageNumber).padStart(4, "0")}.jpg`] = strToU8("p" + pageNumber);
  const bare = await inspectComicContent(zip(bareFolder), title, { units: wanted });
  assert.equal(bare.ok, true, bare.reason);
});

test("a top folder stating a range too short for the wanted run is refused", async () => {
  const folderPages: Record<string, Uint8Array> = {};
  for (let pageNumber = 1; pageNumber <= 400; pageNumber++)
    folderPages[`Y - The Last Man #1-20 (2002)/${String(pageNumber).padStart(4, "0")}.jpg`] = strToU8("p" + pageNumber);
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const report = await inspectComicContent(zip(folderPages), title, { units: wanted });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing issues 21/);
});

test("document side files in Extras are ignored while executables remain refused", async () => {
  const archive = pack({
    "Y #1.cbz": issueCbz(1),
    "Y #2.cbz": issueCbz(2),
    "Y #3.cbz": issueCbz(3),
    "Extras/notes.pdf": strToU8("%PDF-1.4"),
    "Extras/bonus.epub": strToU8("epub"),
    "Extras/page.html": strToU8("<html></html>"),
    "Extras/readme.doc": strToU8("doc"),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "issues");
  const unsafe = pack({ "Y #1.cbz": issueCbz(1), "Extras/run.exe": strToU8("MZ") });
  await assert.rejects(inspectComicContent(unsafe, title, { units: [1] }), /UNSAFE_ARCHIVE/);
});

test("strict series equality and run conflicts refuse another work or run", async () => {
  const monsters: Title = { id: "comic:monsters", name: "Monsters", year: 2020, kind: "comic", aliases: [], finished: true };
  const monstersCbz = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Monsters Unleashed</Series><Number>1</Number><Year>2020</Year><PageCount>4</PageCount></ComicInfo>"),
  });
  const m = await inspectComicContent(monstersCbz, monsters, { units: [1] });
  assert.equal(m.ok, false);
  assert.match(m.reason ?? "", /different work/);
  const hawkeye: Title = { id: "comic:hawkeye", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true };
  const wrongYear = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Hawkeye</Series><Number>1</Number><Year>2011</Year><PageCount>4</PageCount></ComicInfo>"),
  });
  assert.equal((await inspectComicContent(wrongYear, hawkeye, { units: [1] })).ok, false);
  const wrongVolume = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Hawkeye</Series><Number>2</Number><Year>2013</Year><Volume>2016</Volume><PageCount>4</PageCount></ComicInfo>"),
  });
  assert.equal((await inspectComicContent(wrongVolume, hawkeye, { units: [2] })).ok, false);
  const laterIssue = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Hawkeye</Series><Number>2</Number><Year>2016</Year><PageCount>4</PageCount></ComicInfo>"),
  });
  // A low issue number in a far-later year is a relaunch year, not this run.
  assert.equal((await inspectComicContent(laterIssue, hawkeye, { units: [2] })).ok, false);
});

test("Scans folder, Scans filename, side folders and nested zip names are accepted", async () => {
  const scans: Record<string, Uint8Array> = {};
  for (let i = 1; i <= 4; i++) scans[`Scans/${String(i).padStart(3, "0")}.jpg`] = strToU8("s" + i);
  assert.equal((await inspectComicContent(zip(scans), title, { units: [1] })).ok, true);
  const named = pack({ "Y The Last Man 001 (2002) (Scans).cbz": issueCbz(1, 4) });
  const namedReport = await inspectComicContent(named, title, { units: [1] });
  assert.equal(namedReport.ok, true, namedReport.reason);
  const sideFolders: Record<string, Uint8Array> = {};
  for (let i = 1; i <= 20; i++) sideFolders[`Y The Last Man #1/${String(i).padStart(3, "0")}.jpg`] = strToU8("m" + i);
  for (let i = 1; i <= 2; i++) sideFolders[`Pinup/${i}.jpg`] = strToU8("pin" + i);
  sideFolders["Sketchbook/001.jpg"] = strToU8("sketch");
  const sideReport = await inspectComicContent(zip(sideFolders), title, { units: [1] });
  assert.equal(sideReport.ok, true, sideReport.reason);
  const zipPack = pack({
    "Y #1.zip": issueCbz(1, 4),
    "Y #2.zip": issueCbz(2, 4),
    "Y #3.zip": issueCbz(3, 4),
  });
  const zipReport = await inspectComicContent(zipPack, title, { units: [1, 2, 3] });
  assert.equal(zipReport.ok, true, zipReport.reason);
});

test("preview packs are refused while one short special is allowed", async () => {
  const previews: Record<string, Buffer> = {};
  for (let issue = 1; issue <= 10; issue++) previews[`Y #${issue}.cbz`] = issueCbz(issue, 2);
  const rejected = await inspectComicContent(pack(previews), title, { units: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason ?? "", /tiny page count/);
  const oneSpecial = pack({
    "Y #1.cbz": issueCbz(1, 4),
    "Y #2.cbz": issueCbz(2, 4),
    "Y #3.cbz": issueCbz(3, 2),
  });
  assert.equal((await inspectComicContent(oneSpecial, title, { units: [1, 2, 3] })).ok, true);
});

test("a collected copy does not replace the real issue one", async () => {
  const archive = pack({
    "Y #1.cbz": issueCbz(1, 4),
    "Y #2.cbz": issueCbz(2, 4),
    "Y #3.cbz": issueCbz(3, 4),
    "Y The Last Man (2019).cbz": issueCbz(1, 300),
  });
  const report = await inspectComicContent(archive, title, { units: [1, 2, 3] });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.pages, 12);
  assert.equal(report.candidates[0]?.path, "Y #1.cbz");
});

test("whole-run edition chapter folders are accepted in natural reading order", async () => {
  const folders: Record<string, Uint8Array> = {};
  for (const chapter of [1, 2, 10])
    for (let page = 1; page <= 15; page++)
      folders[`Chapter ${chapter}/${String(page).padStart(3, "0")}.jpg`] = strToU8(`c${chapter}-${page}`);
  const report = await inspectComicContent(zip(folders), title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus (Fan Made) (2019)",
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.equal(report.completeByEdition, true);
  assert.deepEqual(
    report.candidates.map((entry) => entry.path),
    ["Chapter 1", "Chapter 2", "Chapter 10"],
  );
  assert.equal(report.pages, 45);
});

test("whole-run edition still refuses explicit issue gaps and missing volumes", async () => {
  const gap: Record<string, Uint8Array> = {};
  for (const issue of [1, 2])
    for (let page = 1; page <= 30; page++)
      gap[`Y #${issue}/${String(page).padStart(3, "0")}.jpg`] = strToU8("g");
  const gapReport = await inspectComicContent(zip(gap), title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus (Fan Made)",
  });
  assert.equal(gapReport.ok, false);
  assert.match(gapReport.reason ?? "", /missing issues 3/);
  const missingVolume = pack({
    "Y Omnibus 1.cbz": issueCbz(1, 30),
    "Y Omnibus 3.cbz": issueCbz(3, 30),
  });
  const volumeReport = await inspectComicContent(missingVolume, title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus 1 - 3",
  });
  assert.equal(volumeReport.ok, false);
  assert.match(volumeReport.reason ?? "", /missing volume 2/);
});

test("side folder rule keeps numbered folders and unnamed folders inside whole-run editions", async () => {
  const marker: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 20; page++) marker[`Chapter 1/${page}.jpg`] = strToU8("a");
  marker["Chapter 2/001.jpg"] = strToU8("b");
  marker["Chapter 2/002.jpg"] = strToU8("c");
  const marked = await inspectComicContent(zip(marker), title, { units: [1, 2] });
  assert.equal(marked.ok, true, marked.reason);
  assert.deepEqual(marked.issues, [1, 2]);

  const withInfo: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 20; page++) withInfo[`Y #1/${page}.jpg`] = strToU8("m");
  withInfo["Pinup/001.jpg"] = strToU8("p");
  withInfo["Pinup/002.jpg"] = strToU8("q");
  withInfo["Pinup/ComicInfo.xml"] = info("Y: The Last Man", 2, 2);
  const infoReport = await inspectComicContent(zip(withInfo), title, { units: [1, 2] });
  assert.equal(infoReport.ok, true, infoReport.reason);
  assert.deepEqual(infoReport.issues, [1, 2]);

  const whole: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 130; page++) whole[`Chapter 1/${page}.jpg`] = strToU8("x");
  for (let page = 1; page <= 130; page++) whole[`Chapter 2/${page}.jpg`] = strToU8("y");
  for (let page = 1; page <= 5; page++) whole[`Odds/${page}.jpg`] = strToU8("z");
  const kept = await inspectComicContent(zip(whole), title, {
    units: [1, 2, 3],
    releaseName: "Y - The Last Man Omnibus (Fan Made)",
  });
  assert.equal(kept.ok, true, kept.reason);
  assert.equal(kept.pages, 265);
  assert.deepEqual(
    kept.candidates.map((entry) => entry.path),
    ["Chapter 1", "Chapter 2", "Odds"],
  );
});

test("duplicate issue copies require clear evidence and never use page size", async () => {
  const noOthers = pack({
    "Y 001.cbz": issueCbz(1, 10),
    "Y 001 scan.cbz": issueCbz(1, 2),
  });
  const larger = await inspectComicContent(noOthers, title, { units: [1] });
  assert.equal(larger.ok, false);

  const median = pack({
    "Y 001 a.cbz": issueCbz(1, 2),
    "Y 001 b.cbz": issueCbz(1, 30),
    "Y #2.cbz": issueCbz(2, 20),
    "Y #3.cbz": issueCbz(3, 20),
  });
  const byMedian = await inspectComicContent(median, title, { units: [1, 2, 3] });
  assert.equal(byMedian.ok, false);

  const explicit = pack({
    "Y #1.cbz": issueCbz(1, 2),
    "Y 001.cbz": issueCbz(1, 30),
  });
  const byExplicit = await inspectComicContent(explicit, title, { units: [1] });
  assert.equal(byExplicit.ok, false);
  assert.match(byExplicit.reason ?? "", /ambiguous/);
});

test("unresolved duplicate candidates are refused without size tie-breaks", async () => {
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const tie = await inspectComicContent(
    pack({
      "Marvel Zombies (2005) 05.cbz": zip(pages("big", 30)),
      "Marvel Zombies (2005) 5.cbz": zip(pages("small", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(tie.ok, false);
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 7,
  };
  const duplicates = await inspectComicContent(
    pack({
      "A/Civil War (2006) #5.cbz": zip(pages("a", 30)),
      "B/Civil War (2006) #5.cbz": zip(pages("b", 4)),
    }),
    civil,
    { units: [5] },
  );
  assert.equal(duplicates.ok, false);
});

test("single wrong-year issues are refused", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongYear = await inspectComicContent(
    pack({ "Run/Hawkeye (2011) #5.cbz": zip(pages("p", 4)) }),
    hawkeye,
    { units: [5] },
  );
  assert.equal(wrongYear.ok, false);
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongInfoYear = await inspectComicContent(
    pack({
      "Run/Civil War #5.cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": info("Civil War", 5, 4, 2005),
      }),
    }),
    civil,
    { units: [5] },
  );
  assert.equal(wrongInfoYear.ok, false);
});

test("bracketed derivative series never collapse to exact series", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const civilReport = await inspectComicContent(
    pack({
      "Run/Civil War (II) #001 (2006).cbz": zip(pages("bad", 30)),
      "Run/Civil War 001.cbz": zip(pages("good", 4)),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(civilReport.ok, true, civilReport.reason);
  assert.equal(civilReport.candidates[0]!.path, "Run/Civil War 001.cbz");
  const zombie: Title = {
    id: "comic:marvel-zombies-2005",
    name: "Marvel Zombies",
    year: 2005,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 5,
  };
  const zombieReport = await inspectComicContent(
    pack({
      "Run/Marvel Zombies (Destroy!) #005 (2005).cbz": zip(pages("bad", 30)),
      "Run/Marvel Zombies 005.cbz": zip(pages("good", 4)),
    }),
    zombie,
    { units: [5] },
  );
  assert.equal(zombieReport.ok, true, zombieReport.reason);
  assert.equal(zombieReport.candidates[0]!.path, "Run/Marvel Zombies 005.cbz");
});

test("metadata parentheticals before or after the issue number are accepted", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const labels = [
    "Darth Vader (Digital) 001.cbz",
    "Darth Vader (Digital) #001.cbz",
    "Darth Vader (Marvel) 001.cbz",
    "Darth Vader (Marvel) #001.cbz",
    "Darth Vader (c2c) 001.cbz",
    "Darth Vader (c2c) #001.cbz",
    "Darth Vader (Scan) 001.cbz",
    "Darth Vader (Scan) #001.cbz",
    "Darth Vader (Paper) 001.cbz",
    "Darth Vader (Paper) #001.cbz",
    "Darth Vader 001 (Digital).cbz",
    "Darth Vader #001 (Marvel).cbz",
    "Darth Vader 001 (c2c).cbz",
    "Darth Vader #001 (Scan).cbz",
    "Darth Vader 001 (Paper).cbz",
    "Darth Vader #001 (Paper).cbz",
  ];
  for (const label of labels) {
    const report = await inspectComicContent(
      pack({ [label]: zip(pages("good", 4)) }),
      vader,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
});

test("flat ComicInfo Year cannot be masked by Volume", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Hawkeye</Series><Number>5</Number><Year>2016</Year><Volume>2012</Volume><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, hawkeye, { units: [5] });
  assert.equal(report.ok, false);
});

test("bracketed title continuation is not treated as metadata", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const derivative = await inspectComicContent(
    pack({ "Run/Civil War (Original Sin) #5 (2006).cbz": zip(pages("bad", 4)) }),
    civil,
    { units: [5] },
  );
  assert.equal(derivative.ok, false);
  const clean = await inspectComicContent(
    pack({ "Run/Civil War (GreenGiant) #1 (2006).cbz": zip(pages("good", 4)) }),
    civil,
    { units: [1] },
  );
  assert.equal(clean.ok, true, clean.reason);
});

test("unbracketed trailing filename year is enforced", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongYear = await inspectComicContent(
    pack({ "Run/Hawkeye #001 2011.cbz": zip(pages("p", 4)) }),
    hawkeye,
    { units: [1] },
  );
  assert.equal(wrongYear.ok, false);
  const ad: Title = {
    id: "comic:2000-ad",
    name: "2000 AD",
    year: 1977,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const titleWithYear = await inspectComicContent(
    pack({ "2000 AD #001.cbz": zip(pages("p", 4)) }),
    ad,
    { units: [1] },
  );
  assert.equal(titleWithYear.ok, true, titleWithYear.reason);
});

test("neutral format and release tags are metadata while title continuations stay distinct", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Hawkeye (2012) (Steam) #001.cbz",
    "Hawkeye (2012) (Reprint) 001.cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [`Run/${label}`]: zip(pages("good", 4)) }),
      hawkeye,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
  const packReport = await inspectComicContent(
    pack({
      "Hawkeye (2012) (1 of 2) 001.cbz": zip(pages("one", 4)),
      "Hawkeye (2012) (1 of 2) 002.cbz": zip(pages("two", 4)),
    }),
    hawkeye,
    { units: [1, 2] },
  );
  assert.equal(packReport.ok, true, packReport.reason);
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const derivative = await inspectComicContent(
    pack({ "Run/Civil War (Web Warriors) #001 (2006).cbz": zip(pages("bad", 4)) }),
    civil,
    { units: [1] },
  );
  assert.equal(derivative.ok, false);
});

test("folders must match the exact series rather than a token subset", async () => {
  const civilWarII: Title = {
    id: "comic:civil-war-ii-2016",
    name: "Civil War II",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongFolder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    wrongFolder[`Civil War/${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  const refused = await inspectComicContent(zip(wrongFolder), civilWarII, { units: [1] });
  assert.equal(refused.ok, false);
  const exactFolder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    exactFolder[`Civil War II/${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  const accepted = await inspectComicContent(zip(exactFolder), civilWarII, { units: [1] });
  assert.equal(accepted.ok, true, accepted.reason);
});

test("shorter token subset never counts as exact series shorthand", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "Run/War #001 (2006).cbz": zip(pages("p", 4)) }),
    civil,
    { units: [1] },
  );
  assert.equal(report.ok, false);
});

test("exact series titles containing Book are not volume labels", async () => {
  const blueBook: Title = {
    id: "comic:blue-book-2023",
    name: "Blue Book",
    year: 2023,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "Blue Book 001 (2023).cbz": zip(pages("good", 4)) }),
    blueBook,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("parent folder and ComicInfo year conflicts are rejected", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folderYear = await inspectComicContent(
    pack({ "Civil War (2005)/001.cbz": zip(pages("p", 4)) }),
    civil,
    { units: [1] },
  );
  assert.equal(folderYear.ok, false);
  const infoYear = await inspectComicContent(
    pack({
      "Civil War 005 (2006).cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Civil War</Series><Number>5</Number><Year>2015</Year><PageCount>4</PageCount></ComicInfo>",
        ),
      }),
    }),
    civil,
    { units: [5] },
  );
  assert.equal(infoYear.ok, false);
});

test("parenthetical vN tag is metadata, not a volume label", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Civil War 001 (2006) (Digital) (v2) (GreenGiant).cbz": zip(pages("p", 4)),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("fullwidth metadata brackets are normalized", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "Batman \uFF082016\uFF09 001.cbz": zip(pages("p", 4)) }),
    batman,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("wrong filename series is rejected even with matching ComicInfo", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Uncivil War 001 (2006).cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Civil War</Series><Number>1</Number><Year>2006</Year><PageCount>4</PageCount></ComicInfo>",
        ),
      }),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(report.ok, false);
});

test("part tags before or after issue number are accepted", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Darth Vader 001 (1 of 2) (2017).cbz",
    "Darth Vader 001 (2017) (1 of 2).cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [`Run/${label}`]: zip(pages("good", 4)) }),
      vader,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
  const folder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    folder[`Darth Vader 001 (1 of 2) (2017)/${String(index).padStart(3, "0")}.jpg`] = strToU8(
      "p" + index,
    );
  const folderReport = await inspectComicContent(zip(folder), vader, { units: [1] });
  assert.equal(folderReport.ok, true, folderReport.reason);
});

test("root-level page names enforce issue labels", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    files[`Darth Vader (Digital) 002-${String(index).padStart(3, "0")}.jpg`] = strToU8(
      "p" + index,
    );
  const report = await inspectComicContent(zip(files), vader, { units: [1] });
  assert.equal(report.ok, false);
});

test("parenthetical volume label is refused as a single issue", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const unit of [1, 2]) {
    const report = await inspectComicContent(
      pack({ "Civil War (v01) (2006).cbz": zip(pages("p", 4)) }),
      civil,
      { units: [unit] },
    );
    assert.equal(report.ok, false, `unit ${unit}`);
  }
});

test("wrong filename series is rejected despite matching ComicInfo", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Superman 001 (2006).cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Civil War</Series><Number>1</Number><Year>2006</Year><PageCount>4</PageCount></ComicInfo>",
        ),
      }),
    }),
    civil,
    { units: [1] },
  );
  assert.equal(report.ok, false);
});

test("exact series titles Book and Volume are accepted", async () => {
  for (const name of ["Book", "Volume"]) {
    const title: Title = {
      id: `comic:${name.toLowerCase()}-2023`,
      name,
      year: 2023,
      kind: "comic",
      aliases: [],
      finished: true,
    };
    const report = await inspectComicContent(
      pack({ [`${name} 001 (2023).cbz`]: zip(pages("p", 4)) }),
      title,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${name}: ${report.reason}`);
  }
});

test("ongoing series accepts current cover year and release-group folders are accepted", async () => {
  const ongoing: Title = {
    id: "comic:something-is-killing-the-children-2019",
    name: "Something is Killing the Children",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const cover = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Something is Killing the Children</Series><Number>30</Number><Year>2023</Year><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  const ongoingReport = await inspectComicContent(cover, ongoing, { units: [30] });
  assert.equal(ongoingReport.ok, true, ongoingReport.reason);

  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    folder[`Saga (2012) (Digital) (Group)/${String(index).padStart(3, "0")}.jpg`] = strToU8(
      "p" + index,
    );
  const sagaReport = await inspectComicContent(zip(folder), saga, { units: [1] });
  assert.equal(sagaReport.ok, true, sagaReport.reason);
});

test("ongoing stated years must agree and old title year is refused", async () => {
  const ongoing: Title = {
    id: "comic:something-is-killing-the-children-2019",
    name: "Something is Killing the Children",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  for (const [label, number, year, expected] of [
    ["Something is Killing the Children 030 (2023).cbz", 30, 2020, false],
    ["Something is Killing the Children 030 (2023).cbz", 30, 2019, false],
    ["Something is Killing the Children 030 (2023).cbz", 30, 2023, true],
    ["Something is Killing the Children 002 (2019).cbz", 2, 2019, true],
  ] as const) {
    const archive = zip({
      ...pages("p", 4),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>Something is Killing the Children</Series><Number>${number}</Number><Year>${year}</Year><PageCount>4</PageCount></ComicInfo>`,
      ),
    });
    const report = await inspectComicContent(pack({ [label]: archive }), ongoing, {
      units: [number],
    });
    assert.equal(report.ok, expected, `${label} Year ${year}: ${report.reason}`);
  }
  for (const [name, year] of [
    ["The Department of Truth", 2020],
    ["Ultimate Spider-Man", 2024],
  ] as const) {
    const title: Title = {
      id: `comic:${name.toLowerCase().replaceAll(" ", "-")}`,
      name,
      year,
      kind: "comic",
      aliases: [],
      finished: false,
    };
    const files: Record<string, Uint8Array> = {};
    for (let index = 1; index <= 4; index++)
      files[`${name} 002 (${year}) (Digital) (Zone-Empire)/${String(index).padStart(3, "0")}.jpg`] =
        strToU8("p" + index);
    const report = await inspectComicContent(zip(files), title, { units: [2] });
    assert.equal(report.ok, true, `${name}: ${report.reason}`);
  }
});

test("Blue Book title does not collapse to Blue", async () => {
  const blueBook: Title = {
    id: "comic:blue-book-2023",
    name: "Blue Book",
    year: 2023,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "Blue 001 (2023).cbz": zip(pages("p", 4)) }),
    blueBook,
    { units: [1] },
  );
  assert.equal(report.ok, false);
});

test("wrong units are refused for exact-title folders and root pages", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    folder[`Hawkeye/${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  const folderWrong = await inspectComicContent(zip(folder), hawkeye, { units: [5] });
  assert.equal(folderWrong.ok, false);
  const root: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    root[`${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  const rootWrong = await inspectComicContent(zip(root), hawkeye, { units: [5] });
  assert.equal(rootWrong.ok, false);
  const rootOne = await inspectComicContent(zip(root), hawkeye, { units: [1] });
  assert.equal(rootOne.ok, true, rootOne.reason);
});

test("flat root pages require exact series and year proof", async () => {
  const cases: Array<{ title: Title; pageName: string }> = [
    {
      title: { id: "comic:civil-war-2006", name: "Civil War", year: 2006, kind: "comic", aliases: [], finished: true },
      pageName: "Civil War II 001 (2016)",
    },
    {
      title: { id: "comic:civil-war-ii-2016", name: "Civil War II", year: 2016, kind: "comic", aliases: [], finished: true },
      pageName: "Civil War 001 (2006)",
    },
    {
      title: { id: "comic:hawkeye-2012", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true },
      pageName: "Hawkeye 001 (2011)",
    },
  ];
  for (const item of cases) {
    const files: Record<string, Uint8Array> = {};
    for (let index = 1; index <= 4; index++)
      files[`${item.pageName} - ${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
    const report = await inspectComicContent(zip(files), item.title, { units: [1] });
    assert.equal(report.ok, false, item.pageName);
  }
});

test("of N count tags are not treated as issue numbers", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Hawkeye 001 of 5 (2012).cbz",
    "Hawkeye 001 (of 5) (2012).cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [label]: zip(pages("p", 4)) }),
      hawkeye,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
  for (const [label, unit] of [
    ["Hawkeye 001 of 1 (2012).cbz", 1],
    ["Hawkeye 002 of 2.cbz", 2],
    ["Hawkeye 005 of 5 (2012).cbz", 5],
  ] as const) {
    const report = await inspectComicContent(
      pack({ [label]: zip(pages("p", 4)) }),
      hawkeye,
      { units: [unit] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
});

test("finished comic +1 cover-year drift is consistent and release groups with spaces accepted", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const driftFiles: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    driftFiles[`Civil War 007 (2007)/${String(index).padStart(3, "0")}.jpg`] = strToU8(
      "p" + index,
    );
  driftFiles["Civil War 007 (2007)/ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Civil War</Series><Number>7</Number><Year>2007</Year><PageCount>4</PageCount></ComicInfo>",
  );
  const drift = await inspectComicContent(zip(driftFiles), civil, { units: [7] });
  assert.equal(drift.ok, true, drift.reason);
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const group = await inspectComicContent(
    pack({
      "Batman (2016) (Digital) (Son of Ultron-Empire) 001.cbz": zip(pages("p", 4)),
    }),
    batman,
    { units: [1] },
  );
  assert.equal(group.ok, true, group.reason);
});

test("exact-title folders with numbered pages are valid single issues", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    folder[`Hawkeye/${String(index).padStart(3, "0")}.jpg`] = strToU8("p" + index);
  const plain = await inspectComicContent(zip(folder), hawkeye, { units: [1] });
  assert.equal(plain.ok, true, plain.reason);
  const withInfo = await inspectComicContent(
    zip({ ...folder, "Hawkeye/ComicInfo.xml": info("Hawkeye", 1, 4, 2012) }),
    hawkeye,
    { units: [1] },
  );
  assert.equal(withInfo.ok, true, withInfo.reason);
});

test("ComicInfo Volume year allows a one-year difference but refuses two or more", async () => {
  const hawkeye: Title = { id: "comic:hawkeye-vol", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true };
  const oneYear = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Hawkeye</Series><Number>2</Number><Year>2013</Year><Volume>2013</Volume><PageCount>4</PageCount></ComicInfo>"),
  });
  assert.equal((await inspectComicContent(oneYear, hawkeye, { units: [2] })).ok, true);
  const twoYears = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8("<ComicInfo><Series>Hawkeye</Series><Number>2</Number><Year>2013</Year><Volume>2014</Volume><PageCount>4</PageCount></ComicInfo>"),
  });
  assert.equal((await inspectComicContent(twoYears, hawkeye, { units: [2] })).ok, false);
});

test("whole-run wording never hides missing single issues 001-040", async () => {
  const members: Record<string, Buffer> = {};
  for (let issue = 1; issue <= 40; issue++)
    members[`Y - The Last Man ${String(issue).padStart(3, "0")}.cbz`] = issueCbz(issue, 24);
  const archive = pack(members);
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  for (const releaseName of [
    "Y - The Last Man Complete Collection #1-60",
    "Y - The Last Man Collection #1-60",
    "Y - The Last Man Omnibus #1-60",
  ]) {
    const report = await inspectComicContent(archive, title, { units: wanted, releaseName });
    assert.equal(report.ok, false, releaseName);
    assert.match(report.reason ?? "", /missing issues 41/, releaseName);
  }
});

test("complete 001-060 single issues stay a normal issues result under whole-run names and dedupe", async () => {
  const members: Record<string, Buffer> = {};
  for (let issue = 1; issue <= 60; issue++)
    members[`Y - The Last Man ${String(issue).padStart(3, "0")}.cbz`] = issueCbz(issue, 24);
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  for (const releaseName of [
    "Y - The Last Man Complete Collection #1-60",
    "Y - The Last Man Collection #1-60",
    "Y - The Last Man Omnibus #1-60",
  ]) {
    const report = await inspectComicContent(pack(members), title, { units: wanted, releaseName });
    assert.equal(report.ok, true, `${releaseName}: ${report.reason}`);
    assert.equal(report.mode, "issues", releaseName);
    assert.equal(report.issues.length, 60, releaseName);
    assert.equal(report.candidates.length, 60, releaseName);
  }
  const withDuplicate = pack({
    ...members,
    "Y - The Last Man 001 duplicate.cbz": issueCbz(1, 24),
  });
  const deduped = await inspectComicContent(withDuplicate, title, {
    units: wanted,
    releaseName: "Y - The Last Man Complete Collection #1-60",
  });
  // Arbitrary duplicate issue candidates are refused instead of guessed.
  assert.equal(deduped.ok, false);
});

test("ten chapter folders of 130 pages stay an accepted edition in reading order", async () => {
  const folders: Record<string, Uint8Array> = {};
  for (let chapter = 1; chapter <= 10; chapter++)
    for (let page = 1; page <= 130; page++)
      folders[`Chapter ${chapter}/${String(page).padStart(3, "0")}.jpg`] = strToU8(`c${chapter}-${page}`);
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const report = await inspectComicContent(zip(folders), title, {
    units: wanted,
    releaseName: "Y - The Last Man Complete Collection",
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.equal(report.pages, 1300);
  assert.deepEqual(
    report.candidates.map((entry) => entry.path),
    Array.from({ length: 10 }, (_, index) => `Chapter ${index + 1}`),
  );
});

test("bare numbered parts with small pages and a gap are refused as missing issues", async () => {
  const folders: Record<string, Uint8Array> = {};
  for (let part = 1; part <= 50; part++)
    for (let page = 1; page <= 24; page++)
      folders[`${String(part).padStart(2, "0")}/${String(page).padStart(3, "0")}.jpg`] = strToU8("p");
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const report = await inspectComicContent(zip(folders), title, {
    units: wanted,
    releaseName: "Y - The Last Man Complete Collection",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing issues 51/);
});

test("single real book with extras or side folder is judged as one book", async () => {
  const rootPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 900; page++)
    rootPages[`${String(page).padStart(4, "0")}.jpg`] = strToU8("p" + page);
  const withInfo = zip({
    ...rootPages,
    "ComicInfo.xml": info("Y: The Last Man", 1, 900),
    "Extras/001.jpg": strToU8("e1"),
    "Extras/002.jpg": strToU8("e2"),
  });
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const report = await inspectComicContent(withInfo, title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.equal(report.pages, 900);
  assert.deepEqual(report.candidates.map((entry) => entry.path), [""]);

  const withoutInfo = zip({ ...rootPages, "Covers/001.jpg": strToU8("cover") });
  const bare = await inspectComicContent(withoutInfo, title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(bare.ok, true, bare.reason);
  assert.equal(bare.pages, 900);
  assert.deepEqual(bare.candidates.map((entry) => entry.path), [""]);

  const nested = pack({
    "Y The Last Man.cbz": zip({
      ...rootPages,
      "ComicInfo.xml": info("Y: The Last Man", 1, 900),
    }),
    "Extras/001.jpg": strToU8("e1"),
    "Covers/001.jpg": strToU8("c1"),
  });
  const nestedReport = await inspectComicContent(nested, title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(nestedReport.ok, true, nestedReport.reason);
  assert.equal(nestedReport.pages, 900);
  assert.deepEqual(nestedReport.candidates.map((entry) => entry.path), ["Y The Last Man.cbz"]);

  const sideFolder: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 900; page++)
    sideFolder[`${String(page).padStart(4, "0")}.jpg`] = strToU8("p" + page);
  sideFolder["Pinup/001.jpg"] = strToU8("pin");
  sideFolder["Pinup/002.jpg"] = strToU8("pin2");
  const sideReport = await inspectComicContent(zip(sideFolder), title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(sideReport.ok, true, sideReport.reason);
  assert.equal(sideReport.pages, 900);
  assert.deepEqual(sideReport.candidates.map((entry) => entry.path), [""]);
});

test("ComicInfo Number 1 is an edition number only on a big enough whole-run book", async () => {
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const bigBook = issueCbz(1, 900);
  const named = pack({ "Y The Last Man 001.cbz": bigBook });
  const accepted = await inspectComicContent(named, title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.mode, "edition");
  assert.equal(accepted.pages, 900);
  const small = pack({ "Y The Last Man 001.cbz": issueCbz(1, 24) });
  const refused = await inspectComicContent(small, title, {
    units: wanted,
    releaseName: "Y - The Last Man Omnibus (2002)",
  });
  assert.equal(refused.ok, false);
  const volumeLess = pack({ "Y The Last Man 001.cbz": bigBook });
  const acceptedVolumeLess = await inspectComicContent(volumeLess, title, {
    units: wanted,
    releaseName: "Y - The Last Man (2002)",
  });
  assert.equal(acceptedVolumeLess.ok, true, acceptedVolumeLess.reason);
});

test("one issue plus extras works and a wrong issue is still refused", async () => {
  const right = pack({
    "Y The Last Man 001.cbz": issueCbz(1, 4),
    "Extras/001.jpg": strToU8("e1"),
  });
  const ok = await inspectComicContent(right, title, {
    units: [1],
    releaseName: "Y: The Last Man #1 (2002)",
  });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.mode, "single");
  assert.equal(ok.pages, 4);
  const wrong = pack({
    "Y The Last Man 002.cbz": issueCbz(2, 4),
    "Extras/001.jpg": strToU8("e1"),
  });
  const refused = await inspectComicContent(wrong, title, {
    units: [1],
    releaseName: "Y: The Last Man #1 (2002)",
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? "", /wrong issue/);
});

test("wrapper folder or nested TPB and volume markers follow the release name", async () => {
  const miracle: Title = { id: "comic:mister-miracle", name: "Mister Miracle", year: 2017, kind: "comic", aliases: [], finished: true, released: 12 };
  const miraclePages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 320; page++) miraclePages[`Mister Miracle (TPB) (2019)/${String(page).padStart(4, "0")}.jpg`] = strToU8("m");
  const wanted12 = Array.from({ length: 12 }, (_, index) => index + 1);
  const wrapper = await inspectComicContent(zip(miraclePages), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle (TPB) (2019)",
  });
  assert.equal(wrapper.ok, true, wrapper.reason);
  assert.equal(wrapper.mode, "edition");
  assert.equal(wrapper.pages, 320);
  const nestedPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 320; page++) nestedPages[String(page).padStart(4, "0") + ".jpg"] = strToU8("m");
  const nested = await inspectComicContent(
    pack({ "Mister Miracle (TPB) (2019).cbz": zip(nestedPages) }),
    miracle,
    { units: wanted12, releaseName: "Mister Miracle (TPB) (2019)" },
  );
  assert.equal(nested.ok, true, nested.reason);
  assert.equal(nested.pages, 320);

  const days: Title = { id: "comic:30-days", name: "30 Days of Night", year: 2002, kind: "comic", aliases: [], finished: true, released: 3 };
  const daysPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 100; page++) daysPages[`30 Days of Night/${String(page).padStart(3, "0")}.jpg`] = strToU8("d");
  const daysReport = await inspectComicContent(zip(daysPages), days, {
    units: [1, 2, 3],
    releaseName: "30 Days of Night (2002)",
  });
  assert.equal(daysReport.ok, true, daysReport.reason);
  assert.equal(daysReport.pages, 100);

  const hawkeye: Title = { id: "comic:hawkeye-saga", name: "Hawkeye", year: 2012, kind: "comic", aliases: [], finished: true, released: 22 };
  const sagaPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 500; page++) sagaPages[`Hawkeye Saga Edition/${String(page).padStart(3, "0")}.jpg`] = strToU8("h");
  const saga = await inspectComicContent(zip(sagaPages), hawkeye, {
    units: Array.from({ length: 22 }, (_, index) => index + 1),
    releaseName: "Hawkeye Saga Edition (2012)",
  });
  assert.equal(saga.ok, true, saga.reason);
  assert.equal(saga.pages, 500);

  const young: Title = { id: "comic:young-avengers", name: "Young Avengers", year: 2005, kind: "comic", aliases: [], finished: true, released: 12 };
  const youngPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 350; page++) youngPages[`Young Avengers Ultimate Collection/${String(page).padStart(3, "0")}.jpg`] = strToU8("y");
  const ultimate = await inspectComicContent(zip(youngPages), young, {
    units: wanted12,
    releaseName: "Young Avengers Ultimate Collection (2005)",
  });
  assert.equal(ultimate.ok, true, ultimate.reason);
  assert.equal(ultimate.pages, 350);
});

test("wrapper refusals: Vol 2+, declared range, too few pages, release Vol 1 for longer run", async () => {
  const miracle: Title = { id: "comic:mister-miracle2", name: "Mister Miracle", year: 2017, kind: "comic", aliases: [], finished: true, released: 12 };
  const wanted12 = Array.from({ length: 12 }, (_, index) => index + 1);
  const makePages = (folder: string, pages: number) => {
    const files: Record<string, Uint8Array> = {};
    for (let page = 1; page <= pages; page++) files[`${folder}/${String(page).padStart(4, "0")}.jpg`] = strToU8("x");
    return zip(files);
  };
  const vol2 = await inspectComicContent(makePages("Mister Miracle (TPB) Vol. 2 (2019)", 320), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle (TPB) (2019)",
  });
  assert.equal(vol2.ok, false);
  const declaredRange = await inspectComicContent(makePages("Mister Miracle (TPB) (2019)", 900), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle Vol. 1-5 (2019)",
  });
  assert.equal(declaredRange.ok, false);
  assert.match(declaredRange.reason ?? "", /missing volume/);
  const tooFew = await inspectComicContent(makePages("Mister Miracle (TPB) (2019)", 100), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle (TPB) (2019)",
  });
  assert.equal(tooFew.ok, false);
  assert.match(tooFew.reason ?? "", /tiny page count/);
  const releaseVol1 = await inspectComicContent(makePages("Mister Miracle Vol. 1 (2019)", 320), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle Vol. 1 (2019)",
  });
  assert.equal(releaseVol1.ok, false);
  const leafVol1Allowed = await inspectComicContent(makePages("Mister Miracle Vol. 1 (2019)", 320), miracle, {
    units: wanted12,
    releaseName: "Mister Miracle (2019)",
  });
  assert.equal(leafVol1Allowed.ok, true, leafVol1Allowed.reason);
});

test("Ultimate Fantastic Four Vol. 1-11 volume files are accepted and a missing volume refused", async () => {
  const title: Title = { id: "comic:uff", name: "Ultimate Fantastic Four", year: 2004, kind: "comic", aliases: [], finished: true, released: 60 };
  const wanted = Array.from({ length: 60 }, (_, index) => index + 1);
  const members: Record<string, Buffer> = {};
  for (let volume = 1; volume <= 11; volume++) {
    const pages: Record<string, Uint8Array> = {};
    for (let page = 1; page <= 140; page++) pages[String(page).padStart(3, "0") + ".jpg"] = strToU8("v");
    members[`Ultimate Fantastic Four Vol. ${volume}.cbz`] = zip(pages);
  }
  const all = await inspectComicContent(pack(members), title, {
    units: wanted,
    releaseName: "Ultimate Fantastic Four Vol. 1-11 (2004)",
  });
  assert.equal(all.ok, true, all.reason);
  assert.equal(all.mode, "edition");
  assert.equal(all.pages, 1540);
  assert.deepEqual(all.volumes, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const { ["Ultimate Fantastic Four Vol. 5.cbz"]: _missing, ...rest } = members;
  const missing = await inspectComicContent(pack(rest), title, {
    units: wanted,
    releaseName: "Ultimate Fantastic Four Vol. 1-11 (2004)",
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason ?? "", /missing volume 5/);
});

test("collected-edition titles match their series part and allow earlier series years", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-collected",
    name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: true,
    released: 22,
  };
  const mk = (series: string, volume: number, year: number, pages: number, number = 1) => {
    const files: Record<string, Uint8Array> = {};
    for (let page = 1; page <= pages; page++) files[String(page).padStart(4, "0") + ".jpg"] = strToU8("p");
    files["ComicInfo.xml"] = strToU8(
      `<ComicInfo><Series>${series}</Series><Number>${number}</Number><Year>${year}</Year><Volume>${volume}</Volume><PageCount>${pages}</PageCount></ComicInfo>`,
    );
    return zip(files);
  };
  for (const series of ["Hawkeye", "Hawkeye: The Saga of Barton and Bishop"]) {
    const report = await inspectComicContent(mk(series, 2012, 2012, 500), hawkeye, {
      units: [1],
      releaseName: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
    });
    assert.equal(report.ok, true, `${series}: ${report.reason}`);
    assert.equal(report.mode, "edition");
    assert.equal(report.pages, 500);
  }
  for (const series of ["Avengers", "Captain Marvel"]) {
    const report = await inspectComicContent(mk(series, 2012, 2012, 500), hawkeye, {
      units: [1],
      releaseName: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
    });
    assert.equal(report.ok, false, series);
  }
  const laterVolume = await inspectComicContent(mk("Hawkeye", 2023, 2012, 500), hawkeye, {
    units: [1],
    releaseName: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
  });
  assert.equal(laterVolume.ok, false);
  const ordinary: Title = { id: "comic:monsters-strict", name: "Monsters", year: 2020, kind: "comic", aliases: [], finished: true, released: 4 };
  const monsters = mk("Monsters Unleashed", 2020, 2020, 60, 1);
  assert.equal((await inspectComicContent(monsters, ordinary, { units: [1] })).ok, false);
});

test("long-running finished series accept consistent later cover years and reject mismatch", async () => {
  const wicked: Title = {
    id: "comic:wicked-divine-2014",
    name: "The Wicked + The Divine",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const withYear = (series: string, number: number, year: number) =>
    zip({
      ...pages("p", 4),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>${series}</Series><Number>${number}</Number><Year>${year}</Year><PageCount>4</PageCount></ComicInfo>`,
      ),
    });
  const accepted = await inspectComicContent(
    pack({
      "The Wicked + The Divine 023 (2017).cbz": withYear(
        "The Wicked + The Divine",
        23,
        2017,
      ),
    }),
    wicked,
    { units: [23] },
  );
  assert.equal(accepted.ok, true, accepted.reason);
  const mismatch = await inspectComicContent(
    pack({
      "The Wicked + The Divine 023 (2017).cbz": withYear(
        "The Wicked + The Divine",
        23,
        2018,
      ),
    }),
    wicked,
    { units: [23] },
  );
  assert.equal(mismatch.ok, false);
  const doomsday: Title = {
    id: "comic:doomsday-clock-2017",
    name: "Doomsday Clock",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const doomsdayReport = await inspectComicContent(
    pack({
      "Doomsday Clock 012 (2019).cbz": withYear("Doomsday Clock", 12, 2019),
    }),
    doomsday,
    { units: [12] },
  );
  assert.equal(doomsdayReport.ok, true, doomsdayReport.reason);
});

test("volume label after series with explicit issue is issue 1 while volume-only stays refused", async () => {
  const xmen: Title = {
    id: "comic:x-men-1991",
    name: "X-Men",
    year: 1991,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const issue = (number: number, year: number) =>
    zip({
      ...pages("p", 4),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>X-Men</Series><Number>${number}</Number><Year>${year}</Year><PageCount>4</PageCount></ComicInfo>`,
      ),
    });
  const accepted = await inspectComicContent(
    pack({ "X-Men Vol. 1 #001 (1991).cbz": issue(1, 1991) }),
    xmen,
    { units: [1] },
  );
  assert.equal(accepted.ok, true, accepted.reason);
  const packAccepted = await inspectComicContent(
    pack({
      "X-Men Vol. 1 #001 (1991).cbz": issue(1, 1991),
      "X-Men #002 (1992).cbz": issue(2, 1992),
    }),
    xmen,
    { units: [1, 2] },
  );
  assert.equal(packAccepted.ok, true, packAccepted.reason);
  assert.equal(packAccepted.mode, "issues");
  const volumeOnly = await inspectComicContent(
    pack({ "X-Men v01.cbz": zip(pages("p", 30)) }),
    xmen,
    { units: [1] },
  );
  assert.equal(volumeOnly.ok, false);
});

test("range files enforce exact series and year proof", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongYear = await inspectComicContent(
    pack({
      "Saga #001-006 (2001).cbz": zip({
        ...pages("p", 100),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Saga</Series><Number>1</Number><Year>2001</Year><PageCount>100</PageCount></ComicInfo>",
        ),
      }),
    }),
    saga,
    { units: [1, 2, 3, 4, 5, 6] },
  );
  assert.equal(wrongYear.ok, false);
  assert.match(wrongYear.reason ?? "", /wrong issue/);
  const xmen: Title = {
    id: "comic:x-men-2004",
    name: "X-Men",
    year: 2004,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongSeries = await inspectComicContent(
    pack({ "Immortal X-Men #001-006 (2022).cbz": zip(pages("p", 100)) }),
    xmen,
    { units: [1, 2, 3, 4, 5, 6] },
  );
  assert.equal(wrongSeries.ok, false);
  assert.match(wrongSeries.reason ?? "", /different work/);
});

test("folder page names establishing another series or conflicting year are refused", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrongPages: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 20; page++)
    wrongPages[
      `Saga #001 (2012)/Nightwing ${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  const wrongSeries = await inspectComicContent(zip(wrongPages), saga, {
    units: [1],
  });
  assert.equal(wrongSeries.ok, false);
  assert.match(wrongSeries.reason ?? "", /different work/);
  const wrongYear: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    wrongYear[
      `Saga #001 (2012)/Saga ${String(page).padStart(3, "0")} (2016).jpg`
    ] = strToU8("p" + page);
  const yearReport = await inspectComicContent(zip(wrongYear), saga, {
    units: [1],
  });
  assert.equal(yearReport.ok, false);
  assert.match(yearReport.reason ?? "", /wrong issue/);
});

test("flat named root pages require an explicit matching year", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const [title, label] of [
    [civil, "Civil War 001"],
    [hawkeye, "Hawkeye 001"],
  ] as const) {
    const files: Record<string, Uint8Array> = {};
    for (let page = 1; page <= 4; page++)
      files[`${label} - ${String(page).padStart(3, "0")}.jpg`] = strToU8(
        "p" + page,
      );
    const report = await inspectComicContent(zip(files), title, {
      units: [1],
    });
    assert.equal(report.ok, false, label);
  }
  const dated: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    dated[`Civil War 001 (2006) - ${String(page).padStart(3, "0")}.jpg`] =
      strToU8("p" + page);
  assert.equal(
    (await inspectComicContent(zip(dated), civil, { units: [1] })).ok,
    true,
  );
});

test("range year spans conflict with launch year and accept valid spans", async () => {
  const boys: Title = {
    id: "comic:the-boys-2006",
    name: "The Boys",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wanted = Array.from({ length: 72 }, (_, index) => index + 1);
  const oldSpan = await inspectComicContent(
    pack({
      "The Boys 001-072 (1995-1999).cbz": zip(pages("p", 1080)),
    }),
    boys,
    { units: wanted },
  );
  assert.equal(oldSpan.ok, false);
  assert.match(oldSpan.reason ?? "", /wrong issue/);
  const validSpan = await inspectComicContent(
    pack({
      "The Boys Vol. 1 001-072 (2006-2012).cbz": zip(pages("p", 1080)),
    }),
    boys,
    { units: wanted },
  );
  assert.equal(validSpan.ok, true, validSpan.reason);
  assert.equal(validSpan.mode, "edition");
});

test("range files reject ComicInfo Number outside requested range", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = (number: number) =>
    pack({
      "Saga 001-006 (2012).cbz": zip({
        ...pages("p", 100),
        "ComicInfo.xml": strToU8(
          `<ComicInfo><Series>Saga</Series><Number>${number}</Number><Year>2012</Year><PageCount>100</PageCount></ComicInfo>`,
        ),
      }),
    });
  const wrongNumber = await inspectComicContent(archive(7), saga, {
    units: [1, 2, 3, 4, 5, 6],
  });
  assert.equal(wrongNumber.ok, false);
  assert.match(wrongNumber.reason ?? "", /wrong issue/);
  const matchingNumber = await inspectComicContent(archive(1), saga, {
    units: [1, 2, 3, 4, 5, 6],
  });
  assert.equal(matchingNumber.ok, true, matchingNumber.reason);
});

test("volume label with bare issue number is accepted as that issue", async () => {
  const xmen: Title = {
    id: "comic:x-men-1991",
    name: "X-Men",
    year: 1991,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "X-Men Vol. 1 001 (1991).cbz": zip(pages("p", 4)) }),
    xmen,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "single");
});

test("far-future issue one relaunch year is refused for an older finished run", async () => {
  const ultimate: Title = {
    id: "comic:ultimate-spider-man-2000",
    name: "Ultimate Spider-Man",
    year: 2000,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Ultimate Spider-Man 001 (2024).cbz": zip(pages("p", 4)),
    }),
    ultimate,
    { units: [1] },
  );
  assert.equal(report.ok, false);
});

test("folder page filename issue must match requested unit", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folder: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    folder[
      `Saga/Saga 002 (2012) - ${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  const wrong = await inspectComicContent(zip(folder), saga, { units: [1] });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason ?? "", /wrong issue/);
  const right = await inspectComicContent(zip(folder), saga, { units: [2] });
  assert.equal(right.ok, true, right.reason);
});

test("nested archive filename contradicting ComicInfo is refused", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Nightwing.cbz": zip({
        ...pages("p", 4),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Saga</Series><Number>1</Number><Year>2012</Year><PageCount>4</PageCount></ComicInfo>",
        ),
      }),
    }),
    saga,
    { units: [1] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("annual and special issues are refused as ordinary issue one", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Saga #001 (Annual) (2014).cbz",
    "Saga 001 Special (2014).cbz",
    "Saga #001 (Annual) (2012).cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [label]: zip(pages("p", 4)) }),
      saga,
      { units: [1] },
    );
    assert.equal(report.ok, false, label);
  }
});

test("multi-issue pack folder page names must not contradict the series", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 20; page++)
    files[
      `Saga #001 (2012)/Nightwing ${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  for (let page = 1; page <= 20; page++)
    files[`Saga #002 (2012)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const report = await inspectComicContent(zip(files), saga, {
    units: [1, 2],
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("parenthetical year directly after series must match title year", async () => {
  const asm: Title = {
    id: "comic:amazing-spider-man-2018",
    name: "Amazing Spider-Man",
    year: 2018,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wrong = await inspectComicContent(
    pack({
      "Amazing Spider-Man (2022) #010 (2022).cbz": zip(pages("p", 4)),
    }),
    asm,
    { units: [10] },
  );
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason ?? "", /wrong issue/);
  const right = await inspectComicContent(
    pack({
      "Amazing Spider-Man (2018) #010 (2018).cbz": zip(pages("p", 4)),
    }),
    asm,
    { units: [10] },
  );
  assert.equal(right.ok, true, right.reason);
});

test("far-future cover year is refused for a finished run", async () => {
  const y: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man"],
    finished: true,
  };
  const future = await inspectComicContent(
    pack({ "Y The Last Man #060 (2026).cbz": zip(pages("p", 4)) }),
    y,
    { units: [60] },
  );
  assert.equal(future.ok, false);
  assert.match(future.reason ?? "", /wrong issue/);
  const inRun = await inspectComicContent(
    pack({ "Y The Last Man #060 (2008).cbz": zip(pages("p", 4)) }),
    y,
    { units: [60] },
  );
  assert.equal(inRun.ok, true, inRun.reason);
});

test("Daredevil v8 run number does not override explicit issue one", async () => {
  const daredevil: Title = {
    id: "comic:daredevil-2022",
    name: "Daredevil",
    year: 2022,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = pack({
    "Daredevil v8 001 (2022) (Digital).cbz": zip(pages("p", 4)),
  });
  const one = await inspectComicContent(archive, daredevil, { units: [1] });
  assert.equal(one.ok, true, one.reason);
  const eight = await inspectComicContent(archive, daredevil, { units: [8] });
  assert.equal(eight.ok, false);
});

test("range folders with cover year spans and inner page names are accepted", async () => {
  const nightwing: Title = {
    id: "comic:nightwing-2016",
    name: "Nightwing",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const nightwingFiles: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 105; page++)
    nightwingFiles[
      `Nightwing (2016) #101-107 (2022-2023)/${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  const nightwingReport = await inspectComicContent(
    zip(nightwingFiles),
    nightwing,
    { units: [101, 102, 103, 104, 105, 106, 107] },
  );
  assert.equal(nightwingReport.ok, true, nightwingReport.reason);
  assert.equal(nightwingReport.mode, "edition");

  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const batmanFiles: Record<string, Uint8Array> = {};
  for (let issue = 1; issue <= 3; issue++)
    for (let page = 1; page <= 15; page++)
      batmanFiles[
        `Batman (2016) #001-003 (2016)/Batman ${String(issue).padStart(3, "0")}-${String(page).padStart(2, "0")}.jpg`
      ] = strToU8("b" + issue + "-" + page);
  const batmanReport = await inspectComicContent(zip(batmanFiles), batman, {
    units: [1, 2, 3],
  });
  assert.equal(batmanReport.ok, true, batmanReport.reason);
  assert.equal(batmanReport.mode, "edition");
});

test("generic Scans subfolders inside nested issue archives are accepted", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const inner = (issue: number) => {
    const files: Record<string, Uint8Array> = {};
    for (let page = 1; page <= 4; page++)
      files[`Scans/${String(issue).padStart(3, "0")}-0${page}.jpg`] = strToU8(
        "p" + page,
      );
    return zip(files);
  };
  const report = await inspectComicContent(
    pack({
      "Batman 001 (2016).cbz": inner(1),
      "Batman 002 (2016).cbz": inner(2),
    }),
    batman,
    { units: [1, 2] },
  );
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "issues");
});

test("edition subtitle brackets like Rebirth are metadata", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({ "Batman (Rebirth) #001 (2016).cbz": zip(pages("p", 4)) }),
    batman,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("page-name year checks use the requested issue number", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const sagaFolder: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    sagaFolder[
      `Saga/Saga 023 (2017) - ${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  const sagaReport = await inspectComicContent(zip(sagaFolder), saga, {
    units: [23],
  });
  assert.equal(sagaReport.ok, true, sagaReport.reason);
  const wicked: Title = {
    id: "comic:wicked-divine-2014",
    name: "The Wicked + The Divine",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wickedFolder: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    wickedFolder[
      `The Wicked + The Divine 023 (2017)/The Wicked + The Divine 023 (2017) - ${String(page).padStart(3, "0")}.jpg`
    ] = strToU8("p" + page);
  const wickedReport = await inspectComicContent(zip(wickedFolder), wicked, {
    units: [23],
  });
  assert.equal(wickedReport.ok, true, wickedReport.reason);
});

test("lowercase foreign page series names are rejected in single and multi packs", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const single: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    single[`Saga #001 (2012)/nightwing ${String(page).padStart(3, "0")}.jpg`] =
      strToU8("p" + page);
  const singleReport = await inspectComicContent(zip(single), saga, {
    units: [1],
  });
  assert.equal(singleReport.ok, false);
  assert.match(singleReport.reason ?? "", /different work/);
  const multi: Record<string, Uint8Array> = { ...single };
  for (let page = 1; page <= 20; page++)
    multi[`Saga #002 (2012)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const multiReport = await inspectComicContent(zip(multi), saga, {
    units: [1, 2],
  });
  assert.equal(multiReport.ok, false);
  assert.match(multiReport.reason ?? "", /different work/);
});

test("range ComicInfo years and issue numbers inside the declared span are accepted", async () => {
  const boys: Title = {
    id: "comic:the-boys-2006",
    name: "The Boys",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wanted = Array.from({ length: 72 }, (_, index) => index + 1);
  for (const [year, number] of [
    [2012, 1],
    [2012, 72],
    [2006, 72],
  ] as const) {
    const report = await inspectComicContent(
      pack({
        "The Boys Vol. 1 001-072 (2006-2012).cbz": zip({
          ...pages("p", 1080),
          "ComicInfo.xml": strToU8(
            `<ComicInfo><Series>The Boys</Series><Number>${number}</Number><Year>${year}</Year><PageCount>1080</PageCount></ComicInfo>`,
          ),
        }),
      }),
      boys,
      { units: wanted },
    );
    assert.equal(report.ok, true, `${year} #${number}: ${report.reason}`);
  }
});

test("collection and edition paths require exact series proof", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const folder: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 45; page++)
    folder[`Nightwing (2016)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const folderReport = await inspectComicContent(zip(folder), saga, {
    units: [1, 2, 3],
  });
  assert.equal(folderReport.ok, false);
  assert.match(folderReport.reason ?? "", /different work/);
  const nestedReport = await inspectComicContent(
    pack({ "Nightwing (2016).cbz": zip(pages("p", 45)) }),
    saga,
    { units: [1, 2, 3] },
  );
  assert.equal(nestedReport.ok, false);
  assert.match(nestedReport.reason ?? "", /different work/);
});

test("unknown chapter ordinals from another title do not match by order", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Nightwing - Chapter One (2016).cbz": zip(pages("a", 4)),
      "Nightwing - Chapter Two (2016).cbz": zip(pages("b", 4)),
    }),
    saga,
    { units: [1, 2] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("collected volume sets require the exact collection title", async () => {
  const young: Title = {
    id: "comic:young-avengers-collection",
    name: "Young Avengers Ultimate Collection (TPB)",
    year: 2010,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Avengers Ultimate Collection Vol. 1.cbz": zip(pages("a", 180)),
      "Avengers Ultimate Collection Vol. 2.cbz": zip(pages("b", 180)),
    }),
    young,
    { units: Array.from({ length: 12 }, (_, index) => index + 1) },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("explicit volume two or TPB two is refused as volume one", async () => {
  const young: Title = {
    id: "comic:young-avengers-collection",
    name: "Young Avengers Ultimate Collection (TPB)",
    year: 2010,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Young Avengers Ultimate Collection v02 (2010).cbz",
    "Young Avengers Ultimate Collection TPB 2 (2010).cbz",
  ]) {
    const report = await inspectComicContent(
      pack({ [label]: zip(pages("p", 180)) }),
      young,
      { units: Array.from({ length: 12 }, (_, index) => index + 1) },
    );
    assert.equal(report.ok, false, label);
    assert.match(report.reason ?? "", /missing volume 1/, label);
  }
});

test("annual parent folders are detected anywhere in the path", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    files[`Saga Annual/Scans/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const report = await inspectComicContent(zip(files), saga, { units: [1] });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("nested chapter ordinals require a matching parent series folder", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const accepted = await inspectComicContent(
    pack({
      "Saga/Chapter One.cbz": zip(pages("a", 4)),
      "Saga/Chapter Two.cbz": zip(pages("b", 4)),
    }),
    saga,
    { units: [1, 2] },
  );
  assert.equal(accepted.ok, true, accepted.reason);
  assert.deepEqual(accepted.issues, [1, 2]);
  const wrongParent = await inspectComicContent(
    pack({
      "Nightwing/Chapter One.cbz": zip(pages("a", 4)),
      "Nightwing/Chapter Two.cbz": zip(pages("b", 4)),
    }),
    saga,
    { units: [1, 2] },
  );
  assert.equal(wrongParent.ok, false);
  assert.match(wrongParent.reason ?? "", /different work/);
});

test("collected creator wording matches its exact series part", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-collected-wording",
    name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 60; page++)
    files[`Hawkeye (TPB)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const accepted = await inspectComicContent(zip(files), hawkeye, {
    units: [1],
  });
  assert.equal(accepted.ok, true, accepted.reason);
  const wrong: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 60; page++)
    wrong[`Avengers (TPB)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const rejected = await inspectComicContent(zip(wrong), hawkeye, {
    units: [1],
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason ?? "", /different work/);
});

test("edition and volume members with earlier years are refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const wanted = Array.from({ length: 12 }, (_, index) => index + 1);
  const single = await inspectComicContent(
    pack({ "Batman Vol. 1 (1990).cbz": zip(pages("p", 200)) }),
    batman,
    { units: wanted, releaseName: "Batman The Complete Collection (2017)" },
  );
  assert.equal(single.ok, false);
  assert.match(single.reason ?? "", /wrong issue/);
  const volumes = await inspectComicContent(
    pack({
      "Batman Vol. 1 (1990).cbz": zip(pages("a", 200)),
      "Batman Vol. 2 (1991).cbz": zip(pages("b", 200)),
    }),
    batman,
    { units: wanted, releaseName: "Batman Omnibus Collection" },
  );
  assert.equal(volumes.ok, false);
  assert.match(volumes.reason ?? "", /wrong issue/);
});

test("declared range cannot claim an issue absent from page labels", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const pagesByName: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 40; page++)
    pagesByName[`Batman 001-${String(page).padStart(2, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const report = await inspectComicContent(
    pack({ "Batman #001-002 (2016).cbz": zip(pagesByName) }),
    batman,
    { units: [2] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("four-digit issue number is accepted", async () => {
  const action: Title = {
    id: "comic:action-comics-2016",
    name: "Action Comics",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Action Comics 1000 (2018) (Digital) (Zone-Empire).cbz": zip(
        pages("p", 4),
      ),
    }),
    action,
    { units: [1000] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("folder series year does not override valid inner issue cover drift", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const report = await inspectComicContent(
    pack({
      "Batman (2016)/Batman 025 (2018) (Digital) (Zone-Empire).cbz": zip(
        pages("p", 4),
      ),
    }),
    batman,
    { units: [25] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("shortened collected title omitting creators matches series part", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-collected-short",
    name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Hawkeye - The Saga of Barton and Bishop (TPB) (2021).cbz": zip(
        pages("p", 500),
      ),
    }),
    hawkeye,
    { units: Array.from({ length: 22 }, (_, index) => index + 1) },
  );
  assert.equal(report.ok, true, report.reason);
});

test("annual release names reject root CBZ issues", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2017</Year><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, batman, {
    units: [1],
    releaseName: "Batman Annual #1 (2017)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("collected root CBZ with release volume two requires volume one", async () => {
  const walking: Title = {
    id: "comic:walking-dead-compendium",
    name: "The Walking Dead Compendium (TPB)",
    year: 2009,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 1060),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>The Walking Dead</Series><Number>2</Number><Year>2012</Year><PageCount>1060</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, walking, {
    units: [1, 2, 3, 4],
    releaseName: "Vol. 2",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing volume 1/);
});

test("Epic Collection root CBZ matches its series part", async () => {
  const amazing: Title = {
    id: "comic:amazing-spider-man-epic",
    name: "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 400),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Amazing Spider-Man</Series><Number>1</Number><Year>2014</Year><Volume>1</Volume><PageCount>400</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, amazing, { units: [1] });
  assert.equal(report.ok, true, report.reason);
});

test("root edition scanning a year earlier than launch is refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 60),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2011</Year><PageCount>60</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, batman, {
    units: [1, 2, 3],
    releaseName: "Batman #1-3 (2011-2012)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /year does not match|wrong issue/);
});

test("collected release story must match title story", async () => {
  const hush: Title = {
    id: "comic:batman-hush-tpb",
    name: "Batman: Hush (TPB)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 368),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>1988</Year><PageCount>368</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, hush, {
    units: Array.from({ length: 12 }, (_, index) => index + 1),
    releaseName: "Batman - The Long Halloween (2019)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("TPB release is refused for a single-issue request", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 176),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2017</Year><PageCount>176</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, batman, {
    units: [1],
    releaseName: "Batman Vol. 1 - I Am Gotham (TPB) (2017)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("collected title explicit volume mismatch is refused", async () => {
  const owls: Title = {
    id: "comic:batman-city-of-owls-tpb",
    name: "Batman Vol. 2: The City of Owls (TPB)",
    year: 2013,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 120),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2013</Year><PageCount>120</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, owls, {
    units: [1],
    releaseName: "Batman Vol. 1 - The Court of Owls (2012)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("root declared range cannot claim unproven units", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 60; page++)
    files[`Batman 001-${String(page).padStart(2, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  files["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2016</Year><PageCount>60</PageCount></ComicInfo>",
  );
  const report = await inspectComicContent(zip(files), batman, {
    units: [1, 2, 3],
    releaseName: "Batman #1-3 (2016)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing issues 2/);
});

test("leading The on exact title is optional but partial titles still refuse", async () => {
  const amazing: Title = {
    id: "comic:amazing-spider-man-2018",
    name: "The Amazing Spider-Man",
    year: 2018,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const root = zip({
    ...pages("p", 4),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Amazing Spider-Man</Series><Number>1</Number><Year>2018</Year><PageCount>4</PageCount></ComicInfo>",
    ),
  });
  assert.equal(
    (await inspectComicContent(root, amazing, { units: [1] })).ok,
    true,
  );
  const file = await inspectComicContent(
    pack({ "Amazing Spider-Man 001 (2018).cbz": zip(pages("p", 4)) }),
    amazing,
    { units: [1] },
  );
  assert.equal(file.ok, true, file.reason);
  const partial = await inspectComicContent(
    pack({ "Spider-Man 001 (2018).cbz": zip(pages("p", 4)) }),
    amazing,
    { units: [1] },
  );
  assert.equal(partial.ok, false);
});

test("root multi-issue edition later relaunch year is refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const [year, span] of [
    [2018, "2018-2019"],
    [2020, "2020-2021"],
  ] as const) {
    const archive = zip({
      ...pages("p", 60),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>Batman</Series><Number>1</Number><Year>${year}</Year><PageCount>60</PageCount></ComicInfo>`,
      ),
    });
    const report = await inspectComicContent(archive, batman, {
      units: [1, 2, 3],
      releaseName: `Batman #1-3 (${span})`,
    });
    assert.equal(report.ok, false, `${year}`);
    assert.match(report.reason ?? "", /year does not match|wrong issue/);
  }
});

test("matching collected volume and optional The subtitle are accepted", async () => {
  const owls: Title = {
    id: "comic:batman-city-of-owls-tpb",
    name: "Batman Vol. 2: The City of Owls (TPB)",
    year: 2013,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 120),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2013</Year><PageCount>120</PageCount></ComicInfo>",
    ),
  });
  for (const releaseName of [
    "Batman Vol. 2 - The City of Owls (2013)",
    "Batman Vol. 2 - The City of Owls (TPB) (2013)",
    "Batman Vol. 2 - City of Owls (2013)",
  ]) {
    const report = await inspectComicContent(archive, owls, {
      units: [1],
      releaseName,
    });
    assert.equal(report.ok, true, `${releaseName}: ${report.reason}`);
  }
  const file = await inspectComicContent(
    pack({
      "Batman Vol. 2 - City of Owls (2013).cbz": zip(pages("p", 120)),
    }),
    owls,
    { units: [1] },
  );
  assert.equal(file.ok, true, file.reason);
});

test("compact run marker before explicit issue is accepted", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const issue = () =>
    zip({
      ...pages("p", 4),
      "ComicInfo.xml": strToU8(
        "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2016</Year><PageCount>4</PageCount></ComicInfo>",
      ),
    });
  const nested = await inspectComicContent(
    pack({ "Batman v3 #1 (2016) (Digital).cbz": issue() }),
    batman,
    { units: [1] },
  );
  assert.equal(nested.ok, true, nested.reason);
  const folderFiles: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 4; page++)
    folderFiles[`Batman v3 #1 (2016) (Digital)/${String(page).padStart(3, "0")}.jpg`] =
      strToU8("p" + page);
  folderFiles["Batman v3 #1 (2016) (Digital)/ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2016</Year><PageCount>4</PageCount></ComicInfo>",
  );
  const folder = await inspectComicContent(zip(folderFiles), batman, {
    units: [1],
  });
  assert.equal(folder.ok, true, folder.reason);
});

test("root edition rejects wrong year for any ComicInfo issue in range", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 60),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>2</Number><Year>2011</Year><PageCount>60</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, batman, {
    units: [1, 2, 3],
    releaseName: "Batman #1-3 (2016)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /year does not match|wrong issue/);
});

test("deluxe collected release with optional The matches title", async () => {
  const killing: Title = {
    id: "comic:killing-joke-deluxe",
    name: "Batman: The Killing Joke Deluxe Edition",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip(pages("p", 70));
  const report = await inspectComicContent(archive, killing, {
    units: [1],
    releaseName: "Batman: The Killing Joke - The Deluxe Edition (2019) (Digital)",
  });
  assert.equal(report.ok, true, report.reason);
});

test("ComicInfo Title contradicting collected story is refused", async () => {
  const hush: Title = {
    id: "comic:batman-hush-tpb",
    name: "Batman: Hush (TPB)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 200),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Title>Batman: Year One</Title><Number>1</Number><Year>2019</Year><PageCount>200</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, hush, {
    units: [1],
    releaseName: "Batman: Hush (2019) (Digital)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("collected folder may use series start year instead of edition year", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-collected-short",
    name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const files: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 350; page++)
    files[`Hawkeye (2012) (TPB)/${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "p" + page,
    );
  const report = await inspectComicContent(zip(files), hawkeye, {
    units: [1],
    releaseName:
      "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
  });
  assert.equal(report.ok, true, report.reason);
});

test("dotted vN run markers are accepted with explicit issue", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const issue = (series: string, year: number) =>
    zip({
      ...pages("p", 4),
      "ComicInfo.xml": strToU8(
        `<ComicInfo><Series>${series}</Series><Number>1</Number><Year>${year}</Year><PageCount>4</PageCount></ComicInfo>`,
      ),
    });
  for (const label of ["Batman v.3 #1 (2016).cbz", "Batman v. 3 #1 (2016).cbz"]) {
    const report = await inspectComicContent(
      pack({ [label]: issue("Batman", 2016) }),
      batman,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
  const vaderReport = await inspectComicContent(
    pack({ "Darth Vader v.01 #1 (2017).cbz": issue("Darth Vader", 2017) }),
    vader,
    { units: [1] },
  );
  assert.equal(vaderReport.ok, true, vaderReport.reason);
});

test("Deluxe series single issue uses single-issue page floor", async () => {
  const walking: Title = {
    id: "comic:walking-dead-deluxe",
    name: "The Walking Dead Deluxe",
    year: 2020,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const report = await inspectComicContent(
    pack({ "The Walking Dead Deluxe #2 (2020).cbz": zip(pages("p", 22)) }),
    walking,
    { units: [2] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("cover-count variant metadata is not treated as an extra file", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman 001 (2016) (2 covers) (Digital).cbz": zip(pages("a", 4)),
      "Batman 002 (2016) (Digital).cbz": zip(pages("b", 4)),
    }),
    batman,
    { units: [1, 2] },
  );
  assert.equal(report.ok, true, report.reason);
  assert.deepEqual(report.issues, [1, 2]);
});

test("inner archive name contradicting collected release is refused", async () => {
  const owls: Title = {
    id: "comic:batman-city-of-owls-tpb",
    name: "Batman Vol. 2: The City of Owls (TPB)",
    year: 2013,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman Vol. 1 - Hush (2013).cbz": zip(pages("p", 120)),
    }),
    owls,
    { units: [1], releaseName: "Batman Vol. 2 - The City of Owls (2013)" },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue|different work/);
});

test("TPB volume one inside wrapper folder covers requested run", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Wrapper/Batman Vol. 1 - I Am Gotham (TPB) (2017).cbz": zip({
        ...pages("p", 176),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2017</Year><PageCount>176</PageCount></ComicInfo>",
        ),
      }),
    }),
    batman,
    {
      units: [1, 2, 3, 4, 5, 6],
      releaseName: "Batman Vol. 1 - I Am Gotham (TPB) (2017)",
    },
  );
  assert.equal(report.ok, true, report.reason);
});

test("flat generic issue enforces release filename year", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip(pages("p", 22));
  const report = await inspectComicContent(archive, batman, {
    units: [1],
    releaseName: "Batman 001 (2011)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("Deluxe issue files are not reassigned as collection volumes", async () => {
  const walking: Title = {
    id: "comic:walking-dead-deluxe",
    name: "The Walking Dead Deluxe",
    year: 2020,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const report = await inspectComicContent(
    pack({
      "The Walking Dead Deluxe #1 (2020).cbz": zip(pages("a", 4)),
      "The Walking Dead Deluxe #2 (2020).cbz": zip(pages("b", 4)),
    }),
    walking,
    { units: [5, 6] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing issues 5/);
});

test("variant cover letter metadata keeps issue eligible", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman #1 (2016) (Digital) (Cover B).cbz": zip(pages("p", 4)),
    }),
    batman,
    { units: [1] },
  );
  assert.equal(report.ok, true, report.reason);
});

test("HC collected edition matches release", async () => {
  const hush: Title = {
    id: "comic:batman-hush-hc",
    name: "Batman: Hush (HC)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman - Hush (HC) (2019) (Digital).cbz": zip(pages("p", 200)),
    }),
    hush,
    {
      units: [1],
      releaseName: "Batman - Hush (HC) (2019) (Digital)",
    },
  );
  assert.equal(report.ok, true, report.reason);
});

test("collection volumes must match collected story not just series", async () => {
  const hush: Title = {
    id: "comic:batman-hush-tpb",
    name: "Batman: Hush (TPB)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman Vol. 1 - The City of Owls (TPB) (2019).cbz": zip(
        pages("a", 120),
      ),
      "Batman Vol. 2 - The City of Owls (TPB) (2019).cbz": zip(
        pages("b", 120),
      ),
    }),
    hush,
    { units: [1, 2], releaseName: "Batman Vol. 1-2 (TPB) (2019)" },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("flat Deluxe single uses release name proof for issue above one", async () => {
  const walking: Title = {
    id: "comic:walking-dead-deluxe",
    name: "The Walking Dead Deluxe",
    year: 2020,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const report = await inspectComicContent(zip(pages("p", 22)), walking, {
    units: [2],
    releaseName: "The Walking Dead Deluxe #2 (2020)",
  });
  assert.equal(report.ok, true, report.reason);
});

test("tiny Deluxe single issue is refused", async () => {
  const walking: Title = {
    id: "comic:walking-dead-deluxe",
    name: "The Walking Dead Deluxe",
    year: 2020,
    kind: "comic",
    aliases: [],
    finished: false,
  };
  const report = await inspectComicContent(
    pack({
      "The Walking Dead Deluxe #2 (2020).cbz": zip(pages("p", 12)),
    }),
    walking,
    { units: [2] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /tiny page count/);
});

test("non-collected TPB wrapper story must match release", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Wrapper/Batman Vol. 1 - Hush (TPB) (2017).cbz": zip({
        ...pages("p", 176),
        "ComicInfo.xml": strToU8(
          "<ComicInfo><Series>Batman</Series><Title>Batman Vol. 1 - Hush</Title><Number>1</Number><Year>2017</Year><PageCount>176</PageCount></ComicInfo>",
        ),
      }),
    }),
    batman,
    {
      units: [1, 2, 3, 4, 5, 6],
      releaseName: "Batman Vol. 1 - I Am Gotham (TPB) (2017)",
    },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("unrelated plain CBZ in pack is refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman 001 (2016).cbz": zip(pages("a", 4)),
      "Batman 002 (2016).cbz": zip(pages("b", 4)),
      "Superman 003.cbz": zip(pages("c", 4)),
    }),
    batman,
    { units: [1, 2] },
  );
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /different work/);
});

test("descriptive variant cover metadata keeps issue eligible", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const label of [
    "Batman #1 (2016) (Digital) (Cover A - Greg Capullo).cbz",
    "Batman #1 (2016) (Digital) (Variant Cover B).cbz",
    "Batman #1 (2016) (Digital) (Cover A, B, C, D).cbz",
    "Batman #1 (2016) Variant Cover B.cbz",
    "Batman #1 (2016) (Digital) (Variant).cbz",
    "Batman #1 (2016) (Digital) (Cover B Variant).cbz",
    "Batman #1 (2016) (Digital) (Cover A-D) (Combined Covers).cbz",
    "Batman #1 (2016) (Digital) (Combined Covers).cbz",
    "Batman #1 (2016) (Digital) (Cover A - Greg Capullo) (Combined Covers).cbz",
  ]) {
    const report = await inspectComicContent(
      pack({
        [label]: zip({
          ...pages("p", 22),
          "ComicInfo.xml": strToU8(
            "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2016</Year><PageCount>22</PageCount></ComicInfo>",
          ),
        }),
      }),
      batman,
      { units: [1] },
    );
    assert.equal(report.ok, true, `${label}: ${report.reason}`);
  }
});

test("Book One collected title and release are accepted", async () => {
  const saga: Title = {
    id: "comic:saga-book-one",
    name: "Saga: Book One",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = pack({
    "Saga - Book One (2014) (Digital).cbz": zip({
      ...pages("p", 500),
      "ComicInfo.xml": strToU8(
        "<ComicInfo><Series>Saga</Series><Number>1</Number><Year>2014</Year><PageCount>500</PageCount></ComicInfo>",
      ),
    }),
  });
  const accepted = await inspectComicContent(archive, saga, {
    units: [1],
    releaseName: "Saga - Book One (2014) (Digital)",
  });
  assert.equal(accepted.ok, true, accepted.reason);
  const wrongBook = await inspectComicContent(archive, saga, {
    units: [1],
    releaseName: "Saga - Book Two (2014) (Digital)",
  });
  assert.equal(wrongBook.ok, false);
  assert.match(wrongBook.reason ?? "", /wrong issue/);
});

test("unrelated plain CBZ under series folder is refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const folder of ["Batman", "Batman (2016)"]) {
    const report = await inspectComicContent(
      pack({
        [`${folder}/Batman 001 (2016).cbz`]: zip(pages("a", 4)),
        [`${folder}/Batman 002 (2016).cbz`]: zip(pages("b", 4)),
        [`${folder}/Superman 003.cbz`]: zip(pages("c", 4)),
      }),
      batman,
      { units: [1, 2] },
    );
    assert.equal(report.ok, false, folder);
    assert.match(report.reason ?? "", /different work/);
  }
});

test("collected Book Two or Compendium 2 requires volume one", async () => {
  const compendium: Title = {
    id: "comic:walking-dead-compendium",
    name: "The Walking Dead Compendium (TPB)",
    year: 2009,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 1060),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>The Walking Dead</Series><Number>1</Number><Year>2009</Year><PageCount>1060</PageCount></ComicInfo>",
    ),
  });
  for (const releaseName of [
    "The Walking Dead Compendium Book Two (2012) (Digital) (Zone-Empire)",
    "The Walking Dead Compendium 2 (2012) (Digital) (Zone-Empire)",
  ]) {
    for (const units of [[1], [1, 2, 3, 4]]) {
      const report = await inspectComicContent(archive, compendium, {
        units,
        releaseName,
      });
      assert.equal(report.ok, false, `${releaseName} ${units}`);
      assert.match(report.reason ?? "", /missing volume 1|wrong issue/);
    }
  }
});

test("Hush HC rejects Book Two release and explicit Book Two matches only itself", async () => {
  const hush: Title = {
    id: "comic:batman-hush-hc",
    name: "Batman: Hush (HC)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 200),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>1</Number><Year>2019</Year><PageCount>200</PageCount></ComicInfo>",
    ),
  });
  const wrong = await inspectComicContent(archive, hush, {
    units: [1],
    releaseName: "Batman - Hush Book Two (HC) (2019)",
  });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason ?? "", /missing volume 1|wrong issue/);
  const hushTwo: Title = {
    id: "comic:batman-hush-book-two",
    name: "Batman: Hush Book Two (HC)",
    year: 2019,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const releaseName of [
    "Batman - Hush (HC) (2019)",
    "Batman - Hush Book One (HC) (2019)",
  ]) {
    const report = await inspectComicContent(archive, hushTwo, {
      units: [1],
      releaseName,
    });
    assert.equal(report.ok, false, releaseName);
    assert.match(report.reason ?? "", /missing volume 1|wrong issue/);
  }
  const matching = await inspectComicContent(archive, hushTwo, {
    units: [1],
    releaseName: "Batman - Hush Book Two (HC) (2019)",
  });
  assert.equal(matching.ok, true, matching.reason);
});

test("Saga Book One rejects ComicInfo Book Two in series or title", async () => {
  const saga: Title = {
    id: "comic:saga-book-one",
    name: "Saga: Book One",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archiveFor = (series: string, titleXml = "") =>
    pack({
      "Saga - Book One (2014) (Digital).cbz": zip({
        ...pages("p", 500),
        "ComicInfo.xml": strToU8(
          `<ComicInfo><Series>${series}</Series>${titleXml}<Number>1</Number><Year>2014</Year><PageCount>500</PageCount></ComicInfo>`,
        ),
      }),
    });
  for (const [series, titleXml] of [
    ["Saga Book Two", ""],
    ["Saga", "<Title>Saga Book Two</Title>"],
  ] as const) {
    const report = await inspectComicContent(
      archiveFor(series, titleXml),
      saga,
      {
        units: [1],
        releaseName: "Saga - Book One (2014) (Digital)",
      },
    );
    assert.equal(report.ok, false, `${series} ${titleXml}`);
    assert.match(report.reason ?? "", /wrong issue|different work/);
  }
});

test("wrapped derivative Batman titles under series folders are refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const folder of ["Batman", "Batman (2016)"]) {
    for (const extra of [
      "Batman - White Knight 003.cbz",
      "All-Star Batman 003.cbz",
      "Superman/Batman 003.cbz",
    ]) {
      const report = await inspectComicContent(
        pack({
          [`${folder}/Batman 001 (2016).cbz`]: zip(pages("a", 4)),
          [`${folder}/Batman 002 (2016).cbz`]: zip(pages("b", 4)),
          [`${folder}/${extra}`]: zip(pages("c", 4)),
        }),
        batman,
        { units: [1, 2] },
      );
      assert.equal(report.ok, false, `${folder}/${extra}`);
      assert.match(report.reason ?? "", /different work/);
    }
  }
});

test("flat root collected release volume two requires volume one", async () => {
  const walking: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(zip(pages("p", 180)), walking, {
    units: [1, 2, 3, 4, 5, 6],
    releaseName: "The Walking Dead (2003) TPB Vol. 2 (Digital)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing volume 1/);
});

test("flat root plain Vol 1 does not cover a multi-unit run", async () => {
  const miracle: Title = {
    id: "comic:mister-miracle-2017",
    name: "Mister Miracle",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(zip(pages("p", 320)), miracle, {
    units: Array.from({ length: 12 }, (_, index) => index + 1),
    releaseName: "Mister Miracle Vol. 1 (2019)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /missing volume 2/);
});

test("flat root release range must cover requested units and ComicInfo issue", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const archive = zip({
    ...pages("p", 100),
    "ComicInfo.xml": strToU8(
      "<ComicInfo><Series>Batman</Series><Number>7</Number><Year>2016</Year><PageCount>100</PageCount></ComicInfo>",
    ),
  });
  const report = await inspectComicContent(archive, batman, {
    units: [1, 2, 3, 4, 5, 6],
    releaseName: "Batman #7-12 (2016) (Digital)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue|missing issues/);
});

test("flat root release issue number must match requested unit", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const releaseName of [
    "Batman #2 (2016)",
    "Batman 002 (2016)",
    "Batman Issue 2 (2016)",
  ]) {
    const report = await inspectComicContent(zip(pages("p", 22)), batman, {
      units: [1],
      releaseName,
    });
    assert.equal(report.ok, false, releaseName);
    assert.match(report.reason ?? "", /wrong issue/);
  }
});

test("flat root release volume two is not issue one", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(zip(pages("p", 22)), batman, {
    units: [1],
    releaseName: "Batman Vol. 2 (2017)",
  });
  assert.equal(report.ok, false);
  assert.match(report.reason ?? "", /wrong issue/);
});

test("verified volume range archive covers its volumes", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const report = await inspectComicContent(
    pack({
      "Batman Vol. 1-3 (2016).cbz": zip(pages("p", 360)),
    }),
    batman,
    {
      units: Array.from({ length: 12 }, (_, index) => index + 1),
      releaseName: "Batman Vol. 1-3 (2016)",
    },
  );
  assert.equal(report.ok, true, report.reason);
  assert.equal(report.mode, "edition");
  assert.deepEqual(report.volumes, [1, 2, 3]);
});

test("variant cover duplicate does not make issue copy ambiguous", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const variantCases: Array<Record<string, Buffer>> = [
    {
      "Batman #1.cbz": zip(pages("a", 4)),
      "Batman #1 (Cover B).cbz": zip(pages("b", 4)),
    },
    {
      "Batman #1 (2016).cbz": zip(pages("a", 4)),
      "Batman #1 (2016) (Cover B).cbz": zip(pages("b", 4)),
    },
    {
      "Batman #1 (2016) (Cover A).cbz": zip(pages("a", 4)),
      "Batman #1 (2016) (Cover B).cbz": zip(pages("b", 4)),
    },
  ];
  for (const members of variantCases) {
    const report = await inspectComicContent(pack(members), batman, {
      units: [1],
    });
    assert.equal(report.ok, true, report.reason);
    assert.deepEqual(report.issues, [1]);
  }
  const plainDuplicates = await inspectComicContent(
    pack({
      "Batman #1 (2016).cbz": zip(pages("a", 4)),
      "Batman #1 (2016) duplicate.cbz": zip(pages("b", 4)),
    }),
    batman,
    { units: [1] },
  );
  assert.equal(plainDuplicates.ok, false);
  assert.match(plainDuplicates.reason ?? "", /ambiguous/);
});

test("non-variant duplicates with matching years are refused", async () => {
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  for (const names of [
    ["Batman #1 (2016).cbz", "Batman 1 (2016).cbz"],
    ["Batman #1 (2016).cbz", "Batman 001 (2016).cbz"],
  ] as const) {
    const report = await inspectComicContent(
      pack({
        [names[0]]: zip(pages("a", 4)),
        [names[1]]: zip(pages("b", 4)),
      }),
      batman,
      { units: [1] },
    );
    assert.equal(report.ok, false, names.join(" + "));
    assert.match(report.reason ?? "", /ambiguous/);
  }
});

test("live-quarantine shapes: Wolverine Weapon X TPB, MONSTERS page sequence and Shadowhawk collection refusal", async () => {
  const wolverine: Title = {
    id: "getcomics:wolverineweaponx:2007",
    name: "Wolverine \u2013 Weapon X",
    year: 2007,
    kind: "comic",
    aliases: [],
  };
  // Actual quarantined CBR: series matches, no issue Number, 148 pages, and
  // the TPB printing states 2014 while the release/title year is 2007.
  const wolverineFiles: Record<string, Uint8Array> = {};
  for (let page = 0; page < 148; page++)
    wolverineFiles[`Wolverine - Weapon X-${String(page).padStart(3, "0")}.jpg`] = strToU8(
      "page-" + page,
    );
  wolverineFiles["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Wolverine: Weapon X</Series><Year>2014</Year><PageCount>148</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  const wolverineReport = await inspectComicContent(zip(wolverineFiles), wolverine, {
    units: [1],
    releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)",
  });
  assert.equal(wolverineReport.ok, true, wolverineReport.reason);
  assert.equal(wolverineReport.mode, "edition");
  assert.equal(wolverineReport.pages, 148);
  // The real quarantine CBR has no parsed ComicInfo (RAR reader ignores it):
  // the title-bearing page names plus the single-book page floor still prove it.
  const { ["ComicInfo.xml"]: _metadata, ...wolverinePagesOnly } = wolverineFiles;
  const wolverineCbrShape = await inspectComicContent(zip(wolverinePagesOnly), wolverine, {
    units: [1],
    releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)",
  });
  assert.equal(wolverineCbrShape.ok, true, wolverineCbrShape.reason);
  assert.equal(wolverineCbrShape.pages, 148);
  const older = { ...wolverineFiles };
  older["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Wolverine: Weapon X</Series><Year>1990</Year><PageCount>148</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  const olderWolverine = await inspectComicContent(zip(older), wolverine, {
    units: [1],
    releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)",
  });
  assert.equal(olderWolverine.ok, false);
  assert.match(olderWolverine.reason ?? "", /wrong issue/);
  const wrongWolverine = { ...wolverineFiles };
  wrongWolverine["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Batman: Year One</Series><Year>2014</Year><PageCount>148</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
  );
  const wrongWork = await inspectComicContent(zip(wrongWolverine), wolverine, {
    units: [1],
    releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)",
  });
  assert.equal(wrongWork.ok, false);
  assert.match(wrongWork.reason ?? "", /different work/);

  const monsters: Title = {
    id: "getcomics:monsters:2021",
    name: "MONSTERS",
    year: 2021,
    kind: "comic",
    aliases: [],
  };
  const monstersArchive = (prefix: string) => {
    const folder = "MONSTERS (2021) (Digital) (Mephisto-Empire)";
    const files: Record<string, Uint8Array> = {};
    for (let page = 0; page <= 365; page++)
      files[`${folder}/${prefix}-${String(page).padStart(3, "0")}.jpg`] = strToU8(
        "page-" + page,
      );
    return zip(files);
  };
  const monstersReport = await inspectComicContent(
    monstersArchive("MONSTERS-(2021)-(Digital)-(Mephisto-Empire)"),
    monsters,
    { units: [1], releaseName: "MONSTERS (2021)", singleBook: true },
  );
  assert.equal(monstersReport.ok, true, monstersReport.reason);
  assert.equal(monstersReport.pages, 366);
  // The real RAR also carries one unnamed credit image (zzz-mephisto.jpg);
  // a single stray non-page image must not disable page-sequence detection.
  {
    const folder = "MONSTERS (2021) (Digital) (Mephisto-Empire)";
    const files: Record<string, Uint8Array> = {};
    for (let page = 1; page <= 365; page++)
      files[`${folder}/MONSTERS-(2021)-(Digital)-(Mephisto-Empire)-${String(page).padStart(3, "0")}.jpg`] =
        strToU8("page-" + page);
    files[`${folder}/zzz-mephisto.jpg`] = strToU8("credit");
    const report = await inspectComicContent(zip(files), monsters, {
      units: [1],
      releaseName: "MONSTERS (2021)",
      singleBook: true,
    });
    assert.equal(report.ok, true, report.reason);
    assert.equal(report.pages, 366);
  }
  const wrongMonsters = await inspectComicContent(
    monstersArchive("BATMAN-(2021)-(Digital)-(Mephisto-Empire)"),
    monsters,
    { units: [1], releaseName: "MONSTERS (2021)", singleBook: true },
  );
  assert.equal(wrongMonsters.ok, false);
  assert.match(wrongMonsters.reason ?? "", /different work/);

  const shadowhawk: Title = {
    id: "getcomics:shadowhawk:1993",
    name: "Shadowhawk",
    year: 1993,
    kind: "comic",
    aliases: [],
  };
  const collectionPack = pack({
    "Shadowhawk v1 001.cbz": zip(pages("a", 4)),
    "Shadowhawk v2 001.cbz": zip(pages("b", 4)),
  });
  const shadowhawkReport = await inspectComicContent(collectionPack, shadowhawk, {
    units: [1],
    releaseName: "Shadowhawk (Collection) (1993-2010)",
  });
  assert.equal(shadowhawkReport.ok, false);
  assert.match(shadowhawkReport.reason ?? "", /wrong issue/);
  const shadowhawkFlat = await inspectComicContent(zip(pages("s", 400)), shadowhawk, {
    units: [1],
    releaseName: "Shadowhawk (Collection) (1993-2010)",
  });
  assert.equal(shadowhawkFlat.ok, false);
  assert.match(shadowhawkFlat.reason ?? "", /wrong issue/);
});

test("single-book collection acceptance refuses invalid numbers, future years and foreign page names", async () => {
  const wolverine: Title = {
    id: "getcomics:wolverineweaponx:2007",
    name: "Wolverine \u2013 Weapon X",
    year: 2007,
    kind: "comic",
    aliases: [],
  };
  const makeBook = (series: string, year: number, extra: string, pagePrefix: string) => {
    const files: Record<string, Uint8Array> = {};
    for (let page = 0; page < 148; page++)
      files[`${pagePrefix}-${String(page).padStart(3, "0")}.jpg`] = strToU8(
        "page-" + page,
      );
    files["ComicInfo.xml"] = strToU8(
      `<ComicInfo><Series>${series}</Series>${extra}<Year>${year}</Year><PageCount>148</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
    );
    return zip(files);
  };
  for (const raw of ["2A", "2.5", "Annual 1", "0", "1"]) {
    const report = await inspectComicContent(
      makeBook("Wolverine: Weapon X", 2014, `<Number>${raw}</Number>`, "Wolverine - Weapon X"),
      wolverine,
      { units: [1], releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)" },
    );
    assert.equal(report.ok, false, raw);
    assert.match(report.reason ?? "", /wrong issue/, raw);
  }
  for (const year of [2028, 2035]) {
    const future = await inspectComicContent(
      makeBook("Wolverine: Weapon X", year, "", "Wolverine - Weapon X"),
      wolverine,
      { units: [1], releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)" },
    );
    assert.equal(future.ok, false, String(year));
    assert.match(future.reason ?? "", /wrong issue/, String(year));
  }
  for (const [series, extra] of [
    ["Wolverine: Weapon X Book 2", ""],
    ["Wolverine: Weapon X Vol. 2", ""],
    ["Wolverine: Weapon X", "<Title>Wolverine: Weapon X Book 2</Title>"],
  ] as const) {
    const wrongVolume = await inspectComicContent(
      makeBook(series, 2014, extra, "Wolverine - Weapon X"),
      wolverine,
      { units: [1], releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)" },
    );
    assert.equal(wrongVolume.ok, false, series + extra);
    assert.match(wrongVolume.reason ?? "", /wrong issue/, series + extra);
  }
  const bookOne = await inspectComicContent(
    makeBook("Wolverine: Weapon X Book 1", 2014, "", "Wolverine - Weapon X"),
    wolverine,
    { units: [1], releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)" },
  );
  assert.equal(bookOne.ok, true, bookOne.reason);
  const foreign = await inspectComicContent(
    makeBook("Wolverine: Weapon X", 2014, "", "Batman - Year One"),
    wolverine,
    { units: [1], releaseName: "Wolverine \u2013 Weapon X (TPB) (2007)" },
  );
  assert.equal(foreign.ok, false);
  assert.match(foreign.reason ?? "", /different work/);
});

test("tagged page names still expose a different issue number for folders and roots", async () => {
  const names = (prefix: string, issue: string) =>
    Object.fromEntries(
      Array.from({ length: 4 }, (_, index) => [
        `${prefix} #${issue}-${String(index + 1).padStart(3, "0")}.jpg`,
        strToU8("p" + index),
      ]),
    ) as Record<string, Uint8Array>;
  for (const folderPrefix of [
    "Y - The Last Man (2002) (Digital)",
    "Y - The Last Man (Digital)",
  ]) {
    const wrong = await inspectComicContent(
      zip(
        Object.fromEntries(
          Object.entries(names(folderPrefix, "002")).map(([name, bytes]) => [
            `${folderPrefix}/${name}`,
            bytes,
          ]),
        ),
      ),
      title,
      { units: [1] },
    );
    assert.equal(wrong.ok, false, folderPrefix);
    assert.match(wrong.reason ?? "", /wrong issue/, folderPrefix);
    const right = await inspectComicContent(
      zip(
        Object.fromEntries(
          Object.entries(names(folderPrefix, "001")).map(([name, bytes]) => [
            `${folderPrefix}/${name}`,
            bytes,
          ]),
        ),
      ),
      title,
      { units: [1] },
    );
    assert.equal(right.ok, true, `${folderPrefix}: ${right.reason}`);
  }
  const rootWrong = await inspectComicContent(
    zip(names("Y - The Last Man (2002) (Digital)", "002")),
    title,
    { units: [1] },
  );
  assert.equal(rootWrong.ok, false);
  assert.match(rootWrong.reason ?? "", /wrong issue/);
  const rootRight = await inspectComicContent(
    zip(names("Y - The Last Man (2002) (Digital)", "001")),
    title,
    { units: [1] },
  );
  assert.equal(rootRight.ok, true, rootRight.reason);
});
