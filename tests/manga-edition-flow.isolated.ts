import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { packBook } from "../packages/core/books";
import timersPromises = require("node:timers/promises");
import test from "node:test";
import type { PoolClient } from "pg";
import { Acquisition } from "../packages/core/acquire";
import { bookOffer, isBookPlan } from "../packages/core/book-acquisition";
import { wrongLanguage } from "../packages/core/book-feed-match";
import { normalizeBook } from "../packages/core/book-normalize";
import { decide, type Hit } from "../packages/core/selection";
import { bookPath, generateBook, inspectBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { MANGA_EDITION_ASSET_BASE, mangaEditionAssetUnit } from "../packages/core/manga";
import { Releases } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { digest, State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import type { Library } from "../packages/core/komga";
import type { QBittorrent } from "../packages/core/transfer";
import { Pipeline } from "../packages/core/worker";

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function nyaaFeed(
  items: Array<{ id: number; title: string; hash: string; seeds: number }>,
) {
  return (
    "<rss><channel><title>Nyaa - Home</title>" +
    items
      .map(
        (item) =>
          `<item><title>${xml(item.title)}</title>` +
          `<guid isPermaLink="true">https://nyaa.si/view/${item.id}</guid>` +
          `<link>https://nyaa.si/download/${item.id}.torrent</link>` +
          `<nyaa:infoHash>${item.hash}</nyaa:infoHash>` +
          `<nyaa:categoryId>3_1</nyaa:categoryId>` +
          `<nyaa:size>10.0 MiB</nyaa:size><nyaa:seeders>${item.seeds}</nyaa:seeders>` +
          `</item>`,
      )
      .join("") +
    "</channel></rss>"
  );
}
function detailHtml(files: string[]) {
  return (
    '<div class="torrent-file-list"><ul>' +
    files.map((file) => `<li>${xml(file)}</li>`).join("") +
    "</ul></div>"
  );
}

type EditionHit = {
  id: number;
  title: string;
  hash: string;
  seeds: number;
  files: string[];
};

function fakeNyaaHttp(title: string, rows: EditionHit[]) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
      const q = url.searchParams.get("q") ?? "";
      return new Response(q === title ? nyaaFeed(rows) : nyaaFeed([]), { status: 200 });
    }
    if (url.pathname === "/") {
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    const id = Number(url.pathname.match(/^\/view\/(\d+)$/)?.[1]);
    const row = rows.find((entry) => entry.id === id);
    if (!row) return new Response("missing", { status: 404 });
    return new Response(detailHtml(row.files), { status: 200 });
  }) as typeof fetch;
}

function fakeQbit(
  rawByFile: Map<string, Buffer>,
  options: { failStartHash?: string; sizes?: Map<string, number> } = {},
) {
  const torrents = new Map<
    string,
    {
      state: string;
      name: string;
      files: Array<{
        name: string;
        index: number;
        size: number;
        priority: number;
        progress: number;
      }>;
    }
  >();
  const starts: string[] = [];
  const stages: string[] = [];
  const downloads: string[] = [];
  const reusedFiles: string[] = [];
  let forgets = 0;
  const qb = {
    managed: async (_storage: Storage, hash: string) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      return {
        t: { state: torrent.state, hash, name: torrent.name },
        files: structuredClone(torrent.files),
      };
    },
    stage: async (_storage: Storage, magnet: string) => {
      const hash = magnet.match(/btih:([a-f0-9]{40})/)?.[1] as string;
      const pack = packs.get(hash);
      if (!pack) throw Error("UNKNOWN_PACK");
      stages.push(hash);
      torrents.set(hash, {
        state: "stoppedUP",
        name: pack.title,
        files: pack.files.map((name, index) => ({
          name,
          index,
          size: options.sizes?.get(name) ?? rawByFile.get(name)?.length ?? 100,
          priority: 0,
          progress: 0,
        })),
      });
    },
    start: async (storage: Storage, hash: string, wanted: number[]) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      if (options.failStartHash === hash) throw Error("TORRENT_INVALID");
      starts.push(hash);
      const dir = await storage.dir(["Downloads", "Incomplete"]);
      for (const file of torrent.files) {
        file.priority = wanted.includes(file.index) ? 1 : 0;
        if (!wanted.includes(file.index)) continue;
        file.progress = 1;
        const raw = rawByFile.get(file.name);
        const parts = file.name.split("/");
        const path = join(dir, ...parts);
        const current = await readFile(path).catch(() => null);
        if (raw && raw.length > 0) {
          if (current && current.equals(raw)) {
            reusedFiles.push(file.name);
          } else {
            downloads.push(file.name);
            if (parts.length > 1)
              await mkdir(join(dir, ...parts.slice(0, -1)), { recursive: true });
            await writeFile(path, raw);
          }
        } else if (current) {
          reusedFiles.push(file.name);
        }
      }
      torrent.state = "downloading";
    },
    stop: async (_storage: Storage, hash: string) => {
      const torrent = torrents.get(hash);
      if (!torrent) throw Error("TORRENT_MISSING");
      torrent.state = "stoppedUP";
    },
    forget: async (_storage: Storage, hash: string) => {
      forgets++;
      torrents.delete(hash);
    },
  } as unknown as QBittorrent;
  const packs = new Map<string, { title: string; files: string[] }>();
  return {
    qb,
    starts,
    stages,
    downloads,
    reusedFiles,
    packs,
    setState(hash: string, state: string) {
      const torrent = torrents.get(hash);
      if (torrent) torrent.state = state;
    },
    ready(
      hash: string,
      title: string,
      files: string[],
      sizes?: Map<string, number>,
    ) {
      torrents.set(hash, {
        state: "downloading",
        name: title,
        files: files.map((name, index) => ({
          name,
          index,
          size: sizes?.get(name) ?? rawByFile.get(name)?.length ?? 100,
          priority: 1,
          progress: 1,
        })),
      });
    },
    drop(hash: string) {
      torrents.delete(hash);
    },
    get forgets() { return forgets; },
  };
}

async function tempStorage() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mm-manga-edition-")));
  for (const dir of [
    "Processing",
    join("Downloads", "Complete"),
    join("Downloads", "Incomplete"),
    "Artwork",
    join("Library", "Manga"),
  ])
    await mkdir(join(root, dir), { recursive: true });
  const storage = new Storage(root);
  storage.verify = async () => ({ free: 200 * 2 ** 30, total: 300 * 2 ** 30 });
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
    source,
    target,
  ) => {
    await rename(source, target);
  };
  return { root, storage };
}

async function listFiles(dir: string, suffix: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(path, suffix)));
    else if (entry.name.toLowerCase().endsWith(suffix)) out.push(path);
  }
  return out;
}

async function setupSchema() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  return { parent, schema, state };
}

function makePipeline(state: State, storage: Storage, verified: string[]) {
  const library = {
    verify: async (filename: string, collection: string) => {
      const stat = await lstat(filename);
      assert.ok(stat.isFile(), filename);
      assert.equal(collection, "Manga");
      verified.push(filename);
      return "READY";
    },
  } as unknown as Library;
  const pipeline = new Pipeline(state, library);
  (pipeline as unknown as { storage: Storage }).storage = storage;
  return pipeline;
}

async function drive(
  state: State,
  engine: Searches,
  pipeline: Pipeline,
  request: string,
  titleId: string,
  options: { process?: boolean; max?: number; until?: (state: State) => Promise<boolean> } = {},
) {
  for (let index = 0; index < (options.max ?? 25); index++) {
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    if (options.process) {
      const queued = await state.pool.query(
        "select id from assets where title=$1 and state='queued' order by unit",
        [titleId],
      );
      for (const row of queued.rows as { id: string }[]) await pipeline.process(row.id);
    }
    if (options.until && (await options.until(state))) return;
    const phase = (
      await state.pool.query("select phase from searches where request=$1", [request])
    ).rows[0]?.phase;
    if (phase === "complete") return;
  }
  if (options.until) throw Error("DRIVE_TIMEOUT");
}

async function enable(state: State, request: string) {
  assert.match(
    await control(state.pool as unknown as PoolClient, "local", `/acquire ${request}`),
    /enabled/i,
  );
}

async function createRequest(state: State, title: Title) {
  await state.tx((db) => state.put(db, title));
  const requests = new Requests(state);
  const ask = (message: string) => requests.handle("local", crypto.randomUUID(), message);
  const offer = await ask("Download " + title.name);
  assert.match(offer.text, new RegExp("#1.*" + (title.publication?.through ?? title.released)));
  const request = (await ask("yes")).request as string;
  assert.ok(request);
  return request;
}

const MANGA_FIXTURE_PAGES = 40;

async function volumeFiles(title: Title, count: number) {
  const rawByFile = new Map<string, Buffer>();
  const files: string[] = [];
  const chapterStarts = [1, 10, 21, 31, 43, 55];
  const firstVolumes = [1, 2, 4, 6, 7, 9];
  const secondVolumes = [2, 4, 5, 7, 9, 10];
  const page = await sharp({
    create: {
      width: 120,
      height: 180,
      channels: 3,
      background: { r: 40, g: 50, b: 80 },
    },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  for (let volume = 1; volume <= count; volume++) {
    const number = String(volume).padStart(2, "0");
    const file = `${title.name} Master Edition v${number} (2016) (Digital) (danke-Empire).cbz`;
    files.push(file);
    const entries: Record<string, Uint8Array> = {};
    const chapterStart = chapterStarts[volume - 1] ?? (volume - 1) * 10 + 1;
    const first = firstVolumes[volume - 1] ?? Math.min(volume, 10);
    const second = secondVolumes[volume - 1] ?? Math.min(volume + 1, 10);
    for (let index = 0; index < MANGA_FIXTURE_PAGES; index++) {
      const chapter =
        index < 20
          ? String(chapterStart).padStart(3, "0")
          : index === 20
            ? String(chapterStart + 1).padStart(3, "0") + "x1"
            : String(chapterStart + 1).padStart(3, "0");
      const original = index < 20 ? first : second;
      entries[
        `${title.name} - c${chapter} (v${String(original).padStart(2, "0")}) - p${String(index).padStart(3, "0")} [Digital-HD] [danke-Empire].jpg`
      ] = page;
    }
    rawByFile.set(file, packBook(entries));
  }
  return { files, rawByFile };
}

async function officialFiles(
  title: Title,
  count: number,
  base = title.name,
  pageBase = title.name,
) {
  const rawByFile = new Map<string, Buffer>();
  const files: string[] = [];
  const page = await sharp({
    create: {
      width: 120,
      height: 180,
      channels: 3,
      background: { r: 40, g: 50, b: 80 },
    },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  for (let volume = 1; volume <= count; volume++) {
    const number = String(volume).padStart(2, "0");
    const file = `${base} - (v${number}) [2005] [Tokyopop] [case-DCP].cbz`;
    files.push(file);
    const entries: Record<string, Uint8Array> = {};
    if (volume <= 8) {
      const folder = `${pageBase} v${number} (2005) (case-DCP)/`;
      for (let index = 0; index < 100; index++)
        entries[
          `${folder}${pageBase} ${number}x${String(index).padStart(2, "0")} p${String(index).padStart(3, "0")} (case-DCP).jpg`
        ] = page;
    } else {
      const first = volume === 9 ? 51 : 58;
      const last = volume === 9 ? 57 : 65;
      const folder = `${pageBase} v${number} c${first}-${last} [Omanga]/`;
      for (let index = 0; index < MANGA_FIXTURE_PAGES; index++) {
        const chapter = index % 2 === 0 ? first : first + 1;
        entries[
          `${folder}${pageBase} v${number} ${index === 0 ? "" : `c${chapter} `}- ${String(index + 1).padStart(3, "0")}.jpg`
        ] = page;
      }
    }
    rawByFile.set(file, packBook(entries));
  }
  return { files, rawByFile };
}

test("BLAME!-style finished manga selects Master Edition, imports six volumes, completes, survives restart and redelivery", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state: initial } = await setupSchema();
  const { root, storage } = await tempStorage();
  let state = initial;
  let verified: string[] = [];
  let pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "mangabaka:12030",
      name: "BLAME!",
      year: 1997,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 66,
      volumeCount: 10,
      publication: { through: 66, finished: true, source: "mangabaka" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const masterFiles = await volumeFiles(title, 6);
    const official = await officialFiles(title, 10, "Blame", "Blame!");
    const tokyopopRaw = official.rawByFile;
    const tokyopopFiles = official.files;
    const rawByFile = new Map([...masterFiles.rawByFile, ...tokyopopRaw]);
    const masterHash = "a".repeat(40);
    const tokyopopHash = "b".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 987156,
        title: "BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
        hash: masterHash,
        seeds: 197,
        files: masterFiles.files,
      },
      {
        id: 927156,
        title: "BLAME! (Tokyopop ver.) [Full]",
        hash: tokyopopHash,
        seeds: 23,
        files: tokyopopFiles,
      },
      {
        id: 111,
        title: "BLAME! Master Edition Vol.01-03 (fixed black)",
        hash: "c".repeat(40),
        seeds: 4,
        files: masterFiles.files.slice(0, 3),
      },
      {
        id: 112,
        title: "BLAME! Academy and So On (2017) (Digital) (danke-Empire)",
        hash: "d".repeat(40),
        seeds: 37,
        files: ["BLAME! Academy and So On v01 (2017) (Digital) (danke-Empire).cbz"],
      },
      {
        id: 113,
        title: "BLAME! c001-066 (2005) (Digital) (Group)",
        hash: "1".repeat(40),
        seeds: 60,
        files: Array.from(
          { length: 66 },
          (_, index) =>
            `BLAME! c${String(index + 1).padStart(3, "0")}.cbz (10.0 MiB)`,
        ),
      },
      {
        id: 114,
        title: "BLAME! Master Edition (2016-2017) (Spanish)",
        hash: "2".repeat(40),
        seeds: 500,
        files: masterFiles.files,
      },
    ];
    const qbit = fakeQbit(rawByFile);
    qbit.packs.set(masterHash, {
      title: rows[0].title,
      files: masterFiles.files,
    });
    qbit.packs.set(tokyopopHash, { title: rows[1].title, files: tokyopopFiles });
    qbit.packs.set("c".repeat(40), {
      title: rows[2].title,
      files: masterFiles.files.slice(0, 3),
    });
    qbit.packs.set("d".repeat(40), { title: rows[3].title, files: rows[3].files });
    const http = fakeNyaaHttp("BLAME!", rows);
    const request = await createRequest(state, title);
    // Live-shaped row: never-enabled search at attempt 1 after a spent
    // GetComics day, 13 waiting comic lookups and only 5 Nyaa queries used.
    await state.pool.query(
      "update searches set enabled=false,attempt=1,phase='review',due=now()+interval '1 hour',expires=now()+interval '30 days',summary='Limited search: daily GetComics search limit reached.' where request=$1",
      [request],
    );
    for (let index = 0; index < 13; index++) {
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',0,now(),now()+interval '30 days')",
        ["Waiting Comic " + index, "waitingcomic" + index, "waiting-" + index],
      );
    }
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values('getcomics',current_date,90) on conflict(provider,day) do update set used=90",
    );
    await state.pool.query(
      "insert into discovery_shared_budget(provider,day,used) values('nyaa',current_date,5) on conflict(provider,day) do update set used=5",
    );
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
      /Search queued again/,
    );
    const queued = (
      await state.pool.query("select enabled,phase,attempt from searches where request=$1", [request])
    ).rows[0] as { enabled: boolean; phase: string; attempt: number };
    assert.equal(queued.enabled, false);
    assert.equal(queued.phase, "searching");
    assert.equal(queued.attempt, 1);
    let engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    await drive(state, engine, pipeline, request, title.id, {
      max: 15,
      until: async (s) =>
        Number(
          (
            await s.pool.query(
              "select count(*)::int n from assets where title=$1 and unit>=$2 and state='queued'",
              [title.id, MANGA_EDITION_ASSET_BASE],
            )
          ).rows[0].n,
        ) === 6,
    });
    const masterDiscovery = (
      await state.pool.query(
        "select key,accepted,rejected,decision from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, masterHash],
      )
    ).rows[0] as { key: string; accepted: boolean; rejected: boolean; decision: Record<string, unknown> };
    assert.ok(masterDiscovery);
    assert.equal(masterDiscovery.rejected, false);
    assert.equal(masterDiscovery.accepted, true);
    assert.match(
      String((masterDiscovery.decision.wholeEdition as { note?: string } | undefined)?.note ?? ""),
      /complete by edition/i,
    );
    const tokyopopDiscovery = (
      await state.pool.query(
        "select accepted from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, tokyopopHash],
      )
    ).rows[0] as { accepted: boolean } | undefined;
    assert.notEqual(tokyopopDiscovery?.accepted, true);
    assert.deepEqual(qbit.starts, [masterHash]);
    const auto = await state.pool.query(
      "select detail from search_log where request=$1 and code='AUTO_APPROVED'",
      [request],
    );
    assert.equal(auto.rowCount, 1);
    assert.match(auto.rows[0].detail, /complete manga edition/i);

    const volumeAssets = (
      await state.pool.query(
        "select id,unit,state,filename from assets where title=$1 and unit>=$2 order by unit",
        [title.id, MANGA_EDITION_ASSET_BASE],
      )
    ).rows as { id: string; unit: number; state: string; filename: string | null }[];
    assert.equal(volumeAssets.length, 6);
    assert.equal(volumeAssets[0].unit, mangaEditionAssetUnit(masterHash, 1));
    // Process three volumes, restart everything, then finish the rest.
    for (const asset of volumeAssets.slice(0, 3)) await pipeline.process(asset.id);
    await pipeline.close();
    await state.close();
    state = new State(schema);
    verified = [];
    pipeline = makePipeline(state, storage, verified);
    engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    for (const asset of volumeAssets.slice(3, 5)) await pipeline.process(asset.id);
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const halfway = (
      await state.pool.query("select phase from searches where request=$1", [request])
    ).rows[0] as { phase: string };
    assert.notEqual(halfway.phase, "complete");
    const chapterSix = (
      await state.pool.query(
        "select state,covered_by from assets where title=$1 and season=1 and unit=6",
        [title.id],
      )
    ).rows[0] as { state: string; covered_by: string | null };
    assert.equal(chapterSix.state, "needs_source");
    assert.equal(chapterSix.covered_by, null);
    assert.equal(qbit.starts.length, 1);
    await pipeline.process(volumeAssets[5].id);
    await drive(state, engine, pipeline, request, title.id, { max: 8 });
    const finished = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.equal(finished.phase, "complete");
    assert.match(finished.summary, /Library verified/);
    const chapterAssets = (
      await state.pool.query(
        "select unit,state,covered_by,filename from assets where title=$1 and season=1 and unit between 1 and 66 order by unit",
        [title.id],
      )
    ).rows as { unit: number; state: string; covered_by: string | null; filename: string | null }[];
    assert.equal(chapterAssets.length, 66);
    assert.ok(chapterAssets.every((asset) => asset.state === "available"));
    assert.ok(chapterAssets.every((asset) => asset.covered_by === volumeAssets[0].id));
    const collection = await new Requests(state).handle("local", crypto.randomUUID(), "/collection BLAME!");
    assert.match(collection.text, /collection complete/);
    assert.match(collection.text, /Desired 1-66 · installed 1-66 · pending none · missing none/);
    const finalVolumes = (
      await state.pool.query(
        "select id,unit,state,filename from assets where title=$1 and unit>=$2 order by unit",
        [title.id, MANGA_EDITION_ASSET_BASE],
      )
    ).rows as { id: string; unit: number; state: string; filename: string | null }[];
    assert.ok(finalVolumes.every((asset) => asset.state === "available"));
    assert.ok(chapterAssets.every((asset) => asset.filename === finalVolumes[0].filename));
    assert.equal(new Set(finalVolumes.map((asset) => asset.filename)).size, 6);
    const cbz = await listFiles(root, ".cbz");
    assert.equal(cbz.length, 6);
    assert.ok(cbz.every((file) => file.includes(join("Library", "Manga"))));
    const completeDir = join(root, "Downloads", "Complete");
    assert.deepEqual(await readdir(completeDir), []);
    const numbers: number[] = [];
    for (const file of cbz.sort()) {
      const { info } = await inspectBook(await readFile(file), { mangaVolume: true });
      assert.equal(info.Series, "BLAME!");
      assert.equal(info.Year, 1997);
      assert.equal(info.LanguageISO, "en");
      numbers.push(Number(info.Number));
    }
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6]);
    assert.equal(verified.length, 3);
    const logBefore = Number(
      (await state.pool.query("select count(*)::int n from search_log where request=$1", [request]))
        .rows[0].n,
    );
    const startsBefore = qbit.starts.length;
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    await engine.run(request);
    await pipeline.deliver();
    await pipeline.deliver();
    assert.equal(qbit.starts.length, startsBefore);
    assert.equal(
      Number(
        (await state.pool.query("select count(*)::int n from search_log where request=$1", [request]))
          .rows[0].n,
      ),
      logBefore,
    );
    assert.equal((await listFiles(root, ".cbz")).length, 6);
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int n from assets where title=$1 and unit between 1 and 66",
            [title.id],
          )
        ).rows[0].n,
      ),
      66,
    );
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("isolated Nyaa volume listing maps, approves and progresses missing chapters with local verified editions", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:volume-map-ledger",
      name: "Volume Map Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 4,
      publication: { through: 4, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    assert.equal(
      await new Releases(state).importFeed([
        {
          title: title.id,
          editions: [
            {
              id: "local-v1",
              format: "volume",
              volume: 1,
              language: "en",
              quality: 80,
              start: 1,
              end: 2,
              released: "2024-01-01",
            },
            {
              id: "local-v2",
              format: "volume",
              volume: 2,
              language: "en",
              quality: 80,
              start: 3,
              end: 4,
              released: "2024-02-01",
            },
          ],
        },
      ]),
      1,
    );
    const generated = await volumeFiles(title, 2);
    const hash = "a".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 8001,
        title: "Volume Map Ledger v01-v02 (2020) (Digital) (Oak)",
        hash,
        seeds: 40,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Volume Map Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const row = (
      await state.pool.query(
        "select key,decision,accepted from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, hash],
      )
    ).rows[0] as
      | {
          key: string;
          accepted: boolean;
          decision: {
            planFiles?: Array<{
              kind: string;
              number: number;
              editionId: string;
              editionFirst: number;
              editionLast: number;
              coverage: number[];
            }>;
          };
        }
      | undefined;
    assert.ok(row);
    assert.equal(row.accepted, false);
    assert.equal(
      (await state.pool.query("select phase from searches where request=$1", [request]))
        .rows[0].phase,
      "review",
    );
    assert.deepEqual(
      row.decision.planFiles?.map((entry) => [
        entry.kind,
        entry.number,
        entry.editionId,
        entry.editionFirst,
        entry.editionLast,
        entry.coverage,
      ]),
      [
        ["volume", 1, "local-v1", 1, 2, [1, 2]],
        ["volume", 2, "local-v2", 3, 4, [3, 4]],
      ],
    );
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int n from acquisition_steps where request=$1",
            [request],
          )
        ).rows[0].n,
      ),
      0,
    );
    assert.match(
      await control(
        state.pool as unknown as PoolClient,
        "local",
        `/approve ${request} ${row.key}`,
      ),
      /^Approved /,
    );
    await drive(state, engine, pipeline, request, title.id, {
      process: true,
      max: 15,
      until: async (s) =>
        Number(
          (
            await s.pool.query(
              "select count(*)::int n from assets where title=$1 and state='available'",
              [title.id],
            )
          ).rows[0].n,
        ) === 4,
    });
    const assets = (
      await state.pool.query(
        "select id,unit,state,covered_by from assets where title=$1 order by unit",
        [title.id],
      )
    ).rows as { id: string; unit: number; state: string; covered_by: string | null }[];
    assert.deepEqual(
      assets.map((asset) => [asset.unit, asset.state]),
      [
        [1, "available"],
        [2, "available"],
        [3, "available"],
        [4, "available"],
      ],
    );
    assert.equal(assets[1].covered_by, assets[0].id);
    assert.equal(assets[3].covered_by, assets[2].id);
    const sources = (
      await state.pool.query(
        "select a.unit,src.volume_number,src.edition_id from assets a join sources src on src.asset=a.id where a.title=$1 order by a.unit",
        [title.id],
      )
    ).rows;
    assert.deepEqual(
      sources.map((entry) => [Number(entry.unit), Number(entry.volume_number), String(entry.edition_id)]),
      [
        [1, 1, "local-v1"],
        [3, 2, "local-v2"],
      ],
    );
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("cut-off plain title page is followed by one seeder-sorted HTML query and still searches missing chapters", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:monster-cutoff",
      name: "Monster",
      year: 1994,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 10,
      publication: { through: 10, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const requestId = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
      [requestId, title.id, Array.from({ length: 10 }, (_, index) => index + 1)],
    );
    await state.pool.query("insert into searches(request) values($1)", [requestId]);
    const requests: string[] = [];
    const rssRows = Array.from({ length: 75 }, (_, index) => ({
      id: 7000 + index,
      title: `Monster Side Story ${index + 1} (2020) (Digital) (Oak)`,
      hash: (index + 1).toString(16).padStart(40, "0"),
      seeds: index,
    }));
    const sortedRow = {
      id: 7999,
      title: "Monster Master Edition (2019-2020) (Digital) (Oak)",
      hash: "f".repeat(40),
      seeds: 197,
    };
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.origin !== "https://nyaa.si" || url.pathname !== "/")
        throw Error("UNEXPECTED_HTTP " + url.href);
      const q = url.searchParams.get("q");
      if (q !== "Monster") {
        if (url.searchParams.get("page") === "rss")
          return new Response(nyaaFeed([]), { status: 200 });
        return new Response("<html><body>No results</body></html>", { status: 200 });
      }
      if (url.searchParams.get("page") === "rss")
        return new Response(nyaaFeed(rssRows), { status: 200 });
      assert.equal(url.searchParams.get("s"), "seeders");
      assert.equal(url.searchParams.get("o"), "desc");
      assert.equal(url.searchParams.get("p"), null);
      return new Response(
        `<html><body><table>${`<tr><td><a href="/view/7999" title="${xml(sortedRow.title)}">${xml(sortedRow.title)}</a></td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td><td>${sortedRow.seeds}</td><td>0</td><td>2020</td></tr>`}</table></body></html>`,
        { status: 200 },
      );
    }) as typeof fetch;
    const discovery = new Discovery(state, http);
    const result = await discovery.collect(
      requestId,
      {
        data: title,
        season: 1,
        units: Array.from({ length: 10 }, (_, index) => index + 1),
        mangaCollection: true,
      },
      async () => true,
    );
    const listings = requests.map((href) => new URL(href));
    assert.equal(listings[0].searchParams.get("q"), "Monster");
    assert.equal(listings[0].searchParams.get("page"), "rss");
    assert.equal(listings[1].searchParams.get("q"), "Monster");
    assert.equal(listings[1].searchParams.get("page"), null);
    assert.equal(listings[1].searchParams.get("s"), "seeders");
    assert.equal(listings[1].searchParams.get("o"), "desc");
    assert.ok(
      !listings.some(
        (url) =>
          url.searchParams.get("q") === "Monster" &&
          url.searchParams.get("p") !== null,
      ),
    );
    assert.ok(
      listings.some((url) => url.searchParams.get("q") === "Monster 1"),
      "missing chapters are still searched by title + number after a cut-off title page",
    );
    assert.equal(
      result.hits.filter((hit) => hit.provider === "nyaa" && hit.ref.startsWith("/view/70")).length,
      75,
    );
    assert.ok(result.hits.some((hit) => hit.ref === "/view/7999"));
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("cut-off title page skips covered chapters and rotates remaining title+number searches over passes", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:rotation-ledger",
      name: "Rotation Ledger",
      year: 2024,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const requestId = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
      [requestId, title.id, Array.from({ length: 12 }, (_, index) => index + 1)],
    );
    await state.pool.query("insert into searches(request) values($1)", [requestId]);
    const requests: string[] = [];
    const feedRows = Array.from({ length: 75 }, (_, index) => ({
      id: 8100 + index,
      title:
        index === 0
          ? "Rotation Ledger 001-006 (2024) (Digital) (Oak)"
          : `Unrelated Series ${index} (2024) (Digital) (Oak)`,
      hash: (index + 1).toString(16).padStart(40, "0"),
      seeds: index === 0 ? 20 : 1,
    }));
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.href);
      if (url.origin !== "https://nyaa.si" || url.pathname !== "/")
        throw Error("UNEXPECTED_HTTP " + url.href);
      if (url.searchParams.get("q") === "Rotation Ledger" && url.searchParams.get("page") === "rss")
        return new Response(nyaaFeed(feedRows), { status: 200 });
      if (url.searchParams.get("page") === "rss")
        return new Response(nyaaFeed([]), { status: 200 });
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch;
    const discovery = new Discovery(state, http);
    const target = {
      data: title,
      season: 1,
      units: Array.from({ length: 12 }, (_, index) => index + 1),
      mangaCollection: true,
    };
    await discovery.collect(requestId, { ...target, attempt: 0 }, async () => true);
    const firstQueries = requests
      .map((href) => new URL(href))
      .filter((url) => url.searchParams.get("q")?.startsWith("Rotation Ledger"))
      .map((url) => url.searchParams.get("q") ?? "");
    assert.ok(firstQueries.includes("Rotation Ledger"));
    assert.ok(
      !firstQueries.some((q) => /^Rotation Ledger \d+$/.test(q)),
      "covered chapters 1-6 must not be searched by title + number",
    );
    requests.length = 0;
    await discovery.collect(requestId, { ...target, attempt: 1 }, async () => true);
    const secondQueries = requests
      .map((href) => new URL(href))
      .filter((url) => url.searchParams.get("q")?.startsWith("Rotation Ledger"))
      .map((url) => url.searchParams.get("q") ?? "");
    assert.ok(secondQueries.includes("Rotation Ledger 7"), secondQueries.join(", "));
    assert.ok(secondQueries.includes("Rotation Ledger 12"), secondQueries.join(", "));
    assert.ok(!secondQueries.includes("Rotation Ledger 1"));
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("weekly packs are searched only for recent missing chapters of running series or after unknown-recency searches fail", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  try {
    const run = async (
      name: string,
      units: number[],
      publication: Title["publication"],
      titleRows: Array<{ id: number; title: string; hash: string; seeds: number }>,
    ) => {
      const title: Title = {
        id: "manga:" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name,
        year: 2026,
        kind: "manga",
        aliases: [],
        finished: false,
        ...(publication ? { publication } : {}),
      };
      await state.tx((db) => state.put(db, title));
      const requestId = crypto.randomUUID();
      await state.pool.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [requestId, title.id, units],
      );
      await state.pool.query("insert into searches(request) values($1)", [requestId]);
      const queries: string[] = [];
      const http = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/") queries.push(url.searchParams.get("q") ?? "");
        if (url.origin !== "https://nyaa.si" || url.pathname !== "/")
          throw Error("UNEXPECTED_HTTP " + url.href);
        if (url.searchParams.get("page") === "rss" && url.searchParams.get("q") === name)
          return new Response(nyaaFeed(titleRows), { status: 200 });
        if (url.searchParams.get("page") === "rss")
          return new Response(nyaaFeed([]), { status: 200 });
        return new Response("<html><body>No results</body></html>", { status: 200 });
      }) as typeof fetch;
      await state.pool.query("delete from acquisition_budget");
      await state.pool.query("delete from discovery_shared_budget");
      await state.pool.query("delete from discovery_clock");
      await state.pool.query("delete from search_cache");
      const collected = await new Discovery(state, http).collect(
        requestId,
        { data: title, season: 1, units, attempt: 0 },
        async () => true,
      );
      await state.pool.query("update searches set phase='complete' where request=$1", [requestId]);
      void collected;
      return queries;
    };
    const weekly = (queries: string[]) =>
      queries.some((q) => /Weekly Viz|MangaPlus|ShonenJump/.test(q));
    const oldQueries = await run(
      "Old Weekly Ledger",
      [50],
      { through: 100, finished: false, source: "test" },
      [],
    );
    assert.equal(weekly(oldQueries), false, "old missing chapter must not search weekly packs");
    const recentQueries = await run(
      "Recent Weekly Ledger",
      [99],
      { through: 100, finished: false, source: "test" },
      [],
    );
    assert.equal(weekly(recentQueries), true, "recent missing chapter should search weekly packs");
    const unknownQueries = await run("Unknown Weekly Ledger", [50], undefined, []);
    assert.equal(
      weekly(unknownQueries),
      true,
      "unknown recency searches weekly packs after title and number found nothing",
    );
    const coveredQueries = await run("Covered Weekly Ledger", [50], undefined, [
      {
        id: 8200,
        title: "Covered Weekly Ledger 50 (2026) (Digital) (Oak)",
        hash: "a".repeat(40),
        seeds: 20,
      },
    ]);
    assert.equal(
      weekly(coveredQueries),
      false,
      "chapter already covered by title search must not trigger weekly packs",
    );
    assert.ok(!coveredQueries.includes("Covered Weekly Ledger 50"));
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("whole edition resumes after a crash after volume 3 of 6 even when qBittorrent reports missing originals", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state: initial } = await setupSchema();
  const { root, storage } = await tempStorage();
  let state = initial;
  let verified: string[] = [];
  let pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:crash-ledger",
      name: "Crash Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "6".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 601,
        title: "Crash Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Crash Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    let engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalPublish = storage.publish.bind(storage);
    let completePublishes = 0;
    storage.publish = async (parts: string[], name: string, bytes: Buffer) => {
      if (parts[0] === "Downloads" && parts[1] === "Complete" && name.endsWith(".cbz")) {
        completePublishes++;
        if (completePublishes >= 4) throw Error("PROVIDER_TIMEOUT");
      }
      return originalPublish(parts, name, bytes);
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const bound = Number(
        (
          await state.pool.query(
            "select count(*)::int n from assets where title=$1 and unit>=$2 and state in ('queued','running','published','available')",
            [title.id, MANGA_EDITION_ASSET_BASE],
          )
        ).rows[0].n,
      );
      const step = (
        await state.pool.query(
          "select error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { error: string | null } | undefined;
      if (bound === 3 && step?.error === "PROVIDER_TIMEOUT") break;
    }
    const boundBeforeCrash = (
      await state.pool.query(
        "select unit,state from assets where title=$1 and unit>=$2 order by unit",
        [title.id, MANGA_EDITION_ASSET_BASE],
      )
    ).rows as { unit: number; state: string }[];
    assert.deepEqual(
      boundBeforeCrash.slice(0, 3).map((asset) => asset.state),
      ["queued", "queued", "queued"],
    );
    assert.ok(boundBeforeCrash.slice(3).every((asset) => asset.state === "needs_source"));
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    assert.equal((await readdir(join(root, "Downloads", "Complete"))).length, 3);
    await pipeline.close();
    await state.close();
    state = new State(schema);
    verified = [];
    pipeline = makePipeline(state, storage, verified);
    storage.publish = originalPublish;
    qbit.setState(hash, "missingFiles");
    const downloadsBeforeResume = qbit.downloads.length;
    await state.pool.query(
      "update acquisition_steps set failures=0,error=null,changed=now(),state='downloading' where request=$1",
      [request],
    );
    engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    await drive(state, engine, pipeline, request, title.id, { process: true, max: 25 });
    const finished = (
      await state.pool.query("select phase from searches where request=$1", [request])
    ).rows[0] as { phase: string };
    assert.equal(finished.phase, "complete");
    assert.equal(
      qbit.downloads.length,
      downloadsBeforeResume,
      "resume re-adds the torrent to verify existing files without re-downloading them",
    );
    assert.equal(qbit.starts.length, 2);
    const cbz = (await listFiles(root, ".cbz")).filter((file) =>
      file.includes(join("Library", "Manga")),
    );
    assert.equal(cbz.length, 6);
    assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
    assert.deepEqual(await readdir(join(root, "Downloads", "Incomplete")), []);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("whole edition rejects a damaged volume 5 before binding any volume and tries the next edition", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:damaged-ledger",
      name: "Damaged Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const rawByFile = new Map(generated.rawByFile);
    rawByFile.set(generated.files[4], Buffer.from("this is not a cbz archive"));
    const official = await officialFiles(title, 2);
    const tokyopopFiles = official.files;
    for (const [file, raw] of official.rawByFile) rawByFile.set(file, raw);
    const masterHash = "1".repeat(40);
    const tokyopopHash = "2".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 603,
        title: "Damaged Ledger Master Edition (2020-2021) (Digital) (Oak)",
        hash: masterHash,
        seeds: 200,
        files: generated.files,
      },
      {
        id: 604,
        title: "Damaged Ledger (Tokyopop ver.) [Full]",
        hash: tokyopopHash,
        seeds: 20,
        files: tokyopopFiles,
      },
    ];
    const qbit = fakeQbit(rawByFile);
    qbit.packs.set(masterHash, { title: rows[0].title, files: generated.files });
    qbit.packs.set(tokyopopHash, { title: rows[1].title, files: tokyopopFiles });
    const http = fakeNyaaHttp("Damaged Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    await drive(state, engine, pipeline, request, title.id, { process: true, max: 30 });
    const finished = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.equal(finished.phase, "complete", finished.summary);
    const accepted = (
      await state.pool.query(
        "select release->>'infoHash' as hash from discoveries where request=$1 and accepted and not rejected",
        [request],
      )
    ).rows as { hash: string }[];
    assert.ok(accepted.some((row) => row.hash === tokyopopHash));
    assert.ok(!accepted.some((row) => row.hash === masterHash));
    const masterDiscovery = (
      await state.pool.query(
        "select rejected from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, masterHash],
      )
    ).rows[0] as { rejected: boolean } | undefined;
    assert.equal(masterDiscovery?.rejected, true);
    assert.equal(qbit.starts.at(-1), tokyopopHash);
    const masterVolumes = (
      await state.pool.query(
        "select state,filename from assets where title=$1 and unit between $2 and $3 order by unit",
        [
          title.id,
          mangaEditionAssetUnit(masterHash, 1),
          mangaEditionAssetUnit(masterHash, 6),
        ],
      )
    ).rows as { state: string; filename: string | null }[];
    assert.equal(masterVolumes.length, 6);
    assert.ok(
      masterVolumes.every(
        (asset) =>
          !["queued", "running", "published", "available"].includes(asset.state) &&
          asset.filename === null,
      ),
      "a damaged later volume must not bind any volume of the edition",
    );
    const cbz = (await listFiles(root, ".cbz")).filter((file) =>
      file.includes(join("Library", "Manga")),
    );
    assert.equal(cbz.length, 2);
    assert.ok(cbz.every((file) => file.includes("v000")));
    assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("retry reuses whole edition files already on disk and cleans failed and quarantine copies", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:retry-ledger",
      name: "Retry Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "7".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 701,
        title: "Retry Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Retry Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalPublish = storage.publish.bind(storage);
    let failComplete = true;
    storage.publish = async (parts: string[], name: string, bytes: Buffer) => {
      if (failComplete && parts[0] === "Downloads" && parts[1] === "Complete") {
        failComplete = false;
        throw Error("BAD_METADATA");
      }
      return originalPublish(parts, name, bytes);
    };
    let failed = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.state === "failed" && step.error === "BAD_METADATA") {
        failed = true;
        break;
      }
    }
    assert.ok(failed, "first attempt should fail after downloading the raw files");
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    const firstRaw = generated.rawByFile.get(generated.files[0]) as Buffer;
    const secondRaw = generated.rawByFile.get(generated.files[1]) as Buffer;
    const firstHash = digest(firstRaw);
    const secondHash = digest(secondRaw);
    await originalPublish(["Quarantine"], firstHash + ".blocked", firstRaw);
    await originalPublish(["Quarantine"], secondHash + ".blocked", secondRaw);
    const otherTitle: Title = {
      id: "manga:other-ledger",
      name: "Other Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    const otherRequest = await createRequest(state, otherTitle);
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'QUARANTINE',$2),($3,'QUARANTINE',$4)",
      [otherRequest, firstHash, request, secondHash],
    );
    assert.deepEqual((await readdir(join(root, "Quarantine"))).sort(), [
      firstHash + ".blocked",
      secondHash + ".blocked",
    ].sort());
    storage.publish = originalPublish;
    qbit.drop(hash);
    const downloadsBefore = qbit.downloads.length;
    const stagesBefore = qbit.stages.length;
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
      /Search queued again/,
    );
    await drive(state, engine, pipeline, request, title.id, { process: true, max: 30 });
    const finished = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.equal(finished.phase, "complete", finished.summary);
    assert.equal(qbit.downloads.length, downloadsBefore, "retry must not re-download files");
    assert.ok(qbit.stages.length > stagesBefore, "retry re-adds the torrent to verify files");
    assert.deepEqual(await readdir(join(root, "Downloads", "Incomplete")), []);
    assert.deepEqual(
      await readdir(join(root, "Quarantine")),
      [firstHash + ".blocked"],
      "another request's quarantine file is kept while this request's own copy is cleaned",
    );
    assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
    const library = (await listFiles(root, ".cbz")).filter((file) =>
      file.includes(join("Library", "Manga")),
    );
    assert.equal(library.length, 6, "one normalized copy per volume remains");
    const numbers: number[] = [];
    for (const file of library.sort()) {
      const { info, pages } = await inspectBook(await readFile(file), { mangaVolume: true });
      assert.equal(info.Series, "Retry Ledger");
      assert.equal(info.Year, 2020);
      assert.equal(info.LanguageISO, "en");
      assert.equal(pages, MANGA_FIXTURE_PAGES);
      numbers.push(Number(info.Number));
    }
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6]);
    const chapters = (
      await state.pool.query(
        "select unit,state from assets where title=$1 and unit between 1 and 12 order by unit",
        [title.id],
      )
    ).rows as { unit: number; state: string }[];
    assert.ok(chapters.every((asset) => asset.state === "available"));
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("retry verifies swapped volume content instead of trusting names", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:swap-ledger",
      name: "Swap Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "8".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 801,
        title: "Swap Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Swap Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalPublish = storage.publish.bind(storage);
    let failComplete = true;
    storage.publish = async (parts: string[], name: string, bytes: Buffer) => {
      if (failComplete && parts[0] === "Downloads" && parts[1] === "Complete") {
        failComplete = false;
        throw Error("BAD_METADATA");
      }
      return originalPublish(parts, name, bytes);
    };
    let failed = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.state === "failed" && step.error === "BAD_METADATA") {
        failed = true;
        break;
      }
    }
    assert.ok(failed);
    storage.publish = originalPublish;
    const incomplete = join(root, "Downloads", "Incomplete");
    const firstPath = join(incomplete, generated.files[0]);
    const secondPath = join(incomplete, generated.files[1]);
    const firstBytes = await readFile(firstPath);
    const secondBytes = await readFile(secondPath);
    assert.equal(firstBytes.length, secondBytes.length);
    await writeFile(firstPath, secondBytes);
    await writeFile(secondPath, firstBytes);
    const downloadsBefore = qbit.downloads.length;
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
      /Search queued again/,
    );
    await drive(state, engine, pipeline, request, title.id, { process: true, max: 30 });
    assert.ok(
      qbit.downloads.length > downloadsBefore,
      "qBittorrent verifies pieces and downloads the damaged/swapped files",
    );
    const expected = new Map<number, string>();
    for (let volume = 1; volume <= 6; volume++) {
      const file = generated.files[volume - 1];
      const normalized = await normalizeBook(
        generated.rawByFile.get(file) as Buffer,
        title,
        volume,
        true,
        { collection: true, sourceName: file },
      );
      expected.set(volume, digest(normalized));
    }
    const library = (await listFiles(root, ".cbz")).filter((file) =>
      file.includes(join("Library", "Manga")),
    );
    assert.equal(library.length, 6);
    for (const file of library) {
      const bytes = await readFile(file);
      const { info } = await inspectBook(bytes, { mangaVolume: true });
      assert.equal(digest(bytes), expected.get(Number(info.Number)));
    }
    assert.deepEqual(await readdir(incomplete), []);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("whole edition refuses a junction inside Incomplete and leaves outside files untouched", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const outside = await mkdtemp(join(tmpdir(), "mm-outside-"));
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    await rm(outside, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:junction-ledger",
      name: "Junction Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    const generated = await volumeFiles(title, 6);
    const hash = "9".repeat(40);
    const releaseTitle = "Junction Ledger Master Edition (2020-2021) (Digital) (danke-Empire)";
    for (const file of generated.files)
      await writeFile(join(outside, file), generated.rawByFile.get(file) as Buffer);
    await symlink(outside, join(root, "Downloads", "Incomplete", releaseTitle), "junction");
    const rows: EditionHit[] = [
      { id: 901, title: releaseTitle, hash, seeds: 150, files: generated.files },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    const sizes = new Map<string, number>();
    for (const file of generated.files)
      sizes.set(`${releaseTitle}/${file}`, (generated.rawByFile.get(file) as Buffer).length);
    qbit.ready(
      hash,
      releaseTitle,
      generated.files.map((file) => `${releaseTitle}/${file}`),
      sizes,
    );
    const http = fakeNyaaHttp("Junction Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    let rejected = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const row = (
        await state.pool.query(
          "select rejected from discoveries where request=$1 and release->>'infoHash'=$2",
          [request, hash],
        )
      ).rows[0] as { rejected: boolean } | undefined;
      if (row?.rejected) {
        rejected = true;
        break;
      }
    }
    assert.ok(rejected);
    for (const file of generated.files)
      assert.equal((await lstat(join(outside, file))).size, (generated.rawByFile.get(file) as Buffer).length);
    assert.equal((await listFiles(root, ".cbz")).length, 0);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("crash after store before delete recovers cleanup without re-downloading", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:store-ledger",
      name: "Store Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "a".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 1001,
        title: "Store Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Store Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalForget = qbit.qb.forget.bind(qbit.qb);
    let failForget = true;
    (qbit.qb as unknown as { forget: typeof originalForget }).forget = async (...args) => {
      if (failForget) {
        failForget = false;
        throw Error("PROVIDER_TIMEOUT");
      }
      return originalForget(...args);
    };
    let failed = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.error === "PROVIDER_TIMEOUT") {
        failed = true;
        break;
      }
    }
    assert.ok(failed);
    assert.equal((await readdir(join(root, "Downloads", "Complete"))).length, 6);
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    const originalPublish = storage.publish.bind(storage);
    const firstRaw = generated.rawByFile.get(generated.files[0]) as Buffer;
    const firstHash = digest(firstRaw);
    await originalPublish(["Quarantine"], firstHash + ".blocked", firstRaw);
    await state.pool.query(
      "insert into search_log(request,code,detail) values($1,'QUARANTINE',$2)",
      [request, firstHash],
    );
    (qbit.qb as unknown as { forget: typeof originalForget }).forget = originalForget;
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
      /Search queued again/,
    );
    await drive(state, engine, pipeline, request, title.id, { process: true, max: 30 });
    const finished = (
      await state.pool.query("select phase from searches where request=$1", [request])
    ).rows[0] as { phase: string };
    assert.equal(finished.phase, "complete");
    assert.deepEqual(await readdir(join(root, "Downloads", "Incomplete")), []);
    assert.deepEqual(await readdir(join(root, "Quarantine")), []);
    assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
    const library = (await listFiles(root, ".cbz")).filter((file) =>
      file.includes(join("Library", "Manga")),
    );
    assert.equal(library.length, 6);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("missing library copy keeps recovery files and fails closed", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:missing-ledger",
      name: "Missing Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "b".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 1101,
        title: "Missing Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Missing Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalForget = qbit.qb.forget.bind(qbit.qb);
    let failForget = true;
    (qbit.qb as unknown as { forget: typeof originalForget }).forget = async (...args) => {
      if (failForget) {
        failForget = false;
        throw Error("PROVIDER_TIMEOUT");
      }
      return originalForget(...args);
    };
    for (let attempt = 0; attempt < 20; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.error === "PROVIDER_TIMEOUT") break;
    }
    const complete = join(root, "Downloads", "Complete");
    await rm(complete, { recursive: true, force: true });
    await mkdir(complete, { recursive: true });
    (qbit.qb as unknown as { forget: typeof originalForget }).forget = originalForget;
    await state.pool.query(
      "update acquisition_steps set state='downloading',error=null,failures=0,changed=now() where request=$1",
      [request],
    );
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const failed = (
      await state.pool.query(
        "select state,error from acquisition_steps where request=$1 limit 1",
        [request],
      )
    ).rows[0] as { state: string; error: string | null } | undefined;
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.error, "CHECKSUM");
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    assert.equal(
      (await listFiles(root, ".cbz")).filter((file) =>
        file.includes(join("Library", "Manga")),
      ).length,
      0,
    );
    assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("partial bind preserves recovery raw when a bound stored copy is missing", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:partial-ledger",
      name: "Partial Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 12,
      publication: { through: 12, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const generated = await volumeFiles(title, 6);
    const hash = "c".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 1201,
        title: "Partial Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files: generated.files,
      },
    ];
    const qbit = fakeQbit(generated.rawByFile);
    qbit.packs.set(hash, { title: rows[0].title, files: generated.files });
    const http = fakeNyaaHttp("Partial Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const originalPublish = storage.publish.bind(storage);
    let completePublishes = 0;
    storage.publish = async (parts: string[], name: string, bytes: Buffer) => {
      if (parts[0] === "Downloads" && parts[1] === "Complete" && name.endsWith(".cbz")) {
        completePublishes++;
        if (completePublishes >= 4) throw Error("PROVIDER_TIMEOUT");
      }
      return originalPublish(parts, name, bytes);
    };
    let failed = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.error === "PROVIDER_TIMEOUT") {
        failed = true;
        break;
      }
    }
    assert.ok(failed);
    const partial = (
      await state.pool.query(
        "select unit,state from assets where title=$1 and unit>=$2 order by unit",
        [title.id, MANGA_EDITION_ASSET_BASE],
      )
    ).rows as { unit: number; state: string }[];
    assert.deepEqual(
      partial.slice(0, 3).map((asset) => asset.state),
      ["queued", "queued", "queued"],
    );
    assert.ok(partial.slice(3).every((asset) => asset.state === "needs_source"));
    assert.equal((await readdir(join(root, "Downloads", "Complete"))).length, 3);
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    const volumeOneUnit = mangaEditionAssetUnit(hash, 1);
    const sourceName = (
      await state.pool.query(
        "select s.source_name from sources s join assets a on a.id=s.asset where a.title=$1 and a.unit=$2",
        [title.id, volumeOneUnit],
      )
    ).rows[0] as { source_name: string } | undefined;
    assert.ok(sourceName?.source_name);
    await rm(join(root, "Downloads", "Complete", sourceName.source_name));
    storage.publish = originalPublish;
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request.slice(0, 8)}`),
      /Search queued again/,
    );
    let failedClosed = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const step = (
        await state.pool.query(
          "select state,error from acquisition_steps where request=$1 limit 1",
          [request],
        )
      ).rows[0] as { state: string; error: string | null } | undefined;
      if (step?.state === "failed" && step.error === "CHECKSUM") {
        failedClosed = true;
        break;
      }
    }
    assert.ok(failedClosed);
    assert.equal((await readdir(join(root, "Downloads", "Incomplete"))).length, 6);
    const after = (
      await state.pool.query(
        "select unit,state from assets where title=$1 and unit>=$2 order by unit",
        [title.id, MANGA_EDITION_ASSET_BASE],
      )
    ).rows as { unit: number; state: string }[];
    assert.ok(after.slice(3).every((asset) => asset.state === "needs_source"));
    assert.equal(
      (await listFiles(root, ".cbz")).filter((file) =>
        file.includes(join("Library", "Manga")),
      ).length,
      0,
    );
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

test("whole edition holds one large volume in memory at a time", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage();
  const verified: string[] = [];
  const pipeline = makePipeline(state, storage, verified);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  try {
    const title: Title = {
      id: "manga:memory-ledger",
      name: "Memory Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      status: "finished",
      finished: true,
      released: 6,
      publication: { through: 6, finished: true, source: "test" },
    };
    await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
      recursive: true,
    });
    const page = await sharp(randomBytes(1600 * 2400 * 3), {
      raw: { width: 1600, height: 2400, channels: 3 },
    })
      .jpeg({ quality: 85 })
      .toBuffer();
    const pages = Math.max(MANGA_FIXTURE_PAGES, Math.ceil((100 * 1024 ** 2) / page.length));
    const files: string[] = [];
    const sizes = new Map<string, number>();
    for (let volume = 1; volume <= 6; volume++) {
      const file = `Memory Ledger Master Edition v${String(volume).padStart(2, "0")} (2020) (Digital) (danke-Empire).cbz`;
      const entries: Record<string, Uint8Array> = {};
      for (let index = 0; index < pages; index++)
        entries[String(index + 1).padStart(4, "0") + ".jpg"] = page;
      entries["ComicInfo.xml"] = Buffer.from(
        `<ComicInfo><Series>${title.name}</Series><Number>${volume}</Number><Year>${title.year}</Year><PageCount>${pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
      );
      const data = packBook(entries);
      assert.ok(data.length >= 100 * 1024 ** 2);
      await writeFile(join(root, "Downloads", "Incomplete", file), data);
      sizes.set(file, data.length);
      files.push(file);
    }
    const hash = "a".repeat(40);
    const rows: EditionHit[] = [
      {
        id: 602,
        title: "Memory Ledger Master Edition (2020-2021) (Digital) (danke-Empire)",
        hash,
        seeds: 150,
        files,
      },
    ];
    const qbit = fakeQbit(new Map(), { sizes });
    qbit.packs.set(hash, { title: rows[0].title, files });
    const http = fakeNyaaHttp("Memory Ledger", rows);
    const request = await createRequest(state, title);
    await enable(state, request);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb),
      new Discovery(state, http),
    );
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 5);
    try {
      await drive(state, engine, pipeline, request, title.id, {
        max: 20,
        until: async (s) =>
          Number(
            (
              await s.pool.query(
                "select count(*)::int n from assets where title=$1 and unit>=$2 and state='queued'",
                [title.id, MANGA_EDITION_ASSET_BASE],
              )
            ).rows[0].n,
          ) === 6,
      });
    } finally {
      clearInterval(timer);
    }
    const peakDelta = peak - baseline;
    assert.ok(
      peakDelta < 550 * 1024 ** 2,
      "peak RSS delta " + Math.round(peakDelta / 1024 ** 2) + " MiB exceeded one-volume budget",
    );
  } finally {
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
  }
});

for (const mode of ["gap", "download-dies", "check-fails"] as const) {
  test(`finished manga falls to the next complete edition by itself when the best edition has a ${mode}`, async (t) => {
    const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
    (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
    const { parent, schema, state } = await setupSchema();
    const { root, storage } = await tempStorage();
    const verified: string[] = [];
    const pipeline = makePipeline(state, storage, verified);
    t.after(async () => {
      (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
      await pipeline.close().catch(() => undefined);
      await state.close().catch(() => undefined);
      await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
      await parent.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    });
    try {
      const title: Title = {
        id: "manga:fallback-ledger",
        name: "Fallback Ledger",
        year: 2020,
        kind: "manga",
        aliases: [],
        status: "finished",
        finished: true,
        released: 12,
        publication: { through: 12, finished: true, source: "test" },
      };
      await mkdir(join(root, ...bookPath({ ...title, volumesOnly: true }, 1).parts), {
        recursive: true,
      });
      const rawByFile = new Map<string, Buffer>();
      const masterFiles: string[] = [];
      for (let volume = 1; volume <= 3; volume++) {
        const file = `Fallback Ledger Master Edition v${String(volume).padStart(2, "0")} (2020) (Digital) (Oak).cbz`;
        masterFiles.push(file);
        rawByFile.set(
          file,
          await generateBook({ ...title, id: "demo-manga", generated: true }, volume),
        );
      }
      const official = await officialFiles(title, 2);
      const tokyopopFiles = official.files;
      for (const [file, raw] of official.rawByFile) rawByFile.set(file, raw);
      const masterHash = "e".repeat(40);
      const tokyopopHash = "f".repeat(40);
      const masterDetail =
        mode === "gap" ? masterFiles.filter((file) => !file.includes(" v02 ")) : masterFiles;
      if (mode === "check-fails")
        rawByFile.set(masterFiles[2], Buffer.from("this is not a cbz archive"));
      const rows: EditionHit[] = [
        {
          id: 21,
          title: "Fallback Ledger Master Edition (2020-2021) (Digital) (Oak)",
          hash: masterHash,
          seeds: 200,
          files: masterDetail,
        },
        {
          id: 22,
          title: "Fallback Ledger (Tokyopop ver.) [Full]",
          hash: tokyopopHash,
          seeds: 20,
          files: tokyopopFiles,
        },
      ];
      const qbit = fakeQbit(rawByFile, {
        ...(mode === "download-dies" ? { failStartHash: masterHash } : {}),
      });
      qbit.packs.set(masterHash, { title: rows[0].title, files: masterDetail });
      qbit.packs.set(tokyopopHash, { title: rows[1].title, files: tokyopopFiles });
      const http = fakeNyaaHttp("Fallback Ledger", rows);
      const request = await createRequest(state, title);
      await enable(state, request);
      const engine = new Searches(
        state,
        new Acquisition(state, storage, qbit.qb),
        new Discovery(state, http),
      );
      await drive(state, engine, pipeline, request, title.id, {
        process: true,
        max: 30,
      });
      const finished = (
        await state.pool.query("select phase,summary from searches where request=$1", [request])
      ).rows[0] as { phase: string; summary: string };
      assert.equal(finished.phase, "complete", mode + ": " + finished.summary);
      const accepted = (
        await state.pool.query(
          "select release->>'name' as name,release->>'infoHash' as hash from discoveries where request=$1 and accepted and not rejected order by key",
          [request],
        )
      ).rows as { name: string; hash: string }[];
      assert.ok(
        accepted.some((row) => row.hash === tokyopopHash),
        mode + " did not accept the second complete edition",
      );
      assert.ok(!accepted.some((row) => row.hash === masterHash));
      if (mode !== "gap") {
        const rejected = (
          await state.pool.query(
            "select rejected from discoveries where request=$1 and release->>'infoHash'=$2",
            [request, masterHash],
          )
        ).rows[0] as { rejected: boolean } | undefined;
        assert.equal(rejected?.rejected, true);
      }
      assert.equal(qbit.starts.at(-1), tokyopopHash, mode + " did not start the next edition");
      assert.ok(
        qbit.starts.every((hash) => hash === tokyopopHash || (mode === "check-fails" && hash === masterHash)),
        mode + " started wrong edition",
      );
      const cbz = (await listFiles(root, ".cbz")).filter((file) =>
        file.includes(join("Library", "Manga")),
      );
      assert.equal(cbz.length, 2, mode + " left wrong library files");
      assert.ok(cbz.every((file) => file.includes("v000")));
      const masterVolumes = (
        await state.pool.query(
          "select state,filename from assets where title=$1 and unit>=$2 and filename is not null",
          [title.id, MANGA_EDITION_ASSET_BASE],
        )
      ).rows as { state: string; filename: string }[];
      assert.ok(
        masterVolumes.every((asset) => asset.filename.includes("Tokyopop") || asset.filename.includes("v000")),
      );
      const chapters = (
        await state.pool.query(
          "select unit,state,covered_by from assets where title=$1 and unit between 1 and 12 order by unit",
          [title.id],
        )
      ).rows as { unit: number; state: string; covered_by: string | null }[];
      assert.ok(chapters.every((asset) => asset.state === "available" && asset.covered_by));
      assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
    } finally {
      await pipeline.close().catch(() => undefined);
      await state.close().catch(() => undefined);
    }
  });
}

type AnthologyPack = {
  id: number;
  title: string;
  hash: string;
  seeds: number;
  files: string[];
};

function anthologyHttp(packs: AnthologyPack[]) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
      const q = url.searchParams.get("q") ?? "";
      if (q === "Weekly Viz")
        return new Response(
          nyaaFeed(
            packs.map((pack) => ({
              id: pack.id,
              title: pack.title,
              hash: pack.hash,
              seeds: pack.seeds,
            })),
          ),
          { status: 200 },
        );
      return new Response(nyaaFeed([]), { status: 200 });
    }
    if (url.pathname === "/") return new Response("<html><body>No results</body></html>", { status: 200 });
    const id = Number(url.pathname.match(/^\/view\/(\d+)$/)?.[1]);
    const pack = packs.find((entry) => entry.id === id);
    if (!pack) return new Response("missing", { status: 404 });
    return new Response(detailHtml(pack.files), { status: 200 });
  }) as typeof fetch;
}

async function seedAnthologyRequest(
  state: State,
  title: Title,
  units: number[],
  options: { series?: boolean } = {},
) {
  return await state.tx(async (db) => {
    await state.put(db, title);
    const request = (
      await db.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,$2::int[]) returning id",
        [title.id, units],
      )
    ).rows[0].id as string;
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary) values($1,'searching',now()-interval '1 second',now()+interval '30 days',0,0,now(),'')",
      [request],
    );
    await db.query(
      "insert into assets(title,season,unit,state) select $1,1,n,'needs_source' from unnest($2::int[]) n on conflict do nothing",
      [title.id, units],
    );
    if (options.series !== false)
      await db.query(
        "insert into manga_intents(actor,title,season,scope,chapter,status,request,updated) values('local',$1,1,'series',null,'confirmed',$2,now()) on conflict(actor,title,season) do update set scope='series',chapter=null,status='confirmed',request=$2,updated=now()",
        [title.id, request],
      );
    return request;
  });
}

async function runNow(state: State, engine: Searches, request: string) {
  await state.pool.query("update searches set due=now() where request=$1", [request]);
  await engine.run(request);
}

test("isolated anthology no-candidate pass keeps short retry and later week auto-starts", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const validHash = "b".repeat(40);
  const packs: AnthologyPack[] = [
    {
      id: 9001,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "1".repeat(40),
      seeds: 10,
      files: ["Other Series 121.cbz (7.1 MiB)"],
    },
    {
      id: 9002,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
      hash: "2".repeat(40),
      seeds: 9,
      files: ["Kagurabachi 122.cbz (7.1 MiB)"],
    },
    {
      id: 9003,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 21 2026",
      hash: "3".repeat(40),
      seeds: 8,
      files: ["Other Series 122.cbz (7.1 MiB)"],
    },
    {
      id: 9004,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 22 2026",
      hash: "4".repeat(40),
      seeds: 7,
      files: ["Other Series 123.cbz (7.1 MiB)"],
    },
    {
      id: 9005,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 42 2026",
      hash: validHash,
      seeds: 1,
      files: ["Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  let row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "searching");
  assert.match(row.summary, /Uncovered chapters 121: searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 50 && Number(row.wait) <= 70, "expected ~60s retry, got " + row.wait);
  await runNow(state, engine, request);
  row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "searching");
  assert.match(row.summary, /Uncovered chapters 121: searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 50 && Number(row.wait) <= 70, "expected ~60s retry, got " + row.wait);
  const searchingLogs = (
    await state.pool.query(
      "select count(*)::int as n from search_log where request=$1 and code='SEARCHING'",
      [request],
    )
  ).rows[0] as { n: number };
  assert.equal(searchingLogs.n, 1);
  await runNow(state, engine, request);
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 1);
  await runNow(state, engine, request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  assert.equal(plan.infoHash, validHash);
});

test("isolated single-file anthology pack auto-starts with exact file in series-collection mode", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const hash = "c".repeat(40);
  const packs: AnthologyPack[] = [
    {
      id: 9101,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash,
      seeds: 5,
      files: ["Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  let row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.equal(row.phase, "transferring");
  assert.doesNotMatch(row.summary, /Automatic approval skipped/);
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 1);
  await runNow(state, engine, request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
  assert.equal(plan.infoHash, hash);
  assert.deepEqual(plan.coverage, [121]);
  assert.equal(plan.complete, true);
});

test("isolated scan-group tagged anthology pack file auto-starts in series-collection mode", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:group-tag-anthology",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const hash = "d".repeat(40);
  const packs: AnthologyPack[] = [
    {
      id: 9105,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 23 2026",
      hash,
      seeds: 5,
      files: ["[Rillant] Kagurabachi 121 [English] v2.cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.equal(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 1);
  await runNow(state, engine, request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "[Rillant] Kagurabachi 121 [English] v2.cbz");
  assert.equal(plan.infoHash, hash);
  assert.deepEqual(plan.coverage, [121]);
  assert.equal(plan.complete, true);
});

test("isolated anthology retry is bounded and dedupes unchanged QUERY notes", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const packs: AnthologyPack[] = [
    {
      id: 9201,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "d".repeat(40),
      seeds: 5,
      files: ["Other Series 121.cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  const queryCount = async () =>
    Number(
      (
        await state.pool.query(
          "select count(*)::int as n from search_log where request=$1 and code='QUERY'",
          [request],
        )
      ).rows[0].n,
    );
  await runNow(state, engine, request);
  const firstQueries = await queryCount();
  assert.ok(firstQueries > 0, "first pass records discovery notes");
  for (let pass = 0; pass < 4; pass++) await runNow(state, engine, request);
  const afterFive = await queryCount();
  assert.equal(afterFive, firstQueries, "unchanged QUERY notes must not be journaled again");
  let row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "searching");
  assert.match(row.summary, /Uncovered chapters 121: searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 50 && Number(row.wait) <= 70, "expected ~60s retry, got " + row.wait);
  for (let pass = 0; pass < 9; pass++) await runNow(state, engine, request);
  row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /Retrying daily/);
  assert.ok(Number(row.wait) >= 80000, "bounded retry must fall back to daily wait");
  const retries = Number(
    (
      await state.pool.query(
        "select count(*)::int as n from search_log where request=$1 and code='ANTHOLOGY_RETRY'",
        [request],
      )
    ).rows[0].n,
  );
  assert.ok(retries > 0 && retries <= 12, "rapid retry markers must stay bounded, got " + retries);
  assert.equal(await queryCount(), firstQueries, "QUERY notes stay deduplicated across retries");
  assert.equal(transfers.length, 0);
});

test("isolated ordinary and non-gap manga searches keep daily waiting", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const emptyHttp = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/" && url.searchParams.get("page") === "rss")
      return new Response(nyaaFeed([]), { status: 200 });
    return new Response("<html><body>No results</body></html>", { status: 200 });
  }) as typeof fetch;
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const ordinaryTitle: Title = {
    id: "mangabaka:ordinary-retry",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const ordinary = await seedAnthologyRequest(state, ordinaryTitle, [121], { series: false });
  const ordinaryEngine = new Searches(state, transport, new Discovery(state, emptyHttp), async () => []);
  await runNow(state, ordinaryEngine, ordinary);
  let row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [ordinary],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /No viable match on first full search/);
  assert.doesNotMatch(row.summary, /searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 80000, "ordinary manga keeps daily wait");

  const oldGapTitle: Title = {
    id: "mangabaka:old-gap-retry",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const oldGap = await seedAnthologyRequest(state, oldGapTitle, [5]);
  const oldGapEngine = new Searches(state, transport, new Discovery(state, emptyHttp), async () => []);
  await runNow(state, oldGapEngine, oldGap);
  row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [oldGap],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /No viable match on first full search/);
  assert.doesNotMatch(row.summary, /searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 80000, "gap outside anthology window keeps daily wait");
});

test("isolated anthology provider failure keeps daily waiting instead of 60s retry", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:provider-failure-retry",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const failingHttp = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/" && url.searchParams.get("page") === "rss") {
      if (url.searchParams.get("q") === "Kagurabachi") throw Error("synthetic socket failure");
      return new Response(nyaaFeed([]), { status: 200 });
    }
    return new Response("<html><body>No results</body></html>", { status: 200 });
  }) as typeof fetch;
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, failingHttp), async () => []);
  await runNow(state, engine, request);
  const row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /Limited search/);
  assert.doesNotMatch(row.summary, /searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 80000, "provider failure backs off daily");
  assert.equal(transfers.length, 0);
});

test("isolated RAW (JP)/(JPN) anthology files are rejected and never auto-approved", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:raw-language-retry",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const packs: AnthologyPack[] = [
    {
      id: 9301,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "e".repeat(40),
      seeds: 5,
      files: ["Kagurabachi 121 (2026) (JP).cbz (7.1 MiB)"],
    },
    {
      id: 9302,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
      hash: "f".repeat(40),
      seeds: 4,
      files: ["Kagurabachi 121 (2026) (JPN).cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  assert.doesNotMatch(row.summary, /Automatic approval skipped/);
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, 2);
  assert.equal(transfers.length, 0);
});

test("isolated ordinary chapter gets its own unit query before anthology under fair-share budget", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:fair-share-chapter",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121], { series: false });
  for (let index = 0; index < 9; index++) {
    const pending = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,$2::int[]) returning id",
        [title.id, [121]],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary) values($1,'searching',now()-interval '1 second',now()+interval '30 days',0,0,now(),'')",
      [pending],
    );
  }
  const queries: string[] = [];
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/") queries.push(url.searchParams.get("q") ?? "");
    if (url.pathname === "/" && url.searchParams.get("page") === "rss")
      return new Response(nyaaFeed([]), { status: 200 });
    return new Response("<html><body>No results</body></html>", { status: 200 });
  }) as typeof fetch;
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  const unitIndex = queries.indexOf("Kagurabachi 121");
  assert.ok(
    unitIndex >= 0,
    "unit query must be issued within the fair-share budget; got " + queries.join(","),
  );
  const anthologyIndex = queries.findIndex((q) => /Weekly Viz|MangaPlus|ShonenJump/.test(q));
  assert.ok(
    anthologyIndex === -1 || unitIndex < anthologyIndex,
    "unit query must run before anthology calls; got " + queries.join(","),
  );
});

test("isolated bare JP and RAW anthology files are rejected and never auto-approved", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:bare-language-retry",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const packs: AnthologyPack[] = [
    {
      id: 9401,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "a1".repeat(20),
      seeds: 5,
      files: ["Kagurabachi 121 (2026) JP.cbz (7.1 MiB)"],
    },
    {
      id: 9402,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
      hash: "b2".repeat(20),
      seeds: 4,
      files: ["Kagurabachi 121 (2026) RAW.cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  assert.doesNotMatch(row.summary, /Automatic approval skipped/);
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, 2);
  assert.equal(transfers.length, 0);
});

async function seedPendingNewSearches(state: State, title: Title, count: number) {
  for (let index = 0; index < count; index++) {
    const pending = (
      await state.pool.query(
        "insert into requests(actor,title,season,units) values('local',$1,1,array[121]) returning id",
        [title.id],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into searches(request,phase,due,expires,attempt,revision,changed,summary) values($1,'searching',now()-interval '1 second',now()+interval '30 days',0,0,now(),'')",
      [pending],
    );
  }
}

test("isolated tight fair-share share 4 reaches exact unit query, Weekly Viz listing and detail", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:tight-share-4",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121, 135]);
  await seedPendingNewSearches(state, title, 19);
  const queries: string[] = [];
  const requests: string[] = [];
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/") {
      queries.push(url.searchParams.get("q") ?? "");
      if (url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(
            nyaaFeed([
              {
                id: 9501,
                title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
                hash: "c".repeat(40),
                seeds: 5,
              },
            ]),
            { status: 200 },
          );
        return new Response(nyaaFeed([]), { status: 200 });
      }
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    if (url.pathname === "/view/9501")
      return new Response(
        detailHtml(["Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)"]),
        { status: 200 },
      );
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  assert.ok(queries.includes("Kagurabachi 121"), "unit query within share: " + queries.join(","));
  assert.ok(queries.includes("Weekly Viz"), "Weekly Viz listing within share: " + queries.join(","));
  assert.ok(
    requests.length <= 4,
    "HTTP requests exceeded share 4: " + requests.length + " " + requests.join(" | "),
  );
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 1);
  await runNow(state, engine, request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
});

test("isolated tight fair-share cap 6 reaches exact unit query, Weekly Viz listing and detail", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:tight-share-6",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121, 122, 123, 124, 125, 126, 127]);
  await seedPendingNewSearches(state, title, 14);
  const queries: string[] = [];
  const requests: string[] = [];
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/") {
      queries.push(url.searchParams.get("q") ?? "");
      if (url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(
            nyaaFeed([
              {
                id: 9502,
                title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
                hash: "d".repeat(40),
                seeds: 5,
              },
            ]),
            { status: 200 },
          );
        return new Response(nyaaFeed([]), { status: 200 });
      }
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    if (url.pathname === "/view/9502")
      return new Response(
        detailHtml(["Kagurabachi 121 (2026) (Digital) (Rillant).cbz (7.1 MiB)"]),
        { status: 200 },
      );
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  assert.ok(queries.includes("Kagurabachi 121"), "unit query within share: " + queries.join(","));
  assert.ok(queries.includes("Weekly Viz"), "Weekly Viz listing within share: " + queries.join(","));
  assert.ok(
    requests.length <= 6,
    "HTTP requests exceeded cap 6: " + requests.length + " " + requests.join(" | "),
  );
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 1);
  await runNow(state, engine, request);
  assert.equal(transfers.length, 1);
  const plan = transfers[0].rule;
  assert.ok(isBookPlan(plan));
  assert.equal(plan.unit, 121);
  assert.equal(plan.file, "Kagurabachi 121 (2026) (Digital) (Rillant).cbz");
});

test("isolated underscore and bracket JP_RAW anthology files are rejected", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:underscore-language",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const packs: AnthologyPack[] = [
    {
      id: 9601,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "11".repeat(20),
      seeds: 5,
      files: ["Kagurabachi_121_(2026)_JP_RAW.cbz (7.1 MiB)"],
    },
    {
      id: 9602,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
      hash: "22".repeat(20),
      seeds: 4,
      files: ["Kagurabachi 121 (2026) [JP_RAW].cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, 2);
  assert.equal(transfers.length, 0);
});

test("isolated language gate rejects RAW metadata tokens but keeps Raw Hero title", () => {
  for (const value of [
    "Kagurabachi_121_(2026)_JP_RAW.cbz",
    "Kagurabachi 121 (2026) [JP_RAW].cbz",
    "Raw",
    "(RAW)",
    "[RAW]",
    "Kagurabachi 121 RAW.cbz",
    "Kagurabachi 121 (2026) JP.cbz",
    "Kagurabachi 121 (2026) RAW Rillant.cbz",
    "Kagurabachi 121 (2026) - RAW - Rillant.cbz",
    "Kagurabachi 121 (2026) RAW 1080p.cbz",
    "Kagurabachi 121 (2026) RAW v2.cbz",
    "Kagurabachi 121 (2026) RAW Web.cbz",
    "Kagurabachi.121.RAW.cbz",
    "RAW/Kagurabachi 121 (2026) (Digital).cbz",
    "JP/Kagurabachi 121 (2026) (Digital).cbz",
    "RAW!Kagurabachi 121 (2026) (Digital).cbz",
    "RAW#1 Kagurabachi 121.cbz",
    "Kagurabachi JP 121.cbz",
    "Kagurabachi_Raw_121.cbz",
    "Kagurabachi 121 (2026) (Rillant) JA 1080p.cbz",
    "Raw (Rillant).cbz",
    "Raw Rillant.cbz",
    "[JP] BLAME! Master Edition v01-v06 (Complete)",
    "RAW Kagurabachi/Kagurabachi 121 (2026) (Digital).cbz",
    "PT/Kagurabachi 121 (2026) (Digital).cbz",
    "PT-BR/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) PT-BR.cbz",
    "【RAW】 BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    "PT BR/Kagurabachi 121 (2026) (Digital).cbz",
    "ES LATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp-Rillant",
    "Jp-Rillant Kagurabachi 121 (2026).cbz",
    "Chainsaw Man 121 (2018) [Japan].cbz",
    "Chainsaw Man 121 (2018) [Japan Rillant].cbz",
    "Japan/Kagurabachi 121 (2026).cbz",
    "Japanese/Kagurabachi 121 (2026).cbz",
    "Chainsaw Man Jp.cbz",
    "Chainsaw Man Es.cbz",
    "Chainsaw Man Pt.cbz",
    "Chainsaw Man JP 121.cbz",
    "Chainsaw Man JP Rillant 121.cbz",
    "Kagurabachi 121 (2026) AR.cbz",
    "Kagurabachi 121 (2026) [AR].cbz",
    "Kagurabachi 121 (2026) (Digital) (Arabic).cbz",
    "Kagurabachi 121 (2026) (Digital) (عربي).cbz",
    "Kagurabachi 121 (2026) Japan.cbz",
    "Kagurabachi 121 (2026) JAP.cbz",
    "Kagurabachi 121 (2026) PTBR.cbz",
    "Kagurabachi 121 (2026) ESP.cbz",
    "Kagurabachi 121 (2026) FRA.cbz",
    "Kagurabachi 121 (2026) GER.cbz",
    "Kagurabachi 121 (2026) ITA.cbz",
    "Kagurabachi 121 (2026) RUS.cbz",
    "Kagurabachi 121 (2026) KOR.cbz",
    "Kagurabachi 121 (2026) CHI.cbz",
    "Kagurabachi 121 (2026) [ITA].cbz",
    "Kagurabachi 121 (2026) [CHS].cbz",
    "Kagurabachi 121 (2026) [CHT].cbz",
    "Kagurabachi 121 (2026) [POR].cbz",
    "Kagurabachi 121 (2026) [SPA].cbz",
    "ESLATAM/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) [日本語].cbz",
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
    "Kagurabachi 121 (2026) (Japonesa).cbz",
    "Kagurabachi 121 (2026) (Digital) [J\uFE0FP].cbz",
    "Thai/Kagurabachi 121 (2026) (Digital).cbz",
    "France/Kagurabachi 121 (2026) (Digital).cbz",
    "Русский/Kagurabachi 121 (2026) (Digital).cbz",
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
    "Kagurabachi 121 (2026) – Non–English.cbz",
    "Kagurabachi 121 (2026) Non–English.cbz",
    "Kagurabachi 121 (2026) Non—English.cbz",
    "Kagurabachi 121 (2026) [Latino].cbz",
    "Kagurabachi 121 (2026) [Tibetan].cbz",
    "Kagurabachi 121 (2026) [CHN].cbz",
    "Kagurabachi 121 (2026) [BRA].cbz",
    "Kagurabachi 121 (2026) [ZHO].cbz",
    "SpanishScanlations/Kagurabachi 121 (2026) (Digital).cbz",
    "Non–English/Kagurabachi 121 (2026) (Digital).cbz",
    "Magyar/Kagurabachi 121 (2026) (Digital).cbz",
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
    "Kagurabachi 121 (2026) [THA].cbz",
    "Kagurabachi 121 (2026) [Arab].cbz",
    "Kagurabachi 121 (2026) (Italiana).cbz",
    "Kagurabachi 121 (2026) (Deutsche).cbz",
    "Kagurabachi 121 (2026) (Francés).cbz",
    "Kagurabachi 121 (2026) (Digital) (Japonês).cbz",
    "Kagurabachi 121 (2026) (Japonés).cbz",
    "Kagurabachi 121 (2026) Japones.cbz",
    "Kagurabachi 121 (2026) (Digital) R\u200bAW.cbz",
    "Kagurabachi 121 (2026) [R\u200bAW].cbz",
    "Kagurabachi 121 (2026) (Digital) [J\u200bP].cbz",
    "Kagurabachi 121 (2026) (Digital) R\u00adAW.cbz",
    "Kagurabachi 121 (2026) (Digital) RA\u200cW.cbz",
    "Jp-Vol.01/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp v1/Kagurabachi 121 (2026) (Digital).cbz",
    "Jp vol 1/Kagurabachi 121 (2026) (Digital).cbz",
    "Es vol 1/Kagurabachi 121 (2026) (Digital).cbz",
    "【ＲＡＷ】 Whole Ledger Master Edition v01-v03 (Complete)",
    "[ＲＡＷ] Whole Ledger Master Edition v01-v03 (Complete)",
    "[AR] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Arabic] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Japan] Whole Ledger Master Edition v01-v03 (Complete)",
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
    "Magyar/Whole Ledger Master Edition v01-v03 (Complete)",
    "[Tibetan] Whole Ledger Master Edition v01-v03 (Complete)",
    "[CHN] Whole Ledger Master Edition v01-v03 (Complete)",
    "[BRA] Whole Ledger Master Edition v01-v03 (Complete)",
    "[ZHO] Whole Ledger Master Edition v01-v03 (Complete)",
    "[Non–English] Whole Ledger Master Edition v01-v03 (Complete)",
    "Jp.Vol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omake/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non_English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Non–English/Whole Ledger Master Edition v01-v03 (Complete)",
    "Variant/Whole Ledger Master Edition v01-v03 (Complete)",
    "Tome 1/Whole Ledger Master Edition v01-v03 (Complete)",
    "Omnibus/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScan/Whole Ledger Master Edition v01-v03 (Complete)",
    "SpanishScanlations/Whole Ledger Master Edition v01-v03 (Complete)",
    "FrTome01/Whole Ledger Master Edition v01-v03 (Complete)",
    "DeBand01/Whole Ledger Master Edition v01-v03 (Complete)",
    ".JpVol.01/Whole Ledger Master Edition v01-v03 (Complete)",
    "Whole Ledger Master Edition v01-v03 (Complete) (AR)",
    "Whole Ledger Master Edition v01-v03 (Complete) (Italiana)",
    "Whole Ledger Master Edition v01-v03 (Complete) (Deutsche)",
    "Kagurabachi 121 (2026) Master Edition ES.cbz",
    "Kagurabachi 121 (2026) Deluxe Edition FR.cbz",
    "Kagurabachi 121 (2026) Official Release JP.cbz",
    "Kagurabachi 121 (2026) [JP Rillant].cbz",
    "Kagurabachi 121 (2026) [JP-Rillant].cbz",
    "Kagurabachi 121 (2026) [RAW Rillant].cbz",
    "Kagurabachi 121 (2026) [Raw Rillant].cbz",
    "Kagurabachi 121 (2026) [Jp Rillant].cbz",
    "Chainsaw Man 121 (2018) [RAW RILLANT].cbz",
    "Chainsaw Man 121 (2018) [Viz Media JP].cbz",
    "Chainsaw Man 121 [Chainsaw Man 121 JP]",
    "[JP Rillant] BLAME! Master Edition (2016-2017) (Digital) (danke-Empire)",
    "Jp Rillant/Kagurabachi 121 (2026).cbz",
    "raw manga/Kagurabachi 121 (2026).cbz",
    "raw-rillant/Kagurabachi 121 (2026).cbz",
    "es latam/Kagurabachi 121 (2026).cbz",
    "pt-br/Kagurabachi 121 (2026).cbz",
  ])
    assert.equal(wrongLanguage(value), true, value);
  for (const value of [
    "Raw Hero",
    "Raw Hero.cbz",
    "Raw Hero v01 (2023) (Digital) (Yen Press)",
    "Raw Hero v01 (2023) (Digital) (Yen Press).cbz",
    "(RAW HERO)",
    "(RAW HERO) v01.cbz",
    "Raw Hero/Raw Hero v01 (2023) (Digital) (Yen Press).cbz",
    "RAW HERO",
    "Raw_Hero_v01",
    "The_Raw_Hero",
    "Oshi no Ko v01 (2023) (Digital) (Yen Press)",
    "Oshi no Ko v01 (2023) (Digital) (Yen Press).cbz",
    "Oshi no Ko 121 (2023) (Digital) (Rillant).cbz",
    "Oshi no Ko (2023).cbz",
    "Oshi no Ko Vol 1 (2023) (Digital).cbz",
    "Oshi no Ko Volume 1.cbz",
    "Oshi no Ko Chapter 121.cbz",
    "Oshi no Ko (Digital) v01.cbz",
    "Oshi no Ko - v01 (2023) (Digital) (Yen Press).cbz",
    "Oshi no Ko - Vol 1.cbz",
    "[Oshi no Ko] v01 (2023) (Digital).cbz",
    "It Seems the Hero Is Dead v01 (2023) (Digital).cbz",
    "It Seems the Hero Is Dead v01",
    "It Seems the Hero Is Dead v01.cbz",
    "It Seems the Hero Is Dead/It Seems the Hero Is Dead v01.cbz",
    "It Seems the Hero Is Dead/It Seems the Hero Is Dead v01 (2023) (Digital).cbz",
    "[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz",
    "Oshi no Ko.cbz",
    "Kagurabachi - Pt 1.cbz",
    "Kagurabachi Pt 1.cbz",
    "Ko v01 (2023) (Digital).cbz",
    "It 121 (2026) (Digital) (Rillant).cbz",
    "It c121 (2026) (Digital) (Rillant).cbz",
    "It v01 (2023) (Digital) (Rillant).cbz",
    "[Rillant] It 121 (2026) (Digital).cbz",
    "Oshi no Ko 121 (2026) - It Ends Here.cbz",
    "Raw Hero 121 (2026) - It Ends Here.cbz",
    "Kagurabachi 121 (2026) [UK].cbz",
    "Kagurabachi 121 (2026) EN-UK.cbz",
    "UK/Kagurabachi 121 (2026) (Digital).cbz",
    "Kagurabachi 121 (2026) (Digital) - The Sun.cbz",
    "Kagurabachi 121 (2026) (Digital) - Nail Polish.cbz",
    "Kagurabachi 121 (2026) (Digital) - Cat and Mouse.cbz",
    "Kagurabachi 121 (2026) - Under the Sun.cbz",
    "Kagurabachi 121 (2026) - The Ice Queen.cbz",
    "Kagurabachi 121 (2026) - May Showers.cbz",
    "KAGURABACHI 121 (2026) - IT ENDS HERE.cbz",
    "KAGURABACHI 121 (2026) - NO WAY BACK.cbz",
    "KAGURABACHI 121 (2026) - TO THE TOP.cbz",
    "KAGURABACHI 121 (2026) - AS IT WAS.cbz",
    "Kagurabachi 121 (2026) - Part of Me.cbz",
    "Kagurabachi 121 (2026) - Book of Days.cbz",
    "Kagurabachi 121 (2026) - Special Delivery.cbz",
    "Kagurabachi 121 (2026) - Pilot Light.cbz",
    "Kagurabachi 121 (2026) - Extra Credit.cbz",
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
    "[Rillant] Kagurabachi 121 [English].cbz",
    "[Rillant] Kagurabachi 121 [English] v2.cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) (v2).cbz",
    "Kagurabachi - Chapter 121 [English].cbz",
    "[TitanScans] Kagurabachi - Chapter 121 [English].cbz",
    "Kagurabachi 121 (2026) (Digital) (Rillant) v2.cbz",
    "Kagurabachi 121 (2026) v2.cbz",
    "Kagurabachi - Chap. 121 [English].cbz",
    "One Piece 1130 (2026) - The Sun - Straw Hat.cbz",
    "One Piece 1130 (2026) - Next of Kin.cbz",
    "Kagurabachi_121_(2026)_-_The_Sun.cbz",
    "Kagurabachi_121_(2026)_-_Nail_Polish.cbz",
    "Kagurabachi 121 (2026) -The Sun.cbz",
    "Kagurabachi 121 (2026): The Sun.cbz",
    "Kagurabachi 121 (2026): No Way Back.cbz",
    "Kagurabachi 121 (2026): Nail Polish.cbz",
    "Raw Hero [Full]",
    "Raw Hero [Full] v01-v03 (Complete)",
    "Raw Hero Complete Edition",
    "Raw Hero Complete Edition v01-v03 (Complete)",
    "[Oshi no Ko Chapter 121] (2023) (Digital) (Rillant).cbz",
    "[Raw Hero 121] (2023) (Digital) (Rillant).cbz",
    "[It Seems the Hero Is Dead Ch. 121] (2023) (Digital) (Rillant).cbz",
    "[Oshi no Ko v121] (2023) (Digital) (Rillant).cbz",
    "[Raw Hero v01] (2023) (Digital).cbz",
    "[Oshi no Ko v01] (2023) (Digital) (Yen Press).cbz",
    "[Oshi no Ko - Vol. 1] (2023) (Digital) (Yen Press).cbz",
    "[It Seems the Hero Is Dead v01] (2023) (Digital).cbz",
  ])
    assert.equal(wrongLanguage(value), false, value);
  assert.equal(
    wrongLanguage("[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz", {
      name: "It Seems the Hero Is Dead",
      aliases: [],
    }),
    false,
  );
  assert.equal(
    wrongLanguage("[It Seems the Hero Is Dead] v01 (2023) (Digital).cbz", {
      name: "Chainsaw Man",
      aliases: [],
    }),
    true,
  );
  assert.equal(
    wrongLanguage("カグラバチ 121 (2026) (Digital).cbz", {
      name: "Kagurabachi",
      aliases: ["カグラバチ"],
    }),
    true,
  );
  const title: Title = {
    id: "manga:raw-hero",
    name: "Raw Hero",
    year: 2023,
    kind: "manga",
    aliases: [],
  };
  const release: Hit = {
    provider: "nyaa",
    ref: "/view/9901",
    name: "Raw Hero 1 (2023) (Digital) (Yen Press)",
    infoHash: "a".repeat(40),
    seeds: 5,
    issuer: "Yen Press",
    language: "en",
    files: ["Raw Hero 1 (2023) (Digital) (Yen Press).cbz"],
    bytes: 1024,
  };
  const target = { data: title, season: 1, units: [1] };
  const [verdict] = decide(target, [release]);
  assert.equal(verdict.outcome, "review");
  const offer = bookOffer(target, release, verdict);
  assert.ok(offer);
  assert.equal(offer.unit, 1);
});

test("isolated RAW followed by group tokens is rejected and never auto-approved", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:raw-group-language",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const packs: AnthologyPack[] = [
    {
      id: 9701,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
      hash: "33".repeat(20),
      seeds: 5,
      files: ["Kagurabachi 121 (2026) RAW Rillant.cbz (7.1 MiB)"],
    },
    {
      id: 9702,
      title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 20 2026",
      hash: "44".repeat(20),
      seeds: 4,
      files: ["Kagurabachi 121 (2026) [RAW RILLANT].cbz (7.1 MiB)"],
    },
  ];
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, 2);
  assert.equal(transfers.length, 0);
});

test("isolated anthology midnight rollover ignores previous-day BUDGET notes", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:midnight-rollover",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121, 135]);
  await seedPendingNewSearches(state, title, 19);
  await state.pool.query(
    "insert into search_log(request,code,detail,happened) values($1,'QUERY',$2,now()-interval '1 day')",
    [request, "nyaa-rss · Kagurabachi 135 · BUDGET"],
  );
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/") {
      if (url.searchParams.get("page") === "rss") {
        if (url.searchParams.get("q") === "Weekly Viz")
          return new Response(
            nyaaFeed([
              {
                id: 9801,
                title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week 19 2026",
                hash: "98".repeat(20),
                seeds: 5,
              },
            ]),
            { status: 200 },
          );
        return new Response(nyaaFeed([]), { status: 200 });
      }
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    if (url.pathname === "/view/9801")
      return new Response(detailHtml(["Other Series 121.cbz (7.1 MiB)"]), { status: 200 });
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  const row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "searching");
  assert.match(row.summary, /Uncovered chapters 121, ?135: searching weekly anthology packs/);
  assert.doesNotMatch(row.summary, /daily Nyaa search limit reached/);
  assert.ok(Number(row.wait) >= 50 && Number(row.wait) <= 70, "expected 60s retry, got " + row.wait);
});

test("isolated buried Weekly Viz provider failure forces daily backoff", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:buried-provider-failure",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    if (url.pathname === "/") {
      if (url.searchParams.get("page") === "rss") {
        const q = url.searchParams.get("q");
        if (q === "Weekly Viz") throw Error("synthetic socket failure");
        if (q === "One Piece")
          return new Response(
            nyaaFeed([
              {
                id: 9901,
                title: "One Piece 1 (2026)",
                hash: "91".repeat(20),
                seeds: 5,
              },
            ]),
            { status: 200 },
          );
        return new Response(nyaaFeed([]), { status: 200 });
      }
      return new Response("<html><body>No results</body></html>", { status: 200 });
    }
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  const row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /Limited search/);
  assert.doesNotMatch(row.summary, /searching weekly anthology packs/);
  assert.ok(Number(row.wait) >= 80000, "provider failure must back off daily");
});

test("isolated language and special-chapter pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:language-special-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [SPA].cbz (7.1 MiB)",
    "ESLATAM/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [日本語].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Part 1).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Bonus).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Spin-Off).cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9750 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (19 + index) + " 2026",
    hash: String(index + 51).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated script unicode dot-dir and special pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:script-unicode-special-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [ไทย].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Digital) [J\uFE0FP].cbz (7.1 MiB)",
    "Jp.Vol.01/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Japonesa).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Digital) (Omake).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Digital) (Part-1).cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9780 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (31 + index) + " 2026",
    hash: String(index + 71).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated underscore merged-prefix and special pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:underscore-merged-prefix-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [Non_English].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Francês).cbz (7.1 MiB)",
    "JpVol.01/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Omake/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Digital) (SP).cbz (7.1 MiB)",
    "Kagurabachi c121 (2026) [Spanish_Scan].cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9790 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (41 + index) + " 2026",
    hash: String(index + 81).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated residual folder special and subtitle pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:residual-folder-special-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Variant/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "SpanishScan/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Spanish.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Digital) (Book_1).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Bonus1).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Farsi].cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9810 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (45 + index) + " 2026",
    hash: String(index + 91).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated translated-language subtitle pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:translated-language-subtitle-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - Non_English.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026): Multi Language.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) -_ Non_English.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Non-English.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Spanish by Rillant.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Español by Rillant.cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9820 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (51 + index) + " 2026",
    hash: String(index + 61).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated trailing-language and multiword special pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:trailing-language-multiword-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - The Sun - Spanish.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Scan by Spanish Team.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Part One.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Bonus Chapter.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Magyar].cbz (7.1 MiB)",
    "Magyar/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9830 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (57 + index) + " 2026",
    hash: String(index + 71).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated translated-by and en-dash and part-of pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:translated-by-endash-partof-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - By Rillant Spanish.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Translated by Rillant Spanish.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) Non–English.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) Non—English.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Part 2 of 2.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Part 2 (Final).cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9840 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (63 + index) + " 2026",
    hash: String(index + 81).padStart(2, "0").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated native-name and special-followup pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:native-name-special-followup-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [Espagnol].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) (Version Espagnole).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Part 2 (Finale).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Omake - The Sun.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Bonus Chapter - The Sun.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Italienne].cbz (7.1 MiB)",
  ];
  const hashes = ["c1", "c2", "c3", "c4", "c5", "c6"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9850 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (69 + index) + " 2026",
    hash: (hashes[index] ?? "c7").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated trailing-code and final-part pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:trailing-code-final-part-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - Part 2 - The Sun.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Volume One - The Sun.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Final Part.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - es.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - jp.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - de.cbz (7.1 MiB)",
  ];
  const hashes = ["d1", "d2", "d3", "d4", "d5", "d6"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9860 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (75 + index) + " 2026",
    hash: (hashes[index] ?? "d7").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated in-language gaiden and small-caps pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:in-language-gaiden-smallcaps-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - The Sun in Spanish.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Spanish Rillant.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Gaiden - The Sun.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Illustration Book.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Melayu].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [ꜱᴘᴀɴɪꜱʜ].cbz (7.1 MiB)",
  ];
  const hashes = ["e1", "e2", "e3", "e4", "e5", "e6"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9870 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (81 + index) + " 2026",
    hash: (hashes[index] ?? "e7").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated combined-decimal trailing-spa artbook pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:combined-decimal-artbook-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi c120+121.cbz (7.1 MiB)",
    "Kagurabachi c120.5.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - spa.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - Artbook Deluxe.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - Art Book.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [ɢᴇʀᴍᴀɴ].cbz (7.1 MiB)",
  ];
  const hashes = ["f1", "f2", "f3", "f4", "f5", "f6"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9880 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (87 + index) + " 2026",
    hash: (hashes[index] ?? "f7").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated danke smallcap collection illustration pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:danke-smallcap-collection-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - French Danke.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [ᴘᴏʟɪꜱʜ].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Extras Collection.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Artbook Collection.cbz (7.1 MiB)",
    "Illustration Book/Kagurabachi 121 (2026) (Digital).cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - Artbook Deluxe.cbz (7.1 MiB)",
  ];
  const hashes = ["a1", "a2", "a3", "a4", "a5", "a6"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9890 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (93 + index) + " 2026",
    hash: (hashes[index] ?? "a7").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated trailing language code region and HD pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:trailing-code-region-hd-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) - The Sun - es HD.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - es-419.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Nail Polish - es-419.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Made in Japan - es HD.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - es 1080p BluRay.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - fr 1080p x264.cbz (7.1 MiB)",
  ];
  const hashes = ["11", "12", "13", "14", "15", "16"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9900 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (99 + index) + " 2026",
    hash: (hashes[index] ?? "16").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated VF and Indo anthology packs never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:vf-indo-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [VF].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Indo].cbz (7.1 MiB)",
  ];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9910 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (21 + index) + " 2026",
    hash: (index === 0 ? "21" : "22").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated ISO3 and artwork/book pack files never auto-start", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:iso3-artwork-book-gate",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  const rejectedFiles = [
    "Kagurabachi 121 (2026) [afr].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) [Chichewa].cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - The Sun - zul.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Artwork.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Character Book.cbz (7.1 MiB)",
    "Kagurabachi 121 (2026) - Picture Book.cbz (7.1 MiB)",
  ];
  const hashes = ["31", "32", "33", "34", "35", "36"];
  const packs: AnthologyPack[] = rejectedFiles.map((file, index) => ({
    id: 9920 + index,
    title: "Weekly Viz, ShonenJump and MangaPlus Chapter Updates - Week " + (27 + index) + " 2026",
    hash: (hashes[index] ?? "37").repeat(20),
    seeds: 5,
    files: [file],
  }));
  const transfers: Job[] = [];
  const transport: Transport = {
    transfer: async (job) => {
      transfers.push(job);
      return "bound";
    },
    stop: async () => {},
  };
  const engine = new Searches(
    state,
    transport,
    new Discovery(state, anthologyHttp(packs)),
    async () => [],
  );
  await runNow(state, engine, request);
  const row = (
    await state.pool.query("select phase,summary from searches where request=$1", [request])
  ).rows[0] as { phase: string; summary: string };
  assert.notEqual(row.phase, "transferring");
  const accepted = await state.pool.query(
    "select key from discoveries where request=$1 and accepted",
    [request],
  );
  assert.equal(accepted.rowCount, 0);
  const rejected = await state.pool.query(
    "select key from discoveries where request=$1 and decision->>'outcome'='reject'",
    [request],
  );
  assert.equal(rejected.rowCount, rejectedFiles.length);
  assert.equal(transfers.length, 0);
});

test("isolated repeated same-day budget notes are not hidden by previous-day dedupe", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  });
  const title: Title = {
    id: "mangabaka:same-day-budget",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const request = await seedAnthologyRequest(state, title, [121]);
  await state.pool.query(
    "insert into discovery_shared_budget(provider,day,used) values('nyaa',current_date,90) on conflict(provider,day) do update set used=90",
  );
  for (const detail of [
    "nyaa-rss · Kagurabachi · BUDGET",
    "nyaa · control · BUDGET",
  ])
    await state.pool.query(
      "insert into search_log(request,code,detail,happened) values($1,'QUERY',$2,now()-interval '1 day')",
      [request, detail],
    );
  const http = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
    return new Response(nyaaFeed([]), { status: 200 });
  }) as typeof fetch;
  const transport: Transport = {
    transfer: async () => "bound",
    stop: async () => {},
  };
  const engine = new Searches(state, transport, new Discovery(state, http), async () => []);
  await runNow(state, engine, request);
  const row = (
    await state.pool.query(
      "select phase,summary,extract(epoch from (due-now())) as wait from searches where request=$1",
      [request],
    )
  ).rows[0] as { phase: string; summary: string; wait: number };
  assert.equal(row.phase, "waiting");
  assert.match(row.summary, /Limited search: daily Nyaa search limit reached/);
  assert.ok(Number(row.wait) > 0, "budget exhaustion must wait for daily reset, got " + row.wait);
});
