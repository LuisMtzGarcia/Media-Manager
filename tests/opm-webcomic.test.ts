import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { unzipSync } from "fflate";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import {
  OPM_IMAGE_ORIGIN,
  OPM_WEBCOMIC_ORIGIN,
  fetchOpmAvailableChapters,
  fetchOpmChapterCbz,
  isOpmWebcomicReleaseName,
  isOpmWebcomicTitle,
  opmChapterFromRef,
  opmChapterReleaseName,
  parseOpmChapterPage,
  parseOpmImageUrl,
  parseOpmSitemap,
  robotsAllows,
} from "../packages/core/book-feed-opm";
import {
  fileChapter,
  nyaaMixedPack,
  opmNyaaPackDeliversUnit,
  packChapters,
  parseMangaFile,
} from "../packages/core/book-feed-match";
import { nyaaUnit } from "../packages/core/book-feed-nyaa";
import { inspectBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { assetStateLabel, holdReason } from "../packages/core/releases";
import { details } from "../packages/core/listings";
import { decide, type Hit, type Target } from "../packages/core/selection";

const webcomic: Title = {
  id: "manga:opm-webcomic",
  name: "One-Punch Man",
  year: 2009,
  kind: "manga",
  aliases: ["One Punch Man (Original WebComic)"],
};
const remake: Title = {
  id: "manga:opm-murata",
  name: "One-Punch Man",
  year: 2012,
  kind: "manga",
  aliases: [],
};
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4kWKEFTEMLQkAVkZXgSJQjOwAAAAASUVORK5CYII=",
  "base64",
);

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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

function nyaaBatchHtml(): string {
  const names = Array.from(
    { length: 125 },
    (_, index) => "Chapter " + String(index + 1).padStart(3, "0") + ".cbz (1.0 MiB)",
  );
  names.push("Chapter 044_5.cbz (1.1 MiB)", "Chapter 092_5.cbz (1.2 MiB)");
  return (
    '<div><b>Submitter:</b><a href="/user/Pajeet">Pajeet</a></div>' +
    '<div class="torrent-file-list panel-body"><ul><li>' +
    '<a href="" class="folder">[Pajeet] One Punch Man (Original WebComic)</a><ul>' +
    names.map((name) => "<li>" + xml(name) + "</li>").join("") +
    "</ul></li></ul></div>"
  );
}

function pageHtml(
  chapter: number,
  ids: string[],
  options: {
    heading?: number;
    caption?: number;
    labels?: number[];
    image?: (id: string, index: number) => string;
    figure?: (index: number, image: string, label: number) => string;
  } = {},
) {
  const figures = ids
    .map((id, index) => {
      const label = options.labels?.[index] ?? index + 1;
      const image =
        options.image?.(id, index) ??
        '<img src="https://opm-images.anwinsharon.com/image?id=' +
          id +
          '&amp;w=1200" srcSet="https://opm-images.anwinsharon.com/image?id=' +
          id +
          '&amp;w=480 480w, https://opm-images.anwinsharon.com/image?id=' +
          id +
          '&amp;w=800 800w, https://opm-images.anwinsharon.com/image?id=' +
          id +
          '&amp;w=1200 1200w" alt="Chapter ' +
          chapter +
          " page " +
          label +
          '"/>';
      if (options.figure) return options.figure(index, image, label);
      return (
        '<figure class="opm-page"><div class="opm-page__wait"></div>' +
        image +
        '<figcaption class="opm-stamp opm-stamp--paper caption">' +
        label +
        "</figcaption></figure>"
      );
    })
    .join("");
  return (
    '<!DOCTYPE html><html><head><title>Chapter ' +
    chapter +
    " - One Punch Man Webcomic | OPM Webcomic Reader</title></head><body>" +
    '<header class="opm-rbar"><h1 class="heading-sm">Chapter ' +
    (options.heading ?? chapter) +
    '</h1><span class="caption">' +
    (options.caption ?? ids.length) +
    " pages</span></header>" +
    '<main class="opm-read"><div class="opm-pages">' +
    figures +
    "</div></main></body></html>"
  );
}

const ROBOTS_ALLOW =
  "User-Agent: *\nAllow: /\nAllow: /read/\nDisallow: /api/\n";
const IMAGE_ROBOTS = "# content signals only, no access rules\n";
const SITEMAP =
  '<?xml version="1.0" encoding="UTF-8"?><urlset>' +
  ["https://opmwc.anwinsharon.com/read/100", "https://opmwc.anwinsharon.com/read/101"]
    .map((loc) => "<url><loc>" + loc + "</loc></url>")
    .join("") +
  "</urlset>";

function mockHttp(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return await handler(url, init);
  }) as typeof fetch;
  return { http, calls };
}

test("ONE webcomic title detector accepts only the 2009 exact marker title and rejects remake/plain", () => {
  assert.equal(isOpmWebcomicTitle(webcomic), true);
  assert.equal(
    isOpmWebcomicTitle({
      id: "custom",
      name: "One Punch Man (Original WebComic)",
      year: 2009,
      kind: "manga",
      aliases: [],
    }),
    true,
  );
  assert.equal(isOpmWebcomicTitle(remake), false);
  assert.equal(isOpmWebcomicTitle({ ...webcomic, year: 2012 }), false);
  assert.equal(
    isOpmWebcomicTitle({ id: "plain", name: "One Punch Man", year: 2009, kind: "manga", aliases: [] }),
    false,
  );
  assert.equal(isOpmWebcomicTitle({ ...webcomic, kind: "comic" }), false);
  assert.equal(
    isOpmWebcomicTitle({
      id: "murata",
      name: "One Punch Man (Original WebComic)",
      year: 2009,
      kind: "manga",
      aliases: ["ONE x Yusuke Murata remake"],
    }),
    false,
  );
  assert.equal(isOpmWebcomicReleaseName("[Pajeet] One Punch Man (Original WebComic)"), true);
  assert.equal(isOpmWebcomicReleaseName("One Punch Man Chapter 100"), false);
  assert.equal(isOpmWebcomicReleaseName("One Punch Man Murata Original WebComic"), false);
  assert.equal(opmChapterFromRef("/read/100"), 100);
  assert.equal(opmChapterFromRef("/read/99"), undefined);
  assert.equal(opmChapterFromRef("/read/161"), undefined);
  assert.equal(opmChapterFromRef("/read/100?x=1"), undefined);
});

test("Nyaa chapter-range batch maps 1-125 with folder context and ignores bonus half chapters", () => {
  const name = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";
  const release = details(
    {
      provider: "nyaa",
      ref: "/view/1237904",
      name,
      infoHash: "1".repeat(40),
      seeds: 4,
      issuer: "Pajeet",
      language: "en",
    },
    nyaaBatchHtml(),
  );
  assert.equal(release.files?.length, 127);
  assert.equal(
    release.files?.[0],
    "[Pajeet] One Punch Man (Original WebComic)/Chapter 001.cbz (1.0 MiB)",
  );
  assert.equal(nyaaMixedPack(name, webcomic), true);
  assert.equal(nyaaMixedPack(name, remake), false);
  assert.equal(nyaaMixedPack("One Punch Man Chapter 001-125 [CBZ]", webcomic), false);
  assert.equal(nyaaMixedPack("One Punch Man Murata Chapter 001-125 [CBZ]", webcomic), false);
  assert.equal(nyaaUnit("One Punch Man Chapter 100 [English]", webcomic), undefined);
  assert.equal(nyaaUnit("One Punch Man (Original WebComic) Chapter 100 [English]", webcomic), 100);
  assert.equal(nyaaUnit("One Punch Man (Original WebComic) Chapter 100 [English]", remake), undefined);
  const chapters = packChapters(webcomic, release.files ?? []);
  assert.equal(chapters.size, 125);
  assert.deepEqual([...chapters.keys()].sort((a, b) => a - b), Array.from({ length: 125 }, (_, i) => i + 1));
  assert.deepEqual(chapters.get(44), ["Chapter 044.cbz"]);
  assert.deepEqual(chapters.get(92), ["Chapter 092.cbz"]);
  assert.deepEqual(chapters.get(125), ["Chapter 125.cbz"]);
  assert.equal(chapters.has(164), false);
  assert.equal(packChapters(remake, release.files ?? []).size, 0);
  assert.equal(fileChapter(webcomic, "[Pajeet] One Punch Man (Original WebComic)/Chapter 005.cbz"), 5);
  assert.equal(
    parseMangaFile(webcomic, "[Pajeet] One Punch Man (Original WebComic)/Chapter 045.cbz")?.canonical,
    "Chapter 045.cbz",
  );
  assert.equal(
    fileChapter(webcomic, "[Pajeet] One Punch Man (Original WebComic)/Chapter 044_5.cbz"),
    undefined,
  );
  const target: Target = { data: webcomic, season: 1, units: [44] };
  const [verdict] = decide(target, [release as Hit]);
  assert.notEqual(verdict.outcome, "reject");
  const offer = bookOffer(target, release as Hit, bookDecision(target, verdict));
  assert.equal(offer?.unit, 44);
  assert.equal(offer?.plan.source, "nyaa");
  assert.equal(offer?.plan.file, "Chapter 044.cbz");
  const remakeVerdict = decide({ data: remake, season: 1, units: [44] }, [release as Hit])[0];
  assert.equal(remakeVerdict.outcome, "reject");
  assert.equal(bookOffer({ data: remake, season: 1, units: [44] }, release as Hit, remakeVerdict), undefined);
});

test("mixed pack offer skips a blocked unit filtered from target and picks the next file", () => {
  const batchName = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1237904",
    name: batchName,
    infoHash: "1".repeat(40),
    seeds: 4,
    issuer: "Pajeet",
    language: "en",
    files: [
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 044.cbz (1.1 MiB)",
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 045.cbz (1.1 MiB)",
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 046.cbz (1.1 MiB)",
    ],
  };
  const target: Target = { data: webcomic, season: 1, units: [45, 46] };
  const [verdict] = decide(target, [release]);
  const offer = bookOffer(target, release, bookDecision(target, verdict));
  assert.equal(offer?.unit, 45);
  assert.equal(offer?.plan.file, "Chapter 045.cbz");
  assert.equal(holdReason("UNSUPPORTED_IMAGE_PAGE"), "the file has an unsupported image page");
  assert.equal(
    assetStateLabel({
      unit: 45,
      state: "needs_source",
      last_error: "UNSUPPORTED_IMAGE_PAGE",
    }),
    "unavailable: the file has an unsupported image page",
  );
});

test("duplicate chapter files in a pack stay ambiguous rather than guessed", () => {
  const name = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/1237904",
    name,
    infoHash: "1".repeat(40),
    seeds: 4,
    issuer: "Pajeet",
    language: "en",
    files: [
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 044.cbz",
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 045.cbz",
      "One Punch Man (Original WebComic) Chapter 45.cbz",
    ],
  };
  assert.equal(packChapters(webcomic, release.files ?? []).get(45)?.length, 2);
  const target: Target = { data: webcomic, season: 1, units: [45] };
  const [verdict] = decide(target, [release]);
  assert.equal(bookOffer(target, release, bookDecision(target, verdict)), undefined);
});

test("robots parser allows /read/, respects disallow and longest rule and defaults to allow when empty", () => {
  assert.equal(robotsAllows(ROBOTS_ALLOW, "/read/100"), true);
  assert.equal(robotsAllows(ROBOTS_ALLOW, "/api/chapters"), false);
  assert.equal(robotsAllows(IMAGE_ROBOTS, "/image"), true);
  assert.equal(robotsAllows("User-Agent: *\nDisallow: /read/\n", "/read/100"), false);
  assert.equal(
    robotsAllows("User-Agent: *\nDisallow: /read/\nAllow: /read/100\n", "/read/100"),
    true,
  );
  assert.equal(
    robotsAllows("User-Agent: OtherBot\nDisallow: /\nUser-Agent: *\nAllow: /read/\n", "/read/100"),
    true,
  );
  assert.equal(
    robotsAllows(
      "User-Agent: *\nDisallow: /read/\n\nUser-Agent: MediaManagerBot\nAllow: /read/\n",
      "/read/100",
    ),
    true,
  );
});

test("OPM sitemap parser lists only in-range reader chapters", () => {
  const body =
    '<?xml version="1.0" encoding="UTF-8"?><urlset>' +
    [
      "https://opmwc.anwinsharon.com",
      "https://opmwc.anwinsharon.com/read/160",
      "https://opmwc.anwinsharon.com/read/100",
      "https://opmwc.anwinsharon.com/read/99",
      "https://opmwc.anwinsharon.com/read/161",
      "https://opmwc.anwinsharon.com/read/100?x=1",
      "https://evil.example/read/120",
      "https://opmwc.anwinsharon.com/read/120/",
      "http://opmwc.anwinsharon.com/read/121",
    ]
      .map((loc) => "<url><loc>" + loc + "</loc></url>")
      .join("") +
    "</urlset>";
  assert.deepEqual(parseOpmSitemap(body), [100, 160]);
  assert.deepEqual(parseOpmSitemap("<not-a-sitemap/>"), []);
});

test("page parser validates chapter, caption, figure/caption order and strict image URLs", () => {
  const html = pageHtml(100, ["pageA0001", "pageB0002"]);
  const parsed = parseOpmChapterPage(html, 100);
  assert.equal(parsed.chapter, 100);
  assert.equal(parsed.pageCount, 2);
  assert.deepEqual(parsed.pages, [
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
    OPM_IMAGE_ORIGIN + "/image?id=pageB0002&w=1200",
  ]);
  assert.deepEqual(parsed.candidates[0], [
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=800",
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=480",
  ]);
  assert.equal(
    parseOpmImageUrl("https://opm-images.anwinsharon.com/image?id=pageA0001&w=1200").url,
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
  );
  const lowSrc = pageHtml(100, ["pageA0001"], {
    image: (id) =>
      '<img src="https://opm-images.anwinsharon.com/image?id=' +
      id +
      '&amp;w=480" srcSet="https://opm-images.anwinsharon.com/image?id=' +
      id +
      '&amp;w=480 480w, https://opm-images.anwinsharon.com/image?id=' +
      id +
      '&amp;w=1200 1200w"/>',
  });
  assert.deepEqual(parseOpmChapterPage(lowSrc, 100).pages, [
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
  ]);

  assert.throws(
    () => parseOpmChapterPage(pageHtml(100, ["pageA0001"]), 101),
    /OPM_CHAPTER_MISMATCH/,
  );
  assert.throws(
    () => parseOpmChapterPage(pageHtml(100, ["pageA0001"], { heading: 101 }), 100),
    /OPM_CHAPTER_MISMATCH/,
  );
  assert.throws(
    () => parseOpmChapterPage(pageHtml(100, ["pageA0001", "pageB0002"], { caption: 3 }), 100),
    /OPM_CAPTION_MISMATCH/,
  );
  assert.throws(
    () => parseOpmChapterPage(pageHtml(100, ["pageA0001", "pageB0002"], { labels: [1, 1] }), 100),
    /OPM_CAPTION_MISMATCH/,
  );
  assert.throws(
    () => parseOpmChapterPage(pageHtml(100, ["sameId01", "sameId01"]), 100),
    /OPM_DUPLICATE_IMAGE/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          image: () => '<img src="https://evil.example/image?id=pageA0001&amp;w=1200"/>',
        }),
        100,
      ),
    /OPM_INVALID_IMAGE_URL/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          image: () =>
            '<img src="https://opm-images.anwinsharon.com/image?id=pageA0001&amp;w=1200&amp;x=1"/>',
        }),
        100,
      ),
    /OPM_INVALID_IMAGE_URL/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          image: () => '<img src="https://opm-images.anwinsharon.com/image?id=../x&amp;w=1200"/>',
        }),
        100,
      ),
    /OPM_INVALID_IMAGE_URL/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          image: () => '<img src="https://opm-images.anwinsharon.com/image?id=pageA0001&amp;w=480"/>',
        }),
        100,
      ),
    /OPM_BEST_IMAGE_MISSING/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          figure: () => '<figure class="opm-page"><figcaption>1</figcaption></figure>',
        }),
        100,
      ),
    /OPM_MISSING_IMAGE/,
  );
  assert.throws(
    () =>
      parseOpmChapterPage(
        pageHtml(100, ["pageA0001"], {
          figure: (_index, image, label) =>
            '<figure class="opm-page">' +
            image +
            image +
            "<figcaption>" +
            label +
            "</figcaption></figure>",
        }),
        100,
      ),
    /OPM_DUPLICATE_IMAGE/,
  );
  assert.throws(() => parseOpmChapterPage("", 100), /OPM_INVALID_PAGE/);
  assert.throws(() => parseOpmChapterPage(pageHtml(100, ["pageA0001"]), 161), /OPM_CHAPTER_RANGE/);
});

test("chapter fetch validates robots, sequential requests, best-width images and CBZ metadata", async () => {
  const imageCalls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const { http, calls } = mockHttp(async (url, init) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("authorization"), null);
    if (url === OPM_WEBCOMIC_ORIGIN + "/robots.txt")
      return new Response(ROBOTS_ALLOW, { status: 200 });
    if (url === OPM_IMAGE_ORIGIN + "/robots.txt")
      return new Response(IMAGE_ROBOTS, { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001", "pageB0002"]), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?")) {
      imageCalls.push(url);
      return new Response(new Uint8Array(PNG_BYTES), {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(PNG_BYTES.length) },
      });
    }
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const sleeps: number[] = [];
  const cbz = await fetchOpmChapterCbz({
    title: webcomic,
    chapter: 100,
    http,
    delayMs: 1000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.equal(maxActive, 1);
  assert.deepEqual(imageCalls.sort(), [
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
    OPM_IMAGE_ORIGIN + "/image?id=pageB0002&w=1200",
  ]);
  assert.equal(calls.length, 5);
  assert.ok(sleeps.length >= 4 && sleeps.every((ms) => ms > 0 && ms <= 1000));
  const { info, pages } = await inspectBook(cbz);
  assert.equal(info.Series, webcomic.name);
  assert.equal(info.Number, 100);
  assert.equal(info.Year, 2009);
  assert.equal(info.PageCount, 2);
  assert.equal(info.LanguageISO, "en");
  assert.equal(pages, 2);
});

test("chapter fetch falls back to the next valid lower srcSet width and rejects when all widths are invalid", async () => {
  const imageCalls: string[] = [];
  const fallback = mockHttp((url) => {
    if (url.endsWith("/robots.txt")) return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001"]), { status: 200 });
    if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?")) {
      imageCalls.push(url);
      const body = url.endsWith("w=1200")
        ? new TextEncoder().encode("<html>corrupt png</html>")
        : new Uint8Array(PNG_BYTES);
      return new Response(body, { status: 200 });
    }
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const cbz = await fetchOpmChapterCbz({
    title: webcomic,
    chapter: 100,
    http: fallback.http,
    delayMs: 0,
  });
  assert.deepEqual(imageCalls, [
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=1200",
    OPM_IMAGE_ORIGIN + "/image?id=pageA0001&w=800",
  ]);
  const { info, pages } = await inspectBook(cbz);
  assert.equal(info.Number, 100);
  assert.equal(pages, 1);

  const allInvalid = mockHttp((url) => {
    if (url.endsWith("/robots.txt")) return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001"]), { status: 200 });
    return new Response("<html>not an image</html>", { status: 200 });
  });
  await assert.rejects(
    fetchOpmChapterCbz({ title: webcomic, chapter: 100, http: allInvalid.http, delayMs: 0 }),
    /OPM_INVALID_IMAGE/,
  );
  assert.equal(
    allInvalid.calls.filter((call) => call.url.startsWith(OPM_IMAGE_ORIGIN + "/image?")).length,
    3,
  );
});

test("chapter fetch normalizes GIF image responses into flattened ordered PNG pages", async () => {
  const gifBytes = await animatedGif(["#ff0000", "#00ff00", "#0000ff"]);
  const { http, calls } = mockHttp((url) => {
    if (url.endsWith("/robots.txt"))
      return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001", "pageB0002"]), { status: 200 });
    if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?")) {
      if (url.includes("id=pageA0001"))
        return new Response(new Uint8Array(gifBytes), {
          status: 200,
          headers: { "content-type": "image/gif" },
        });
      return new Response(new Uint8Array(PNG_BYTES), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const cbz = await fetchOpmChapterCbz({
    title: webcomic,
    chapter: 100,
    http,
    delayMs: 0,
  });
  const imageCall = calls.find((call) =>
    call.url.startsWith(OPM_IMAGE_ORIGIN + "/image?"),
  );
  assert.ok(imageCall);
  assert.match(new Headers(imageCall.init?.headers).get("accept") ?? "", /image\/gif/);
  const files = unzipSync(cbz);
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.png",
    "0002.png",
    "0003.png",
    "0004.png",
    "ComicInfo.xml",
  ]);
  const { info, pages } = await inspectBook(cbz);
  assert.equal(pages, 4);
  assert.equal(info.PageCount, 4);
  assert.equal(info.Series, webcomic.name);
  assert.equal(info.Number, 100);

  const corruptLzw = Buffer.from([
    ...Buffer.from("GIF89a"),
    1, 0, 1, 0, 0x80, 0, 0,
    0, 0, 0, 255, 255, 255,
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0,
    2, 2, 0xff, 0xff, 0,
    0x3b,
  ]);
  const corruptHttp = mockHttp((url) => {
    if (url.endsWith("/robots.txt"))
      return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001"]), { status: 200 });
    if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?"))
      return new Response(new Uint8Array(corruptLzw), {
        status: 200,
        headers: { "content-type": "image/gif" },
      });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 100,
      http: corruptHttp.http,
      delayMs: 0,
    }),
    /OPM_INVALID_IMAGE/,
  );
});

test("sitemap discovery checks robots and fails closed on robots errors", async () => {
  const ok = mockHttp((url) => {
    if (url === OPM_WEBCOMIC_ORIGIN + "/robots.txt")
      return new Response(ROBOTS_ALLOW, { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/sitemap.xml")
      return new Response(
        SITEMAP.replace(
          "</urlset>",
          "<url><loc>https://opmwc.anwinsharon.com/read/160</loc></url></urlset>",
        ),
        { status: 200 },
      );
    throw Error("UNEXPECTED_HTTP " + url);
  });
  assert.deepEqual(
    await fetchOpmAvailableChapters({ http: ok.http, delayMs: 0 }),
    [100, 101, 160],
  );
  const disallowed = mockHttp(() =>
    new Response("User-Agent: *\nDisallow: /read/\n", { status: 200 }),
  );
  await assert.rejects(
    fetchOpmAvailableChapters({ http: disallowed.http, delayMs: 0 }),
    /OPM_ROBOTS_DISALLOWED/,
  );
  assert.equal(disallowed.calls.length, 1);
  const limited = mockHttp(
    () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
  );
  await assert.rejects(
    fetchOpmAvailableChapters({ http: limited.http, delayMs: 0 }),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "RATE_LIMIT" &&
      (error as Error & { retryAfterSeconds?: number }).retryAfterSeconds === 120,
  );
  assert.equal(limited.calls.length, 1);
});

test("chapter fetch fails closed on robots, auth, rate limit, 404, invalid image and wrong title", async () => {
  const titleMismatch = mockHttp(() => {
    throw Error("SHOULD_NOT_FETCH");
  });
  await assert.rejects(
    fetchOpmChapterCbz({
      title: { ...webcomic, aliases: [] },
      chapter: 100,
      http: titleMismatch.http,
      delayMs: 0,
    }),
    /OPM_TITLE_MISMATCH/,
  );
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 161,
      http: titleMismatch.http,
      delayMs: 0,
    }),
    /OPM_CHAPTER_RANGE/,
  );
  assert.equal(titleMismatch.calls.length, 0);

  const robotsDisallow = mockHttp((url) => {
    if (url === OPM_WEBCOMIC_ORIGIN + "/robots.txt")
      return new Response("User-Agent: *\nDisallow: /read/\n", { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  await assert.rejects(
    fetchOpmChapterCbz({ title: webcomic, chapter: 100, http: robotsDisallow.http, delayMs: 0 }),
    /OPM_ROBOTS_DISALLOWED/,
  );
  assert.equal(robotsDisallow.calls.length, 1);

  const makeHandler =
    (status: number, headers: Record<string, string> = {}, imageBody?: Uint8Array) =>
    (url: string) => {
      if (url.endsWith("/robots.txt")) return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
      if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
        return new Response(pageHtml(100, ["pageA0001"]), { status: 200 });
      if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?")) {
        if (status !== 200) return new Response("error", { status, headers });
        return new Response((imageBody ?? new Uint8Array(PNG_BYTES)) as unknown as BodyInit, {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    };
  for (const [status, code, headers] of [
    [403, "PROVIDER_AUTH", {}],
    [401, "PROVIDER_AUTH", {}],
    [429, "RATE_LIMIT", { "retry-after": "45" }],
    [500, "PROVIDER_HTTP_5XX", {}],
    [404, "OPM_UNAVAILABLE", {}],
  ] as const) {
    const { http, calls } = mockHttp((url) => {
      if (url.endsWith("/robots.txt")) return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
      return new Response("error", { status, headers });
    });
    await assert.rejects(
      fetchOpmChapterCbz({ title: webcomic, chapter: 100, http, delayMs: 0 }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === code &&
        (code !== "RATE_LIMIT" ||
          (error as Error & { retryAfterSeconds?: number }).retryAfterSeconds === 45),
    );
    assert.equal(calls.some((call) => call.url.includes("/read/100")), true);
    assert.equal(calls.some((call) => call.url.startsWith(OPM_IMAGE_ORIGIN + "/image")), false);
  }
  const invalidImage = mockHttp(makeHandler(200, {}, new TextEncoder().encode("<html>placeholder</html>")));
  await assert.rejects(
    fetchOpmChapterCbz({ title: webcomic, chapter: 100, http: invalidImage.http, delayMs: 0 }),
    /OPM_INVALID_IMAGE/,
  );
  const missingImage = mockHttp((url) => {
    if (url.endsWith("/robots.txt"))
      return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["pageA0001"]), { status: 200 });
    return new Response("missing", { status: 404 });
  });
  await assert.rejects(
    fetchOpmChapterCbz({ title: webcomic, chapter: 100, http: missingImage.http, delayMs: 0 }),
    /OPM_IMAGE_MISSING/,
  );
});

test("rooted packs keep leaf plan paths and mangaCollection Pajeet maps canonical root files", () => {
  const paper: Title = {
    id: "manga:paper-comet-rooted",
    name: "Paper Comet",
    year: 2026,
    kind: "manga",
    aliases: [],
  };
  const paperRelease: Hit = {
    provider: "nyaa",
    ref: "/view/9901",
    name: "Paper Comet v01,044 (2026) (Digital) (Group)",
    infoHash: "c".repeat(40),
    seeds: 5,
    issuer: "Group",
    language: "en",
    files: [
      "Paper Comet Pack/Paper Comet c044.cbz (1.1 MiB)",
      "Paper Comet Pack/Paper Comet c045.cbz (1.1 MiB)",
    ],
  };
  assert.deepEqual(packChapters(paper, paperRelease.files ?? []).get(44), [
    "Paper Comet c044.cbz",
  ]);
  const paperTarget: Target = { data: paper, season: 1, units: [44] };
  const paperOffer = bookOffer(
    paperTarget,
    paperRelease,
    bookDecision(paperTarget, decide(paperTarget, [paperRelease])[0]),
  );
  assert.equal(paperOffer?.plan.file, "Paper Comet c044.cbz");

  const batchName = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";
  const pajeetRelease: Hit = {
    provider: "nyaa",
    ref: "/view/1237904",
    name: batchName,
    infoHash: "1".repeat(40),
    seeds: 4,
    issuer: "Pajeet",
    language: "en",
    files: [
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 044.cbz (1.1 MiB)",
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 045.cbz (1.1 MiB)",
    ],
  };
  const collectionTarget: Target = {
    data: webcomic,
    season: 1,
    units: [44],
    mangaCollection: true,
  };
  const collectionDecision = bookDecision(
    collectionTarget,
    decide(collectionTarget, [pajeetRelease])[0],
  );
  const collectionOffer = bookOffer(collectionTarget, pajeetRelease, collectionDecision);
  assert.ok(collectionOffer);
  assert.equal(collectionOffer.unit, 44);
  assert.equal(collectionOffer.plan.file, "Chapter 044.cbz");
  assert.equal(collectionOffer.plan.coverage?.includes(44), true);
  const storedOffer = bookOffer(collectionTarget, pajeetRelease, {
    outcome: "review",
    units: [44],
    reasons: [],
    planFiles: [
      {
        file: "Chapter 044.cbz",
        kind: "chapter",
        number: 44,
        coverage: [44],
        quality: 0,
      },
    ],
  });
  assert.ok(storedOffer);
  assert.equal(storedOffer.unit, 44);
  assert.equal(storedOffer.plan.file, "Chapter 044.cbz");
});

test("reader suppression requires a healthy inspected range pack covering the unit", () => {
  const batchName = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";
  const healthy = {
    provider: "nyaa",
    seeds: 4,
    name: batchName,
    files: [
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 100.cbz (1.1 MiB)",
      "[Pajeet] One Punch Man (Original WebComic)/Chapter 126.cbz (1.1 MiB)",
    ],
  };
  assert.equal(opmNyaaPackDeliversUnit(healthy, webcomic, 100), true);
  assert.equal(
    opmNyaaPackDeliversUnit({ ...healthy, seeds: 0 }, webcomic, 100),
    false,
  );
  assert.equal(
    opmNyaaPackDeliversUnit(
      { ...healthy, name: "[Pajeet] One Punch Man (Original WebComic) Chapter 001-010 [English]" },
      webcomic,
      100,
    ),
    false,
  );
  assert.equal(opmNyaaPackDeliversUnit({ ...healthy, files: [] }, webcomic, 100), false);
  assert.equal(
    opmNyaaPackDeliversUnit(
      { ...healthy, files: ["[Pajeet] One Punch Man (Original WebComic)/Chapter 001.cbz"] },
      webcomic,
      100,
    ),
    false,
  );
  assert.equal(opmNyaaPackDeliversUnit(healthy, remake, 100), false);
});

test("robots and sitemap responses are cached per client TTL across passes and chapters", async () => {
  const requests: string[] = [];
  const { http } = mockHttp((url) => {
    requests.push(url);
    if (url === OPM_WEBCOMIC_ORIGIN + "/robots.txt")
      return new Response(ROBOTS_ALLOW, { status: 200 });
    if (url === OPM_IMAGE_ORIGIN + "/robots.txt")
      return new Response(IMAGE_ROBOTS, { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/sitemap.xml")
      return new Response(
        '<?xml version="1.0"?><urlset><url><loc>' +
          OPM_WEBCOMIC_ORIGIN +
          "/read/100</loc></url><url><loc>" +
          OPM_WEBCOMIC_ORIGIN +
          "/read/101</loc></url></urlset>",
        { status: 200 },
      );
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/100")
      return new Response(pageHtml(100, ["cache100a"]), { status: 200 });
    if (url === OPM_WEBCOMIC_ORIGIN + "/read/101")
      return new Response(pageHtml(101, ["cache101a"]), { status: 200 });
    if (url.startsWith(OPM_IMAGE_ORIGIN + "/image?"))
      return new Response(new Uint8Array(PNG_BYTES), { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  assert.deepEqual(await fetchOpmAvailableChapters({ http, delayMs: 0 }), [100, 101]);
  assert.deepEqual(await fetchOpmAvailableChapters({ http, delayMs: 0 }), [100, 101]);
  await fetchOpmChapterCbz({ title: webcomic, chapter: 100, http, delayMs: 0 });
  await fetchOpmChapterCbz({ title: webcomic, chapter: 101, http, delayMs: 0 });
  assert.equal(requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/robots.txt").length, 1);
  assert.equal(requests.filter((url) => url === OPM_IMAGE_ORIGIN + "/robots.txt").length, 1);
  assert.equal(requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/sitemap.xml").length, 1);
  assert.equal(requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/read/100").length, 1);
  assert.equal(requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/read/101").length, 1);
});

test("transient network and body timeouts map to retryable provider error codes", async () => {
  const withRobots = (
    page: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) =>
    mockHttp((url, init) => {
      if (url.endsWith("/robots.txt"))
        return new Response("User-Agent: *\nAllow: /\n", { status: 200 });
      return page(url, init);
    }).http;
  const timeout = Object.assign(new Error("headers timeout"), { name: "TimeoutError" });
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 100,
      http: withRobots(() => {
        throw timeout;
      }),
      delayMs: 0,
    }),
    /PROVIDER_TIMEOUT/,
  );
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 100,
      http: withRobots(() => {
        throw new TypeError("fetch failed");
      }),
      delayMs: 0,
    }),
    /PROVIDER_TEMPORARY/,
  );
  const bodyError = (error: unknown) =>
    withRobots(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
          { status: 200 },
        ),
    );
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 100,
      http: bodyError(Object.assign(new Error("body timeout"), { name: "TimeoutError" })),
      delayMs: 0,
    }),
    /PROVIDER_TIMEOUT/,
  );
  await assert.rejects(
    fetchOpmChapterCbz({
      title: webcomic,
      chapter: 100,
      http: bodyError(new TypeError("terminated")),
      delayMs: 0,
    }),
    /PROVIDER_TEMPORARY/,
  );
});

test("anwinsharon hit is offered only for the exact 2009 webcomic and never for the remake", () => {
  const release: Hit = {
    provider: "opmwc",
    ref: "/read/100",
    name: opmChapterReleaseName(100),
    language: "en",
    issuer: "anwinsharon",
  };
  const target: Target = { data: webcomic, season: 1, units: [100] };
  const [verdict] = decide(target, [release]);
  assert.notEqual(verdict.outcome, "reject");
  const offer = bookOffer(target, release, bookDecision(target, verdict));
  assert.equal(offer?.unit, 100);
  assert.equal(offer?.plan.source, "opmwc");
  assert.equal(offer?.plan.ref, "/read/100");
  assert.equal(offer?.plan.identity, "opmwc/anwinsharon");
  assert.equal(offer?.plan.title, webcomic.id);
  for (const bad of [
    { ...release, ref: "/read/161", name: opmChapterReleaseName(161) },
    { ...release, name: opmChapterReleaseName(101) },
    { ...release, language: "ja" },
  ]) {
    const verdictBad = decide(target, [bad])[0];
    assert.equal(bookOffer(target, bad, verdictBad), undefined);
  }
  const remakeTarget: Target = { data: remake, season: 1, units: [100] };
  const remakeVerdict = decide(remakeTarget, [release])[0];
  assert.equal(remakeVerdict.outcome, "reject");
  assert.equal(bookOffer(remakeTarget, release, remakeVerdict), undefined);
});
