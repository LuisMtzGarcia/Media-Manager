import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { digest, State } from "../packages/core/state";
import { Storage, fileHash } from "../packages/core/storage";
import { videoPath, prepare, bind, preview, type Authorized } from "../packages/core/intake";
import { Requests } from "../packages/core/requests";
import { Pipeline } from "../packages/core/worker";
test("owner binding enforces requested identity and SHA, rechecks before publish and deduplicates", async () => {
  const parent = new State(),
    storage = new Storage();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  const p = new Pipeline(state);
  try {
    await state.migrate();
    await state.pool.query("update titles set data=data-'generated' where id='demo'");
    const request = new Requests(state);
    await request.handle("local", "a", "download Signal Harbor issue 1");
    await request.handle("local", "b", "yes");
    const { id } = (await state.pool.query("select id from assets")).rows[0];
    const paths = ["Downloads", "Complete"];
    const data = await generateBook(catalog[0], 1);
    const filename = basename(await storage.publish(paths, "intake-" + digest(data) + ".cbz", data));
    assert.equal((await preview(storage, filename)).hash, digest(data));
    await assert.rejects(bind(state, storage, id, filename, "b".repeat(64)), /CHECKSUM/);
    await bind(state, storage, id, filename, digest(data));
    await assert.rejects(bind(state, storage, id, filename, digest(data)), /NOT_REQUESTED/);
    await state.pool.query("update sources set hash=repeat('a',64)");
    await assert.rejects(p.process(id), /CHECKSUM/);
    assert.equal((await state.pool.query("select state from assets")).rows[0].state, "held");
    await state.pool.query("update sources set hash=$1", [digest(data)]);
    await state.pool.query("update assets set state='queued',retry_at=now()");
    const original = p.library.verify.bind(p.library);
    p.library.verify = async () => {
      throw Error("SCAN_PENDING");
    };
    await assert.rejects(p.process(id), /SCAN_PENDING/);
    await p.deliver();
    assert.equal((await state.pool.query("select * from notices")).rowCount, 0);
    p.library.verify = original;
    await state.pool.query("update assets set retry_at=now()");
    await state.pool.query("update sources set source_name='unmounted.cbz'");
    await p.process(id);
    await p.deliver();
    assert.equal((await state.pool.query("select * from notices")).rowCount, 1);
  } finally {
    await p.close();
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
test("external full SRT evidence bound to generated MKV and safe interrupted copy", async (t) => {
  const state = new State(),
    storage = new Storage();
  try {
    const row = (
      await state.pool.query(
        "select filename from assets where title='demo-tv' and state='available' limit 1",
      )
    ).rows[0];
    if (!row) return t.skip("Run Harbor Lights first");
    await storage.verify();
    const data = await readFile(row.filename);
    const hash = digest(data);
    const dir = ["Downloads", "Complete"];
    const name = "intake-" + hash + ".mkv";
    await storage.publish(dir, name, data);
    const tracks = [];
    for (const tag of ["en", "es-MX"]) {
      const text = Buffer.from(
        "1\n00:00:00,100 --> 00:00:02,500\n" +
          tag +
          " first\n\n2\n00:00:03,000 --> 00:00:05,800\n" +
          tag +
          " last\n",
      );
      const side = "fixture-" + digest(text) + ".srt";
      await storage.publish(dir, side, text);
      tracks.push({
        name: side,
        hash: digest(text),
        language: tag,
        full: true as const,
        forced: false as const,
        verifiedDriftMs: 0,
      });
    }
    const target = { id: "test", data: catalog[2], season: 1, unit: 1 };
    const source: Authorized = {
      hash,
      source_name: name,
      size_bytes: String(data.length),
      evidence: { verifiedFor: hash, tracks },
    };
    await assert.rejects(
      prepare(storage, target, { ...source, evidence: { verifiedFor: "a".repeat(64), tracks } }, false),
      /STALE_EVIDENCE/,
    );
    const check = await prepare(storage, target, source, false);
    assert.ok("ready" in check.report && check.report.ready);
    const parts = ["Processing", "Copy verification"];
    const existing = await storage.dir(parts, true);
    const dest = "fixture-" + crypto.randomUUID() + ".mkv";
    assert.ok(existing.startsWith("D:"));
    await storage.publish(["Processing"], hash + ".copy.part", data.subarray(0, 1024));
    const output = await storage.publishLarge(parts, dest, name, data.length, hash);
    assert.equal(await fileHash(output), hash);
    assert.equal(await storage.publishLarge(parts, dest, name, data.length, hash), output);
  } finally {
    await state.close();
  }
});
test("recovery and delayed notices require both approved subtitles at their published paths", async () => {
  const parent = new State();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema);
  const p = new Pipeline(state);
  try {
    await state.migrate();
    await state.pool.query("update titles set data=data-'generated' where id='demo-tv'");
    const request = new Requests(state);
    await request.handle("local", "a", "download Harbor Lights episode 1");
    await request.handle("local", "b", "yes");
    const { id } = (await state.pool.query("select id from assets")).rows[0];
    const storage = new Storage();
    const dir = ["Processing", "Recovery checks", schema];
    const { stem, parts } = videoPath(catalog[2], 1, 1);
    p.storage.dir = async (path) => {
      assert.deepEqual(path, parts);
      return storage.dir(dir);
    };
    const data = Buffer.from("isolated hash fixture");
    const filename = await storage.publish(dir, stem + ".mkv", data);
    const hash = digest(data);
    const track = (tag: string) => ({
      name: tag + ".srt",
      hash: digest(tag),
      language: tag,
      full: true,
      forced: false,
      verifiedDriftMs: 0,
    });
    const manifest = { verifiedFor: hash, tracks: [track("en"), track("es-419")] };
    await state.pool.query("update assets set state='retry',filename=$1,hash=$2,report='{}'", [
      filename,
      hash,
    ]);
    await assert.rejects(p.process(id), /NEEDS_SOURCE/);
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,'offline.mkv',$3,$4)",
      [id, hash, data.length, manifest],
    );
    await storage.publish(dir, stem + ".en.srt", Buffer.from("en"));
    await state.pool.query("update assets set state='retry',retry_at=now()");
    await assert.rejects(p.process(id), /SUBTITLE_REVIEW/);
    assert.equal((await state.pool.query("select state from assets")).rows[0].state, "held");
    // Simulate a notification retry after a prior successful scan.
    await state.pool.query("update assets set state='available'");
    await p.deliver();
    assert.equal((await state.pool.query("select * from notices")).rowCount, 0);
    await storage.publish(dir, stem + ".es-419.srt", Buffer.from("es-419"));
    await state.pool.query("update sources set evidence=$1", [
      { ...manifest, tracks: [track("en"), { ...track("es-419"), hash: digest("changed") }] },
    ]);
    await state.pool.query("update requests set next_notice=now()");
    await p.deliver();
    assert.equal((await state.pool.query("select * from notices")).rowCount, 0);
    await state.pool.query("update sources set evidence=$1", [manifest]);
    await state.pool.query("update requests set next_notice=now()");
    await p.deliver();
    await p.deliver();
    assert.equal((await state.pool.query("select * from notices")).rowCount, 1);
  } finally {
    await p.close();
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
