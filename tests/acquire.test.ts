import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { torrentId, stalled } from "../packages/core/acquire";
import { listing } from "../packages/core/archives";
import { manifest } from "../packages/core/grants";
test("bounded archive list refuses traversal, aliases, links, encryption and bombs", () => {
  const block = (name: string, n = 12) =>
    "Path = " + name + "\nSize = " + n + "\nFolder = -\nEncrypted = -\nCRC = 9912";
  assert.equal(listing(block("part/1.jpg")).length, 1);
  for (const bad of [
    block("../a.jpg"),
    block("a.exe"),
    block("a.jpg") + "\nSplit After = +",
    block("CON.png"),
    block("x.jpg", 300000000),
    block("a.jpg") + "\nSymbolic Link = x",
    block("a.jpg").replace("Encrypted = -", "Encrypted = +"),
    block("a.jpg") + "\n\n" + block("A.JPG"),
  ])
    assert.throws(() => listing(bad));
});
test("torrent identity uses original bytes, rejects duplicates and stalls only without progress", () => {
  const info = "d4:name4:test6:lengthi23ee";
  assert.equal(
    torrentId(Buffer.from("d4:info" + info + "e")),
    createHash("sha1").update(info).digest("hex"),
  );
  for (const s of ["d4:info" + info + "4:info" + info + "e", "de", "d4:infod123:xe"])
    assert.throws(() => torrentId(Buffer.from(s)));
  assert.ok(stalled(0, 0, new Date(0), 1800000));
  assert.ok(!stalled(1, 0, new Date(0), 1800000));
});
test("authorization manifest rejects wrong sizes, missing video evidence and unsafe paths", () => {
  const g = {
    title: "example",
    year: 2000,
    kind: "comic",
    season: 1,
    unit: 1,
    authorized: true,
    name: "book",
    bytes: 20,
    sha256: "a".repeat(64),
    via: { type: "local", file: "test.cbz" },
  };
  assert.equal(manifest([g]).length, 1);
  for (const change of [
    { kind: "movie" },
    { authorized: false },
    { sha256: "invalid" },
    { bytes: -1 },
    { via: { type: "local", file: "../a.cbz" } },
    { via: { type: "torrent", hash: "a".repeat(40), index: 1, path: "a/../b" } },
  ])
    assert.throws(() => manifest([{ ...g, ...change }]));
});
