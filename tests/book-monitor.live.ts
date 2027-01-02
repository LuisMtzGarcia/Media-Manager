// Opt-in isolated PostgreSQL verification for book collection, catalog refresh,
// migration 0103 and owner-scoped book monitoring. Every data connection is
// scoped to a generated temporary schema; no public schema data, network,
// credentials, media or shared runtime files are touched.
import assert from "node:assert/strict";
import fsModule = require("node:fs");
import { readFile, readdir } from "node:fs/promises";
import fspModule = require("node:fs/promises");
import { Readable } from "node:stream";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { zipSync } from "fflate";
import type { PoolClient } from "pg";
import { Acquisition } from "../packages/core/acquire";
import { inspectBook } from "../packages/core/books";
import { normalizeBook } from "../packages/core/book-normalize";
import { catalog, type Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery, searchUrl } from "../packages/core/discovery";
import { enrich, type MetadataProvider } from "../packages/core/providers";
import { Releases, recordProgress } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { digest, State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

const PRIVATE_SOURCE = "SYNTHETIC_PRIVATE_SOURCE_6c1";

function generatedSchema() {
  return "test_" + crypto.randomUUID().replaceAll("-", "");
}

function controlState() {
  // Schema lifecycle queries never need application tables. Giving the control
  // pool its own unused generated search_path avoids public-first resolution.
  return new State(generatedSchema());
}

async function dropOwnedSchema(admin: State, schema: string, created: boolean) {
  if (!created) return;
  if (!/^test_[a-f0-9]{32}$/.test(schema)) throw Error("REFUSE_DROP_SCHEMA");
  await admin.pool.query("drop schema if exists " + schema + " cascade");
}

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = generatedSchema();
  const admin = controlState();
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
        await dropOwnedSchema(admin, schema, created);
      } finally {
        await admin.close();
      }
    }
  }
}

async function withPreUpgrade<T>(
  title: Title,
  seen: number[],
  fn: (state: State, schema: string) => Promise<T>,
): Promise<T> {
  const schema = generatedSchema();
  const admin = controlState();
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    state = new State(schema);
    await state.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(772015)");
      await db.query(
        "create table if not exists migrations(name text primary key, hash text not null)",
      );
      for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) {
        if (file >= "0104_book_pack_baseline.sql") break;
        const sql = await readFile("migrations/" + file, "utf8");
        await db.query(sql);
        await db.query("insert into migrations values($1,$2)", [
          file,
          digest(sql.replaceAll("\r\n", "\n")),
        ]);
      }
      await state!.put(db, title);
      await db.query(
        "insert into follows(actor,title,season,enabled,requested) values('local',$1,1,true,$2)",
        [title.id, [1, 2]],
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire) values('local',$1,1,'active',$2,false,true)",
        [title.id, seen],
      );
    });
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await dropOwnedSchema(admin, schema, created);
      } finally {
        await admin.close();
      }
    }
  }
}

async function assertIsolated(state: State, schema: string) {
  const row = (
    await state.pool.query(
      `select current_schema() as schema,
        (select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
          where c.oid=to_regclass('titles')) as resolved`,
    )
  ).rows[0] as { schema: string; resolved: string };
  assert.equal(row.schema, schema);
  assert.equal(row.resolved, schema);
}

const DOMAIN_TABLES: [string, string][] = [
  ["titles", "id"],
  ["aliases", "title,name"],
  ["requests", "id"],
  ["follows", "actor,title,season"],
  ["searches", "request"],
  ["discoveries", "request,key"],
  ["assets", "title,season,unit"],
  ["sources", "asset"],
  ["editions", "title,id"],
  ["reading_order", "title,unit"],
  ["progress", "actor,title,season,unit"],
  ["book_monitors", "actor,title,season"],
  ["release_checks", "title,season"],
];

const REFRESH_TABLES: [string, string][] = [
  ["requests", "id"],
  ["follows", "actor,title,season"],
  ["assets", "title,season,unit"],
  ["sources", "asset"],
  ["editions", "title,id"],
  ["reading_order", "title,unit"],
  ["progress", "actor,title,season,unit"],
  ["release_checks", "title,season"],
];

async function snapshot(state: State, tables: [string, string][] = DOMAIN_TABLES) {
  const snapshot: Record<string, unknown> = {};
  for (const [table, order] of tables) {
    const row = await state.pool.query(
      `select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb) as data from (select * from ${table} order by ${order}) x`,
    );
    snapshot[table] = row.rows[0].data;
  }
  return JSON.stringify(snapshot);
}

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function nyaaItem(id: number, title: string, category = "3_1") {
  const hash = id.toString(16).padStart(40, "0");
  return (
    `<item><title>${xml(title)}</title>` +
    `<guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
    `<link>https://nyaa.si/download/${id}.torrent</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 -0000</pubDate>` +
    `<nyaa:infoHash>${hash}</nyaa:infoHash>` +
    `<nyaa:categoryId>${category}</nyaa:categoryId>` +
    `<nyaa:category>Literature - English-translated</nyaa:category>` +
    `<nyaa:size>45.2 MiB</nyaa:size><nyaa:seeders>12</nyaa:seeders>` +
    `<nyaa:leechers>1</nyaa:leechers><nyaa:downloads>90</nyaa:downloads></item>`
  );
}

function nyaaFeed(titles: string[]) {
  return `<rss><channel><title>Nyaa - Home</title>${titles
    .map((title, index) => nyaaItem(5000 + index, title))
    .join("")}</channel></rss>`;
}

function comicItem(title: string, slug: string, creator = "Admin") {
  return (
    `<item><title>${xml(title)}</title>` +
    `<link>https://getcomics.org/dc/${slug}/</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 +0000</pubDate>` +
    `<dc:creator><![CDATA[${xml(creator)}]]></dc:creator>` +
    `<description><![CDATA[<p>Size : 45 MB</p>]]></description></item>`
  );
}

function comicFeed(titles: string[]) {
  return comicFeedEntries(titles.map((title, index) => ({ title, slug: "synthetic-" + (index + 1) })));
}

function comicFeedEntries(items: { title: string; slug: string; creator?: string }[]) {
  return `<rss><channel><title>GetComics</title>${items
    .map((item) => comicItem(item.title, item.slug, item.creator))
    .join("")}</channel></rss>`;
}

async function syntheticJpeg(color: string) {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

function syntheticCbz(files: Record<string, Uint8Array>) {
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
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
  const restoreOpen = replacement(fspModule, "open", async (path: unknown, flags: unknown) => {
    const key = String(path);
    const create = typeof flags === "string" && /[wa+]/.test(flags);
    if (!files.has(key)) {
      if (!create) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      files.set(key, Buffer.alloc(0));
    }
    return {
      stat: async () => ({ size: (files.get(key) ?? Buffer.alloc(0)).length }),
      writeFile: async (data: Uint8Array) => {
        files.set(key, Buffer.concat([files.get(key) ?? Buffer.alloc(0), Buffer.from(data)]));
      },
      sync: async () => {},
      close: async () => {},
    };
  });
  const restoreStream = replacement(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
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
  const quarantine: { name: string; hash: string; bytes: number }[] = [];
  const storage = {
    verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
    dir: async (parts: string[]) => join("virtual", ...parts),
    publish: async (parts: string[], name: string, bytes: Buffer) => {
      const hash = digest(bytes);
      const path = join("virtual", ...parts, name);
      const existing = files.get(path);
      if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
      files.set(path, Buffer.from(bytes));
      if (parts[0] === "Quarantine") quarantine.push({ name, hash, bytes: bytes.length });
      else published.push({ parts: [...parts], name, hash, bytes: bytes.length });
      return path;
    },
    intake: async (name: string) => {
      const path = join("virtual", "Downloads", "Complete", name);
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
  };
  return { storage: storage as unknown as Storage, published, quarantine };
}

function readyBookQbit(raw: Buffer, name: string) {
  const calls: unknown[] = [];
  const qb = {
    managed: async (_storage: Storage, hash: string) => {
      calls.push(["managed", hash]);
      return {
        t: { state: "downloading", hash },
        files: [{ name, index: 0, size: raw.length, priority: 1, progress: 1 }],
      };
    },
    stage: async () => {
      throw Error("UNEXPECTED_STAGE");
    },
    start: async () => {
      throw Error("UNEXPECTED_START");
    },
    stop: async (_storage: Storage, hash: string) => {
      calls.push(["stop", hash]);
    },
  } as unknown as QBittorrent;
  return { qb, calls };
}

test("isolated /collection keeps sparse Absolute Batman issues gap-free, scopes actors and refresh preserves progress", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const requests = new Requests(state);
    const ask = (actor: string, text: string, mid: string = crypto.randomUUID()) =>
      requests.handle(actor, mid, text);
    const owner = "telegram:42";
    const other = "telegram:99";
    const ownerIssueOne = crypto.randomUUID();
    const ownerIssueTwentyFive = crypto.randomUUID();
    const otherIssueTwentyFive = crypto.randomUUID();
    const assetOne = crypto.randomUUID();
    const assetTwentyFive = crypto.randomUUID();

    await state.tx(async (db) => {
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values('absolute','abs-1','issue','en',80,1,1,'2024-10-09',null)",
      );
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,$2,'absolute',1,$3)",
        [ownerIssueOne, owner, [1]],
      );
      await db.query(
        "insert into follows(actor,title,season,enabled,requested) values($1,'absolute',1,false,$2)",
        [owner, [1]],
      );
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes) values($1,'absolute',1,1,'available',$2)",
        [assetOne, 45_000_000],
      );
      await db.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id) values($1,$2,$3,$4,$5,$6)",
        [
          assetOne,
          "a".repeat(64),
          PRIVATE_SOURCE + "/Absolute Batman 001.cbz",
          45_000_000,
          {},
          "abs-1",
        ],
      );
      await db.query("insert into reading_order(title,unit,edition) values('absolute',1,'abs-1')");
    });
    await recordProgress(state, assetOne, 5, false, owner);

    let before = await snapshot(state);
    const first = await ask(owner, "/collection Absolute Batman");
    assert.match(first.text, /Absolute Batman \(2024, comic\) · season 1 · advisory only/);
    assert.match(first.text, /Desired 1 · installed 1 · pending none · missing none/);
    assert.match(first.text, /No missing-unit or upgrade recommendations/);
    assert.match(first.text, /Release coverage has an unknown total/);
    assert.match(first.text, /installed issues are not counted as validated releases/);
    assert.ok(!/Missing unit/.test(first.text));
    assert.ok(!first.text.includes(PRIVATE_SOURCE));
    assert.equal(await snapshot(state), before);

    await state.tx(async (db) => {
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values" +
          "('absolute','abs-25','issue','en',80,25,25,'2025-01-01',null)," +
          "('absolute','abs-2-future','issue','en',99,2,2,'2999-01-01',null)," +
          "('absolute','abs-24-annual','annual','en',99,24,24,'2025-01-01',null)",
      );
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,$2,'absolute',1,$3)",
        [otherIssueTwentyFive, other, [25]],
      );
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes) values($1,'absolute',1,25,'available',$2)",
        [assetTwentyFive, 46_000_000],
      );
      await db.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id) values($1,$2,$3,$4,$5,$6)",
        [
          assetTwentyFive,
          "b".repeat(64),
          PRIVATE_SOURCE + "/Absolute Batman 025.cbz",
          46_000_000,
          {},
          "abs-25",
        ],
      );
    });

    before = await snapshot(state);
    const ownerSparse = await ask(owner, "/collection Absolute Batman");
    assert.match(ownerSparse.text, /Desired 1,25 · installed 1 · pending none · missing 25/);
    assert.match(
      ownerSparse.text,
      /Edition missing unit 25: eligible edition abs-25 \(quality 80\).*units 25 for review/,
    );
    assert.match(ownerSparse.text, /Release coverage has an unknown total/);
    assert.ok(!/missing 2\b|missing 2-24|2-24/.test(ownerSparse.text));
    assert.ok(!/Missing unit 2(?:-|:|\b)/.test(ownerSparse.text));
    assert.ok(!ownerSparse.text.includes("abs-2-future"));
    assert.ok(!ownerSparse.text.includes("abs-24-annual"));
    assert.ok(!ownerSparse.text.includes(PRIVATE_SOURCE));
    assert.equal(await snapshot(state), before);

    const isolated = await ask(other, "/collection Absolute Batman");
    assert.match(isolated.text, /Desired 1,25 · installed 25 · pending none · missing 1/);
    assert.match(isolated.text, /Edition missing unit 1: eligible edition abs-1 \(quality 80\)/);
    assert.ok(!/Missing unit 2(?:-|:|\b)|2-24/.test(isolated.text));
    assert.ok(!isolated.text.includes(PRIVATE_SOURCE));
    assert.equal(await snapshot(state), before);

    await state.tx((db) =>
      db.query(
        "insert into requests(id,actor,title,season,units) values($1,$2,'absolute',1,$3)",
        [ownerIssueTwentyFive, owner, [25]],
      ),
    );
    before = await snapshot(state);
    const later = await ask(owner, "/collection Absolute Batman");
    assert.match(later.text, /Desired 1,25 · installed 1,25 · pending none · missing none/);
    assert.match(later.text, /No missing-unit or upgrade recommendations/);
    assert.ok(!/Missing unit 2(?:-|:|\b)|2-24/.test(later.text));
    assert.ok(!later.text.includes("abs-2-future"));
    assert.ok(!later.text.includes("abs-24-annual"));
    assert.ok(!later.text.includes(PRIVATE_SOURCE));
    assert.equal(await snapshot(state), before);

    // Catalog refresh keeps validated counts/completion, aliases, installed files and reading progress.
    const refreshId = "mangabaka:5380";
    const refreshTitle: Title = {
      id: refreshId,
      name: "Yu Yu Hakusho",
      year: 1990,
      kind: "manga",
      aliases: ["Old Alias"],
      units: [1, 25],
      released: 2,
      firstVolume: [1],
      volumesOnly: true,
      artwork: ["https://images.mangabaka.dev/example/old"],
      finished: true,
    };
    const refreshAsset = crypto.randomUUID();
    await state.tx(async (db) => {
      await state.put(db, refreshTitle);
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,'ed-1','volume','en',80,1,1,'1991-01-01',1)",
        [refreshId],
      );
      await db.query(
        "insert into assets(id,title,season,unit,state,bytes) values($1,$2,1,1,'available',7000)",
        [refreshAsset, refreshId],
      );
      await db.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,edition_id) values($1,$2,$3,$4,$5,$6)",
        [
          refreshAsset,
          "c".repeat(64),
          PRIVATE_SOURCE + "/Refresh Run v1.cbz",
          7000,
          {},
          "ed-1",
        ],
      );
      await db.query(
        "insert into reading_order(title,unit,edition) values($1,1,'ed-1')",
        [refreshId],
      );
      await db.query(
        "insert into follows(actor,title,season,enabled,requested) values('local',$1,1,false,$2)",
        [refreshId, [1]],
      );
      await db.query(
        "insert into release_checks(title,season,checked,state) values($1,1,now(),'finished')",
        [refreshId],
      );
    });
    await recordProgress(state, refreshAsset, 7, false, "local");
    const beforeRefresh = await snapshot(state, REFRESH_TABLES);
    const refreshed = {
      id: refreshId,
      name: "Yu Yu Hakusho",
      year: 1990,
      kind: "manga",
      aliases: ["New Alias"],
      artwork: ["https://images.mangabaka.dev/example/new"],
      released: undefined,
      units: undefined,
      finished: undefined,
    } as unknown as Title;
    const result = await enrich(
      state,
      { search: async () => [refreshed] } satisfies MetadataProvider,
      "Yu Yu Hakusho",
    );
    assert.deepEqual(result, [{ id: refreshId, name: refreshTitle.name, year: refreshTitle.year }]);
    const saved = (
      await state.pool.query("select data from titles where id=$1", [refreshId])
    ).rows[0].data as Title;
    assert.deepEqual(saved.units, [1, 25]);
    assert.equal(saved.released, 2);
    assert.equal(saved.finished, true);
    assert.deepEqual(saved.firstVolume, [1]);
    assert.equal(saved.volumesOnly, true);
    assert.deepEqual(saved.aliases, ["Old Alias", "New Alias"]);
    assert.deepEqual(saved.artwork, ["https://images.mangabaka.dev/example/new"]);
    assert.deepEqual((await state.pool.query("select position,completed from progress where actor='local' and title=$1 and season=1 and unit=1", [refreshId])).rows, [
      { position: 7, completed: false },
    ]);
    assert.equal(await snapshot(state, REFRESH_TABLES), beforeRefresh);
  });
});

test("migration 0103 upgrades a pre-monitor schema, seeds legacy book follows and keeps safe baselines", async () => {
  const schema = generatedSchema();
  const admin = controlState();
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    const current = new State(schema);
    state = current;
    await current.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(772015)");
      await db.query(
        "create table if not exists migrations(name text primary key, hash text not null)",
      );
      for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) {
        if (file >= "0103_book_monitor.sql") break;
        const sql = await readFile("migrations/" + file, "utf8");
        await db.query(sql);
        await db.query("insert into migrations values($1,$2)", [
          file,
          digest(sql.replaceAll("\r\n", "\n")),
        ]);
      }
      for (const entry of catalog) await current.put(db, entry);
      await current.put(db, {
        id: "legacy-manga",
        name: "Legacy Lantern",
        year: 2026,
        kind: "manga",
        aliases: [],
        released: 2,
      });
    });
    const absent = await state.pool.query(
      "select c.oid from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and c.relname='book_monitors'",
      [schema],
    );
    assert.equal(absent.rowCount, 0);
    await state.tx(async (db) => {
      await db.query(
        "insert into follows(actor,title,season,enabled,requested) values" +
          "('legacy','absolute',1,true,$1),('legacy','legacy-manga',1,true,$2),('legacy','tmdb:1858',1,true,$3)",
        [[1], [1], [1]],
      );
    });
    await state.migrate();
    const migration = await state.pool.query(
      "select hash from migrations where name='0103_book_monitor.sql'",
    );
    assert.equal(migration.rowCount, 1);
    assert.match(migration.rows[0].hash, /^[a-f0-9]{64}$/);
    const monitors = await state.pool.query(
      "select actor,title,season,state,seen,complete,auto_acquire,checked,error from book_monitors order by title",
    );
    assert.deepEqual(
      monitors.rows.map((row) => ({
        actor: row.actor,
        title: row.title,
        season: row.season,
        state: row.state,
        seen: row.seen,
        complete: row.complete,
        autoAcquire: row.auto_acquire,
        checked: row.checked,
        error: row.error,
      })),
      [
        {
          actor: "legacy",
          title: "absolute",
          season: 1,
          state: "pending",
          seen: [],
          complete: false,
          autoAcquire: false,
          checked: null,
          error: null,
        },
        {
          actor: "legacy",
          title: "legacy-manga",
          season: 1,
          state: "pending",
          seen: [],
          complete: false,
          autoAcquire: false,
          checked: null,
          error: null,
        },
      ],
    );
    await assert.rejects(
      state.pool.query(
        "insert into book_monitors(actor,title,season,state) values('legacy','absolute',1,'bogus')",
      ),
      /book_monitors_state_check/,
    );

    const releases = new Releases(state, fetch, async (title) =>
      title.id === "absolute" ? [1, 25] : [1, 2, 3],
    );
    assert.equal(await releases.checkBooks(), 2);
    const requests = (
      await state.pool.query("select title,units from requests where actor='legacy' order by title")
    ).rows;
    assert.deepEqual(requests, [{ title: "legacy-manga", units: [3] }]);
    const legacySearch = (
      await state.pool.query(
        "select s.enabled from searches s join requests r on r.id=s.request where r.actor='legacy' and r.title='legacy-manga'",
      )
    ).rows;
    assert.deepEqual(legacySearch, [{ enabled: false }]);
    const legacyMonitors = (
      await state.pool.query(
        "select title,state,seen from book_monitors where actor='legacy' order by title",
      )
    ).rows;
    assert.deepEqual(legacyMonitors, [
      { title: "absolute", state: "active", seen: [1, 25] },
      { title: "legacy-manga", state: "active", seen: [1, 2, 3] },
    ]);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await dropOwnedSchema(admin, schema, created);
      } finally {
        await admin.close();
      }
    }
  }
});

test("finished four-issue series does not monitor or poll the book feed", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const title: Title = {
      id: "comic:finished-four",
      name: "Finished Four",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 4,
      finished: true,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);
    const offer = await ask("local", "Download Finished Four issue 1");
    assert.match(offer.text, /Finished Four \(2026, comic\)/);
    const first = await ask("local", "yes");
    assert.ok(first.request);
    const firstRequest = first.request;
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [firstRequest])).rows[0]
        .units,
      [1],
    );

    const passive = await ask("local", `/follow ${firstRequest}`);
    assert.match(passive.text, /Finished Four \(2026, comic\) is finished/);
    assert.match(passive.text, /complete/);
    assert.equal(passive.request, undefined);
    assert.equal((await state.pool.query("select count(*)::int as n from book_monitors")).rows[0].n, 0);
    assert.equal((await state.pool.query("select count(*)::int as n from requests")).rows[0].n, 1);

    const complete = await ask("local", `/follow ${firstRequest} complete`);
    assert.match(complete.text, /Complete request queued\. Finished Four/);
    assert.match(complete.text, /is finished; monitoring is not needed/);
    assert.ok(complete.request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [complete.request])).rows[0]
        .units,
      [2, 3, 4],
    );
    const follow = (
      await state.pool.query(
        "select enabled,requested from follows where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0];
    assert.deepEqual(follow, { enabled: false, requested: [1, 2, 3, 4] });
    const monitor = (
      await state.pool.query(
        "select state,complete,auto_acquire from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0];
    assert.deepEqual(monitor, { state: "finished", complete: false, auto_acquire: false });
    const assets = (
      await state.pool.query("select unit,state from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows;
    assert.deepEqual(assets, [
      { unit: 1, state: "needs_source" },
      { unit: 2, state: "needs_source" },
      { unit: 3, state: "needs_source" },
      { unit: 4, state: "needs_source" },
    ]);

    const calls: string[] = [];
    const releases = new Releases(state, (async (input) => {
      calls.push(String(input));
      throw Error("NO_BOOK_FEED_FOR_FINISHED_SERIES");
    }) as typeof fetch);
    await state.pool.query("update follows set checked=now()-interval '2 hours'");
    assert.equal(await releases.checkBooks(), 0);
    assert.deepEqual(calls, []);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from requests where title=$1", [title.id]))
        .rows[0].n,
      2,
    );
  });
});

test("isolated /follow and live checkBooks deduplicate manga and comic releases, keep late issues, unfollow and load the compiled adapter", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const comic: Title = {
      id: "comic:tide-ledger",
      name: "Tide Ledger",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    const manga: Title = {
      id: "manga:lantern-diary",
      name: "Lantern Diary",
      year: 2026,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await state.tx(async (db) => {
      await state.put(db, comic);
      await state.put(db, manga);
    });
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);

    const comicOffer = await ask("local", "Download Tide Ledger");
    assert.match(comicOffer.text, /Tide Ledger/);
    const comicAccepted = await ask("local", "yes");
    assert.ok(comicAccepted.request);
    const comicRequest = comicAccepted.request;
    const mangaOffer = await ask("local", "Download Lantern Diary sample");
    assert.match(mangaOffer.text, /Lantern Diary/);
    const mangaAccepted = await ask("local", "yes");
    assert.ok(mangaAccepted.request);
    const mangaRequest = mangaAccepted.request;

    assert.match(
      (await ask("telegram:99", `/follow ${comicRequest}`)).text,
      /No matching confirmed request/,
    );
    assert.match(
      (await ask("local", `/follow ${comicRequest.slice(0, 8)}`)).text,
      /Monitoring enabled\. Following Tide Ledger/,
    );
    assert.match(
      (await ask("local", `/follow ${mangaRequest}`)).text,
      /Monitoring enabled\. Following Lantern Diary/,
    );
    const monitorRows = (
      await state.pool.query(
        "select actor,title,state,seen,auto_acquire from book_monitors order by title",
      )
    ).rows;
    assert.deepEqual(monitorRows, [
      {
        actor: "local",
        title: comic.id,
        state: "active",
        seen: [1, 2],
        auto_acquire: true,
      },
      {
        actor: "local",
        title: manga.id,
        state: "active",
        seen: [1, 2],
        auto_acquire: true,
      },
    ]);

    let comicTitles = ["Tide Ledger #1 (2026)", "Tide Ledger #2 (2026)"];
    let mangaTitles = [
      "[ScanGroup] Lantern Diary - Chapter 1 [English]",
      "[ScanGroup] Lantern Diary - Chapter 2 [English]",
    ];
    const calls: string[] = [];
    const http = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      const parsed = new URL(url);
      if (parsed.origin === "https://getcomics.org") {
        assert.equal(parsed.pathname, "/");
        assert.equal(parsed.searchParams.get("s"), "Tide Ledger");
        assert.equal(parsed.searchParams.get("feed"), "rss2");
        return new Response(comicFeed(comicTitles), { status: 200 });
      }
      if (parsed.origin === "https://nyaa.si") {
        assert.equal(parsed.pathname, "/");
        assert.equal(parsed.searchParams.get("q"), "Lantern Diary");
        assert.equal(parsed.searchParams.get("c"), "3_1");
        assert.equal(parsed.searchParams.get("page"), "rss");
        return new Response(nyaaFeed(mangaTitles), { status: 200 });
      }
      throw Error("UNEXPECTED_BOOK_FEED_URL " + url);
    }) as typeof fetch;
    // No injected discovery: the compiled Releases module must load ./book-feed.js.
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query("update follows set checked=now()-interval '2 hours' where actor='local'");
    const requestUnits = async (title: string) =>
      (
        await state.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title],
        )
      ).rows.map((row) => row.units);
    const assetUnits = async (title: string) =>
      (
        await state.pool.query("select unit from assets where title=$1 order by unit", [title])
      ).rows.map((row) => row.unit);
    const monitorSeen = async (title: string) =>
      (
        await state.pool.query(
          "select state,seen from book_monitors where actor='local' and title=$1 and season=1",
          [title],
        )
      ).rows[0];

    // Initial scan uses baselines and creates no extra requests.
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2]]);
    assert.deepEqual(await assetUnits(comic.id), [1, 2]);
    assert.deepEqual(await assetUnits(manga.id), [1, 2]);
    assert.deepEqual(calls.sort(), [
      searchUrl("getcomics", "Tide Ledger", "1_2", true),
      searchUrl("nyaa", "Lantern Diary", "3_1", true),
      searchUrl("nyaa", "Weekly Viz, ShonenJump and MangaPlus Chapter Updates", "3_1", false),
      searchUrl("nyaa", "Weekly Viz, ShonenJump and MangaPlus Chapter Updates", "3_1", true),
      searchUrl("nyaa", "Weekly Viz", "3_1", false),
      searchUrl("nyaa", "Weekly Viz", "3_1", true),
    ]);

    // Exact new releases are requested without implying skipped units.
    comicTitles = ["Tide Ledger #1 (2026)", "Tide Ledger #2 (2026)", "Tide Ledger #4 (2026)"];
    mangaTitles = [
      "[ScanGroup] Lantern Diary - Chapter 1 [English]",
      "[ScanGroup] Lantern Diary - Chapter 2 [English]",
      "[ScanGroup] Lantern Diary - Chapter 5 [English]",
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2], [4]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2], [5]]);
    assert.deepEqual(await assetUnits(comic.id), [1, 2, 4]);
    assert.deepEqual(await assetUnits(manga.id), [1, 2, 5]);
    assert.deepEqual(await monitorSeen(comic.id), { state: "active", seen: [1, 2, 4] });
    assert.deepEqual(await monitorSeen(manga.id), { state: "active", seen: [1, 2, 5] });
    const newSearches = (
      await state.pool.query(
        "select r.title,s.enabled from searches s join requests r on r.id=s.request where r.actor='local' and r.units in ('{4}','{5}') order by r.title",
      )
    ).rows;
    assert.deepEqual(newSearches, [
      { title: comic.id, enabled: true },
      { title: manga.id, enabled: true },
    ]);

    // Repeating the scan must deduplicate both formats.
    await overdue();
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2], [4]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2], [5]]);
    assert.deepEqual(await assetUnits(comic.id), [1, 2, 4]);
    assert.deepEqual(await assetUnits(manga.id), [1, 2, 5]);

    // A later individual release behind the latest seen unit is still scheduled exactly.
    comicTitles = [
      "Tide Ledger #1 (2026)",
      "Tide Ledger #2 (2026)",
      "Tide Ledger #3 (2026)",
      "Tide Ledger #4 (2026)",
    ];
    mangaTitles = [
      "[ScanGroup] Lantern Diary - Chapter 1 [English]",
      "[ScanGroup] Lantern Diary - Chapter 2 [English]",
      "[ScanGroup] Lantern Diary - Chapter 4 [English]",
      "[ScanGroup] Lantern Diary - Chapter 5 [English]",
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2], [4], [3]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2], [5], [4]]);
    assert.deepEqual(await assetUnits(comic.id), [1, 2, 3, 4]);
    assert.deepEqual(await assetUnits(manga.id), [1, 2, 4, 5]);
    assert.deepEqual(await monitorSeen(comic.id), { state: "active", seen: [1, 2, 3, 4] });
    assert.deepEqual(await monitorSeen(manga.id), { state: "active", seen: [1, 2, 4, 5] });

    await overdue();
    assert.equal(await releases.checkBooks(), 2);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2], [4], [3]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2], [5], [4]]);

    assert.match(
      (await ask("local", `/unfollow ${comicRequest}`)).text,
      /Stopped monitoring\. Tide Ledger/,
    );
    assert.match(
      (await ask("local", `/unfollow ${mangaRequest}`)).text,
      /Stopped monitoring\. Lantern Diary/,
    );
    const stopped = (
      await state.pool.query(
        "select f.enabled,m.state from follows f join book_monitors m using(actor,title,season) where f.actor='local' order by f.title",
      )
    ).rows;
    assert.deepEqual(stopped, [
      { enabled: false, state: "stopped" },
      { enabled: false, state: "stopped" },
    ]);
    const callsBeforeUnfollow = calls.length;
    comicTitles.push("Tide Ledger #5 (2026)");
    mangaTitles.push("[ScanGroup] Lantern Diary - Chapter 6 [English]");
    await overdue();
    assert.equal(await releases.checkBooks(), 0);
    assert.equal(calls.length, callsBeforeUnfollow);
    assert.deepEqual(await requestUnits(comic.id), [[1, 2], [4], [3]]);
    assert.deepEqual(await requestUnits(manga.id), [[1, 2], [5], [4]]);
  });
});

test("isolated /follow, discovery, one-time approval, PixelDrain acquisition and normal intake for Absolute Batman #25", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const absolute = structuredClone(catalog.find((title) => title.id === "absolute")!);
    await state.tx((db) => state.put(db, absolute));
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);
    const offer = await ask("local", "Download Absolute Batman issue 1");
    assert.match(offer.text, /Absolute Batman \(2024, comic\)/);
    const accepted = await ask("local", "yes");
    assert.ok(accepted.request);
    const firstRequest = accepted.request;
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [firstRequest])).rows[0]
        .units,
      [1],
    );
    assert.match(
      (await ask("local", `/follow ${firstRequest.slice(0, 8)}`)).text,
      /Monitoring enabled\. Following Absolute Batman \(2024, comic\)/,
    );
    assert.deepEqual(
      (
        await state.pool.query(
          "select actor,title,state,seen,auto_acquire from book_monitors where actor='local'",
        )
      ).rows,
      [{ actor: "local", title: "absolute", state: "pending", seen: [], auto_acquire: true }],
    );

    const pages = [await syntheticJpeg("#102030"), await syntheticJpeg("#405060")];
    const base = "Absolute Batman 025 (2026) (Digital) (Shan-Empire)";
    const rawComic = syntheticCbz({
      [`${base}/`]: new Uint8Array(0),
      [`${base}/${base}-001.jpg`]: pages[0],
      [`${base}/${base}-002.jpg`]: pages[1],
    });
    const expected = await normalizeBook(rawComic, absolute, 25, true);
    const normalizedHash = digest(expected);
    const originalHash = digest(rawComic);
    let comicItems = Array.from({ length: 24 }, (_, index) => ({
      title: `Absolute Batman #${index + 1} (2024)`,
      slug: `absolute-batman-${index + 1}`,
      creator: "Shan-Empire",
    }));
    const liveToken = "AbCd+Ef:Gh=Ij_Kl-Mn0123456789";
    const liveDls = "https://getcomics.org/dls/opaqueSlug/" + liveToken;
    const httpCalls: { url: string; init?: RequestInit }[] = [];
    const http = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      httpCalls.push({ url, init });
      const parsed = new URL(url);
      if (
        parsed.origin === "https://getcomics.org" &&
        parsed.pathname === "/" &&
        parsed.searchParams.get("feed") === "rss2"
      ) {
        return new Response(comicFeedEntries(comicItems), { status: 200 });
      }
      if (url === "https://getcomics.org/dc/absolute-batman-25/") {
        return new Response(
          '<a class="button" href="' + liveDls + '"><span>PIXELDRAIN</span></a>',
          { status: 200 },
        );
      }
      if (url === liveDls) {
        assert.equal(init?.method, "GET");
        assert.equal(init?.redirect, "manual");
        assert.equal(init?.credentials, "omit");
        return new Response(null, {
          status: 302,
          headers: { location: "https://pixeldrain.com/u/Abs025" },
        });
      }
      if (url === "https://pixeldrain.com/api/file/Abs025/info") {
        assert.equal(init?.redirect, "error");
        return Response.json({
          id: "Abs025",
          name: base + ".cbz",
          size: rawComic.length,
          hash_sha256: originalHash,
        });
      }
      if (url === "https://pixeldrain.com/api/file/Abs025") {
        return new Response(rawComic, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw Error("UNEXPECTED_HTTP " + url);
    }) as typeof fetch;

    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title='absolute'",
      );
    const requestUnits = async () =>
      (
        await state.pool.query(
          "select units from requests where actor='local' and title='absolute' order by created,id",
        )
      ).rows.map((row) => row.units);
    const assetUnits = async () =>
      (
        await state.pool.query("select unit,state from assets where title='absolute' order by unit")
      ).rows;
    const monitorState = async () =>
      (
        await state.pool.query(
          "select state,seen from book_monitors where actor='local' and title='absolute'",
        )
      ).rows[0];

    // Baseline scan consumes the historical listing without backfilling #2-#24.
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1]]);
    assert.deepEqual(await assetUnits(), [{ unit: 1, state: "needs_source" }]);
    assert.deepEqual(await monitorState(), {
      state: "active",
      seen: Array.from({ length: 24 }, (_, index) => index + 1),
    });

    comicItems = [
      ...comicItems,
      {
        title: "Absolute Batman #25 (2026) (Digital)",
        slug: "absolute-batman-25",
        creator: "Shan-Empire",
      },
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1], [25]]);
    assert.deepEqual(await assetUnits(), [
      { unit: 1, state: "needs_source" },
      { unit: 25, state: "needs_source" },
    ]);
    const releaseRequest = (
      await state.pool.query(
        "select id from requests where actor='local' and title='absolute' and units='{25}'",
      )
    ).rows[0].id as string;
    assert.deepEqual(
      (await state.pool.query("select enabled from searches where request=$1", [releaseRequest]))
        .rows[0],
      { enabled: true },
    );

    // Repeating the scan deduplicates the new issue and never creates skipped units.
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1], [25]]);
    assert.deepEqual(await assetUnits(), [
      { unit: 1, state: "needs_source" },
      { unit: 25, state: "needs_source" },
    ]);

    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const discovery = new Discovery(state, http);
    const acquisition = new Acquisition(state, storage, undefined, http);
    const searches = new Searches(state, acquisition, discovery, async () => []);
    httpCalls.length = 0;
    await searches.run(releaseRequest);
    const review = (
      await state.pool.query("select phase,summary,enabled from searches where request=$1", [
        releaseRequest,
      ])
    ).rows[0];
    assert.equal(review.phase, "review");
    assert.equal(review.enabled, true);
    assert.match(review.summary, /Approve once with \/approve/);
    const found = (
      await state.pool.query(
        "select key,release,decision,accepted,pack,attempt from discoveries where request=$1 and decision->>'outcome'<>'reject'",
        [releaseRequest],
      )
    ).rows;
    assert.equal(found.length, 1);
    assert.equal(found[0].accepted, false);
    assert.equal(found[0].pack, false);
    assert.equal(found[0].decision.outcome, "review");
    assert.deepEqual(found[0].decision.units, [25]);
    assert.deepEqual(found[0].release.mirrors, ["pixeldrain:Abs025"]);
    assert.equal(found[0].release.provider, "getcomics");
    assert.equal(found[0].release.issuer, "Shan-Empire");
    assert.ok(
      httpCalls.some((call) => call.url === "https://getcomics.org/dc/absolute-batman-25/"),
    );
    assert.ok(httpCalls.some((call) => call.url === liveDls));
    assert.equal(JSON.stringify(found).includes(liveToken), false);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from acquisition_steps")).rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );

    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1], [25]]);

    const approved = await control(
      state.pool as unknown as PoolClient,
      "local",
      `/approve ${releaseRequest} ${found[0].key}`,
    );
    assert.match(approved, /^Approved /);
    assert.deepEqual(
      (
        await state.pool.query(
          "select enabled,phase,due<=now() as due from searches where request=$1",
          [releaseRequest],
        )
      ).rows[0],
      { enabled: true, phase: "transferring", due: true },
    );
    assert.equal(
      (
        await state.pool.query(
          "select accepted from discoveries where request=$1 and key=$2",
          [releaseRequest, found[0].key],
        )
      ).rows[0].accepted,
      true,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );

    httpCalls.length = 0;
    await withVirtualFs(files, async () => {
      await searches.run(releaseRequest);
    });
    const complete = (
      await state.pool.query("select phase,summary from searches where request=$1", [
        releaseRequest,
      ])
    ).rows[0];
    assert.equal(complete.phase, "transferring");
    assert.match(complete.summary, /Verified unit 25 queued for publication/);
    assert.equal(
      (
        await state.pool.query(
          "select a.state,s.hash,s.source_name,s.size_bytes from assets a join sources s on s.asset=a.id where a.title='absolute' and a.unit=25",
        )
      ).rows.length,
      1,
    );
    const source = (
      await state.pool.query(
        "select a.state,s.hash,s.source_name,s.size_bytes from assets a join sources s on s.asset=a.id where a.title='absolute' and a.unit=25",
      )
    ).rows[0];
    assert.equal(source.state, "queued");
    assert.equal(source.hash, normalizedHash);
    assert.equal(source.source_name, normalizedHash + ".cbz");
    assert.equal(Number(source.size_bytes), expected.length);
    assert.deepEqual(quarantine, []);
    assert.ok(
      published.some(
        (item) => item.name === normalizedHash + ".cbz" && item.parts.join("/") === "Downloads/Complete",
      ),
    );
    const stored = files.get(join("virtual", "Downloads", "Complete", normalizedHash + ".cbz"));
    assert.ok(stored);
    assert.equal(stored!.equals(expected), true);
    const info = await inspectBook(stored!);
    assert.equal(info.info.Series, "Absolute Batman");
    assert.equal(info.info.Number, 25);
    assert.equal(info.info.Year, 2024);
    assert.equal(info.info.LanguageISO, "en");
    assert.equal(
      httpCalls.filter((call) => call.url.startsWith("https://pixeldrain.com/")).length,
      2,
    );
    assert.ok(httpCalls.some((call) => call.url === "https://pixeldrain.com/api/file/Abs025/info"));
    assert.ok(httpCalls.some((call) => call.url === "https://pixeldrain.com/api/file/Abs025"));
    assert.deepEqual(await assetUnits(), [
      { unit: 1, state: "needs_source" },
      { unit: 25, state: "queued" },
    ]);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );
  });
});

test("isolated /follow, one-time approval and Nyaa acquisition preserve a single English chapter missing ComicInfo", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const lantern: Title = {
      id: "manga:lantern-diary",
      name: "Lantern Diary",
      year: 2026,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await state.tx((db) => state.put(db, lantern));
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);
    const offer = await ask("local", "Download Lantern Diary chapter 1");
    assert.match(offer.text, /Lantern Diary \(2026, manga\)/);
    const accepted = await ask("local", "yes");
    assert.ok(accepted.request);
    const firstRequest = accepted.request;
    assert.match(
      (await ask("local", `/follow ${firstRequest.slice(0, 8)}`)).text,
      /Monitoring enabled\. Following Lantern Diary \(2026, manga\)/,
    );
    let mangaTitles = [
      "[ScanGroup] Lantern Diary - Chapter 1 [English]",
      "[ScanGroup] Lantern Diary - Chapter 2 [English]",
    ];
    const httpCalls: string[] = [];
    const http = (async (input: string | URL | Request) => {
      const url = String(input);
      httpCalls.push(url);
      const parsed = new URL(url);
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/") {
        assert.equal(parsed.searchParams.get("c"), "3_1");
        return new Response(nyaaFeed(mangaTitles), { status: 200 });
      }
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/view/5002") {
        return new Response(
          '<div><b>Submitter:</b><a href="/user/uploader">uploader</a></div><div class="torrent-file-list"><ul><li>Lantern Diary c003.cbz</li></ul></div>',
          { status: 200 },
        );
      }
      throw Error("UNEXPECTED_HTTP " + url);
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title='manga:lantern-diary'",
      );
    const requestUnits = async () =>
      (
        await state.pool.query(
          "select units from requests where actor='local' and title='manga:lantern-diary' order by created,id",
        )
      ).rows.map((row) => row.units);

    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1]]);
    mangaTitles = [
      ...mangaTitles,
      "[ScanGroup] Lantern Diary - Chapter 3 [English]",
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1], [3]]);
    const releaseRequest = (
      await state.pool.query(
        "select id from requests where actor='local' and title='manga:lantern-diary' and units='{3}'",
      )
    ).rows[0].id as string;
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1], [3]]);

    const pages = [await syntheticJpeg("#aabbcc"), await syntheticJpeg("#ccbbaa")];
    const rawManga = syntheticCbz({
      "Lantern Diary c003/Lantern Diary c003-001.jpg": pages[0],
      "Lantern Diary c003/Lantern Diary c003-002.jpg": pages[1],
    });
    const expected = await normalizeBook(rawManga, lantern, 3, true);
    const normalizedHash = digest(expected);
    const files = new Map<string, Buffer>([
      [join("virtual", "Downloads", "Incomplete", "Lantern Diary c003.cbz"), rawManga],
    ]);
    const { storage, published, quarantine } = virtualStorage(files);
    const qbit = readyBookQbit(rawManga, "Lantern Diary c003.cbz");
    const discovery = new Discovery(state, http);
    const acquisition = new Acquisition(state, storage, qbit.qb, http);
    const searches = new Searches(state, acquisition, discovery, async () => []);
    httpCalls.length = 0;
    await searches.run(releaseRequest);
    const review = (
      await state.pool.query("select phase,summary from searches where request=$1", [
        releaseRequest,
      ])
    ).rows[0];
    assert.equal(review.phase, "review");
    assert.match(review.summary, /Approve once with \/approve/);
    const found = (
      await state.pool.query(
        "select key,release,decision,accepted,pack from discoveries where request=$1 and decision->>'outcome'<>'reject'",
        [releaseRequest],
      )
    ).rows;
    assert.equal(found.length, 1);
    assert.equal(found[0].accepted, false);
    assert.equal(found[0].pack, false);
    assert.equal(found[0].decision.outcome, "review");
    assert.deepEqual(found[0].decision.units, [3]);
    assert.equal(found[0].release.language, "en");
    assert.deepEqual(found[0].release.files, ["Lantern Diary c003.cbz"]);
    assert.equal(found[0].release.issuer, "uploader");
    assert.ok(
      httpCalls.some((call) => call === "https://nyaa.si/view/5002"),
      "compiled discovery must load the Nyaa detail page",
    );
    assert.equal(
      (await state.pool.query("select count(*)::int as n from acquisition_steps")).rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );

    const approved = await control(
      state.pool as unknown as PoolClient,
      "local",
      `/approve ${releaseRequest} ${found[0].key}`,
    );
    assert.match(approved, /^Approved /);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );
    httpCalls.length = 0;
    await withVirtualFs(files, async () => {
      await searches.run(releaseRequest);
    });
    const complete = (
      await state.pool.query("select phase,summary from searches where request=$1", [
        releaseRequest,
      ])
    ).rows[0];
    assert.equal(complete.phase, "transferring");
    assert.match(complete.summary, /Verified unit 3 queued for publication/);
    const source = (
      await state.pool.query(
        "select a.state,s.hash,s.source_name,s.size_bytes from assets a join sources s on s.asset=a.id where a.title='manga:lantern-diary' and a.unit=3",
      )
    ).rows[0];
    assert.equal(source.state, "queued");
    assert.equal(source.hash, normalizedHash);
    assert.equal(source.source_name, normalizedHash + ".cbz");
    assert.equal(Number(source.size_bytes), expected.length);
    assert.deepEqual(quarantine, []);
    assert.deepEqual(
      qbit.calls.filter((call) => Array.isArray(call) && call[0] === "stop"),
      [["stop", found[0].release.infoHash]],
    );
    assert.equal(
      files.get(join("virtual", "Downloads", "Incomplete", "Lantern Diary c003.cbz"))!.equals(rawManga),
      true,
    );
    const stored = files.get(join("virtual", "Downloads", "Complete", normalizedHash + ".cbz"));
    assert.ok(stored);
    assert.equal(stored!.equals(expected), true);
    assert.ok(
      published.some(
        (item) => item.name === normalizedHash + ".cbz" && item.parts.join("/") === "Downloads/Complete",
      ),
    );
    const info = await inspectBook(stored!);
    assert.equal(info.info.Series, "Lantern Diary");
    assert.equal(info.info.Number, 3);
    assert.equal(info.info.Year, 2026);
    assert.equal(info.info.LanguageISO, "en");
    assert.equal(
      (await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n,
      0,
    );
  });
});

test("isolated trusted source auto-acquires a followed new issue without /approve or /acquire and grants no new trust", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const title: Title = {
      id: "comic:night-watch",
      name: "Night Watch",
      year: 2026,
      kind: "comic",
      aliases: [],
      released: 2,
    };
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into trusted_sources(actor,kind,identity) values('local','comic','getcomics/Trusted Press')",
      );
    });
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);
    const offer = await ask("local", "Download Night Watch issue 1");
    assert.match(offer.text, /Night Watch \(2026, comic\)/);
    const accepted = await ask("local", "yes");
    assert.ok(accepted.request);
    const firstRequest = accepted.request;
    assert.match(
      (await ask("local", `/follow ${firstRequest.slice(0, 8)}`)).text,
      /Monitoring enabled\. Following Night Watch \(2026, comic\)/,
    );
    let comicItems = [
      { title: "Night Watch #1 (2026) (Digital)", slug: "night-watch-1", creator: "Trusted Press" },
      { title: "Night Watch #2 (2026) (Digital)", slug: "night-watch-2", creator: "Trusted Press" },
    ];
    const pages = [await syntheticJpeg("#334455"), await syntheticJpeg("#667788")];
    const base = "Night Watch 003 (2026) (Digital) (Trusted Press)";
    const rawComic = syntheticCbz({
      [`${base}/`]: new Uint8Array(0),
      [`${base}/${base}-001.jpg`]: pages[0],
      [`${base}/${base}-002.jpg`]: pages[1],
    });
    const expected = await normalizeBook(rawComic, title, 3, true);
    const normalizedHash = digest(expected);
    const originalHash = digest(rawComic);
    const httpCalls: string[] = [];
    const http = (async (input: string | URL | Request) => {
      const url = String(input);
      httpCalls.push(url);
      const parsed = new URL(url);
      if (
        parsed.origin === "https://getcomics.org" &&
        parsed.pathname === "/" &&
        parsed.searchParams.get("feed") === "rss2"
      ) {
        return new Response(comicFeedEntries(comicItems), { status: 200 });
      }
      if (url === "https://getcomics.org/dc/night-watch-3/") {
        return new Response(
          '<a class="button" href="https://getcomics.org/dls/TrustedToken12345"><span>PIXELDRAIN</span></a>',
          { status: 200 },
        );
      }
      if (url === "https://getcomics.org/dls/TrustedToken12345") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://pixeldrain.com/u/Trust3" },
        });
      }
      if (url === "https://pixeldrain.com/api/file/Trust3/info") {
        return Response.json({
          id: "Trust3",
          name: base + ".cbz",
          size: rawComic.length,
          hash_sha256: originalHash,
        });
      }
      if (url === "https://pixeldrain.com/api/file/Trust3") {
        return new Response(rawComic, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw Error("UNEXPECTED_HTTP " + url);
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title='comic:night-watch'",
      );
    assert.equal(await releases.checkBooks(), 1);
    comicItems = [
      ...comicItems,
      {
        title: "Night Watch #3 (2026) (Digital)",
        slug: "night-watch-3",
        creator: "Trusted Press",
      },
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const releaseRequest = (
      await state.pool.query(
        "select id from requests where actor='local' and title='comic:night-watch' and units='{3}'",
      )
    ).rows[0].id as string;
    assert.deepEqual(
      (await state.pool.query("select enabled from searches where request=$1", [releaseRequest]))
        .rows[0],
      { enabled: true },
    );
    const files = new Map<string, Buffer>();
    const { storage, published, quarantine } = virtualStorage(files);
    const discovery = new Discovery(state, http);
    const acquisition = new Acquisition(state, storage, undefined, http);
    const searches = new Searches(state, acquisition, discovery, async () => []);
    httpCalls.length = 0;
    await withVirtualFs(files, async () => {
      await searches.run(releaseRequest);
    });
    const search = (
      await state.pool.query("select phase,summary from searches where request=$1", [
        releaseRequest,
      ])
    ).rows[0];
    assert.equal(search.phase, "transferring");
    assert.match(search.summary, /Verified unit 3 queued for publication/);
    const found = (
      await state.pool.query(
        "select release,decision,accepted,pack from discoveries where request=$1 and decision->>'outcome'<>'reject'",
        [releaseRequest],
      )
    ).rows;
    assert.equal(found.length, 1);
    assert.equal(found[0].accepted, false);
    assert.equal(found[0].pack, false);
    assert.equal(found[0].decision.outcome, "review");
    assert.deepEqual(found[0].decision.units, [3]);
    assert.equal(found[0].release.issuer, "Trusted Press");
    assert.ok(httpCalls.some((call) => call === "https://pixeldrain.com/api/file/Trust3/info"));
    assert.ok(httpCalls.some((call) => call === "https://pixeldrain.com/api/file/Trust3"));
    const source = (
      await state.pool.query(
        "select a.state,s.hash,s.source_name,s.size_bytes from assets a join sources s on s.asset=a.id where a.title='comic:night-watch' and a.unit=3",
      )
    ).rows[0];
    assert.equal(source.state, "queued");
    assert.equal(source.hash, normalizedHash);
    assert.equal(source.source_name, normalizedHash + ".cbz");
    assert.equal(Number(source.size_bytes), expected.length);
    assert.deepEqual(quarantine, []);
    assert.ok(
      published.some(
        (item) => item.name === normalizedHash + ".cbz" && item.parts.join("/") === "Downloads/Complete",
      ),
    );
    assert.deepEqual(
      (await state.pool.query("select actor,kind,identity from trusted_sources")).rows,
      [{ actor: "local", kind: "comic", identity: "getcomics/Trusted Press" }],
    );
  });
});

test("isolated PostgreSQL upgrade baselines old pack inventory then schedules only 121 from a new immutable pack hash across failure, replay and restart", async () => {
  await withSchema(async (state, schema) => {
    const title: Title = {
      id: "manga:pack-shift",
      name: "Pack Shift",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (actor: string, text: string) =>
      requests.handle(actor, crypto.randomUUID(), text);
    const offer = await ask("local", "Download Pack Shift sample");
    assert.match(offer.text, /Pack Shift/);
    const accepted = await ask("local", "yes");
    assert.ok(accepted.request);
    assert.match(
      (await ask("local", `/follow ${String(accepted.request).slice(0, 8)}`)).text,
      /Monitoring enabled/,
    );
    const oldHash = "a".repeat(40);
    const newHash = "b".repeat(40);
    const item = (id: number, hash: string, name: string) =>
      `<item><title>${xml(name)}</title><guid isPermaLink="true">https://nyaa.si/view/${id}</guid>` +
      `<nyaa:infoHash>${hash}</nyaa:infoHash><nyaa:categoryId>3_1</nyaa:categoryId>` +
      `<nyaa:size>1.8 GiB</nyaa:size><nyaa:seeders>5</nyaa:seeders></item>`;
    const oldTitle = "Pack Shift v01-07,057-120 (2025) (Digital) (Group)";
    const newTitle = "Pack Shift v01-07,066-121 (2025) (Digital) (Group)";
    const detail = (units: number[]) =>
      '<div class="torrent-file-list"><ul>' +
      units.map((n) => `<li>Pack Shift ${n}.cbz (7.1 MiB)</li>`).join("") +
      "</ul></div>";
    const oldUnits = Array.from({ length: 64 }, (_, i) => 57 + i);
    const newUnits = Array.from({ length: 56 }, (_, i) => 66 + i);
    let mode: "old" | "failed" | "recovered" = "old";
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/") {
        assert.equal(parsed.searchParams.get("c"), "3_1");
        const feed =
          mode === "old"
            ? `<rss><channel><title>Nyaa</title>${item(6101, oldHash, oldTitle)}</channel></rss>`
            : `<rss><channel><title>Nyaa</title>${item(6202, newHash, newTitle)}</channel></rss>`;
        return new Response(feed, { status: 200 });
      }
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/view/6101")
        return new Response(detail(oldUnits), { status: 200 });
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/view/6202") {
        if (mode === "failed") return new Response("unavailable", { status: 503 });
        return new Response(detail(newUnits), { status: 200 });
      }
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const overdue = (target: State = state) =>
      target.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    const units = async (target: State = state) =>
      (
        await target.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units);
    const monitor = async (target: State = state) =>
      (
        await target.pool.query(
          "select state,seen,pack_state from book_monitors where actor='local' and title=$1 and season=1",
          [title.id],
        )
      ).rows[0];
    const assets = async (target: State = state) =>
      (
        await target.pool.query("select unit from assets where title=$1 order by unit", [title.id])
      ).rows.map((row) => row.unit);

    let releases = new Releases(state, http);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const baseline = await monitor();
    assert.equal(baseline.state, "active");
    assert.deepEqual(await units(), [[1, 2]]);
    assert.equal(baseline.seen.includes(57), false);
    assert.equal(baseline.seen.includes(120), false);
    assert.equal(baseline.pack_state.cutoff, 120);
    assert.equal(baseline.pack_state.mode, "follow");
    assert.equal(baseline.pack_state.inventory.includes("hash:" + oldHash), true);

    // The immutable listing is replaced by a new ref/hash whose detail fails.
    mode = "failed";
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2]]);
    const failed = await monitor();
    assert.equal(failed.seen.includes(121), false);
    assert.equal(Object.hasOwn(failed.pack_state.packs, "hash:" + newHash), false);

    // Recovery must notice only chapter 121; historical 66-120 stay baseline.
    mode = "recovered";
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2], [121]]);
    assert.deepEqual(await assets(), [1, 2, 121]);
    const recovered = await monitor();
    assert.equal(recovered.seen.includes(121), true);
    assert.deepEqual(recovered.pack_state.packs["hash:" + newHash].slice(-1), [121]);

    // Replay and a fresh State/process restart remain idempotent.
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2], [121]]);
    const restarted = new State(schema);
    try {
      await overdue(restarted);
      const restartedReleases = new Releases(restarted, http);
      assert.equal(await restartedReleases.checkBooks(), 1);
      assert.deepEqual(await units(restarted), [[1, 2], [121]]);
      assert.deepEqual(await assets(restarted), [1, 2, 121]);
      const after = await monitor(restarted);
      assert.equal(after.seen.includes(121), true);
      assert.equal(Object.hasOwn(after.pack_state.packs, "hash:" + oldHash), true);
      assert.equal(Object.hasOwn(after.pack_state.packs, "hash:" + newHash), true);
    } finally {
      await restarted.close();
    }
  });
});

test("isolated PostgreSQL pre-0104 upgrade with old pack seen schedules only 121 from the replacement immutable pack after failure and recovery", async () => {
  const schema = generatedSchema();
  const admin = controlState();
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query("create schema " + schema);
    created = true;
    state = new State(schema);
    const title: Title = {
      id: "manga:legacy-pack-shift",
      name: "Legacy Pack Shift",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await state.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(772015)");
      await db.query(
        "create table if not exists migrations(name text primary key, hash text not null)",
      );
      for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) {
        if (file >= "0104_book_pack_baseline.sql") break;
        const sql = await readFile("migrations/" + file, "utf8");
        await db.query(sql);
        await db.query("insert into migrations values($1,$2)", [
          file,
          digest(sql.replaceAll("\r\n", "\n")),
        ]);
      }
      await state!.put(db, title);
    });
    const oldUnits = Array.from({ length: 64 }, (_, i) => 57 + i);
    await state.tx(async (db) => {
      await db.query(
        "insert into follows(actor,title,season,enabled,requested) values('local',$1,1,true,$2)",
        [title.id, [1,2]],
      );
      await db.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire) values('local',$1,1,'active',$2,false,true)",
        [title.id, [1, 2, ...oldUnits]],
      );
    });
    await state.migrate();
    const newHash = "c".repeat(40);
    const newUnits = Array.from({ length: 56 }, (_, i) => 66 + i);
    const newTitle = "Legacy Pack Shift v01-07,066-121 (2025) (Digital) (Group)";
    let fail = true;
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/") {
        const feed =
          `<rss><channel><title>Nyaa</title><item><title>${xml(newTitle)}</title>` +
          `<guid isPermaLink="true">https://nyaa.si/view/6303</guid><nyaa:infoHash>${newHash}</nyaa:infoHash>` +
          `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>1.8 GiB</nyaa:size><nyaa:seeders>5</nyaa:seeders></item></channel></rss>`;
        return new Response(feed, { status: 200 });
      }
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/view/6303") {
        if (fail) return new Response("unavailable", { status: 503 });
        const detail =
          '<div class="torrent-file-list"><ul>' +
          newUnits.map((n) => `<li>Legacy Pack Shift ${n}.cbz (7.1 MiB)</li>`).join("") +
          "</ul></div>";
        return new Response(detail, { status: 200 });
      }
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const overdue = () =>
      state!.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    const releases = new Releases(state, http);
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from requests")).rows[0].n,
      0,
    );
    const failed = (
      await state.pool.query(
        "select seen,pack_state from book_monitors where actor='local' and title=$1",
        [title.id],
      )
    ).rows[0];
    assert.equal(failed.seen.includes(121), false);
    fail = false;
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(
      (
        await state.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units),
      [[121]],
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(
      (
        await state.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units),
      [[121]],
    );
  } finally {
    try {
      if (state) await state.close();
    } finally {
      await dropOwnedSchema(admin, schema, created);
      await admin.close();
    }
  }
});


test("isolated PostgreSQL deterministic pack historical cutoff keeps late standalone gaps and fresh follow baseline", async () => {
  const packHttp = () => {
    let pack: { id: number; hash: string; name: string; units: number[] | null } = {
      id: 0,
      hash: "",
      name: "",
      units: [],
    };
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/") {
        const item =
          `<item><title>${xml(pack.name)}</title><guid isPermaLink="true">https://nyaa.si/view/${pack.id}</guid>` +
          `<nyaa:infoHash>${pack.hash}</nyaa:infoHash><nyaa:categoryId>3_1</nyaa:categoryId>` +
          `<nyaa:size>1.8 GiB</nyaa:size><nyaa:seeders>5</nyaa:seeders></item>`;
        return new Response(`<rss><channel><title>Nyaa</title>${item}</channel></rss>`, {
          status: 200,
        });
      }
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === `/view/${pack.id}`) {
        if (pack.units === null) return new Response("unavailable", { status: 503 });
        const series = pack.name.split(" v")[0];
        const detail =
          '<div class="torrent-file-list"><ul>' +
          pack.units.map((n) => `<li>${xml(series)} ${n}.cbz (7.1 MiB)</li>`).join("") +
          "</ul></div>";
        return new Response(detail, { status: 200 });
      }
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    return {
      http,
      set(id: number, hash: string, name: string, units: number[] | null) {
        pack = { id, hash, name, units };
      },
    };
  };
  const scenario = async (
    name: string,
    seen: number[],
    steps: (context: {
      state: State;
      schema: string;
      setPack: (id: number, hash: string, title: string, units: number[] | null) => void;
      releases: (target?: State) => Releases;
      overdue: (target?: State) => Promise<unknown>;
      units: (target?: State) => Promise<number[][]>;
      assets: (target?: State) => Promise<number[]>;
      monitor: (target?: State) => Promise<{ seen: number[]; pack_state: Record<string, unknown> }>;
    }) => Promise<void>,
  ) => {
    const title: Title = {
      id: "manga:" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name,
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await withPreUpgrade(title, seen, async (state, schema) => {
      const feed = packHttp();
      const overdue = (target: State = state) =>
        target.pool.query(
          "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
          [title.id],
        );
      const units = async (target: State = state) =>
        (
          await target.pool.query(
            "select units from requests where actor='local' and title=$1 order by created,id",
            [title.id],
          )
        ).rows.map((row) => row.units);
      const assets = async (target: State = state) =>
        (
          await target.pool.query("select unit from assets where title=$1 order by unit", [title.id])
        ).rows.map((row) => row.unit);
      const monitor = async (target: State = state) =>
        (
          await target.pool.query(
            "select seen,pack_state from book_monitors where actor='local' and title=$1 and season=1",
            [title.id],
          )
        ).rows[0];
      await steps({
        state,
        schema,
        setPack: (id, hash, title, units) => feed.set(id, hash, title, units),
        releases: (target: State = state) => new Releases(target, feed.http),
        overdue,
        units,
        assets,
        monitor,
      });
    });
  };

  await scenario("Cutoff Alpha", [1, 2, 3, 120], async (c) => {
    const releases = c.releases();
    c.setPack(
      8101,
      "1".repeat(40),
      "Cutoff Alpha v01-07,057-120 (2025) (Digital) (Group)",
      Array.from({ length: 64 }, (_, i) => 57 + i),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), []);
    assert.deepEqual((await c.monitor()).seen, [1, 2, 3, 120]);
    assert.equal((await c.monitor()).pack_state.cutoff, 120);
    c.setPack(
      8102,
      "2".repeat(40),
      "Cutoff Alpha v01-07,030-080 (2025) (Digital) (Group)",
      Array.from({ length: 51 }, (_, i) => 30 + i),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), []);
    c.setPack(
      8103,
      "3".repeat(40),
      "Cutoff Alpha v01-07,001-121 (2025) (Digital) (Group)",
      Array.from({ length: 121 }, (_, i) => i + 1),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), [[121]]);
    assert.deepEqual(await c.assets(), [121]);
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), [[121]]);
    const restarted = new State(c.schema);
    try {
      await c.overdue(restarted);
      const restartedReleases = c.releases(restarted);
      assert.equal(await restartedReleases.checkBooks(), 1);
      assert.deepEqual(await c.units(restarted), [[121]]);
      assert.deepEqual(await c.assets(restarted), [121]);
    } finally {
      await restarted.close();
    }
  });

  await scenario("Cutoff Beta", [1, 2, 3, 80], async (c) => {
    const releases = c.releases();
    c.setPack(
      8201,
      "4".repeat(40),
      "Cutoff Beta v01-07,057-080 (2025) (Digital) (Group)",
      Array.from({ length: 24 }, (_, i) => 57 + i),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), []);
    c.setPack(
      8202,
      "5".repeat(40),
      "Cutoff Beta v01-07,030-081 (2025) (Digital) (Group)",
      Array.from({ length: 52 }, (_, i) => 30 + i),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), [[81]]);
    assert.deepEqual(await c.assets(), [81]);
  });

  await scenario("Cutoff Gamma One", [1, 2, 3, 120], async (c) => {
    const releases = c.releases();
    c.setPack(
      8301,
      "6".repeat(40),
      "Cutoff Gamma One v01-07,066-121 (2025) (Digital) (Group)",
      Array.from({ length: 56 }, (_, i) => 66 + i),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), [[121]]);
    assert.deepEqual(await c.assets(), [121]);
  });

  await scenario("Cutoff Gamma Two", [1, 2, 3, 120], async (c) => {
    const releases = c.releases();
    c.setPack(
      8302,
      "7".repeat(40),
      "Cutoff Gamma Two v01-07,001-121 (2025) (Digital) (Group)",
      null,
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), []);
    assert.equal((await c.monitor()).seen.includes(121), false);
    c.setPack(
      8302,
      "7".repeat(40),
      "Cutoff Gamma Two v01-07,001-121 (2025) (Digital) (Group)",
      Array.from({ length: 121 }, (_, i) => i + 1),
    );
    await c.overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await c.units(), [[121]]);
    assert.deepEqual(await c.assets(), [121]);
  });

  await scenario(
    "Cutoff Delta",
    [1, 2, 3, ...Array.from({ length: 24 }, (_, i) => 57 + i)],
    async (c) => {
      const releases = c.releases();
      c.setPack(
        8401,
        "8".repeat(40),
        "Cutoff Delta v01-07,030-081 (2025) (Digital) (Group)",
        null,
      );
      await c.overdue();
      assert.equal(await releases.checkBooks(), 1);
      assert.deepEqual(await c.units(), []);
      c.setPack(
        8401,
        "8".repeat(40),
        "Cutoff Delta v01-07,030-081 (2025) (Digital) (Group)",
        Array.from({ length: 52 }, (_, i) => 30 + i),
      );
      await c.overdue();
      assert.equal(await releases.checkBooks(), 1);
      assert.deepEqual(await c.units(), [[81]]);
      assert.deepEqual(await c.assets(), [81]);
    },
  );

  await scenario(
    "Cutoff Epsilon",
    [1, 2, 3, ...Array.from({ length: 53 }, (_, i) => 57 + i)],
    async (c) => {
      const releases = c.releases();
      c.setPack(
        8501,
        "9".repeat(40),
        "Cutoff Epsilon v01-07,066-121 (2025) (Digital) (Group)",
        null,
      );
      await c.overdue();
      assert.equal(await releases.checkBooks(), 1);
      assert.deepEqual(await c.units(), []);
      c.setPack(
        8501,
        "9".repeat(40),
        "Cutoff Epsilon v01-07,066-121 (2025) (Digital) (Group)",
        Array.from({ length: 56 }, (_, i) => 66 + i),
      );
      await c.overdue();
      assert.equal(await releases.checkBooks(), 1);
      assert.deepEqual(await c.units(), [
        [110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121],
      ]);
      assert.deepEqual(await c.assets(), [
        110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121,
      ]);
    },
  );

  await withSchema(async (state, schema) => {
    const title: Title = {
      id: "manga:cutoff-follow",
      name: "Cutoff Follow",
      year: 2025,
      kind: "manga",
      aliases: [],
      released: 2,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (text: string) => requests.handle("local", crypto.randomUUID(), text);
    const offer = await ask("Download Cutoff Follow sample");
    assert.match(offer.text, /Cutoff Follow/);
    const accepted = await ask("yes");
    assert.ok(accepted.request);
    assert.match(
      (await ask(`/follow ${String(accepted.request).slice(0, 8)}`)).text,
      /Monitoring enabled/,
    );
    const feed = packHttp();
    const releases = new Releases(state, feed.http);
    const overdue = (target: State = state) =>
      target.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    const units = async (target: State = state) =>
      (
        await target.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units);
    const monitor = async (target: State = state) =>
      (
        await target.pool.query(
          "select seen,pack_state from book_monitors where actor='local' and title=$1 and season=1",
          [title.id],
        )
      ).rows[0];
    feed.set(
      8601,
      "a".repeat(40),
      "Cutoff Follow v01-07,057-120 (2025) (Digital) (Group)",
      Array.from({ length: 64 }, (_, i) => 57 + i),
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2]], "fresh follow baselines initial pack inventory without backlog");
    assert.deepEqual((await monitor()).seen, [1, 2]);
    assert.equal((await monitor()).pack_state.cutoff, 120);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2]]);

    const standaloneHttp = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/") {
        const item =
          `<item><title>Cutoff Follow - Chapter 60 [English]</title>` +
          `<guid isPermaLink="true">https://nyaa.si/view/8602</guid><nyaa:infoHash>${"d".repeat(40)}</nyaa:infoHash>` +
          `<nyaa:categoryId>3_1</nyaa:categoryId><nyaa:size>7.3 MiB</nyaa:size><nyaa:seeders>5</nyaa:seeders></item>`;
        return new Response(`<rss><channel><title>Nyaa</title>${item}</channel></rss>`, {
          status: 200,
        });
      }
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const gapReleases = new Releases(state, standaloneHttp);
    await overdue();
    assert.equal(await gapReleases.checkBooks(), 1);
    assert.deepEqual(await units(), [[1, 2], [60]]);
    assert.equal((await monitor()).seen.includes(60), true);
    assert.equal((await monitor()).seen.includes(61), false);

    const restarted = new State(schema);
    try {
      feed.set(
        8603,
        "e".repeat(40),
        "Cutoff Follow v01-07,001-121 (2025) (Digital) (Group)",
        Array.from({ length: 121 }, (_, i) => i + 1),
      );
      await overdue(restarted);
      const restartedReleases = new Releases(restarted, feed.http);
      assert.equal(await restartedReleases.checkBooks(), 1);
      assert.deepEqual(await units(restarted), [[1, 2], [60], [121]]);
      await overdue(restarted);
      assert.equal(await restartedReleases.checkBooks(), 1);
      assert.deepEqual(await units(restarted), [[1, 2], [60], [121]]);
    } finally {
      await restarted.close();
    }
  });
});

test("isolated future-only publication floor suppresses historical uploads and queues 144 once over synthetic HTTP", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const title: Title = {
      id: "manga:future-floor",
      name: "Future Floor",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const offer = await requests.handle(
      "local",
      crypto.randomUUID(),
      "Download Future Floor future only",
    );
    assert.match(offer.text, /future chapters only \+ monitor/);
    const accepted = await requests.handle("local", crypto.randomUUID(), "yes");
    assert.equal(accepted.request, undefined);
    const monitor = async () =>
      (
        await state.pool.query(
          "select state,seen,publication_floor,future_only from book_monitors where actor='local' and title=$1 and season=1",
          [title.id],
        )
      ).rows[0];
    const initial = await monitor();
    assert.equal(initial.future_only, true);
    assert.equal(initial.publication_floor, 143);
    assert.deepEqual(initial.seen, []);

    let titles: string[] = [];
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/")
        return new Response(nyaaFeed(titles), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    const queued = async () =>
      (
        await state.pool.query(
          "select r.units from requests r join titles t on t.id=r.title where r.actor='local' and t.id=$1 order by r.created",
          [title.id],
        )
      ).rows.map((row) => row.units as number[]);
    const assetCount = async () =>
      Number(
        (
          await state.pool.query(
            "select count(*)::int as n from assets where title=$1 and season=1",
            [title.id],
          )
        ).rows[0].n,
      );

    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.equal((await monitor()).publication_floor, 143);
    assert.deepEqual(await queued(), []);
    titles = Array.from(
      { length: 50 },
      (_, index) => `Future Floor - Chapter ${index + 1} [English]`,
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await queued(), []);
    assert.equal(await assetCount(), 0);
    titles = ["Future Floor - Chapter 121 [English]"];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await queued(), []);
    assert.equal(await assetCount(), 0);
    titles = ["Future Floor - Chapter 144 [English]"];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await queued(), [[144]]);
    assert.equal(await assetCount(), 1);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await queued(), [[144]]);
    assert.equal(await assetCount(), 1);
    const request144 = (
      await state.pool.query(
        "select r.id, s.revision from requests r join searches s on s.request=r.id where r.title=$1 and r.units=$2",
        [title.id, [144]],
      )
    ).rows[0];
    assert.ok(request144);
    await state.pool.query(
      "update searches set phase='expired', expires=now()-interval '1 day' where request=$1",
      [request144.id],
    );
    await state.pool.query(
      `insert into content_rejections
         (request,title_id,season,provider,ref,release_name,code,reason)
       select $1,title,season,'getcomics','/old/','Future Floor #144','BAD_METADATA','wrong issue'
       from requests where id=$1`,
      [request144.id],
    );
    titles = [
      "Future Floor - Chapter 144 [English]",
      "Future Floor - Chapter 145 [English]",
    ];
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const revived = (
      await state.pool.query(
        "select phase, revision from searches where request=$1",
        [request144.id],
      )
    ).rows[0];
    assert.equal(revived.phase, "searching");
    assert.equal(Number(revived.revision), Number(request144.revision) + 1);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int n from content_rejections where request=$1",
          [request144.id],
        )
      ).rows[0].n,
      0,
    );
    assert.deepEqual(await queued(), [[144], [145]]);
    assert.equal(await assetCount(), 2);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await queued(), [[144], [145]]);
    assert.equal(
      Number(
        (
          await state.pool.query("select revision from searches where request=$1", [
            request144.id,
          ])
        ).rows[0].revision,
      ),
      Number(request144.revision) + 1,
      "active reactivated search is deduplicated",
    );
  });
});

test("isolated future-only unknown endpoint baselines historical uploads without flooding", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const title: Title = {
      id: "manga:future-unknown",
      name: "Future Unknown",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const offer = await requests.handle(
      "local",
      crypto.randomUUID(),
      "Download Future Unknown future only",
    );
    assert.match(offer.text, /future chapters only \+ monitor/);
    await requests.handle("local", crypto.randomUUID(), "yes");
    let titles: string[] = [];
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/")
        return new Response(nyaaFeed(titles), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    titles = Array.from(
      { length: 50 },
      (_, index) => `Future Unknown - Chapter ${index + 1} [English]`,
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const requestsCount = Number(
      (
        await state.pool.query("select count(*)::int as n from requests where title=$1", [title.id])
      ).rows[0].n,
    );
    assert.equal(requestsCount, 0);
    assert.equal(
      Number(
        (
          await state.pool.query("select count(*)::int as n from assets where title=$1", [title.id])
        ).rows[0].n,
      ),
      0,
    );
  });
});

test("isolated late chapter 121 after 30-day expiry reactivates missing acquisition once without reviving cancellation", async () => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const title: Title = {
      id: "manga:late-expiry",
      name: "Late Expiry",
      year: 2024,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 143, finished: false, source: "mangabaka" },
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const offer = await requests.handle("local", crypto.randomUUID(), "Download Late Expiry");
    assert.match(offer.text, /1–143 \+ monitor/);
    const accepted = await requests.handle("local", crypto.randomUUID(), "yes");
    assert.ok(accepted.request);
    const request = accepted.request;
    const monitor = async () =>
      (
        await state.pool.query(
          "select state,seen,publication_floor from book_monitors where actor='local' and title=$1 and season=1",
          [title.id],
        )
      ).rows[0];
    const initial = await monitor();
    assert.equal(initial.publication_floor, 143);
    assert.equal(initial.seen.includes(1), false);
    assert.equal(initial.seen.includes(121), false);
    assert.equal(initial.seen.includes(143), false);
    const cancelledRequest = crypto.randomUUID();
    await state.tx(async (db) => {
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [cancelledRequest, title.id, [121]],
      );
      await db.query("insert into searches(request,phase) values($1,'cancelled')", [
        cancelledRequest,
      ]);
      await db.query(
        "update assets set state='available' where title=$1 and season=1 and unit<>121",
        [title.id],
      );
      await db.query(
        "update searches set phase='expired',expires=now()-interval '1 day' where request=$1",
        [request],
      );
    });
    const beforeRevision = (
      await state.pool.query("select revision from searches where request=$1", [request])
    ).rows[0].revision as number;
    const http = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.origin === "https://nyaa.si" && parsed.pathname === "/")
        return new Response(nyaaFeed(["Late Expiry - Chapter 121 [English]"]), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + String(input));
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const revived = (
      await state.pool.query(
        "select phase,due<=now() due,expires>now() active,revision from searches where request=$1",
        [request],
      )
    ).rows[0];
    assert.equal(revived.phase, "searching");
    assert.equal(revived.due, true);
    assert.equal(revived.active, true);
    assert.equal(Number(revived.revision), beforeRevision + 1);
    assert.equal(
      (
        await state.pool.query("select phase from searches where request=$1", [cancelledRequest])
      ).rows[0].phase,
      "cancelled",
    );
    const requestCount = Number(
      (
        await state.pool.query("select count(*)::int as n from requests where title=$1", [title.id])
      ).rows[0].n,
    );
    assert.equal(requestCount, 2, "reactivation must not create a duplicate request");
    const assetCount = Number(
      (
        await state.pool.query("select count(*)::int as n from assets where title=$1", [title.id])
      ).rows[0].n,
    );
    assert.equal(assetCount, 143);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.equal(
      Number(
        (
          await state.pool.query("select revision from searches where request=$1", [request])
        ).rows[0].revision,
      ),
      beforeRevision + 1,
      "active work is deduplicated on replay",
    );
    assert.equal(
      (
        await state.pool.query("select phase from searches where request=$1", [cancelledRequest])
      ).rows[0].phase,
      "cancelled",
    );
  });
});

test("isolated book monitors share one fetch per feed and stay under the durable hourly per-host budget across restart and racing workers", async () => {
  await withSchema(async (state) => {
    const shared = {
      id: "manga:shared-feed",
      name: "Shared Feed",
      year: 2026,
      kind: "manga" as const,
      aliases: [],
      released: 1,
    };
    await state.tx((db) => state.put(db, shared));
    for (let i = 1; i <= 10; i++) {
      await state.pool.query(
        "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values($1,$2,1,true,'{}','{}',null)",
        [`telegram:${i}`, shared.id],
      );
      await state.pool.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values($1,$2,1,'active','{}',false,true,'{}'::jsonb)",
        [`telegram:${i}`, shared.id],
      );
    }
    let calls = 0;
    const http = (async (input: string | URL | Request) => {
      calls++;
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const q = url.searchParams.get("q") ?? "Shared Feed";
      return new Response(nyaaFeed([`${q} #1`]), { status: 200 });
    }) as typeof fetch;
    const releases = new Releases(state, http);
    assert.equal(await releases.checkBooks(), 10);
    assert.equal(calls, 3, "all followers of one title share one bounded feed scan");
    assert.equal(
      (
        await state.pool.query(
          "select coalesce(sum(used),0)::int n from book_feed_budget where host='nyaa.si' and window_start=date_trunc('hour',now())",
        )
      ).rows[0].n,
      3,
    );
  });

  await withSchema(async (state) => {
    for (let i = 1; i <= 50; i++) {
      const title = {
        id: `manga:budget-${String(i).padStart(2, "0")}`,
        name: `Budget Series ${String(i).padStart(2, "0")}`,
        year: 2026,
        kind: "manga" as const,
        aliases: [`Budget Alias ${i} One`, `Budget Alias ${i} Two`],
        released: 1,
      };
      await state.tx((db) => state.put(db, title));
      await state.pool.query(
        "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{}','{}',null)",
        [title.id],
      );
      await state.pool.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values('local',$1,1,'active','{}',false,true,'{}'::jsonb)",
        [title.id],
      );
    }
    let calls = 0;
    const http = (async (input: string | URL | Request) => {
      calls++;
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const q = url.searchParams.get("q") ?? "Budget";
      return new Response(nyaaFeed([`${q} #1`]), { status: 200 });
    }) as typeof fetch;
    const usedThisHour = async () =>
      (
        await state.pool.query(
          "select coalesce(sum(used),0)::int n from book_feed_budget where host='nyaa.si' and window_start=date_trunc('hour',now())",
        )
      ).rows[0].n as number;
    const checkedCount = async () =>
      (
        await state.pool.query(
          "select count(*)::int n from follows where title like 'manga:budget-%' and checked is not null",
        )
      ).rows[0].n as number;
    const releases = new Releases(state, http);
    const first = await releases.checkBooks();
    assert.ok(first > 0 && first < 50, `first pass should be budget-limited, got ${first}`);
    assert.ok(calls <= 60, `worst-case requests per hour per host must be <= 60, got ${calls}`);
    assert.equal(await usedThisHour(), calls);
    const checkedAfterFirst = await checkedCount();
    assert.equal(checkedAfterFirst, first);

    const restarted = new Releases(state, http);
    const callsBeforeRestart = calls;
    assert.equal(await restarted.checkBooks(), 0, "restart within the same hour must not burst");
    assert.equal(calls, callsBeforeRestart);
    assert.equal(await usedThisHour(), callsBeforeRestart);

    await state.pool.query(
      "update book_feed_budget set window_start=window_start-interval '1 hour' where host='nyaa.si'",
    );
    const callsBeforeRace = calls;
    const [a, b] = await Promise.all([
      new Releases(state, http).checkBooks(),
      new Releases(state, http).checkBooks(),
    ]);
    assert.ok(a + b > 0);
    assert.ok(calls - callsBeforeRace <= 60, "racing workers share the same durable hourly budget");
    assert.equal(await usedThisHour(), calls - callsBeforeRace);

    let guard = 0;
    while ((await checkedCount()) < 50 && guard < 10) {
      guard++;
      await state.pool.query(
        "update book_feed_budget set window_start=window_start-interval '1 hour' where host='nyaa.si'",
      );
      await new Releases(state, http).checkBooks();
    }
    assert.equal(await checkedCount(), 50, "fair rotation eventually checks every monitor");
  });
});

test("isolated 200 distinct manga monitors complete within 12 hours at the 60 per hour budget", async () => {
  await withSchema(async (state) => {
    for (let i = 1; i <= 200; i++) {
      const title = {
        id: `manga:scale-${String(i).padStart(3, "0")}`,
        name: `Scale Series ${String(i).padStart(3, "0")}`,
        year: 2026,
        kind: "manga" as const,
        aliases: [`Scale Alias ${i} One`, `Scale Alias ${i} Two`],
        released: 1,
      };
      await state.tx((db) => state.put(db, title));
      await state.pool.query(
        "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{}','{}',null)",
        [title.id],
      );
      await state.pool.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values('local',$1,1,'active','{}',false,true,'{}'::jsonb)",
        [title.id],
      );
    }
    let hourCalls = 0;
    const http = (async (input: string | URL | Request) => {
      hourCalls++;
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const q = url.searchParams.get("q") ?? "Scale";
      return new Response(nyaaFeed([`${q} #1`]), { status: 200 });
    }) as typeof fetch;
    const checkedCount = async () =>
      (
        await state.pool.query(
          "select count(*)::int n from follows where title like 'manga:scale-%' and checked is not null",
        )
      ).rows[0].n as number;
    let hours = 0;
    while ((await checkedCount()) < 200 && hours < 12) {
      hours++;
      if (hours > 1) {
        await state.pool.query(
          "update book_feed_budget set window_start=window_start-interval '1 hour' where host='nyaa.si'",
        );
        await state.pool.query(
          "update follows set checked=now()-interval '2 hours' where title like 'manga:scale-%' and checked is not null",
        );
      }
      hourCalls = 0;
      await new Releases(state, http).checkBooks();
      assert.ok(hourCalls <= 60, `hour ${hours} made ${hourCalls} requests`);
    }
    assert.equal(await checkedCount(), 200);
    assert.ok(hours <= 12, `200 monitors took ${hours} hours`);
  });
});

test("isolated book feed cache reuses only successful GET responses and retries temporary failures", async () => {
  for (const status of [429, 500]) {
    await withSchema(async (state) => {
      const name = `Retry Harbor ${status}`;
      const titles = [
        {
          id: `manga:retry-${status}-a`,
          name,
          year: 2026,
          kind: "manga" as const,
          aliases: [`${name} Alpha`, `${name} Beta`],
          released: 1,
        },
        {
          id: `manga:retry-${status}-b`,
          name,
          year: 2026,
          kind: "manga" as const,
          aliases: [`${name} Beta`, `${name} Alpha`],
          released: 1,
        },
      ];
      for (const title of titles) {
        await state.tx((db) => state.put(db, title));
        await state.pool.query(
          "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{}','{}',null)",
          [title.id],
        );
        await state.pool.query(
          "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values('local',$1,1,'active','{}',false,true,'{}'::jsonb)",
          [title.id],
        );
      }
      let calls = 0;
      const http = (async (input: string | URL | Request) => {
        calls++;
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const q = url.searchParams.get("q") ?? name;
        if (calls <= 6) return new Response("temporary failure", { status });
        return new Response(nyaaFeed([`${q} #1`]), { status: 200 });
      }) as typeof fetch;
      assert.equal(await new Releases(state, http).checkBooks(), 2);
      assert.ok(calls >= 9, `status ${status} must not be replayed from cache (calls=${calls})`);
      const rows = (
        await state.pool.query(
          "select title,seen from book_monitors where title like $1 order by title",
          [`manga:retry-${status}-%`],
        )
      ).rows as { title: string; seen: number[] }[];
      assert.deepEqual(rows[0].seen, []);
      assert.deepEqual(rows[1].seen, [1]);
    });
  }
  await withSchema(async (state) => {
    const name = "Cache Harbor";
    const titles = [
      {
        id: "manga:cache-a",
        name,
        year: 2026,
        kind: "manga" as const,
        aliases: [`${name} Alpha`, `${name} Beta`],
        released: 1,
      },
      {
        id: "manga:cache-b",
        name,
        year: 2026,
        kind: "manga" as const,
        aliases: [`${name} Beta`, `${name} Alpha`],
        released: 1,
      },
    ];
    for (const title of titles) {
      await state.tx((db) => state.put(db, title));
      await state.pool.query(
        "insert into follows(actor,title,season,enabled,requested,downloaded,checked) values('local',$1,1,true,'{}','{}',null)",
        [title.id],
      );
      await state.pool.query(
        "insert into book_monitors(actor,title,season,state,seen,complete,auto_acquire,pack_state) values('local',$1,1,'active','{}',false,true,'{}'::jsonb)",
        [title.id],
      );
    }
    let calls = 0;
    const http = (async (input: string | URL | Request) => {
      calls++;
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const q = url.searchParams.get("q") ?? name;
      return new Response(nyaaFeed([`${q} #1`]), { status: 200 });
    }) as typeof fetch;
    assert.equal(await new Releases(state, http).checkBooks(), 2);
    assert.ok(calls <= 4, `successful GET responses are shared across feed keys (calls=${calls})`);
    const rows = (
      await state.pool.query(
        "select title,seen from book_monitors where title like 'manga:cache-%' order by title",
      )
    ).rows as { title: string; seen: number[] }[];
    assert.deepEqual(rows[0].seen, [1]);
    assert.deepEqual(rows[1].seen, [1]);
  });
});
