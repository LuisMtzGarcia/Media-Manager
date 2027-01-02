import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Acquisition } from "../packages/core/acquire";
import { bookOffer } from "../packages/core/book-acquisition";
import {
  OPM_IMAGE_ORIGIN,
  OPM_WEBCOMIC_ORIGIN,
  OPM_WEBCOMIC_SOURCE,
  opmChapterReleaseName,
} from "../packages/core/book-feed-opm";
import { generateBook, inspectBook, packBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { Searches, type Job } from "../packages/core/search";
import { State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
import { Pipeline } from "../packages/core/worker";

process.env.OPMWC_REQUEST_DELAY_MS = "0";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4kWKEFTEMLQkAVkZXgSJQjOwAAAAASUVORK5CYII=",
  "base64",
);
const ROOT = "[Pajeet] One Punch Man (Original WebComic)";
const HASH = "a".repeat(40);
const BATCH_NAME = "[Pajeet] One Punch Man (Original WebComic) Chapter 001-125 Ongoing [CBZ]";

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function rss() {
  return (
    "<rss><channel><title>Nyaa - Home</title><item>" +
    "<title>" + xml(BATCH_NAME) + "</title>" +
    '<guid isPermaLink="true">https://nyaa.si/view/1237904</guid>' +
    '<link>https://nyaa.si/download/1237904.torrent</link>' +
    "<nyaa:infoHash>" + HASH + "</nyaa:infoHash>" +
    "<nyaa:categoryId>3_1</nyaa:categoryId>" +
    "<nyaa:category>Literature - English-translated</nyaa:category>" +
    "<nyaa:size>417.8 MiB</nyaa:size><nyaa:seeders>4</nyaa:seeders>" +
    "</item></channel></rss>"
  );
}

const NYAA_LEAVES = [
  "Chapter 001.cbz (1.0 MiB)",
  "Chapter 044.cbz (1.0 MiB)",
  "Chapter 044_5.cbz (1.0 MiB)",
  "Chapter 045.cbz (1.0 MiB)",
  "Chapter 092_5.cbz (1.0 MiB)",
  "Chapter 100.cbz (1.0 MiB)",
  "Chapter 125.cbz (1.0 MiB)",
];

function detailHtml() {
  return (
    '<div><b>Submitter:</b><a href="/user/Pajeet">Pajeet</a></div>' +
    '<div class="torrent-file-list panel-body"><ul><li>' +
    '<a href="" class="folder">' + xml(ROOT) + "</a><ul>" +
    NYAA_LEAVES.map((leaf) => "<li>" + xml(leaf) + "</li>").join("") +
    "</ul></li></ul></div>"
  );
}

function pageHtml(chapter: number, ids: string[]) {
  const figures = ids
    .map(
      (id, index) =>
        '<figure class="opm-page"><img src="' +
        OPM_IMAGE_ORIGIN +
        "/image?id=" +
        id +
        '&amp;w=1200" srcSet="' +
        OPM_IMAGE_ORIGIN +
        "/image?id=" +
        id +
        "&amp;w=1200 1200w\" alt=\"Chapter " +
        chapter +
        " page " +
        (index + 1) +
        '"/><figcaption>' +
        (index + 1) +
        "</figcaption></figure>",
    )
    .join("");
  return (
    "<!DOCTYPE html><html><body>" +
    '<header class="opm-rbar"><h1 class="heading-sm">Chapter ' +
    chapter +
    '</h1><span class="caption">' +
    ids.length +
    " pages</span></header>" +
    '<main class="opm-read"><div class="opm-pages">' +
    figures +
    "</div></main></body></html>"
  );
}

function badChapterCbz(title: Title, unit: number, gifEntry: string) {
  const folder = gifEntry.split("/")[0] ?? "Chapter";
  const files: Record<string, Uint8Array> = {
    [folder + "/001.png"]: PNG_BYTES,
    [folder + "/002.png"]: PNG_BYTES,
    [folder + "/003.png"]: PNG_BYTES,
    [gifEntry]: Buffer.from("GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;", "binary"),
    "ComicInfo.xml": Buffer.from(
      "<ComicInfo><Series>" +
        xml(title.name) +
        "</Series><Number>" +
        unit +
        "</Number><Year>" +
        title.year +
        "</Year><PageCount>4</PageCount><LanguageISO>en</LanguageISO></ComicInfo>",
      "utf8",
    ),
  };
  return packBook(files);
}

function sitemap() {
  const chapters = [100, 101, 125, 126, 160];
  return (
    '<?xml version="1.0" encoding="UTF-8"?><urlset>' +
    chapters
      .map(
        (chapter) =>
          "<url><loc>" + OPM_WEBCOMIC_ORIGIN + "/read/" + chapter + "</loc></url>",
      )
      .join("") +
    "</urlset>"
  );
}

function mockHttp() {
  const requests: string[] = [];
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.origin === "https://nyaa.si") {
      if (url.pathname === "/view/1237904")
        return new Response(detailHtml(), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      if (url.pathname === "/" && url.searchParams.get("page") === "rss")
        return new Response(rss(), {
          status: 200,
          headers: { "content-type": "application/rss+xml" },
        });
      throw Error("UNEXPECTED_NYAA " + url.href);
    }
    if (url.origin === OPM_WEBCOMIC_ORIGIN) {
      if (url.pathname === "/robots.txt")
        return new Response("User-Agent: *\nAllow: /\nAllow: /read/\nDisallow: /api/\n", {
          status: 200,
        });
      if (url.pathname === "/sitemap.xml")
        return new Response(sitemap(), {
          status: 200,
          headers: { "content-type": "application/xml" },
        });
      if (url.pathname === "/read/126")
        return new Response(pageHtml(126, ["c126page1", "c126page2"]), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      if (url.pathname === "/read/160")
        return new Response(pageHtml(160, ["c160page1", "c160page2"]), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      throw Error("UNEXPECTED_OPM " + url.href);
    }
    if (url.origin === OPM_IMAGE_ORIGIN) {
      if (url.pathname === "/robots.txt")
        return new Response("# no access rules\n", { status: 200 });
      if (url.pathname === "/image")
        return new Response(new Uint8Array(PNG_BYTES), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      throw Error("UNEXPECTED_IMAGE " + url.href);
    }
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
  return { http, requests };
}

type RootedQbit = QBittorrent & { downloads: Map<string, number> };

function rootedQbit(
  rawByPath: Map<string, Buffer>,
  files: string[],
  rootName: string,
  hash: string,
): RootedQbit {
  const downloads = new Map<string, number>();
  let torrent:
    | {
        state: string;
        name: string;
        hash: string;
        files: Array<{
          name: string;
          index: number;
          size: number;
          priority: number;
          progress: number;
        }>;
      }
    | undefined;
  const qb = {
    managed: async () => {
      if (!torrent) throw Error("TORRENT_MISSING");
      return {
        t: { state: torrent.state, hash: torrent.hash, name: torrent.name },
        files: structuredClone(torrent.files),
      };
    },
    stage: async (_storage: Storage, magnet: string) => {
      const stagedHash = magnet.match(/btih:([a-f0-9]{40})/)?.[1];
      if (stagedHash !== hash) throw Error("UNKNOWN_PACK");
      torrent = {
        state: "stoppedUP",
        name: rootName,
        hash,
        files: files.map((name, index) => ({
          name,
          index,
          size: rawByPath.get(name)?.length ?? 128,
          priority: 0,
          progress: 0,
        })),
      };
    },
    start: async (_storage: Storage, _hash: string, wanted: number[]) => {
      if (!torrent) throw Error("TORRENT_MISSING");
      torrent.state = "downloading";
      for (const file of torrent.files) {
        file.priority = wanted.includes(file.index) ? 1 : 0;
        if (wanted.includes(file.index)) {
          file.progress = 1;
          downloads.set(file.name, (downloads.get(file.name) ?? 0) + 1);
        }
      }
    },
    stop: async (_storage: Storage, _hash: string) => {
      if (!torrent) throw Error("TORRENT_MISSING");
      if (!torrent.files.some((file) => file.priority === 1 && file.progress === 1))
        throw Error("STOP_BEFORE_COMPLETE");
      torrent.state = "stoppedUP";
    },
    downloads,
  } as unknown as RootedQbit;
  return qb;
}

test("OPM webcomic request delivers Nyaa 1-125 pack files and anwinsharon 126/160 CBZs without duplicates", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  const base = await realpath(await mkdtemp(join(tmpdir(), "mm-opm-")));
  let pipeline: Pipeline | undefined;
  try {
    const title: Title = {
      id: "manga:opm-webcomic-test",
      name: "One Punch Man (Original WebComic)",
      year: 2009,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 161, finished: false, source: "test" },
    };
    const request = crypto.randomUUID();
    const units = [1, 44, 45, 100, 125, 126, 160, 161];
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [request, title.id, units],
      );
      await db.query(
        "insert into assets(title,season,unit,state) select $1,1,u,'needs_source' from unnest($2::int[]) u",
        [title.id, units],
      );
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'searching',now(),now()+interval '1 day',0,1,false,'')",
        [request],
      );
      await db.query(
        "insert into manga_intents(actor,title,season,scope,chapter,status,request,updated) values('local',$1,1,'series',null,'confirmed',$2,now())",
        [title.id, request],
      );
    });
    for (const dir of [
      "Downloads/Complete",
      "Downloads/Incomplete",
      "Processing",
      "Quarantine",
      "Library/Manga",
      "Library/Comics",
    ])
      await mkdir(join(base, ...dir.split("/")), { recursive: true });
    await mkdir(join(base, "Downloads", "Incomplete", ROOT), { recursive: true });
    const storage = new Storage(base);
    storage.verify = async () => ({ free: 200 * 2 ** 30, total: 300 * 2 ** 30 });
    (storage as unknown as { move: (source: string, target: string) => Promise<void> }).move =
      rename;
    const rawByPath = new Map<string, Buffer>();
    for (const unit of [1, 44, 45, 100, 125]) {
      const bytes = await generateBook(
        { ...title, id: "demo-manga", generated: true },
        unit,
      );
      const leaf =
        "Chapter " + String(unit).padStart(3, "0") + ".cbz";
      const path = join(base, "Downloads", "Incomplete", ROOT, leaf);
      await writeFile(path, bytes);
      rawByPath.set(ROOT + "/" + leaf, bytes);
    }
    const qbitFiles = [
      "Chapter 001.cbz",
      "Chapter 044.cbz",
      "Chapter 044_5.cbz",
      "Chapter 045.cbz",
      "Chapter 092_5.cbz",
      "Chapter 100.cbz",
      "Chapter 125.cbz",
    ].map((leaf) => ROOT + "/" + leaf);
    const qbit = rootedQbit(rawByPath, qbitFiles, ROOT, HASH);
    const mock = mockHttp();
    const discovery = new Discovery(state, mock.http);
    const acquisition = new Acquisition(state, storage, qbit, mock.http);
    const engine = new Searches(state, acquisition, discovery);
    pipeline = new Pipeline(state, { verify: async () => "READY" } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;

    await engine.run(request);
    const discovered = (
      await state.pool.query(
        "select key,release->>'provider' provider,release->>'ref' ref from discoveries where request=$1 order by key",
        [request],
      )
    ).rows as { key: string; provider: string; ref: string }[];
    const nyaaRows = discovered.filter((row) => row.provider === "nyaa");
    const opmRows = discovered.filter((row) => row.provider === OPM_WEBCOMIC_SOURCE);
    assert.equal(nyaaRows.length, 1);
    assert.equal(nyaaRows[0].ref, "/view/1237904");
    assert.deepEqual(
      opmRows.map((row) => row.ref).sort(),
      ["/read/126", "/read/160"],
    );
    assert.equal(
      discovered.some((row) => row.ref === "/read/161" || row.ref === "/read/165"),
      false,
    );

    for (const row of discovered) {
      assert.match(
        await state.tx((db: PoolClient) =>
          control(db, "local", "/approve " + request + " " + row.key),
        ),
        /Approved/i,
      );
    }
    assert.match(
      await state.tx((db: PoolClient) => control(db, "local", "/acquire " + request)),
      /enabled/i,
    );

    const expectedAvailable = [1, 44, 45, 100, 125, 126, 160];
    for (let round = 0; round < 80; round++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const bound = (
        await state.pool.query(
          "select a.id from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and s.state='bound' and a.state<>'available' order by a.unit",
          [title.id],
        )
      ).rows as { id: string }[];
      for (const asset of bound) await pipeline.process(asset.id);
      const available = (
        await state.pool.query(
          "select unit from assets where title=$1 and state='available' order by unit",
          [title.id],
        )
      ).rows as { unit: number }[];
      if (available.length === expectedAvailable.length) break;
    }
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);

    const assets = (
      await state.pool.query(
        "select unit,state,filename from assets where title=$1 order by unit",
        [title.id],
      )
    ).rows as { unit: number; state: string; filename: string | null }[];
    if (assets.some((asset) => asset.unit <= 160 && asset.state !== "available")) {
      const steps = (
        await state.pool.query(
          "select a.unit,s.state,s.error,s.key from assets a left join acquisition_steps s on s.asset=a.id where a.title=$1 order by a.unit",
          [title.id],
        )
      ).rows;
      const logs = (
        await state.pool.query(
          "select code,detail from search_log where request=$1 order by id desc limit 30",
          [request],
        )
      ).rows;
      const search = (
        await state.pool.query("select phase,summary,enabled,attempt from searches where request=$1", [
          request,
        ])
      ).rows[0];
      const disc = (
        await state.pool.query(
          "select release->>'provider' provider,release->>'ref' ref,accepted,rejected,decision->>'outcome' outcome from discoveries where request=$1 order by ref",
          [request],
        )
      ).rows;
      throw Error(
        "OPM_DIAG " +
          JSON.stringify({ steps, logs, search, disc, requests: mock.requests.length }).slice(0, 4000),
      );
    }
    assert.deepEqual(
      assets.map((asset) => [asset.unit, asset.state]),
      [
        [1, "available"],
        [44, "available"],
        [45, "available"],
        [100, "available"],
        [125, "available"],
        [126, "available"],
        [160, "available"],
        [161, "needs_source"],
      ],
    );
    const sources = (
      await state.pool.query(
        "select a.unit,s.source_name,s.hash from assets a join sources s on s.asset=a.id where a.title=$1 order by a.unit",
        [title.id],
      )
    ).rows as { unit: number; source_name: string; hash: string }[];
    assert.equal(sources.length, expectedAvailable.length);
    assert.equal(new Set(sources.map((row) => row.unit)).size, expectedAvailable.length);

    const chapter126 = assets.find((asset) => asset.unit === 126);
    assert.ok(chapter126?.filename);
    const published = await readFile(chapter126.filename);
    const inspected = await inspectBook(published);
    assert.equal(inspected.info.Series, title.name);
    assert.equal(inspected.info.Number, 126);
    assert.equal(inspected.info.Year, 2009);
    assert.equal(inspected.info.LanguageISO, "en");
    assert.equal(inspected.pages, 2);
    const chapter125 = assets.find((asset) => asset.unit === 125);
    assert.ok(chapter125?.filename);
    const inspected125 = await inspectBook(await readFile(chapter125.filename));
    assert.equal(inspected125.info.Number, 125);
    assert.equal(inspected125.info.Series, title.name);

    const summary = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.match(summary.summary, /161|Uncovered/);
    assert.equal(
      mock.requests.some((url) => url === OPM_WEBCOMIC_ORIGIN + "/read/161"),
      false,
    );
    assert.equal(
      mock.requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/robots.txt").length,
      1,
    );
    assert.equal(
      mock.requests.filter((url) => url === OPM_IMAGE_ORIGIN + "/robots.txt").length,
      1,
    );
    assert.equal(
      mock.requests.filter((url) => url === OPM_WEBCOMIC_ORIGIN + "/sitemap.xml").length,
      1,
    );
  } finally {
    await pipeline?.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("OPM pack skips unsupported image files per unit, continues, and honors owner retry", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  const base = await realpath(await mkdtemp(join(tmpdir(), "mm-opm-skip-")));
  let pipeline: Pipeline | undefined;
  try {
    const title: Title = {
      id: "manga:opm-webcomic-skip",
      name: "One Punch Man (Original WebComic)",
      year: 2009,
      kind: "manga",
      aliases: [],
      finished: true,
    };
    const request = crypto.randomUUID();
    const units = [44, 45, 46, 89, 100, 125, 126, 160];
    const goodUnits = [44, 46, 89, 125, 126, 160];
    const badUnits = [45, 100];
    const packHash = "d".repeat(40);
    const packLeaves = [
      "Chapter 044.cbz",
      "Chapter 045.cbz",
      "Chapter 046.cbz",
      "Chapter 089.cbz",
      "Chapter 100.cbz",
      "Chapter 125.cbz",
    ];
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [request, title.id, units],
      );
      await db.query(
        "insert into assets(title,season,unit,state) select $1,1,u,'needs_source' from unnest($2::int[]) u",
        [title.id, units],
      );
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'searching',now(),now()+interval '1 day',0,1,false,'')",
        [request],
      );
    });
    for (const dir of [
      "Downloads/Complete",
      "Downloads/Incomplete",
      "Processing",
      "Quarantine",
      "Library/Manga",
      "Library/Comics",
    ])
      await mkdir(join(base, ...dir.split("/")), { recursive: true });
    await mkdir(join(base, "Downloads", "Incomplete", ROOT), { recursive: true });
    const storage = new Storage(base);
    storage.verify = async () => ({ free: 200 * 2 ** 30, total: 300 * 2 ** 30 });
    (storage as unknown as { move: (source: string, target: string) => Promise<void> }).move =
      rename;
    const rawByPath = new Map<string, Buffer>();
    for (const unit of [44, 46, 89, 125]) {
      const bytes = await generateBook(
        { ...title, id: "demo-manga", generated: true },
        unit,
      );
      const leaf = "Chapter " + String(unit).padStart(3, "0") + ".cbz";
      await writeFile(join(base, "Downloads", "Incomplete", ROOT, leaf), bytes);
      rawByPath.set(ROOT + "/" + leaf, bytes);
    }
    for (const unit of badUnits) {
      const gifEntry = "Chapter " + String(unit).padStart(3, "0") + "/" + unit + "x04.gif";
      const bytes = badChapterCbz(title, unit, gifEntry);
      const leaf = "Chapter " + String(unit).padStart(3, "0") + ".cbz";
      await writeFile(join(base, "Downloads", "Incomplete", ROOT, leaf), bytes);
      rawByPath.set(ROOT + "/" + leaf, bytes);
    }
    const qbitFiles = packLeaves.map((leaf) => ROOT + "/" + leaf);
    const qbit = rootedQbit(rawByPath, qbitFiles, ROOT, packHash);
    const rssBody =
      "<rss><channel><title>Nyaa - Home</title><item><title>" +
      xml(BATCH_NAME) +
      "</title><guid isPermaLink=\"true\">https://nyaa.si/view/1237904</guid>" +
      '<link>https://nyaa.si/download/1237904.torrent</link><nyaa:infoHash>' +
      packHash +
      "</nyaa:infoHash><nyaa:categoryId>3_1</nyaa:categoryId>" +
      "<nyaa:category>Literature - English-translated</nyaa:category>" +
      "<nyaa:size>417.8 MiB</nyaa:size><nyaa:seeders>4</nyaa:seeders></item></channel></rss>";
    const detail =
      '<div><b>Submitter:</b><a href="/user/Pajeet">Pajeet</a></div>' +
      '<div class="torrent-file-list panel-body"><ul><li><a href="" class="folder">' +
      xml(ROOT) +
      "</a><ul>" +
      packLeaves.map((leaf) => "<li>" + xml(leaf) + " (1.0 MiB)</li>").join("") +
      "</ul></li></ul></div>";
    const sitemapBody =
      '<?xml version="1.0" encoding="UTF-8"?><urlset>' +
      [100, 125, 126, 160]
        .map(
          (chapter) =>
            "<url><loc>" + OPM_WEBCOMIC_ORIGIN + "/read/" + chapter + "</loc></url>",
        )
        .join("") +
      "</urlset>";
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin === "https://nyaa.si") {
        if (url.pathname === "/view/1237904")
          return new Response(detail, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        if (url.pathname === "/" && url.searchParams.get("page") === "rss")
          return new Response(rssBody, {
            status: 200,
            headers: { "content-type": "application/rss+xml" },
          });
        if (url.pathname === "/")
          return new Response("<html><body>No results</body></html>", { status: 200 });
        throw Error("UNEXPECTED_NYAA " + url.href);
      }
      if (url.origin === OPM_WEBCOMIC_ORIGIN) {
        if (url.pathname === "/robots.txt")
          return new Response("User-Agent: *\nAllow: /\nAllow: /read/\n", { status: 200 });
        if (url.pathname === "/sitemap.xml") return new Response(sitemapBody, { status: 200 });
        if (url.pathname === "/read/126")
          return new Response(pageHtml(126, ["skip126p1"]), { status: 200 });
        if (url.pathname === "/read/160")
          return new Response(pageHtml(160, ["skip160p1"]), { status: 200 });
        throw Error("UNEXPECTED_OPM " + url.href);
      }
      if (url.origin === OPM_IMAGE_ORIGIN) {
        if (url.pathname === "/robots.txt")
          return new Response("# no access rules\n", { status: 200 });
        if (url.pathname === "/image")
          return new Response(new Uint8Array(PNG_BYTES), { status: 200 });
        throw Error("UNEXPECTED_IMAGE " + url.href);
      }
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const discovery = new Discovery(state, http);
    const acquisition = new Acquisition(state, storage, qbit, http);
    const engine = new Searches(state, acquisition, discovery);
    pipeline = new Pipeline(state, { verify: async () => "READY" } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;

    await engine.run(request);
    const discovered = (
      await state.pool.query(
        "select key,release->>'provider' provider,release->>'ref' ref from discoveries where request=$1 order by key",
        [request],
      )
    ).rows as { key: string; provider: string; ref: string }[];
    const nyaaDiscovery = discovered.find((row) => row.provider === "nyaa");
    assert.ok(nyaaDiscovery);
    const opmDiscovered = discovered
      .filter((row) => row.provider === OPM_WEBCOMIC_SOURCE)
      .map((row) => row.ref)
      .sort();
    assert.deepEqual(opmDiscovered, ["/read/126", "/read/160"]);
    for (const row of discovered) {
      assert.match(
        await state.tx((db: PoolClient) =>
          control(db, "local", "/approve " + request + " " + row.key),
        ),
        /Approved/i,
      );
    }
    assert.match(
      await state.tx((db: PoolClient) => control(db, "local", "/acquire " + request)),
      /enabled/i,
    );

    const runRounds = async (max: number, until: () => Promise<boolean>) => {
      for (let round = 0; round < max; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
        const bound = (
          await state.pool.query(
            "select a.id from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and s.state='bound' and a.state<>'available' order by a.unit",
            [title.id],
          )
        ).rows as { id: string }[];
        for (const asset of bound) await pipeline!.process(asset.id);
        if (await until()) return;
      }
    };
    const goodAvailable = async () =>
      (
        await state.pool.query(
          "select count(*)::int n from assets where title=$1 and state='available' and unit=any($2::int[])",
          [title.id, goodUnits],
        )
      ).rows[0].n === goodUnits.length;
    const badMarked = async () =>
      (
        await state.pool.query(
          "select count(*)::int n from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and a.unit=any($2::int[]) and a.state='needs_source' and a.last_error='UNSUPPORTED_IMAGE_PAGE' and s.state='failed' and s.error='UNSUPPORTED_IMAGE_PAGE'",
          [title.id, badUnits],
        )
      ).rows[0].n === badUnits.length;
    await runRounds(80, async () => (await goodAvailable()) && (await badMarked()));

    const assets = (
      await state.pool.query(
        "select unit,state,last_error from assets where title=$1 order by unit",
        [title.id],
      )
    ).rows as { unit: number; state: string; last_error: string | null }[];
    assert.deepEqual(
      assets.map((asset) => [asset.unit, asset.state, asset.last_error]),
      [
        [44, "available", null],
        [45, "needs_source", "UNSUPPORTED_IMAGE_PAGE"],
        [46, "available", null],
        [89, "available", null],
        [100, "needs_source", "UNSUPPORTED_IMAGE_PAGE"],
        [125, "available", null],
        [126, "available", null],
        [160, "available", null],
      ],
    );
    const steps = (
      await state.pool.query(
        "select a.unit,s.state,s.error,s.key from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and a.unit=any($2::int[]) order by a.unit",
        [title.id, badUnits],
      )
    ).rows as { unit: number; state: string; error: string; key: string }[];
    assert.deepEqual(
      steps.map((step) => [step.unit, step.state, step.error, step.key]),
      [
        [45, "failed", "UNSUPPORTED_IMAGE_PAGE", nyaaDiscovery.key],
        [100, "failed", "UNSUPPORTED_IMAGE_PAGE", nyaaDiscovery.key],
      ],
    );
    const discoveries = (
      await state.pool.query(
        "select release->>'provider' provider,release->>'ref' ref,accepted,rejected from discoveries where request=$1 order by ref",
        [request],
      )
    ).rows as { provider: string; ref: string; accepted: boolean; rejected: boolean }[];
    assert.equal(discoveries.some((row) => row.rejected), false);
    assert.ok(discoveries.every((row) => row.accepted));
    assert.equal(discoveries.find((row) => row.provider === "nyaa")?.ref, "/view/1237904");
    const rejections = (
      await state.pool.query("select count(*)::int n from content_rejections where request=$1", [
        request,
      ])
    ).rows[0].n as number;
    assert.equal(rejections, 0);
    const logs = (
      await state.pool.query(
        "select detail from search_log where request=$1 and code='UNSUPPORTED_IMAGE_PAGE' order by id",
        [request],
      )
    ).rows as { detail: string }[];
    assert.equal(logs.length, 2);
    assert.match(logs[0].detail, /Unit #45/);
    assert.match(logs[0].detail, /rule=unsupported-image-page/);
    assert.match(logs[0].detail, /entry=Chapter 045\/45x04\.gif/);
    assert.match(logs[0].detail, /file=Chapter 045\.cbz/);
    assert.match(logs[0].detail, /remaining pack files continue/);
    assert.match(logs[1].detail, /Unit #100/);
    assert.match(logs[1].detail, /file=Chapter 100\.cbz/);
    const resultsText = await state.tx((db: PoolClient) =>
      control(db, "local", "/results " + request.slice(0, 8)),
    );
    assert.match(resultsText, /UNSUPPORTED_IMAGE_PAGE/);
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const search = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.equal(search.phase, "review");
    assert.match(search.summary, /Unsupported image page/i);
    assert.match(search.summary, /45/);
    assert.match(search.summary, /100/);
    for (const leaf of packLeaves) {
      assert.equal(qbit.downloads.get(ROOT + "/" + leaf), 1, leaf);
    }
    for (let extra = 0; extra < 3; extra++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
    }
    for (const leaf of packLeaves) {
      assert.equal(qbit.downloads.get(ROOT + "/" + leaf), 1, leaf);
    }

    assert.match(
      await state.tx((db: PoolClient) =>
        control(db, "local", "/retry " + request.slice(0, 8)),
      ),
      /Search queued again/i,
    );
    const resetSteps = (
      await state.pool.query(
        "select s.state,s.error,a.last_error from acquisition_steps s join assets a on a.id=s.asset where s.request=$1 and a.unit=any($2::int[]) order by a.unit",
        [request, badUnits],
      )
    ).rows as { state: string; error: string | null; last_error: string | null }[];
    assert.deepEqual(
      resetSteps.map((step) => [step.state, step.error, step.last_error]),
      [
        ["failed", null, null],
        ["failed", null, null],
      ],
    );
    // Reattempt directly from the accepted pack without a fresh Nyaa discovery pass.
    await state.pool.query("update searches set phase='transferring',due=now() where request=$1", [
      request,
    ]);
    await runRounds(40, async () => {
      const counts = badUnits.map((unit) => {
        const leaf = "Chapter " + String(unit).padStart(3, "0") + ".cbz";
        return qbit.downloads.get(ROOT + "/" + leaf) ?? 0;
      });
      return counts.every((count) => count === 2) && (await badMarked());
    });
    for (let extra = 0; extra < 3; extra++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
    }
    for (const unit of badUnits) {
      const leaf = "Chapter " + String(unit).padStart(3, "0") + ".cbz";
      const diag = {
        downloads: [...qbit.downloads],
        steps: (
          await state.pool.query(
            "select a.unit,s.state,s.error,a.state asset_state,a.last_error from assets a left join acquisition_steps s on s.asset=a.id where a.title=$1 order by a.unit",
            [title.id],
          )
        ).rows,
        search: (
          await state.pool.query("select phase,summary,attempt,revision,enabled from searches where request=$1", [
            request,
          ])
        ).rows[0],
        logs: (
          await state.pool.query("select code,detail from search_log where request=$1 order by id desc limit 8", [
            request,
          ])
        ).rows,
      };
      assert.equal(qbit.downloads.get(ROOT + "/" + leaf), 2, JSON.stringify(diag).slice(0, 3000));
    }
    for (const unit of [44, 46, 89, 125]) {
      const leaf = "Chapter " + String(unit).padStart(3, "0") + ".cbz";
      assert.equal(qbit.downloads.get(ROOT + "/" + leaf), 1, leaf);
    }
    assert.equal(await badMarked(), true);
    const history = await state.tx((db: PoolClient) =>
      control(db, "local", "/history " + request.slice(0, 8)),
    );
    assert.match(history, /UNSUPPORTED_IMAGE_PAGE/);
    assert.match(history, /remaining pack files continue/i);
    assert.equal(
      (
        await state.pool.query("select count(*)::int n from content_rejections where request=$1", [
          request,
        ])
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from discoveries where request=$1 and rejected",
          [request],
        )
      ).rows[0].n,
      0,
    );
  } finally {
    await pipeline?.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("OPM transfer honors provider pause before a second asset and maps timeout/temporary failures", async () => {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  const base = await realpath(await mkdtemp(join(tmpdir(), "mm-opm-pause-")));
  try {
    const title: Title = {
      id: "manga:opm-webcomic-pause",
      name: "One Punch Man (Original WebComic)",
      year: 2009,
      kind: "manga",
      aliases: [],
      finished: true,
    };
    const request = crypto.randomUUID();
    const units = [126, 160, 130, 131];
    const assets = new Map<number, { asset: string; key: string }>();
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [request, title.id, units],
      );
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'transferring',now(),now()+interval '1 day',1,1,true,'')",
        [request],
      );
      for (const unit of units) {
        const asset = (
          await db.query(
            "insert into assets(title,season,unit,state) values($1,1,$2,'needs_source') returning id",
            [title.id, unit],
          )
        ).rows[0].id as string;
        const key = "opm-" + unit;
        await db.query(
          "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3::jsonb,$4::jsonb,1,true)",
          [
            request,
            key,
            JSON.stringify({
              provider: OPM_WEBCOMIC_SOURCE,
              ref: "/read/" + unit,
              name: opmChapterReleaseName(unit),
              language: "en",
              issuer: "anwinsharon",
            }),
            JSON.stringify({ outcome: "review", units: [unit], reasons: [] }),
          ],
        );
        await db.query(
          "insert into acquisition_steps(asset,request,key,state,revision) values($1,$2,$3,'planned',1)",
          [asset, request, key],
        );
        assets.set(unit, { asset, key });
      }
    });
    for (const dir of ["Downloads/Complete", "Downloads/Incomplete", "Processing", "Quarantine"])
      await mkdir(join(base, ...dir.split("/")), { recursive: true });
    const storage = new Storage(base);
    storage.verify = async () => ({ free: 200 * 2 ** 30, total: 300 * 2 ** 30 });
    (storage as unknown as { move: (source: string, target: string) => Promise<void> }).move =
      rename;
    const requests: string[] = [];
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.origin === OPM_WEBCOMIC_ORIGIN && url.pathname === "/robots.txt")
        return new Response("User-Agent: *\nAllow: /\nAllow: /read/\n", { status: 200 });
      if (url.origin === OPM_IMAGE_ORIGIN && url.pathname === "/robots.txt")
        return new Response("# no access rules\n", { status: 200 });
      if (url.pathname === "/read/126")
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "3600" },
        });
      if (url.pathname === "/read/130")
        throw Object.assign(new Error("headers timeout"), { name: "TimeoutError" });
      if (url.pathname === "/read/131") throw new TypeError("fetch failed");
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const acquisition = new Acquisition(state, storage, {} as never, http);
    const jobFor = (unit: number): Job => {
      const target = { data: title, season: 1, units: [unit] };
      const release = {
        provider: OPM_WEBCOMIC_SOURCE,
        ref: "/read/" + unit,
        name: opmChapterReleaseName(unit),
        language: "en",
        issuer: "anwinsharon",
      };
      const offer = bookOffer(target, release, {
        outcome: "review",
        units: [unit],
        reasons: [],
      });
      assert.ok(offer);
      const entry = assets.get(unit);
      assert.ok(entry);
      return {
        request,
        actor: "local",
        asset: entry.asset,
        revision: 1,
        key: entry.key,
        rule: offer.plan,
        started: new Date(),
        progress: 0,
        state: "planned",
        error: null,
      };
    };

    assert.equal(await acquisition.transfer(jobFor(126), async () => true), "pending");
    const paused = (
      await state.pool.query(
        "select extract(epoch from paused_until-now())::int seconds,last_error from discovery_health where provider=$1",
        [OPM_WEBCOMIC_SOURCE],
      )
    ).rows[0] as { seconds: number; last_error: string };
    assert.ok(paused.seconds > 3000);
    assert.equal(paused.last_error, "RATE_LIMIT");
    const after126 = requests.length;
    assert.equal(requests.some((url) => url.endsWith("/read/126")), true);

    assert.equal(await acquisition.transfer(jobFor(160), async () => true), "pending");
    assert.equal(requests.length, after126);
    assert.equal(requests.some((url) => url.endsWith("/read/160")), false);
    const step160 = (
      await state.pool.query(
        "select failures,error,changed>now() future from acquisition_steps where asset=$1",
        [assets.get(160)?.asset],
      )
    ).rows[0] as { failures: number; error: string; future: boolean };
    assert.equal(step160.error, "COOLDOWN");
    assert.equal(step160.failures, 1);
    assert.equal(step160.future, true);

    await state.pool.query("update discovery_health set paused_until=null where provider=$1", [
      OPM_WEBCOMIC_SOURCE,
    ]);
    const before130 = requests.length;
    assert.equal(await acquisition.transfer(jobFor(130), async () => true), "pending");
    const step130 = (
      await state.pool.query(
        "select failures,error,changed>now() future from acquisition_steps where asset=$1",
        [assets.get(130)?.asset],
      )
    ).rows[0] as { failures: number; error: string; future: boolean };
    assert.equal(step130.error, "PROVIDER_TIMEOUT");
    assert.equal(step130.failures, 1);
    assert.equal(step130.future, true);
    assert.deepEqual(
      requests.slice(before130).map((url) => new URL(url).pathname),
      ["/read/130"],
    );

    await state.pool.query("update discovery_health set paused_until=null where provider=$1", [
      OPM_WEBCOMIC_SOURCE,
    ]);
    assert.equal(await acquisition.transfer(jobFor(131), async () => true), "pending");
    const step131 = (
      await state.pool.query(
        "select failures,error,changed>now() future from acquisition_steps where asset=$1",
        [assets.get(131)?.asset],
      )
    ).rows[0] as { failures: number; error: string; future: boolean };
    assert.equal(step131.error, "PROVIDER_TEMPORARY");
    assert.equal(step131.failures, 1);
    assert.equal(step131.future, true);
  } finally {
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
  }
});
