import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { discoverBookUnits } from "../packages/core/book-feed";
import { parseNyaaFeed } from "../packages/core/book-feed-nyaa";
import { BOOK_FEED_REQUEST_LIMIT } from "../packages/core/book-feed-request";
import { searchUrl } from "../packages/core/discovery";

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
  assert.deepEqual(units, [87, 89, 91, 98, 99, 100, 101]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, searchUrl("nyaa", "Kagurabachi", "3_1", true));
  assert.equal(calls[1].url, searchUrl("nyaa", "カグラバチ", "3_1", true));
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
