import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalog } from "../packages/core/catalog";
import { bookPath, generateBook } from "../packages/core/books";
import { DbMoveJournal, reconcileImportMoves } from "../packages/core/import-move";
import { prepare } from "../packages/core/intake";
import { admitDownload, correctDownloadSize, estimateBytes } from "../packages/core/space";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { Pipeline } from "../packages/core/worker";

async function withSchema<T>(fn: (state: State) => Promise<T>): Promise<T> {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const parent = new State();
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    return await fn(state);
  } finally {
    try {
      if (state) await state.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

async function tempStorage(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mm-import-move-db-")));
  await mkdir(join(root, "Processing"), { recursive: true });
  const storage = new Storage(root);
  storage.verify = async () => ({ free: 100 * 2 ** 30, total: 200 * 2 ** 30 });
  (storage as unknown as { move: (a: string, b: string) => Promise<void> }).move = async (
    source,
    target,
  ) => {
    await rename(source, target);
  };
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, storage };
}

async function insertAsset(state: State, unit: number, hash: string, sourceName: string) {
  const id = crypto.randomUUID();
  await state.pool.query(
    "insert into assets(id,title,season,unit,state) values($1,'demo',1,$2,'needs_source')",
    [id, unit],
  );
  await state.pool.query(
    "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,$3,$4,'{}'::jsonb)",
    [id, hash, sourceName, 10],
  );
  return id;
}

test("durable move intents reconcile source-only, target-only, both and neither without deleting files", async (t) => {
  await withSchema(async (state) => {
    const { root, storage } = await tempStorage(t);
    await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
    await mkdir(join(root, "Library", "Movies"), { recursive: true });
    const paths = (name: string) => ({
      source: join(root, "Downloads", "Incomplete", name),
      target: join(root, "Library", "Movies", name),
    });

    // Source only: reconcile continues the move and updates the source row.
    const data1 = Buffer.from("synthetic isolated move bytes one");
    const hash1 = digest(data1);
    const p1 = paths("one.mkv");
    await writeFile(p1.source, data1);
    const asset1 = await insertAsset(state, 1, hash1, "one.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset1, p1.source, p1.target, data1.length, hash1],
    );
    await reconcileImportMoves(state, storage);
    assert.deepEqual(await readFile(p1.target), data1);
    await assert.rejects(stat(p1.source), /ENOENT/);
    const move1 = (await state.pool.query("select state from import_moves where asset=$1", [asset1]))
      .rows[0];
    assert.equal(move1.state, "done");
    const source1 = (await state.pool.query("select moved_to from sources where asset=$1", [asset1]))
      .rows[0];
    assert.equal(source1.moved_to, p1.target);

    // Target only: reconcile finishes from the verified target (crash after rename).
    const data2 = Buffer.from("synthetic isolated move bytes two");
    const hash2 = digest(data2);
    const p2 = paths("two.mkv");
    await writeFile(p2.target, data2);
    const asset2 = await insertAsset(state, 2, hash2, "two.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset2, p2.source, p2.target, data2.length, hash2],
    );
    await reconcileImportMoves(state, storage);
    assert.deepEqual(await readFile(p2.target), data2);
    const move2 = (await state.pool.query("select state from import_moves where asset=$1", [asset2]))
      .rows[0];
    assert.equal(move2.state, "done");
    const source2 = (await state.pool.query("select moved_to from sources where asset=$1", [asset2]))
      .rows[0];
    assert.equal(source2.moved_to, p2.target);

    // Both exist with differing target content: hold and delete nothing.
    const data3 = Buffer.from("synthetic isolated move bytes three");
    const hash3 = digest(data3);
    const p3 = paths("three.mkv");
    await writeFile(p3.source, data3);
    await writeFile(p3.target, Buffer.from("different target bytes"));
    const asset3 = await insertAsset(state, 3, hash3, "three.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset3, p3.source, p3.target, data3.length, hash3],
    );
    await reconcileImportMoves(state, storage);
    const move3 = (
      await state.pool.query("select state,error from import_moves where asset=$1", [asset3])
    ).rows[0];
    assert.equal(move3.state, "held");
    assert.equal(move3.error, "MOVE_TARGET_MISMATCH");
    assert.deepEqual(await readFile(p3.source), data3);
    assert.deepEqual(await readFile(p3.target), Buffer.from("different target bytes"));

    // Neither exists: hold with a clear reason.
    const data4 = Buffer.from("synthetic isolated move bytes four");
    const hash4 = digest(data4);
    const p4 = paths("four.mkv");
    const asset4 = await insertAsset(state, 4, hash4, "four.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset4, p4.source, p4.target, data4.length, hash4],
    );
    await reconcileImportMoves(state, storage);
    const move4 = (
      await state.pool.query("select state,error from import_moves where asset=$1", [asset4])
    ).rows[0];
    assert.equal(move4.state, "held");
    assert.equal(move4.error, "MOVE_MISSING");
  });
});

async function seedDownload(
  state: State,
  options: {
    unit: number;
    kind: "movie" | "comic";
    bytes?: number;
    stateName?: string;
    progress?: number;
    changed?: Date;
    error?: string | null;
    admitted?: boolean;
    reserved?: number | null;
    bypasses?: number;
  },
) {
  const titleId = options.kind === "movie" ? "tmdb:1858" : "absolute";
  const request = crypto.randomUUID();
  const asset = crypto.randomUUID();
  const key = "key-" + asset.slice(0, 8);
  const changed = options.changed ?? new Date();
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,array[$3::int])",
    [request, titleId, options.unit],
  );
  await state.pool.query(
    "insert into searches(request,phase,due,expires,attempt,revision,changed,summary,enabled) values($1,'transferring',now()+interval '1 hour',now()+interval '1 day',1,1,now(),'synthetic',true)",
    [request],
  );
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack,priority) values($1,$2,$3,'{}',1,false,true,false,0)",
    [request, key, { bytes: options.bytes ?? null }],
  );
  await state.pool.query(
    "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'needs_source')",
    [asset, titleId, options.unit],
  );
  await state.pool.query(
    `insert into acquisition_steps(asset,request,key,state,progress,revision,changed,progress_at,error,admitted_at,reserved_bytes,admission_bypasses)
     values($1,$2,$3,$4,$5,1,$6,$6,$7::text,$8::timestamptz,$9::bigint,$10)`,
    [
      asset,
      request,
      key,
      options.stateName ?? "planned",
      options.progress ?? 0,
      changed,
      options.error ?? null,
      options.admitted ? changed : null,
      options.reserved ?? null,
      options.bypasses ?? 0,
    ],
  );
  return { asset, request, key };
}

function freeStorage(value: { free: number }) {
  return {
    verify: async () => ({ free: value.free, total: value.free * 2 }),
  } as unknown as Storage;
}

test("download admission reserves only admitted running remaining bytes and admits oldest first", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    await withSchema(async (state) => {
      const free = { free: Math.floor(1.4 * 2 ** 40) };
      const storage = freeStorage(free);
      const first = await seedDownload(state, { unit: 1, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 60_000) });
      const second = await seedDownload(state, { unit: 2, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 50_000) });
      await admitDownload(storage, state, { asset: first.asset, kind: "movie", bytes: 50 * 2 ** 30 });
      await admitDownload(storage, state, { asset: second.asset, kind: "movie", bytes: 50 * 2 ** 30 });
      const admitted = await state.pool.query(
        "select count(*)::int as n from acquisition_steps where admitted_at is not null",
      );
      assert.equal(Number(admitted.rows[0].n), 2);
    });
    await withSchema(async (state) => {
      const free = { free: 100 * 2 ** 30 };
      const storage = freeStorage(free);
      const first = await seedDownload(state, { unit: 1, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 60_000) });
      const second = await seedDownload(state, { unit: 2, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 50_000) });
      await admitDownload(storage, state, { asset: first.asset, kind: "movie", bytes: 50 * 2 ** 30 });
      await assert.rejects(
        admitDownload(storage, state, { asset: second.asset, kind: "movie", bytes: 50 * 2 ** 30 }),
        /Not enough free space/,
      );
      const comic = await seedDownload(state, {
        unit: 3,
        kind: "comic",
        bytes: 50 * 2 ** 20,
        changed: new Date(Date.now() - 40_000),
      });
      await admitDownload(storage, state, { asset: comic.asset, kind: "comic", bytes: 50 * 2 ** 20 });
      const bypass = (
        await state.pool.query("select admission_bypasses from acquisition_steps where asset=$1", [
          second.asset,
        ])
      ).rows[0];
      assert.equal(Number(bypass.admission_bypasses), 1, "small item passed the large one");
    });
    await withSchema(async (state) => {
      const free = { free: 100 * 2 ** 30 };
      const storage = freeStorage(free);
      const unknown = await seedDownload(state, { unit: 1, kind: "movie", changed: new Date(Date.now() - 60_000) });
      const comic = await seedDownload(state, {
        unit: 2,
        kind: "comic",
        bytes: 50 * 2 ** 20,
        changed: new Date(Date.now() - 50_000),
      });
      await admitDownload(storage, state, { asset: unknown.asset, kind: "movie" });
      const reserved = (
        await state.pool.query("select reserved_bytes from acquisition_steps where asset=$1", [
          unknown.asset,
        ])
      ).rows[0];
      assert.equal(Number(reserved.reserved_bytes), estimateBytes("movie"));
      await admitDownload(storage, state, { asset: comic.asset, kind: "comic", bytes: 50 * 2 ** 20 });
    });
    await withSchema(async (state) => {
      const free = { free: 25 * 2 ** 30 };
      const storage = freeStorage(free);
      const comics = [];
      for (let i = 1; i <= 10; i++)
        comics.push(
          await seedDownload(state, {
            unit: i,
            kind: "comic",
            changed: new Date(Date.now() - 60_000 + i * 1000),
          }),
        );
      for (const comic of comics)
        await admitDownload(storage, state, { asset: comic.asset, kind: "comic" });
      const film = await seedDownload(state, {
        unit: 11,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 50_000),
      });
      await assert.rejects(
        admitDownload(storage, state, { asset: film.asset, kind: "movie", bytes: 50 * 2 ** 30 }),
        /Not enough free space/,
      );
    });
    await withSchema(async (state) => {
      const free = { free: 200 * 2 ** 30 };
      const storage = freeStorage(free);
      const running = await seedDownload(state, {
        unit: 1,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        stateName: "downloading",
        progress: Math.floor(50 * 2 ** 30 * 0.9),
        admitted: true,
        reserved: 50 * 2 ** 30,
        changed: new Date(),
      });
      const next = await seedDownload(state, {
        unit: 2,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 60_000),
      });
      await admitDownload(storage, state, { asset: next.asset, kind: "movie", bytes: 50 * 2 ** 30 });
      const abandoned = await seedDownload(state, {
        unit: 3,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        stateName: "downloading",
        admitted: true,
        reserved: 50 * 2 ** 30,
        changed: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });
      const paused = await seedDownload(state, {
        unit: 4,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        stateName: "downloading",
        error: "OWNER_PAUSED",
        admitted: true,
        reserved: 50 * 2 ** 30,
        changed: new Date(),
      });
      const third = await seedDownload(state, {
        unit: 5,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 40_000),
      });
      await admitDownload(storage, state, { asset: third.asset, kind: "movie", bytes: 50 * 2 ** 30 });
      const cleared = await state.pool.query(
        "select asset,admitted_at from acquisition_steps where asset=any($1::uuid[])",
        [[abandoned.asset, paused.asset]],
      );
      for (const row of cleared.rows as { admitted_at: unknown }[]) assert.equal(row.admitted_at, null);
      assert.ok(running.asset);
    });
    await withSchema(async (state) => {
      const free = { free: 100 * 2 ** 30 };
      const storage = freeStorage(free);
      const first = await seedDownload(state, { unit: 1, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 60_000) });
      const second = await seedDownload(state, { unit: 2, kind: "movie", bytes: 50 * 2 ** 30, changed: new Date(Date.now() - 50_000) });
      const results = await Promise.allSettled([
        admitDownload(storage, state, { asset: first.asset, kind: "movie", bytes: 50 * 2 ** 30 }),
        admitDownload(storage, state, { asset: second.asset, kind: "movie", bytes: 50 * 2 ** 30 }),
      ]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(results.filter((result) => result.status === "rejected").length, 1);
      const admitted = await state.pool.query(
        "select count(*)::int as n from acquisition_steps where admitted_at is not null",
      );
      assert.equal(Number(admitted.rows[0].n), 1);
    });
    await withSchema(async (state) => {
      const free = { free: 25 * 2 ** 30 };
      const storage = freeStorage(free);
      const unknown = await seedDownload(state, { unit: 1, kind: "comic", changed: new Date(Date.now() - 60_000) });
      await admitDownload(storage, state, { asset: unknown.asset, kind: "comic" });
      await assert.rejects(
        correctDownloadSize(storage, state, unknown.asset, 6 * 2 ** 30, { kind: "comic" }),
        /Not enough free space/,
      );
      const cleared = (
        await state.pool.query("select admitted_at from acquisition_steps where asset=$1", [
          unknown.asset,
        ])
      ).rows[0];
      assert.equal(cleared.admitted_at, null);
      await correctDownloadSize(storage, state, unknown.asset, 4 * 2 ** 30, { kind: "comic" });
    });
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});

test("download admission reports waiting for an older queued transfer instead of low space", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    await withSchema(async (state) => {
      const free = { free: 100 * 2 ** 30 };
      const storage = freeStorage(free);
      const older = await seedDownload(state, {
        unit: 1,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 60_000),
      });
      const younger = await seedDownload(state, {
        unit: 2,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 50_000),
      });
      await assert.rejects(
        admitDownload(storage, state, {
          asset: younger.asset,
          kind: "movie",
          bytes: 50 * 2 ** 30,
        }),
        (error: Error & {
          code?: string;
          reason?: string;
          older?: string;
          olderRequest?: string;
          olderBytes?: number;
        }) => {
          assert.notEqual(error.code, "LOW_SPACE");
          assert.equal(error.code, "TRANSFER_BUSY");
          assert.equal(error.reason, "WAITING_FOR_OLDER");
          assert.equal(error.older, older.asset);
          assert.equal(error.olderRequest, older.request);
          assert.equal(error.olderBytes, 50 * 2 ** 30);
          assert.match(
            error.message,
            new RegExp("Waiting for older queued transfer " + older.request.slice(0, 8)),
          );
          assert.match(error.message, /50\.0 GB remaining/);
          assert.match(error.message, /free space 100\.0 GB/);
          assert.doesNotMatch(error.message, /Not enough free space/);
          return true;
        },
      );
      const row = (
        await state.pool.query("select admitted_at from acquisition_steps where asset=$1", [
          younger.asset,
        ])
      ).rows[0];
      assert.equal(row.admitted_at, null);
      await admitDownload(storage, state, {
        asset: older.asset,
        kind: "movie",
        bytes: 50 * 2 ** 30,
      });
    });
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});

test("admission ignores older planned steps on waiting, review or disabled searches but still yields to active transferring ones", async () => {
  const previous = process.env.MIN_FREE_GIB;
  try {
    process.env.MIN_FREE_GIB = "20";
    await withSchema(async (state) => {
      const free = { free: 100 * 2 ** 30 };
      const storage = freeStorage(free);
      let unit = 1;
      for (const mode of ["waiting", "review", "disabled"]) {
        const older = await seedDownload(state, {
          unit: unit++,
          kind: "movie",
          bytes: 50 * 2 ** 30,
          changed: new Date(Date.now() - 60_000),
        });
        const younger = await seedDownload(state, {
          unit: unit++,
          kind: "movie",
          bytes: 50 * 2 ** 30,
          changed: new Date(Date.now() - 50_000),
        });
        if (mode === "disabled")
          await state.pool.query("update searches set enabled=false where request=$1", [
            older.request,
          ]);
        else
          await state.pool.query("update searches set phase=$2 where request=$1", [
            older.request,
            mode,
          ]);
        await admitDownload(storage, state, {
          asset: younger.asset,
          kind: "movie",
          bytes: 50 * 2 ** 30,
        });
        const admitted = (
          await state.pool.query("select admitted_at from acquisition_steps where asset=$1", [
            younger.asset,
          ])
        ).rows[0];
        assert.ok(admitted.admitted_at, mode + " older step must not block admission");
        await state.pool.query("update acquisition_steps set state='stopped' where asset=$1", [
          younger.asset,
        ]);
      }
      const activeOlder = await seedDownload(state, {
        unit: unit++,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 60_000),
      });
      const activeYounger = await seedDownload(state, {
        unit: unit++,
        kind: "movie",
        bytes: 50 * 2 ** 30,
        changed: new Date(Date.now() - 50_000),
      });
      await assert.rejects(
        admitDownload(storage, state, {
          asset: activeYounger.asset,
          kind: "movie",
          bytes: 50 * 2 ** 30,
        }),
        (error: Error & { reason?: string; older?: string }) => {
          assert.equal(error.reason, "WAITING_FOR_OLDER");
          assert.equal(error.older, activeOlder.asset);
          return true;
        },
      );
    });
  } finally {
    if (previous === undefined) delete process.env.MIN_FREE_GIB;
    else process.env.MIN_FREE_GIB = previous;
  }
});

test("offline volume keeps move intents pending and finishes after reconnect", async (t) => {
  await withSchema(async (state) => {
    const { root, storage } = await tempStorage(t);
    const data = Buffer.from("synthetic offline reconcile bytes");
    const hash = digest(data);
    const source = join(root, "Downloads", "Incomplete", "offline.mkv");
    const target = join(root, "Library", "Movies", "offline.mkv");
    await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
    await mkdir(join(root, "Library", "Movies"), { recursive: true });
    await writeFile(source, data);
    const asset = await insertAsset(state, 1, hash, "offline.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset, source, target, data.length, hash],
    );
    const online = storage.verify.bind(storage);
    storage.verify = async () => {
      throw Error("VOLUME_OFFLINE");
    };
    await reconcileImportMoves(state, storage);
    let row = (await state.pool.query("select state,error from import_moves where asset=$1", [asset]))
      .rows[0];
    assert.equal(row.state, "intent");
    assert.equal(row.error, null);
    assert.deepEqual(await readFile(source), data);
    // A wrongly held VOLUME_OFFLINE row is reconciled too.
    await state.pool.query(
      "update import_moves set state='held',error='VOLUME_OFFLINE' where asset=$1",
      [asset],
    );
    storage.verify = online;
    await reconcileImportMoves(state, storage);
    row = (await state.pool.query("select state,error from import_moves where asset=$1", [asset]))
      .rows[0];
    assert.equal(row.state, "done");
    assert.deepEqual(await readFile(target), data);
    await assert.rejects(stat(source), /ENOENT/);
    // Crash after rename plus offline finishes by itself when online.
    const data2 = Buffer.from("synthetic offline crash after rename bytes");
    const hash2 = digest(data2);
    const source2 = join(root, "Downloads", "Incomplete", "offline2.mkv");
    const target2 = join(root, "Library", "Movies", "offline2.mkv");
    await writeFile(target2, data2);
    const asset2 = await insertAsset(state, 2, hash2, "offline2.mkv");
    await state.pool.query(
      "insert into import_moves(asset,source,target,size_bytes,sha256,state) values($1,$2,$3,$4,$5,'intent')",
      [asset2, source2, target2, data2.length, hash2],
    );
    storage.verify = async () => {
      throw Error("VOLUME_OFFLINE");
    };
    await reconcileImportMoves(state, storage);
    row = (await state.pool.query("select state from import_moves where asset=$1", [asset2]))
      .rows[0];
    assert.equal(row.state, "intent");
    storage.verify = online;
    await reconcileImportMoves(state, storage);
    row = (await state.pool.query("select state from import_moves where asset=$1", [asset2]))
      .rows[0];
    assert.equal(row.state, "done");
  });
});

test("both existing target finishes and records leftover only when another row references the source", async (t) => {
  await withSchema(async (state) => {
    const { root, storage } = await tempStorage(t);
    const data = Buffer.from("synthetic both existing reference bytes");
    const hash = digest(data);
    const source = join(root, "Downloads", "Incomplete", "shared.mkv");
    const target = join(root, "Library", "Movies", "shared.mkv");
    await mkdir(join(root, "Downloads", "Incomplete"), { recursive: true });
    await mkdir(join(root, "Library", "Movies"), { recursive: true });
    await writeFile(source, data);
    await writeFile(target, data);
    const asset = await insertAsset(state, 1, hash, "shared.mkv");
    const other = crypto.randomUUID();
    await state.pool.query(
      "insert into assets(id,title,season,unit,state) values($1,'demo',1,2,'needs_source')",
      [other],
    );
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'shared.mkv',10,'{}'::jsonb)",
      [other, digest("other")],
    );
    const journal = new DbMoveJournal(state);
    await storage.moveVerified(source, target, data.length, hash, { journal, asset });
    assert.deepEqual(await readFile(source), data, "referenced source is left in place");
    let row = (
      await state.pool.query("select state,leftover_source from import_moves where asset=$1", [asset])
    ).rows[0];
    assert.equal(row.state, "done");
    assert.equal(row.leftover_source, source);
    await state.pool.query("delete from sources where asset=$1", [other]);
    await storage.moveVerified(source, target, data.length, hash, { journal, asset });
    await assert.rejects(stat(source), /ENOENT/);
    row = (
      await state.pool.query("select state,leftover_source from import_moves where asset=$1", [asset])
    ).rows[0];
    assert.equal(row.state, "done");
    assert.equal(row.leftover_source, null);
  });
});

test("old rows with null moved_to resolve the available Library file and settle quietly", async (t) => {
  await withSchema(async (state) => {
    const { root, storage } = await tempStorage(t);
    const demo = catalog.find((entry) => entry.id === "demo");
    assert.ok(demo);
    const title = {
      id: "old-comic",
      name: demo.name,
      year: demo.year,
      kind: "comic" as const,
      aliases: [],
    };
    await state.tx((db) => state.put(db, title));
    const book = await generateBook(demo, 1);
    const hash = digest(book);
    const dest = bookPath({ ...title, volumesOnly: false }, 1);
    const target = join(root, ...dest.parts, dest.name);
    await mkdir(join(root, ...dest.parts), { recursive: true });
    await writeFile(target, book);
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into assets(id,title,season,unit,state,retry_at) values($1,$2,1,1,'retry',now())",
      [asset, title.id],
    );
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'old.cbz',$3,'{}'::jsonb)",
      [asset, hash, book.length],
    );
    const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
      state,
      storage,
      library: { verify: async () => "remote-id" },
      queue: { add: async () => undefined, close: async () => undefined },
      notify: undefined,
      seriesArt: undefined,
    });
    await pipeline.process(asset);
    const row = (
      await state.pool.query("select state,filename from assets where id=$1", [asset])
    ).rows[0];
    assert.equal(row.state, "available");
    assert.equal(row.filename, target);
    const source = (await state.pool.query("select moved_to from sources where asset=$1", [asset]))
      .rows[0];
    assert.equal(source.moved_to, target);
  });
});

test("old rows with moved_to resolve the Library file after Complete cleanup", async (t) => {
  await withSchema(async (state) => {
    const { root, storage } = await tempStorage(t);
    const title = catalog.find((entry) => entry.id === "demo");
    assert.ok(title);
    const book = await generateBook(title, 1);
    const hash = digest(book);
    const dest = bookPath({ ...title, volumesOnly: false }, 1);
    const target = join(root, ...dest.parts, dest.name);
    await mkdir(join(root, ...dest.parts), { recursive: true });
    await writeFile(target, book);
    const asset = crypto.randomUUID();
    await state.pool.query(
      "insert into assets(id,title,season,unit,state,hash,filename,report) values($1,$2,1,1,'available',$3,$4,'{}'::jsonb)",
      [asset, title.id, hash, target],
    );
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence,moved_to,moved_at) values($1,$2,'old.cbz',$3,'{}'::jsonb,$4,now())",
      [asset, hash, book.length, target],
    );
    const prepared = await prepare(
      storage,
      { id: asset, data: title, season: 1, unit: 1 },
      {
        hash,
        source_name: "old.cbz",
        size_bytes: String(book.length),
        evidence: null,
        moved_to: target,
      },
      true,
      { journal: new DbMoveJournal(state), asset },
    );
    assert.equal(prepared.filename, target);
    assert.deepEqual(await readFile(target), book);
    await assert.rejects(stat(join(root, "Downloads", "Complete", "old.cbz")), /ENOENT/);
    const row = (await state.pool.query("select moved_to from sources where asset=$1", [asset]))
      .rows[0];
    assert.equal(row.moved_to, target);
  });
});
