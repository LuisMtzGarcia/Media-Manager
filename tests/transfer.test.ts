import test from "node:test";
import assert from "node:assert/strict";
import {
  resume,
  authorizedBook,
  accumulatePack,
  selectPack,
  rank,
  PixelDrain,
  type Source,
  QBittorrent,
} from "../packages/core/transfer";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "../packages/core/storage";
import { digest, type State } from "../packages/core/state";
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
test("transient HTTP 408, 425 and 5xx range responses are temporary provider errors", async () => {
  const part = { length: async () => 0, append: async () => assert.fail() };
  for (const [status, code] of [
    [408, /PROVIDER_TIMEOUT/],
    [425, /PROVIDER_HTTP_4XX/],
    [500, /PROVIDER_HTTP_5XX/],
    [502, /PROVIDER_HTTP_5XX/],
    [503, /PROVIDER_HTTP_5XX/],
    [504, /PROVIDER_HTTP_5XX/],
  ] as const) {
    const src = new PixelDrain("authorized", async () => new Response("retry", { status }));
    await assert.rejects(resume(src, part, 4, signal, progress), code, String(status));
  }
});
test("resume accepts totals above 128 MiB without buffering and validates ranges", async () => {
  const total = 128 * 1024 ** 2 + 1;
  let appended = 0;
  const part = {
    length: async () => total - 1,
    append: async (x: Uint8Array) => {
      appended += x.length;
    },
  };
  const src: Source = {
    inspect: async () => ({ name: "comic.cbz", bytes: total }),
    range: async (n) => {
      assert.equal(n, total - 1);
      return new Response("z", {
        status: 206,
        headers: { "Content-Range": `bytes ${n}-${total - 1}/${total}` },
      });
    },
  };
  await resume(src, part, total, new AbortController().signal, () => {});
  assert.equal(appended, 1);
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    await assert.rejects(
      resume(src, part, bad, new AbortController().signal, () => {}),
      /SIZE_LIMIT/,
    );
  }
  await assert.rejects(
    resume(
      src,
      { ...part, length: async () => total + 1 },
      total,
      new AbortController().signal,
      () => {},
    ),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    resume(src, { ...part, length: async () => -1 }, total, new AbortController().signal, () => {}),
    /SIZE_LIMIT/,
  );
});
test("resume uses an idle timeout that resets on progress plus an overall bound", async () => {
  const previousIdle = process.env.MM_DOWNLOAD_IDLE_MS;
  const previousTotal = process.env.MM_DOWNLOAD_TOTAL_MS;
  try {
    process.env.MM_DOWNLOAD_IDLE_MS = "400";
    process.env.MM_DOWNLOAD_TOTAL_MS = "5000";
    const data = Buffer.from("abcdefghij");
    const makeSource = (delays: number[]): Source => ({
      inspect: info,
      range: async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < data.length; i++) {
                if (delays[i]) await new Promise((ok) => setTimeout(ok, delays[i]));
                controller.enqueue(Uint8Array.from([data[i]]));
              }
              controller.close();
            },
          }),
          { status: 200 },
        ),
    });
    let out = "";
    const part = {
      length: async () => out.length,
      append: async (x: Uint8Array) => {
        out += Buffer.from(x).toString();
      },
    };
    await resume(
      makeSource(Array(10).fill(15)),
      part,
      10,
      new AbortController().signal,
      () => {},
    );
    assert.equal(out, "abcdefghij");
    await assert.rejects(
      resume(
        makeSource([0, 1500, 0, 0, 0, 0, 0, 0, 0, 0]),
        { length: async () => 0, append: async () => {} },
        10,
        new AbortController().signal,
        () => {},
      ),
      /DOWNLOAD_TIMEOUT/,
    );
    process.env.MM_DOWNLOAD_TOTAL_MS = "600";
    await assert.rejects(
      resume(
        makeSource(Array(10).fill(100)),
        { length: async () => 0, append: async () => {} },
        10,
        new AbortController().signal,
        () => {},
      ),
      /DOWNLOAD_TIMEOUT/,
    );
  } finally {
    if (previousIdle === undefined) delete process.env.MM_DOWNLOAD_IDLE_MS;
    else process.env.MM_DOWNLOAD_IDLE_MS = previousIdle;
    if (previousTotal === undefined) delete process.env.MM_DOWNLOAD_TOTAL_MS;
    else process.env.MM_DOWNLOAD_TOTAL_MS = previousTotal;
  }
});
test("authorizedBook accepts manifests above 128 MiB while validating manifest fields", async () => {
  const total = 128 * 1024 ** 2 + 1;
  const hash = "a".repeat(64);
  let connected = 0;
  const state = {
    pool: {
      connect: async () => {
        connected++;
        throw Error("CONNECT_PROBE");
      },
    },
  } as unknown as Parameters<typeof authorizedBook>[0];
  const storage = {} as unknown as Parameters<typeof authorizedBook>[1];
  await assert.rejects(
    authorizedBook(state, storage, [], hash, total, new AbortController().signal, () => {}),
    /CONNECT_PROBE/,
  );
  assert.equal(connected, 1);
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    await assert.rejects(
      authorizedBook(state, storage, [], hash, bad, new AbortController().signal, () => {}),
      /BAD_MANIFEST/,
    );
  }
  await assert.rejects(
    authorizedBook(state, storage, [], "not-a-hash", total, new AbortController().signal, () => {}),
    /BAD_MANIFEST/,
  );
  assert.equal(connected, 1);
});
test("authorizedBook quarantines a complete corrupt partial and redownloads on retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-authorized-part-"));
  try {
    const incomplete = join(root, "Downloads", "Incomplete");
    const complete = join(root, "Downloads", "Complete");
    const quarantine = join(root, "Quarantine");
    await mkdir(incomplete, { recursive: true });
    await mkdir(complete, { recursive: true });
    await mkdir(quarantine, { recursive: true });
    const valid = Buffer.from("PK\x03\x04valid synthetic archive bytes");
    const hash = digest(valid);
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 1] ^= 0xff;
    const part = join(incomplete, hash + ".part");
    await writeFile(part, corrupt);
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async (parts: string[], create = false) => {
        const path = join(root, ...parts);
        if (create) await mkdir(path, { recursive: true });
        return path;
      },
      publish: async (parts: string[], name: string, bytes: Buffer) => {
        const path = join(root, ...parts, name);
        await mkdir(join(root, ...parts), { recursive: true });
        await writeFile(path, bytes);
        return path;
      },
      moveFileTo: async (parts: string[], name: string, sourcePath: string) => {
        const path = join(root, ...parts, name);
        await mkdir(join(root, ...parts), { recursive: true });
        await rename(sourcePath, path);
        return path;
      },
    } as unknown as Storage;
    const db = { query: async () => ({ rows: [{ ok: true }] }), release: () => {} };
    const state = {
      pool: {
        connect: async () => db,
        query: async () => ({ rows: [], rowCount: 0 }),
      },
      tx: async <T>(fn: (client: { query: () => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>) =>
        fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
    } as unknown as State;
    let ranges = 0;
    const source: Source = {
      inspect: async () => ({ name: "book.zip", bytes: valid.length }),
      range: async (start) => {
        ranges++;
        assert.equal(start, 0);
        return new Response(valid, { status: 200 });
      },
    };
    await assert.rejects(
      authorizedBook(
        state,
        storage,
        [source],
        hash,
        valid.length,
        new AbortController().signal,
        () => {},
        "zip",
      ),
      /QUARANTINED/,
    );
    assert.equal(ranges, 0);
    assert.deepEqual(await readdir(incomplete), []);
    assert.deepEqual(await readdir(quarantine), [digest(corrupt) + ".blocked"]);
    assert.equal(
      (await readFile(join(quarantine, digest(corrupt) + ".blocked"))).equals(corrupt),
      true,
    );
    await authorizedBook(
      state,
      storage,
      [source],
      hash,
      valid.length,
      new AbortController().signal,
      () => {},
      "zip",
    );
    assert.equal(ranges, 1);
    assert.equal((await readFile(join(complete, hash + ".zip"))).equals(valid), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("authorizedBook refuses a hard-linked partial and leaves the library file untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-authorized-link-"));
  try {
    const incomplete = join(root, "Downloads", "Incomplete");
    const library = join(root, "Library");
    await mkdir(incomplete, { recursive: true });
    await mkdir(library, { recursive: true });
    const libraryFile = join(library, "book.cbz");
    await writeFile(libraryFile, "library bytes");
    const hash = "a".repeat(64);
    const part = join(incomplete, hash + ".part");
    let hardLinked = false;
    try {
      await link(libraryFile, part);
      hardLinked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "EISDIR", "ENOTSUP", "EXDEV", "ENOSYS"].includes(String(code))) throw error;
      await mkdir(part);
    }
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async (parts: string[]) => join(root, ...parts),
    } as unknown as Storage;
    const db = { query: async () => ({ rows: [{ ok: true }] }), release: () => {} };
    const state = {
      pool: {
        connect: async () => db,
        query: async () => ({ rows: [], rowCount: 0 }),
      },
      tx: async <T>(fn: (client: { query: () => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>) =>
        fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
    } as unknown as State;
    let inspected = 0;
    const source: Source = {
      inspect: async () => {
        inspected++;
        return { name: "book.zip", bytes: 4 };
      },
      range: async () => new Response("data", { status: 200 }),
    };
    await assert.rejects(
      authorizedBook(state, storage, [source], hash, 4, new AbortController().signal, () => {}),
      /UNSAFE_PATH/,
    );
    assert.equal(inspected, 0);
    assert.equal(await readFile(libraryFile, "utf8"), "library bytes");
    if (hardLinked) assert.equal(await readFile(part, "utf8"), "library bytes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("authorizedBook preserves PixelDrain HTTP and timeout codes instead of TRANSFER_INTERRUPTED", async () => {
  const root = await mkdtemp(join(tmpdir(), "mm-authorized-codes-"));
  try {
    const storage = {
      verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
      dir: async (parts: string[]) => join(root, ...parts),
      publish: async () => assert.fail("must not publish"),
    } as unknown as Storage;
    const db = { query: async () => ({ rows: [{ ok: true }] }), release: () => {} };
    const state = {
      pool: {
        connect: async () => db,
        query: async () => ({ rows: [], rowCount: 0 }),
      },
      tx: async <T>(fn: (client: { query: () => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>) =>
        fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
    } as unknown as State;
    for (const [status, code] of [
      [404, "PROVIDER_HTTP_4XX"],
      [408, "PROVIDER_TIMEOUT"],
      [500, "PROVIDER_HTTP_5XX"],
      [503, "PROVIDER_HTTP_5XX"],
    ] as const) {
      const source = new PixelDrain(
        "Abcd1234",
        (async () => new Response("error", { status })) as typeof fetch,
      );
      await assert.rejects(
        authorizedBook(
          state,
          storage,
          [source],
          "a".repeat(64),
          4,
          new AbortController().signal,
          () => {},
        ),
        new RegExp(code),
        String(status),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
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
  const pack = [
    { name: "Season 01/Show.S01E01.mkv", index: 0, size: 100, priority: 1 },
    { name: "Season 01/Show.S01E02.mkv", index: 1, size: 200, priority: 0 },
    { name: "Season 01/Show.S01E03.mkv", index: 2, size: 300, priority: 0 },
    { name: "Season 01/Show.S01E02.srt", index: 3, size: 10, priority: 0 },
  ];
  assert.deepEqual(selectPack(pack, [0, 1]), {
    wanted: "0|1",
    unwanted: "2|3",
    bytes: 300,
  });
  assert.deepEqual(accumulatePack(pack, [0, 1, 2], [1]), [0, 1]);
  assert.deepEqual(accumulatePack(pack, [0, 1, 2], [2]), [0, 2]);
  assert.deepEqual(accumulatePack(pack, [0], [3]), [0, 3]);
  assert.deepEqual(
    accumulatePack(
      pack.map((file, index) => (index === 3 ? { ...file, priority: 1 } : file)),
      [0, 1, 2],
      [1],
    ),
    [0, 1],
  );
  const allSelected = pack.map((file) => ({ ...file, priority: 1 }));
  assert.deepEqual(accumulatePack(allSelected, [0, 1, 2], [1]), [1]);
  assert.deepEqual(accumulatePack(allSelected, [0, 1, 2], [1], [0, 2]), [0, 1, 2]);
  assert.deepEqual(accumulatePack(allSelected, [0, 1, 2], [1], [0, 3]), [0, 1]);
  assert.deepEqual(accumulatePack(allSelected, [0, 1, 2], [1], []), [1]);
  const inProgress = allSelected.map((file, index) => ({
    ...file,
    progress: index === 0 ? 0.5 : 0,
  }));
  assert.deepEqual(accumulatePack(inProgress, [0, 1, 2], [1]), [0, 1, 2]);
  assert.throws(() => selectPack(pack, [0, -1]), /BAD_SELECTION/);
  assert.throws(() => selectPack(pack, [0, 0]), /BAD_SELECTION/);
  const longLeaf =
    "Frieren - Episode 28 - It Would Be Embarrassing When We Met Again 1080p BDRip x265 FLAC 2.0 Kira [SEV] [Multi-Sub] Dual-Audio.mkv";
  assert.equal(longLeaf.length, 129);
  const season = Array.from({ length: 558 }, (_, index) => ({
    name:
      index === 557
        ? `Frieren/Season 01/${longLeaf}`
        : `Frieren/Season 01/Frieren - Episode ${String(index + 1).padStart(2, "0")} [1080p].mkv`,
    index,
    size: 1000 + index,
  }));
  const picked = selectPack(season, [0]);
  assert.equal(picked.wanted, "0");
  assert.equal(picked.bytes, 1000);
  assert.equal(picked.unwanted.split("|").length, 557);
  assert.ok(picked.unwanted.split("|").includes("557"));
  assert.throws(
    () => selectPack([{ name: `Frieren/Season 01/${longLeaf}`, index: 0, size: 10 }], [0]),
    /UNSAFE_PATH/,
  );
  assert.throws(
    () => selectPack([{ name: "../Show.S01E01.mkv", index: 0, size: 10 }], [0]),
    /UNSAFE_PATH/,
  );
  const x = { name: "a.mkv", bytes: 1, allowed: true, source: "local", quality: 2160 };
  const items = [x, { ...x, remux: true }, { ...x, quality: 5000, allowed: false }];
  assert.equal(rank(items, "anime")[0], x);
  assert.equal(rank(items, "movie")[0].remux, true);
});
test("optional PixelDrain bearer auth applies to info and file resume, preserving anonymous mode", async () => {
  const previous = process.env.PIXELDRAIN_API_KEY;
  try {
    delete process.env.PIXELDRAIN_API_KEY;
    const seen: { url: string; headers: Record<string, string>; redirect?: RequestRedirect }[] = [];
    const anonymous = new PixelDrain("Abcd1234", async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({ url, headers, redirect: init?.redirect });
      if (url.endsWith("/info")) return Response.json({ name: "comic.cbz", size: 4 });
      return new Response("abcd", { status: 200 });
    });
    assert.deepEqual(await anonymous.inspect(), { name: "comic.cbz", bytes: 4 });
    const anonBody = await anonymous.range(0, signal);
    assert.equal(await anonBody.text(), "abcd");
    assert.ok(seen.every((call) => !("authorization" in call.headers)));
    assert.ok(seen.every((call) => call.redirect === "error"));

    process.env.PIXELDRAIN_API_KEY = "synthetic-pd-key-123";
    const authorizedSeen: { url: string; headers: Record<string, string>; redirect?: RequestRedirect }[] =
      [];
    const authorized = new PixelDrain("Abcd1234", async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      authorizedSeen.push({ url, headers, redirect: init?.redirect });
      if (url.endsWith("/info")) return Response.json({ name: "comic.cbz", size: 4 });
      const range = headers.range;
      if (range === "bytes=2-")
        return new Response("cd", {
          status: 206,
          headers: { "content-range": "bytes 2-3/4" },
        });
      return new Response("abcd", { status: 200 });
    });
    assert.deepEqual(await authorized.inspect(), { name: "comic.cbz", bytes: 4 });
    let data = "ab";
    const part = {
      length: async () => data.length,
      append: async (bytes: Uint8Array) => {
        data += Buffer.from(bytes).toString();
      },
    };
    await resume(authorized, part, 4, signal, progress);
    assert.equal(data, "abcd");
    assert.deepEqual(
      authorizedSeen.map((call) => [
        call.url,
        call.headers.authorization,
        call.headers.range,
        call.redirect,
      ]),
      [
        [
          "https://pixeldrain.com/api/file/Abcd1234/info",
          "Bearer synthetic-pd-key-123",
          undefined,
          "error",
        ],
        ["https://pixeldrain.com/api/file/Abcd1234", "Bearer synthetic-pd-key-123", "bytes=2-", "error"],
      ],
    );
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_API_KEY;
    else process.env.PIXELDRAIN_API_KEY = previous;
  }
});

test("PixelDrain auth and redirect failures fail closed without fallback or key exposure", async () => {
  const previous = process.env.PIXELDRAIN_API_KEY;
  const key = "synthetic-secret-key-never-log";
  try {
    process.env.PIXELDRAIN_API_KEY = key;
    for (const status of [401, 403]) {
      let calls = 0;
      const src = new PixelDrain("Abcd1234", async (_input, init) => {
        calls++;
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + key);
        return new Response("denied", { status });
      });
      await assert.rejects(src.inspect(), (error: Error) => {
        assert.match(error.message, /PIXELDRAIN_AUTH/);
        assert.ok(!error.message.includes(key));
        return true;
      });
      assert.equal(calls, 1);
      let rangeCalls = 0;
      const ranged = new PixelDrain("Abcd1234", async () => {
        rangeCalls++;
        return new Response("denied", { status });
      });
      await assert.rejects(
        resume(ranged, { length: async () => 0, append: async () => {} }, 4, signal, progress),
        /PIXELDRAIN_AUTH/,
      );
      assert.equal(rangeCalls, 1);
    }
    const redirected = new PixelDrain(
      "Abcd1234",
      async () => new Response("", { status: 302, headers: { location: "https://evil.example/x" } }),
    );
    await assert.rejects(redirected.inspect(), /PIXELDRAIN_REDIRECT/);
    await assert.rejects(redirected.range(0, signal), /PIXELDRAIN_REDIRECT/);
    process.env.PIXELDRAIN_API_KEY = "bad\r\nheader";
    await assert.rejects(new PixelDrain("Abcd1234").inspect(), /PIXELDRAIN_AUTH/);
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_API_KEY;
    else process.env.PIXELDRAIN_API_KEY = previous;
  }
});

test("PixelDrain classifies 404, 408 and 5xx responses with Retry-After", async () => {
  for (const [status, code, retryAfter] of [
    [404, "PROVIDER_HTTP_4XX", undefined],
    [408, "PROVIDER_TIMEOUT", "1800"],
    [500, "PROVIDER_HTTP_5XX", "7200"],
    [503, "PROVIDER_HTTP_5XX", "7200"],
  ] as const) {
    const src = new PixelDrain(
      "Abcd1234",
      (async () =>
        new Response("error", {
          status,
          headers: {
            "content-type": "text/plain",
            "content-length": "5",
            ...(retryAfter ? { "retry-after": retryAfter } : {}),
          },
        })) as typeof fetch,
    );
    await assert.rejects(src.inspect(), (error: Error) => {
      assert.equal(error.message, code, String(status));
      assert.equal(
        (error as Error & { retryAfterSeconds?: number }).retryAfterSeconds,
        retryAfter ? Number(retryAfter) : undefined,
        String(status),
      );
      return true;
    });
  }
});

test("authorized PixelDrain wins comparable eligible source ranking while anonymous stays neutral", () => {
  const previous = process.env.PIXELDRAIN_API_KEY;
  try {
    const candidates = [
      { name: "local.mkv", bytes: 1000, source: "local", allowed: true, quality: 1050 },
      { name: "pixeldrain.mkv", bytes: 1000, source: "pixeldrain", allowed: true, quality: 1000 },
    ];
    delete process.env.PIXELDRAIN_API_KEY;
    assert.deepEqual(
      rank(candidates, "tv").map((item) => item.name),
      ["local.mkv", "pixeldrain.mkv"],
    );
    process.env.PIXELDRAIN_API_KEY = "synthetic-key";
    assert.deepEqual(
      rank(candidates, "tv").map((item) => item.name),
      ["pixeldrain.mkv", "local.mkv"],
    );
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_API_KEY;
    else process.env.PIXELDRAIN_API_KEY = previous;
  }
});

test("PixelDrain distinguishes official 403 quota from auth and applies 429 backoff code", async () => {
  const previous = process.env.PIXELDRAIN_API_KEY;
  process.env.PIXELDRAIN_API_KEY = "synthetic-quota-key";
  try {
    const cases: [number, Record<string, unknown>, string][] = [
      [403, { success: false, value: "download_limit_exceeded" }, "PIXELDRAIN_QUOTA"],
      [403, { success: false, value: "transfer_limit_exceeded" }, "PIXELDRAIN_QUOTA"],
      [403, { success: false, value: "max_concurrent_downloads" }, "PIXELDRAIN_QUOTA"],
      [403, { success: false, value: "key_permission_denied" }, "PIXELDRAIN_AUTH"],
      [403, { success: false, value: "forbidden" }, "PIXELDRAIN_AUTH"],
      [401, { success: false, value: "unauthorized" }, "PIXELDRAIN_AUTH"],
      [429, { success: false, value: "ip_rate_limit_reached" }, "RATE_LIMIT"],
    ];
    for (const [status, body, error] of cases) {
      for (const mode of ["info", "file"] as const) {
        let calls = 0;
        const src = new PixelDrain("Abcd1234", async (_input, init) => {
          calls++;
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-quota-key");
          assert.equal(init?.redirect, "error");
          return Response.json(body, { status });
        });
        await assert.rejects(
          mode === "info" ? src.inspect() : src.range(0, signal),
          new RegExp(error),
          `${status} ${String(body.value)} ${mode}`,
        );
        assert.equal(calls, 1, "no anonymous or secondary retry");
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PIXELDRAIN_API_KEY;
    else process.env.PIXELDRAIN_API_KEY = previous;
  }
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
