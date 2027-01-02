import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import videoModule = require("../packages/core/video");
import { torrentId, stalled, Acquisition } from "../packages/core/acquire";
import { listing } from "../packages/core/archives";
import { BOOK_LIMIT } from "../packages/core/books";
import { catalog, type Title } from "../packages/core/catalog";
import { manifest } from "../packages/core/grants";
import type { Job } from "../packages/core/search";
import type { State } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import type { QBittorrent } from "../packages/core/transfer";
function assertSqlParameters(sql: string, params: unknown[]) {
  const indexes = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const max = Math.max(0, ...indexes);
  assert.equal(
    max,
    params.length,
    `SQL references $${max} placeholders but binds ${params.length} parameters: ${sql}`,
  );
  for (let index = 1; index <= max; index++)
    assert.ok(indexes.includes(index), `SQL skips bind parameter $${index}: ${sql}`);
}
test("bounded archive list refuses traversal, aliases, links, encryption and bombs", () => {
  const block = (name: string, n = 12) =>
    "Path = " + name + "\nSize = " + n + "\nFolder = -\nEncrypted = -\nCRC = 9912";
  assert.equal(listing(block("part/1.jpg")).length, 1);
  for (const bad of [
    block("../a.jpg"),
    block("a.exe"),
    block("a.jpg") + "\nSplit After = +",
    block("CON.png"),
    block("x.jpg", Number.MAX_SAFE_INTEGER + 1),
    block("a.jpg") + "\nSymbolic Link = x",
    block("a.jpg").replace("Encrypted = -", "Encrypted = +"),
    block("a.jpg") + "\n\n" + block("A.JPG"),
    block("Thumbs.db") + "\nSymbolic Link = x",
    block("__MACOSX/._a.jpg").replace("Encrypted = -", "Encrypted = +"),
  ])
    assert.throws(() => listing(bad));
  const folder = "Daredevil Born Again TPB (1987) comicsall.net";
  const benign = [
    block(`${folder}/dd-000.jpg`, 1000),
    block(`${folder}/Thumbs.db`, 750592),
    block(`${folder}/.DS_Store`, 12),
    block(`${folder}/release.nfo`, 12),
    block("__MACOSX/._dd-000.jpg", 12),
    `Path = ${folder}\nSize = 0\nFolder = +\nAttributes = D`,
  ].join("\n\n");
  assert.deepEqual(listing(benign), [{ name: `${folder}/dd-000.jpg`, size: 1000 }]);
});
test("archive listing allows large collected editions and skips benign watermark extras", () => {
  const block = (name: string, n = 12) =>
    "Path = " + name + "\nSize = " + n + "\nFolder = -\nEncrypted = -\nCRC = 9912";
  const folder = "Amazing Spider-Man Epic Collection - Great Power";
  const entries = [
    ...Array.from({ length: 505 }, (_, index) =>
      block(`${folder}-${String(index).padStart(3, "0")}.jpg`, 1000 + index),
    ),
    block("zWater.jpg", 750766),
    block("ComicInfo.xml", 1422),
  ];
  const listed = listing(entries.join("\n\n"));
  assert.equal(listed.filter((entry) => entry.name.endsWith(".jpg")).length, 505);
  assert.equal(listed.some((entry) => entry.name === "zWater.jpg"), false);
  assert.equal(listed.some((entry) => entry.name === "ComicInfo.xml"), true);
  const huge = Array.from({ length: BOOK_LIMIT.maxEntries * 2 + 1 }, (_, index) =>
    block(`page-${index}.jpg`),
  );
  assert.throws(() => listing(huge.join("\n\n")), /UNSAFE_ARCHIVE/);
  assert.throws(
    () => listing(block("zWater.jpg").replace("Encrypted = -", "Encrypted = +")),
    /UNSAFE_ARCHIVE/,
  );
  const overBudget = Array.from({ length: 70 }, (_, index) =>
    block(`page-${index}.jpg`, 1024 * 1024),
  ).join("\n\n");
  assert.throws(
    () => listing(overBudget, { dataLength: 1024 * 1024 }),
    /UNSAFE_ARCHIVE/,
  );
  assert.equal(listing(overBudget, { dataLength: 2 * 1024 * 1024 }).length, 70);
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
  const movieWithoutSubtitles = manifest([
    {
      ...g,
      kind: "movie",
      name: "film",
      via: { type: "local", file: "film.mkv" },
    },
  ]);
  assert.equal(movieWithoutSubtitles.length, 1);
  assert.equal(movieWithoutSubtitles[0].sidecar, undefined);
  for (const change of [
    { kind: "tv" },
    { kind: "movie", sidecar: "proof.txt" },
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
    const updates: string[] = [];
    const state = {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          assertSqlParameters(sql, params);
          updates.push(sql);
          return { rows: [], rowCount: 1 };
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
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    const now = Date.now();
    assert.equal(
      await acquisition.transfer(
        {
          ...torrentJob(),
          started: new Date(now - 1000),
          changed: new Date(now - 1000),
        },
        async () => true,
      ),
      "pending",
    );
    assert.deepEqual(calls, ["managed"]);
    assert.ok(updates.some((sql) => sql.includes("changed=now()")));
  }
});
test("acquire checking states time out to owner review after six hours without progress", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  const state = {
    pool: { query: async () => ({ rows: [], rowCount: 1 }) },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
  } as unknown as Storage;
  const qb = {
    managed: async () => ({ t: { state: "checkingDL" }, files }),
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  const now = Date.now();
  await assert.rejects(
    acquisition.transfer(
      {
        ...torrentJob(),
        started: new Date(now - 7 * 60 * 60 * 1000),
        changed: new Date(now - 1000),
        progress: 5,
      },
      async () => true,
    ),
    /CHECKING_TIMEOUT/,
  );
});
test("acquire checking progress resets the six-hour limit", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  const updates: { sql: string; params: unknown[] }[] = [];
  const state = {
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        updates.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
  } as unknown as Storage;
  const qb = {
    managed: async () => ({ t: { state: "checkingDL" }, files }),
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  const now = Date.now();
  assert.equal(
    await acquisition.transfer(
      {
        ...torrentJob(),
        started: new Date(now - 7 * 60 * 60 * 1000),
        changed: new Date(now - 1000),
        progress: 0,
      },
      async () => true,
    ),
    "pending",
  );
  assert.ok(
    updates.some(
      (entry) =>
        entry.sql.includes("progress=$2") &&
        entry.sql.includes("progress_at=now()") &&
        entry.params[1] === 5,
    ),
  );
});
test("acquire checking downtime does not count toward the six-hour limit", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  const updates: { sql: string; params: unknown[] }[] = [];
  const state = {
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        updates.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
  } as unknown as Storage;
  const qb = {
    managed: async () => ({ t: { state: "checkingDL" }, files }),
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  const now = Date.now();
  assert.equal(
    await acquisition.transfer(
      {
        ...torrentJob(),
        started: new Date(now - 7 * 60 * 60 * 1000),
        changed: new Date(now - 7 * 60 * 60 * 1000),
        progress: 5,
      },
      async () => true,
    ),
    "pending",
  );
  assert.ok(
    updates.some(
      (entry) =>
        entry.sql.includes("progress_at=now()") &&
        entry.params[1] === 5 &&
        entry.sql.includes("changed=now()"),
    ),
  );
});
test("owner-paused torrents stay paused without start, stop or retry strikes", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  const calls: string[] = [];
  const updates: { sql: string; params: unknown[] }[] = [];
  let torrentState = "stoppedDL";
  const state = {
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        updates.push({ sql, params });
        return { rows: [], rowCount: 1 };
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
    start: async () => {
      calls.push("start");
      torrentState = "downloading";
    },
    stop: async () => {
      calls.push("stop");
    },
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  const base = { ...torrentJob(), started: new Date(0), progress: 5, state: "downloading" };
  assert.equal(await acquisition.transfer(base, async () => true), "pending");
  assert.deepEqual(calls, ["managed"]);
  assert.ok(updates.some((entry) => entry.params[1] === "OWNER_PAUSED"));
  assert.ok(!updates.some((entry) => entry.sql.includes("state=$2")));
  calls.length = 0;
  torrentState = "downloading";
  assert.equal(
    await acquisition.transfer({ ...base, error: "OWNER_PAUSED" }, async () => true),
    "pending",
  );
  assert.deepEqual(calls, ["managed"]);
  assert.ok(
    updates.some(
      (entry) => entry.sql.includes("state=$2") && entry.params[1] === "downloading",
    ),
  );
  calls.length = 0;
  torrentState = "stoppedDL";
  assert.equal(
    await acquisition.transfer({ ...base, error: "OWNER_PAUSED" }, async () => true),
    "pending",
  );
  assert.deepEqual(calls, ["managed"]);
  calls.length = 0;
  assert.equal(
    await acquisition.transfer({ ...base, error: "APP_STOPPED" }, async () => true),
    "pending",
  );
  assert.deepEqual(calls, ["managed", "start"]);
});
test("legacy qBittorrent paused state names are treated as owner pause", async () => {
  for (const torrentState of ["pausedDL", "pausedUP"]) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    const calls: string[] = [];
    const updates: { sql: string; params: unknown[] }[] = [];
    const state = {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          updates.push({ sql, params });
          return { rows: [], rowCount: 1 };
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
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    assert.equal(
      await acquisition.transfer(
        { ...torrentJob(), started: new Date(0), changed: new Date(), progress: 5, state: "downloading" },
        async () => true,
      ),
      "pending",
      torrentState,
    );
    assert.deepEqual(calls, ["managed"], torrentState);
    assert.ok(
      updates.some((entry) => entry.params[1] === "OWNER_PAUSED"),
      torrentState + " must mark owner pause",
    );
  }
});
test("old running and waiting torrent steps tolerate app downtime after upgrade", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  const old = new Date(Date.now() - 2 * 86400000);
  for (const [torrentState, jobState] of [
    ["downloading", "downloading"],
    ["metaDL", "staging"],
    ["metaDL", "planned"],
  ] as const) {
    const updates: { sql: string; params: unknown[] }[] = [];
    const state = {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          updates.push({ sql, params });
          return { rows: [], rowCount: 1 };
        },
      },
    } as unknown as State;
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const qb = {
      managed: async () => ({
        t: { state: torrentState },
        files: torrentState === "metaDL" ? [] : files,
      }),
      start: async () => undefined,
      stop: async () => undefined,
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    const job = {
      ...torrentJob(),
      state: jobState,
      started: old,
      changed: old,
      progress: torrentState === "metaDL" ? 0 : 5,
    };
    assert.equal(await acquisition.transfer(job, async () => true), "pending", torrentState + " " + jobState);
    assert.ok(
      updates.some(
        (entry) =>
          entry.sql.includes("progress_at=now()") &&
          entry.sql.includes("changed=now()") &&
          entry.params[1] === (torrentState === "metaDL" ? 0 : 5),
      ),
      torrentState + " " + jobState + " must reset its old clock once",
    );
  }
});
test("app-stopped and not-yet-started torrents still start after restart", async () => {
  for (const [jobState, error] of [
    ["staging", null],
    ["planned", null],
    ["downloading", "APP_STOPPED"],
  ] as const) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    const calls: string[] = [];
    const state = {
      pool: { query: async () => ({ rows: [], rowCount: 1 }) },
    } as unknown as State;
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const qb = {
      managed: async () => {
        calls.push("managed");
        return { t: { state: "stoppedDL" }, files };
      },
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    assert.equal(
      await acquisition.transfer(
        { ...torrentJob(), state: jobState, error, started: new Date(0), progress: 5 },
        async () => true,
      ),
      "pending",
    );
    assert.deepEqual(calls, ["managed", "start"]);
  }
});
test("qBittorrent self-stopped torrents are not treated as owner pause", async () => {
  for (const t of [
    { state: "error", error: 1 },
    { state: "stoppedDL", error: 1 },
    { state: "stoppedUP", ratio: 2, max_ratio: 1 },
  ]) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    const calls: string[] = [];
    const updates: string[] = [];
    const state = {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          assertSqlParameters(sql, params);
          updates.push(sql);
          return { rows: [], rowCount: 1 };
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
        return { t, files };
      },
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    await assert.rejects(
      acquisition.transfer(
        { ...torrentJob(), started: new Date(0), progress: 5 },
        async () => true,
      ),
      /STALLED/,
    );
    assert.deepEqual(calls, ["managed"]);
    assert.ok(!updates.some((sql) => sql.includes("OWNER_PAUSED")));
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

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

async function withSyntheticRuntime<T>(
  files: Map<string, Buffer>,
  fn: (inspectCalls: unknown[][]) => Promise<T>,
) {
  const restoreRead = replaceProperty(fspModule, "readFile", async (path: unknown, options?: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const encoding =
      typeof options === "string" ? options : (options as { encoding?: BufferEncoding })?.encoding;
    return encoding ? data.toString(encoding as BufferEncoding) : Buffer.from(data);
  });
  const restoreLstat = replaceProperty(fspModule, "lstat", async (path: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return {
      isFile: () => true,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      nlink: 1,
      size: data.length,
    };
  });
  const restoreStream = replaceProperty(fsModule, "createReadStream", (path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from([Buffer.from(data)]);
  });
  const inspectCalls: unknown[][] = [];
  const restoreInspect = replaceProperty(
    videoModule,
    "inspectVideo",
    async (file: string, tracks: unknown[]) => {
      inspectCalls.push([file, tracks]);
      return {
        action: "preserve",
        duration: 10,
        ready: true,
        audio: [{ language: "eng", codec: "aac", delivery: "no verified Atmos" }],
        subtitles: { ready: tracks.length === 2 },
      };
    },
  );
  try {
    return await fn(inspectCalls);
  } finally {
    restoreInspect();
    restoreStream();
    restoreLstat();
    restoreRead();
  }
}

type DurableSource = {
  asset: string;
  hash: string;
  source_name: string;
  size_bytes: string;
  evidence: unknown;
  volume_number: number | null;
  edition_id: string | null;
};

function movieTitle(): Title {
  const title = catalog.find((entry) => entry.id === "tmdb:1858");
  assert.ok(title);
  return title;
}

function syntheticMovieFixture() {
  const movie = Buffer.from("synthetic movie fixture bytes");
  const corrupt = Buffer.from(movie);
  corrupt[0] ^= 0xff;
  const en = Buffer.from(
    "1\n00:00:00,100 --> 00:00:03,000\nEnglish line\n\n2\n00:00:03,500 --> 00:00:09,000\nEnglish end\n",
  );
  const es = Buffer.from(
    "1\n00:00:00,100 --> 00:00:03,000\nLínea española\n\n2\n00:00:03,500 --> 00:00:09,000\nFinal español\n",
  );
  const hash = sha256(movie);
  const sidecar = Buffer.from(
    JSON.stringify({
      verifiedFor: hash,
      tracks: [
        {
          name: "en.srt",
          hash: sha256(en),
          language: "en",
          full: true,
          forced: false,
          verifiedDriftMs: 0,
        },
        {
          name: "es-419.srt",
          hash: sha256(es),
          language: "es-419",
          full: true,
          forced: false,
          verifiedDriftMs: 0,
        },
      ],
    }),
  );
  const title = movieTitle();
  const rule = manifest([
    {
      title: title.id,
      year: title.year,
      kind: "movie",
      season: 1,
      unit: 1,
      issuer: "Synthetic Studio",
      authorized: true,
      name: "Synthetic Film",
      bytes: movie.length,
      sha256: hash,
      sidecar: "proof.json",
      via: { type: "torrent", hash: "b".repeat(40), index: 1, path: "pack/02.mkv" },
    },
  ])[0];
  const job: Job = {
    request: "req-synthetic-1",
    actor: "local",
    asset: "00000000-0000-4000-8000-000000000001",
    revision: 3,
    key: "key-synthetic-1",
    rule,
    started: new Date(0),
    progress: 0,
    state: "downloading",
  };
  const published = hash + ".mkv";
  const virtualFiles = new Map<string, Buffer>([
    ["virtual/" + published, movie],
    ["virtual/" + published + ".corrupt", corrupt],
    ["virtual/proof.json", sidecar],
    ["virtual/en.srt", en],
    ["virtual/es-419.srt", es],
  ]);
  return { job, title, movie, hash, published, virtualFiles };
}

function syntheticDurableState(job: Job, title: Title) {
  const asset = { id: job.asset, title, season: 1, unit: 1, state: "needs_source" };
  const sources: DurableSource[] = [];
  const steps = [
    {
      asset: job.asset,
      request: job.request,
      key: job.key,
      revision: job.revision,
      state: "downloading",
      progress: 0,
    },
  ];
  const approvals: unknown[][] = [];
  const expectedApproval = [
    job.request,
    job.revision,
    job.key,
    job.actor,
    job.rule.kind,
    job.rule.issuer ? "torrent/" + job.rule.issuer : undefined,
    "b".repeat(40),
  ];
  const durable = { asset, sources, steps, approvals, bindSelects: 0, txCount: 0 };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock(887711)")) return { rows: [], rowCount: 0 };
    if (
      sql.includes("admitted_at") ||
      sql.includes("reserved_bytes") ||
      sql.includes("admission_bypasses")
    )
      return sql.trim().toLowerCase().startsWith("select")
        ? { rows: [], rowCount: 0 }
        : { rows: [], rowCount: 1 };
    if (sql.startsWith("select pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("select file_index from season_pack_selections where hash=$1"))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith("insert into season_pack_selections")) return { rows: [], rowCount: 1 };
    if (sql.startsWith("update acquisition_steps set state='bound'")) {
      const step = steps.find(
        (row) =>
          row.asset === params[0] &&
          row.request === params[1] &&
          row.key === params[2] &&
          row.revision === params[3],
      );
      if (!step || !["planned", "downloading", "checking", "staging"].includes(step.state))
        return { rows: [], rowCount: 0 };
      step.state = "bound";
      (step as unknown as { error?: string | null }).error = null;
      (step as unknown as { failures?: number }).failures = 0;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("update acquisition_steps set progress=$2,progress_at=now()")) {
      assertSqlParameters(sql, params);
      const step = steps.find(
        (row) =>
          row.asset === params[0] &&
          row.request === params[2] &&
          row.key === params[3] &&
          row.revision === params[4],
      );
      if (!step || ["stopped", "failed", "bound"].includes(step.state))
        return { rows: [], rowCount: 0 };
      step.progress = Number(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("update acquisition_steps set changed=now(),error=null")) {
      assertSqlParameters(sql, params);
      const step = steps.find(
        (row) =>
          row.asset === params[0] &&
          row.request === params[1] &&
          row.key === params[2] &&
          row.revision === params[3],
      );
      if (!step || ["stopped", "failed", "bound"].includes(step.state))
        return { rows: [], rowCount: 0 };
      const mutable = step as unknown as { changed?: Date; error?: string | null };
      mutable.changed = new Date();
      mutable.error = null;
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.includes(
        "update acquisition_steps set error=$2,changed=now() where asset=$1 and request=$3",
      )
    ) {
      const step = steps.find(
        (row) =>
          row.asset === params[0] &&
          row.request === params[2] &&
          row.key === params[3] &&
          row.revision === params[4],
      );
      if (step) (step as unknown as { error?: string | null }).error = String(params[1]);
      return { rows: [], rowCount: step ? 1 : 0 };
    }
    if (sql.includes("update acquisition_steps set state=$2")) {
      const step = steps.find(
        (row) =>
          row.asset === params[0] &&
          row.request === params[3] &&
          row.key === params[4] &&
          row.revision === params[5],
      );
      const guarded = ["stopped", "failed", ...(sql.includes("'bound'") ? ["bound"] : [])];
      if (!step || guarded.includes(step.state)) return { rows: [], rowCount: 0 };
      step.state = String(params[1]);
      step.progress = Number(params[2]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("select a.id,t.data,a.season,a.unit from assets")) {
      durable.bindSelects++;
      if (asset.id !== params[0] || asset.state !== "needs_source")
        return { rows: [], rowCount: 0 };
      return {
        rows: [{ id: asset.id, data: title, season: asset.season, unit: asset.unit }],
        rowCount: 1,
      };
    }
    if (sql.includes("select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches")) {
      approvals.push(params);
      if (JSON.stringify(params) !== JSON.stringify(expectedApproval))
        return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            title: title.id,
            season: asset.season,
            units: [asset.unit],
            pack: false,
            release: {},
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("update assets set state='queued'")) {
      if (
        asset.id !== params[0] ||
        asset.state !== "needs_source" ||
        sources.some((source) => source.hash === params[1])
      )
        return { rows: [], rowCount: 0 };
      asset.state = "queued";
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("insert into sources(asset,hash")) {
      if (sources.some((source) => source.asset === params[0] || source.hash === params[1]))
        throw Error("DUPLICATE");
      sources.push({
        asset: String(params[0]),
        hash: String(params[1]),
        source_name: String(params[2]),
        size_bytes: String(params[3]),
        evidence: params[4],
        volume_number: (params[5] ?? null) as number | null,
        edition_id: (params[6] ?? null) as string | null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("select subtitle_preference from requests where id=$1")) {
      // No stored preference: intake falls back to English-only requirements.
      return { rows: [{ subtitle_preference: null }], rowCount: 1 };
    }
    throw Error("UNEXPECTED_SQL: " + sql);
  };
  const state = {
    pool: { query },
    tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => {
      durable.txCount++;
      const snapshot = {
        state: asset.state,
        sources: structuredClone(sources),
        steps: structuredClone(steps),
      };
      try {
        return await fn({ query });
      } catch (error) {
        asset.state = snapshot.state;
        sources.splice(0, sources.length, ...snapshot.sources);
        steps.splice(0, steps.length, ...snapshot.steps);
        throw error;
      }
    },
  } as unknown as State;
  return { state, durable };
}

function syntheticStorage(fixture: ReturnType<typeof syntheticMovieFixture>, corrupt?: "hash" | "bytes") {
  const published: { name: string; source: string; bytes: number; hash: string; parts: string[] }[] =
    [];
  const intakeNames: string[] = [];
  const storage = {
    verify: async () => ({ free: 2 ** 40, total: 2 ** 41 }),
    publishLarge: async (
      parts: string[],
      name: string,
      source: string,
      bytes: number,
      hash: string,
      subfolder: string[] = [],
    ) => {
      published.push({ name, source, bytes, hash, parts: [...parts, ...subfolder] });
      return "virtual/" + [...parts, name].join("/");
    },
    intake: async (name: string) => {
      intakeNames.push(name);
      if (corrupt === "bytes" && name === fixture.published)
        return { path: "virtual/" + name, bytes: fixture.movie.length + 1 };
      if (corrupt === "hash" && name === fixture.published)
        return { path: "virtual/" + name + ".corrupt", bytes: fixture.movie.length };
      const data = fixture.virtualFiles.get("virtual/" + name);
      if (!data) throw Error("MISSING_FIXTURE: " + name);
      return { path: "virtual/" + name, bytes: data.length };
    },
  } as unknown as Storage;
  return { storage, published, intakeNames };
}

function syntheticQb(state: string, files: TorrentFile[]) {
  const calls: string[] = [];
  let currentState = state;
  let currentFiles = files;
  const qb = {
    managed: async () => {
      calls.push("managed");
      return { t: { state: currentState }, files: structuredClone(currentFiles) };
    },
    stop: async () => {
      calls.push("stop");
    },
    stage: async () => {
      calls.push("stage");
    },
    start: async () => {
      calls.push("start");
    },
    selection: async () => {
      calls.push("selection");
    },
  } as unknown as QBittorrent;
  return {
    qb,
    calls,
    set(nextState: string, nextFiles: TorrentFile[]) {
      currentState = nextState;
      currentFiles = nextFiles;
    },
  };
}

test("restart from qBittorrent checking completes checksum bind with approval and sidecar, and repeated delivery is idempotent", async () => {
  const fixture = syntheticMovieFixture();
  const { job, title, movie, hash, published, virtualFiles } = fixture;
  const selected: TorrentFile = {
    name: "pack/02.mkv",
    index: 1,
    size: movie.length,
    priority: 1,
    progress: 1,
  };
  const files: TorrentFile[] = [
    { name: "pack/01.mkv", index: 0, size: movie.length, priority: 0, progress: 1 },
    selected,
    { name: "pack/03.mkv", index: 2, size: movie.length, priority: 0, progress: 0 },
  ];
  const { state, durable } = syntheticDurableState(job, title);
  const { storage, published: publications, intakeNames } = syntheticStorage(fixture);
  const qbControl = syntheticQb("checkingResumeData", files);
  const acquisition = new Acquisition(state, storage, qbControl.qb);
  let activeCalls = 0;
  const active = async () => {
    activeCalls++;
    return true;
  };

  await withSyntheticRuntime(virtualFiles, async (inspectCalls) => {
    assert.equal(await acquisition.transfer(job, active), "pending");
    assert.deepEqual(qbControl.calls, ["managed"]);
    assert.equal(publications.length, 0);
    assert.equal(intakeNames.length, 0);
    assert.deepEqual(durable.steps.map((step) => step.state), ["downloading"]);
    assert.equal(durable.bindSelects, 0);
    assert.equal(durable.txCount, 0);
    assert.equal(activeCalls, 0);

    qbControl.set("stoppedUP", files);
    assert.equal(await acquisition.transfer(job, active), "bound");
    assert.equal(activeCalls, 2);
    assert.deepEqual(qbControl.calls, ["managed", "managed", "stop", "managed"]);
    assert.deepEqual(publications, [
      {
        name: published,
        source: "02.mkv",
        bytes: movie.length,
        hash,
        parts: ["Downloads", "Complete", "pack"],
      },
    ]);
    assert.ok(intakeNames.includes("proof.json"));
    assert.ok(intakeNames.includes("en.srt"));
    assert.ok(intakeNames.includes("es-419.srt"));
    assert.ok(!intakeNames.some((name) => /0[13]\.mkv/.test(name)));
    assert.deepEqual(durable.steps.map((step) => step.state), ["bound"]);
    assert.equal(durable.asset.state, "queued");
    assert.equal(durable.sources.length, 1);
    const proof = virtualFiles.get("virtual/proof.json");
    assert.ok(proof);
    assert.deepEqual(durable.sources[0], {
      asset: job.asset,
      hash,
      source_name: published,
      size_bytes: String(movie.length),
      evidence: JSON.parse(proof.toString("utf8")),
      volume_number: null,
      edition_id: null,
    });
    assert.deepEqual(durable.approvals, [
      [
        job.request,
        job.revision,
        job.key,
        job.actor,
        "movie",
        "torrent/Synthetic Studio",
        "b".repeat(40),
      ],
    ]);
    assert.equal(inspectCalls.length, 2);
    assert.deepEqual(inspectCalls[0], ["virtual/" + published, []]);
    assert.equal((inspectCalls[1][1] as unknown[]).length, 2);

    // bind marks the step bound in the same transaction; redelivery must not
    // duplicate the approved source or move that durable step back to checking.
    durable.steps[0].progress = movie.length;
    const sourcesBefore = structuredClone(durable.sources);
    await assert.rejects(acquisition.transfer(job, active), /NOT_REQUESTED/);
    assert.deepEqual(durable.sources, sourcesBefore);
    assert.equal(durable.asset.state, "queued");
    assert.equal(durable.steps[0].state, "bound");
    assert.equal(durable.steps[0].progress, movie.length);
    assert.equal(durable.approvals.length, 1);
    assert.equal(publications.length, 2);
    assert.deepEqual(publications[1], publications[0]);
    assert.equal(durable.bindSelects, 2);
  });
});

test("bind never revives stopped or failed acquisition steps", async () => {
  for (const terminal of ["stopped", "failed"]) {
    const fixture = syntheticMovieFixture();
    const { job, title, movie, virtualFiles } = fixture;
    const files: TorrentFile[] = [
      { name: "pack/02.mkv", index: 1, size: movie.length, priority: 1, progress: 1 },
    ];
    const { state, durable } = syntheticDurableState(job, title);
    durable.steps[0].state = terminal;
    const { storage } = syntheticStorage(fixture);
    const qbControl = syntheticQb("stoppedUP", files);
    const acquisition = new Acquisition(state, storage, qbControl.qb);
    await withSyntheticRuntime(virtualFiles, async () => {
      assert.equal(await acquisition.transfer(job, async () => true), "bound");
      assert.equal(durable.asset.state, "queued");
      assert.equal(durable.sources.length, 1);
      assert.equal(durable.steps[0].state, terminal);
    });
  }
});

test("slow resume-data checking stays pending without marking downloading", async () => {
  const fixture = syntheticMovieFixture();
  const { title, movie, virtualFiles } = fixture;
  const files: TorrentFile[] = [
    { name: "pack/02.mkv", index: 1, size: movie.length, priority: 1, progress: 0.5 },
  ];
  const job: Job = { ...fixture.job, state: "planned", progress: 0, started: new Date(0) };
  const { state, durable } = syntheticDurableState(job, title);
  durable.steps[0].state = "planned";
  const { storage } = syntheticStorage(fixture);
  const qb = {
    managed: async () => ({ t: { state: "stoppedDL" }, files }),
    start: async () => "pending",
    stop: async () => undefined,
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  await withSyntheticRuntime(virtualFiles, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.equal(durable.steps[0].state, "planned");
  });
});

test("completed torrent checksum mismatch never binds or mutates the durable asset", async () => {
  for (const corrupt of ["hash", "bytes"] as const) {
    const fixture = syntheticMovieFixture();
    const { job, title, movie, virtualFiles } = fixture;
    const files: TorrentFile[] = [
      {
        name: "pack/02.mkv",
        index: 1,
        size: movie.length,
        priority: 1,
        progress: 1,
      },
    ];
    const { state, durable } = syntheticDurableState(job, title);
    const { storage, published } = syntheticStorage(fixture, corrupt);
    const qbControl = syntheticQb("stoppedUP", files);
    const acquisition = new Acquisition(state, storage, qbControl.qb);

    await withSyntheticRuntime(virtualFiles, async (inspectCalls) => {
      await assert.rejects(acquisition.transfer(job, async () => true), /CHECKSUM/);
      assert.deepEqual(qbControl.calls, ["managed", "stop", "managed"]);
      assert.equal(published.length, 1);
      assert.equal(durable.bindSelects, 0);
      assert.equal(durable.txCount, 0);
      assert.equal(durable.approvals.length, 0);
      assert.equal(durable.asset.state, "needs_source");
      assert.deepEqual(durable.sources, []);
      assert.deepEqual(durable.steps.map((step) => step.state), ["checking"]);
      assert.equal(inspectCalls.length, 0);
    });
  }
});

function seasonPackRule(unit: number, index: number, files: TorrentFile[], hash: string) {
  const title = catalog.find((entry) => entry.id === "demo-tv");
  assert.ok(title);
  const file = files[index];
  assert.ok(file);
  return manifest([
    {
      title: title.id,
      year: title.year,
      kind: title.kind,
      season: 1,
      unit,
      authorized: true,
      name: "Harbor Lights S01 1080p",
      bytes: file.size,
      sha256: "a".repeat(64),
      sidecar: "episode.json",
      via: { type: "torrent", hash, index, path: file.name },
    },
  ])[0];
}

function seasonPackJob(rule: ReturnType<typeof manifest>[number]): Job {
  return {
    request: "req-season",
    actor: "local",
    asset: "asset-season",
    revision: 1,
    key: "key-season",
    rule,
    started: new Date(),
    progress: 0,
    state: "downloading",
    error: "APP_STOPPED",
  };
}

function seasonPackAcquisition(
  torrentState: string,
  files: TorrentFile[],
  starts: number[][],
  calls: string[],
  marks: unknown[][],
  options: {
    selections?: Map<string, Set<number>>;
    managedError?: string;
    onStart?: (wanted: number[]) => void;
  } = {},
) {
  let state = torrentState;
  const selections = options.selections ?? new Map<string, Set<number>>();
  const query = async (sql: string, params: unknown[] = []) => {
    const low = sql.replace(/\s+/g, " ").trim().toLowerCase();
    if (low.includes("pg_advisory_xact_lock(887711)")) return { rows: [], rowCount: 0 };
    if (
      low.includes("admitted_at") ||
      low.includes("reserved_bytes") ||
      low.includes("admission_bypasses")
    )
      return low.startsWith("select") ? { rows: [], rowCount: 0 } : { rows: [], rowCount: 1 };
    if (low.startsWith("select pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
    if (low.startsWith("select file_index from season_pack_selections where hash=$1")) {
      const indexes = [...(selections.get(String(params[0])) ?? [])].sort((a, b) => a - b);
      return { rows: indexes.map((file_index) => ({ file_index })), rowCount: indexes.length };
    }
    if (
      low.startsWith(
        "insert into season_pack_selections(hash,file_index) select $1::text, unnest($2::int[])",
      )
    ) {
      const hash = String(params[0]);
      const existing = selections.get(hash) ?? new Set<number>();
      for (const index of params[1] as number[]) existing.add(Number(index));
      selections.set(hash, existing);
      return { rows: [], rowCount: 1 };
    }
    marks.push([sql, params]);
    return { rows: [], rowCount: 1 };
  };
  let lock = Promise.resolve();
  const stateObject = {
    pool: { query },
    tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => {
      const previous = lock;
      let release!: () => void;
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await fn({ query });
      } finally {
        release();
      }
    },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
  } as unknown as Storage;
  const qb = {
    managed: async () => {
      calls.push("managed");
      if (options.managedError) throw Error(options.managedError);
      return { t: { state }, files: structuredClone(files) };
    },
    stage: async () => {
      calls.push("stage");
    },
    stop: async () => {
      calls.push("stop");
      state = "stoppedDL";
    },
    start: async (_storage: unknown, _hash: unknown, wanted: number[]) => {
      calls.push("start");
      starts.push([...wanted]);
      state = "downloading";
      options.onStart?.(wanted);
    },
    selection: async () => {
      calls.push("selection");
    },
  } as unknown as QBittorrent;
  return new Acquisition(stateObject, storage, qb);
}

function seasonPackFiles(): TorrentFile[] {
  return Array.from({ length: 12 }, (_, index) => ({
    name: `Season 01/Harbor.Lights.S01E${String(index + 1).padStart(2, "0")}.1080p.mkv`,
    index,
    size: 100 * (index + 1),
    priority: 0,
    progress: 0,
  }));
}

function seasonPackHarness(
  _hash: string,
  initial: TorrentFile[],
  options: {
    state?: string;
    selections?: Map<string, Set<number>>;
    managedError?: string;
  } = {},
) {
  const files = structuredClone(initial);
  let state = options.state ?? "stoppedUP";
  const selections = options.selections ?? new Map<string, Set<number>>();
  const calls: string[] = [];
  const starts: number[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const low = sql.replace(/\s+/g, " ").trim().toLowerCase();
    if (low.includes("pg_advisory_xact_lock(887711)")) return { rows: [], rowCount: 0 };
    if (
      low.includes("admitted_at") ||
      low.includes("reserved_bytes") ||
      low.includes("admission_bypasses")
    )
      return low.startsWith("select") ? { rows: [], rowCount: 0 } : { rows: [], rowCount: 1 };
    if (low.startsWith("select pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
    if (low.startsWith("select file_index from season_pack_selections where hash=$1")) {
      const indexes = [...(selections.get(String(params[0])) ?? [])].sort((a, b) => a - b);
      return { rows: indexes.map((file_index) => ({ file_index })), rowCount: indexes.length };
    }
    if (
      low.startsWith(
        "insert into season_pack_selections(hash,file_index) select $1::text, unnest($2::int[])",
      )
    ) {
      const existing = selections.get(String(params[0])) ?? new Set<number>();
      for (const index of params[1] as number[]) existing.add(Number(index));
      selections.set(String(params[0]), existing);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  let lock = Promise.resolve();
  const stateObject = {
    pool: { query },
    tx: async <T>(fn: (db: { query: typeof query }) => Promise<T>) => {
      const previous = lock;
      let release!: () => void;
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await fn({ query });
      } finally {
        release();
      }
    },
  } as unknown as State;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
    publishLarge: async () => {
      throw Error("PUBLISH_SENTINEL");
    },
  } as unknown as Storage;
  const qb = {
    managed: async () => {
      calls.push("managed");
      if (options.managedError) throw Error(options.managedError);
      return { t: { state }, files: structuredClone(files) };
    },
    stage: async () => {
      calls.push("stage");
    },
    stop: async () => {
      calls.push("stop");
      state = "stoppedDL";
    },
    start: async (_storage: unknown, _hash: unknown, wanted: number[]) => {
      calls.push("start");
      starts.push([...wanted]);
      for (const file of files) file.priority = wanted.includes(file.index) ? 1 : 0;
      state = "downloading";
    },
    selection: async () => {
      calls.push("selection");
    },
  } as unknown as QBittorrent;
  return {
    files,
    selections,
    calls,
    starts,
    stateObject,
    storage,
    qb,
    setState(next: string) {
      state = next;
    },
  };
}

test("season pack acquisition requests only the mapped episode and accumulates episodes on the same hash", async () => {
  const hash = "e".repeat(40);
  const files = [
    ...seasonPackFiles(),
    {
      name: "Season 01/Harbor.Lights.S01E01.sample.mkv",
      index: 12,
      size: 10,
      priority: 0,
      progress: 0,
    },
  ];
  {
    const starts: number[][] = [];
    const calls: string[] = [];
    const marks: unknown[][] = [];
    const acquisition = seasonPackAcquisition("stoppedDL", files, starts, calls, marks);
    const rule = seasonPackRule(1, 0, files, hash);
    assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
    assert.deepEqual(starts, [[0]]);
    assert.ok(!calls.includes("stage"));
    assert.deepEqual(marks.at(-1)?.[1], [
      "asset-season",
      "downloading",
      0,
      "req-season",
      "key-season",
      1,
    ]);
  }
  {
    const starts: number[][] = [];
    const calls: string[] = [];
    const marks: unknown[][] = [];
    const files2 = seasonPackFiles();
    files2[0] = { ...files2[0], priority: 1, progress: 1 };
    const acquisition = seasonPackAcquisition("stoppedUP", files2, starts, calls, marks);
    const rule = seasonPackRule(2, 1, files2, hash);
    assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
    assert.deepEqual(starts, [[0, 1]]);
    assert.ok(!calls.includes("stage"));
    assert.ok(!calls.includes("stop"));
    assert.deepEqual(files2[0], { ...files2[0], priority: 1, progress: 1 });
  }
  {
    const starts: number[][] = [];
    const calls: string[] = [];
    const marks: unknown[][] = [];
    const files3 = seasonPackFiles();
    files3[0] = { ...files3[0], priority: 1, progress: 1 };
    const acquisition = seasonPackAcquisition("downloading", files3, starts, calls, marks);
    const rule = seasonPackRule(2, 1, files3, hash);
    assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
    assert.deepEqual(starts, []);
    assert.deepEqual(calls, ["managed", "stop"]);
    assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
    assert.deepEqual(starts, [[0, 1]]);
    assert.ok(!calls.includes("stage"));
  }
  {
    const single: TorrentFile[] = [
      {
        name: "Season 01/Harbor.Lights.S01E01.1080p.mkv",
        index: 0,
        size: 100,
        priority: 0,
        progress: 0,
      },
    ];
    const starts: number[][] = [];
    const calls: string[] = [];
    const marks: unknown[][] = [];
    const acquisition = seasonPackAcquisition("stoppedDL", single, starts, calls, marks);
    const rule = seasonPackRule(1, 0, single, hash);
    assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
    assert.deepEqual(starts, [[0]]);
  }
});

test("app stop for season selection records restart marker before stopping", async () => {
  const hash = "8".repeat(40);
  const files = seasonPackFiles();
  files[0] = { ...files[0], priority: 1, progress: 1 };
  const starts: number[][] = [];
  const calls: string[] = [];
  const marks: unknown[][] = [];
  const acquisition = seasonPackAcquisition("downloading", files, starts, calls, marks);
  const rule = seasonPackRule(2, 1, files, hash);
  assert.equal(
    await acquisition.transfer({ ...seasonPackJob(rule), error: null }, async () => true),
    "pending",
  );
  assert.deepEqual(calls, ["managed", "stop"]);
  assert.ok(
    marks.some(
      ([sql, params]) =>
        String(sql).includes("set error=$2") &&
        (params as unknown[])[0] === "asset-season" &&
        (params as unknown[])[1] === "APP_STOPPED",
    ),
  );
  assert.equal(
    await acquisition.transfer({ ...seasonPackJob(rule), error: "APP_STOPPED" }, async () => true),
    "pending",
  );
  assert.deepEqual(starts, [[0, 1]]);
});

test("season pack acquisition rejects missing and ambiguous episodes before selecting files", async () => {
  const hash = "e".repeat(40);
  const files = seasonPackFiles();
  for (const { source, unit, index, error } of [
    { source: files, unit: 13, index: 0, error: /EPISODE_MISSING/ },
    {
      source: [
        ...files,
        {
          name: "Season 01/Harbor.Lights.S01E02.DUAL.mkv",
          index: 12,
          size: 200,
          priority: 0,
          progress: 0,
        },
      ],
      unit: 2,
      index: 1,
      error: /EPISODE_AMBIGUOUS/,
    },
  ]) {
    const starts: number[][] = [];
    const calls: string[] = [];
    const marks: unknown[][] = [];
    const acquisition = seasonPackAcquisition("stoppedDL", source, starts, calls, marks);
    const rule = seasonPackRule(unit, index, source, hash);
    await assert.rejects(acquisition.transfer(seasonPackJob(rule), async () => true), error);
    assert.deepEqual(starts, []);
    assert.deepEqual(calls, ["managed"]);
    assert.equal(marks.length, 0);
  }
});

test("season pack selections survive restart and all-priority-one completion", async () => {
  const hash = "1".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 4)
    .map((file, index) => ({
      ...file,
      priority: 1,
      progress: index === 0 || index === 2 ? 1 : index === 1 ? 0.5 : 0,
    }));
  const selections = new Map([[hash, new Set([0, 1, 2, 3])]]);
  const harness = seasonPackHarness(hash, files, { state: "downloading", selections });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  const rule = seasonPackRule(2, 1, files, hash);
  assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
  assert.deepEqual(harness.starts, []);
  assert.deepEqual(harness.calls, ["managed"]);
  assert.deepEqual([...selections.get(hash)!].sort((a, b) => a - b), [0, 1, 2, 3]);
});

test("concurrent episode requests accumulate selections without deselecting each other", async () => {
  const hash = "2".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 4)
    .map((file, index) => ({
      ...file,
      priority: index === 0 || index === 2 ? 1 : 0,
      progress: index === 0 || index === 2 ? 1 : 0,
    }));
  const selections = new Map([[hash, new Set([0, 2])]]);
  const harness = seasonPackHarness(hash, files, { state: "stoppedDL", selections });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  const second = seasonPackRule(2, 1, files, hash);
  const fourth = seasonPackRule(4, 3, files, hash);
  const results = await Promise.all([
    acquisition.transfer(seasonPackJob(second), async () => true),
    acquisition.transfer(seasonPackJob(fourth), async () => true),
  ]);
  assert.deepEqual(results, ["pending", "pending"]);
  assert.equal(harness.starts.length, 1);
  assert.deepEqual([...selections.get(hash)!].sort((a, b) => a - b), [0, 1, 2, 3]);
  assert.equal(await acquisition.transfer(seasonPackJob(second), async () => true), "pending");
  assert.equal(await acquisition.transfer(seasonPackJob(fourth), async () => true), "pending");
  assert.deepEqual(harness.starts.at(-1), [0, 1, 2, 3]);
  assert.ok(harness.files.every((file) => file.priority === 1));
});

test("owner-added unmanaged pack is refused without changing priorities", async () => {
  const hash = "3".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 4)
    .map((file) => ({ ...file, priority: 1 }));
  const harness = seasonPackHarness(hash, files, { managedError: "UNMANAGED_TORRENT" });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  const rule = seasonPackRule(2, 1, files, hash);
  await assert.rejects(
    acquisition.transfer(seasonPackJob(rule), async () => true),
    /UNMANAGED_TORRENT/,
  );
  assert.deepEqual(harness.calls, ["managed"]);
  assert.ok(harness.files.every((file) => file.priority === 1));
  assert.equal(harness.selections.size, 0);
});

test("season pack extras and samples stay unselected and unrecorded", async () => {
  const hash = "4".repeat(40);
  const files: TorrentFile[] = [
    ...seasonPackFiles()
      .slice(0, 2)
      .map((file) => ({ ...file, priority: 1 })),
    {
      name: "Season 01/Harbor.Lights.S01E01.sample.mkv",
      index: 2,
      size: 10,
      priority: 1,
      progress: 0,
    },
    {
      name: "Extras/Harbor.Lights.featurette.mkv",
      index: 3,
      size: 20,
      priority: 1,
      progress: 0,
    },
  ];
  const harness = seasonPackHarness(hash, files, { state: "stoppedUP" });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  const rule = seasonPackRule(1, 0, files, hash);
  assert.equal(await acquisition.transfer(seasonPackJob(rule), async () => true), "pending");
  assert.deepEqual(harness.starts, [[0]]);
  assert.deepEqual([...harness.selections.get(hash)!], [0]);
  assert.deepEqual(
    harness.files.map((file) => file.priority),
    [1, 0, 0, 0],
  );
});

test("recorded season pack selection still fails closed on wrong priorities or missing files", async () => {
  const hash = "5".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 2)
    .map((file, index) => ({
      ...file,
      priority: index === 0 ? 1 : 0,
      progress: 1,
    }));
  const selections = new Map([[hash, new Set([0, 1])]]);
  const harness = seasonPackHarness(hash, files, { state: "stoppedUP", selections });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  await assert.rejects(
    acquisition.transfer(seasonPackJob(seasonPackRule(2, 1, files, hash)), async () => true),
    /SELECTION_NOT_CONFIRMED/,
  );
  assert.deepEqual(harness.calls, ["managed"]);
  const missing = seasonPackFiles().slice(0, 1);
  const missingHarness = seasonPackHarness(hash, missing, { state: "stoppedUP" });
  const missingAcquisition = new Acquisition(
    missingHarness.stateObject,
    missingHarness.storage,
    missingHarness.qb,
  );
  await assert.rejects(
    missingAcquisition.transfer(
      seasonPackJob(seasonPackRule(2, 0, missing, hash)),
      async () => true,
    ),
    /EPISODE_MISSING/,
  );
  assert.deepEqual(missingHarness.calls, ["managed"]);
  const wrong = seasonPackHarness(hash, files, { state: "stoppedUP", selections });
  const wrongAcquisition = new Acquisition(wrong.stateObject, wrong.storage, wrong.qb);
  await assert.rejects(
    wrongAcquisition.transfer(seasonPackJob(seasonPackRule(2, 0, files, hash)), async () => true),
    /BAD_MANIFEST/,
  );
  assert.deepEqual(wrong.calls, ["managed"]);
});

test("legacy in-progress season pack with no stored selection adopts priorities", async () => {
  const hash = "6".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 3)
    .map((file, index) => ({
      ...file,
      priority: index === 0 ? 1 : 0,
      progress: index === 0 ? 1 : 0,
    }));
  const harness = seasonPackHarness(hash, files, { state: "stoppedUP" });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  assert.equal(
    await acquisition.transfer(
      seasonPackJob(seasonPackRule(2, 1, files, hash)),
      async () => true,
    ),
    "pending",
  );
  assert.deepEqual(harness.starts, [[0, 1]]);
  assert.deepEqual([...harness.selections.get(hash)!].sort((a, b) => a - b), [0, 1]);
  const allFiles = seasonPackFiles()
    .slice(0, 4)
    .map((file, index) => ({
      ...file,
      priority: 1,
      progress: index === 0 ? 1 : index === 1 ? 0.5 : 0,
    }));
  const allHarness = seasonPackHarness(hash, allFiles, { state: "downloading" });
  const allAcquisition = new Acquisition(
    allHarness.stateObject,
    allHarness.storage,
    allHarness.qb,
  );
  assert.equal(
    await allAcquisition.transfer(
      seasonPackJob(seasonPackRule(2, 1, allFiles, hash)),
      async () => true,
    ),
    "pending",
  );
  assert.deepEqual(allHarness.starts, []);
  assert.deepEqual([...allHarness.selections.get(hash)!].sort((a, b) => a - b), [0, 1, 2, 3]);
});

test("episode completion after another failure preserves recorded selections", async () => {
  const hash = "7".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 4)
    .map((file, index) => ({
      ...file,
      priority: index === 0 || index === 2 ? 1 : 0,
      progress: index === 0 || index === 2 ? 1 : 0,
    }));
  const selections = new Map([[hash, new Set([0, 2])]]);
  const harness = seasonPackHarness(hash, files, { state: "stoppedDL", selections });
  const acquisition = new Acquisition(harness.stateObject, harness.storage, harness.qb);
  const second = seasonPackRule(2, 1, files, hash);
  const fourth = seasonPackRule(4, 3, files, hash);
  assert.equal(await acquisition.transfer(seasonPackJob(second), async () => true), "pending");
  assert.deepEqual(harness.starts, [[0, 1, 2]]);
  harness.setState("stoppedDL");
  harness.files[1].progress = 0;
  assert.equal(await acquisition.transfer(seasonPackJob(fourth), async () => true), "pending");
  assert.deepEqual(harness.starts.at(-1), [0, 1, 2, 3]);
  assert.deepEqual([...selections.get(hash)!].sort((a, b) => a - b), [0, 1, 2, 3]);
  harness.setState("stoppedUP");
  harness.files[1].progress = 1;
  harness.files[3].progress = 1;
  await assert.rejects(
    acquisition.transfer(seasonPackJob(fourth), async () => true),
    /PUBLISH_SENTINEL/,
  );
  assert.deepEqual([...selections.get(hash)!].sort((a, b) => a - b), [0, 1, 2, 3]);
});

test("completed torrent rejects unconfirmed selection or wrong manifest before stopping and binding", async () => {
  const fixture = syntheticMovieFixture();
  const { job, title, movie, virtualFiles } = fixture;
  for (const { files, error } of [
    {
      files: [
        { name: "pack/01.mkv", index: 0, size: movie.length, priority: 1, progress: 1 },
        { name: "pack/02.mkv", index: 1, size: movie.length, priority: 0, progress: 1 },
      ],
      error: /SELECTION_NOT_CONFIRMED/,
    },
    {
      files: [
        { name: "pack/other.mkv", index: 1, size: movie.length, priority: 1, progress: 1 },
      ],
      error: /BAD_MANIFEST/,
    },
    {
      files: [{ name: "pack/02.mkv", index: 1, size: movie.length + 1, priority: 1, progress: 1 }],
      error: /BAD_MANIFEST/,
    },
  ]) {
    const { state, durable } = syntheticDurableState(job, title);
    const { storage, published, intakeNames } = syntheticStorage(fixture);
    const qbControl = syntheticQb("stoppedUP", files);
    const acquisition = new Acquisition(state, storage, qbControl.qb);
    await withSyntheticRuntime(virtualFiles, async () => {
      await assert.rejects(acquisition.transfer(job, async () => true), error);
      assert.deepEqual(qbControl.calls, ["managed"]);
      assert.equal(published.length, 0);
      assert.equal(intakeNames.length, 0);
      assert.equal(durable.bindSelects, 0);
      assert.equal(durable.txCount, 0);
      assert.equal(durable.asset.state, "needs_source");
      assert.deepEqual(durable.sources, []);
      assert.deepEqual(durable.steps.map((step) => step.state), ["downloading"]);
    });
  }
});

function movingSyntheticStorage(fixture: ReturnType<typeof syntheticMovieFixture>) {
  const base = syntheticStorage(fixture);
  const storage = base.storage as unknown as {
    publishLarge: (
      parts: string[],
      name: string,
      source: string,
      bytes: number,
      hash: string,
      subfolder?: string[],
    ) => Promise<string>;
    staged: (parts: string[], name: string) => Promise<{ path: string; bytes: number }>;
  };
  storage.publishLarge = async (parts, name, source, bytes, hash, subfolder = []) => {
    const from = "virtual/Downloads/Incomplete/" + [...subfolder, source].join("/");
    const data = fixture.virtualFiles.get(from);
    if (!data) throw Error("ENOENT");
    if (data.length !== bytes || sha256(data) !== hash) throw Error("CHECKSUM");
    const target = "virtual/" + name;
    if (fixture.virtualFiles.has(target)) throw Error("MOVE_BOTH_EXIST");
    fixture.virtualFiles.set(target, data);
    fixture.virtualFiles.delete(from);
    base.published.push({ name, source, bytes, hash, parts: [...parts, ...subfolder] });
    return target;
  };
  storage.staged = async (parts, name) => {
    const path = "virtual/" + [...parts, name].join("/");
    const data = fixture.virtualFiles.get(path);
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return { path, bytes: data.length };
  };
  return { ...base, storage: base.storage };
}

test("finished torrent waits while still seeding, then moves and forgets the entry without deleting files", async () => {
  const fixture = syntheticMovieFixture();
  const { job, title, movie, published, virtualFiles } = fixture;
  virtualFiles.delete("virtual/" + published);
  const incomplete = "virtual/Downloads/Incomplete/pack/02.mkv";
  virtualFiles.set(incomplete, movie);
  const files: TorrentFile[] = [
    { name: "pack/02.mkv", index: 1, size: movie.length, priority: 1, progress: 1 },
  ];
  const { state, durable } = syntheticDurableState(job, title);
  const { storage, published: publications } = movingSyntheticStorage(fixture);
  const qbControl = syntheticQb("uploading", files);
  const forgetCalls: string[] = [];
  const qb = {
    ...(qbControl.qb as unknown as Record<string, unknown>),
    forget: async (_storage: unknown, value: string) => {
      forgetCalls.push(value);
      throw Error("TORRENT_MISSING");
    },
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  await withSyntheticRuntime(virtualFiles, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.equal(
      (durable.steps[0] as unknown as { error?: string }).error,
      "TORRENT_SEEDING",
    );
    assert.equal(publications.length, 0);
    assert.equal(virtualFiles.has(incomplete), true);
    assert.equal(virtualFiles.has("virtual/" + published), false);
    assert.deepEqual(forgetCalls, []);
    qbControl.set("stoppedUP", files);
    assert.equal(await acquisition.transfer(job, async () => true), "bound");
    assert.equal(publications.length, 1);
    assert.equal(virtualFiles.has(incomplete), false);
    assert.equal(virtualFiles.has("virtual/" + published), true);
    assert.deepEqual(forgetCalls, ["b".repeat(40)]);
    assert.equal(durable.sources.length, 1);
  });
});

test("multi-file torrent waits for other selected files, moves only the wanted file and keeps others", async () => {
  const fixture = syntheticMovieFixture();
  const { movie, hash, published, virtualFiles } = fixture;
  const rawTitle = catalog.find((entry) => entry.id === "demo-tv");
  assert.ok(rawTitle);
  const { generated: _generated, ...title } = rawTitle;
  const wantedPath = "Season 01/Harbor.Lights.S01E01.1080p.mkv";
  const otherPath = "Season 01/Harbor.Lights.S01E02.1080p.mkv";
  const rule = manifest([
    {
      title: title.id,
      year: title.year,
      kind: "tv",
      season: 1,
      unit: 1,
      issuer: "Synthetic Studio",
      authorized: true,
      name: "Harbor Lights S01 1080p",
      bytes: movie.length,
      sha256: hash,
      sidecar: "proof.json",
      via: { type: "torrent", hash: "b".repeat(40), index: 0, path: wantedPath },
    },
  ])[0];
  const job: Job = { ...fixture.job, rule };
  virtualFiles.delete("virtual/" + published);
  const wanted = "virtual/Downloads/Incomplete/" + wantedPath;
  const other = "virtual/Downloads/Incomplete/" + otherPath;
  const otherBytes = Buffer.from("other selected episode bytes");
  virtualFiles.set(wanted, movie);
  virtualFiles.set(other, otherBytes);
  const files: TorrentFile[] = [
    { name: wantedPath, index: 0, size: movie.length, priority: 1, progress: 1 },
    { name: otherPath, index: 1, size: otherBytes.length, priority: 1, progress: 0 },
  ];
  const { state, durable } = syntheticDurableState(job, title);
  const { storage, published: publications } = movingSyntheticStorage(fixture);
  const qbControl = syntheticQb("downloading", files);
  const forgetCalls: string[] = [];
  const qb = {
    ...(qbControl.qb as unknown as Record<string, unknown>),
    forget: async (_storage: unknown, value: string) => {
      forgetCalls.push(value);
    },
  } as unknown as QBittorrent;
  const acquisition = new Acquisition(state, storage, qb);
  await withSyntheticRuntime(virtualFiles, async () => {
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    assert.equal(
      (durable.steps[0] as unknown as { error?: string }).error,
      "TORRENT_PACK_PENDING",
    );
    assert.equal(publications.length, 0);
    assert.equal(virtualFiles.has(wanted), true);
    assert.equal(virtualFiles.has(other), true);
    qbControl.set("stoppedDL", [
      files[0],
      { ...files[1], progress: 0 },
    ]);
    await assert.rejects(acquisition.transfer(job, async () => true), /STALLED/);
    qbControl.set("stalledDL", [
      files[0],
      { ...files[1], progress: 0 },
    ]);
    await assert.rejects(acquisition.transfer(job, async () => true), /STALLED/);
    qbControl.set("stoppedUP", [
      files[0],
      { ...files[1], progress: 1 },
    ]);
    assert.equal(await acquisition.transfer(job, async () => true), "bound");
    assert.equal(publications.length, 1);
    assert.equal(virtualFiles.has(wanted), false);
    assert.deepEqual(virtualFiles.get(other), otherBytes);
    assert.equal(virtualFiles.has("virtual/" + published), true);
    assert.deepEqual(forgetCalls, [], "the torrent entry stays while another selected file remains");
  });
});
