import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { torrentId, stalled, Acquisition } from "../packages/core/acquire";
import { listing } from "../packages/core/archives";
import { manifest } from "../packages/core/grants";
import type { Job } from "../packages/core/search";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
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
type TorrentFile = {
  name: string;
  index: number;
  size: number;
  priority: number;
  progress?: number;
};
function torrentJob(): Job {
  const hash = "b".repeat(40);
  return {
    request: "req-1",
    actor: "local",
    asset: "asset-1",
    revision: 1,
    key: "key-1",
    rule: {
      title: "example",
      year: 2000,
      kind: "movie",
      season: 1,
      unit: 1,
      authorized: true,
      name: "video",
      bytes: 10,
      sha256: "a".repeat(64),
      sidecar: "01.json",
      via: { type: "torrent", hash, index: 0, path: "pack/01.mkv" },
    },
    started: new Date(0),
    progress: 5,
    state: "downloading",
  };
}
function torrentAcquisition(torrentState: string, files: TorrentFile[], calls: string[]) {
  const state = {
    pool: {
      query: async () => {
        throw Error("UNEXPECTED_DB");
      },
    },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
  } as unknown as Storage;
  const qb = {
    managed: async () => {
      calls.push("managed");
      return { t: { state: torrentState }, files };
    },
    stage: async () => {
      calls.push("stage");
    },
    stop: async () => {
      calls.push("stop");
    },
    start: async () => {
      calls.push("start");
    },
    selection: async () => {
      calls.push("selection");
    },
  } as unknown as QBittorrent;
  return new Acquisition(state, storage, qb);
}
test("managed torrent checking states stay pending after restart without side effects", async () => {
  const selected = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  for (const { torrentState, files } of [
    { torrentState: "checkingUP", files: selected },
    { torrentState: "checkingDL", files: selected },
    { torrentState: "checkingResumeData", files: selected },
    { torrentState: "checkingUP", files: [] },
  ]) {
    const calls: string[] = [];
    const acquisition = torrentAcquisition(torrentState, files, calls);
    assert.equal(await acquisition.transfer(torrentJob(), async () => true), "pending");
    assert.deepEqual(calls, ["managed"]);
  }
});
test("metadata wait and missing files still stall with stale start", async () => {
  const file = { name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0 };
  for (const { torrentState, files } of [
    { torrentState: "metaDL", files: [file] },
    { torrentState: "metaDL", files: [] },
    { torrentState: "downloading", files: [] },
  ]) {
    const calls: string[] = [];
    const acquisition = torrentAcquisition(torrentState, files, calls);
    await assert.rejects(
      acquisition.transfer(torrentJob(), async () => true),
      /STALLED/,
    );
    assert.deepEqual(calls, ["managed"]);
  }
});
