import test from "node:test";
import assert from "node:assert/strict";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { Requests } from "../packages/core/requests";
import { Releases, recordProgress, readingList } from "../packages/core/releases";
import { Pipeline } from "../packages/core/worker";
import { bind } from "../packages/core/intake";
test("English volume covers multiple requested chapters, single publication, progress survives quality change", async () => {
  const parent = new State(),
    state = new State(),
    storage = new Storage();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  state.pool.on("connect", (c) => {
    void c.query("set search_path to " + schema + ",public");
  });
  const p = new Pipeline(state);
  try {
    await state.migrate();
    const title = { ...catalog[1], id: "proof", name: "Proof Pages", generated: false };
    await state.tx((db) => state.put(db, title));
    const feed = new Releases(state);
    const volume = {
      volume: 1,
      format: "volume",
      start: 1,
      end: 4,
      id: "en1",
      quality: 80,
      language: "en",
      released: "2020-10-10",
    };
    await feed.importFeed([
      { title: title.id, editions: [volume, { ...volume, volume: 2, id: "en2", start: 5, end: 8 }] },
    ]);
    const r = new Requests(state);
    assert.match((await r.handle("local", "a", "Download Proof Pages")).text, /1–4/);
    await r.handle("local", "b", "yes");
    const { id } = (await state.pool.query("select id from assets where unit=1")).rows[0];
    const book = await generateBook({ ...catalog[1], name: title.name }, 1);
    const filename = "proof-" + digest(book) + ".cbz";
    await storage.publish(["Downloads", "Complete"], filename, book);
    await bind(state, storage, id, filename, digest(book), "volume-en1");
    await p.process(id);
    await p.deliver();
    assert.equal((await state.pool.query("select * from assets where state='available'")).rowCount, 4);
    assert.equal((await state.pool.query("select * from sources")).rowCount, 1);
    await recordProgress(state, id, 2, false);
    await feed.importFeed([{ title: title.id, editions: [{ ...volume, id: "en1-hq", quality: 97 }] }]);
    const rows = await readingList(state, title.id);
    assert.equal(rows[0].id, "en1-hq");
    assert.equal(rows[0].position, 2);
    await r.handle("local", "c", "continue");
    await r.handle("local", "d", "yes");
    assert.equal((await state.pool.query("select * from assets")).rowCount, 8);
    assert.equal((await state.pool.query("select * from notices")).rowCount, 1);
  } finally {
    await p.close();
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
