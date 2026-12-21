// Opt-in isolated PostgreSQL verification for book collection, catalog refresh,
// migration 0103 and owner-scoped book monitoring. Every data connection is
// scoped to a generated temporary schema; no public schema data, network,
// credentials, media or shared runtime files are touched.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { searchUrl } from "../packages/core/discovery";
import { enrich, type MetadataProvider } from "../packages/core/providers";
import { Releases, recordProgress } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { digest, State } from "../packages/core/state";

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

function comicItem(title: string, slug: string) {
  return (
    `<item><title>${xml(title)}</title>` +
    `<link>https://getcomics.org/dc/${slug}/</link>` +
    `<pubDate>Sun, 21 Dec 2026 10:00:00 +0000</pubDate>` +
    `<dc:creator><![CDATA[Admin]]></dc:creator>` +
    `<description><![CDATA[<p>Size : 45 MB</p>]]></description></item>`
  );
}

function comicFeed(titles: string[]) {
  return `<rss><channel><title>GetComics</title>${titles
    .map((title, index) => comicItem(title, "synthetic-" + (index + 1)))
    .join("")}</channel></rss>`;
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
    const mangaOffer = await ask("local", "Download Lantern Diary");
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
