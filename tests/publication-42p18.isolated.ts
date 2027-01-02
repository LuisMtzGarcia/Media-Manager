import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import timersPromises = require("node:timers/promises");
import { Acquisition } from "../packages/core/acquire";
import { bookPath, generateBook, inspectBook } from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Discovery } from "../packages/core/discovery";
import { manifest } from "../packages/core/grants";
import type { Library } from "../packages/core/komga";
import { Searches, type Job } from "../packages/core/search";
import { digest, State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
import { Pipeline } from "../packages/core/worker";

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function nyaaFeed(items: Array<{ id: number; title: string; hash: string; seeds: number }>) {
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

function detailHtml(files: string[], issuer: string) {
  return (
    `<div><b>Submitter:</b><a href="/user/${issuer}">${issuer}</a></div>` +
    '<div class="torrent-file-list"><ul>' +
    files.map((file) => `<li>${xml(file)}</li>`).join("") +
    "</ul></div>"
  );
}

function fakeNyaaHttp(
  title: string,
  rows: Array<{ id: number; title: string; hash: string; seeds: number; files: string[] }>,
  issuer: string,
) {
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
    return new Response(detailHtml(row.files, issuer), { status: 200 });
  }) as typeof fetch;
}

type TorrentFile = { name: string; index: number; size: number; priority: number; progress: number };
type TorrentState = { state: string; name?: string; files: TorrentFile[] };

function controlledQbit(hash: string, initial: TorrentState) {
  let current: TorrentState | undefined = structuredClone(initial);
  const starts: number[][] = [];
  let forgets = 0;
  const qb = {
    managed: async (_storage: Storage, requested: string) => {
      if (requested !== hash || !current) throw Error("TORRENT_MISSING");
      return {
        t: { state: current.state, hash, ...(current.name ? { name: current.name } : {}) },
        files: structuredClone(current.files),
      };
    },
    stage: async () => {
      throw Error("UNEXPECTED_STAGE");
    },
    start: async (_storage: Storage, requested: string, wanted: number[]) => {
      if (requested !== hash || !current) throw Error("TORRENT_MISSING");
      starts.push([...wanted]);
      current.state = "downloading";
      for (const file of current.files)
        file.priority = wanted.includes(file.index) ? 1 : 0;
    },
    stop: async (_storage: Storage, requested: string) => {
      if (requested !== hash || !current) throw Error("TORRENT_MISSING");
      if (!current.files.some((file) => file.priority === 1 && file.progress === 1))
        throw Error("STOP_BEFORE_COMPLETE");
      current.state = "stoppedUP";
    },
    forget: async () => {
      forgets++;
    },
  } as unknown as QBittorrent;
  return {
    qb,
    starts,
    get forgets() {
      return forgets;
    },
    setState(state: string) {
      if (!current) throw Error("TORRENT_MISSING");
      current.state = state;
    },
    setFile(index: number, patch: Partial<TorrentFile>) {
      if (!current) throw Error("TORRENT_MISSING");
      const file = current.files.find((entry) => entry.index === index);
      if (!file) throw Error("TORRENT_MISSING");
      Object.assign(file, patch);
    },
  };
}

async function setupSchema() {
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  await state.migrate();
  return { parent, schema, state };
}

async function tempStorage(label: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), label)));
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

type VerifiedBook = {
  filename: string;
  collection: string;
  series: string;
  number: number;
  pages: number;
};

function makePipeline(state: State, storage: Storage) {
  const verified: VerifiedBook[] = [];
  const library = {
    verify: async (filename: string, collection: string) => {
      const stat = await lstat(filename);
      assert.ok(stat.isFile(), filename);
      const inspected = await inspectBook(await readFile(filename));
      assert.ok(inspected.pages > 0);
      verified.push({
        filename,
        collection,
        series: String(inspected.info.Series),
        number: Number(inspected.info.Number),
        pages: inspected.pages,
      });
      return "komga-book-" + verified.length;
    },
  } as unknown as Library;
  const pipeline = new Pipeline(state, library);
  (pipeline as unknown as { storage: Storage }).storage = storage;
  return { pipeline, verified };
}

const mangaTitle: Title = {
  id: "manga:paper-comet-42p18",
  name: "Paper Comet",
  year: 2026,
  kind: "manga",
  aliases: [],
  status: "finished",
  finished: true,
  released: 7,
};

const releaseName = "Paper Comet c001 (2026) (Digital) (English)";
const releaseFile = "Paper Comet c001.cbz";
const releaseHash = "e".repeat(40);
const issuer = "uploader";

async function createMangaRequest(state: State) {
  const request = crypto.randomUUID();
  await state.tx(async (db) => {
    await state.put(db, mangaTitle);
    await db.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
      [request, mangaTitle.id, [1]],
    );
    await db.query(
      "insert into assets(title,season,unit,state) select $1,1,u,'needs_source' from unnest($2::int[]) u",
      [mangaTitle.id, [1]],
    );
    await db.query(
      "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'searching',now(),now()+interval '1 day',0,1,false,'')",
      [request],
    );
  });
  return request;
}

async function discoverAndApprove(state: State, engine: Searches, request: string) {
  await state.pool.query("update searches set due=now() where request=$1", [request]);
  await engine.run(request);
  const discovery = (
    await state.pool.query(
      "select key,accepted,rejected,decision from discoveries where request=$1 and release->>'infoHash'=$2",
      [request, releaseHash],
    )
  ).rows[0] as
    | {
        key: string;
        accepted: boolean;
        rejected: boolean;
        decision: Record<string, unknown>;
      }
    | undefined;
  assert.ok(discovery, "nyaa discovery was not stored");
  assert.equal(discovery.rejected, false);
  assert.match(
    await state.tx((db: PoolClient) =>
      control(db, "local", "/approve " + request + " " + discovery.key),
    ),
    /Approved/i,
  );
  assert.match(
    await state.tx((db: PoolClient) => control(db, "local", "/acquire " + request)),
    /enabled/i,
  );
  return discovery.key;
}

async function runSearch(state: State, engine: Searches, request: string) {
  await state.pool.query("update searches set due=now() where request=$1", [request]);
  await engine.run(request);
}

test("42P18: approved downloaded manga release survives checking wait and publishes to Library/Manga", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage("mm-publication-42p18-");
  const { pipeline, verified } = makePipeline(state, storage);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const book = await generateBook({ ...mangaTitle, id: "demo-manga", generated: true }, 1);
  await writeFile(join(root, "Downloads", "Incomplete", releaseFile), book);
  const rows = [
    {
      id: 42018,
      title: releaseName,
      hash: releaseHash,
      seeds: 12,
      files: [releaseFile],
    },
  ];
  const http = fakeNyaaHttp(mangaTitle.name, rows, issuer);
  const qbit = controlledQbit(releaseHash, {
    state: "stoppedUP",
    files: [{ name: releaseFile, index: 0, size: book.length, priority: 0, progress: 1 }],
  });
  const request = await createMangaRequest(state);
  const engine = new Searches(
    state,
    new Acquisition(state, storage, qbit.qb, http),
    new Discovery(state, http),
  );
  await discoverAndApprove(state, engine, request);

  // First poll: completed download is present but not selected yet. Starting
  // it records full byte progress, matching the post-download checking shape.
  await runSearch(state, engine, request);
  const started = (
    await state.pool.query(
      "select state,progress,error,progress_at,changed from acquisition_steps where request=$1",
      [request],
    )
  ).rows[0] as {
    state: string;
    progress: number;
    error: string | null;
    progress_at: Date;
    changed: Date;
  };
  assert.equal(started.state, "downloading");
  assert.equal(Number(started.progress), book.length);
  assert.equal(started.error, null);
  assert.deepEqual(qbit.starts, [[0]]);

  // qBittorrent re-checks/moves the finished file with unchanged progress.
  // BookAcquisition.wait(..., false) must not raise 42P18 or disturb progress.
  qbit.setState("checkingUP");
  qbit.setFile(0, { priority: 1, progress: 1 });
  await runSearch(state, engine, request);
  const checked = (
    await state.pool.query(
      "select a.state,a.progress,a.error,a.progress_at,a.changed,s.phase search_state,s.summary,d.rejected,d.reject_source from acquisition_steps a join searches s on s.request=a.request join discoveries d on d.request=a.request and d.key=a.key where a.request=$1",
      [request],
    )
  ).rows[0] as {
    state: string;
    progress: number;
    error: string | null;
    progress_at: Date;
    changed: Date;
    search_state: string;
    summary: string;
    rejected: boolean;
    reject_source: string | null;
  };
  assert.equal(checked.state, "downloading");
  assert.equal(Number(checked.progress), book.length);
  assert.equal(checked.error, null);
  assert.equal(new Date(checked.progress_at).toISOString(), new Date(started.progress_at).toISOString());
  assert.ok(new Date(checked.changed).getTime() >= new Date(started.changed).getTime());
  assert.equal(checked.rejected, false);
  assert.equal(checked.reject_source, null);
  assert.notEqual(checked.search_state, "review");
  assert.doesNotMatch(checked.summary, /42P18|Evaluating alternatives/);

  // Checking finishes, the completed file is bound and queued, then published.
  qbit.setState("downloading");
  await runSearch(state, engine, request);
  const bound = (
    await state.pool.query(
      "select a.id,a.state asset_state,s.state step_state,s.error from assets a join acquisition_steps s on s.asset=a.id where a.title=$1 and a.unit=1",
      [mangaTitle.id],
    )
  ).rows[0] as { id: string; asset_state: string; step_state: string; error: string | null };
  assert.equal(bound.step_state, "bound");
  assert.equal(bound.error, null);
  assert.equal(bound.asset_state, "queued");
  await pipeline.process(bound.id);

  const asset = (
    await state.pool.query(
      "select state,filename,hash,report from assets where id=$1",
      [bound.id],
    )
  ).rows[0] as {
    state: string;
    filename: string;
    hash: string;
    report: { remote?: string; pages?: number; language?: string };
  };
  assert.equal(asset.state, "available");
  const expectedPath = bookPath(mangaTitle, 1);
  const expectedFile = join(
    root,
    "Library",
    "Manga",
    expectedPath.parts[2],
    expectedPath.name,
  );
  assert.equal(asset.filename, expectedFile);
  assert.equal(asset.report.remote, "komga-book-1");
  assert.ok(Number(asset.report.pages) > 0);
  assert.equal(asset.report.language, "en");
  assert.equal(verified.length, 1);
  assert.deepEqual(verified[0], {
    filename: expectedFile,
    collection: "Manga",
    series: mangaTitle.name,
    number: 1,
    pages: Number(asset.report.pages),
  });
  const inspected = await inspectBook(await readFile(expectedFile));
  assert.equal(inspected.info.Series, mangaTitle.name);
  assert.equal(inspected.info.Number, 1);
  assert.equal(inspected.info.Year, mangaTitle.year);
  assert.equal(inspected.info.LanguageISO, "en");
  assert.deepEqual(await readdir(join(root, "Downloads", "Complete")), []);
  const failures = await state.pool.query(
    "select 1 from search_log where request=$1 and (code='42P18' or detail ilike '%42P18%') limit 1",
    [request],
  );
  assert.equal(failures.rowCount, 0);
  assert.equal(qbit.forgets, 1);
});

test("42P18: failed approved step recovers through /retry and publishes reused completed download", async (t) => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  const { parent, schema, state } = await setupSchema();
  const { root, storage } = await tempStorage("mm-publication-42p18-retry-");
  const { pipeline, verified } = makePipeline(state, storage);
  t.after(async () => {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
    await pipeline.close().catch(() => undefined);
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const book = await generateBook({ ...mangaTitle, id: "demo-manga", generated: true }, 1);
  await writeFile(join(root, "Downloads", "Incomplete", releaseFile), book);
  const rows = [
    {
      id: 42019,
      title: releaseName,
      hash: releaseHash,
      seeds: 12,
      files: [releaseFile],
    },
  ];
  const http = fakeNyaaHttp(mangaTitle.name, rows, issuer);
  const qbit = controlledQbit(releaseHash, {
    state: "error",
    files: [{ name: releaseFile, index: 0, size: book.length, priority: 1, progress: 1 }],
  });
  const request = await createMangaRequest(state);
  const engine = new Searches(
    state,
    new Acquisition(state, storage, qbit.qb, http),
    new Discovery(state, http),
  );
  const key = await discoverAndApprove(state, engine, request);

  // A failed transfer marks the step failed and auto-rejects the discovery.
  await runSearch(state, engine, request);
  const failed = (
    await state.pool.query(
      "select a.state asset_state,s.state step_state,s.error,d.rejected,d.reject_source from assets a join acquisition_steps s on s.asset=a.id join discoveries d on d.request=s.request and d.key=s.key where a.title=$1",
      [mangaTitle.id],
    )
  ).rows[0] as {
    asset_state: string;
    step_state: string;
    error: string | null;
    rejected: boolean;
    reject_source: string | null;
  };
  assert.equal(failed.asset_state, "needs_source");
  assert.equal(failed.step_state, "failed");
  assert.equal(failed.error, "TORRENT_INVALID");
  assert.equal(failed.rejected, true);
  assert.equal(failed.reject_source, "auto");

  // /retry clears the automatic rejection without any manual database edit.
  assert.match(
    await state.tx((db: PoolClient) => control(db, "local", "/retry " + request)),
    /Search queued again/,
  );
  const reopened = (
    await state.pool.query(
      "select s.enabled,s.phase,d.rejected,d.reject_source from searches s join discoveries d on d.request=s.request where s.request=$1 and d.key is not null",
      [request],
    )
  ).rows[0] as {
    enabled: boolean;
    phase: string;
    rejected: boolean;
    reject_source: string | null;
  };
  assert.equal(reopened.enabled, true);
  assert.equal(reopened.phase, "searching");
  assert.equal(reopened.rejected, false);
  assert.equal(reopened.reject_source, null);
  assert.match(
    await state.tx((db: PoolClient) => control(db, "local", "/approve " + request + " " + key)),
    /Approved/i,
  );

  // The completed download is still managed by qBittorrent; retrying reuses it.
  qbit.setState("stoppedUP");
  await runSearch(state, engine, request);
  const queued = (
    await state.pool.query(
      "select a.id,a.state asset_state,s.state step_state,s.error,d.accepted,d.rejected from assets a join acquisition_steps s on s.asset=a.id join discoveries d on d.request=s.request and d.key=s.key where a.title=$1",
      [mangaTitle.id],
    )
  ).rows[0] as {
    id: string;
    asset_state: string;
    step_state: string;
    error: string | null;
    accepted: boolean;
    rejected: boolean;
  };
  if (queued.step_state !== "bound") {
    const diagnostics = {
      queued,
      search: (
        await state.pool.query("select phase,summary,attempt,revision from searches where request=$1", [
          request,
        ])
      ).rows[0],
      discovery: (
        await state.pool.query(
          "select attempt,accepted,rejected,decision from discoveries where request=$1",
          [request],
        )
      ).rows[0],
      logs: (
        await state.pool.query(
          "select code,detail from search_log where request=$1 order by id desc limit 10",
          [request],
        )
      ).rows,
    };
    assert.equal(queued.step_state, "bound", JSON.stringify(diagnostics));
  }
  assert.equal(queued.error, null);
  assert.equal(queued.asset_state, "queued");
  assert.equal(queued.accepted, true);
  assert.equal(queued.rejected, false);
  assert.equal(qbit.starts.length, 0);
  await pipeline.process(queued.id);

  const asset = (
    await state.pool.query("select state,filename,report from assets where id=$1", [queued.id])
  ).rows[0] as {
    state: string;
    filename: string;
    report: { remote?: string; pages?: number };
  };
  assert.equal(asset.state, "available");
  const expectedPath = bookPath(mangaTitle, 1);
  const expectedFile = join(
    root,
    "Library",
    "Manga",
    expectedPath.parts[2],
    expectedPath.name,
  );
  assert.equal(asset.filename, expectedFile);
  assert.equal(asset.report.remote, "komga-book-1");
  assert.equal(verified.length, 1);
  assert.equal(verified[0].series, mangaTitle.name);
  assert.equal(verified[0].number, 1);
  assert.equal(verified[0].collection, "Manga");
});

test("42P18: Acquisition.wait false branch keeps progress/progress_at and true branch still resets progress", async () => {
  const { parent, schema, state } = await setupSchema();
  try {
    const title: Title = {
      id: "movie:publication-42p18",
      name: "Paper Comet Film",
      year: 2026,
      kind: "movie",
      aliases: [],
    };
    const request = crypto.randomUUID();
    const key = "acquire-wait-key";
    const hash = "c".repeat(40);
    const movie = Buffer.from("synthetic movie fixture bytes for 42P18 wait");
    let assetId = "";
    await state.tx(async (db) => {
      await state.put(db, title);
      await db.query(
        "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3)",
        [request, title.id, [1]],
      );
      assetId = (
        await db.query(
          "insert into assets(title,season,unit,state) values($1,1,1,'needs_source') returning id",
          [title.id],
        )
      ).rows[0].id as string;
      await db.query(
        "insert into searches(request,phase,due,expires,attempt,revision,enabled,summary) values($1,'transferring',now(),now()+interval '1 day',1,1,true,'')",
        [request],
      );
      await db.query(
        "insert into discoveries(request,key,release,decision,attempt,accepted) values($1,$2,$3::jsonb,$4::jsonb,1,true)",
        [
          request,
          key,
          JSON.stringify({
            provider: "torrent",
            ref: "/view/1",
            name: "Synthetic Film",
            infoHash: hash,
            issuer: "Studio",
            seeds: 10,
          }),
          JSON.stringify({ outcome: "review" }),
        ],
      );
      await db.query(
        "insert into acquisition_steps(asset,request,key,state,revision,progress,progress_at,changed,error) values($1,$2,$3,'downloading',1,5,now()-interval '1 minute',now()-interval '1 minute',null)",
        [assetId, request, key],
      );
    });
    const rule = manifest([
      {
        title: title.id,
        year: title.year,
        kind: "movie",
        season: 1,
        unit: 1,
        issuer: "Studio",
        authorized: true,
        name: "Synthetic Film",
        bytes: movie.length,
        sha256: digest(movie),
        sidecar: "proof.json",
        via: { type: "torrent", hash, index: 0, path: "pack/01.mkv" },
      },
    ])[0];
    let fileProgress = 0.5;
    let qbitState = "checkingDL";
    const qb = {
      managed: async () => ({
        t: { state: qbitState, hash },
        files: [
          {
            name: "pack/01.mkv",
            index: 0,
            size: 10,
            priority: 1,
            progress: fileProgress,
          },
        ],
      }),
    } as unknown as QBittorrent;
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const acquisition = new Acquisition(state, storage, qb);
    const job: Job = {
      request,
      actor: "local",
      asset: assetId,
      revision: 1,
      key,
      rule,
      started: new Date(Date.now() - 60_000),
      progress: 5,
      state: "downloading",
      changed: new Date(Date.now() - 1000),
      error: null,
    };
    const before = (
      await state.pool.query(
        "select progress,progress_at,changed,state,error from acquisition_steps where asset=$1",
        [assetId],
      )
    ).rows[0] as {
      progress: number;
      progress_at: Date;
      changed: Date;
      state: string;
      error: string | null;
    };
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    const unchanged = (
      await state.pool.query(
        "select progress,progress_at,changed,state,error from acquisition_steps where asset=$1",
        [assetId],
      )
    ).rows[0] as {
      progress: number;
      progress_at: Date;
      changed: Date;
      state: string;
      error: string | null;
    };
    assert.equal(Number(unchanged.progress), Number(before.progress));
    assert.equal(
      new Date(unchanged.progress_at).toISOString(),
      new Date(before.progress_at).toISOString(),
    );
    assert.ok(
      new Date(unchanged.changed).getTime() > new Date(before.changed).getTime(),
      "wait(false) still refreshes changed",
    );
    assert.equal(unchanged.state, "downloading");
    assert.equal(unchanged.error, null);

    // reset=true (observed progress increased) still updates progress/progress_at.
    qbitState = "checkingDL";
    fileProgress = 0.5;
    const resetBefore = unchanged;
    assert.equal(
      await acquisition.transfer({ ...job, progress: 0 }, async () => true),
      "pending",
    );
    const reset = (
      await state.pool.query(
        "select progress,progress_at,changed,state,error from acquisition_steps where asset=$1",
        [assetId],
      )
    ).rows[0] as {
      progress: number;
      progress_at: Date;
      changed: Date;
      state: string;
      error: string | null;
    };
    assert.equal(Number(reset.progress), 5);
    assert.ok(
      new Date(reset.progress_at).getTime() >= new Date(resetBefore.progress_at).getTime(),
    );
    assert.ok(new Date(reset.changed).getTime() >= new Date(resetBefore.changed).getTime());
    assert.equal(reset.state, "downloading");
    assert.equal(reset.error, null);
  } finally {
    await state.close().catch(() => undefined);
    await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
    await parent.close().catch(() => undefined);
  }
});
