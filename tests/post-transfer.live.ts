// Opt-in isolated PostgreSQL verification for post-transfer reconciliation.
// Uses a temporary schema, real migrations and production SQL, with in-memory
// synthetic fixtures and mocked storage, qBittorrent, video probing and filesystem I/O.
import assert from "node:assert/strict";

import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");

import { Readable } from "node:stream";
import test from "node:test";

import videoModule = require("../packages/core/video");

import type { Title } from "../packages/core/catalog";
import { control, deliverAlerts } from "../packages/core/controls";
import { insertPostAlert, suppressStalePostAlerts } from "../packages/core/post-alerts";
import { PostTransfer } from "../packages/core/post-transfer";
import { type StageFile, Staging } from "../packages/core/staging";
import { digest, State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";

const STAGED = "Synthetic Feature (2021)/Synthetic.Feature.2021.1080p.mkv";
const INCOMPLETE = `virtual/Downloads/Incomplete/${STAGED}`;
const MOVIE = Buffer.from("synthetic movie bytes for isolated post transfer verification");
const MOVIE_HASH = digest(MOVIE);
const EN_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nFirst line\n\n2\n00:00:45,000 --> 00:00:50,000\nLast line\n";
const ES_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nPrimera linea\n\n2\n00:00:45,000 --> 00:00:50,000\nUltima linea\n";

function replaceProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
  const old = target[key];
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => Object.defineProperty(target, key, { value: old, configurable: true, writable: true });
}

type SeededMovie = {
  actor: string;
  request: string;
  asset: string;
  key: string;
  infoHash: string;
  releaseName: string;
};

async function withSchema<T>(fn: (state: State, schema: string) => Promise<T>): Promise<T> {
  const schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new State();
  let created = false;
  let state: State | undefined;
  try {
    await admin.pool.query(`create schema ${schema}`);
    created = true;
    state = new State(schema);
    await state.migrate();
    return await fn(state, schema);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        if (created) await admin.pool.query(`drop schema if exists ${schema} cascade`);
      } finally {
        await admin.close();
      }
    }
  }
}

async function assertIsolated(state: State, schema: string) {
  const sql = `select current_schema() as schema,current_setting('search_path') as search_path,
    (select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.oid=to_regclass('post_transfers')) as resolved`;
  type IsolationRow = { schema: string; search_path: string; resolved: string };
  const check = (row: IsolationRow) => {
    assert.equal(row.schema, schema);
    assert.equal(row.resolved, schema);
    const parts = row.search_path.split(",").map((part) => part.trim());
    assert.equal(parts[0], schema);
    assert.equal(parts[1], "public");
  };
  check((await state.pool.query(sql)).rows[0] as IsolationRow);
  check(await state.tx(async (db) => (await db.query(sql)).rows[0] as IsolationRow));
  const lock = await state.pool.connect();
  try {
    check((await lock.query(sql)).rows[0] as IsolationRow);
    const acquired = await lock.query("select pg_try_advisory_lock(hashtextextended($1,57)) as ok", [
      `isolation:${schema}`,
    ]);
    assert.equal(acquired.rows[0].ok, true);
    const held = await lock.query(
      "select count(*)::int as n from pg_locks where pid=pg_backend_pid() and locktype='advisory' and granted",
    );
    assert.ok(Number(held.rows[0].n) >= 1);
    check((await lock.query(sql)).rows[0] as IsolationRow);
  } finally {
    lock.release(true);
  }
}

function runtime(t: test.TestContext, files: Map<string, Buffer>) {
  const inspectCalls: { file: string; tracks: unknown[] }[] = [];
  const restoreRead = replaceProperty(fspModule, "readFile", (async (
    path: unknown,
    encoding?: unknown,
  ) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const enc =
      typeof encoding === "string" ? encoding : (encoding as { encoding?: BufferEncoding })?.encoding;
    return enc ? data.toString(enc as BufferEncoding) : Buffer.from(data);
  }) as typeof fspModule.readFile);
  const restoreReaddir = replaceProperty(fspModule, "readdir", (async (path: unknown) => {
    const prefix = `${String(path).replace(/[\\/]+$/, "")}/`;
    return [...files.keys()]
      .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map((key) => {
        const name = key.slice(prefix.length);
        return {
          name,
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        };
      });
  }) as unknown as typeof fspModule.readdir);
  const restoreStream = replaceProperty(fsModule, "createReadStream", ((path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from([Buffer.from(data)]);
  }) as unknown as typeof fsModule.createReadStream);
  const restoreInspect = replaceProperty(videoModule, "inspectVideo", (async (
    file: string,
    tracks: unknown[],
  ) => {
    inspectCalls.push({ file, tracks: structuredClone(tracks) });
    return {
      action: "preserve",
      profile: "none",
      duration: 60,
      width: 1920,
      height: 1080,
      codec: "h264",
      pq: false,
      audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }],
      embedded: [{ language: "eng", forced: false, codec: "subrip" }],
      subtitles: { ready: false },
      mediaInfo: ["AVC", "AAC"],
      mkvTracks: 3,
      ready: tracks.length === 2,
    };
  }) as unknown as typeof videoModule.inspectVideo);
  t.after(() => {
    restoreInspect();
    restoreStream();
    restoreReaddir();
    restoreRead();
  });
  return { inspectCalls };
}

function fakeStorage(files: Map<string, Buffer>) {
  const copies: { name: string; source: string; hash: string; bytes: number }[] = [];
  const storage = {
    verify: async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 }),
    dir: async (parts: string[]) => ["virtual", ...parts].join("/"),
    staged: async (parts: string[], name: string) => {
      const path = ["virtual", ...parts, name].join("/");
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
    intake: async (name: string) => {
      const path = ["virtual", "Downloads", "Complete", name].join("/");
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
    publishLarge: async (
      parts: string[],
      name: string,
      source: string,
      bytes: number,
      hash: string,
      subfolder?: string[],
    ) => {
      const target = ["virtual", ...parts, name].join("/");
      const existing = files.get(target);
      if (existing) {
        if (existing.length !== bytes || digest(existing) !== hash) throw Error("CONFLICT");
        return target;
      }
      const from = subfolder
        ? ["virtual", "Downloads", "Incomplete", ...subfolder, source].join("/")
        : ["virtual", "Downloads", "Complete", source].join("/");
      const data = files.get(from);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      if (data.length !== bytes) throw Error("CHECKSUM");
      if (digest(data) !== hash) throw Error("CHECKSUM");
      copies.push({ name, source: from, hash, bytes });
      files.set(target, Buffer.from(data));
      return target;
    },
  } as unknown as Storage;
  return { storage, copies };
}

function fakeQb() {
  let present = false;
  let state = "metaDL";
  let files: StageFile[] = [];
  const calls: string[] = [];
  const qb = {
    managed: async () => {
      calls.push("managed");
      if (!present) throw Error("TORRENT_MISSING");
      return { t: { state }, files: structuredClone(files) };
    },
    stage: async () => {
      calls.push("stage");
      present = true;
      state = "metaDL";
      files = [];
    },
    start: async (
      _storage: unknown,
      _hash: string,
      wanted: number[],
      active?: () => Promise<boolean>,
    ) => {
      calls.push("start");
      if (active && !(await active())) throw Error("SEARCH_CHANGED");
      state = "downloading";
      files = files.map((file) => ({ ...file, priority: wanted.includes(file.index) ? 1 : 0 }));
    },
    stop: async () => {
      calls.push("stop");
      if (!present) throw Error("TORRENT_MISSING");
      state = "stoppedDL";
    },
  } as unknown as QBittorrent;
  return {
    qb,
    calls,
    set(filesNext: StageFile[], stateNext = "stoppedDL", presentNext = true) {
      present = presentNext;
      state = stateNext;
      files = structuredClone(filesNext);
    },
  };
}

const videoFile = (overrides: Partial<StageFile> = {}): StageFile => ({
  name: STAGED,
  index: 0,
  priority: 1,
  progress: 1,
  size: MOVIE.length,
  ...overrides,
});
const subtitleFile = (overrides: Partial<StageFile> = {}): StageFile => ({
  name: "Synthetic Feature (2021)/en.srt",
  index: 1,
  priority: 0,
  progress: 0,
  size: 50,
  ...overrides,
});

function addSubtitles(files: Map<string, Buffer>) {
  const en = Buffer.from(EN_SRT);
  const es = Buffer.from(ES_SRT);
  const complete = ["virtual", "Downloads", "Complete"];
  files.set([...complete, "en.srt"].join("/"), en);
  files.set([...complete, "es-419.srt"].join("/"), es);
  files.set(
    [...complete, `${MOVIE_HASH}.json`].join("/"),
    Buffer.from(
      JSON.stringify({
        verifiedFor: MOVIE_HASH,
        tracks: [
          {
            name: "en.srt",
            hash: digest(en),
            language: "en",
            full: true,
            forced: false,
            verifiedDriftMs: 0,
          },
          {
            name: "es-419.srt",
            hash: digest(es),
            language: "es-MX",
            full: true,
            forced: false,
            verifiedDriftMs: 0,
          },
        ],
      }),
    ),
  );
}

async function seedMovie(
  state: State,
  options: {
    accepted?: boolean;
    enabled?: boolean;
    phase?: string;
    revision?: number;
    actor?: string;
  } = {},
): Promise<SeededMovie> {
  const actor = options.actor ?? `test:${crypto.randomUUID()}`;
  const titleId = `live:${crypto.randomUUID()}`;
  const titleName = "Synthetic Live Feature";
  const year = 2021;
  const key = digest(`key:${crypto.randomUUID()}`).slice(0, 24);
  const infoHash = digest(`hash:${crypto.randomUUID()}`).slice(0, 40);
  const request = crypto.randomUUID();
  const asset = crypto.randomUUID();
  const releaseName = `${titleName} ${year} 1080p`;
  const title: Title = { id: titleId, name: titleName, year, kind: "movie", aliases: [] };
  const release = {
    provider: "prowlarr",
    ref: `1:${infoHash}`,
    name: releaseName,
    origin: "1337x",
    infoHash,
    bytes: MOVIE.length,
    seeds: 5,
    issuer: "SyntheticLiveSource",
    grant: "f".repeat(64),
  };
  const decision = {
    key,
    outcome: "review",
    reasons: ["needs authorized file manifest"],
  };
  await state.tx(async (db) => {
    await db.query("insert into titles(id,data) values($1,$2)", [titleId, title]);
    await db.query("insert into requests(id,actor,title,season,units) values($1,$2,$3,1,$4)", [
      request,
      actor,
      titleId,
      [1],
    ]);
    await db.query(
      "insert into searches(request,phase,expires,attempt,revision,changed,summary,enabled) values($1,$2,now()+interval '1 day',1,$3,now(),$4,$5)",
      [
        request,
        options.phase ?? "review",
        options.revision ?? 3,
        "Review source",
        options.enabled ?? false,
      ],
    );
    await db.query("insert into assets(id,title,season,unit,state) values($1,$2,1,1,'needs_source')", [
      asset,
      titleId,
    ]);
    await db.query(
      "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack,priority) values($1,$2,$3,$4,1,false,$5,false,0)",
      [request, key, release, decision, options.accepted ?? false],
    );
  });
  return { actor, request, asset, key, infoHash, releaseName };
}

async function prestage(state: State, movie: SeededMovie, changed = new Date()) {
  await state.pool.query(
    "insert into acquisition_steps(asset,request,key,state,progress,revision,error,changed,progress_at,failures) values($1,$2,$3,'prestaged',$4,3,null,$5,$5,0)",
    [movie.asset, movie.request, movie.key, MOVIE.length, changed],
  );
}

async function insertHeldPost(state: State, movie: SeededMovie, changed: Date) {
  const evidence = {
    version: 1,
    sha256: MOVIE_HASH,
    bytes: MOVIE.length,
    selection: {
      path: STAGED,
      index: 0,
      infoHash: movie.infoHash,
      releaseName: movie.releaseName,
    },
    identity: null,
    technical: null,
    claims: null,
    quality: null,
    subtitle: null,
  };
  await state.pool.query(
    "insert into post_transfers(asset,request,key,revision,state,path,file_index,bytes,hash,evidence,error,attempts,changed,measured_at,handed_at) values($1,$2,$3,3,'held',$4,0,$5,$6,$7,'RIGHTS_REVIEW',0,$8,$8,null)",
    [movie.asset, movie.request, movie.key, STAGED, MOVIE.length, MOVIE_HASH, evidence, changed],
  );
}

test("temporary schema cleanup survives a failing test body", async () => {
  let schema = "";
  const admin = new State();
  try {
    await assert.rejects(
      withSchema(async (state, current) => {
        schema = current;
        const row = await state.pool.query("select current_schema() as schema");
        assert.equal(row.rows[0].schema, current);
        throw Error("SYNTHETIC_FAILURE");
      }),
      /SYNTHETIC_FAILURE/,
    );
    assert.match(schema, /^test_[a-f0-9]{32}$/);
    const remaining = await admin.pool.query(
      "select count(*)::int as n from information_schema.schemata where schema_name=$1",
      [schema],
    );
    assert.equal(Number(remaining.rows[0].n), 0);
  } finally {
    await admin.close();
  }
});

test("held rows rotate beyond 25 in PostgreSQL without starving newer eligible work", async (t) => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
    addSubtitles(files);
    const runtimeEnv = runtime(t, files);
    const storageEnv = fakeStorage(files);
    const qbEnv = fakeQb();
    qbEnv.set([videoFile(), subtitleFile()], "stoppedDL");

    const eligible = await seedMovie(state, { accepted: true, enabled: true });
    await prestage(state, eligible, new Date(Date.now() - 30 * 60_000));
    const base = Date.now() - 180 * 60_000;
    const held: SeededMovie[] = [];
    for (let i = 1; i <= 26; i++) {
      const movie = await seedMovie(state, { accepted: false, enabled: true });
      const changed = new Date(base + i * 60_000);
      await prestage(state, movie, changed);
      await insertHeldPost(state, movie, changed);
      held.push(movie);
    }

    const post = new PostTransfer(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await post.reconcile(), 25);
    assert.equal(runtimeEnv.inspectCalls.length, 0);
    assert.equal((await state.pool.query("select asset from post_transfers")).rowCount, 26);
    const recent = await state.pool.query(
      "select count(*)::int as n from post_transfers where state='held' and changed > now() - interval '10 minutes'",
    );
    assert.equal(Number(recent.rows[0].n), 25);
    assert.equal(
      (await state.pool.query("select state from post_transfers where asset=$1", [eligible.asset]))
        .rowCount,
      0,
    );
    assert.equal(
      (await state.pool.query("select state from assets where id=$1", [eligible.asset])).rows[0].state,
      "needs_source",
    );
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from sources")).rows[0].n),
      0,
    );

    assert.equal(await post.reconcile(), 25);
    const eligiblePost = (
      await state.pool.query(
        "select state,error,hash,bytes,path,file_index,handed_at from post_transfers where asset=$1",
        [eligible.asset],
      )
    ).rows[0] as {
      state: string;
      error: string | null;
      hash: string;
      bytes: string;
      path: string;
      file_index: number;
      handed_at: Date | null;
    };
    assert.equal(eligiblePost.state, "handed");
    assert.equal(eligiblePost.error, null);
    assert.equal(eligiblePost.hash, MOVIE_HASH);
    assert.equal(Number(eligiblePost.bytes), MOVIE.length);
    assert.equal(eligiblePost.path, STAGED);
    assert.equal(eligiblePost.file_index, 0);
    assert.ok(eligiblePost.handed_at);
    assert.equal(runtimeEnv.inspectCalls.length, 3);
    assert.equal(storageEnv.copies.length, 1);
    const sources = await state.pool.query("select asset,hash,source_name from sources");
    assert.equal(sources.rowCount, 1);
    assert.equal(sources.rows[0].asset, eligible.asset);
    assert.equal(sources.rows[0].hash, MOVIE_HASH);
    assert.equal(sources.rows[0].source_name, `${MOVIE_HASH}.mkv`);
    assert.equal(
      (await state.pool.query("select state from assets where id=$1", [eligible.asset])).rows[0].state,
      "queued",
    );
    const heldRows = await state.pool.query(
      "select state,error from post_transfers where asset=any($1::uuid[])",
      [held.map((movie) => movie.asset)],
    );
    assert.equal(heldRows.rowCount, 26);
    for (const row of heldRows.rows as { state: string; error: string | null }[]) {
      assert.equal(row.state, "held");
      assert.ok(
        ["RIGHTS_REVIEW", "DUPLICATE"].includes(row.error ?? ""),
        row.error ?? "missing held error",
      );
    }
    const heldAssets = await state.pool.query("select state from assets where id=any($1::uuid[])", [
      held.map((movie) => movie.asset),
    ]);
    assert.equal(heldAssets.rowCount, 26);
    for (const row of heldAssets.rows as { state: string }[]) assert.equal(row.state, "needs_source");
  });
});

test("staging, repeated reconciliation, restart, stale authorization and valid handoff use isolated PostgreSQL", async (t) => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
    const runtimeEnv = runtime(t, files);
    const storageEnv = fakeStorage(files);
    const qbEnv = fakeQb();

    const movie = await seedMovie(state, { accepted: false, enabled: false });
    const firstStage = await state.tx((db) =>
      control(db, movie.actor, `/stage ${movie.request} ${movie.key} confirm`),
    );
    assert.match(firstStage, /Pre-verification staging authorized once/);
    const repeatedStage = await state.tx((db) =>
      control(db, movie.actor, `/stage ${movie.request} ${movie.key} confirm`),
    );
    assert.match(repeatedStage, /Pre-verification staging already authorized/);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from acquisition_steps")).rows[0].n),
      1,
    );
    assert.equal(
      Number(
        (
          await state.pool.query(
            "select count(*)::int as n from search_log where code='STAGING_AUTHORIZED'",
          )
        ).rows[0].n,
      ),
      1,
    );

    const staging = new Staging(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await staging.reconcile(), 1);
    qbEnv.set([videoFile({ progress: 0 }), subtitleFile()], "stoppedDL");
    assert.equal(await staging.reconcile(), 1);
    let step = (await state.pool.query("select state,progress,revision from acquisition_steps"))
      .rows[0] as {
      state: string;
      progress: string;
      revision: number;
    };
    assert.equal(step.state, "predownloading");
    assert.equal(Number(step.progress), 0);
    qbEnv.set([videoFile({ progress: 0.5 }), subtitleFile()], "downloading");
    assert.equal(await staging.reconcile(), 1);
    qbEnv.set([videoFile({ progress: 1 }), subtitleFile()], "downloading");
    assert.equal(await staging.reconcile(), 1);
    step = (await state.pool.query("select state,progress,revision from acquisition_steps")).rows[0] as {
      state: string;
      progress: string;
      revision: number;
    };
    assert.equal(step.state, "prestaged");
    assert.equal(Number(step.progress), MOVIE.length);
    assert.equal(step.revision, 3);

    assert.match(
      await state.tx((db) => control(db, movie.actor, `/approve ${movie.request} ${movie.key}`)),
      /Approved/,
    );
    assert.match(
      await state.tx((db) => control(db, movie.actor, `/acquire ${movie.request}`)),
      /Acquisition enabled/,
    );
    const search = (
      await state.pool.query("select enabled,revision,phase from searches where request=$1", [
        movie.request,
      ])
    ).rows[0] as { enabled: boolean; revision: number; phase: string };
    assert.equal(search.enabled, true);
    assert.equal(search.revision, 5);
    assert.equal(search.phase, "transferring");

    const post = new PostTransfer(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await post.reconcile(), 1);
    let postRow = (
      await state.pool.query(
        "select state,error,hash,bytes,path,file_index,handed_at,evidence from post_transfers where asset=$1",
        [movie.asset],
      )
    ).rows[0] as {
      state: string;
      error: string | null;
      hash: string | null;
      bytes: string | null;
      path: string | null;
      file_index: number | null;
      handed_at: Date | null;
      evidence: Record<string, unknown>;
    };
    assert.equal(postRow.state, "held");
    assert.equal(postRow.error, "SUBTITLE_REVIEW");
    assert.equal(postRow.hash, MOVIE_HASH);
    assert.equal(Number(postRow.bytes), MOVIE.length);
    assert.equal(postRow.handed_at, null);
    assert.equal(postRow.evidence.sha256, MOVIE_HASH);
    assert.equal((postRow.evidence.technical as Record<string, unknown>).width, 1920);
    assert.equal((postRow.evidence.quality as Record<string, unknown>).ok, true);
    assert.equal((postRow.evidence.identity as Record<string, unknown>).ok, true);
    assert.equal((postRow.evidence.subtitle as Record<string, unknown>).status, "missing");
    assert.equal(runtimeEnv.inspectCalls.length, 1);
    assert.equal(storageEnv.copies.length, 0);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from sources")).rows[0].n),
      0,
    );
    assert.equal(
      (await state.pool.query("select state from assets where id=$1", [movie.asset])).rows[0].state,
      "needs_source",
    );

    assert.equal(await post.reconcile(), 1);
    assert.equal(runtimeEnv.inspectCalls.length, 1);
    assert.equal(storageEnv.copies.length, 0);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from post_transfers")).rows[0].n),
      1,
    );

    const restarted = new State(schema);
    try {
      const replay = new PostTransfer(restarted, storageEnv.storage, qbEnv.qb);
      assert.equal(await replay.reconcile(), 1);
      assert.equal(runtimeEnv.inspectCalls.length, 1);
      assert.equal(storageEnv.copies.length, 0);
      postRow = (
        await restarted.pool.query(
          "select state,error,hash,evidence from post_transfers where asset=$1",
          [movie.asset],
        )
      ).rows[0] as typeof postRow;
      assert.equal(postRow.state, "held");
      assert.equal(postRow.error, "SUBTITLE_REVIEW");
      assert.equal(postRow.hash, MOVIE_HASH);
      assert.equal(storageEnv.copies.length, 0);

      addSubtitles(files);
      const locked = await restarted.pool.connect();
      try {
        const lockSchema = await locked.query("select current_schema() as schema");
        assert.equal(lockSchema.rows[0].schema, schema);
        const acquired = await locked.query(
          "select pg_try_advisory_lock(hashtextextended($1,57)) as ok",
          [movie.asset],
        );
        assert.equal(acquired.rows[0].ok, true);
        assert.equal(await replay.reconcile(), 1);
        postRow = (
          await restarted.pool.query(
            "select state,error,hash,evidence from post_transfers where asset=$1",
            [movie.asset],
          )
        ).rows[0] as typeof postRow;
        assert.equal(postRow.state, "held");
        assert.equal(postRow.error, "SUBTITLE_REVIEW");
        assert.equal(storageEnv.copies.length, 0);
      } finally {
        locked.release(true);
      }

      assert.equal(await replay.reconcile(), 1);
      postRow = (
        await restarted.pool.query(
          "select state,error,hash,bytes,path,file_index,handed_at,evidence from post_transfers where asset=$1",
          [movie.asset],
        )
      ).rows[0] as typeof postRow;
      assert.equal(postRow.state, "handed");
      assert.equal(postRow.error, null);
      assert.equal(postRow.hash, MOVIE_HASH);
      assert.equal(Number(postRow.bytes), MOVIE.length);
      assert.equal(postRow.path, STAGED);
      assert.equal(postRow.file_index, 0);
      assert.ok(postRow.handed_at);
      const subtitle = postRow.evidence.subtitle as {
        status: string;
        sidecar: string;
        tracks: unknown[];
      };
      assert.equal(subtitle.status, "verified");
      assert.equal(subtitle.sidecar, `${MOVIE_HASH}.json`);
      assert.equal(subtitle.tracks.length, 2);
      const boundStep = (await restarted.pool.query("select state,error from acquisition_steps"))
        .rows[0] as {
        state: string;
        error: string | null;
      };
      assert.equal(boundStep.state, "bound");
      assert.equal(boundStep.error, null);
      assert.equal(
        (await restarted.pool.query("select state from assets where id=$1", [movie.asset])).rows[0]
          .state,
        "queued",
      );
      const sources = await restarted.pool.query(
        "select asset,hash,source_name,size_bytes,evidence from sources",
      );
      assert.equal(sources.rowCount, 1);
      assert.equal(sources.rows[0].asset, movie.asset);
      assert.equal(sources.rows[0].hash, MOVIE_HASH);
      assert.equal(sources.rows[0].source_name, `${MOVIE_HASH}.mkv`);
      assert.equal(Number(sources.rows[0].size_bytes), MOVIE.length);
      assert.equal((sources.rows[0].evidence as { verifiedFor: string }).verifiedFor, MOVIE_HASH);
      assert.equal(storageEnv.copies.length, 1);
      assert.ok(files.has(`virtual/Downloads/Complete/${MOVIE_HASH}.mkv`));
      assert.equal(runtimeEnv.inspectCalls.length, 3);
      assert.equal(qbEnv.calls.filter((call) => call === "stage").length, 1);

      assert.equal(await replay.reconcile(), 0);
      assert.equal(storageEnv.copies.length, 1);
      assert.equal(
        Number((await restarted.pool.query("select count(*)::int as n from sources")).rows[0].n),
        1,
      );
      assert.equal(runtimeEnv.inspectCalls.length, 3);

      await restarted.pool.query(
        "update post_transfers set state='working',handed_at=null where asset=$1",
        [movie.asset],
      );
      await restarted.pool.query("update acquisition_steps set state='prestaged' where asset=$1", [
        movie.asset,
      ]);
      const replayed = new State(schema);
      try {
        const crashReplay = new PostTransfer(replayed, storageEnv.storage, qbEnv.qb);
        assert.equal(await crashReplay.reconcile(), 1);
        const repaired = (
          await replayed.pool.query("select state,error,handed_at from post_transfers where asset=$1", [
            movie.asset,
          ])
        ).rows[0] as { state: string; error: string | null; handed_at: Date | null };
        assert.equal(repaired.state, "handed");
        assert.equal(repaired.error, null);
        assert.ok(repaired.handed_at);
        const repairedStep = (
          await replayed.pool.query("select state from acquisition_steps where asset=$1", [movie.asset])
        ).rows[0] as { state: string };
        assert.equal(repairedStep.state, "bound");
        assert.equal(
          Number((await replayed.pool.query("select count(*)::int as n from sources")).rows[0].n),
          1,
        );
        assert.equal(
          Number((await replayed.pool.query("select count(*)::int as n from post_transfers")).rows[0].n),
          1,
        );
        assert.equal(storageEnv.copies.length, 1);
        assert.equal(runtimeEnv.inspectCalls.length, 3);
        assert.equal(qbEnv.calls.filter((call) => call === "stage").length, 1);
      } finally {
        await replayed.close();
      }
    } finally {
      await restarted.close();
    }
  });
});

test("revoked trust after full measurement stops the prepared row without binding", async (t) => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
    const runtimeEnv = runtime(t, files);
    const storageEnv = fakeStorage(files);
    const qbEnv = fakeQb();
    qbEnv.set([videoFile(), subtitleFile()], "stoppedDL");

    const movie = await seedMovie(state, { accepted: false, enabled: true, revision: 3 });
    await prestage(state, movie);
    const post = new PostTransfer(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await post.reconcile(), 1);
    let postRow = (
      await state.pool.query("select state,error,hash,evidence from post_transfers where asset=$1", [
        movie.asset,
      ])
    ).rows[0] as {
      state: string;
      error: string | null;
      hash: string | null;
      evidence: Record<string, unknown>;
    };
    assert.equal(postRow.state, "held");
    assert.equal(postRow.error, "RIGHTS_REVIEW");
    assert.equal(postRow.hash, MOVIE_HASH);
    assert.equal(runtimeEnv.inspectCalls.length, 0);
    assert.equal(storageEnv.copies.length, 0);

    assert.equal(await post.reconcile(), 1);
    assert.equal(runtimeEnv.inspectCalls.length, 0);

    const trusted = await state.tx((db) =>
      control(db, movie.actor, `/trust ${movie.request} ${movie.key}`),
    );
    assert.match(trusted, /Trusted prowlarr\/SyntheticLiveSource for movie/);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n),
      1,
    );
    const search = (
      await state.pool.query("select revision,phase from searches where request=$1", [movie.request])
    ).rows[0] as { revision: number; phase: string };
    assert.equal(search.revision, 4);
    assert.equal(search.phase, "transferring");

    assert.equal(await post.reconcile(), 1);
    postRow = (
      await state.pool.query("select state,error,hash,evidence from post_transfers where asset=$1", [
        movie.asset,
      ])
    ).rows[0] as typeof postRow;
    assert.equal(postRow.state, "held");
    assert.equal(postRow.error, "SUBTITLE_REVIEW");
    assert.equal(postRow.hash, MOVIE_HASH);
    assert.equal((postRow.evidence.technical as Record<string, unknown>).width, 1920);
    assert.equal(runtimeEnv.inspectCalls.length, 1);
    assert.equal(storageEnv.copies.length, 0);
    const stepAtMeasurement = (
      await state.pool.query("select state,revision from acquisition_steps where asset=$1", [
        movie.asset,
      ])
    ).rows[0] as { state: string; revision: number };
    assert.equal(stepAtMeasurement.state, "prestaged");
    assert.equal(stepAtMeasurement.revision, 4);

    const revoked = await state.tx((db) =>
      control(db, movie.actor, `/revoke ${movie.request} ${movie.key}`),
    );
    assert.match(revoked, /Revoked prowlarr\/SyntheticLiveSource/);
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from trusted_sources")).rows[0].n),
      0,
    );
    const stopping = (
      await state.pool.query("select state,error from acquisition_steps where asset=$1", [movie.asset])
    ).rows[0] as { state: string; error: string | null };
    assert.equal(stopping.state, "prestop");
    assert.equal(stopping.error, "REVOKED");

    assert.equal(await post.reconcile(), 0);
    postRow = (
      await state.pool.query("select state,error,hash,evidence from post_transfers where asset=$1", [
        movie.asset,
      ])
    ).rows[0] as typeof postRow;
    assert.equal(postRow.state, "stopped");
    assert.equal(postRow.error, "REVOKED");
    assert.equal(
      (await state.pool.query("select state from assets where id=$1", [movie.asset])).rows[0].state,
      "needs_source",
    );
    assert.equal(
      Number((await state.pool.query("select count(*)::int as n from sources")).rows[0].n),
      0,
    );
    assert.equal(storageEnv.copies.length, 0);
    assert.equal(runtimeEnv.inspectCalls.length, 1);

    const staging = new Staging(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await staging.reconcile(), 1);
    const stoppedStep = (
      await state.pool.query("select state,error from acquisition_steps where asset=$1", [movie.asset])
    ).rows[0] as { state: string; error: string | null };
    assert.equal(stoppedStep.state, "prestopped");
    assert.equal(stoppedStep.error, "REVOKED");

    const restarted = new State(schema);
    try {
      const replay = new PostTransfer(restarted, storageEnv.storage, qbEnv.qb);
      assert.equal(await replay.reconcile(), 0);
      postRow = (
        await restarted.pool.query(
          "select state,error,hash,evidence from post_transfers where asset=$1",
          [movie.asset],
        )
      ).rows[0] as typeof postRow;
      assert.equal(postRow.state, "stopped");
      assert.equal(postRow.error, "REVOKED");
      assert.equal(
        Number((await restarted.pool.query("select count(*)::int as n from sources")).rows[0].n),
        0,
      );
      assert.equal(storageEnv.copies.length, 0);
      assert.equal(runtimeEnv.inspectCalls.length, 1);
    } finally {
      await restarted.close();
    }
  });
});
test("post-transfer alerts are durable, owner-scoped, deduplicated and guarded in isolated PostgreSQL", async (t) => {
  await withSchema(async (state, schema) => {
    await assertIsolated(state, schema);
    const files = new Map<string, Buffer>([[INCOMPLETE, MOVIE]]);
    const runtimeEnv = runtime(t, files);
    const storageEnv = fakeStorage(files);
    const qbEnv = fakeQb();
    qbEnv.set([videoFile(), subtitleFile()], "stoppedDL");

    const owner = await seedMovie(state, {
      accepted: true,
      enabled: true,
      actor: "telegram:1001",
    });
    await prestage(state, owner);
    const post = new PostTransfer(state, storageEnv.storage, qbEnv.qb);
    assert.equal(await post.reconcile(), 1);
    let alerts = (
      await state.pool.query(
        "select id,request,body,asset,post_revision,post_state,error_code,sent from search_alerts where asset=$1 order by id",
        [owner.asset],
      )
    ).rows as {
      id: number;
      request: string;
      body: string;
      asset: string;
      post_revision: number;
      post_state: string;
      error_code: string | null;
      sent: Date | null;
    }[];
    assert.equal(alerts.length, 2);
    assert.equal(alerts.filter((row) => row.sent === null).length, 1);
    assert.equal(alerts[1].request, owner.request);
    assert.equal(alerts[1].post_state, "held");
    assert.equal(alerts[1].error_code, "SUBTITLE_REVIEW");
    assert.match(alerts[1].body, /Post-transfer verification held .* SUBTITLE_REVIEW\. Action:/);

    assert.equal(await post.reconcile(), 1);
    const restarted = new State(schema);
    try {
      const replay = new PostTransfer(restarted, storageEnv.storage, qbEnv.qb);
      assert.equal(await replay.reconcile(), 1);
      assert.equal(
        Number(
          (await restarted.pool.query("select count(*)::int as n from search_alerts where asset=$1", [
            owner.asset,
          ])).rows[0].n,
        ),
        2,
      );
      addSubtitles(files);
      assert.equal(await replay.reconcile(), 1);
      const handed = (
        await restarted.pool.query(
          "select state,error from post_transfers where asset=$1",
          [owner.asset],
        )
      ).rows[0] as { state: string; error: string | null };
      assert.equal(handed.state, "handed");
      assert.equal(handed.error, null);
      assert.equal(
        (await restarted.pool.query("select state from assets where id=$1", [owner.asset]))
          .rows[0].state,
        "queued",
      );
      assert.equal(
        Number(
          (await restarted.pool.query("select count(*)::int as n from notices where request=$1", [
            owner.request,
          ])).rows[0].n,
        ),
        0,
      );
      assert.equal(
        (await restarted.pool.query("select notified from requests where id=$1", [owner.request]))
          .rows[0].notified,
        false,
      );
      const handedAlert = (
        await restarted.pool.query(
          "select body,post_state,sent from search_alerts where asset=$1 order by id desc limit 1",
          [owner.asset],
        )
      ).rows[0] as { body: string; post_state: string; sent: Date | null };
      assert.equal(handedAlert.post_state, "handed");
      assert.equal(handedAlert.sent, null);
      assert.match(handedAlert.body, /handed off for library import/);
      assert.match(handedAlert.body, /Not yet available in the library/);
      assert.equal(handedAlert.body.includes(STAGED), false);
      assert.equal(handedAlert.body.includes(MOVIE_HASH), false);
      assert.equal(runtimeEnv.inspectCalls.length >= 1, true);

      const second = await seedMovie(state, {
        accepted: false,
        enabled: true,
        actor: "telegram:2002",
      });
      await prestage(state, second);
      await insertHeldPost(state, second, new Date());
      await insertPostAlert(state, second.asset, second.request, "held", "RIGHTS_REVIEW");

      const local = await seedMovie(state, {
        accepted: false,
        enabled: true,
        actor: "local",
      });
      await prestage(state, local);
      await insertHeldPost(state, local, new Date());
      await insertPostAlert(state, local.asset, local.request, "held", "RIGHTS_REVIEW");

      const stale = await seedMovie(state, {
        accepted: false,
        enabled: true,
        actor: "telegram:4004",
      });
      await prestage(state, stale);
      await insertHeldPost(state, stale, new Date());
      await insertPostAlert(state, stale.asset, stale.request, "held", "RIGHTS_REVIEW");
      await state.pool.query("update searches set revision=revision+1 where request=$1", [
        stale.request,
      ]);
      await suppressStalePostAlerts(state);
      assert.equal(
        Number(
          (await state.pool.query(
            "select count(*)::int as n from search_alerts where asset=$1 and sent is null",
            [stale.asset],
          )).rows[0].n,
        ),
        0,
      );

      const cancelled = await seedMovie(state, {
        accepted: false,
        enabled: true,
        actor: "telegram:5005",
      });
      await prestage(state, cancelled);
      await insertHeldPost(state, cancelled, new Date());
      await insertPostAlert(state, cancelled.asset, cancelled.request, "held", "RIGHTS_REVIEW");
      assert.match(
        await state.tx((db) => control(db, cancelled.actor, "/cancel " + cancelled.request)),
        /Search cancelled/,
      );
      assert.equal(
        Number(
          (await state.pool.query(
            "select count(*)::int as n from search_alerts where asset=$1 and sent is null",
            [cancelled.asset],
          )).rows[0].n,
        ),
        0,
      );

      const sent: { actor: string; body: string; request: string }[] = [];
      await deliverAlerts(state, async (actor, body, request) => {
        sent.push({ actor, body, request });
      });
      assert.equal(sent.length, 2);
      assert.deepEqual(
        sent.map((row) => row.actor).sort(),
        ["telegram:1001", "telegram:2002"],
      );
      const handedNotice = sent.find((row) => row.actor === "telegram:1001");
      assert.ok(handedNotice);
      assert.equal(handedNotice.request, owner.request);
      assert.match(handedNotice.body, /handed off for library import/);
      assert.match(sent.find((row) => row.actor === "telegram:2002")?.body ?? "", /RIGHTS_REVIEW/);
      for (const row of sent) {
        assert.equal(row.body.includes(STAGED), false);
        assert.equal(row.body.includes(MOVIE_HASH), false);
        assert.equal(row.body.includes("Synthetic Live Feature"), false);
      }
      const after = sent.length;
      await deliverAlerts(state, async (actor, body, request) => {
        sent.push({ actor, body, request });
      });
      assert.equal(sent.length, after);
      const localChat = await restarted.pool.query(
        "select a.body from search_alerts a join requests r on r.id=a.request where r.actor='local' and a.sent is null and a.asset=$1",
        [local.asset],
      );
      assert.equal(localChat.rowCount, 1);
      assert.match(localChat.rows[0].body, /RIGHTS_REVIEW/);
      assert.equal(
        Number(
          (await restarted.pool.query(
            "select count(*)::int as n from search_alerts where asset=any($1::uuid[]) and sent is null",
            [[owner.asset, second.asset, local.asset, stale.asset, cancelled.asset]],
          )).rows[0].n,
        ),
        1,
      );
    } finally {
      await restarted.close();
    }
  });
});