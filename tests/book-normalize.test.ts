import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { strToU8, unzipSync, zipSync } from "fflate";
import { normalizeBook } from "../packages/core/book-normalize";
import { archiveExecutable, listing, prepareArchive, readRarPages } from "../packages/core/archives";
import {
  BOOK_LIMIT,
  bookArchiveLimit,
  bookLimits,
  inspectBook,
  unsafeError,
  validateGifPage,
} from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { authorizedHits, manifest } from "../packages/core/grants";
import { validateIdentity } from "../packages/core/intake";
import { root } from "../packages/core/storage";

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
async function gif(color: string, width = 24, height = 36) {
  return sharp({ create: { width, height, channels: 3, background: color } })
    .gif()
    .toBuffer();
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
async function centerPixel(image: Buffer) {
  return sharp(image).raw().toBuffer();
}
function gifWithFrameCount(count: number) {
  const bytes = [...Buffer.from("GIF89a")];
  bytes.push(1, 0, 1, 0, 0x80, 0, 0);
  bytes.push(0, 0, 0, 255, 255, 255);
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0];
  for (let index = 0; index < count; index++) bytes.push(...frame);
  bytes.push(0x3b);
  return Buffer.from(bytes);
}
function withLogicalGifSize(bytes: Buffer, width: number, height: number) {
  const copy = Buffer.from(bytes);
  copy.writeUInt16LE(width, 6);
  copy.writeUInt16LE(height, 8);
  return copy;
}
function minimalGif(
  options: {
    frames?: number;
    minCode?: number;
    globalTable?: boolean;
    localTable?: boolean;
    data?: number[];
    gce?: boolean;
  } = {},
) {
  const {
    frames = 1,
    minCode = 2,
    globalTable = true,
    localTable = false,
    data = [0x44, 0x01],
    gce = false,
  } = options;
  const bytes = [...Buffer.from("GIF89a")];
  bytes.push(1, 0, 1, 0, globalTable ? 0x80 : 0, 0, 0);
  if (globalTable) bytes.push(0, 0, 0, 255, 255, 255);
  for (let frame = 0; frame < frames; frame++) {
    if (gce) bytes.push(0x21, 0xf9, 4, 0x09, 0, 0, 0, 0);
    bytes.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, localTable ? 0x80 : 0);
    if (localTable) bytes.push(0, 0, 0, 255, 255, 255);
    bytes.push(minCode, data.length, ...data, 0);
  }
  bytes.push(0x3b);
  return Buffer.from(bytes);
}
async function transparentGif() {
  const width = 24;
  const height = 36;
  const raw = Buffer.alloc(width * height * 2 * 4);
  for (let frame = 0; frame < 2; frame++)
    for (let pixel = 0; pixel < width * height; pixel++) {
      const offset = (frame * width * height + pixel) * 4;
      if (pixel % 2 === 0) {
        raw[offset] = 255;
        raw[offset + 3] = 255;
      } else {
        raw[offset + 1] = 255;
        raw[offset + 3] = frame ? 0 : 255;
      }
    }
  return sharp(raw, {
    raw: { width, height: height * 2, channels: 4, pageHeight: height },
  })
    .gif({ loop: 0, delay: [100, 100] })
    .toBuffer();
}
function cbz(files: Record<string, Uint8Array>, level: 0 | 6 = 0) {
  return Buffer.from(zipSync(files, { level, mtime: new Date(2020, 0, 1) }));
}
function rar(files: Record<string, Uint8Array>) {
  function header(type: number, flags: number, length: number) {
    const b = Buffer.alloc(length);
    b[2] = type;
    b.writeUInt16LE(flags, 3);
    b.writeUInt16LE(length, 5);
    return b;
  }
  function checksum(b: Buffer) {
    b.writeUInt16LE(crc32(b.subarray(2)) & 65535, 0);
    return b;
  }
  const parts = [Buffer.from("526172211a0700", "hex"), checksum(header(0x73, 0, 13))];
  for (const [path, bytes] of Object.entries(files)) {
    const name = Buffer.from(path);
    const h = header(0x74, 0x8000, 32 + name.length);
    h.writeUInt32LE(bytes.length, 7);
    h.writeUInt32LE(bytes.length, 11);
    h[15] = 2;
    h.writeUInt32LE(crc32(bytes), 16);
    h[24] = 20;
    h[25] = 0x30;
    h.writeUInt16LE(name.length, 26);
    h[28] = 32;
    name.copy(h, 32);
    parts.push(checksum(h), Buffer.from(bytes));
  }
  parts.push(checksum(header(0x7b, 0, 7)));
  return Buffer.concat(parts);
}
async function prepareLocalRar(source: Buffer, title: Title, unit: number) {
  const dir = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), "mm-prepare-rar-")));
  try {
    const path = join(dir, "source.cbr");
    await fsp.writeFile(path, source);
    const [grant] = manifest([
      {
        title: title.id,
        year: title.year,
        kind: title.kind,
        season: 1,
        unit,
        authorized: true,
        name: title.name,
        bytes: source.length,
        sha256: createHash("sha256").update(source).digest("hex"),
        via: { type: "local", file: "source.cbr" },
        archive: { format: "cbr" },
      },
    ]);
    return await prepareArchive(path, grant, title);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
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

test("unsafe errors sanitize and bound rule and entry fields", () => {
  const error = unsafeError(
    "UNSAFE_ARCHIVE",
    "bad\u0007" + "r".repeat(200),
    "e\u0000" + "x".repeat(400),
  ) as Error & { rule?: string; entry?: string };
  assert.equal(error.rule, "bad" + "r".repeat(77));
  assert.equal(error.entry, "e" + "x".repeat(239));
  assert.equal(/[\p{Cc}\p{Cf}]/u.test(String(error.rule) + String(error.entry)), false);
});

test("unsupported image pages are refused in zip and rar while a lone odd gif is skipped", async () => {
  const page = await jpeg("#102030");
  const base = "Absolute Batman 025 (2026) (Digital) (Shan-Empire)";
  const sequence: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    sequence[`${base}/${base}-00${index}.jpg`] = page;
  const good = cbz({ ...sequence, [`${base}/whobutdrew.gif`]: strToU8("GIF89a") });
  assert.equal((await inspectBook(await normalizeBook(good, absolute, 25, true))).pages, 4);
  const badPages: Record<string, Uint8Array> = {
    ...sequence,
    [`${base}/${base}-005.gif`]: strToU8("GIF89a"),
    [`${base}/${base}-006.bmp`]: strToU8("BM"),
  };
  const expected = (error: unknown) => {
    const item = error as Error & { rule?: string; entry?: string };
    assert.equal(item.message, "UNSAFE_ARCHIVE");
    assert.equal(item.rule, "unsupported-image-page");
    assert.match(item.entry ?? "", /005\.gif$/);
    return true;
  };
  await assert.rejects(normalizeBook(cbz(badPages), absolute, 25, true), expected);
  const dir = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), "mm-normalize-unsupported-")));
  try {
    await assert.rejects(
      normalizeBook(
        cbz({ "Absolute Batman 025.cbr": rar(badPages) }),
        absolute,
        25,
        true,
        { processingDir: dir },
      ),
      expected,
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("valid single-frame GIF page normalizes to an accepted static PNG without touching other pages", async () => {
  const first = await jpeg("#102030");
  const last = await jpeg("#405060");
  const source = cbz({
    "Absolute Batman 025/001.jpg": first,
    "Absolute Batman 025/002.gif": await gif("#12ab34"),
    "Absolute Batman 025/003.jpg": last,
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.jpg",
    "0002.png",
    "0003.jpg",
    "ComicInfo.xml",
  ]);
  assert.deepEqual(Buffer.from(files["0001.jpg"]!), first);
  assert.deepEqual(Buffer.from(files["0003.jpg"]!), last);
  const converted = Buffer.from(files["0002.png"]!);
  assert.equal(converted.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const meta = await sharp(converted).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 24);
  assert.equal(meta.height, 36);
  const raw = await centerPixel(converted);
  const channels = raw.length / (24 * 36);
  const middle = Math.floor(12 * 24 + 12) * channels;
  assert.deepEqual([...raw.subarray(middle, middle + 3)], [0x12, 0xab, 0x34]);
  assert.match(Buffer.from(files["ComicInfo.xml"]!).toString(), /<PageCount>3<\/PageCount>/);
  assert.equal((await inspectBook(normalized)).pages, 3);
  assert.equal(
    normalized.equals(await normalizeBook(source, absolute, 25, true)),
    true,
  );
});

test("four-frame GIF page expands into four consecutive ordered pages in an 18-page chapter", async () => {
  const frameColors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
  const pages: Record<string, Uint8Array> = {};
  const jpgByPage = new Map<string, Buffer>();
  const colors = [
    "#010101",
    "#020202",
    "#030303",
    "#040404",
    "#050505",
    "#070707",
    "#080808",
    "#090909",
    "#0a0a0a",
    "#0b0b0b",
    "#0c0c0c",
    "#0d0d0d",
    "#0e0e0e",
    "#0f0f0f",
  ];
  let colorIndex = 0;
  for (let number = 1; number <= 15; number++) {
    if (number === 6) continue;
    const name = `Chapter 088/88x${String(number).padStart(2, "0")}.jpg`;
    const bytes = await jpeg(colors[colorIndex++]!);
    pages[name] = bytes;
    jpgByPage.set(name, bytes);
  }
  pages["Chapter 088/88x06.gif"] = await animatedGif(frameColors);
  const source = cbz(pages);
  const normalized = await normalizeBook(source, onePiece, 88, true);
  const files = unzipSync(normalized);
  const expectedNames = [
    ...Array.from({ length: 5 }, (_, index) => `000${index + 1}.jpg`),
    ...Array.from({ length: 4 }, (_, index) => `000${index + 6}.png`),
    ...Array.from({ length: 9 }, (_, index) => `${String(index + 10).padStart(4, "0")}.jpg`),
    "ComicInfo.xml",
  ];
  assert.deepEqual(Object.keys(files).sort(), expectedNames.sort());
  const jpgNames = [...jpgByPage.keys()].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  for (let index = 0; index < 5; index++)
    assert.deepEqual(Buffer.from(files[`000${index + 1}.jpg`]!), jpgByPage.get(jpgNames[index]!));
  for (let index = 0; index < 9; index++)
    assert.deepEqual(
      Buffer.from(files[`${String(index + 10).padStart(4, "0")}.jpg`]!),
      jpgByPage.get(jpgNames[index + 5]!),
    );
  for (let frame = 0; frame < 4; frame++) {
    const converted = Buffer.from(files[`000${frame + 6}.png`]!);
    const meta = await sharp(converted).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.width, 24);
    assert.equal(meta.height, 36);
    const raw = await centerPixel(converted);
    const channels = raw.length / (24 * 36);
    const middle = Math.floor(12 * 24 + 12) * channels;
    const expected = frameColors[frame]!.replace("#", "");
    assert.deepEqual(
      [...raw.subarray(middle, middle + 3)],
      [0, 2, 4].map((offset) => parseInt(expected.slice(offset, offset + 2), 16)),
      `frame ${frame}`,
    );
  }
  const xml = Buffer.from(files["ComicInfo.xml"]!).toString();
  assert.match(xml, /<PageCount>18<\/PageCount>/);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.pages, 18);
  assert.equal(inspected.info.Number, 88);
  assert.equal(normalized.equals(await normalizeBook(source, onePiece, 88, true)), true);

  const withSourceInfo = cbz({
    ...pages,
    "Chapter 088/ComicInfo.xml": comicInfo("One Piece", 88, 1997, 15, "en"),
  });
  const normalizedFromInfo = await normalizeBook(withSourceInfo, onePiece, 88, true);
  const infoFiles = unzipSync(normalizedFromInfo);
  assert.match(Buffer.from(infoFiles["ComicInfo.xml"]!).toString(), /<PageCount>18<\/PageCount>/);
  assert.equal((await inspectBook(normalizedFromInfo)).pages, 18);
});

test("unsafe GIF pages stay rejected while a valid GIF page does not weaken BMP and archive checks", async () => {
  const page = await jpeg("#102030");
  const sequence = (gifBytes: Uint8Array, extra?: Record<string, Uint8Array>) =>
    cbz({
      "Absolute Batman 025/001.jpg": page,
      "Absolute Batman 025/002.jpg": page,
      "Absolute Batman 025/003.gif": gifBytes,
      ...extra,
    });
  const rejected = (entry: RegExp) => (error: unknown) => {
    const item = error as Error & { rule?: string; entry?: string };
    assert.equal(item.message, "UNSAFE_ARCHIVE");
    assert.equal(item.rule, "unsupported-image-page");
    assert.match(item.entry ?? "", entry);
    return true;
  };
  const validGif = await animatedGif(["#ff0000", "#00ff00"]);
  await assert.rejects(
    normalizeBook(sequence(validGif.subarray(0, validGif.length - 12)), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  await assert.rejects(
    normalizeBook(sequence(Buffer.from("GIF89a")), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  await assert.rejects(
    normalizeBook(sequence(page), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  await assert.rejects(
    normalizeBook(sequence(gifWithFrameCount(9)), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  const oversizedFrame = withLogicalGifSize(await gif("#123456"), 6000, 5000);
  await assert.rejects(
    normalizeBook(sequence(oversizedFrame), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  const fourFrames = await animatedGif(["#ff0000", "#00ff00", "#0000ff", "#ffff00"]);
  const oversizedTotal = withLogicalGifSize(fourFrames, 4000, 2000);
  await assert.rejects(
    normalizeBook(sequence(oversizedTotal), absolute, 25, true),
    rejected(/003\.gif$/),
  );
  const acceptedGif = await gif("#123456");
  await assert.rejects(
    normalizeBook(
      sequence(acceptedGif, { "Absolute Batman 025/004.bmp": strToU8("BM") }),
      absolute,
      25,
      true,
    ),
    rejected(/004\.bmp$/),
  );
});

test("GIF parser enforces color tables and LZW bounds while retaining transparency and disposal", async () => {
  assert.equal(await validateGifPage(minimalGif({ frames: 8 })), 8);
  await assert.rejects(validateGifPage(minimalGif({ frames: 9 })), /UNSAFE_IMAGE/);
  await assert.rejects(validateGifPage(minimalGif({ minCode: 1 })), /UNSAFE_IMAGE/);
  await assert.rejects(validateGifPage(minimalGif({ minCode: 9 })), /UNSAFE_IMAGE/);
  await assert.rejects(
    validateGifPage(minimalGif({ globalTable: false })),
    /UNSAFE_IMAGE/,
  );
  assert.equal(
    await validateGifPage(minimalGif({ globalTable: false, localTable: true })),
    1,
  );
  assert.equal(await validateGifPage(minimalGif({ gce: true })), 1);
  await assert.rejects(
    validateGifPage(minimalGif({ data: [0xff, 0xff] })),
    /Invalid frame data|UNSAFE_IMAGE/,
  );
  const page = await jpeg("#102030");
  const source = cbz({
    "Absolute Batman 025/001.jpg": page,
    "Absolute Batman 025/002.gif": await transparentGif(),
    "Absolute Batman 025/003.jpg": page,
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.jpg",
    "0002.png",
    "0003.png",
    "0004.jpg",
    "ComicInfo.xml",
  ]);
  for (const name of ["0002.png", "0003.png"]) {
    const meta = await sharp(Buffer.from(files[name]!)).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.hasAlpha, true);
    assert.equal(meta.width, 24);
    assert.equal(meta.height, 36);
  }
  assert.equal((await inspectBook(normalized)).pages, 4);
});

test("hidden parent folders reject GIF pages while __MACOSX GIF files stay skipped", async () => {
  const page = await jpeg("#102030");
  const validGif = await gif("#123456");
  await assert.rejects(
    normalizeBook(
      cbz({
        "Absolute Batman 025/001.jpg": page,
        "._pages/002.gif": validGif,
      }),
      absolute,
      25,
      true,
    ),
    (error: unknown) => {
      const item = error as Error & { rule?: string; entry?: string };
      assert.equal(item.message, "UNSAFE_ARCHIVE");
      assert.equal(item.rule, "book-path");
      assert.match(item.entry ?? "", /\._pages\/002\.gif$/);
      return true;
    },
  );
  const appleDouble = cbz({
    "Absolute Batman 025/001.jpg": page,
    "Absolute Batman 025/002.jpg": await jpeg("#405060"),
    "__MACOSX/002.gif": validGif,
  });
  const files = unzipSync(await normalizeBook(appleDouble, absolute, 25, true));
  assert.deepEqual(Object.keys(files).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  assert.equal((await inspectBook(Buffer.from(zipSync(files)))).pages, 2);
  await assert.rejects(
    normalizeBook(
      cbz({
        "Absolute Batman 025/001.jpg": page,
        "__MACOSX/001.gif": validGif,
        "__MACOSX/002.gif": validGif,
      }),
      absolute,
      25,
      true,
    ),
    (error: unknown) => {
      const item = error as Error & { rule?: string; entry?: string };
      assert.equal(item.message, "UNSAFE_ARCHIVE");
      assert.equal(item.rule, "unsupported-image-page");
      assert.match(item.entry ?? "", /__MACOSX\/001\.gif$/);
      return true;
    },
  );
});

test("expanded GIF frames do not duplicate an explicit spread-range label", async () => {
  const source = cbz({
    "Absolute Batman 025/001.jpg": await jpeg("#101010"),
    "Absolute Batman 025/002-003.gif": await animatedGif(["#ff0000", "#00ff00"]),
    "Absolute Batman 025/004.jpg": await jpeg("#202020"),
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.jpg",
    "0002-p002-003.png",
    "0003.png",
    "0004.jpg",
    "ComicInfo.xml",
  ]);
  assert.equal((await inspectBook(normalized)).pages, 4);
});

test("normalizeBook recognizes every volume-label spelling for volume validation", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `Darth Vader ${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  const wrongLabels = [
    "volume-2",
    "vol-2",
    "book-2",
    "book 2",
    "v-2",
    "v_2",
    "volume 2",
    "v02",
    "vol#2",
    "volume#2",
    "vol.#2",
    "vol_#2",
    "volume(2)",
    "book(2)",
    "volume_no_2",
    "volume no. 2",
    "volume\u20132",
    "volume\u20142",
    "volume,2",
    "volume.02",
    "vol#002",
    "book no. 2",
  ];
  for (const label of wrongLabels) {
    await assert.rejects(
      normalizeBook(source(label), vader, 1, true),
      /BAD_METADATA/,
      `wrong volume ${label}`,
    );
  }
  const rightLabels = [
    "volume-1",
    "vol-1",
    "book-1",
    "v-1",
    "vol#1",
    "volume#1",
    "volume(1)",
    "volume_no_1",
    "volume no. 1",
    "volume\u20131",
    "volume,1",
  ];
  for (const label of rightLabels) {
    const normalized = await normalizeBook(source(label), vader, 1, true);
    assert.equal((await inspectBook(normalized)).pages, 4, `right volume ${label}`);
  }
});

test("normalizeBook handles arbitrary punctuation volume separators", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `Darth Vader ${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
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
  const wrong = new Set<string>();
  const right = new Set<string>();
  for (const word of ["volume", "vol", "book", "v"]) {
    for (const separator of archiveSeparators) {
      wrong.add(`${word}${separator}2`);
      wrong.add(`${word}${separator}002`);
      right.add(`${word}${separator}1`);
      right.add(`${word}${separator}001`);
    }
  }
  for (const separator of archiveSeparators) {
    for (const word of ["volume", "v"]) {
      for (const connector of ["no", "no.", "number", "#"]) {
        wrong.add(`${word}${separator}${connector}${separator}2`);
        right.add(`${word}${separator}${connector}${separator}1`);
      }
    }
  }
  for (const separator of [";", "[", "\u2011"]) {
    wrong.add(`VOLUME${separator}2`);
    wrong.add(`Book${separator}No.${separator}02`);
    right.add(`VOLUME${separator}1`);
    right.add(`Book${separator}No.${separator}01`);
  }
  wrong.add("VOLUME NUMBER 2");
  wrong.add("Book No. 02");
  right.add("VOLUME NUMBER 1");
  right.add("Book No. 01");
  for (const label of wrong) {
    await assert.rejects(
      normalizeBook(source(label), vader, 1, true),
      /BAD_METADATA/,
      `wrong volume ${label}`,
    );
  }
  for (const label of right) {
    const normalized = await normalizeBook(source(label), vader, 1, true);
    assert.equal((await inspectBook(normalized)).pages, 4, `right volume ${label}`);
  }
});

test("normalizeBook fails closed on malformed volume labels", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `Darth Vader ${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  for (const base of ["volume x", "volume numbered", "volume abc", "volume issue", "volume one", "volume two"]) {
    for (const unit of [1, 2]) {
      await assert.rejects(
        normalizeBook(source(`${base} ${unit}`), vader, unit, true),
        /BAD_METADATA/,
        `${base} ${unit}`,
      );
    }
  }
  const book: Title = {
    id: "comic:book-of-death",
    name: "Book of Death",
    year: 2015,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const bookNormalized = await normalizeBook(
    cbz({ "Book of Death #1/001.jpg": page }),
    book,
    1,
    true,
  );
  assert.equal((await inspectBook(bookNormalized)).pages, 1);
  const volumeOne: Title = {
    id: "comic:volume-one",
    name: "Volume One",
    year: 2015,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const volumeNormalized = await normalizeBook(
    cbz({ "Volume One #1/001.jpg": page }),
    volumeOne,
    1,
    true,
  );
  assert.equal((await inspectBook(volumeNormalized)).pages, 1);
});

test("normalizeBook fails closed on malformed v and plural volume labels", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `Darth Vader ${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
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
    " x",
    " abc",
    " one",
    ". x",
    "-x",
    "_x",
    " no x",
    " number x",
  ];
  for (const word of words) {
    for (const suffix of suffixes) {
      for (const number of [1, 2]) {
        const label = `${word}${suffix} ${number}`;
        for (const unit of [1, 2]) {
          await assert.rejects(
            normalizeBook(source(label), vader, unit, true),
            /BAD_METADATA/,
            `${label} unit ${unit}`,
          );
        }
      }
    }
  }
});

test("normalizeBook accepts metadata parentheticals before or after the issue number", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const labels = [
    "Darth Vader (Digital) 001",
    "Darth Vader (Digital) #001",
    "Darth Vader (Marvel) 001",
    "Darth Vader (Marvel) #001",
    "Darth Vader (c2c) 001",
    "Darth Vader (c2c) #001",
    "Darth Vader (Scan) 001",
    "Darth Vader (Scan) #001",
    "Darth Vader (Paper) 001",
    "Darth Vader (Paper) #001",
    "Darth Vader 001 (Digital)",
    "Darth Vader #001 (Marvel)",
    "Darth Vader 001 (c2c)",
    "Darth Vader #001 (Scan)",
    "Darth Vader 001 (Paper)",
    "Darth Vader #001 (Paper)",
    "Darth Vader (2012) (Steam) #001",
    "Darth Vader (2012) (Reprint) 001",
    "Darth Vader (2012) (1 of 2) 001",
  ];
  for (const label of labels) {
    const folder = cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
    const folderResult = await normalizeBook(folder, vader, 1, true);
    assert.equal((await inspectBook(folderResult)).pages, 4, `folder ${label}`);
    const file = cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}-${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
    const fileResult = await normalizeBook(file, vader, 1, true);
    assert.equal((await inspectBook(fileResult)).pages, 4, `file ${label}`);
  }
});

test("normalizeBook accepts exact-title folders with numbered pages", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const files: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    files[`Hawkeye/${String(index).padStart(3, "0")}.jpg`] = page;
  const plain = await normalizeBook(cbz(files), hawkeye, 1, true);
  assert.equal((await inspectBook(plain)).pages, 4);
  const withInfo = await normalizeBook(
    cbz({ ...files, "Hawkeye/ComicInfo.xml": comicInfo("Hawkeye", 1, 2012, 4, "en") }),
    hawkeye,
    1,
    true,
  );
  assert.equal((await inspectBook(withInfo)).pages, 4);
});

test("normalizeBook handles parenthetical volume labels and Blue Book titles", async () => {
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const blueBook: Title = {
    id: "comic:blue-book-2023",
    name: "Blue Book",
    year: 2023,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  for (const unit of [1, 2]) {
    await assert.rejects(
      normalizeBook(source("Civil War (v01) (2006)"), civil, unit, true),
      /BAD_METADATA/,
      `parenthetical volume unit ${unit}`,
    );
  }
  const blue = await normalizeBook(source("Blue Book (2023) 001"), blueBook, 1, true);
  assert.equal((await inspectBook(blue)).pages, 4);
  await assert.rejects(
    normalizeBook(source("Blue Book (2023) 001"), blueBook, 2, true),
    /BAD_METADATA/,
  );
  for (const name of ["Book", "Volume"]) {
    const title: Title = {
      id: `comic:${name.toLowerCase()}-2023`,
      name,
      year: 2023,
      kind: "comic",
      aliases: [],
      finished: true,
    };
    const normalized = await normalizeBook(
      source(`${name} 001 (2023)`),
      title,
      1,
      true,
    );
    assert.equal((await inspectBook(normalized)).pages, 4, name);
  }
});

test("normalizeBook accepts release-group folders after the year", async () => {
  const saga: Title = {
    id: "comic:saga-2012",
    name: "Saga",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const files: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    files[`Saga (2012) (Digital) (Group)/${String(index).padStart(3, "0")}.jpg`] = page;
  const normalized = await normalizeBook(cbz(files), saga, 1, true);
  assert.equal((await inspectBook(normalized)).pages, 4);
});

test("normalizeBook unit evidence, count tags, cover drift, and release groups", async () => {
  const hawkeye: Title = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const folder: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    folder[`Hawkeye/${String(index).padStart(3, "0")}.jpg`] = page;
  await assert.rejects(normalizeBook(cbz(folder), hawkeye, 5, true), /BAD_METADATA/);
  const root: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    root[`${String(index).padStart(3, "0")}.jpg`] = page;
  await assert.rejects(normalizeBook(cbz(root), hawkeye, 5, true), /BAD_METADATA/);
  assert.equal((await inspectBook(await normalizeBook(cbz(root), hawkeye, 1, true))).pages, 4);
  for (const label of ["Hawkeye 001 of 5 (2012)", "Hawkeye 001 (of 5) (2012)"]) {
    const files: Record<string, Uint8Array> = {};
    for (let index = 1; index <= 4; index++)
      files[`${label}/${String(index).padStart(3, "0")}.jpg`] = page;
    assert.equal((await inspectBook(await normalizeBook(cbz(files), hawkeye, 1, true))).pages, 4);
  }
  const civil: Title = {
    id: "comic:civil-war-2006",
    name: "Civil War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const drift: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    drift[`Civil War 007 (2007)/${String(index).padStart(3, "0")}.jpg`] = page;
  drift["Civil War 007 (2007)/ComicInfo.xml"] = comicInfo("Civil War", 7, 2007, 4, "en");
  assert.equal((await inspectBook(await normalizeBook(cbz(drift), civil, 7, true))).pages, 4);
  const batman: Title = {
    id: "comic:batman-2016",
    name: "Batman",
    year: 2016,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const group: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    group[`Batman (2016) (Digital) (Son of Ultron-Empire) 001/${String(index).padStart(3, "0")}.jpg`] = page;
  assert.equal((await inspectBook(await normalizeBook(cbz(group), batman, 1, true))).pages, 4);
});

test("normalizeBook rejects wrong series with extra title words", async () => {
  const page = await jpeg("#102030");
  const source = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  const blue: Title = {
    id: "comic:blue-2023",
    name: "Blue",
    year: 2023,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  await assert.rejects(
    normalizeBook(
      source("Blue Book 001 (2023) (Digital) (GreenGiant)"),
      blue,
      1,
      true,
    ),
    /BAD_METADATA/,
  );
  const war: Title = {
    id: "comic:war-2006",
    name: "War",
    year: 2006,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  await assert.rejects(
    normalizeBook(source("Uncivil War 001 (2006) (Digital)"), war, 1, true),
    /BAD_METADATA/,
  );
});

test("normalizeBook refuses mislabeled issue numbers with metadata parentheticals", async () => {
  const vader: Title = {
    id: "comic:darth-vader-2017",
    name: "Darth Vader",
    year: 2017,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const folder = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}/${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  const pageNames = (label: string) =>
    cbz(
      Object.fromEntries(
        Array.from({ length: 4 }, (_, index) => [
          `${label}-${String(index + 1).padStart(3, "0")}.jpg`,
          page,
        ]),
      ),
    );
  for (const tag of ["Digital", "Marvel", "c2c", "Scan", "Paper"]) {
    for (const [label, wrongUnit] of [
      [`Darth Vader (${tag}) 002`, 1],
      [`Darth Vader (${tag}) 001`, 2],
      [`Darth Vader (${tag}) #002`, 1],
    ] as const) {
      await assert.rejects(
        normalizeBook(folder(label), vader, wrongUnit, true),
        /BAD_METADATA/,
        `folder ${label} unit ${wrongUnit}`,
      );
      await assert.rejects(
        normalizeBook(pageNames(label), vader, wrongUnit, true),
        /BAD_METADATA/,
        `pages ${label} unit ${wrongUnit}`,
      );
    }
  }
});

test("normalizeBook rejects invalid ZIP entry punctuation", async () => {
  const page = await jpeg("#102030");
  for (const name of ["p?1.jpg", "p*1.jpg", "p|1.jpg", "001.jpg.", "CON.jpg"]) {
    await assert.rejects(
      normalizeBook(cbz({ [name]: page }), absolute, 25, true),
      /UNSAFE_(ARCHIVE|PATH)/,
      name,
    );
  }
  assert.throws(
    () => listing("Path = 001.jpg\u200b\nSize = 1\n", { dataLength: 1024 }),
    /UNSAFE_ARCHIVE/,
  );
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
  await assert.rejects(normalizeBook(generic, absolute, 25, true), /BAD_METADATA/);
  const normalized = await normalizeBook(generic, absolute, 1, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Absolute Batman");
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.pages, 2);
});

test("preserves explicit page-label spread ranges in normalized page names", async () => {
  const pages = [await jpeg("#102030"), await jpeg("#405060"), await jpeg("#708090")];
  const entries: Record<string, Uint8Array> = {
    "One Piece v01/001.jpg": pages[0],
    "One Piece v01/002-003.jpg": pages[1],
    "One Piece v01/004.jpg": pages[2],
  };
  for (let page = 5; page <= 101; page++)
    entries[`One Piece v01/${String(page).padStart(3, "0")}.jpg`] =
      pages[page % pages.length];
  const files = unzipSync(await normalizeBook(cbz(entries), onePiece, 1, true));
  const names = Object.keys(files).sort();
  assert.equal(names.length, 101);
  assert.equal(names[0], "0001.jpg");
  assert.equal(names[1], "0002-p002-003.jpg");
  assert.equal(names[2], "0003.jpg");
  assert.equal(names[100], "ComicInfo.xml");
  assert.deepEqual(Buffer.from(files["0002-p002-003.jpg"]), pages[1]);
  assert.equal((await inspectBook(Buffer.from(zipSync(files)))).pages, 100);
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
    comicInfo("Absolute Batman", 25, 2026, 2, "en"),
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

test("one-shot and collection comics rebuild unusable ComicInfo numbers but keep series and year strict", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const superman: Title = {
    id: "comic:superman-by-grant-morrison-omnibus",
    name: "Superman by Grant Morrison Omnibus",
    year: 2021,
    kind: "comic",
    aliases: [
      "Superman by Grant Morrison Omnibus (2021)",
      "Superman Grant Morrison Omnibus",
      "Superman by Grant Morrison",
      "Grant Morrison Superman Omnibus",
    ],
    finished: true,
    released: 1,
  };
  const xml = (number: string, series = superman.name, year = 2021) =>
    strToU8(
      "<ComicInfo><Series>" +
        series +
        "</Series><Number>" +
        number +
        "</Number><Year>" +
        year +
        "</Year><PageCount>2</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
    );
  const archive = (number: string, series = superman.name, year = 2021) =>
    cbz({ "ComicInfo.xml": xml(number, series, year), "001.jpg": pages[0], "002.jpg": pages[1] });
  const normalized = await normalizeBook(archive("[nn]"), superman, 1, true, {
    oneShot: true,
    collection: true,
  });
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, superman.name);
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, 2021);
  await assert.rejects(
    normalizeBook(archive("[nn]", "Superman"), superman, 1, true, {
      oneShot: true,
      collection: true,
    }),
    /BAD_METADATA/,
  );
  await assert.rejects(
    normalizeBook(archive("[nn]", superman.name, 2020), superman, 1, true, {
      oneShot: true,
      collection: true,
    }),
    /BAD_METADATA/,
  );
  await assert.rejects(
    normalizeBook(archive("2"), superman, 1, true, { oneShot: true, collection: true }),
    /BAD_METADATA/,
  );
  await assert.rejects(normalizeBook(archive("[nn]"), superman, 1, true), /BAD_METADATA/);
  const radiant: Title = {
    id: "comic:radiant-black-2021",
    name: "Radiant Black",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: false,
    released: 44,
  };
  const collection = await normalizeBook(
    cbz({
      "ComicInfo.xml": xml("[nn]", "Radiant Black", 2021),
      "001.jpg": pages[0],
      "002.jpg": pages[1],
    }),
    radiant,
    1,
    true,
    { collection: true },
  );
  assert.equal((await inspectBook(collection)).info.Number, 1);
});

test("CBZ ComicInfo without Year uses the approved plan year while keeping series and issue strict", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const missingYear = (series: string, number: number) =>
    strToU8(
      "<ComicInfo><Series>" +
        series +
        "</Series><Number>" +
        number +
        "</Number><PageCount>2</PageCount></ComicInfo>",
    );
  const normalized = await normalizeBook(
    cbz({
      "ComicInfo.xml": missingYear("Absolute Batman", 25),
      "001.jpg": pages[0],
      "002.jpg": pages[1],
    }),
    absolute,
    25,
    true,
  );
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Absolute Batman");
  assert.equal(inspected.info.Number, 25);
  assert.equal(inspected.info.Year, 2024);
  const radiant: Title = {
    id: "comic:radiant-black-2021",
    name: "Radiant Black",
    year: 2021,
    kind: "comic",
    aliases: [],
    finished: false,
    released: 44,
  };
  const collection = await normalizeBook(
    cbz({
      "ComicInfo.xml": missingYear("Radiant Black", 1),
      "001.jpg": pages[0],
      "002.jpg": pages[1],
    }),
    radiant,
    1,
    true,
    { collection: true },
  );
  assert.equal((await inspectBook(collection)).info.Year, 2021);
  for (const xml of [
    missingYear("Superman", 25),
    missingYear("Absolute Batman", 26),
    strToU8(
      "<ComicInfo><Series>Absolute Batman</Series><Number>25</Number><Year>2026</Year><PageCount>2</PageCount></ComicInfo>",
    ),
  ])
    await assert.rejects(
      normalizeBook(
        cbz({ "ComicInfo.xml": xml, "001.jpg": pages[0], "002.jpg": pages[1] }),
        absolute,
        25,
        true,
      ),
      /BAD_METADATA/,
    );
});

test("accepts later cover year in ComicInfo for an ongoing comic and normalizes to series year", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const transformers: Title = {
    id: "comic:transformers-2023",
    name: "Transformers",
    year: 2023,
    kind: "comic",
    aliases: ["Skybound Transformers"],
    finished: false,
  };
  const source = cbz({
    "ComicInfo.xml": comicInfo("Transformers", 2, 2024, 2, "EN"),
    "Transformers 002-0000.jpg": pages[0],
    "Transformers 002-0001.jpg": pages[1],
  });
  const normalized = await normalizeBook(source, transformers, 2, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Transformers");
  assert.equal(inspected.info.Number, 2);
  assert.equal(inspected.info.Year, 2023);
  assert.equal(inspected.info.LanguageISO, "en");
  assert.doesNotThrow(() => validateIdentity(transformers, 2, inspected.info));

  const earlierYear = cbz({
    "ComicInfo.xml": comicInfo("Transformers", 2, 2022, 2, "EN"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(earlierYear, transformers, 2, true), /BAD_METADATA/);
  const finished = { ...transformers, finished: true };
  const finishedNormalized = await normalizeBook(source, finished, 2, true);
  assert.equal((await inspectBook(finishedNormalized)).info.Year, 2023);
});

test("accepts a consistent later cover year for a long-running finished comic", async () => {
  const pages = [await jpeg("#123456"), await jpeg("#654321")];
  const wicked: Title = {
    id: "comic:wicked-divine-2014",
    name: "The Wicked + The Divine",
    year: 2014,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const source = cbz({
    "ComicInfo.xml": comicInfo("The Wicked + The Divine", 23, 2017, 2, "EN"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  const normalized = await normalizeBook(source, wicked, 23, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Number, 23);
  assert.equal(inspected.info.Year, 2014);
  const oldYear = cbz({
    "ComicInfo.xml": comicInfo("The Wicked + The Divine", 23, 2011, 2, "EN"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  await assert.rejects(normalizeBook(oldYear, wicked, 23, true), /BAD_METADATA/);
  const ultimate: Title = {
    id: "comic:ultimate-spider-man-2000",
    name: "Ultimate Spider-Man",
    year: 2000,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const futureIssue = cbz({
    "ComicInfo.xml": comicInfo("Ultimate Spider-Man", 1, 2024, 2, "EN"),
    "001.jpg": pages[0],
    "002.jpg": pages[1],
  });
  await assert.rejects(
    normalizeBook(futureIssue, ultimate, 1, true),
    /BAD_METADATA/,
  );
});

test("normalizeBook explicit issue number wins over a run-number volume label", async () => {
  const daredevil: Title = {
    id: "comic:daredevil-2022",
    name: "Daredevil",
    year: 2022,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  const files: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 4; index++)
    files[
      `Daredevil Vol 8 #001 (2022) (Digital)/${String(index).padStart(3, "0")}.jpg`
    ] = page;
  const normalized = await normalizeBook(cbz(files), daredevil, 1, true);
  assert.equal((await inspectBook(normalized)).pages, 4);
  await assert.rejects(
    normalizeBook(cbz(files), daredevil, 8, true),
    /BAD_METADATA/,
  );
});

test("normalizeBook chapter conflicts are refused even with explicit issue one", async () => {
  const daredevil: Title = {
    id: "comic:daredevil-2022",
    name: "Daredevil",
    year: 2022,
    kind: "comic",
    aliases: [],
    finished: true,
  };
  const page = await jpeg("#102030");
  for (const label of [
    "Daredevil Ch 5 #001 (2022)",
    "Daredevil Vol 8 Ch 5 #001 (2022)",
  ]) {
    const files: Record<string, Uint8Array> = {};
    for (let index = 1; index <= 2; index++)
      files[`${label}/${String(index).padStart(3, "0")}.jpg`] = page;
    await assert.rejects(
      normalizeBook(cbz(files), daredevil, 1, true, { collection: true }),
      /BAD_METADATA/,
      label,
    );
  }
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
  const volumeEntries: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 100; page++)
    volumeEntries[`One Piece v01/${String(page).padStart(3, "0")}.jpg`] =
      pages[page % pages.length];
  const source = cbz(volumeEntries);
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
  const volumeOneEntries: Record<string, Uint8Array> = {};
  for (let page = 1; page <= 100; page++)
    volumeOneEntries[`One Piece v01/${String(page).padStart(3, "0")}.jpg`] =
      pages[page % pages.length];
  const volumeOne = cbz(volumeOneEntries);
  assert.equal((await inspectBook(await normalizeBook(volumeOne, onePiece, 1, true))).info.Number, 1);
});

test("accepts real scene manga chapter and original-volume labels and still refuses wrong work or volume", async () => {
  const pages = [await jpeg("#aabbcc"), await jpeg("#ccbbaa")];
  const masterEntries: Record<string, Uint8Array> = {};
  for (let index = 0; index < 40; index++) {
    const chapter = index < 20 ? "001" : index === 20 ? "001x1" : "002";
    const original = index < 20 ? "01" : "02";
    masterEntries[
      `One Piece - c${chapter} (v${original}) - p${String(index).padStart(3, "0")} [Digital-HD] [danke-Empire].jpg`
    ] = pages[index % pages.length];
  }
  const master = cbz(masterEntries);
  const masterName = "One Piece Master Edition v01 (2016) (Digital) (danke-Empire).cbz";
  const normalized = await normalizeBook(master, onePiece, 1, true, {
    sourceName: masterName,
  });
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "One Piece");
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, 1997);
  assert.equal(inspected.info.LanguageISO, "en");
  await assert.rejects(normalizeBook(master, onePiece, 1, true), /BAD_METADATA/);
  await assert.rejects(
    normalizeBook(master, onePiece, 1, true, {
      sourceName: "One Piece Master Edition v02 (2016) (Digital) (danke-Empire).cbz",
    }),
    /BAD_METADATA/,
  );
  const wrongWork = cbz({
    "Superman - c001 (v01) - p000 [Digital-HD] [danke-Empire].jpg": pages[0],
  });
  await assert.rejects(normalizeBook(wrongWork, onePiece, 1, true), /BAD_METADATA/);

  const officialEntries: Record<string, Uint8Array> = {};
  for (let index = 0; index < 40; index++) {
    const chapter = index % 2 === 0 ? "c51" : "c52";
    officialEntries[
      `One Piece v09 c51-57 [Omanga]/One Piece v09 ${chapter} - ${String(index + 1).padStart(3, "0")}.jpg`
    ] = pages[index % pages.length];
  }
  const official = cbz(officialEntries);
  assert.equal((await inspectBook(await normalizeBook(official, onePiece, 9, true))).info.Number, 9);
  await assert.rejects(normalizeBook(official, onePiece, 8, true), /BAD_METADATA/);

  const tokyopopEntries: Record<string, Uint8Array> = {};
  for (let index = 0; index < 100; index++) {
    tokyopopEntries[
      `One Piece v01 (2005) (case-DCP)/One Piece 01x${String(index).padStart(2, "0")} p${String(index).padStart(3, "0")} (case-DCP).jpg`
    ] = pages[index % pages.length];
  }
  const tokyopop = cbz(tokyopopEntries);
  assert.equal(
    (await inspectBook(await normalizeBook(tokyopop, onePiece, 1, true))).info.Number,
    1,
  );
  await assert.rejects(normalizeBook(tokyopop, onePiece, 2, true), /BAD_METADATA/);
});

test("refuses ambiguous page volumes, single chapters and tiny manga volumes", async () => {
  const pages = [await jpeg("#aabbcc"), await jpeg("#ccbbaa")];
  const ambiguous: Record<string, Uint8Array> = {};
  for (let index = 0; index < 40; index++) {
    const original = ["01", "02", "04"][index % 3];
    ambiguous[
      `One Piece - c${String(index + 1).padStart(3, "0")} (v${original}) - p${String(index).padStart(3, "0")}.jpg`
    ] = pages[index % pages.length];
  }
  await assert.rejects(normalizeBook(cbz(ambiguous), onePiece, 5, true), /BAD_METADATA/);
  const singleChapter: Record<string, Uint8Array> = {};
  for (let index = 0; index < 40; index++) {
    singleChapter[
      `One Piece - c001 (v01) - p${String(index).padStart(3, "0")}.jpg`
    ] = pages[index % pages.length];
  }
  await assert.rejects(
    normalizeBook(cbz(singleChapter), onePiece, 1, true, {
      sourceName: "One Piece Master Edition v01 (2016) (Digital) (danke-Empire).cbz",
    }),
    /BAD_METADATA/,
  );
  const fullLengthSingleChapter: Record<string, Uint8Array> = {};
  for (let index = 0; index < 100; index++) {
    fullLengthSingleChapter[
      `One Piece - c010 (v01) - p${String(index).padStart(3, "0")}.jpg`
    ] = pages[index % pages.length];
  }
  await assert.rejects(
    normalizeBook(cbz(fullLengthSingleChapter), onePiece, 1, true, {
      sourceName: "One Piece Master Edition v01 (2016) (Digital) (danke-Empire).cbz",
    }),
    /BAD_METADATA/,
  );
  await assert.rejects(
    normalizeBook(cbz({ "One Piece v01/001.jpg": pages[0] }), onePiece, 1, true),
    /BAD_METADATA/,
  );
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

test("books have no total-size ceiling while archive structure stays bounded", async () => {
  assert.equal(bookArchiveLimit(false), Number.MAX_SAFE_INTEGER);
  assert.equal(bookArchiveLimit(true), Number.MAX_SAFE_INTEGER);
  assert.equal(BOOK_LIMIT.maxEntryBytes, 16 * mib);
  assert.equal(BOOK_LIMIT.maxRatio, 150);
  assert.equal(BOOK_LIMIT.totalRatio, 50);
  assert.equal(BOOK_LIMIT.minExpandedBytes, 64 * mib);
  assert.equal(bookLimits(128 * mib, false).maxExpandedBytes, 128 * mib * 50);
  assert.equal(bookLimits(220 * mib, true).maxExpandedBytes, 220 * mib * 50);
  assert.equal(bookLimits(320 * mib, true).maxExpandedBytes, 320 * mib * 50);
  assert.equal(bookLimits(1 * mib, false).maxExpandedBytes, 64 * mib);
  assert.equal(bookLimits(5 * 1024 * mib, false).maxExpandedBytes, 5 * 1024 * mib * 50);
  assert.throws(() => bookLimits(0, true), /ARCHIVE_LIMIT/);
  assert.equal(bookLimits(128 * mib + 1, false).maxExpandedBytes, (128 * mib + 1) * 50);
  assert.equal(bookLimits(320 * mib + 1, true).maxExpandedBytes, (320 * mib + 1) * 50);

  const oversized = Buffer.alloc(128 * mib + 1);
  try {
    await assert.rejects(
      inspectBook(oversized),
      (error: Error) => error.message !== "ARCHIVE_LIMIT",
    );
  } finally {
    oversized.fill(0);
  }
});

test("real comic and compressible black-and-white manga pages pass the expansion budget", async () => {
  const noise = async (width: number, height: number) => {
    const raw = Buffer.alloc(width * height * 3);
    let state = 123456789;
    for (let i = 0; i < raw.length; i++) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      raw[i] = state >>> 24;
    }
    return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
  };
  const bw = async (width: number, height: number) => {
    const raw = Buffer.alloc(width * height, 255);
    for (let y = 80; y < height - 80; y += 32)
      for (let x = 80; x < width - 80; x++) if ((x + y) % 9 < 2) raw[y * width + x] = 0;
    return sharp(raw, { raw: { width, height, channels: 1 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
  };
  const comicPages = await Promise.all([1, 2, 3, 4].map(() => noise(800, 1200)));
  const comicFiles: Record<string, Uint8Array> = {};
  let comicExpanded = 0;
  for (let i = 0; i < comicPages.length; i++) {
    comicFiles["Absolute Batman 025/" + String(i + 1).padStart(3, "0") + ".jpg"] =
      comicPages[i] as Buffer;
    comicExpanded += (comicPages[i] as Buffer).length;
  }
  const comic = cbz(comicFiles, 6);
  assert.ok(bookLimits(comic.length, false).maxExpandedBytes >= comicExpanded);
  const normalizedComic = await normalizeBook(comic, absolute, 25, true);
  assert.equal((await inspectBook(normalizedComic)).pages, 4);
  const mangaPages = await Promise.all([1, 2, 3, 4].map(() => bw(1200, 1800)));
  const mangaFiles: Record<string, Uint8Array> = {};
  let mangaExpanded = 0;
  for (let i = 0; i < 40; i++) {
    mangaFiles[
      `One Piece v01/One Piece v01 ${i < 20 ? "c001" : "c002"} - ${String(i + 1).padStart(3, "0")}.png`
    ] = mangaPages[i % mangaPages.length] as Buffer;
    mangaExpanded += (mangaPages[i % mangaPages.length] as Buffer).length;
  }
  const manga = cbz(mangaFiles, 6);
  assert.ok(bookLimits(manga.length, true).maxExpandedBytes >= mangaExpanded);
  const normalizedManga = await normalizeBook(manga, onePiece, 1, true);
  assert.equal((await inspectBook(normalizedManga)).pages, 40);
});

test("expansion budget fails exactly above max(64 MiB, 50 x compressed size)", () => {
  const entry = (name: string, size: number) => "Path = " + name + "\nSize = " + size + "\n";
  const atLimit = entry("001.jpg", 32 * mib) + "\n" + entry("002.jpg", 32 * mib);
  assert.equal(listing(atLimit, { dataLength: 1 * mib }).length, 2);
  assert.throws(
    () => listing(atLimit + "\n" + entry("003.jpg", 1), { dataLength: 1 * mib }),
    /UNSAFE_ARCHIVE/,
  );
  const scaled = entry("001.jpg", 50 * mib) + "\n" + entry("002.jpg", 50 * mib);
  assert.equal(listing(scaled, { dataLength: 2 * mib }).length, 2);
  assert.throws(
    () => listing(scaled + "\n" + entry("003.jpg", 1), { dataLength: 2 * mib }),
    /UNSAFE_ARCHIVE/,
  );
});

test("rejects a high-ratio archive whose total expanded size exceeds the budget", async () => {
  const block = Buffer.alloc(4 * 1024);
  for (let i = 0; i < block.length; i++) block[i] = (i * 37 + 11) & 0xff;
  const page = Buffer.alloc(mib);
  for (let i = 0; i < page.length; i += block.length) block.copy(page, i);
  const files: Record<string, Uint8Array> = {};
  for (let i = 1; i <= 70; i++) files[String(i).padStart(4, "0") + ".jpg"] = page;
  files["ComicInfo.xml"] = strToU8(
    "<ComicInfo><Series>Absolute Batman</Series><Number>25</Number><Year>2024</Year><PageCount>70</PageCount></ComicInfo>",
  );
  const bomb = cbz(files, 6);
  assert.ok(bomb.length < 2 * mib);
  assert.ok(70 * mib > bookLimits(bomb.length, false).maxExpandedBytes);
  await assert.rejects(inspectBook(bomb), /UNSAFE_ARCHIVE/);
  await assert.rejects(normalizeBook(bomb, absolute, 25, true), /UNSAFE_ARCHIVE/);
});

test("grants have no book size ceiling and keep chapter coverage explicit", () => {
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
  assert.equal(manifest([{ ...volume, bytes: 320 * mib + 1 }]).length, 1);
  assert.equal(manifest([{ ...volume, bytes: 1024 * 1024 ** 2 }]).length, 1);
  assert.equal(manifest([{ ...volume, bytes: 200 * mib, sidecar: undefined }]).length, 1);
  assert.equal(
    manifest([{ ...volume, kind: "comic", bytes: 200 * mib, sidecar: undefined }]).length,
    1,
  );
  assert.throws(
    () => manifest([{ ...volume, sidecar: "not-a-volume" }]),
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

test("skips benign real-world comic archive extras without weakening page checks", async () => {
  const pages = [await jpeg("#112233"), await jpeg("#332211")];
  const source = cbz({
    "Absolute Batman 025/": new Uint8Array(0),
    "Absolute Batman 025/001.jpg": pages[0],
    "Absolute Batman 025/002.jpg": pages[1],
    "Absolute Batman 025/info.nfo": strToU8("release notes"),
    "Absolute Batman 025/descript.ion": strToU8("metadata"),
    "Absolute Batman 025/readme.txt": strToU8("notes"),
    "Absolute Batman 025/source.url": strToU8("[InternetShortcut]"),
    "Absolute Batman 025/.DS_Store": strToU8("junk"),
    "Absolute Batman 025/.nomedia": new Uint8Array(0),
    "Absolute Batman 025/Thumbs.db": strToU8("junk"),
    "Absolute Batman 025/zWater.jpg": await jpeg("#445566"),
    "__MACOSX/": new Uint8Array(0),
    "__MACOSX/Absolute Batman 025/._001.jpg": strToU8("junk"),
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  assert.deepEqual(Buffer.from(files["0001.jpg"]), pages[0]);
  assert.deepEqual(Buffer.from(files["0002.jpg"]), pages[1]);
  assert.equal((await inspectBook(normalized)).pages, 2);
});

test("accepts zero-byte .nomedia side files but rejects unsafe hidden archive entries", async () => {
  const pages = [await jpeg("#123123"), await jpeg("#321321")];
  const source = cbz({
    "Absolute Batman 025/": new Uint8Array(0),
    "Absolute Batman 025/001.jpg": pages[0],
    "Absolute Batman 025/002.jpg": pages[1],
    "Absolute Batman 025/.nomedia": new Uint8Array(0),
  });
  const normalized = await normalizeBook(source, absolute, 25, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), ["0001.jpg", "0002.jpg", "ComicInfo.xml"]);
  assert.equal((await inspectBook(normalized)).pages, 2);

  const hiddenCases: Array<Record<string, Uint8Array>> = [
    { "Absolute Batman 025/001.jpg": pages[0], "Absolute Batman 025/.secret": pages[1] },
    { "Absolute Batman 025/.nomedia/001.jpg": pages[0], "Absolute Batman 025/002.jpg": pages[1] },
    { ".nomedia/001.jpg": pages[0], "Absolute Batman 025/002.jpg": pages[1] },
  ];
  for (const hidden of hiddenCases)
    await assert.rejects(() => normalizeBook(cbz(hidden), absolute, 25, true), /UNSAFE_ARCHIVE/);
});

test(
  "prepareArchive rebuilds scraped comic metadata and drops benign scanner extras from CBRs",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const title: Title = {
      id: "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
      name: "Iron Man Epic Collection Vol. 1: The Golden Avenger",
      year: 2014,
      kind: "comic",
      aliases: ["Iron Man Epic Collection: The Golden Avenger"],
      finished: true,
    };
    const pages = [await jpeg("#101010"), await jpeg("#202020")];
    const scraped = strToU8(
      '<ComicInfo><Series>Iron Man Epic Collection: The Golden Avenger</Series><PageCount>2</PageCount><LanguageISO>en</LanguageISO></ComicInfo>',
    );
    const source = rar({
      "Iron Man Epic Collection - The Golden Avenger-000.jpg": pages[0],
      "Iron Man Epic Collection - The Golden Avenger-001.jpg": pages[1],
      "zWater.jpg": await jpeg("#303030"),
      "ComicInfo.xml": scraped,
    });
    const dir = await fsp.mkdtemp(join(tmpdir(), "mm-epicarch-"));
    try {
      const path = join(dir, "source.cbr");
      await fsp.writeFile(path, source);
      const [grant] = manifest([
        {
          title: title.id,
          year: title.year,
          kind: "comic",
          season: 1,
          unit: 1,
          authorized: true,
          name: title.name,
          bytes: source.length,
          sha256: createHash("sha256").update(source).digest("hex"),
          via: { type: "local", file: "source.cbr" },
          archive: { format: "cbr" },
        },
      ]);
      const prepared = await prepareArchive(path, grant, title);
      const preparedFiles = unzipSync(prepared);
      assert.equal(
        Object.keys(preparedFiles).filter((name) => /\.jpe?g$/.test(name)).length,
        2,
      );
      const xml = Buffer.from(preparedFiles["ComicInfo.xml"]).toString();
      assert.match(xml, /<Series>Iron Man Epic Collection Vol\. 1: The Golden Avenger<\/Series>/);
      assert.match(xml, /<Number>1<\/Number>/);
      assert.match(xml, /<Year>2014<\/Year>/);
      const normalized = await normalizeBook(prepared, title, 1, true, { oneShot: true });
      const inspected = await inspectBook(normalized);
      assert.equal(inspected.info.Series, title.name);
      assert.equal(inspected.info.Number, 1);
      assert.equal(inspected.info.Year, 2014);
      assert.equal(inspected.pages, 2);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "prepareArchive expands valid page-like GIF frames and skips a lone odd GIF side file",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const pages = [await jpeg("#101010"), await jpeg("#202020")];
    const source = rar({
      "001.jpg": pages[0],
      "002.jpg": pages[1],
      "003.gif": await animatedGif(["#ff0000", "#00ff00"]),
      "watermark.gif": await gif("#303030"),
    });
    const dir = await fsp.mkdtemp(join(tmpdir(), "mm-epicgif-"));
    try {
      const path = join(dir, "source.cbr");
      await fsp.writeFile(path, source);
      const [grant] = manifest([
        {
          title: absolute.id,
          year: absolute.year,
          kind: "comic",
          season: 1,
          unit: 25,
          authorized: true,
          name: absolute.name,
          bytes: source.length,
          sha256: createHash("sha256").update(source).digest("hex"),
          via: { type: "local", file: "source.cbr" },
          archive: { format: "cbr" },
        },
      ]);
      const prepared = await prepareArchive(path, grant, absolute);
      const preparedFiles = unzipSync(prepared);
      assert.deepEqual(
        Object.keys(preparedFiles).filter((name) => name !== "ComicInfo.xml").sort(),
        ["0001.jpeg", "0002.jpeg", "0003.png", "0004.png"],
      );
      assert.match(
        Buffer.from(preparedFiles["ComicInfo.xml"]!).toString(),
        /<PageCount>4<\/PageCount>/,
      );
      assert.equal((await inspectBook(prepared)).pages, 4);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "prepareArchive updates manga ComicInfo PageCount after GIF frame expansion",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const source = rar({
      "001.jpg": await jpeg("#101010"),
      "002.jpg": await jpeg("#202020"),
      "003.gif": await animatedGif(["#ff0000", "#00ff00"]),
      "004.jpg": await jpeg("#303030"),
      "ComicInfo.xml": strToU8(
        "<ComicInfo><Series>One Piece</Series><Number>1</Number><Year>1997</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO><Title>Keep Manga Metadata</Title></ComicInfo>",
      ),
    });
    const prepared = await prepareLocalRar(source, onePiece, 1);
    const files = unzipSync(prepared);
    assert.deepEqual(
      Object.keys(files).filter((name) => name !== "ComicInfo.xml").sort(),
      ["0001.jpeg", "0002.jpeg", "0003.png", "0004.png", "0005.jpeg"],
    );
    const xml = Buffer.from(files["ComicInfo.xml"]!).toString();
    assert.match(xml, /<PageCount>5<\/PageCount>/);
    assert.match(xml, /<Title>Keep Manga Metadata<\/Title>/);
    assert.match(xml, /<LanguageISO>en<\/LanguageISO>/);
    assert.match(xml, /<Series>One Piece<\/Series>/);
    const inspected = await inspectBook(prepared);
    assert.equal(inspected.pages, 5);
    assert.equal(inspected.info.PageCount, 5);
    assert.equal(inspected.info.Title, "Keep Manga Metadata");
  },
);

test(
  "prepareArchive keeps RAR extension tolerance for mislabeled static pages",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const pngBytes = await png("#123456");
    const webpBytes = await sharp({
      create: { width: 24, height: 36, channels: 3, background: "#654321" },
    })
      .webp()
      .toBuffer();
    const source = rar({
      "001.jpg": pngBytes,
      "002.jpg": webpBytes,
    });
    const prepared = await prepareLocalRar(source, absolute, 25);
    const files = unzipSync(prepared);
    assert.deepEqual(
      Object.keys(files).filter((name) => name !== "ComicInfo.xml").sort(),
      ["0001.png", "0002.webp"],
    );
    assert.deepEqual(Buffer.from(files["0001.png"]!), pngBytes);
    assert.deepEqual(Buffer.from(files["0002.webp"]!), webpBytes);
    assert.equal((await inspectBook(prepared)).pages, 2);
  },
);

test(
  "prepareArchive caps expanded GIF output pages at BOOK_LIMIT.maxEntries",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const source = rar({
      "001.jpg": await jpeg("#101010"),
      "002.gif": await animatedGif(["#ff0000", "#00ff00", "#0000ff", "#ffff00"]),
    });
    const limit = BOOK_LIMIT as unknown as { maxEntries: number };
    const previous = limit.maxEntries;
    try {
      limit.maxEntries = 3;
      await assert.rejects(
        prepareLocalRar(source, absolute, 25),
        (error: unknown) => {
          const item = error as Error & { rule?: string; entry?: string };
          assert.equal(item.message, "UNSAFE_ARCHIVE");
          assert.equal(item.rule, "rar-page-count");
          assert.match(item.entry ?? "", /002\.gif$/);
          return true;
        },
      );
    } finally {
      limit.maxEntries = previous;
    }
  },
);

test(
  "Radiant Black #1-3 collection CBR with ComicInfo missing Year normalizes from the plan",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const title: Title = {
      id: "comic:radiant-black-2021",
      name: "Radiant Black",
      year: 2021,
      kind: "comic",
      aliases: ["Radiant Black Image", "Radiant Black Kyle Higgins"],
      finished: false,
      released: 44,
    };
    const pages = [await jpeg("#101010"), await jpeg("#202020")];
    const source = rar({
      "Radiant Black 001-001.jpg": pages[0],
      "Radiant Black 001-002.jpg": pages[1],
      "ComicInfo.xml": strToU8(
        "<ComicInfo><Series>Radiant Black</Series><Number>1</Number><PageCount>2</PageCount></ComicInfo>",
      ),
    });
    const dir = await fsp.mkdtemp(join(tmpdir(), "mm-radiant-"));
    try {
      const path = join(dir, "source.cbr");
      await fsp.writeFile(path, source);
      const [grant] = manifest([
        {
          title: title.id,
          year: title.year,
          kind: "comic",
          season: 1,
          unit: 1,
          authorized: true,
          name: title.name,
          bytes: source.length,
          sha256: createHash("sha256").update(source).digest("hex"),
          via: { type: "local", file: "source.cbr" },
          archive: { format: "cbr" },
        },
      ]);
      const prepared = await prepareArchive(path, grant, title);
      const normalized = await normalizeBook(prepared, title, 1, true, { collection: true });
      const inspected = await inspectBook(normalized);
      assert.equal(inspected.info.Series, "Radiant Black");
      assert.equal(inspected.info.Number, 1);
      assert.equal(inspected.info.Year, 2021);
      assert.equal(inspected.pages, 2);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
);

test("normalizes a collection archive of nested CBZ issues in natural issue and page order", async () => {
  const marvels: Title = {
    id: "comic:marvels-1994",
    name: "Marvels",
    year: 1994,
    kind: "comic",
    aliases: [],
  };
  const pages = [
    await jpeg("#010101"),
    await jpeg("#020202"),
    await jpeg("#030303"),
    await jpeg("#040404"),
  ];
  const credit = await jpeg("#050505");
  const issue1 = cbz({
    "Issue 001/002.jpg": pages[1],
    "Issue 001/001.jpg": pages[0],
    "Issue 001/WallZone.jpg": credit,
    "Issue 001/descript.ion": strToU8("metadata"),
  });
  const issue2 = cbz({ "Issue 002/001.jpg": pages[2], "Issue 002/002.jpg": pages[3] });
  const folder = "Marvels 00-04 (1994) GetComics.INFO";
  const outer = cbz({
    [`${folder}/`]: new Uint8Array(0),
    [`${folder}/Marvels 002 (1994).cbz`]: issue2,
    [`${folder}/Marvels 001 (1994).cbz`]: issue1,
    [`${folder}/readme.txt`]: strToU8("collection notes"),
  });
  const normalized = await normalizeBook(outer, marvels, 1, true);
  const files = unzipSync(normalized);
  assert.deepEqual(
    Object.keys(files).sort(),
    ["0001.jpg", "0002.jpg", "0003.jpg", "0004.jpg", "0005.jpg", "ComicInfo.xml"],
  );
  const expected = [pages[0], pages[1], credit, pages[2], pages[3]];
  for (let index = 0; index < expected.length; index++)
    assert.deepEqual(
      Buffer.from(files[String(index + 1).padStart(4, "0") + ".jpg"]),
      expected[index],
    );
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.info.Series, "Marvels");
  assert.equal(inspected.pages, 5);
});

test(
  "nested CBR extraction uses the verified processing area and cleans up",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const marvels: Title = {
      id: "comic:marvels-1994",
      name: "Marvels",
      year: 1994,
      kind: "comic",
      aliases: [],
    };
    const pages = [await jpeg("#111111"), await jpeg("#222222")];
    const issue = rar({ "001.jpg": pages[0], "002.jpg": pages[1] });
    const outer = cbz({ "Marvels 001-002 (1994)/Marvels 001.cbr": issue });
    const processing = join(root, "Processing");
    const before = new Set(await fsp.readdir(processing));
    const sentinel = join(processing, "mm-sentinel-" + crypto.randomUUID());
    await fsp.writeFile(sentinel, "keep");
    const previousTemp = process.env.TEMP;
    const previousTmp = process.env.TMP;
    process.env.TEMP = join(tmpdir(), "mm-missing-temp-" + crypto.randomUUID());
    process.env.TMP = process.env.TEMP;
    try {
      const normalized = await normalizeBook(outer, marvels, 1, true, { processingDir: processing });
      assert.equal((await inspectBook(normalized)).pages, 2);
      assert.equal(await fsp.readFile(sentinel, "utf8"), "keep");
    } finally {
      if (previousTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = previousTemp;
      if (previousTmp === undefined) delete process.env.TMP;
      else process.env.TMP = previousTmp;
      await fsp.rm(sentinel, { force: true });
    }
    const after = await fsp.readdir(processing);
    assert.deepEqual(
      after.filter((name) => name.startsWith("mm-book-rar-") && !before.has(name)),
      [],
    );
  },
);

test("nested CBR extraction requires a verified processing directory and fails safely", async () => {
  const marvels: Title = {
    id: "comic:marvels-1994",
    name: "Marvels",
    year: 1994,
    kind: "comic",
    aliases: [],
  };
  const issue = rar({ "001.jpg": await jpeg("#111111") });
  const outer = cbz({ "Marvels 001-002 (1994)/Marvels 001.cbr": issue });
  await assert.rejects(normalizeBook(outer, marvels, 1, true), /UNSAFE_PATH/);
  const limits = {
    maxEntries: 10,
    maxEntryBytes: 1024,
    maxExpandedBytes: 1024,
    maxRatio: 150,
    maxXmlBytes: 1024,
  };
  const magic = Buffer.from("526172211a0700", "hex");
  await assert.rejects(readRarPages(magic, limits), /UNSAFE_PATH/);
  const missing = join(tmpdir(), "mm-missing-volume-" + crypto.randomUUID());
  await assert.rejects(readRarPages(magic, { ...limits, workDir: missing }), /VOLUME_OFFLINE/);
  const target = await fsp.mkdtemp(join(tmpdir(), "mm-rar-target-"));
  const link = join(tmpdir(), "mm-rar-link-" + crypto.randomUUID());
  try {
    try {
      await fsp.symlink(target, link, "junction");
      await assert.rejects(readRarPages(magic, { ...limits, workDir: link }), /UNSAFE_PATH/);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "EISDIR", "ENOTSUP", "EXDEV", "ENOSYS"].includes(String(code))) throw error;
      const file = join(target, "not-a-directory");
      await fsp.writeFile(file, "x");
      await assert.rejects(readRarPages(magic, { ...limits, workDir: file }), /UNSAFE_PATH/);
    }
  } finally {
    await fsp.rm(link, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(target, { recursive: true, force: true });
  }
});

test("rejects traversal and unsafe entries inside nested collection issues", async () => {
  const page = await jpeg("#abcdef");
  const unsafeIssue = cbz({ "../escape.jpg": page });
  const outer = cbz({
    "Marvels 001-002 (1994) GetComics.INFO/Marvels 001.cbz": unsafeIssue,
  });
  await assert.rejects(
    normalizeBook(
      outer,
      { id: "comic:marvels-1994", name: "Marvels", year: 1994, kind: "comic", aliases: [] },
      1,
      true,
    ),
    /UNSAFE_ARCHIVE/,
  );
  await assert.rejects(
    normalizeBook(
      cbz({
        "Absolute Batman 025/001.jpg": page,
        "Absolute Batman 025/run.exe": page,
      }),
      absolute,
      25,
      true,
    ),
    /UNSAFE_ARCHIVE/,
  );
});

test("finds 7-Zip from the bundled tool directory or a system install", () => {
  const bundled = resolve(".tools/archives/Files/7-Zip/7z.exe");
  assert.equal(archiveExecutable((path) => path === bundled), bundled);
  const system = archiveExecutable((path) => path !== bundled && /7z\.exe$/i.test(path));
  assert.notEqual(system, bundled);
  assert.match(system, /7z\.exe$/i);
  assert.equal(archiveExecutable(() => false), bundled);
});

test(
  "normalizes a collection archive of nested CBR issues with the archive helper",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const marvels: Title = {
      id: "comic:marvels-1994",
      name: "Marvels",
      year: 1994,
      kind: "comic",
      aliases: [],
    };
    const pages = [
      await jpeg("#111111"),
      await jpeg("#222222"),
      await jpeg("#333333"),
      await jpeg("#444444"),
    ];
    const issue1 = rar({
      "002.jpg": pages[1],
      "001.jpg": pages[0],
      "descript.ion": strToU8("metadata"),
    });
    const issue2 = rar({ "001.jpg": pages[2], "002.jpg": pages[3] });
    const folder = "Marvels 001-002 (1994) GetComics.INFO";
    const outer = cbz({
      [`${folder}/`]: new Uint8Array(0),
      [`${folder}/Marvels 001.cbr`]: issue1,
      [`${folder}/Marvels 002.cbr`]: issue2,
    });
    const normalized = await normalizeBook(outer, marvels, 1, true, {
      processingDir: join(root, "Processing"),
    });
    const files = unzipSync(normalized);
    for (let index = 0; index < pages.length; index++)
      assert.deepEqual(
        Buffer.from(files[String(index + 1).padStart(4, "0") + ".jpg"]),
        pages[index],
      );
    assert.equal((await inspectBook(normalized)).pages, 4);
  },
);

test("a 2,200-page long run normalizes and inspects through the raised entry limit", async () => {
  const page = await jpeg("#102030");
  const files: Record<string, Uint8Array> = {};
  for (let index = 1; index <= 2200; index++)
    files[String(index).padStart(4, "0") + ".jpg"] = page;
  files["ComicInfo.xml"] = comicInfo(absolute.name, 25, absolute.year, 2200, "en");
  const source = cbz(files);
  const normalized = await normalizeBook(source, absolute, 25, true);
  const inspected = await inspectBook(normalized);
  assert.equal(inspected.pages, 2200);
  assert.equal(inspected.info.Number, 25);
});
