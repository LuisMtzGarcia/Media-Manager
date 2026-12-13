import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Storage } from "../packages/core/storage";
import { QBittorrent } from "../packages/core/transfer";
import { Acquisition, torrentId } from "../packages/core/acquire";
import { readFile } from "node:fs/promises";
import { generateBook } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { State, digest } from "../packages/core/state";
import { Searches } from "../packages/core/search";
import { manifest } from "../packages/core/grants";
import { Requests } from "../packages/core/requests";
import { Pipeline } from "../packages/core/worker";
const sha = (b: Buffer) => createHash("sha1").update(b).digest();
const int = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
async function servePieces(info: Buffer, hash: string, data: Buffer[], allowed: number) {
  const bitfield = Buffer.alloc(Math.ceil(data.length / 8));
  for (let i = 0; i < data.length; i++) bitfield[i >> 3] |= 128 >> (i % 8);
  const sockets = new Set<Socket>(),
    requested = new Set<number>();
  function handle(sock: Socket, initiator = false) {
    const hello = Buffer.concat([
      Buffer.from([19]),
      Buffer.from("BitTorrent protocol"),
      Buffer.alloc(8),
      sha(info),
      randomBytes(20),
    ]);
    if (initiator) sock.write(hello);
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    let got = false;
    let input: Buffer = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (!got) {
        if (input.length < 68) return;
        if (!input.subarray(28, 48).equals(sha(info))) {
          sock.destroy();
          return;
        }
        sock.write(
          Buffer.concat([
            initiator ? Buffer.alloc(0) : hello,
            int(1 + bitfield.length),
            Buffer.from([5]),
            bitfield,
            int(1),
            Buffer.from([1]),
          ]),
        );
        input = input.subarray(68);
        got = true;
      }
      while (input.length >= 4) {
        const length = input.readUInt32BE();
        if (length > 65536) {
          sock.destroy();
          return;
        }
        if (input.length < 4 + length) return;
        const msg = input.subarray(4, length + 4);
        input = input.subarray(length + 4);
        if (msg[0] === 6 && length === 13) {
          const index = msg.readUInt32BE(1),
            offset = msg.readUInt32BE(5),
            n = msg.readUInt32BE(9);
          requested.add(index);
          if (index >= allowed || offset + n > data[index].length) {
            sock.destroy();
            return;
          }
          sock.write(
            Buffer.concat([
              int(9 + n),
              Buffer.from([7]),
              int(index),
              int(offset),
              data[index].subarray(offset, offset + n),
            ]),
          );
        }
      }
    });
  }
  const peer = createServer((sock) => handle(sock));
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const addr = peer.address();
  assert.ok(addr && typeof addr !== "string");

  return {
    requested,
    dial: () => handle(createConnection({ host: "127.0.0.1", port: 57321 }), true),
    close: () => {
      for (const sock of sockets) sock.destroy();
      peer.close();
    },
    connect: async () => {
      const origin = "http://127.0.0.1:8081";
      const add = await fetch(origin + "/api/v2/torrents/addPeers", {
        method: "POST",
        headers: { Cookie: "SID=" + process.env.QBIT_SID, Origin: origin },
        body: new URLSearchParams({ hashes: hash, peers: "127.0.0.1:" + addr.port }),
        redirect: "error",
      });
      assert.ok(add.ok);
    },
  };
}
test("isolated qBittorrent retrieves only selected generated pieces from a loopback peer", async () => {
  const qb = new QBittorrent(),
    storage = new Storage();
  const root = "isolated-" + crypto.randomUUID();
  const name = "selected.mkv";
  // Deliberately synthetic transport payloads, never published to the library.
  const data = [randomBytes(16384), randomBytes(16384)];
  const info = Buffer.concat([
    Buffer.from(
      "d5:filesld6:lengthi16384e4:pathl12:selected.mkveed6:lengthi16384e4:pathl9:other.mkveee4:name" +
        root.length +
        ":" +
        root +
        "12:piece lengthi16384e6:pieces40:",
    ),
    ...data.map(sha),
    Buffer.from("7:privatei1ee"),
  ]);
  const meta = Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")]);
  const hash = torrentId(meta);
  const { requested, close, connect } = await servePieces(info, hash, data, 1);
  try {
    await qb.stage(storage, new Blob([new Uint8Array(meta)]));
    let before: Awaited<ReturnType<QBittorrent["status"]>> | undefined;
    for (let i = 0; i < 24; i++) {
      await wait(500);
      before = await qb.status(storage, hash).catch((e) => {
        if (e.message !== "TORRENT_MISSING") throw e;
        return undefined;
      });
      if (before?.state === "stoppedDL") break;
    }
    assert.ok(before);
    assert.equal(before.state, "stoppedDL");
    assert.equal(before.files.length, 2);
    await qb.start(storage, hash, [0]);
    await wait(700);
    await connect();
    for (let i = 0; i < 30; i++) {
      await wait(500);
      const t = await qb.status(storage, hash);
      if (t.files[0].progress === 1) break;
    }
    await qb.stop(storage, hash);
    await wait(500);
    const after = await qb.status(storage, hash);
    assert.deepEqual([...requested], [0]);
    assert.equal(after.files[1].priority, 0);
    assert.equal(after.files[1].progress, 0);
    const file = await storage.staged(["Downloads", "Incomplete", root], name);
    assert.deepEqual(await readFile(file.path), data[0]);
  } finally {
    close();
  }
});
function alignedBook(book: Buffer) {
  // Extend the ZIP comment so that adjacent books share no pieces.
  assert.equal(book.readUInt32LE(book.length - 22), 0x06054b50);
  const length = (16384 - (book.length % 16384)) % 16384;
  book.writeUInt16LE(length, book.length - 2);
  return Buffer.concat([book, Buffer.alloc(length, 32)]);
}
test("one approved three-issue torrent publishes only the requested two issues through Komga", {
  timeout: 150000,
}, async (t) => {
  const root = "pack-" + crypto.randomUUID();
  const title: Title = {
    name: "Tidal Charts",
    year: 2026,
    id: "validation-pack",
    kind: "comic",
    aliases: [],
    released: 2,
  };
  const books = await Promise.all(
    [1, 2, 3].map(async (n) => alignedBook(await generateBook({ ...catalog[0], name: title.name }, n))),
  );
  const paths = books.map((_, i) => "issue-" + (i + 1) + ".cbz");
  const payload = Buffer.concat(books),
    pieces: Buffer[] = [];
  for (let i = 0; i < payload.length; i += 16384) pieces.push(payload.subarray(i, i + 16384));
  const files = books
    .map((b, i) => "d6:lengthi" + b.length + "e4:pathl" + paths[i].length + ":" + paths[i] + "ee")
    .join("");
  const info = Buffer.concat([
    Buffer.from(
      "d5:filesl" +
        files +
        "e4:name" +
        root.length +
        ":" +
        root +
        "12:piece lengthi16384e6:pieces" +
        20 * pieces.length +
        ":",
    ),
    ...pieces.map(sha),
    Buffer.from("7:privatei1ee"),
  ]);
  const meta = Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")]),
    hash = torrentId(meta);
  const qb = new QBittorrent(),
    storage = new Storage();
  const file = hash + ".torrent";
  await storage.publish(["Downloads", "Complete"], file, meta);
  const grants = manifest(
    books.slice(0, 2).map((b, i) => ({
      title: title.id,
      year: title.year,
      kind: title.kind,
      season: 1,
      unit: i + 1,
      name: title.name + " #" + (i + 1),
      issuer: "Generated local feed",
      authorized: true,
      bytes: b.length,
      sha256: digest(b),
      via: { type: "torrent", file, hash, index: i, path: root + "/" + paths[i] },
    })),
  );
  const parent = new State(),
    schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const state = new State(schema),
    r = new Requests(state),
    pipeline = new Pipeline(state);
  const expected = (books[0].length + books[1].length) / 16384;
  const peers = [
    await servePieces(info, hash, pieces, expected),
    await servePieces(info, hash, pieces, expected),
  ];
  try {
    await state.migrate();
    await state.tx((db) => state.put(db, title));
    const ask = async (text: string) => r.handle("local", crypto.randomUUID(), text);
    const offer = await ask("Download " + title.name);
    assert.match(offer.text, /#1–2/);
    const id = (await ask("yes")).request;
    assert.ok(id);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qb),
      undefined,
      async () => grants,
    );
    await engine.run(id);
    const key = (await state.pool.query("select key from discoveries order by priority limit 1")).rows[0]
      .key;
    await ask("/trust " + id + " " + key);
    await engine.run(id);
    await assert.rejects(qb.managed(storage, hash), /TORRENT_MISSING/);
    await ask("/acquire " + id);
    const connected = new Set<number>();
    for (let i = 0; i < 40; i++) {
      await state.pool.query("update searches set due=now() where request=$1", [id]);
      await engine.run(id);
      const steps = await state.pool.query("select state,error from acquisition_steps");
      const failed = steps.rows.find((x) => x.error);
      assert.ok(!failed, JSON.stringify(steps.rows));
      if (steps.rows.filter((x) => x.state === "bound").length === 2) break;
      await wait(850);
      const status = await qb.status(storage, hash);
      const chosen = status.files.filter((f) => f.priority > 0);
      if (
        chosen.length === 1 &&
        !connected.has(chosen[0].index) &&
        !/stopped|checking/i.test(status.state)
      ) {
        assert.ok(chosen[0].index < 2);
        connected.add(chosen[0].index);
        peers[chosen[0].index].dial();
      }
      if (i % 5 === 0)
        t.diagnostic(
          [status.state, ...status.files.map((f) => f.index + "/" + f.priority + "/" + f.progress)].join(
            " ",
          ),
        );
    }
    const after = await qb.status(storage, hash);
    assert.equal(after.files[2].priority, 0);
    assert.equal(after.files[2].progress, 0);
    assert.deepEqual(
      [...new Set(peers.flatMap((peer) => [...peer.requested]))].sort((a, b) => a - b),
      Array.from({ length: expected }, (_, i) => i),
    );
    const assets = (await state.pool.query("select id,state,unit from assets order by unit")).rows;
    assert.deepEqual(
      assets.map((a) => a.state),
      ["queued", "queued"],
    );
    for (const a of assets) await pipeline.process(a.id);
    await pipeline.deliver();
    await pipeline.deliver();
    const published = (await state.pool.query("select state,hash from assets order by unit")).rows;
    assert.deepEqual(
      published,
      books.slice(0, 2).map((b) => ({ state: "available", hash: digest(b) })),
    );
    assert.equal((await state.pool.query("select * from notices where request=$1", [id])).rowCount, 1);
    t.diagnostic(
      expected + " selected pieces verified, extra issue skipped, two books available, one notification",
    );
  } finally {
    for (const peer of peers) peer.close();
    await pipeline.close();
    await state.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
