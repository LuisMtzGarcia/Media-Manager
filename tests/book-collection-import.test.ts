import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { strToU8, unzipSync, zipSync } from "fflate";
import sharp from "sharp";
import { archiveExecutable } from "../packages/core/archives";
import {
  COLLECTION_LIMIT,
  DARK_KNIGHT_RETURNS_1986,
  type DirectArchiveLink,
  collectionHandoffDirectory,
  directArchiveLinks,
  directArchiveUrl,
  fetchDirectArchive,
  splitBookCollection,
  stageCollectionHandoff,
  stageCollectionSourceMembers,
} from "../packages/core/book-collection-import";
import { inspectBook } from "../packages/core/books";
import { validateIdentity } from "../packages/core/intake";
import { digest } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";

const title = DARK_KNIGHT_RETURNS_1986.title;
const units = [...DARK_KNIGHT_RETURNS_1986.units];
const mib = 1024 ** 2;
const fixedDate = new Date(2020, 0, 1);
const colors = [
  "#101010",
  "#202020",
  "#303030",
  "#404040",
  "#505050",
  "#606060",
  "#707070",
  "#808080",
  "#909090",
  "#a0a0a0",
  "#b0b0b0",
  "#c0c0c0",
];
const jpegCache = new Map<string, Buffer>();

async function jpeg(color: string) {
  const cached = jpegCache.get(color);
  if (cached) return cached;
  const bytes = await sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
    .jpeg({ quality: 90 })
    .toBuffer();
  jpegCache.set(color, bytes);
  return bytes;
}

function comicInfo(
  series: string,
  number: number,
  year: number,
  pages: number,
  language: string | undefined = "en",
) {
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

function memberName(
  unit: number,
  options: {
    ext?: "cbz" | "cbr";
    year?: number;
    total?: string;
    title?: string;
    folder?: string;
  } = {},
) {
  const folder = options.folder ?? `Batman - The Dark Knight Returns (01 - 04) (1986) GetComics.INFO`;
  const series = options.title ?? "Batman - The Dark Knight Returns";
  return (
    folder +
    "/" +
    series +
    " " +
    String(unit).padStart(2, "0") +
    " (of " +
    (options.total ?? "04") +
    ") (" +
    (options.year ?? 1986) +
    ") (digital) (test)." +
    (options.ext ?? "cbz")
  );
}

async function makeIssueCbz(
  unit: number,
  options: { metadata?: "correct"; names?: string[]; pageCount?: number } = {},
) {
  const pageCount = options.pageCount ?? (unit === 1 ? 3 : 2);
  const pages: Buffer[] = [];
  for (let index = 0; index < pageCount; index++) pages.push(await jpeg(colors[(unit - 1) * 3 + index]));
  const names =
    options.names ??
    (pageCount === 3 ? ["page-1.jpg", "page-2.jpg", "page-10.jpg"] : ["page-1.jpg", "page-2.jpg"]);
  const files: Record<string, Uint8Array> = {};
  for (let index = pageCount - 1; index >= 0; index--) files[names[index]] = pages[index];
  if (options.metadata === "correct")
    files["ComicInfo.xml"] = comicInfo(title.name, unit, title.year, pageCount, "en");
  return { bytes: Buffer.from(zipSync(files, { level: 0, mtime: fixedDate })), pages };
}

function outerZip(files: Record<string, Uint8Array>) {
  return Buffer.from(zipSync(files, { level: 0, mtime: fixedDate }));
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

async function cbzCollection() {
  const issues = new Map<number, { bytes: Buffer; pages: Buffer[] }>();
  for (const unit of units) issues.set(unit, await makeIssueCbz(unit));
  const files: Record<string, Uint8Array> = {};
  const folder = "Batman - The Dark Knight Returns (01 - 04) (1986) GetComics.INFO";
  files[folder + "/"] = new Uint8Array(0);
  for (const unit of [3, 1, 4, 2])
    files[memberName(unit)] = (issues.get(unit) as { bytes: Buffer }).bytes;
  return { bytes: outerZip(files), issues };
}

async function cbrCollection() {
  const issues = new Map<number, Buffer>();
  for (const unit of units) issues.set(unit, (await makeIssueCbz(unit)).bytes);
  const files: Record<string, Uint8Array> = {};
  for (const unit of [4, 2, 1, 3])
    files[memberName(unit, { ext: "cbr" })] = Buffer.concat([
      Buffer.from("526172211a0700", "hex"),
      Buffer.from("stub-cbr-" + unit),
    ]);
  const outer = outerZip(files);
  return { bytes: outer, issues };
}

function zipMagic(length = 32) {
  const bytes = Buffer.alloc(length);
  bytes.set([0x50, 0x4b, 0x03, 0x04]);
  return bytes;
}

function response(body: BodyInit | null, init: ResponseInit = {}) {
  return new Response(body, init);
}

function mockFetch(
  routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>,
  calls: { url: string; init?: RequestInit }[] = [],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw Error("unexpected request");
    return route(init);
  }) as typeof fetch;
}

function assertNoCredentials(call: { init?: RequestInit }) {
  assert.equal(call.init?.method, "GET");
  assert.equal(call.init?.redirect, "manual");
  assert.equal(call.init?.credentials, "omit");
  const headers = new Headers(call.init?.headers);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("proxy-authorization"), null);
}

class MemoryStorage {
  readonly files = new Map<string, Buffer>();
  readonly calls: { parts: string[]; name: string; bytes: Buffer }[] = [];
  async publish(parts: string[], name: string, bytes: Buffer) {
    const path = [...parts, name].join("/");
    const existing = this.files.get(path);
    if (existing) {
      if (!existing.equals(bytes)) throw Error("CONFLICT");
      return path;
    }
    this.calls.push({ parts: [...parts], name, bytes: Buffer.from(bytes) });
    this.files.set(path, Buffer.from(bytes));
    return path;
  }
}

test("parses only labelled GetComics direct links and rejects unsafe or bypass URLs", () => {
  const start = "https://getcomics.org/dls/abc==:token";
  const mirror = "https://getcomics.org/dls/mirror==:token";
  const html =
    "<article>" +
    '<a href="https://getcomics.org/dc/batman-the-dark-knight-returns-1-4/">DC Comics</a>' +
    '<a href="' +
    mirror +
    '"><span>Mirror</span> Download</a>' +
    '<a href="https://getcomics.org/how-to-download/">How to download</a>' +
    '<a href="' +
    start +
    '">Download Now</a>' +
    '<a href="' +
    start +
    '">Download Now</a>' +
    "</article>";
  const links = directArchiveLinks(html);
  assert.deepEqual(
    links.map((link) => ({ label: link.label, url: link.url })),
    [
      { label: "mirror", url: mirror },
      { label: "download", url: start },
    ],
  );
  assert.throws(
    () => directArchiveLinks('<a href="https://getcomics.org/dls/x">Other</a>'),
    /NO_DIRECT_LINK/,
  );
  assert.throws(
    () => directArchiveLinks('<a href="https://getcomics.org/dc/page/">Download Now</a>'),
    /UNSAFE_URL/,
  );
  assert.throws(
    () => directArchiveLinks('<a href="https://light.getcomics.info/dls/x">Download Now</a>'),
    /UNSAFE_URL/,
  );
  assert.throws(() => directArchiveLinks("<a>" + "x".repeat(4 * mib + 1) + "</a>"), /SIZE_LIMIT/);
  for (const raw of [
    "http://getcomics.org/dls/abc",
    "https://user:pass@getcomics.org/dls/abc",
    "https://getcomics.org/dls/abc?token=1",
    "https://getcomics.org/dls/abc#fragment",
    "https://getcomics.org/dls/../secret",
    "https://getcomics.org/dls/%2e%2e/secret",
    "https://getcomics.org/dls/a//b",
    "https://getcomics.org/dls/a%2fb",
    "https://pixeldrain.com/api/file/abcd",
    "https://mega.nz/file/abc",
    "file:///C:/x.zip",
  ])
    assert.throws(() => directArchiveUrl(raw), /UNSAFE_URL/, raw);
  assert.equal(directArchiveUrl(start).hostname, "getcomics.org");
});

test("direct archive fetch follows only allowlisted provider redirects without credentials or bypass", async () => {
  const start = "https://getcomics.org/dls/abc==:token";
  const light = "https://light.getcomics.info/archives/file.zip";
  const shadow = "https://shadow.getcomics.info/archives/mirror.zip";
  const bytes = zipMagic();
  const sha256 = digest(bytes);
  const links: DirectArchiveLink[] = [
    { label: "mirror", url: "https://getcomics.org/dls/mirror==:token", order: 1 },
    { label: "download", url: start, order: 0 },
  ];
  const calls: { url: string; init?: RequestInit }[] = [];
  const http = mockFetch(
    {
      [start]: () => response(null, { status: 302, headers: { location: light } }),
      [light]: () =>
        response(bytes, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(bytes.length) },
        }),
    },
    calls,
  );
  const result = await fetchDirectArchive(links, {
    http,
    expectedBytes: bytes.length,
    expectedSha256: sha256,
  });
  assert.equal(result.label, "download");
  assert.equal(result.redirectHost, "light.getcomics.info");
  assert.equal(result.bytes, bytes.length);
  assert.deepEqual(result.data, bytes);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(
    calls.map((call) => call.url),
    [start, light],
  );
  for (const call of calls) assertNoCredentials(call);

  const mirrorCalls: { url: string; init?: RequestInit }[] = [];
  const mirrorStart = "https://getcomics.org/dls/mirror==:token";
  const mirrorHttp = mockFetch(
    {
      [mirrorStart]: () => response(null, { status: 302, headers: { location: shadow } }),
      [shadow]: () => response(bytes, { status: 200 }),
    },
    mirrorCalls,
  );
  const mirrorResult = await fetchDirectArchive([{ label: "mirror", url: mirrorStart, order: 0 }], {
    http: mirrorHttp,
  });
  assert.equal(mirrorResult.label, "mirror");
  assert.equal(mirrorResult.redirectHost, "shadow.getcomics.info");
  assert.deepEqual(
    mirrorCalls.map((call) => call.url),
    [mirrorStart, shadow],
  );

  for (const location of [
    "https://evil.example/file.zip",
    "http://light.getcomics.info/archives/file.zip",
    "https://user:pass@light.getcomics.info/archives/file.zip",
    "https://light.getcomics.info:444/archives/file.zip",
    "https://light.getcomics.info.evil.example/archives/file.zip",
    "https://pixeldrain.com/api/file/abcd",
    "https://mega.nz/file/abc",
    "https://light.getcomics.info/",
    "https://light.getcomics.info/%2e%2e/file.zip",
    "https://light.getcomics.info/archives/a//b.zip",
    "//evil.example/file.zip",
  ]) {
    const badCalls: { url: string; init?: RequestInit }[] = [];
    const badHttp = mockFetch(
      {
        [start]: () => response(null, { status: 302, headers: { location } }),
        [shadow]: () => response(bytes, { status: 200 }),
      },
      badCalls,
    );
    await assert.rejects(
      fetchDirectArchive(
        [
          { label: "download", url: start, order: 0 },
          {
            label: "mirror",
            url: "https://getcomics.org/dls/mirror==:token",
            order: 1,
          },
        ],
        { http: badHttp },
      ),
      /UNSAFE_REDIRECT/,
      location,
    );
    assert.deepEqual(
      badCalls.map((call) => call.url),
      [start],
    );
  }

  const secondRedirectCalls: { url: string; init?: RequestInit }[] = [];
  const secondRedirectHttp = mockFetch(
    {
      [start]: () => response(null, { status: 302, headers: { location: light } }),
      [light]: () => response(null, { status: 302, headers: { location: shadow } }),
    },
    secondRedirectCalls,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], { http: secondRedirectHttp }),
    /UNSAFE_REDIRECT/,
  );
  assert.equal(secondRedirectCalls.length, 2);

  const mirrorOnlyCalls: { url: string; init?: RequestInit }[] = [];
  const mirrorOnlyHttp = mockFetch(
    {
      [start]: () => response("missing", { status: 404 }),
      ["https://getcomics.org/dls/mirror==:token"]: () =>
        response(null, { status: 302, headers: { location: shadow } }),
      [shadow]: () => response(bytes, { status: 200 }),
    },
    mirrorOnlyCalls,
  );
  const mirrorFallback = await fetchDirectArchive(
    [
      { label: "download", url: start, order: 0 },
      { label: "mirror", url: "https://getcomics.org/dls/mirror==:token", order: 1 },
    ],
    { http: mirrorOnlyHttp },
  );
  assert.equal(mirrorFallback.label, "mirror");
  assert.equal(mirrorOnlyCalls.length, 3);
});

test("direct archive fetch enforces size, expected bytes, magic, digest and bounded bodies", async () => {
  const start = "https://getcomics.org/dls/abc==:token";
  const ok = zipMagic();
  const fetchWith = (impl: () => Response) => mockFetch({ [start]: impl });
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 429 })),
    }),
    /RATE_LIMIT/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response("denied", { status: 403 })),
    }),
    /PROVIDER_HTTP/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200, headers: { "content-type": "text/html" } })),
    }),
    /BAD_MAGIC/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(Buffer.from("not a zip archive"), { status: 200 })),
    }),
    /BAD_MAGIC/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response("", { status: 200 })),
    }),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() =>
        response(ok, {
          status: 200,
          headers: { "content-length": String(COLLECTION_LIMIT.maxBytes + 1) },
        }),
      ),
    }),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200 })),
      expectedBytes: ok.length + 1,
    }),
    /SIZE_MISMATCH/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200 })),
      maxBytes: ok.length - 1,
    }),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() =>
        response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(ok.length + 1));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      ),
      maxBytes: ok.length,
    }),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200 })),
      expectedSha256: "a".repeat(64),
    }),
    /CHECKSUM/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200 })),
      expectedSha256: "nope",
    }),
    /CHECKSUM/,
  );
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: start, order: 0 }], {
      http: fetchWith(() => response(ok, { status: 200 })),
      timeoutMs: 0,
    }),
    /INVALID_TIMEOUT/,
  );
  await assert.rejects(fetchDirectArchive([], {}), /NO_DIRECT_LINK/);
  await assert.rejects(
    fetchDirectArchive([{ label: "download", url: "https://evil.example/x", order: 0 }], {}),
    /UNSAFE_URL/,
  );
});

test("splits and normalizes the exact four original issues in issue order while preserving page bytes", async () => {
  const fixture = await cbzCollection();
  const sha256 = digest(fixture.bytes);
  const split = await splitBookCollection(fixture.bytes, title, {
    units,
    expectedBytes: fixture.bytes.length,
    expectedSha256: sha256,
    requireMemberYear: true,
  });
  assert.equal(split.archiveBytes, fixture.bytes.length);
  assert.equal(split.archiveSha256, sha256);
  assert.deepEqual(
    split.issues.map((issue) => issue.unit),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    split.issues.map((issue) => issue.number),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    split.members.map((member) => member.sha256),
    split.issues.map((issue) => issue.sourceSha256),
  );
  assert.equal(new Set(split.members.map((member) => member.sha256)).size, 4);
  const outputs = new Set<string>();
  for (const issue of split.issues) {
    const expected = fixture.issues.get(issue.unit);
    assert.ok(expected);
    assert.equal(issue.pages, expected.pages.length);
    assert.equal(issue.info.Series, title.name);
    assert.equal(issue.info.Number, issue.unit);
    assert.equal(issue.info.Year, title.year);
    assert.equal(issue.info.LanguageISO, "en");
    assert.equal(issue.bytes, issue.data.length);
    assert.equal(issue.sha256, digest(issue.data));
    assert.ok(!outputs.has(issue.sha256));
    outputs.add(issue.sha256);
    const inspected = await inspectBook(issue.data);
    assert.deepEqual(inspected.info, issue.info);
    assert.equal(inspected.pages, expected.pages.length);
    assert.doesNotThrow(() => validateIdentity(title, issue.unit, inspected.info));
    const files = unzipSync(issue.data);
    assert.equal(files["ComicInfo.xml"] instanceof Uint8Array, true);
    for (let index = 0; index < expected.pages.length; index++) {
      const name = String(index + 1).padStart(4, "0") + ".jpg";
      assert.deepEqual(Buffer.from(files[name]), expected.pages[index], name);
    }
    assert.equal(Object.keys(files).filter((name) => /\.jpg$/.test(name)).length, expected.pages.length);
  }
  assert.equal(
    split.issues.reduce((sum, issue) => sum + issue.pages, 0),
    3 + 2 + 2 + 2,
  );

  const metadataFixtureFiles: Record<string, Uint8Array> = {};
  for (const unit of units) {
    const issue = await makeIssueCbz(unit, {
      metadata: "correct",
      names: ["page-1.jpg", "page-2.jpg"],
      pageCount: 2,
    });
    metadataFixtureFiles[memberName(unit)] = issue.bytes;
  }
  const metadataSplit = await splitBookCollection(outerZip(metadataFixtureFiles), title, {
    units,
    requireMemberYear: true,
  });
  assert.deepEqual(
    metadataSplit.issues.map((issue) => issue.pages),
    [2, 2, 2, 2],
  );
});

test("rejects wrong editions, issue ordering gaps, duplicates, unsafe names, bad magic, size and metadata conflicts", async () => {
  const base = await cbzCollection();
  const issue = (unit: number) => base.issues.get(unit) as { bytes: Buffer; pages: Buffer[] };
  const otherTitle = { ...title, name: "Superman", aliases: ["Superman"] };
  const reject = async (
    data: Buffer,
    options: Parameters<typeof splitBookCollection>[2],
    pattern: RegExp,
    testTitle = title,
  ) => assert.rejects(splitBookCollection(data, testTitle, options), pattern);

  const defaults = { units, requireMemberYear: true };
  await reject(Buffer.from("not a zip"), defaults, /BAD_MAGIC/);
  await reject(Buffer.allocUnsafe(COLLECTION_LIMIT.maxBytes + 1), defaults, /SIZE_LIMIT/);
  await reject(base.bytes, { ...defaults, expectedBytes: base.bytes.length + 1 }, /SIZE_MISMATCH/);
  await reject(base.bytes, { ...defaults, expectedSha256: "a".repeat(64) }, /CHECKSUM/);
  await reject(base.bytes, { ...defaults, expectedSha256: "bad" }, /CHECKSUM/);
  await reject(base.bytes, { units: [1, 1, 2, 3, 4] }, /BAD_EDITION/);
  await reject(base.bytes, { units: [0, 1, 2, 3] }, /BAD_EDITION/);
  await reject(base.bytes, { units: [] }, /BAD_EDITION/);

  const three: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3]) three[memberName(unit)] = issue(unit).bytes;
  await reject(outerZip(three), defaults, /BAD_EDITION/);

  const five: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4]) five[memberName(unit)] = issue(unit).bytes;
  five[memberName(5, { total: "05" })] = issue(1).bytes;
  await reject(outerZip(five), defaults, /BAD_EDITION/);

  const duplicateIssueNames: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3]) duplicateIssueNames[memberName(unit)] = issue(unit).bytes;
  duplicateIssueNames[
    "Batman - The Dark Knight Returns (01 - 04) (1986) GetComics.INFO/Batman - The Dark Knight Returns 2 (of 04) (1986) (digital) (test).cbz"
  ] = issue(4).bytes;
  await reject(outerZip(duplicateIssueNames), defaults, /BAD_EDITION/);

  const duplicateBytes: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4])
    duplicateBytes[memberName(unit)] = unit === 4 ? issue(1).bytes : issue(unit).bytes;
  await reject(outerZip(duplicateBytes), defaults, /BAD_EDITION/);

  const wrongYear: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4])
    wrongYear[memberName(unit, { year: unit === 2 ? 1996 : 1986 })] = issue(unit).bytes;
  await reject(outerZip(wrongYear), defaults, /BAD_EDITION/);

  const missingYear: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4]) {
    missingYear[
      "Batman - The Dark Knight Returns " +
        String(unit).padStart(2, "0") +
        " (of 04) (digital) (test).cbz"
    ] = issue(unit).bytes;
  }
  await reject(outerZip(missingYear), defaults, /BAD_EDITION/);
  const allowMissingYear = await splitBookCollection(outerZip(missingYear), title, {
    units,
    requireMemberYear: false,
  });
  assert.equal(allowMissingYear.issues.length, 4);

  const wrongTotal: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4])
    wrongTotal[memberName(unit, { total: unit === 3 ? "03" : "04" })] = issue(unit).bytes;
  await reject(outerZip(wrongTotal), defaults, /BAD_EDITION/);

  const wrongSeries: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4])
    wrongSeries[memberName(unit, { title: "Superman", folder: "Superman (01 - 04) (1986)" })] =
      issue(unit).bytes;
  await reject(outerZip(wrongSeries), defaults, /BAD_EDITION/);

  const tpb = outerZip({
    "Batman - The Dark Knight Returns (01 - 04) (1986) TPB.cbz": issue(1).bytes,
  });
  await reject(tpb, defaults, /BAD_EDITION/);

  const wrongMetadataSeries = await makeIssueCbz(1);
  const wrongSeriesFiles: Record<string, Uint8Array> = {};
  wrongSeriesFiles[memberName(1)] = Buffer.from(
    zipSync(
      {
        "ComicInfo.xml": comicInfo("Superman", 1, 1986, 2, "en"),
        "001.jpg": wrongMetadataSeries.pages[0],
        "002.jpg": wrongMetadataSeries.pages[1],
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  for (const unit of [2, 3, 4]) wrongSeriesFiles[memberName(unit)] = issue(unit).bytes;
  await reject(outerZip(wrongSeriesFiles), defaults, /BAD_METADATA/);

  const wrongMetadataNumber = await makeIssueCbz(2);
  const wrongNumberFiles: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4]) wrongNumberFiles[memberName(unit)] = issue(unit).bytes;
  wrongNumberFiles[memberName(2)] = Buffer.from(
    zipSync(
      {
        "ComicInfo.xml": comicInfo(title.name, 3, 1986, 2, "en"),
        "001.jpg": wrongMetadataNumber.pages[0],
        "002.jpg": wrongMetadataNumber.pages[1],
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  await reject(outerZip(wrongNumberFiles), defaults, /BAD_METADATA/);

  const wrongMetadataYear = await makeIssueCbz(2);
  const wrongYearFiles: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4]) wrongYearFiles[memberName(unit)] = issue(unit).bytes;
  wrongYearFiles[memberName(2)] = Buffer.from(
    zipSync(
      {
        "ComicInfo.xml": comicInfo(title.name, 2, 1996, 2, "en"),
        "001.jpg": wrongMetadataYear.pages[0],
        "002.jpg": wrongMetadataYear.pages[1],
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  await reject(outerZip(wrongYearFiles), defaults, /BAD_METADATA/);

  await reject(base.bytes, defaults, /BAD_EDITION/, otherTitle);

  const unsafeCases: [Record<string, Uint8Array>, RegExp][] = [
    [{ "../escape.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "folder/../escape.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "/absolute.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "folder\\escape.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "folder/": new Uint8Array(0) }, /UNSAFE_ARCHIVE/],
    [{ ".hidden.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "con.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "nested/deeper/issue.cbz": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "issue.exe": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "issue.zip": issue(1).bytes }, /UNSAFE_ARCHIVE/],
    [{ "issue.cbz": issue(1).bytes, "renamed.txt": issue(2).bytes }, /UNSAFE_ARCHIVE/],
    [
      {
        "folder/Issue 01.cbz": issue(1).bytes,
        "folder/issue 01.cbz": issue(2).bytes,
      },
      /UNSAFE_ARCHIVE/,
    ],
    [
      {
        "One/": new Uint8Array(0),
        "Two/": new Uint8Array(0),
        "One/issue.cbz": issue(1).bytes,
      },
      /UNSAFE_ARCHIVE/,
    ],
    [
      {
        "Wrong/": new Uint8Array(0),
        "Right/issue.cbz": issue(1).bytes,
      },
      /UNSAFE_ARCHIVE/,
    ],
  ];
  for (const [files, pattern] of unsafeCases) await reject(outerZip(files), defaults, pattern);

  const badMemberZipMagic: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4])
    badMemberZipMagic[memberName(unit)] =
      unit === 2 ? Buffer.from("not a zip archive") : issue(unit).bytes;
  await reject(outerZip(badMemberZipMagic), defaults, /BAD_MAGIC/);

  const badMemberRarMagic: Record<string, Uint8Array> = {};
  for (const unit of [1, 2, 3, 4]) {
    badMemberRarMagic[memberName(unit, { ext: "cbr" })] =
      unit === 3
        ? Buffer.from("not a rar archive")
        : Buffer.concat([Buffer.from("526172211a0700", "hex"), Buffer.from("stub-cbr-" + unit)]);
  }
  await reject(outerZip(badMemberRarMagic), defaults, /BAD_MAGIC/);

  const innerUnsafeFiles: Record<string, Uint8Array> = {};
  for (const unit of units) innerUnsafeFiles[memberName(unit)] = issue(unit).bytes;
  innerUnsafeFiles[memberName(1)] = Buffer.from(
    zipSync(
      {
        "nested.cbz": issue(1).bytes,
        "001.jpg": issue(1).pages[0],
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  await reject(outerZip(innerUnsafeFiles), defaults, /UNSAFE_ARCHIVE/);

  const innerDeepFiles: Record<string, Uint8Array> = {};
  for (const unit of units) innerDeepFiles[memberName(unit)] = issue(unit).bytes;
  innerDeepFiles[memberName(1)] = Buffer.from(
    zipSync(
      {
        "folder/sub/001.jpg": issue(1).pages[0],
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  await reject(outerZip(innerDeepFiles), defaults, /UNSAFE_ARCHIVE/);

  const innerBadPageFiles: Record<string, Uint8Array> = {};
  for (const unit of units) innerBadPageFiles[memberName(unit)] = issue(unit).bytes;
  innerBadPageFiles[memberName(1)] = Buffer.from(
    zipSync(
      {
        "001.jpg": Buffer.from("not an image"),
      },
      { level: 0, mtime: fixedDate },
    ),
  );
  await reject(outerZip(innerBadPageFiles), defaults, /UNSAFE_IMAGE/);
});

test("nested CBR members require existing archive preparation and reject bad magic or paths", async () => {
  const fixture = await cbrCollection();
  const calls: { name: string; sha256: string; bytes: Buffer }[] = [];
  const prepareCbrMember = async (member: { name: string; sha256: string; bytes: Buffer }) => {
    calls.push(member);
    const number = Number(member.name.match(/\b(\d{1,2})\s*\(of\s+04\)/i)?.[1]);
    const issue = await makeIssueCbz(number, { metadata: "correct" });
    return issue.bytes;
  };
  const split = await splitBookCollection(fixture.bytes, title, {
    units,
    requireMemberYear: true,
    prepareCbrMember,
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(
    split.issues.map((issue) => issue.unit),
    [1, 2, 3, 4],
  );
  assert.equal(
    calls.every((member) => member.sha256 === digest(member.bytes)),
    true,
  );
  await assert.rejects(
    splitBookCollection(fixture.bytes, title, { units, requireMemberYear: true }),
    /CBR_WORK_PATH_REQUIRED/,
  );
  await assert.rejects(
    splitBookCollection(fixture.bytes, title, {
      units,
      requireMemberYear: true,
      cbrPath: () => undefined,
    }),
    /CBR_WORK_PATH_REQUIRED/,
  );

  const badZipCallback = async () => Buffer.from("not a zip archive");
  await assert.rejects(
    splitBookCollection(fixture.bytes, title, {
      units,
      requireMemberYear: true,
      prepareCbrMember: badZipCallback,
    }),
    /BAD_MAGIC/,
  );

  let callbackCalled = false;
  const wrongMagic = outerZip({
    ...Object.fromEntries(
      [2, 3, 4].map((unit) => [
        memberName(unit, { ext: "cbr" }),
        Buffer.concat([Buffer.from("526172211a0700", "hex"), Buffer.from("stub-cbr-" + unit)]),
      ]),
    ),
    [memberName(1, { ext: "cbr" })]: Buffer.from("not a rar archive"),
  });
  await assert.rejects(
    splitBookCollection(wrongMagic, title, {
      units,
      requireMemberYear: true,
      prepareCbrMember: async (member) => {
        callbackCalled = true;
        return prepareCbrMember(member);
      },
    }),
    /BAD_MAGIC/,
  );
  assert.equal(callbackCalled, false);
});

test(
  "nested CBR members normalize with a verified processing directory and offline drives wait",
  { skip: !existsSync(archiveExecutable()) },
  async () => {
    const pages = [await jpeg("#111111"), await jpeg("#222222")];
    const nested = rar({ "001.jpg": pages[0], "002.jpg": pages[1] });
    const files: Record<string, Uint8Array> = {};
    for (const unit of units) {
      files[memberName(unit)] =
        unit === 1
          ? Buffer.from(
              zipSync({ "nested.cbr": nested }, { level: 0, mtime: fixedDate }),
            )
          : (await makeIssueCbz(unit)).bytes;
    }
    const outer = outerZip(files);
    const root = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), "mm-collection-processing-")));
    try {
      const processing = join(root, "Processing");
      await fsp.mkdir(processing);
      const storage = { dir: async (parts: string[]) => join(root, ...parts) };
      const split = await splitBookCollection(outer, title, {
        units,
        requireMemberYear: true,
        storage,
      });
      assert.equal(split.issues.length, 4);
      assert.equal(split.issues[0].pages, 2);
      await assert.rejects(
        splitBookCollection(outer, title, {
          units,
          requireMemberYear: true,
          storage: {
            dir: async () => {
              throw Error("VOLUME_OFFLINE");
            },
          },
        }),
        /VOLUME_OFFLINE/,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test("stages a deterministic private handoff without overwriting and leaves issue CBZs ready for local offers", async () => {
  const fixture = await cbrCollection();
  const prepareCbrMember = async (member: { name: string; bytes: Buffer }) => {
    const number = Number(member.name.match(/\b(\d{1,2})\s*\(of\s+04\)/i)?.[1]);
    return (await makeIssueCbz(number, { metadata: "correct" })).bytes;
  };
  const split = await splitBookCollection(fixture.bytes, title, {
    units,
    requireMemberYear: true,
    prepareCbrMember,
  });
  const storage = new MemoryStorage();
  const sourceFirst = await stageCollectionSourceMembers(
    storage as unknown as Pick<Storage, "publish">,
    title,
    fixture.bytes,
    units,
  );
  const directory = collectionHandoffDirectory(title, units);
  assert.equal(sourceFirst.directory, directory);
  assert.equal(sourceFirst.sourceSha256, digest(fixture.bytes));
  assert.equal(sourceFirst.members.length, 4);
  assert.equal(sourceFirst.cbrPaths.size, 4);
  for (const member of sourceFirst.members) {
    assert.equal(member.kind, "cbr");
    assert.equal(
      storage.files.has("Processing/" + directory + "/members/" + member.sha256 + ".cbr"),
      true,
    );
  }
  assert.equal(
    storage.files.has("Processing/" + directory + "/" + sourceFirst.sourceSha256 + ".zip"),
    true,
  );
  const sourceBytes = new Map(storage.files);
  const sourceSecond = await stageCollectionSourceMembers(
    storage as unknown as Pick<Storage, "publish">,
    title,
    fixture.bytes,
    units,
  );
  assert.deepEqual(sourceSecond.cbrPaths, sourceFirst.cbrPaths);
  assert.equal(storage.calls.length, 5);
  assert.equal(storage.files.size, sourceBytes.size);

  const staged = await stageCollectionHandoff(
    storage as unknown as Pick<Storage, "publish">,
    title,
    fixture.bytes,
    split,
    {
      label: "download",
      pageRef: DARK_KNIGHT_RETURNS_1986.pageRef,
      edition: DARK_KNIGHT_RETURNS_1986.edition,
    },
  );
  assert.equal(staged.directory, directory);
  assert.equal(staged.relativeManifest, directory + "/manifest.json");
  const manifestKey = "Processing/" + staged.relativeManifest;
  const manifestBytes = storage.files.get(manifestKey);
  assert.ok(manifestBytes);
  assert.deepEqual(staged.manifest, JSON.parse(manifestBytes.toString("utf8")));
  assert.equal(staged.manifest.schema, "media-manager.book-collection-handoff.v1");
  assert.equal(staged.manifest.title.id, title.id);
  assert.equal(staged.manifest.title.name, title.name);
  assert.equal(staged.manifest.title.year, 1986);
  assert.equal(staged.manifest.title.kind, "comic");
  assert.equal(staged.manifest.edition.provider, "getcomics");
  assert.deepEqual(staged.manifest.edition.units, [1, 2, 3, 4]);
  assert.equal(staged.manifest.edition.issueCount, 4);
  assert.equal(staged.manifest.source.file, directory + "/" + split.archiveSha256 + ".zip");
  assert.equal(staged.manifest.source.bytes, fixture.bytes.length);
  assert.equal(staged.manifest.source.sha256, split.archiveSha256);
  assert.equal(staged.manifest.source.members, 4);
  assert.equal(staged.manifest.source.linkLabel, "download");
  assert.equal(staged.manifest.source.pageRef, DARK_KNIGHT_RETURNS_1986.pageRef);
  assert.equal(manifestBytes.toString("utf8").includes("http"), false);
  assert.equal(manifestBytes.toString("utf8").includes("/dls/"), false);
  assert.equal(manifestBytes.toString("utf8").includes("token"), false);
  assert.deepEqual(
    staged.manifest.issues.map((entry) => entry.unit),
    [1, 2, 3, 4],
  );
  for (const entry of staged.manifest.issues) {
    assert.equal(entry.series, title.name);
    assert.equal(entry.number, entry.unit);
    assert.equal(entry.year, 1986);
    assert.equal(entry.language, "en");
    assert.equal(entry.offerName, entry.sha256 + ".cbz");
    assert.equal(entry.file, directory + "/" + entry.offerName);
    const bytes = storage.files.get("Processing/" + entry.file);
    assert.ok(bytes);
    assert.equal(bytes.length, entry.bytes);
    assert.equal(digest(bytes), entry.sha256);
    const inspected = await inspectBook(bytes);
    assert.equal(inspected.pages, entry.pages);
    assert.equal(inspected.info.Series, title.name);
    assert.equal(inspected.info.Number, entry.unit);
    assert.equal(inspected.info.Year, 1986);
    assert.equal(inspected.info.LanguageISO, "en");
    assert.doesNotThrow(() => validateIdentity(title, entry.unit, inspected.info));
  }
  assert.equal(new Set(staged.manifest.issues.map((entry) => entry.sha256)).size, 4);
  assert.equal(
    staged.manifest.issues.reduce((sum, entry) => sum + entry.pages, 0),
    3 + 2 + 2 + 2,
  );

  const callsBeforeRepeat = storage.calls.length;
  const filesBeforeRepeat = new Map(storage.files);
  const repeated = await stageCollectionHandoff(
    storage as unknown as Pick<Storage, "publish">,
    title,
    fixture.bytes,
    split,
    {
      label: "download",
      pageRef: DARK_KNIGHT_RETURNS_1986.pageRef,
      edition: DARK_KNIGHT_RETURNS_1986.edition,
    },
  );
  assert.deepEqual(repeated.manifest, staged.manifest);
  assert.equal(storage.calls.length, callsBeforeRepeat);
  assert.equal(storage.files.size, filesBeforeRepeat.size);
  assert.deepEqual(storage.files.get(manifestKey), filesBeforeRepeat.get(manifestKey));

  const originalManifest = Buffer.from(storage.files.get(manifestKey) as Buffer);
  storage.files.set(manifestKey, Buffer.from('{"changed":true}\n'));
  await assert.rejects(
    stageCollectionHandoff(storage as unknown as Pick<Storage, "publish">, title, fixture.bytes, split, {
      label: "mirror",
      pageRef: DARK_KNIGHT_RETURNS_1986.pageRef,
      edition: DARK_KNIGHT_RETURNS_1986.edition,
    }),
    /CONFLICT/,
  );
  assert.equal(storage.files.get(manifestKey)?.toString("utf8"), '{"changed":true}\n');
  assert.notEqual(storage.files.get(manifestKey)?.equals(originalManifest), true);

  const tampered = { ...split, archiveSha256: "a".repeat(64) };
  await assert.rejects(
    stageCollectionHandoff(
      storage as unknown as Pick<Storage, "publish">,
      title,
      fixture.bytes,
      tampered,
    ),
    /CHECKSUM/,
  );

  const badIssue = {
    ...split,
    issues: [
      { ...split.issues[0], data: Buffer.from("tampered"), sha256: digest(Buffer.from("tampered")) },
    ],
  };
  await assert.rejects(
    stageCollectionHandoff(
      storage as unknown as Pick<Storage, "publish">,
      title,
      fixture.bytes,
      badIssue,
    ),
    /CHECKSUM|BAD_EDITION/,
  );

  const unsorted = {
    ...split,
    issues: [split.issues[1], split.issues[0], split.issues[2], split.issues[3]],
  };
  await assert.rejects(
    stageCollectionHandoff(
      storage as unknown as Pick<Storage, "publish">,
      title,
      fixture.bytes,
      unsorted,
    ),
    /BAD_EDITION/,
  );
  assert.equal(collectionHandoffDirectory(title, units).includes(":"), false);
});
