import test from "node:test";
import assert from "node:assert/strict";
import {
  resume,
  selectPack,
  rank,
  PixelDrain,
  type Source,
  QBittorrent,
} from "../packages/core/transfer";
import type { Storage } from "../packages/core/storage";
import { Metadata } from "../packages/core/providers";
const info = async () => ({ name: "comic.cbz", bytes: 4 });
const progress = () => {};
const signal = new AbortController().signal;
test("interrupted transfer resumes at exact byte and completion is idempotent", async () => {
  let data = "";
  const part = {
    length: async () => data.length,
    append: async (x: Uint8Array) => {
      data += Buffer.from(x).toString();
    },
  };
  const src: Source = {
    inspect: info,
    range: async (n) =>
      n
        ? new Response("cd", { status: 206, headers: { "Content-Range": "bytes 2-3/4" } })
        : new Response("ab"),
  };
  await assert.rejects(resume(src, part, 4, signal, progress), /INTERRUPTED/);
  await assert.rejects(
    resume({ ...src, range: async () => new Response("abcd") }, part, 4, signal, progress),
    /RANGE_MISMATCH/,
  );
  await resume(src, part, 4, signal, progress);
  await resume(src, part, 4, signal, progress);
  assert.equal(data, "abcd");
});
test("cancellation, oversized response and provider backpressure stop writes", async () => {
  const part = { length: async () => 0, append: async () => assert.fail() };
  for (const [status, error] of [
    [429, /RATE_LIMIT/],
    [200, /SIZE_LIMIT/],
  ] as const) {
    const src = new PixelDrain("authorized", async () => new Response("large", { status }));
    await assert.rejects(resume(src, part, 4, signal, progress), error);
    await assert.rejects(resume(src, part, 4, AbortSignal.abort(), progress));
  }
});
test("pack traversal and executable rejection, exact selection and ranking policy", () => {
  const files = [
    { name: "s/a.mkv", index: 0, size: 500 },
    { name: "s/setup.exe", index: 1, size: 20 },
  ];
  assert.deepEqual(selectPack(files, [0]), { wanted: "0", unwanted: "1", bytes: 500 });
  assert.throws(() => selectPack(files, [1]));
  assert.throws(() => selectPack([{ ...files[0], name: "../a.mkv" }], [0]));
  const x = { name: "a.mkv", bytes: 1, allowed: true, source: "local", quality: 2160 };
  const items = [x, { ...x, remux: true }, { ...x, quality: 5000, allowed: false }];
  assert.equal(rank(items, "anime")[0], x);
  assert.equal(rank(items, "movie")[0].remux, true);
});
test("qBittorrent magnet and torrent submissions are stopped and scoped", async () => {
  const old = process.env.QBIT_SID;
  process.env.QBIT_SID = "test";
  try {
    const qb = new QBittorrent(async (_, opt) => {
      const form = opt?.body as FormData;
      assert.equal(form.get("stopped"), "true");
      assert.equal(form.get("autoTMM"), "false");
      assert.equal(form.get("savepath"), "managed");
      return new Response("Ok.");
    });
    const storage = { dir: async () => "managed" } as unknown as Storage;
    await qb.stage(storage, "magnet:?xt=urn:btih:" + "a".repeat(40));
    await qb.stage(storage, new Blob(["synthetic test fixture"]));
    await assert.rejects(qb.stage(storage, "untrusted"));
  } finally {
    if (old) process.env.QBIT_SID = old;
    else delete process.env.QBIT_SID;
  }
});
test("metadata outage isolated and missing provider key rejected", async () => {
  await assert.rejects(
    new Metadata("mangabaka", async () => new Response("", { status: 503 })).search("x"),
  );
  await assert.rejects(new Metadata("unknown").search("x"));
});
test("a stopped pack can change selections, but cancellation during the update prevents start", async () => {
  const old = process.env.QBIT_SID;
  process.env.QBIT_SID = "mock";
  const hash = "d".repeat(40);
  const storage = {
    dir: async () => "managed",
    verify: async () => ({ free: 2 ** 40 }),
  } as unknown as Storage;
  let reads = 0,
    starts = 0;
  try {
    const qb = new QBittorrent(async (url) => {
      const path = new URL(String(url)).pathname.split("/").at(-1);
      if (path === "info")
        return Response.json([
          {
            save_path: "managed",
            tags: "media-manager",
            hash,
            state: ++reads <= 2 ? "stoppedUP" : "stoppedDL",
          },
        ]);
      if (path === "files")
        return Response.json(
          [0, 1].map((i) => ({
            name: i + ".cbz",
            index: i,
            size: 10,
            priority: Number(i === (reads <= 2 ? 0 : 1)),
          })),
        );
      if (path === "start") starts++;
      return new Response("Ok.");
    });
    await assert.rejects(
      qb.start(storage, hash, [1], async () => false),
      /SEARCH_CHANGED/,
    );
    assert.equal(reads, 3);
    assert.equal(starts, 0);
    await qb.start(storage, hash, [1], async () => true);
    assert.equal(starts, 1);
  } finally {
    if (old === undefined) delete process.env.QBIT_SID;
    else process.env.QBIT_SID = old;
  }
});
