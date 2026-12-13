import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Storage } from "../packages/core/storage";
import { QBittorrent } from "../packages/core/transfer";
import { torrentId } from "../packages/core/acquire";
import { readFile } from "node:fs/promises";
const sha = (b: Buffer) => createHash("sha1").update(b).digest();
const int = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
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
  const sockets = new Set<Socket>(),
    requested = new Set<number>();
  const peer = createServer((sock) => {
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
            input.subarray(0, 20),
            Buffer.alloc(8),
            sha(info),
            randomBytes(20),
            int(2),
            Buffer.from([5, 192]),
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
          if (index !== 0) {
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
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const addr = peer.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    await qb.stage(storage, new Blob([new Uint8Array(meta)]));
    await wait(1300);
    const before = await qb.status(storage, hash);
    assert.equal(before.state, "stoppedDL");
    assert.equal(before.files.length, 2);
    await qb.start(storage, hash, [0]);
    await wait(700);
    const origin = "http://127.0.0.1:8081";
    const add = await fetch(origin + "/api/v2/torrents/addPeers", {
      method: "POST",
      headers: { Cookie: "SID=" + process.env.QBIT_SID, Origin: origin },
      body: new URLSearchParams({ hashes: hash, peers: "127.0.0.1:" + addr.port }),
      redirect: "error",
    });
    assert.ok(add.ok);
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
    for (const sock of sockets) sock.destroy();
    peer.close();
  }
});
