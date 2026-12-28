import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalog } from "../packages/core/catalog";
import { bookPath, generateBook } from "../packages/core/books";
import { DbMoveJournal, reconcileImportMoves } from "../packages/core/import-move";
import { prepare } from "../packages/core/intake";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";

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

    // Both exist: hold with a clear reason and delete nothing.
    const data3 = Buffer.from("synthetic isolated move bytes three");
    const hash3 = digest(data3);
    const p3 = paths("three.mkv");
    await writeFile(p3.source, data3);
    await writeFile(p3.target, data3);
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
    assert.equal(move3.error, "MOVE_BOTH_EXIST");
    assert.deepEqual(await readFile(p3.source), data3);
    assert.deepEqual(await readFile(p3.target), data3);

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
