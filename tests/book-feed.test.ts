import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { discoverBookFeed, discoverBookUnits } from "../packages/core/book-feed";
import { nyaaUnit, parseNyaaFeed } from "../packages/core/book-feed-nyaa";
import { BOOK_FEED_REQUEST_LIMIT } from "../packages/core/book-feed-request";
import {
  GETCOMICS_DAILY_BUDGET,
  NYAA_DAILY_BUDGET,
  discoveryDailyBudget,
  getcomicsQueries,
  searchUrl,
} from "../packages/core/discovery";

const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

let nextId = 1000;
function nyaaItem(title: string, category = "3_1") {
  const id = nextId++;
  const hash = id.toString(16).padStart(40, "0");
  return (
    `<item><title>${xml(title)}</title><guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
    `<link>https://nyaa.si/download/${id}.torrent</link><pubDate>Sun, 21 Dec 2026 10:00:00 -0000</pubDate>` +
    `<nyaa:infoHash>${hash}</nyaa:infoHash><nyaa:categoryId>${category}</nyaa:categoryId>` +
    `<nyaa:category>Literature - English-translated</nyaa:category><nyaa:size>45.2 MiB</nyaa:size>` +
    `<nyaa:seeders>12</nyaa:seeders><nyaa:leechers>1</nyaa:leechers><nyaa:downloads>90</nyaa:downloads></item>`
  );
}
function nyaaFeed(items: string[]) {
  return `<rss><channel><title>Nyaa - Home</title>${items.join("")}</channel></rss>`;
}

function comicItem(title: string, slug: string) {
  return (
    `<item><title>${xml(title)}</title><link>https://getcomics.org/dc/${slug}/</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 +0000</pubDate><dc:creator><![CDATA[Admin]]></dc:creator>` +
    `<description><![CDATA[<p>Size : 45 MB</p>]]></description></item>`
  );
}
function comicFeed(items: string[]) {
  return `<rss><channel><title>GetComics</title>${items.join("")}</channel></rss>`;
}

function recorder(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { http, calls };
}

const kagurabachi: Title = {
  id: "manga:kagurabachi",
  name: "Kagurabachi",
  year: 2023,
  kind: "manga",
  aliases: ["カグラバチ"],
};
const absoluteBatman: Title = {
  id: "absolute",
  name: "Absolute Batman",
  year: 2024,
  kind: "comic",
  aliases: [],
};

test("Nyaa single chapter parser accepts bare chapter numbers and rejects ranges, packs, years and wrong series", () => {
  const currentYear = new Date().getFullYear();
  for (const [name, unit] of [
    ["Kagurabachi 121", 121],
    ["Kagurabachi - 121", 121],
    ["Kagurabachi #121", 121],
    ["Kagurabachi # 121", 121],
    ["[Group] Kagurabachi 121 [English]", 121],
    ["Kagurabachi 121 (2026) (Digital)", 121],
    ["Kagurabachi (2023) 121", 121],
    ["Kagurabachi - Chapter 121 [English]", 121],
    ["Kagurabachi c121 [English]", 121],
    ["Kagurabachi_121_(2026)_-_The_Sun", 121],
    ["Kagurabachi 121 (2026) -The Sun", 121],
    ["Kagurabachi 121 (2026) - Part of Me", 121],
    ["Kagurabachi 121 (2026) - Raw Deal", 121],
    ["Kagurabachi 121 (2026) - French Toast", 121],
    ["Kagurabachi 121 (2026) - Turkey Shoot", 121],
    ["Kagurabachi 121 (2026) - The Turkey Shoot", 121],
    ["Kagurabachi 121 (2026) - Made in Japan", 121],
    ["Kagurabachi 121 (2026) - The French Dispatch", 121],
    ["Kagurabachi 121 (2026) - My French Toast", 121],
    ["Kagurabachi 121 (2026) - The Spanish Princess", 121],
    ["Kagurabachi 121 (2026) - Split Second", 121],
    ["Kagurabachi 121 (2026) - Special One", 121],
    ["Kagurabachi 121 (2026) - Pilot One", 121],
    ["Kagurabachi 121 (2026) - The Sun - ice", 121],
    ["Kagurabachi 121 (2026) - The Sun - ice 1080p", 121],
    ["Kagurabachi 121 (2026) - The Sun - sun", 121],
    ["Kagurabachi 121 (2026) - The Sun - Fin", 121],
    ["Kagurabachi 121 (2026) - The Sun - Pan", 121],
    ["Kagurabachi 121 (2026) - The Sun - Arm", 121],
    ["Kagurabachi 121 (2026) - The Sun - Lit", 121],
    ["Kagurabachi 121 (2026) - The Sun - Per", 121],
    ["Kagurabachi 121 (2026) - The Sun - Nor", 121],
    ["Kagurabachi 121 (2026) - Nail Polish", 121],
    ["Kagurabachi 121 (2026) - Nail Polish (Digital) v2", 121],
    ["[Rillant] Kagurabachi 121 [English]", 121],
    ["[Rillant] Kagurabachi 121 [English] v2", 121],
    ["Kagurabachi 121 (2026) (Digital) (Rillant) (v2)", 121],
    ["Kagurabachi - Chapter 121 [English]", 121],
    ["[TitanScans] Kagurabachi - Chapter 121 [English]", 121],
    ["Kagurabachi 121 (2026) (Digital) (Rillant) v2", 121],
    ["Kagurabachi 121 (2026) v2", 121],
    [`Kagurabachi ${currentYear} 121`, 121],
    ["Kagurabachi - Chap. 121 [English]", 121],
    ["Kagurabachi 121 (2026): The Sun", 121],
  ] as const)
    assert.equal(nyaaUnit(name, kagurabachi), unit, name);
  for (const name of [
    "Kagurabachi 121-122",
    "Kagurabachi 121 + 122",
    "Kagurabachi 121 & 122",
    "Kagurabachi 121, 122",
    "Kagurabachi 121 and 122",
    "Kagurabachi 121 122",
    "Kagurabachi 121 [English] 122",
    "Kagurabachi 121.5",
    "Kagurabachi 2023",
    "Kagurabachi 0",
    "Kagurabachi 121 Part 2",
    "Kagurabachi 121 Bonus",
    "Kagurabachi 121 (2026) (Digital) (SP)",
    "Kagurabachi 121 (2026) (Digital) (Omake)",
    "Kagurabachi 121 (2026) (Digital) (Spin-Offs)",
    "Kagurabachi 121 (2026) (Digital) (Side Stories)",
    "Kagurabachi 121 (2026) (Digital) (Art Book)",
    "Kagurabachi 121 (2026) (Digital) (Pilot)",
    "Kagurabachi 121 (2026) (Digital) (Book 1)",
    "Kagurabachi 121 (2026) (Digital) (Book_1)",
    "Kagurabachi 121 (2026) (Digital) (Omake_1)",
    "Kagurabachi 121 (2026) (Digital) (SP_1)",
    "Kagurabachi 121 (2026) (Digital) (Tome_1)",
    "Kagurabachi 121 (2026) (Digital) (Art_Book_1)",
    "Kagurabachi 121 (2026) (Digital) (Bonus1)",
    "Kagurabachi 121 (2026) (Digital) (SP1)",
    "Kagurabachi 121 (2026) (Digital) (Spin_Off1)",
    "Kagurabachi 121 (2026) (Digital) (Parte Uno)",
    "Kagurabachi 121 (2026) (Digital) (Split)",
    "Kagurabachi 121 (2026) - Spanish",
    "Kagurabachi 121 (2026) - Non_English",
    "Kagurabachi 121 (2026): Non_English",
    "Kagurabachi 121 (2026) -_ Non_English",
    "Kagurabachi 121 (2026) - Non-English",
    "Kagurabachi 121 (2026) - Multi_Language",
    "Kagurabachi 121 (2026): Multi Language",
    "Kagurabachi 121 (2026) - Spanish by Rillant",
    "Kagurabachi 121 (2026) - Español by Rillant",
    "Kagurabachi 121 (2026) - Spanish The Sun",
    "Kagurabachi 121 (2026) - Spanish v2",
    "Kagurabachi 121 (2026): Spanish v2",
    "Kagurabachi 121 (2026) - Part 2",
    "Kagurabachi 121 (2026) - Omake",
    "Kagurabachi 121 (2026) - Split",
    "Kagurabachi 121 (2026) - Bonus",
    "Kagurabachi 121 (2026) (Volume One)",
    "Kagurabachi 121 (2026) - The Sun - Spanish",
    "Kagurabachi 121 (2026) - The Sun Spanish",
    "Kagurabachi 121 (2026) - Scan by Spanish Team",
    "Kagurabachi 121 (2026) - By Rillant Spanish",
    "Kagurabachi 121 (2026) - Translated by Rillant Spanish",
    "Kagurabachi 121 (2026) Non–English",
    "Kagurabachi 121 (2026) Non—English",
    "Kagurabachi 121 (2026) - Part 2 of 2",
    "Kagurabachi 121 (2026) - Part 2 (Final)",
    "Kagurabachi 121 (2026) - Part 2 (Finale)",
    "Kagurabachi 121 (2026) - Part 2 - The Sun",
    "Kagurabachi 121 (2026) - Part 2 of 2 - The Sun",
    "Kagurabachi 121 (2026) - Volume One - The Sun",
    "Kagurabachi 121 (2026) - Final Part",
    "Kagurabachi 121 (2026) - Omake - The Sun",
    "Kagurabachi 121 (2026) - Bonus Chapter - The Sun",
    "Kagurabachi 121 (2026) - The Sun - es",
    "Kagurabachi 121 (2026) - The Sun - fr",
    "Kagurabachi 121 (2026) - The Sun - jp",
    "Kagurabachi 121 (2026) - The Sun - de",
    "Kagurabachi 121 (2026) - The Sun - spa",
    "Kagurabachi 121 (2026) - The Sun - es HD",
    "Kagurabachi 121 (2026) - The Sun - es 1080p BluRay",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTV",
    "Kagurabachi 121 (2026) - The Sun - es 1080p HDTVRip",
    "Kagurabachi 121 (2026) - The Sun - es DDP5.1 TrueHD Atmos AV1",
    "Kagurabachi 121 (2026) - The Sun - pt 1080p",
    "Kagurabachi 121 (2026) - it 1080p",
    "Kagurabachi 121 (2026) - The Sun - es 1080p Blu-Ray",
    "Kagurabachi 121 (2026) [Version Japonaise]",
    "Kagurabachi 121 (2026) [Latinoamérica]",
    "Kagurabachi 121 (2026) [Französisch]",
    "Kagurabachi 121 (2026) [Giapponese]",
    "Kagurabachi 121 (2026) [Japanisch]",
    "Kagurabachi 121 (2026) [Chinesisch]",
    "Kagurabachi 121 (2026) [Russisch]",
    "Kagurabachi 121 (2026) [Polnisch]",
    "Kagurabachi 121 (2026) [Türkisch]",
    "Kagurabachi 121 (2026) [Version Russe]",
    "Kagurabachi 121 (2026) [Version Chinoise]",
    "Kagurabachi 121 (2026) [Version Coréen]",
    "Kagurabachi 121 (2026) [Version Vietnamien]",
    "Kagurabachi 121 (2026) [Version Turc]",
    "Kagurabachi 121 (2026) [Version Polonais]",
    "Kagurabachi 121 (2026) [VOSTFR]",
    "Kagurabachi 121 (2026) - The Sun - fr 1080p x264",
    "Kagurabachi 121 (2026) - Official Art Works",
    "Kagurabachi 121 (2026) - Jump Festa Special",
    "Kagurabachi 121 (2026) - The Sun - es 720p WEB-DL",
    "Kagurabachi 121 (2026) - The Sun - afr",
    "Kagurabachi 121 (2026) - The Sun - amh",
    "Kagurabachi 121 (2026) - The Sun - zul",
    "Kagurabachi 121 (2026) - The Sun - xho",
    "Kagurabachi 121 (2026) - The Sun - yid",
    "Kagurabachi 121 (2026) - The Sun - ltz",
    "Kagurabachi 121 (2026) - The Sun - swa",
    "Kagurabachi 121 (2026) - The Sun - Chichewa",
    "Kagurabachi 121 (2026) - The Sun - Oromo",
    "Kagurabachi 121 (2026) - Split",
    "Kagurabachi 121 (2026) - Pilot",
    "Kagurabachi 121 (2026) - Special",
    "Kagurabachi 121 (2026) - Artwork",
    "Kagurabachi 121 (2026) - Character Book",
    "Kagurabachi 121 (2026) - Picture Book",
    "Kagurabachi 121 (2026) - The Sun - es-419",
    "Kagurabachi 121 (2026) - Nail Polish - es-419",
    "Kagurabachi 121 (2026) - Made in Japan - es HD",
    "Kagurabachi 121 (2026) - The Sun - Artbook Deluxe",
    "Kagurabachi 121 (2026) - The Sun - Art Book",
    "Kagurabachi 121 (2026) - The Sun in Spanish",
    "Kagurabachi 121 (2026) - Spanish Rillant",
    "Kagurabachi 121 (2026) - French Danke",
    "Kagurabachi 121 (2026) - Extras Collection",
    "Kagurabachi 121 (2026) - Artbook Collection",
    "Illustration Book/Kagurabachi 121 (2026) (Digital)",
    "Kagurabachi 121 (2026) [ᴘᴏʟɪꜱʜ]",
    "Kagurabachi 121 (2026) - Gaiden - The Sun",
    "Kagurabachi 121 (2026) - Illustration Book",
    "Kagurabachi 121 (2026) - Prologue Chapter",
    "Kagurabachi 121 (2026) [VF]",
    "Kagurabachi 121 (2026) [Indo]",
    "Kagurabachi 121 (2026) [afr]",
    "Kagurabachi 121 (2026) [Chichewa]",
    "Kagurabachi 121 (2026) [Oromo]",
    "Kagurabachi 121 (2026) [Melayu]",
    "Kagurabachi 121 (2026) [Català]",
    "Kagurabachi 121 (2026) [ꜱᴘᴀɴɪꜱʜ]",
    "Kagurabachi 121 (2026) [ɢᴇʀᴍᴀɴ]",
    "Kagurabachi 121 (2026) [Espagnol]",
    "Kagurabachi 121 (2026) (Version Espagnole)",
    "Kagurabachi 121 (2026) [Française]",
    "Kagurabachi 121 (2026) [Italienne]",
    "Kagurabachi 121 (2026) - Part One",
    "Kagurabachi 121 (2026) - Volume One",
    "Kagurabachi 121 (2026) - Bonus Chapter",
    "Kagurabachi 121 (2026) - Side Story - The Sun",
    "Kagurabachi 121 (2026) [Magyar]",
    "Kagurabachi 121 (2026) [Čeština]",
    "Kagurabachi 121 (2026) [Română]",
    "Kagurabachi 121 (2026) [Srpski]",
    "Kagurabachi 121 (2026) [Lietuvių]",
    "Kagurabachi v01",
    "Kagurabachi v08-09",
    "Kagurabachi v01-07,066-120",
    "Kagurabachi Batch 121",
    "Kagurabachi Complete 121",
    "Kagurabachi 2020 121",
    "Kagurabachi (2025) 121",
    "Kagurabachi 121 [Spanish]",
    "Kagurabachi 121 [RAW]",
    "Kagurabachi (2020) 121",
    "Kagurabachi Gaiden 121",
    "Other Manga 121",
  ])
    assert.equal(nyaaUnit(name, kagurabachi), undefined, name);
});

test("discovers bare-number standalone Nyaa chapters and rejects near misses", async () => {
  const feed = nyaaFeed([
    nyaaItem("[Group] Kagurabachi 121 [English]"),
    nyaaItem("Kagurabachi - 122 [English]"),
    nyaaItem("Kagurabachi #123 [English]"),
    nyaaItem("Kagurabachi 124-125 [English]"),
    nyaaItem("Kagurabachi 126 [English] 127"),
    nyaaItem("Kagurabachi 2024 [English]"),
    nyaaItem("Other Manga 128 [English]"),
    nyaaItem("Kagurabachi 129 [Spanish]"),
  ]);
  const { http } = recorder((url) => {
    if (new URL(url).searchParams.get("page") === "rss")
      return new Response(feed, { status: 200 });
    return new Response("<html><body>no results</body></html>", { status: 200 });
  });
  assert.deepEqual(await discoverBookUnits({ ...kagurabachi, aliases: [] }, http), [121, 122, 123]);
});

test("discovers recent English Nyaa manga chapters and rejects near misses", async () => {
  const feed = nyaaFeed([
    nyaaItem("[Vitreous] Kagurabachi - Chapter 120 [English]", "3_2"),
    nyaaItem("[TitanScans] Kagurabachi - Chapter 101 [English]"),
    nyaaItem("[Viz Media] Kagurabachi - Ch. 100 [English] [Digital]"),
    nyaaItem("[ScanGroup] Kagurabachi c099 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 98 v2 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 098 [English]"),
    nyaaItem("[ScanGroup] カグラバチ - Chapter 89 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi (2023) - Chapter 87 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 091 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 91 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 097-099 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 096.5 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapters 001-050 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi v03 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi v04 (Chapters 20-30) [English]"),
    nyaaItem("[ScanGroup] Kagurabachi [Batch] Chapters 1-50 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 95 [Spanish]"),
    nyaaItem("[Spanish] Kagurabachi - Chapter 95 [English]"),
    nyaaItem("[RAW] Kagurabachi - Chapter 94 [English]"),
    nyaaItem("[Batch] Kagurabachi - Chapter 94 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 94 [RAW]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 86A [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 85v2 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 86-B [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 79 Part 2 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 83 Chapter 84 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Ch. 82 [Ch. 83] [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - c81 c82 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 93 [English]", "3_2"),
    nyaaItem("[ScanGroup] Kagurabachi: Samurai Curse - Chapter 1 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi Gaiden - Chapter 1 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 0 [English]"),
    nyaaItem("[ScanGroup] Kagurabachi (2020) - Chapter 88 [English]"),
    nyaaItem("[ScanGroup] Other Manga - Chapter 50 [English]"),
  ]);
  const { http, calls } = recorder((url) => {
    if (new URL(url).searchParams.get("page") === "rss") return new Response(feed, { status: 200 });
    return new Response("unexpected fallback", { status: 500 });
  });
  const units = await discoverBookUnits(kagurabachi, http);
  assert.deepEqual(units, [87, 91, 98, 99, 100, 101]);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, searchUrl("nyaa", "Kagurabachi", "3_1", true));
  assert.equal(calls[1].url, searchUrl("nyaa", "カグラバチ", "3_1", true));
  assert.equal(calls[2].url, searchUrl("nyaa", "Weekly Viz", "3_1", true));
  assert.equal(
    calls[3].url,
    searchUrl("nyaa", "Weekly Viz, ShonenJump and MangaPlus Chapter Updates", "3_1", true),
  );
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.origin, "https://nyaa.si");
    assert.equal(url.searchParams.get("c"), "3_1");
    assert.ok(url.searchParams.get("q"));
    assert.equal(new URL(call.url).pathname, "/");
    assert.equal(call.init?.redirect, "error");
    assert.equal(call.init?.method, "GET");
    assert.ok(call.init?.signal instanceof AbortSignal);
    assert.deepEqual(call.init?.headers, {
      Accept: "application/rss+xml, application/xml, text/xml, text/html;q=0.8",
    });
    assert.doesNotMatch(call.url, /\/view\/|\.torrent|download/i);
  }
});

test("discovers recent single GetComics issues and rejects ranges, packs and variants", async () => {
  const feed = comicFeed([
    comicItem("Absolute Batman #10 (2024)", "absolute-batman-10"),
    comicItem("Absolute Batman #009 (2024) (Digital) (Zone-Empire)", "absolute-batman-9"),
    comicItem("Absolute Batman #8 (2024) (Digital) (Mephisto-Empire)", "absolute-batman-8"),
    comicItem("Absolute Batman #7 – 2024", "absolute-batman-7"),
    comicItem("Absolute Batman #6 (2024) [Webrip]", "absolute-batman-6"),
    comicItem("Absolute Batman Issue #5 (2024)", "absolute-batman-5"),
    comicItem("Absolute Batman #12 (2025)", "absolute-batman-12-2025"),
    comicItem("Absolute Batman #20 (2026) (Digital)", "absolute-batman-20-2026"),
    comicItem("Absolute Batman #010 (2024) (Digital)", "absolute-batman-10-dup"),
    comicItem("Absolute Batman (2025) #28 (2025)", "absolute-batman-2025-run-28"),
    comicItem("Absolute Batman #29 (2023)", "absolute-batman-29-2023"),
    comicItem("Absolute Batman #30 (2024) (Reboot)", "absolute-batman-30-reboot"),
    comicItem("Absolute Batman #14B (2024)", "absolute-batman-14b"),
    comicItem("Absolute Batman #14.A (2024)", "absolute-batman-14-a"),
    comicItem("Absolute Batman #14-B (2024)", "absolute-batman-14-b"),
    comicItem("Absolute Batman #14 Part 2 (2024)", "absolute-batman-14-part-2"),
    comicItem("Absolute Batman #15.2 (2024)", "absolute-batman-15-2"),
    comicItem("Absolute Batman #11-13 (2024) (Digital)", "absolute-batman-11-13"),
    comicItem("Absolute Batman #1-10 (2024) (Digital)", "absolute-batman-1-10"),
    comicItem("Absolute Batman #14 & #15 (2024)", "absolute-batman-14-15"),
    comicItem("Absolute Batman #16 (2024) (Variant Cover)", "absolute-batman-16"),
    comicItem("Absolute Batman #17 (2024) (Cover B)", "absolute-batman-17"),
    comicItem("Absolute Batman #18 (2024) (Second Printing)", "absolute-batman-18"),
    comicItem("Absolute Batman Annual #1 (2024)", "absolute-batman-annual-1"),
    comicItem("Absolute Batman #19 (2019)", "absolute-batman-19"),
    comicItem("Absolute Batman #20.5 (2024)", "absolute-batman-20-5"),
    comicItem("Absolute Batman #0 (2024)", "absolute-batman-0"),
    comicItem("Absolute Batman: Hush #21 (2024)", "absolute-batman-hush-21"),
    comicItem("Absolute Batman Returns #22 (2024)", "absolute-batman-returns-22"),
    comicItem("Absolute Batman #23 (2024) (Spanish)", "absolute-batman-23"),
    comicItem("Absolute Batman Vol. 1 (2024) TPB", "absolute-batman-tpb-1"),
    comicItem("Absolute Batman #24 (2024) (Digital) #25", "absolute-batman-24-25"),
    comicItem("Batman #26 (2024)", "batman-26"),
    comicItem("Absolute Superman #27 (2024)", "absolute-superman-27"),
  ]);
  const { http, calls } = recorder((url) => {
    assert.equal(new URL(url).searchParams.get("feed"), "rss2");
    return new Response(feed, { status: 200 });
  });
  const units = await discoverBookUnits(absoluteBatman, http);
  assert.deepEqual(units, [5, 6, 7, 8, 9, 10, 12, 20]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, searchUrl("getcomics", "Absolute Batman", "1_2", true));
  const url = new URL(calls[0].url);
  assert.equal(url.origin, "https://getcomics.org");
  assert.equal(url.searchParams.get("s"), "Absolute Batman");
  assert.equal(url.pathname, "/");
  assert.equal(calls[0].init?.redirect, "error");
  assert.equal(calls[0].init?.method, "GET");
  assert.ok(calls[0].init?.signal instanceof AbortSignal);
  assert.doesNotMatch(calls[0].url, /\/dc\/|download|pixeldrain/i);
});

test("matches aliases and distinct series runs without accepting sequels", async () => {
  const superior: Title = {
    id: "superior-2013",
    name: "The Superior Spider-Man",
    year: 2013,
    kind: "comic",
    aliases: ["Superior Spider-Man"],
  };
  const feed = comicFeed([
    comicItem("Superior Spider-Man #1 (2013)", "superior-spider-man-1"),
    comicItem("The Superior Spider-Man #2 (2013)", "the-superior-spider-man-2"),
    comicItem("Superior Spider-Man Team-Up #3 (2013)", "team-up-3"),
    comicItem("Amazing Spider-Man #4 (2013)", "amazing-4"),
    comicItem("Superior Spider-Man #5 (2012)", "superior-5-2012"),
    comicItem("Superior Spider-Man (2023) #6 (2023)", "superior-2023-run-6"),
  ]);
  const { http } = recorder(() => new Response(feed, { status: 200 }));
  assert.deepEqual(await discoverBookUnits(superior, http), [1, 2]);
});

test("GetComics query variants cover punctuation, subtitles, short titles, aliases and year", () => {
  const amazing = getcomicsQueries({
    name: "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
    aliases: ["Amazing Spider-Man Epic Collection Vol. 1 Great Power"],
    year: 2014,
  });
  assert.equal(amazing[0], "Amazing Spider-Man Epic Collection Vol. 1: Great Power");
  assert.ok(amazing.includes("Amazing Spider-Man Epic Collection Vol. 1"));
  assert.ok(amazing.includes("Amazing Spider-Man Epic Collection"));
  assert.ok(amazing.includes("Amazing Spider-Man Epic Collection Vol. 1: Great Power 2014"));
  const batman = getcomicsQueries({
    name: "Batman: The Impostor",
    aliases: ["Batman The Impostor", "batman the impostor"],
    year: 2021,
  });
  assert.equal(
    batman.filter((query) => query.toLowerCase() === "batman the impostor").length,
    1,
  );
  assert.ok(batman.includes("Batman"));
  assert.ok(batman.includes("Batman: The Impostor 2021"));
  const threeHundred = getcomicsQueries({
    name: "300",
    aliases: ["300 Frank Miller", "Frank Miller 300"],
    year: 1998,
  });
  assert.deepEqual(threeHundred.slice(0, 4), [
    "300",
    "300 Frank Miller",
    "Frank Miller 300",
    "300 1998",
  ]);
  assert.ok(getcomicsQueries({ name: "Superman by Grant Morrison Omnibus", aliases: [], year: 2021 }).includes("Superman Grant Morrison"));
});

test("GetComics searches harder after zero hits or wrong-run results and merges exact matches", async () => {
  const impostor: Title = {
    id: "comic:batman-the-impostor-2021",
    name: "Batman: The Impostor",
    year: 2021,
    kind: "comic",
    aliases: [],
  };
  const zeroHit = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get("feed") !== "rss2")
      return new Response("<html><body>no results</body></html>", { status: 200 });
    if (parsed.searchParams.get("s") === "Batman The Impostor")
      return new Response(
        comicFeed([comicItem("Batman - The Impostor #1 (2021)", "batman-impostor-1")]),
        { status: 200 },
      );
    return new Response(comicFeed([]), { status: 200 });
  });
  assert.deepEqual(await discoverBookUnits(impostor, zeroHit.http), [1]);
  assert.deepEqual(
    zeroHit.calls.map((call) => new URL(call.url).searchParams.get("s")),
    ["Batman: The Impostor", "Batman The Impostor"],
  );
  assert.ok(zeroHit.calls.length <= BOOK_FEED_REQUEST_LIMIT);

  const walkingDead: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: ["Walking Dead", "The Walking Dead 2003"],
  };
  const wrongRun = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get("feed") !== "rss2")
      return new Response("<html><body>no results</body></html>", { status: 200 });
    if (parsed.searchParams.get("s") === "Walking Dead")
      return new Response(
        comicFeed([
          comicItem("Walking Dead #1 (2003)", "walking-dead-1"),
          comicItem("Walking Dead #1 (2003)", "walking-dead-1-dup"),
        ]),
        { status: 200 },
      );
    if (parsed.searchParams.get("s") === "The Walking Dead")
      return new Response(
        comicFeed([comicItem("The Walking Dead Deluxe #1 (2020)", "walking-dead-deluxe-1")]),
        { status: 200 },
      );
    return new Response(comicFeed([]), { status: 200 });
  });
  assert.deepEqual(await discoverBookUnits(walkingDead, wrongRun.http), [1]);
  assert.deepEqual(
    wrongRun.calls.map((call) => new URL(call.url).searchParams.get("s")),
    ["The Walking Dead", "Walking Dead"],
  );
});

test("GetComics and Nyaa daily budgets are raised and configurable", () => {
  assert.equal(GETCOMICS_DAILY_BUDGET, 90);
  assert.ok(discoveryDailyBudget("getcomics", {}) > 30);
  assert.equal(discoveryDailyBudget("getcomics", { GETCOMICS_BUDGET: "120" }), 120);
  assert.equal(discoveryDailyBudget("getcomics", { GETCOMICS_BUDGET: "invalid" }), 90);
  assert.equal(discoveryDailyBudget("nyaa", { GETCOMICS_BUDGET: "120" }), NYAA_DAILY_BUDGET);
  assert.equal(NYAA_DAILY_BUDGET, 90);
  assert.ok(discoveryDailyBudget("nyaa", {}) > 30);
  assert.equal(discoveryDailyBudget("nyaa", { NYAA_BUDGET: "150" }), 150);
  assert.equal(discoveryDailyBudget("nyaa", { NYAA_BUDGET: "invalid" }), 90);
  assert.equal(discoveryDailyBudget("nyaa", { NYAA_BUDGET: "0" }), 90);
  assert.equal(discoveryDailyBudget("getcomics", { NYAA_BUDGET: "150" }), 90);
  assert.equal(discoveryDailyBudget("archive", { NYAA_BUDGET: "150" }), 30);
});

test("Nyaa RSS category filtering is keyed by listing identity, not row index", () => {
  const body = nyaaFeed([
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 60 [English]", "3_2"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 61 [English]", "3_1"),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 62 [English]", ""),
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 63 [English]", "3_1"),
  ]);
  assert.deepEqual(
    parseNyaaFeed(body).map((hit) => hit.name),
    ["[ScanGroup] Kagurabachi - Chapter 61 [English]", "[ScanGroup] Kagurabachi - Chapter 63 [English]"],
  );
});

test("falls back from failed RSS feeds to bounded HTML listings for both providers", async () => {
  const nyaaRow = (id: string, title: string, category?: string) =>
    "<tr>" +
    (category
      ? `<td class="text-center"><a href="/?c=${category}" title="Literature - English-translated">Literature</a></td>`
      : "<td><span>metadata</span></td>") +
    `<td colspan="2"><a href="/view/${id}" title="${title}">${title}</a></td></tr>`;
  const nyaaPage =
    "<html><body><table><tbody>" +
    nyaaRow("2001", "[Group] Kagurabachi - Chapter 50 [English]", "3_1") +
    nyaaRow("2002", "[Group] Kagurabachi - Chapter 51-52 [English]", "3_1") +
    nyaaRow("2003", "[Group] Kagurabachi - Chapter 52 [English]", "3_2") +
    nyaaRow("2004", "[Spanish] Kagurabachi - Chapter 53 [English]", "3_1") +
    nyaaRow("2005", "[Group] Kagurabachi - Chapter 54 [English]") +
    "</tbody></table></body></html>";
  const nyaa = recorder((url) =>
    new URL(url).searchParams.get("page") === "rss"
      ? new Response("upstream unavailable", { status: 503 })
      : new Response(nyaaPage, { status: 200 }),
  );
  assert.deepEqual(await discoverBookUnits({ ...kagurabachi, aliases: [] }, nyaa.http), [50, 54]);
  assert.equal(nyaa.calls.length, 2);
  assert.equal(new URL(nyaa.calls[0].url).searchParams.get("page"), "rss");
  assert.equal(new URL(nyaa.calls[1].url).searchParams.get("page"), null);
  assert.ok(nyaa.calls.every((call) => new URL(call.url).origin === "https://nyaa.si"));

  const comicPage =
    '<html><body><article><h2><a href="/dc/absolute-batman-3/">Absolute Batman #3 (2024)</a></h2></article><article><h2><a href="/dc/absolute-batman-4-6/">Absolute Batman #4-6 (2024)</a></h2></article></body></html>';
  const comics = recorder((url) =>
    new URL(url).searchParams.get("feed") === "rss2"
      ? new Response("rate limited", { status: 429 })
      : new Response(comicPage, { status: 200 }),
  );
  assert.deepEqual(await discoverBookUnits(absoluteBatman, comics.http), [3]);
  assert.equal(comics.calls.length, 2);
  assert.equal(new URL(comics.calls[0].url).searchParams.get("feed"), "rss2");
  assert.equal(new URL(comics.calls[1].url).searchParams.get("feed"), null);
  assert.ok(comics.calls.every((call) => new URL(call.url).origin === "https://getcomics.org"));
});

test("discovers only exact chapter files from mixed Nyaa packs and deduplicates standalone results", async () => {
  const hash = "e".repeat(40);
  const packTitle = "Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)";
  const packItem =
    `<item><title>${xml(packTitle)}</title><guid isPermaLink="true">https://nyaa.si/view/4242</guid>` +
    `<link>https://nyaa.si/download/4242.torrent</link><nyaa:infoHash>${hash}</nyaa:infoHash>` +
    `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>2.0 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`;
  const feed = nyaaFeed([
    nyaaItem("[ScanGroup] Kagurabachi - Chapter 120 [English]"),
    packItem,
  ]);
  const files = [
    ...Array.from({ length: 7 }, (_, i) => `Kagurabachi v0${i + 1}.cbz (101.2 MiB)`),
    ...Array.from({ length: 55 }, (_, i) => {
      const n = 66 + i;
      return n === 120
        ? "Kagurabachi 120 (2026) (Digital) (LuCaZ).cbz (7.3 MiB)"
        : `Kagurabachi ${n}.cbz (7.1 MiB)`;
    }),
    "Kagurabachi 121-122.cbz (14.1 MiB)",
    "Other Series 120.cbz (7.3 MiB)",
  ];
  assert.equal(files.length, 64);
  const detail =
    '<div><b>Submitter:</b><a href="/user/LuCaZ">LuCaZ</a></div><div class="torrent-file-list"><ul>' +
    files.map((file) => `<li>${xml(file)}</li>`).join("") +
    "</ul></div>";
  const { http, calls } = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && parsed.searchParams.get("page") === "rss")
      return new Response(feed, { status: 200 });
    if (parsed.pathname === "/view/4242") return new Response(detail, { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const result = await discoverBookFeed({ ...kagurabachi, aliases: [] }, http);
  const expected = Array.from({ length: 55 }, (_, i) => 66 + i);
  assert.deepEqual(result.standalone, [120]);
  assert.deepEqual(result.pack, expected);
  assert.deepEqual(result.units, expected);
  assert.equal(result.pack_complete, true);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].url, searchUrl("nyaa", "Weekly Viz", "3_1", true));
  assert.equal(new URL(calls[3].url).origin, "https://nyaa.si");
  assert.equal(new URL(calls[3].url).pathname, "/view/4242");
  assert.equal(calls[3].init?.redirect, "error");
  assert.doesNotMatch(calls[3].url, /download|\.torrent/i);
});

test("discovers anthology pack chapters from detail files, including omitted-MangaPlus variants", async () => {
  const packItem = (title: string, id: number, hashChar: string) =>
    `<item><title>${xml(title)}</title><guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
    `<nyaa:infoHash>${hashChar.repeat(40)}</nyaa:infoHash>` +
    `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>1.2 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`;
  const fullTitle =
    "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 51 2026";
  const omittedTitle = "Weekly Viz, ShonenJump and Chapter Updates - Week 51 2026";
  const detail = (files: string[]) =>
    '<div class="torrent-file-list"><ul>' +
    files.map((file) => `<li>${xml(file)}</li>`).join("") +
    "</ul></div>";
  const { http, calls } = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && parsed.searchParams.get("page") === "rss") {
      const q = parsed.searchParams.get("q");
      if (q === "Weekly Viz")
        return new Response(
          nyaaFeed([
            packItem(fullTitle, 9101, "a"),
            packItem(omittedTitle, 9102, "b"),
          ]),
          { status: 200 },
        );
      return new Response(nyaaFeed([]), { status: 200 });
    }
    if (parsed.pathname === "/")
      return new Response("<html><body>no results</body></html>", { status: 200 });
    if (parsed.pathname === "/view/9101")
      return new Response(
        detail([
          "Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)",
          "Kagurabachi 122.cbz (7.2 MiB)",
          "Kagurabachi 123-124.cbz (14.1 MiB)",
          "Other Series 121.cbz (7.3 MiB)",
        ]),
        { status: 200 },
      );
    if (parsed.pathname === "/view/9102")
      return new Response(detail(["Kagurabachi 125.cbz (7.1 MiB)", "Other Series 125.cbz"]), {
        status: 200,
      });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const result = await discoverBookFeed({ ...kagurabachi, aliases: [] }, http);
  assert.deepEqual(result.pack, [121, 122, 125]);
  assert.deepEqual(result.units, [121, 122, 125]);
  assert.equal(result.pack_complete, true);
  assert.equal(result.packs.length, 2);
  assert.ok(calls.length <= BOOK_FEED_REQUEST_LIMIT);
  assert.equal(calls[0].url, searchUrl("nyaa", "Kagurabachi", "3_1", true));
  assert.equal(calls[1].url, searchUrl("nyaa", "Weekly Viz", "3_1", true));
});

test("mixed pack detection never infers from title ranges or unrelated files", async () => {
  const hash = "f".repeat(40);
  const packTitle = "Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)";
  const packItem =
    `<item><title>${xml(packTitle)}</title><guid isPermaLink="true">https://nyaa.si/view/4343</guid>` +
    `<link>https://nyaa.si/download/4343.torrent</link><nyaa:infoHash>${hash}</nyaa:infoHash>` +
    `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>2.0 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`;
  const detail =
    '<div class="torrent-file-list"><ul>' +
    "<li>Kagurabachi v01.cbz (101.2 MiB)</li>" +
    "<li>Kagurabachi v02-07.cbz (500 MiB)</li>" +
    "<li>Kagurabachi 120 (2026) (Digital) (LuCaZ).cbz (7.3 MiB)</li>" +
    "<li>Kagurabachi 120 (2026) (Digital) (Other).cbz (7.4 MiB)</li>" +
    "<li>Kagurabachi 120 Part 2.cbz (7.5 MiB)</li>" +
    "<li>Other Series 120.cbz (7.3 MiB)</li>" +
    "</ul></div>";
  const http = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && parsed.searchParams.get("page") === "rss")
      return new Response(nyaaFeed([packItem]), { status: 200 });
    if (parsed.pathname === "/view/4343") return new Response(detail, { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  }).http;
  const result = await discoverBookFeed({ ...kagurabachi, aliases: [] }, http);
  // Only the exact standalone file name yields chapter 120. Missing 66-119 and
  // malformed/duplicate/unrelated files are never guessed from the title range.
  assert.deepEqual(result.standalone, []);
  assert.deepEqual(result.pack, [120]);
  assert.deepEqual(result.units, [120]);
  assert.equal(result.pack_complete, true);

  // A failed detail page keeps the pack baseline open instead of pretending
  // the pack had no chapter files.
  const failed = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && parsed.searchParams.get("page") === "rss")
      return new Response(nyaaFeed([packItem]), { status: 200 });
    if (parsed.pathname === "/view/4343") return new Response("unavailable", { status: 503 });
    throw Error("UNEXPECTED_HTTP " + url);
  }).http;
  const incomplete = await discoverBookFeed({ ...kagurabachi, aliases: [] }, failed);
  assert.deepEqual(incomplete.units, []);
  assert.equal(incomplete.pack_complete, false);
});

test("mixed pack details are prioritized ahead of alias HTML fallbacks", async () => {
  const pack = (id: number, hashChar: string, units: number[]) => ({
    item:
      `<item><title>${xml("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)")}</title>` +
      `<guid isPermaLink="true">https://nyaa.si/view/${id}</guid><nyaa:infoHash>${hashChar.repeat(40)}</nyaa:infoHash>` +
      `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>2.0 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`,
    detail:
      '<div class="torrent-file-list"><ul>' +
      units.map((n) => `<li>Kagurabachi ${n}.cbz (7.1 MiB)</li>`).join("") +
      "</ul></div>",
  });
  const packs = [pack(6001, "a", [88]), pack(6002, "b", [89])];
  const manyAliases: Title = {
    ...kagurabachi,
    aliases: [
      "Alias One",
      "Alias Two",
      "Alias Three",
      "Alias Four",
      "Alias Five",
      "Alias Six",
      "Alias Seven",
      "Alias Eight",
      "Alias Nine",
    ],
  };
  const { http, calls } = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/") {
      const q = parsed.searchParams.get("q") ?? "";
      if (parsed.searchParams.get("page") === "rss") {
        if (q === "Alias One")
          return new Response(nyaaFeed(packs.map((entry) => entry.item)), { status: 200 });
        return new Response("unavailable", { status: 503 });
      }
      return new Response("<html><body>no results</body></html>", { status: 200 });
    }
    const detail = packs.find((entry) => parsed.pathname === "/view/" + entry.item.match(/view\/(\d+)/)?.[1]);
    if (detail) return new Response(detail.detail, { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const result = await discoverBookFeed(manyAliases, http);
  assert.deepEqual(result.units, [88, 89]);
  assert.equal(result.packs.length, 2);
  assert.equal(result.pack_complete, true);
  assert.ok(calls.length <= BOOK_FEED_REQUEST_LIMIT);
  const detailIndexes = calls
    .map((call, index) => (new URL(call.url).pathname.startsWith("/view/") ? index : -1))
    .filter((index) => index >= 0);
  assert.deepEqual(detailIndexes.length, 2);
  const fallbackIndexes = calls
    .map((call, index) => {
      const parsed = new URL(call.url);
      return parsed.pathname === "/" && parsed.searchParams.get("page") !== "rss" ? index : -1;
    })
    .filter((index) => index >= 0);
  assert.ok(
    Math.max(...detailIndexes) < Math.min(...fallbackIndexes),
    "both pack details must be fetched before alias HTML fallback requests",
  );

  // A fallback page that reveals two packs still gets their details before the
  // next alias fallback consumes the remaining request budget.
  const revealed = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/") {
      const q = parsed.searchParams.get("q") ?? "";
      if (parsed.searchParams.get("page") === "rss")
        return new Response("unavailable", { status: 503 });
      if (q === "Kagurabachi") {
        const rows = packs
          .map((entry) => {
            const id = entry.item.match(/view\/(\d+)/)?.[1];
            const title = "Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)";
            return (
              `<tr><td><a href="/?c=3_1" title="Literature - English-translated">Literature</a></td>` +
              `<td><a href="/view/${id}" title="${xml(title)}">${xml(title)}</a></td></tr>`
            );
          })
          .join("");
        return new Response("<html><body><table><tbody>" + rows + "</tbody></table></body></html>", {
          status: 200,
        });
      }
      return new Response("<html><body>no results</body></html>", { status: 200 });
    }
    const detail = packs.find((entry) => parsed.pathname === "/view/" + entry.item.match(/view\/(\d+)/)?.[1]);
    if (detail) return new Response(detail.detail, { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const fromFallback = await discoverBookFeed({ ...manyAliases, aliases: ["Alias One"] }, revealed.http);
  assert.deepEqual(fromFallback.units, [88, 89]);
  assert.equal(fromFallback.pack_complete, true);
  assert.equal(
    revealed.calls.filter((call) => new URL(call.url).pathname.startsWith("/view/")).length,
    2,
  );
});

test("bounded pack rotation makes progress across scans with more than three packs", async () => {
  const packs = [0, 1, 2, 3].map((index) => ({
    id: 7000 + index,
    hash: index.toString(16).padStart(40, "0"),
    unit: 100 + index,
  }));
  const items = packs.map(
    (pack) =>
      `<item><title>${xml("Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)")}</title>` +
      `<guid isPermaLink="true">https://nyaa.si/view/${pack.id}</guid><nyaa:infoHash>${pack.hash}</nyaa:infoHash>` +
      `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>2.0 GiB</nyaa:size><nyaa:seeders>8</nyaa:seeders></item>`,
  );
  const { http } = recorder((url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && parsed.searchParams.get("page") === "rss")
      return new Response(nyaaFeed(items), { status: 200 });
    const pack = packs.find((entry) => parsed.pathname === "/view/" + entry.id);
    if (pack)
      return new Response(
        `<div class="torrent-file-list"><ul><li>Kagurabachi ${pack.unit}.cbz (7.1 MiB)</li></ul></div>`,
        { status: 200 },
      );
    throw Error("UNEXPECTED_HTTP " + url);
  });
  const seenPacks = new Set<string>();
  let cursor = 0;
  for (let scan = 0; scan < 4; scan++) {
    const result = await discoverBookFeed({ ...kagurabachi, aliases: [] }, http, {
      pack_cursor: cursor,
    });
    assert.equal(result.pack_complete, false);
    assert.equal(result.packs.length, 3);
    assert.deepEqual(
      result.pack_inventory.slice().sort(),
      packs.map((pack) => "hash:" + pack.hash).sort(),
    );
    for (const pack of result.packs) seenPacks.add(pack.key);
    cursor = result.pack_next_cursor;
  }
  assert.deepEqual([...seenPacks].sort(), packs.map((pack) => "hash:" + pack.hash).sort());
});

test("bounds response sizes, request count and unsupported titles", async () => {
  const huge = recorder(
    () =>
      new Response("x", {
        status: 200,
        headers: { "content-length": String(10 * 1024 * 1024) },
      }),
  );
  assert.deepEqual(await discoverBookUnits({ ...kagurabachi, aliases: [] }, huge.http), []);
  assert.equal(huge.calls.length, 2);

  const failing = recorder(() => new Response("unavailable", { status: 503 }));
  const manyAliases: Title = {
    ...absoluteBatman,
    aliases: ["Alias One", "Alias Two", "Alias Three", "Alias Four"],
  };
  assert.deepEqual(await discoverBookUnits(manyAliases, failing.http), []);
  assert.equal(failing.calls.length, BOOK_FEED_REQUEST_LIMIT);
  assert.ok(failing.calls.every((call) => new URL(call.url).origin === "https://getcomics.org"));

  const unsupported = recorder(() => new Response("should not be called", { status: 500 }));
  assert.deepEqual(
    await discoverBookUnits(
      { id: "movie", name: "Absolute Batman", year: 2024, kind: "movie", aliases: [] },
      unsupported.http,
    ),
    [],
  );
  assert.equal(unsupported.calls.length, 0);
});
