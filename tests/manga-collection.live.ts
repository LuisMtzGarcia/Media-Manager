// Isolated generated-schema PostgreSQL verification for production verified
// edition ingestion, mixed partial-feed coverage and the multi-pack manga
// collection pipeline. Uses synthetic HTTP and virtual bytes only.
import assert from "node:assert/strict";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import { Readable } from "node:stream";
import { join } from "node:path";
import test from "node:test";
import type { PoolClient } from "pg";
import sharp from "sharp";
import { zipSync } from "fflate";
import { State, digest } from "../packages/core/state";
import { Requests } from "../packages/core/requests";
import { Releases } from "../packages/core/releases";
import { Searches } from "../packages/core/search";
import { Discovery } from "../packages/core/discovery";
import { BookAcquisition } from "../packages/core/book-acquisition";
import { Acquisition } from "../packages/core/acquire";
import { localEntries, offerFile } from "../packages/core/local-offers";
import { Pipeline } from "../packages/core/worker";
import { control } from "../packages/core/controls";
import {
  loadVerifiedEditionCatalog,
  syncVerifiedEditions,
} from "../packages/core/verified-editions";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

function generatedSchema() {
  return "test_" + crypto.randomUUID().replaceAll("-", "");
}

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = generatedSchema();
  const admin = new State(generatedSchema());
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    state = new State(schema);
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        if (created) await admin.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await admin.close();
      }
    }
  }
}

function replacement(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

async function withVirtualFs(files: Map<string, Buffer>, fn: () => Promise<void>) {
  const restoreRead = replacement(fspModule, "readFile", async (path: unknown, options?: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const encoding =
      typeof options === "string" ? options : (options as { encoding?: BufferEncoding })?.encoding;
    return encoding ? data.toString(encoding as BufferEncoding) : Buffer.from(data);
  });
  const restoreLstat = replacement(fspModule, "lstat", async (path: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: data.length };
  });
  const restoreOpen = replacement(fspModule, "open", async (path: unknown, flags?: unknown) => {
    const key = String(path);
    const create = typeof flags === "string" && /[wa+]/.test(flags);
    if (!files.has(key)) {
      if (!create) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      files.set(key, Buffer.alloc(0));
    }
    const append = async (data: unknown) => {
      files.set(
        key,
        Buffer.concat([files.get(key) ?? Buffer.alloc(0), Buffer.from(data as Uint8Array)]),
      );
    };
    return {
      stat: async () => ({ size: (files.get(key) ?? Buffer.alloc(0)).length }),
      writeFile: append,
      write: append,
      sync: async () => {},
      close: async () => {},
    };
  });
  const restoreStream = replacement(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data)
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    return Readable.from([Buffer.from(data)]);
  });
  try {
    await fn();
  } finally {
    restoreStream();
    restoreOpen();
    restoreLstat();
    restoreRead();
  }
}

function virtualStorage(files: Map<string, Buffer>) {
  const published: { parts: string[]; name: string; hash: string; bytes: number }[] = [];
  const storage = {
    verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
    dir: async (parts: string[]) => join("virtual", ...parts),
    publish: async (parts: string[], name: string, bytes: Buffer) => {
      const hash = digest(bytes);
      const path = join("virtual", ...parts, name);
      const existing = files.get(path);
      if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
      files.set(path, Buffer.from(bytes));
      published.push({ parts: [...parts], name, hash, bytes: bytes.length });
      return path;
    },
    intake: async (name: string) => {
      const path = join("virtual", "Downloads", "Complete", name);
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
  };
  return { storage: storage as unknown as Storage, published };
}

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function nyaaItem(id: number, title: string, hash: string) {
  return (
    `<item><title>${xml(title)}</title>` +
    `<guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
    `<link>https://nyaa.si/download/${id}.torrent</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 -0000</pubDate>` +
    `<nyaa:infoHash>${hash}</nyaa:infoHash>` +
    `<nyaa:categoryId>3_1</nyaa:categoryId>` +
    `<nyaa:category>Literature - English-translated</nyaa:category>` +
    `<nyaa:size>95.0 MiB</nyaa:size><nyaa:seeders>12</nyaa:seeders>` +
    `<nyaa:leechers>1</nyaa:leechers><nyaa:downloads>90</nyaa:downloads></item>`
  );
}

function detailHtml(pack: { issuer: string; files: string[] }) {
  return (
    `<div><b>Submitter:</b><a href="/user/${pack.issuer}">${pack.issuer}</a></div>` +
    `<div class="torrent-file-list"><ul>${pack.files
      .map((file) => `<li>${xml(file)}</li>`)
      .join("")}</ul></div>`
  );
}

test("production verified edition ingestion merges local editions and keeps ongoing partial feeds mixed", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "mangabaka:708",
      name: "Kagurabachi",
      year: 2023,
      kind: "manga" as const,
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await state.tx((db) => state.put(db, title));
    const editions = async () =>
      (
        await state.pool.query(
          "select id,format,language,quality,first_unit,last_unit,released,volume_number from editions where title=$1 order by volume_number,id",
          [title.id],
        )
      ).rows;
    const seeded = await editions();
    assert.equal(seeded.length, 9);
    assert.deepEqual(
      seeded.map((row) => [row.volume_number, row.first_unit, row.last_unit]),
      [
        [1, 1, 8],
        [2, 9, 18],
        [3, 19, 27],
        [4, 28, 37],
        [5, 38, 46],
        [6, 47, 56],
        [7, 57, 65],
        [8, 66, 74],
        [9, 75, 85],
      ],
    );
    assert.ok(seeded.every((row) => row.format === "volume" && row.language === "en"));
    const provenance = (
      await state.pool.query(
        "select source_id,role,publisher,url,catalog_version from verified_edition_provenance where title=$1 order by source_id,edition_id",
        [title.id],
      )
    ).rows;
    assert.equal(provenance.length, 18);
    assert.ok(provenance.some((row) => row.role === "publisher" && /viz\.com/.test(row.url)));
    assert.ok(
      provenance.some((row) => row.role === "chapter-list" && /wikipedia\.org/.test(row.url)),
    );
    assert.ok(provenance.every((row) => row.catalog_version === 1));

    // A local edition is preserved across repeated ingestion/migration.
    await state.pool.query(
      "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,'local-extra','volume','en',70,1,8,'2020-01-01',1)",
      [title.id],
    );
    await state.tx((db) => state.put(db, title));
    await state.migrate();
    assert.equal((await editions()).length, 10);
    assert.ok((await editions()).some((row) => row.id === "local-extra"));

    const valid = await loadVerifiedEditionCatalog();
    const conflict = structuredClone(valid) as unknown as {
      series: { editions: { end: number }[] }[];
    };
    conflict.series[0].editions[0].end = 9;
    await assert.rejects(
      state.tx((db) => syncVerifiedEditions(db, title, conflict)),
      /EDITION_CONFLICT/,
    );
    assert.equal((await editions()).find((row) => row.id === "viz-en-v01")?.last_unit, 8);
    await assert.rejects(
      state.tx((db) =>
        syncVerifiedEditions(db, { ...title, name: "Different Name" }, valid),
      ),
      /EDITION_IDENTITY/,
    );

    // A partial local volume feed must not mark this ongoing mixed series volumesOnly.
    await new Releases(state).importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "local-extra",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 70,
            start: 1,
            end: 8,
            released: "2020-01-01",
          },
        ],
      },
    ]);
    const saved = (
      await state.pool.query("select data from titles where id=$1", [title.id])
    ).rows[0].data;
    assert.notEqual(saved.volumesOnly, true);
    assert.equal(saved.firstVolume, undefined);
    assert.equal((await editions()).length, 10);

    // Explicit volume-only restrictions and finished volume-only behavior remain.
    const explicit = {
      id: "manga:explicit-volume-only",
      name: "Explicit Volume Only",
      year: 2020,
      kind: "manga" as const,
      aliases: [],
      volumesOnly: true,
      finished: false,
    };
    const finished = {
      id: "manga:finished-volume-only",
      name: "Finished Volume Only",
      year: 1990,
      kind: "manga" as const,
      aliases: [],
      finished: true,
    };
    await state.tx(async (db) => {
      await state.put(db, explicit);
      await state.put(db, finished);
    });
    const volumeFeed = (id: string) => [
      {
        title: id,
        editions: [
          {
            id: "ed-1",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 80,
            start: 1,
            end: 3,
            released: "2020-01-01",
          },
        ],
      },
    ];
    await new Releases(state).importFeed(volumeFeed(explicit.id));
    await new Releases(state).importFeed(volumeFeed(finished.id));
    assert.equal(
      (await state.pool.query("select data from titles where id=$1", [explicit.id])).rows[0].data
        .volumesOnly,
      true,
    );
    assert.equal(
      (await state.pool.query("select data from titles where id=$1", [finished.id])).rows[0].data
        .volumesOnly,
      true,
    );
  });
});

test("isolated real pipeline selects 43 files from two packs using production mappings and leaves 121-143 missing", async () => {
  await withSchema(async (state) => {
    const title = {
      id: "mangabaka:708",
      name: "Kagurabachi",
      year: 2023,
      kind: "manga" as const,
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into assets(title,season,unit,state,hash,filename,bytes) values($1,1,120,'available',$2,$3,100)",
        [title.id, "c".repeat(64), "/synthetic/Kagurabachi c0120.cbz"],
      );
    });
    // Partial local feed + production catalog merge; no manual volumesOnly clearing.
    await new Releases(state).importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "local-v01",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 80,
            start: 1,
            end: 8,
            released: "2024-11-05",
          },
        ],
      },
    ]);
    const afterFeed = (
      await state.pool.query("select data from titles where id=$1", [title.id])
    ).rows[0].data;
    assert.notEqual(afterFeed.volumesOnly, true);

    const mainFiles = [
      ...Array.from({ length: 7 }, (_, index) => `Kagurabachi v0${index + 1}.cbz`),
      ...Array.from(
        { length: 55 },
        (_, index) => `Kagurabachi ${String(66 + index).padStart(3, "0")} (2026) (Digital) (LuCaZ).cbz`,
      ),
      "Kagurabachi 120.5.cbz",
    ];
    const upgradeFiles = ["Kagurabachi v08.cbz", "Kagurabachi v09.cbz"];
    const packs = [
      {
        id: 7081,
        name: "Kagurabachi v01-07,066-120 (2024-2026) (Digital) (LuCaZ)",
        hash: "a".repeat(40),
        issuer: "LuCaZ",
        files: mainFiles,
      },
      {
        id: 7082,
        name: "Kagurabachi v08-09 (2023) (Digital) (Deluxe)",
        hash: "b".repeat(40),
        issuer: "Deluxe",
        files: upgradeFiles,
      },
    ];
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
      if (url.pathname === "/") {
        if (url.searchParams.get("page") === "rss")
          return new Response(
            `<rss><channel><title>Nyaa - Home</title>${packs
              .map((pack) => nyaaItem(pack.id, pack.name, pack.hash))
              .join("")}</channel></rss>`,
            { status: 200 },
          );
        throw Error("UNEXPECTED_HTML " + url.href);
      }
      const match = url.pathname.match(/^\/view\/(\d+)$/);
      const pack = match ? packs.find((entry) => entry.id === Number(match[1])) : undefined;
      if (pack) return new Response(detailHtml(pack), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;

    const requests = new Requests(state);
    const offer = await requests.handle("local", crypto.randomUUID(), "Download Kagurabachi");
    assert.match(offer.text, /#1–143 \+ monitor/);
    const accepted = await requests.handle("local", crypto.randomUUID(), "yes");
    const request = accepted.request as string;
    assert.ok(request);
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/acquire ${request}`),
      /Acquisition enabled/,
    );

    const jpg = await sharp({
      create: { width: 12, height: 18, channels: 3, background: "#334455" },
    })
      .jpeg({ quality: 90 })
      .toBuffer();
    const rawByFile = new Map<string, Buffer>();
    for (let volume = 1; volume <= 9; volume++) {
      const folder = `Kagurabachi v0${volume}`;
      rawByFile.set(
        `Kagurabachi v0${volume}.cbz`,
        Buffer.from(zipSync({ [`${folder}/001.jpg`]: jpg }, { level: 0 })),
      );
    }
    for (let chapter = 86; chapter <= 119; chapter++) {
      const label = String(chapter).padStart(3, "0");
      rawByFile.set(
        `Kagurabachi ${label} (2026) (Digital) (LuCaZ).cbz`,
        Buffer.from(
          zipSync({ [`Kagurabachi ${label}/001.jpg`]: jpg }, { level: 0 }),
        ),
      );
    }
    const torrents = new Map<
      string,
      { state: string; name: string; files: { name: string; index: number; size: number; priority: number; progress: number }[] }
    >();
    const qb = {
      managed: async (_storage: Storage, hash: string) => {
        const torrent = torrents.get(hash);
        if (!torrent) throw Error("TORRENT_MISSING");
        return { t: { state: torrent.state, hash, name: torrent.name }, files: structuredClone(torrent.files) };
      },
      stage: async (_storage: Storage, magnet: string) => {
        const hash = magnet.match(/btih:([a-f0-9]{40})/)?.[1] as string;
        const pack = packs.find((entry) => entry.hash === hash) as (typeof packs)[number];
        torrents.set(hash, {
          state: "stoppedUP",
          name: pack.name,
          files: pack.files.map((name, index) => ({
            name,
            index,
            size: rawByFile.get(name)?.length ?? 10000 + index,
            priority: 0,
            progress: 0,
          })),
        });
      },
      start: async (_storage: Storage, hash: string, wanted: number[]) => {
        const torrent = torrents.get(hash);
        if (!torrent) throw Error("TORRENT_MISSING");
        for (const file of torrent.files) {
          file.priority = wanted.includes(file.index) ? 1 : 0;
          if (wanted.includes(file.index)) file.progress = 1;
        }
        torrent.state = "downloading";
      },
      stop: async (_storage: Storage, hash: string) => {
        const torrent = torrents.get(hash);
        if (!torrent) throw Error("TORRENT_MISSING");
        if (!torrent.files.some((file) => file.priority === 1 && file.progress === 1))
          throw Error("STOP_BEFORE_COMPLETE");
        torrent.state = "stoppedUP";
      },
    } as unknown as QBittorrent;

    const filesMap = new Map<string, Buffer>();
    for (const [name, raw] of rawByFile)
      filesMap.set(join("virtual", "Downloads", "Incomplete", name), raw);
    const { storage } = virtualStorage(filesMap);
    const acquisition = new BookAcquisition(state, storage, qb);
    const discovery = new Discovery(state, http);
    const searches = new Searches(state, acquisition, discovery, async () => []);
    const pipeline = Object.assign(Object.create(Pipeline.prototype), {
      state,
      storage,
      notify: undefined,
      library: { verify: async (_filename: string, collection: string) => ({ state: "ready", collection }) },
    });

    const runSearch = async () => {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await searches.run(request);
    };
    await searches.run(request);
    const mainDiscovery = (
      await state.pool.query(
        "select key,decision from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, "a".repeat(40)],
      )
    ).rows[0];
    assert.equal(mainDiscovery.decision.planFiles.length, 41);
    assert.equal(mainDiscovery.decision.planFiles[0].kind, "volume");
    assert.equal(mainDiscovery.decision.planFiles[0].number, 1);
    assert.equal(mainDiscovery.decision.planFiles[0].editionFirst, 1);
    assert.equal(mainDiscovery.decision.planFiles[0].editionLast, 8);
    assert.match(
      await control(
        state.pool as unknown as PoolClient,
        "local",
        `/approve ${request} ${String(mainDiscovery.key).slice(0, 12)}`,
      ),
      /^Approved /,
    );

    const selected: { unit: number; volume: number | null; edition: string | null }[] = [];
    await withVirtualFs(filesMap, async () => {
      for (let step = 0; step < 43; step++) {
        let boundId: string | undefined;
        for (let attempt = 0; attempt < 30; attempt++) {
          await runSearch();
          const bound = (
            await state.pool.query(
              "select a.id from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and s.state='bound' and a.state<>'available' order by a.unit limit 1",
              [title.id],
            )
          ).rows[0];
          if (bound) {
            boundId = bound.id;
            break;
          }
          const search = (
            await state.pool.query("select phase from searches where request=$1", [request])
          ).rows[0];
          if (search?.phase === "review") {
            const pending = (
              await state.pool.query(
                "select key from discoveries where request=$1 and not rejected and not accepted and decision->'planFiles' is not null and jsonb_array_length(decision->'planFiles') > 0 order by priority",
                [request],
              )
            ).rows;
            for (const row of pending)
              await control(
                state.pool as unknown as PoolClient,
                "local",
                `/approve ${request} ${String(row.key).slice(0, 12)}`,
              );
            continue;
          }
        }
        assert.ok(boundId, "expected a bound asset at step " + (step + 1));
        const row = (
          await state.pool.query(
            "select a.unit,src.volume_number,src.edition_id from assets a left join sources src on src.asset=a.id where a.id=$1",
            [boundId],
          )
        ).rows[0];
        selected.push({
          unit: Number(row.unit),
          volume: row.volume_number === null ? null : Number(row.volume_number),
          edition: row.edition_id === null ? null : String(row.edition_id),
        });
        await pipeline.process(boundId);
        assert.equal(
          (await state.pool.query("select state from assets where id=$1", [boundId])).rows[0].state,
          "available",
        );
      }
    });
    assert.equal(selected.length, 43);
    assert.deepEqual(
      selected.filter((row) => row.volume !== null).map((row) => [row.unit, row.volume, row.edition]),
      [
        [1, 1, "viz-en-v01"],
        [9, 2, "viz-en-v02"],
        [19, 3, "viz-en-v03"],
        [28, 4, "viz-en-v04"],
        [38, 5, "viz-en-v05"],
        [47, 6, "viz-en-v06"],
        [57, 7, "viz-en-v07"],
        [66, 8, "viz-en-v08"],
        [75, 9, "viz-en-v09"],
      ],
    );
    assert.deepEqual(
      selected.filter((row) => row.volume === null).map((row) => row.unit),
      Array.from({ length: 34 }, (_, index) => 86 + index),
    );
    const states = (
      await state.pool.query(
        "select id,unit,state,covered_by from assets where title=$1 order by unit",
        [title.id],
      )
    ).rows;
    const available = states.filter((row) => row.state === "available").map((row) => row.unit);
    assert.deepEqual(available, Array.from({ length: 120 }, (_, index) => index + 1));
    const parent = states.find((row) => row.unit === 1);
    assert.ok(parent);
    const coveredChildren = states.filter(
      (row) => row.unit >= 2 && row.unit <= 8 && row.covered_by === parent.id,
    );
    assert.equal(coveredChildren.length, 7, "volume 1 proves chapters 1-8, not 1-9");
    assert.notEqual(states.find((row) => row.unit === 9)?.covered_by, parent.id);
    const existing120 = (
      await state.pool.query(
        "select state,hash,covered_by,filename from assets where title=$1 and unit=120",
        [title.id],
      )
    ).rows[0];
    assert.equal(existing120.state, "available");
    assert.equal(existing120.hash, "c".repeat(64));
    assert.equal(existing120.covered_by, null);
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int as n from acquisition_steps s join assets a on a.id=s.asset where a.title=$1 and a.unit=120",
            [title.id],
          )
        ).rows[0].n,
      ),
      0,
      "existing chapter 120 is never duplicated",
    );
    const sources = (
      await state.pool.query(
        "select count(*)::int as total, count(*) filter (where src.volume_number is not null)::int as volumes from sources src join assets a on a.id=src.asset where a.title=$1",
        [title.id],
      )
    ).rows[0];
    assert.deepEqual(sources, { total: 43, volumes: 9 });

    await runSearch();
    const finalSearch = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0];
    assert.equal(finalSearch.phase, "waiting");
    assert.match(finalSearch.summary, /Uncovered chapters 121-143/);
    const collection = (await requests.handle("local", crypto.randomUUID(), "/collection Kagurabachi"))
      .text;
    assert.match(collection, /Desired 1-143 · installed 1-120 · pending none · missing 121-143/);
    assert.match(
      collection,
      /Publication independently verified through 143 \(ongoing via mangabaka\) · 23 published chapter\(s\) missing; coverage incomplete\./,
    );
    assert.ok(!/Upgrade unit|Edition upgrade|Edition review/.test(collection));
    assert.match(collection, /Edition missing/);
    const profiles = (
      await state.pool.query(
        "select count(*)::int as n, count(distinct file_sha256)::int as files, min(score) as min_score from manga_quality_profiles where title=$1 and unit between 86 and 119",
        [title.id],
      )
    ).rows[0];
    assert.equal(profiles.n, 34, "verified acquired chapters retain compact measured profiles");
    assert.equal(profiles.files, 34);
    assert.equal(typeof profiles.min_score, "number");
  });
});

test("split scope prioritizes verified local volume/chapter grants with normal approval, extras and installed 120 reuse", async () => {
  const jpg = await sharp({
    create: { width: 12, height: 18, channels: 3, background: "#334455" },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  await withSchema(async (state) => {
    const title = {
      id: "mangabaka:708",
      name: "Kagurabachi",
      year: 2023,
      kind: "manga" as const,
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into assets(title,season,unit,state,hash,filename,bytes) values($1,1,120,'available',$2,$3,100)",
        [title.id, "c".repeat(64), "/synthetic/Kagurabachi c0120.cbz"],
      );
      // Chapter 120 was already requested/downloaded for this owner before the
      // split requests, so it is not duplicated by the series scope.
      await db.query(
        "insert into follows(actor,title,season,requested,downloaded) values('local',$1,1,array[120],array[120])",
        [title.id],
      );
    });
    const remote = {
      id: 7091,
      name: "Kagurabachi v01-09 (2023) (Digital) (Deluxe)",
      hash: "d".repeat(40),
      issuer: "Deluxe",
      files: Array.from({ length: 9 }, (_, index) => `Kagurabachi v0${index + 1}.cbz`),
    };
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
      if (url.pathname === "/") {
        if (url.searchParams.get("page") === "rss")
          return new Response(
            `<rss><channel><title>Nyaa - Home</title>${nyaaItem(remote.id, remote.name, remote.hash)}</channel></rss>`,
            { status: 200 },
          );
        throw Error("UNEXPECTED_HTML " + url.href);
      }
      if (url.pathname === "/view/" + remote.id)
        return new Response(detailHtml(remote), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const requests = new Requests(state);
    const ask = (msg: string, actor = "local") =>
      requests.handle(actor, crypto.randomUUID(), msg);
    const acceptRequest = (units: number[], scope: "sample" | "series") =>
      state.tx((db) =>
        requests.accept(db, "local", {
          id: title.id,
          season: 1,
          units,
          follow: false,
          manga: { scope },
        }),
      );
    const firstRequest = (await acceptRequest([1, 2, 3], "sample")).request as string;
    assert.ok(firstRequest);
    const request = (
      await acceptRequest(
        [
          ...Array.from({ length: 116 }, (_, index) => index + 4),
          ...Array.from({ length: 23 }, (_, index) => index + 121),
        ],
        "series",
      )
    ).request as string;
    assert.ok(request);
    assert.notEqual(request, firstRequest);

    const scope = (await state.pool.query("select units from requests where id=$1", [request]))
      .rows[0].units as number[];
    assert.deepEqual(scope, [
      ...Array.from({ length: 116 }, (_, index) => index + 4),
      ...Array.from({ length: 23 }, (_, index) => index + 121),
    ]);
    const pendingUnits = (
      await state.pool.query(
        "select unit from assets where title=$1 and state='needs_source' order by unit",
        [title.id],
      )
    ).rows.map((row) => Number(row.unit));
    assert.deepEqual(pendingUnits, [1, 2, 3, ...scope]);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from assets where title=$1 and unit=120 and state='available'",
          [title.id],
        )
      ).rows[0].n,
      1,
    );

    const filesMap = new Map<string, Buffer>();
    const { storage } = virtualStorage(filesMap);
    const discovery = new Discovery(state, http);
    const acquisition = new Acquisition(state, storage);
    const searches = new Searches(state, acquisition, discovery, async (id, titleId) =>
      localEntries(state, id, titleId),
    );
    const runSearch = async () => {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await searches.run(request);
    };
    const summary = async () =>
      (
        await state.pool.query("select phase,summary from searches where request=$1", [request])
      ).rows[0] as { phase: string; summary: string };

    // A remote collection plan reaches review first and must stay unapproved.
    await runSearch();
    const remoteRow = (
      await state.pool.query(
        "select key,accepted,rejected from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, remote.hash],
      )
    ).rows[0];
    assert.ok(remoteRow);
    assert.equal(remoteRow.accepted, false);
    assert.equal((await summary()).phase, "review");
    assert.match((await summary()).summary, /selected collection plan/);
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/retry ${request}`),
      /Search queued again/,
    );
    await runSearch();
    assert.equal((await summary()).phase, "review");
    assert.match((await summary()).summary, /selected collection plan/);

    const book = (number: number) =>
      Buffer.from(
        zipSync(
          {
            "001.jpg": jpg,
            "ComicInfo.xml": Buffer.from(
              `<ComicInfo><Series>${title.name}</Series><Number>${number}</Number><Year>${title.year}</Year><LanguageISO>en</LanguageISO><PageCount>1</PageCount></ComicInfo>`,
            ),
          },
          { level: 0 },
        ),
      );
    const volumeUnits = [4, 9, 19, 28, 38, 47, 57, 66, 75];
    const selected: { unit: number; volume: number | null; edition: string | null }[] = [];
    await withVirtualFs(filesMap, async () => {
      for (let volume = 1; volume <= 9; volume++) {
        const leaf = `local-kagura-v${String(volume).padStart(2, "0")}.cbz`;
        await storage.publish(["Downloads", "Complete"], leaf, book(volume));
        await offerFile(
          state,
          storage,
          request,
          volumeUnits[volume - 1],
          leaf,
          "volume-viz-en-v0" + volume,
        );
      }
      for (let chapter = 86; chapter <= 119; chapter++) {
        const leaf = `local-kagura-c${String(chapter).padStart(3, "0")}.cbz`;
        await storage.publish(["Downloads", "Complete"], leaf, book(chapter));
        await offerFile(state, storage, request, chapter, leaf);
      }
      assert.equal((await localEntries(state, request, title.id)).length, 43);
      assert.equal((await localEntries(state, firstRequest, title.id)).length, 0);
      assert.ok(
        !(
          await control(state.pool as unknown as PoolClient, "other", "/searches")
        ).includes(request.slice(0, 8)),
      );

      await runSearch();
      const grants = (
        await state.pool.query(
          "select key,release,decision,accepted,pack from discoveries where request=$1 and release ? 'grant' order by key",
          [request],
        )
      ).rows;
      assert.equal(grants.length, 43);
      const v01 = grants.find((row) => row.release.volume?.number === 1);
      assert.ok(v01);
      assert.deepEqual(v01.release.coverage, [4, 5, 6, 7, 8]);
      assert.equal(v01.release.extra, true);
      assert.equal(v01.decision.outcome, "eligible");
      let current = await summary();
      assert.equal(current.phase, "review");
      assert.match(current.summary, /To allow extras use \/pack/);
      assert.ok(current.summary.includes(v01.key.slice(0, 12)));
      assert.equal(
        (await state.pool.query("select count(*)::int n from acquisition_steps")).rows[0].n,
        0,
      );

      assert.match(
        await control(
          state.pool as unknown as PoolClient,
          "other",
          `/pack ${request} ${v01.key}`,
        ),
        /Use a unique request ID from \/searches/,
      );
      assert.match(
        await control(
          state.pool as unknown as PoolClient,
          "other",
          `/approve ${request} ${v01.key}`,
        ),
        /Use a unique request ID from \/searches/,
      );
      assert.equal(
        (
          await state.pool.query(
            "select accepted,pack from discoveries where request=$1 and key=$2",
            [request, v01.key],
          )
        ).rows[0].pack,
        false,
      );

      assert.match(
        await control(state.pool as unknown as PoolClient, "local", `/pack ${request} ${v01.key}`),
        /^Allowed the entire /,
      );
      await runSearch();
      current = await summary();
      assert.equal(current.phase, "review");
      assert.match(current.summary, /Approve once with \/approve/);
      assert.ok(current.summary.includes(v01.key.slice(0, 12)));
      assert.match(
        await control(
          state.pool as unknown as PoolClient,
          "local",
          `/approve ${request} ${v01.key}`,
        ),
        /^Approved /,
      );
      await runSearch();
      current = await summary();
      assert.equal(current.phase, "review");
      assert.match(current.summary, /Discovery only\. Enable verified transfers with \/acquire/);
      assert.equal(
        (await state.pool.query("select count(*)::int n from trusted_sources")).rows[0].n,
        0,
      );

      assert.match(
        await control(state.pool as unknown as PoolClient, "local", `/acquire ${request}`),
        /Acquisition enabled/,
      );
      await runSearch();
      const firstBound = (
        await state.pool.query(
          "select a.id,a.unit from acquisition_steps s join assets a on a.id=s.asset where s.request=$1 and s.state='bound'",
          [request],
        )
      ).rows[0];
      assert.ok(firstBound);
      assert.equal(Number(firstBound.unit), 4);

      const pipeline = Object.assign(Object.create(Pipeline.prototype), {
        state,
        storage,
        notify: undefined,
        library: {
          verify: async (_filename: string, collection: string) => ({ state: "ready", collection }),
        },
      });
      const processBound = async (boundId: string) => {
        const row = (
          await state.pool.query(
            "select a.unit,src.volume_number,src.edition_id from assets a left join sources src on src.asset=a.id where a.id=$1",
            [boundId],
          )
        ).rows[0];
        await pipeline.process(boundId);
        assert.equal(
          (await state.pool.query("select state from assets where id=$1", [boundId])).rows[0]
            .state,
          "available",
        );
        selected.push({
          unit: Number(row.unit),
          volume: row.volume_number === null ? null : Number(row.volume_number),
          edition: row.edition_id === null ? null : String(row.edition_id),
        });
      };
      const approvePendingGrants = async () => {
        const pending = (
          await state.pool.query(
            "select key,release,pack,accepted from discoveries where request=$1 and release ? 'grant' and not rejected order by key",
            [request],
          )
        ).rows;
        for (const row of pending) {
          if (row.release.extra && !row.pack)
            assert.match(
              await control(
                state.pool as unknown as PoolClient,
                "local",
                `/pack ${request} ${row.key}`,
              ),
              /^Allowed the entire /,
            );
          if (!row.accepted)
            assert.match(
              await control(
                state.pool as unknown as PoolClient,
                "local",
                `/approve ${request} ${row.key}`,
              ),
              /^Approved /,
            );
        }
      };

      await processBound(firstBound.id);
      await approvePendingGrants();
      for (let step = 1; step < 43; step++) {
        let boundId: string | undefined;
        for (let attempt = 0; attempt < 30; attempt++) {
          await runSearch();
          const bound = (
            await state.pool.query(
              "select a.id from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and s.request=$2 and s.state='bound' and a.state<>'available' order by a.unit limit 1",
              [title.id, request],
            )
          ).rows[0];
          if (bound) {
            boundId = bound.id;
            break;
          }
          const stateNow = await summary();
          if (stateNow.phase === "review") {
            await approvePendingGrants();
            continue;
          }
        }
        assert.ok(boundId, "expected a bound asset at step " + (step + 1));
        await processBound(boundId);
      }
    });

    assert.equal(selected.length, 43);
    assert.deepEqual(
      selected
        .filter((row) => row.volume !== null)
        .map((row) => [row.unit, row.volume, row.edition]),
      [
        [4, 1, "viz-en-v01"],
        [9, 2, "viz-en-v02"],
        [19, 3, "viz-en-v03"],
        [28, 4, "viz-en-v04"],
        [38, 5, "viz-en-v05"],
        [47, 6, "viz-en-v06"],
        [57, 7, "viz-en-v07"],
        [66, 8, "viz-en-v08"],
        [75, 9, "viz-en-v09"],
      ],
    );
    assert.deepEqual(
      selected.filter((row) => row.volume === null).map((row) => row.unit),
      Array.from({ length: 34 }, (_, index) => 86 + index),
    );
    const states = (
      await state.pool.query(
        "select id,unit,state,covered_by from assets where title=$1 order by unit",
        [title.id],
      )
    ).rows;
    assert.deepEqual(
      states.filter((row) => row.state === "available").map((row) => Number(row.unit)),
      Array.from({ length: 120 }, (_, index) => index + 1),
    );
    const parent = states.find((row) => Number(row.unit) === 4);
    assert.ok(parent);
    assert.equal(
      states.filter(
        (row) => Number(row.unit) >= 1 && Number(row.unit) <= 8 && row.unit !== 4 && row.covered_by === parent.id,
      ).length,
      7,
      "explicitly packed volume 1 covers chapters 1-8 without duplicating the installed 120",
    );
    const existing120 = (
      await state.pool.query(
        "select state,hash,covered_by,filename from assets where title=$1 and unit=120",
        [title.id],
      )
    ).rows[0];
    assert.equal(existing120.state, "available");
    assert.equal(existing120.hash, "c".repeat(64));
    assert.equal(existing120.covered_by, null);
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int as n from acquisition_steps s join assets a on a.id=s.asset where a.title=$1 and a.unit=120",
            [title.id],
          )
        ).rows[0].n,
      ),
      0,
      "existing chapter 120 is never duplicated",
    );
    const sources = (
      await state.pool.query(
        "select count(*)::int as total, count(*) filter (where src.volume_number is not null)::int as volumes from sources src join assets a on a.id=src.asset where a.title=$1",
        [title.id],
      )
    ).rows[0];
    assert.deepEqual(sources, { total: 43, volumes: 9 });
    const steps = (
      await state.pool.query(
        "select count(*)::int as total, count(*) filter (where d.release ? 'grant')::int as local from acquisition_steps a join discoveries d on d.request=a.request and d.key=a.key where a.request=$1",
        [request],
      )
    ).rows[0];
    assert.deepEqual(steps, { total: 43, local: 43 });
    assert.equal(
      (await state.pool.query("select count(*)::int n from trusted_sources")).rows[0].n,
      0,
    );
    const remoteFinal = (
      await state.pool.query(
        "select accepted,rejected from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, remote.hash],
      )
    ).rows[0];
    assert.equal(remoteFinal.accepted, false);
    assert.equal(remoteFinal.rejected, false);

    await runSearch();
    const finalSearch = await summary();
    assert.equal(finalSearch.phase, "waiting");
    assert.match(finalSearch.summary, /Uncovered chapters 121-143/);
    const collection = (await ask("/collection Kagurabachi")).text;
    assert.match(collection, /Desired 1-143 · installed 1-120 · pending none · missing 121-143/);
    assert.match(
      collection,
      /Publication independently verified through 143 \(ongoing via mangabaka\) · 23 published chapter\(s\) missing; coverage incomplete\./,
    );
    assert.ok(!/Upgrade unit|Edition upgrade|Edition review/.test(collection));
  });
});
