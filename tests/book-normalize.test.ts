import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { strToU8, unzipSync, zipSync } from "fflate";
import { normalizeBook } from "../packages/core/book-normalize";
import { BOOK_LIMIT, bookArchiveLimit, bookLimits, inspectBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { authorizedHits, manifest } from "../packages/core/grants";
import { validateIdentity } from "../packages/core/intake";

const mib = 1024 ** 2;
const absolute: Title = {
  id: "absolute",
  name: "Absolute Batman",
  year: 2024,
  kind: "comic",
  aliases: [],
};
const onePiece: Title = {
  id: "onepiece",
  name: "One Piece",
  year: 1997,
  kind: "manga",
  aliases: [],
};

async function jpeg(color: string) {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
    .jpeg({ quality: 90 })
    .toBuffer();
}
async function png(color: string) {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
    .png()
    .toBuffer();
}
function cbz(files: Record<string, Uint8Array>, level: 0 | 6 = 0) {
  return Buffer.from(zipSync(files, { level, mtime: new Date(2020, 0, 1) }));
}
function comicInfo(series: string, number: number, year: number, pages: number, language?: string) {
  const escapeText = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return strToU8(
    "<ComicInfo><Series>" +
      escapeText(series) +
      "</Series><Number>" +
      number +
      "</Number><Year>" +
      year +
      "</Year><PageCount>" +
      pages +
      "</PageCount>" +
      (language ? "<LanguageISO>" + escapeText(language) + "</LanguageISO>" : "") +
      "</ComicInfo>",
  );
}

test("normalizes a nested real-style comic CBZ without ComicInfo and retains exact image bytes", async () => {
  const pages = [await jpeg("#102030"), await jpeg("#405060"), await jpeg("#708090")];
  const base = "Absolute Batman 025 (2026) (Digital) (Shan-Empire)";
  const source = cbz({
    [`${base}/`]: new Uint8Array(0),
    [`${base}/${base}-001.jpg`]: pages[0],
    [`${base}/${base}-003.jpg`]: pages[2],
    [`${base}/${base}-002.jpg`]: pages[1],
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), ["0001.jpg", "0002.jpg", "0003.jpg", "ComicInfo.xml"]);
  for (let index = 0; index < pages.length; index++)
    assert.deepEqual(Buffer.from(files[String(index + 1).padStart(4, "0") + ".jpg"]), pages[index]);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Absolute Batman");
  assert.equal(inspected.info.Number, 25);
  assert.equal(inspected.info.Year, 2024);
  assert.equal(inspected.info.LanguageISO, "en");
  assert.equal(inspected.pages, 3);
  assert.doesNotThrow(() => validateIdentity(absolute, 25, inspected.info));
  assert.match(Buffer.from(files["ComicInfo.xml"]).toString(), /<PageCount>3<\/PageCount>/);
});

test("orders nested natural page names numerically and accepts generic page names", async () => {
  const pages = [await jpeg("#111111"), await jpeg("#222222"), await jpeg("#333333")];
  const base = "Absolute Batman 025";
  const source = cbz({
    [`${base}/page-10.jpg`]: pages[2],
    [`${base}/page-2.jpg`]: pages[1],
    [`${base}/page-1.jpg`]: pages[0],
  });
  const files = unzipSync(await normalizeBook(source, absolute, 25, false));
  assert.deepEqual(Buffer.from(files["0001.jpg"]), pages[0]);
  assert.deepEqual(Buffer.from(files["0002.jpg"]), pages[1]);
  assert.deepEqual(Buffer.from(files["0003.jpg"]), pages[2]);
  assert.equal((await inspectBook(Buffer.from(zipSync(files)))).pages, 3);
  const generic = cbz({ "001.jpg": pages[0], "002.jpg": pages[1] });
  const normalized = await normalizeBook(generic, absolute, 25, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Absolute Batman");
  assert.equal(inspected.info.Number, 25);
  assert.equal(inspected.pages, 2);
});

test("preserves explicit page-label spread ranges in normalized page names", async () => {
  const pages = [await jpeg("#102030"), await jpeg("#405060"), await jpeg("#708090")];
  const source = cbz({
    "One Piece v01 c001/001.jpg": pages[0],
    "One Piece v01 c001/002-003.jpg": pages[1],
    "One Piece v01 c001/004.jpg": pages[2],
  });
  const files = unzipSync(await normalizeBook(source, onePiece, 1, true));
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.jpg",
    "0002-p002-003.jpg",
    "0003.jpg",
    "ComicInfo.xml",
  ]);
  assert.deepEqual(Buffer.from(files["0002-p002-003.jpg"]), pages[1]);
  assert.equal((await inspectBook(Buffer.from(zipSync(files)))).pages, 3);
});

test("accepts a catalog alias as matching filename evidence but always emits the canonical series", async () => {
  const title: Title = {
    id: "amazing",
    name: "The Amazing Spider-Man",
    year: 1963,
    kind: "comic",
    aliases: ["Amazing Spider-Man"],
  };
  const page = await jpeg("#abcdef");
  const source = cbz({ "Amazing Spider-Man 001 (2026) (Digital)-001.jpg": page });
  const normalized = await normalizeBook(source, title, 1, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "The Amazing Spider-Man");
  assert.equal(inspected.info.Number, 1);
  const existing = cbz({
    "ComicInfo.xml": comicInfo("Amazing Spider-Man", 1, 1963, 1, "en"),
    "001.jpg": page,
  });
  assert.equal(
    (await inspectBook(await normalizeBook(existing, title, 1, true))).info.Series,
    "The Amazing Spider-Man",
  );
  const ampersand: Title = { ...absolute, id: "amp", name: "Batman & Robin" };
  const escaped = await normalizeBook(
    cbz({ "Batman & Robin 001 (2026)-001.jpg": page }),
    ampersand,
    1,
    true,
  );
  assert.equal((await inspectBook(escaped)).info.Series, "Batman & Robin");
});

test("validates existing ComicInfo and rejects conflicting series, number, year, pages or language", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const valid = cbz({
    "ComicInfo.xml": comicInfo("Absolute Batman", 25, 2024, 2, "en"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  const normalized = await normalizeBook(valid, absolute, 25, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Absolute Batman");
  assert.equal(inspected.info.Number, 25);
  assert.equal(inspected.info.Year, 2024);

  const conflicting = [
    comicInfo("Superman", 25, 2024, 2, "en"),
    comicInfo("Absolute Batman", 26, 2024, 2, "en"),
    comicInfo("Absolute Batman", 25, 2025, 2, "en"),
    comicInfo("Absolute Batman", 25, 2024, 3, "en"),
    comicInfo("Absolute Batman", 25, 2024, 2, "ja"),
    strToU8(
      '<!DOCTYPE x [<!ENTITY x "y">]><ComicInfo><Series>Absolute Batman</Series><Number>25</Number><Year>2024</Year><PageCount>2</PageCount></ComicInfo>',
    ),
  ];
  for (const xml of conflicting)
    await assert.rejects(
      normalizeBook(
        cbz({ "ComicInfo.xml": xml, "001.jpg": pages[0], "002.jpg": pages[1] }),
        absolute,
        25,
        true,
      ),
      /BAD_METADATA/,
    );
  await assert.rejects(
    normalizeBook(
      cbz({ "ComicInfo.xml": strToU8("<ComicInfo><Series>Absolute Batman"), "001.jpg": pages[0] }),
      absolute,
      25,
      true,
    ),
    /BAD_METADATA/,
  );
});

function corruptCentralCrc(archive: Buffer, name: string) {
  const at = archive.lastIndexOf(Buffer.from(name));
  assert.ok(at > 46);
  const corrupted = Buffer.from(archive);
  corrupted[at - 30] ^= 0xff;
  return corrupted;
}

test("accepts one exact root MetronInfo.xml as inert metadata and still rejects unsafe variants", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const metron = strToU8(
    '<MetronInfo><Series><name>Absolute Batman</name></Series><Notes>inert</Notes></MetronInfo>',
  );
  const source = cbz({
    "ComicInfo.xml": comicInfo("Absolute Batman", 25, 2024, 2, "en"),
    "MetronInfo.xml": metron,
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  assert.equal(files["MetronInfo.xml"], undefined);
  assert.equal((await inspectBook(normalized)).pages, 2);
  assert.equal((await inspectBook(source)).pages, 2);

  const withoutComicInfo = cbz({
    "MetronInfo.xml": metron,
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  const generated = unzipSync(await normalizeBook(withoutComicInfo, absolute, 25, true));
  assert.deepEqual(Object.keys(generated).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  assert.equal(generated["MetronInfo.xml"], undefined);

  const base = { "001.jpg": pages[0], "ComicInfo.xml": comicInfo("Absolute Batman", 25, 2024, 1, "en") };
  const reject = (archive: Buffer, code: RegExp) =>
    assert.rejects(normalizeBook(archive, absolute, 25, true), code);
  await reject(cbz({ ...base, "Absolute Batman 025/MetronInfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await reject(cbz({ ...base, "metroninfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await reject(cbz({ ...base, "OtherInfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await reject(
    cbz({ ...base, "MetronInfo.xml": metron, "METRONINFO.XML": metron }),
    /UNSAFE_ARCHIVE/,
  );
  await reject(
    cbz({ ...base, "MetronInfo.xml": new Uint8Array(BOOK_LIMIT.maxXmlBytes + 1) }),
    /BAD_METADATA/,
  );
  await reject(
    corruptCentralCrc(cbz({ ...base, "MetronInfo.xml": metron }), "MetronInfo.xml"),
    /CORRUPT_ARCHIVE/,
  );

  const inspectReject = (archive: Buffer, code: RegExp) =>
    assert.rejects(inspectBook(archive), code);
  await inspectReject(cbz({ ...base, "Absolute Batman 025/MetronInfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await inspectReject(cbz({ ...base, "metroninfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await inspectReject(cbz({ ...base, "OtherInfo.xml": metron }), /UNSAFE_ARCHIVE/);
  await inspectReject(
    cbz({ ...base, "MetronInfo.xml": new Uint8Array(BOOK_LIMIT.maxXmlBytes + 1) }),
    /BAD_METADATA/,
  );
  await inspectReject(
    corruptCentralCrc(cbz({ ...base, "MetronInfo.xml": metron }), "MetronInfo.xml"),
    /CORRUPT_ARCHIVE/,
  );
});

test("rejects unrelated or conflicting page names instead of relabeling them", async () => {
  const pages = [await jpeg("#135790"), await jpeg("#2468ac")];
  const unrelated = cbz({
    "Superman 025 (2026) (Digital) (Shan-Empire)/Superman 025 (2026) (Digital) (Shan-Empire)-001.jpg":
      pages[0],
  });
  await assert.rejects(normalizeBook(unrelated, absolute, 25, true), /BAD_METADATA/);
  const wrongNumber = cbz({
    "Absolute Batman 026 (2026) (Digital) (Shan-Empire)/Absolute Batman 026 (2026) (Digital) (Shan-Empire)-001.jpg":
      pages[0],
  });
  await assert.rejects(normalizeBook(wrongNumber, absolute, 25, true), /BAD_METADATA/);
  const wrongDirectory = cbz({
    "Absolute Batman 026/001.jpg": pages[0],
    "Absolute Batman 026/002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(wrongDirectory, absolute, 25, true), /BAD_METADATA/);
  const conflictingPages = cbz({
    "Absolute Batman 025 (2026)/Absolute Batman 025 (2026)-001.jpg": pages[0],
    "Absolute Batman 025 (2026)/Absolute Batman 026 (2026)-002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(conflictingPages, absolute, 25, true), /BAD_METADATA/);
});

test("English manga requires positive English evidence and never infers a volume covers a chapter", async () => {
  const pages = [await jpeg("#aabbcc"), await jpeg("#ccbbaa")];
  const source = cbz({
    "One Piece v01/001.jpg": pages[0],
    "One Piece v01/002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(source, onePiece, 1, false), /BAD_METADATA/);
  const normalized = await normalizeBook(source, onePiece, 1, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "One Piece");
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, 1997);
  assert.equal(inspected.info.LanguageISO, "en");
  assert.doesNotThrow(() => validateIdentity(onePiece, 1, inspected.info));

  const missingLanguage = cbz({
    "ComicInfo.xml": comicInfo("One Piece", 1, 1997, 2),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  assert.equal(
    (await inspectBook(await normalizeBook(missingLanguage, onePiece, 1, true))).info.LanguageISO,
    "en",
  );
  const japanese = cbz({
    "ComicInfo.xml": comicInfo("One Piece", 1, 1997, 2, "ja"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(japanese, onePiece, 1, true), /BAD_METADATA/);

  const volumeTwo = cbz({
    "One Piece v02/001.jpg": pages[0],
    "One Piece v02/002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(volumeTwo, onePiece, 1, true), /BAD_METADATA/);
  const volumeTwoChapterOne = cbz({
    "One Piece v02 c001/001.jpg": pages[0],
    "One Piece v02 c001/002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(volumeTwoChapterOne, onePiece, 1, true), /BAD_METADATA/);
  const volumeOne = cbz({
    "One Piece v01 c001/001.jpg": pages[0],
    "One Piece v01 c001/002.jpg": pages[1],
  });
  assert.equal((await inspectBook(await normalizeBook(volumeOne, onePiece, 1, true))).info.Number, 1);
});

test("rejects unsafe archive shapes, bad pages and decompression bombs while preserving archive bounds", async () => {
  const page = await jpeg("#fedcba");
  const pngPage = await png("#abcdef");
  await assert.rejects(
    normalizeBook(cbz({ "Absolute Batman 025/sub/001.jpg": page }), absolute, 25, true),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(
    normalizeBook(
      cbz({ "Absolute Batman 025/001.jpg": page, "Other/002.jpg": page }),
      absolute,
      25,
      true,
    ),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(
    normalizeBook(
      cbz({ "Absolute Batman 025/001.jpg": page, "Absolute Batman 025/run.exe": page }),
      absolute,
      25,
      true,
    ),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(
    normalizeBook(cbz({ "Absolute Batman 025/001.jpg": pngPage }), absolute, 25, true),
    /BAD_PAGE/,
  );
  await assert.rejects(
    normalizeBook(
      cbz({ "Absolute Batman 025/001.jpg": Buffer.from("not an image") }),
      absolute,
      25,
      true,
    ),
    /UNSAFE_IMAGE/,
  );
  await assert.rejects(
    normalizeBook(cbz({ "Absolute Batman 025/001.jpg": Buffer.alloc(2 * mib) }, 6), absolute, 25, true),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(inspectBook(cbz({ "001.jpg": Buffer.alloc(2 * mib) }, 6)), /UNSAFE_ARCHIVE/);
});

test("bounds ordinary books at 128 MiB and authenticated English manga at 320 MiB with scaled anti-bomb caps", async () => {
  assert.equal(bookArchiveLimit(false), 128 * mib);
  assert.equal(bookArchiveLimit(true), 320 * mib);
  assert.equal(BOOK_LIMIT.maxEntryBytes, 16 * mib);
  assert.equal(BOOK_LIMIT.maxRatio, 150);
  assert.equal(bookLimits(128 * mib, false).maxExpandedBytes, 192 * mib);
  assert.equal(bookLimits(220 * mib, true).maxExpandedBytes, 330 * mib);
  assert.equal(bookLimits(320 * mib, true).maxExpandedBytes, 480 * mib);
  assert.throws(() => bookLimits(0, true), /ARCHIVE_LIMIT/);
  assert.throws(() => bookLimits(128 * mib + 1, false), /ARCHIVE_LIMIT/);
  assert.equal(bookLimits(128 * mib + 1, true).maxExpandedBytes, Math.floor((128 * mib + 1) * 1.5));
  assert.throws(() => bookLimits(320 * mib + 1, true), /ARCHIVE_LIMIT/);

  const oversized = Buffer.alloc(128 * mib + 1);
  try {
    await assert.rejects(normalizeBook(oversized, absolute, 1, true), /ARCHIVE_LIMIT/);
    await assert.rejects(normalizeBook(oversized, onePiece, 1, false), /BAD_METADATA/);
    await assert.rejects(
      normalizeBook(oversized, onePiece, 1, true),
      (error: Error) => error.message !== "ARCHIVE_LIMIT",
    );
    await assert.rejects(inspectBook(oversized), /ARCHIVE_LIMIT/);
  } finally {
    oversized.fill(0);
  }
});

test("grants allow 320 MiB only for explicitly sidecar-backed manga volumes and keep chapter coverage explicit", () => {
  const volume = {
    title: onePiece.id,
    year: onePiece.year,
    kind: "manga",
    season: 1,
    unit: 1,
    authorized: true,
    name: "English volume 1",
    bytes: 220 * mib,
    sha256: "a".repeat(64),
    via: { type: "local", file: "volume-1.cbz" },
    sidecar: "volume-1",
  };
  assert.equal(manifest([volume]).length, 1);
  assert.equal(manifest([{ ...volume, bytes: 320 * mib }]).length, 1);
  assert.throws(() => manifest([{ ...volume, bytes: 320 * mib + 1 }]), /BAD_MANIFEST/);
  assert.throws(() => manifest([{ ...volume, bytes: 200 * mib, sidecar: undefined }]), /BAD_MANIFEST/);
  assert.throws(
    () => manifest([{ ...volume, kind: "comic", bytes: 200 * mib, sidecar: undefined }]),
    /BAD_MANIFEST/,
  );
  const [grant] = manifest([{ ...volume, unit: 2 }]);
  assert.deepEqual(authorizedHits({ data: onePiece, season: 1, units: [2] }, [grant]), []);
  const target = {
    data: onePiece,
    season: 1,
    units: [2],
    volumes: new Map([["1", { first: 1, last: 5, number: 1 }]]),
  };
  const [hit] = authorizedHits(target, [grant]);
  assert.deepEqual(hit.coverage, [2]);
  assert.equal(hit.volume?.number, 1);
});
