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
import { withSchema } from "./helpers/pg";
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
    request: TORRENT_REQUEST,
    actor: "local",
    asset: TORRENT_ASSET,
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
const TORRENT_REQUEST = "00000000-0000-4000-8000-000000000101";
const TORRENT_ASSET = "00000000-0000-4000-8000-000000000102";
const SYNTHETIC_REQUEST = "00000000-0000-4000-8000-000000000201";
const SEASON_REQUEST = "00000000-0000-4000-8000-000000000301";
const SEASON_ASSET = "00000000-0000-4000-8000-000000000302";

async function seedAcquireJob(
  state: State,
  job: Job,
  options: {
    title?: Title;
    assetState?: string;
    stepState?: string;
    progress?: number;
    error?: string | null;
    changedSql?: string;
    progressAtSql?: string;
    revision?: number;
    accepted?: boolean;
    release?: Record<string, unknown>;
  } = {},
) {
  const fallback = {
    id: job.rule.title,
    name: job.rule.kind === "movie" ? "Example" : job.rule.title,
    year: job.rule.year,
    kind: job.rule.kind,
    aliases: [],
  } as Title;
  const title = options.title ?? catalog.find((entry) => entry.id === job.rule.title) ?? fallback;
  const titleData: Record<string, unknown> = { ...title };
  delete titleData.generated;
  await state.pool.query(
    "insert into titles(id,data) values($1,$2::jsonb) on conflict(id) do update set data=excluded.data",
    [title.id, JSON.stringify(titleData)],
  );
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,$2,$3,$4,array[$5::int]) on conflict(id) do update set actor=excluded.actor,title=excluded.title,season=excluded.season,units=excluded.units",
    [job.request, job.actor, title.id, job.rule.season, job.rule.unit],
  );
  const revision = options.revision ?? job.revision;
  await state.pool.query(
    "insert into searches(request,phase,revision,enabled,expires) values($1,'transferring',$2,true,now()+interval '30 days') on conflict(request) do update set phase='transferring',revision=excluded.revision,enabled=true,expires=excluded.expires",
    [job.request, revision],
  );
  const via = "via" in job.rule ? job.rule.via : undefined;
  const hash = via?.type === "torrent" ? via.hash : undefined;
  const release = { ...(hash ? { infoHash: hash } : {}), ...(options.release ?? {}) };
  await state.pool.query(
    "insert into discoveries(request,key,release,decision,attempt,rejected,accepted,pack) values($1,$2,$3::jsonb,$4::jsonb,0,false,$5,false) on conflict(request,key) do update set release=excluded.release,decision=excluded.decision,rejected=false,accepted=excluded.accepted,pack=false",
    [
      job.request,
      job.key,
      JSON.stringify(release),
      JSON.stringify({ outcome: "accept" }),
      options.accepted ?? true,
    ],
  );
  await state.pool.query(
    "insert into assets(id,title,season,unit,state) values($1,$2,$3,$4,$5) on conflict(id) do update set title=excluded.title,season=excluded.season,unit=excluded.unit,state=excluded.state",
    [
      job.asset,
      title.id,
      job.rule.season,
      job.rule.unit,
      options.assetState ?? "needs_source",
    ],
  );
  const changed = options.changedSql ?? "now()";
  const progressAt = options.progressAtSql ?? changed;
  await state.pool.query(
    `insert into acquisition_steps(asset,request,key,state,progress,revision,error,changed,progress_at)
     values($1,$2,$3,$4,$5,$6,$7,${changed},${progressAt})
     on conflict(asset) do update set request=excluded.request,key=excluded.key,state=excluded.state,progress=excluded.progress,revision=excluded.revision,error=excluded.error,changed=excluded.changed,progress_at=excluded.progress_at,admitted_at=null,reserved_bytes=null,admission_bypasses=0`,
    [
      job.asset,
      job.request,
      job.key,
      options.stepState ?? job.state,
      options.progress ?? job.progress,
      revision,
      options.error === undefined ? (job.error ?? null) : options.error,
    ],
  );
}

async function stepRow(state: State, asset: string) {
  return (
    await state.pool.query(
      "select asset,request,key,state,progress,revision,error,changed,progress_at,admitted_at,reserved_bytes from acquisition_steps where asset=$1",
      [asset],
    )
  ).rows[0];
}

async function assetRow(state: State, asset: string) {
  return (
    await state.pool.query("select id,state,title,season,unit from assets where id=$1", [asset])
  ).rows[0];
}

async function sourceRows(state: State, asset: string) {
  return (
    await state.pool.query(
      "select asset,hash,source_name,size_bytes,evidence,volume_number,edition_id from sources where asset=$1",
      [asset],
    )
  ).rows;
}

async function packSelections(state: State, hash: string) {
  return (
    await state.pool.query(
      "select file_index from season_pack_selections where hash=$1 order by file_index",
      [hash],
    )
  ).rows.map((row) => Number(row.file_index));
}

async function seedPackSelections(state: State, hash: string, indexes: number[]) {
  for (const index of indexes)
    await state.pool.query(
      "insert into season_pack_selections(hash,file_index) values($1,$2) on conflict do nothing",
      [hash, index],
    );
}

test("managed torrent checking states stay pending after restart without side effects", async () => {
  const selected = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  for (const { torrentState, files } of [
    { torrentState: "checkingUP", files: selected },
    { torrentState: "checkingDL", files: selected },
    { torrentState: "checkingResumeData", files: selected },
    { torrentState: "checkingUP", files: [] },
  ]) {
    await withSchema(async (state) => {
      const now = Date.now();
      const job: Job = {
        ...torrentJob(),
        started: new Date(now - 1000),
        changed: new Date(now - 1000),
      };
      await seedAcquireJob(state, job, {
        stepState: "downloading",
        progress: 5,
        changedSql: "now()-interval '5 minutes'",
        progressAtSql: "now()-interval '5 minutes'",
      });
      const before = await stepRow(state, job.asset);
      const calls: string[] = [];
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
      assert.equal(await acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(calls, ["managed"]);
      const after = await stepRow(state, job.asset);
      assert.equal(after.state, "downloading");
      assert.equal(Number(after.progress), 5);
      assert.equal(after.error, null);
      assert.ok(new Date(after.changed).getTime() > new Date(before.changed).getTime());
    });
  }
});

test("acquire checking states time out to owner review after six hours without progress", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  await withSchema(async (state) => {
    const job: Job = {
      ...torrentJob(),
      started: new Date(Date.now() - 7 * 60 * 60 * 1000),
      changed: new Date(Date.now() - 1000),
      progress: 5,
    };
    await seedAcquireJob(state, job, {
      stepState: "downloading",
      progress: 5,
      changedSql: "now()-interval '1 second'",
    });
    const before = await stepRow(state, job.asset);
    const calls: string[] = [];
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const qb = {
      managed: async () => {
        calls.push("managed");
        return { t: { state: "checkingDL" }, files };
      },
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    await assert.rejects(acquisition.transfer(job, async () => true), /CHECKING_TIMEOUT/);
    assert.deepEqual(calls, ["managed"]);
    const after = await stepRow(state, job.asset);
    assert.equal(after.state, "downloading");
    assert.equal(Number(after.progress), 5);
    assert.equal(after.error, null);
    assert.equal(new Date(after.changed).getTime(), new Date(before.changed).getTime());
  });
});

test("acquire checking progress resets the six-hour limit", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  await withSchema(async (state) => {
    const job: Job = {
      ...torrentJob(),
      started: new Date(Date.now() - 7 * 60 * 60 * 1000),
      changed: new Date(Date.now() - 1000),
      progress: 0,
    };
    await seedAcquireJob(state, job, {
      stepState: "downloading",
      progress: 0,
      changedSql: "now()-interval '1 second'",
      progressAtSql: "now()-interval '1 second'",
    });
    const before = await stepRow(state, job.asset);
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const qb = {
      managed: async () => ({ t: { state: "checkingDL" }, files }),
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    const after = await stepRow(state, job.asset);
    assert.equal(after.state, "downloading");
    assert.equal(Number(after.progress), 5);
    assert.equal(after.error, null);
    assert.ok(new Date(after.progress_at).getTime() > new Date(before.progress_at).getTime());
    assert.ok(new Date(after.changed).getTime() > new Date(before.changed).getTime());
  });
});

test("acquire checking downtime does not count toward the six-hour limit", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  await withSchema(async (state) => {
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    const job: Job = {
      ...torrentJob(),
      started: old,
      changed: old,
      progress: 5,
    };
    await seedAcquireJob(state, job, {
      stepState: "downloading",
      progress: 5,
      changedSql: "now()-interval '7 hours'",
      progressAtSql: "now()-interval '7 hours'",
    });
    const before = await stepRow(state, job.asset);
    const storage = {
      verify: async () => ({ free: 2 ** 40 }),
      dir: async () => "managed",
    } as unknown as Storage;
    const qb = {
      managed: async () => ({ t: { state: "checkingDL" }, files }),
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    assert.equal(await acquisition.transfer(job, async () => true), "pending");
    const after = await stepRow(state, job.asset);
    assert.equal(after.state, "downloading");
    assert.equal(Number(after.progress), 5);
    assert.equal(after.error, null);
    assert.ok(new Date(after.progress_at).getTime() > new Date(before.progress_at).getTime());
    assert.ok(new Date(after.changed).getTime() > new Date(before.changed).getTime());
  });
});

test("owner-paused torrents stay paused without start, stop or retry strikes", async () => {
  const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
  await withSchema(async (state) => {
    const calls: string[] = [];
    let torrentState = "stoppedDL";
    const jobBase: Job = {
      ...torrentJob(),
      started: new Date(0),
      progress: 5,
      state: "downloading",
    };
    await seedAcquireJob(state, jobBase, {
      stepState: "downloading",
      progress: 5,
      changedSql: "now()-interval '5 minutes'",
    });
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
    assert.equal(await acquisition.transfer(jobBase, async () => true), "pending");
    assert.deepEqual(calls, ["managed"]);
    const paused = await stepRow(state, jobBase.asset);
    assert.equal(paused.error, "OWNER_PAUSED");
    assert.equal(paused.state, "downloading");
    assert.equal(Number(paused.progress), 5);
    calls.length = 0;
    torrentState = "downloading";
    assert.equal(
      await acquisition.transfer({ ...jobBase, error: "OWNER_PAUSED" }, async () => true),
      "pending",
    );
    assert.deepEqual(calls, ["managed"]);
    const resumed = await stepRow(state, jobBase.asset);
    assert.equal(resumed.error, null);
    assert.equal(resumed.state, "downloading");
    calls.length = 0;
    torrentState = "stoppedDL";
    assert.equal(
      await acquisition.transfer({ ...jobBase, error: "OWNER_PAUSED" }, async () => true),
      "pending",
    );
    assert.deepEqual(calls, ["managed"]);
    assert.equal((await stepRow(state, jobBase.asset)).error, null);
    calls.length = 0;
    assert.equal(
      await acquisition.transfer({ ...jobBase, error: "APP_STOPPED" }, async () => true),
      "pending",
    );
    assert.deepEqual(calls, ["managed", "start"]);
    const restarted = await stepRow(state, jobBase.asset);
    assert.equal(restarted.state, "downloading");
    assert.equal(restarted.error, null);
    assert.equal(Number(restarted.progress), 5);
  });
});

test("legacy qBittorrent paused state names are treated as owner pause", async () => {
  for (const torrentState of ["pausedDL", "pausedUP"]) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    await withSchema(async (state) => {
      const calls: string[] = [];
      const job: Job = {
        ...torrentJob(),
        started: new Date(0),
        changed: new Date(),
        progress: 5,
        state: "downloading",
      };
      await seedAcquireJob(state, job, {
        stepState: "downloading",
        progress: 5,
        changedSql: "now()-interval '5 minutes'",
      });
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
        await acquisition.transfer(job, async () => true),
        "pending",
        torrentState,
      );
      assert.deepEqual(calls, ["managed"], torrentState);
      const saved = await stepRow(state, job.asset);
      assert.equal(saved.error, "OWNER_PAUSED", torrentState + " must mark owner pause");
      assert.equal(saved.state, "downloading");
    });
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
    await withSchema(async (state) => {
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
      const job: Job = {
        ...torrentJob(),
        state: jobState,
        started: old,
        changed: old,
        progress: torrentState === "metaDL" ? 0 : 5,
      };
      await seedAcquireJob(state, job, {
        stepState: jobState,
        progress: job.progress,
        changedSql: "now()-interval '2 days'",
        progressAtSql: "now()-interval '2 days'",
      });
      const before = await stepRow(state, job.asset);
      assert.equal(
        await acquisition.transfer(job, async () => true),
        "pending",
        torrentState + " " + jobState,
      );
      const after = await stepRow(state, job.asset);
      assert.equal(
        after.state,
        torrentState === "downloading" ? "downloading" : "staging",
        torrentState + " " + jobState,
      );
      assert.equal(Number(after.progress), torrentState === "metaDL" ? 0 : 5);
      assert.equal(after.error, null);
      assert.ok(new Date(after.changed).getTime() > new Date(before.changed).getTime());
      assert.ok(new Date(after.progress_at).getTime() > new Date(before.progress_at).getTime());
    });
  }
});

test("app-stopped and not-yet-started torrents still start after restart", async () => {
  for (const [jobState, error] of [
    ["staging", null],
    ["planned", null],
    ["downloading", "APP_STOPPED"],
  ] as const) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    await withSchema(async (state) => {
      const calls: string[] = [];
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
      const job: Job = {
        ...torrentJob(),
        state: jobState,
        error: error ?? undefined,
        started: new Date(0),
        progress: 5,
      };
      await seedAcquireJob(state, job, {
        stepState: jobState,
        progress: 5,
        error: null,
      });
      assert.equal(await acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(calls, ["managed", "start"]);
      const saved = await stepRow(state, job.asset);
      assert.equal(saved.state, "downloading");
      assert.equal(saved.error, null);
      assert.equal(Number(saved.progress), 5);
    });
  }
});

test("qBittorrent self-stopped torrents are not treated as owner pause", async () => {
  for (const t of [
    { state: "error", error: 1 },
    { state: "stoppedDL", error: 1 },
    { state: "stoppedUP", ratio: 2, max_ratio: 1 },
  ]) {
    const files = [{ name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0.5 }];
    await withSchema(async (state) => {
      const calls: string[] = [];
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
      const job: Job = {
        ...torrentJob(),
        started: new Date(0),
        progress: 5,
      };
      await seedAcquireJob(state, job, {
        stepState: "downloading",
        progress: 5,
        changedSql: "now()-interval '5 minutes'",
      });
      const before = await stepRow(state, job.asset);
      await assert.rejects(acquisition.transfer(job, async () => true), /STALLED/);
      assert.deepEqual(calls, ["managed"]);
      const after = await stepRow(state, job.asset);
      assert.equal(after.state, "downloading");
      assert.notEqual(after.error, "OWNER_PAUSED");
      assert.equal(after.error, null);
      assert.equal(new Date(after.changed).getTime(), new Date(before.changed).getTime());
    });
  }
});

test("metadata wait and missing files still stall with stale start", async () => {
  const file = { name: "pack/01.mkv", index: 0, size: 10, priority: 1, progress: 0 };
  for (const { torrentState, files } of [
    { torrentState: "metaDL", files: [file] },
    { torrentState: "metaDL", files: [] },
    { torrentState: "downloading", files: [] },
  ]) {
    await withSchema(async (state) => {
      const calls: string[] = [];
      const storage = {
        verify: async () => ({ free: 2 ** 40 }),
        dir: async () => "managed",
      } as unknown as Storage;
      const qb = {
        managed: async () => {
          calls.push("managed");
          return { t: { state: torrentState }, files };
        },
        start: async () => undefined,
        stop: async () => undefined,
      } as unknown as QBittorrent;
      const acquisition = new Acquisition(state, storage, qb);
      const job: Job = torrentJob();
      await seedAcquireJob(state, job, {
        stepState: "downloading",
        progress: 5,
        changedSql: "now()-interval '5 minutes'",
      });
      const before = await stepRow(state, job.asset);
      await assert.rejects(acquisition.transfer(job, async () => true), /STALLED/);
      assert.deepEqual(calls, ["managed"]);
      const after = await stepRow(state, job.asset);
      assert.equal(after.state, "downloading");
      assert.equal(Number(after.progress), 5);
      assert.equal(after.error, null);
      assert.equal(new Date(after.changed).getTime(), new Date(before.changed).getTime());
    });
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
    request: SYNTHETIC_REQUEST,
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
  await withSchema(async (state) => {
    await seedAcquireJob(state, job, {
      title,
      stepState: "downloading",
      progress: 0,
      assetState: "needs_source",
      changedSql: "now()-interval '5 minutes'",
    });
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
      const waiting = await stepRow(state, job.asset);
      assert.equal(waiting.state, "downloading");
      assert.equal(Number(waiting.progress), movie.length);
      assert.equal(waiting.error, null);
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
      const bound = await stepRow(state, job.asset);
      assert.equal(bound.state, "bound");
      assert.equal(bound.error, null);
      assert.equal((await assetRow(state, job.asset)).state, "queued");
      const sources = await sourceRows(state, job.asset);
      assert.equal(sources.length, 1);
      const proof = virtualFiles.get("virtual/proof.json");
      assert.ok(proof);
      assert.deepEqual(sources[0], {
        asset: job.asset,
        hash,
        source_name: published,
        size_bytes: String(movie.length),
        evidence: JSON.parse(proof.toString("utf8")),
        volume_number: null,
        edition_id: null,
      });
      assert.equal(inspectCalls.length, 2);
      assert.deepEqual(inspectCalls[0], ["virtual/" + published, []]);
      assert.equal((inspectCalls[1][1] as unknown[]).length, 2);

      // bind marks the step bound in the same transaction; redelivery must not
      // duplicate the approved source or move that durable step back to checking.
      const sourcesBefore = structuredClone(sources);
      await assert.rejects(acquisition.transfer(job, active), /NOT_REQUESTED/);
      assert.deepEqual(await sourceRows(state, job.asset), sourcesBefore);
      assert.equal((await assetRow(state, job.asset)).state, "queued");
      const redelivered = await stepRow(state, job.asset);
      assert.equal(redelivered.state, "bound");
      assert.equal(Number(redelivered.progress), movie.length);
      assert.equal(publications.length, 2);
      assert.deepEqual(publications[1], publications[0]);
      assert.deepEqual(qbControl.calls, [
        "managed",
        "managed",
        "stop",
        "managed",
        "managed",
        "stop",
        "managed",
      ]);
    });
  });
});

test("bind never revives stopped or failed acquisition steps", async () => {
  for (const terminal of ["stopped", "failed"]) {
    const fixture = syntheticMovieFixture();
    const { job, title, movie, virtualFiles } = fixture;
    const files: TorrentFile[] = [
      { name: "pack/02.mkv", index: 1, size: movie.length, priority: 1, progress: 1 },
    ];
    await withSchema(async (state) => {
      await seedAcquireJob(state, job, {
        title,
        stepState: terminal,
        progress: 0,
        assetState: "needs_source",
      });
      const { storage } = syntheticStorage(fixture);
      const qbControl = syntheticQb("stoppedUP", files);
      const acquisition = new Acquisition(state, storage, qbControl.qb);
      await withSyntheticRuntime(virtualFiles, async () => {
        assert.equal(await acquisition.transfer(job, async () => true), "bound");
        assert.equal((await assetRow(state, job.asset)).state, "queued");
        assert.equal((await sourceRows(state, job.asset)).length, 1);
        const saved = await stepRow(state, job.asset);
        assert.equal(saved.state, terminal);
        assert.equal(Number(saved.progress), 0);
      });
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
  await withSchema(async (state) => {
    await seedAcquireJob(state, job, {
      title,
      stepState: "planned",
      progress: 0,
      assetState: "needs_source",
    });
    const { storage } = syntheticStorage(fixture);
    const qb = {
      managed: async () => ({ t: { state: "stoppedDL" }, files }),
      start: async () => "pending",
      stop: async () => undefined,
    } as unknown as QBittorrent;
    const acquisition = new Acquisition(state, storage, qb);
    await withSyntheticRuntime(virtualFiles, async () => {
      assert.equal(await acquisition.transfer(job, async () => true), "pending");
      const saved = await stepRow(state, job.asset);
      assert.equal(saved.state, "planned");
      assert.equal(Number(saved.progress), 0);
      assert.equal(saved.error, null);
    });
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
    await withSchema(async (state) => {
      await seedAcquireJob(state, job, {
        title,
        stepState: "downloading",
        progress: 0,
        assetState: "needs_source",
      });
      const { storage, published } = syntheticStorage(fixture, corrupt);
      const qbControl = syntheticQb("stoppedUP", files);
      const acquisition = new Acquisition(state, storage, qbControl.qb);

      await withSyntheticRuntime(virtualFiles, async (inspectCalls) => {
        await assert.rejects(acquisition.transfer(job, async () => true), /CHECKSUM/);
        assert.deepEqual(qbControl.calls, ["managed", "stop", "managed"]);
        assert.equal(published.length, 1);
        const asset = await assetRow(state, job.asset);
        assert.equal(asset.state, "needs_source");
        assert.deepEqual(await sourceRows(state, job.asset), []);
        const saved = await stepRow(state, job.asset);
        assert.equal(saved.state, "checking");
        assert.equal(Number(saved.progress), movie.length);
        assert.equal(inspectCalls.length, 0);
      });
    });
  }
});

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
    request: SEASON_REQUEST,
    actor: "local",
    asset: SEASON_ASSET,
    revision: 1,
    key: "key-season",
    rule,
    started: new Date(),
    progress: 0,
    state: "downloading",
    error: "APP_STOPPED",
  };
}

async function seasonSetup(
  state: State,
  job: Job,
  options: {
    files: TorrentFile[];
    state?: string;
    selections?: number[];
    managedError?: string;
  },
) {
  const files = structuredClone(options.files);
  let torrentState = options.state ?? "stoppedUP";
  const calls: string[] = [];
  const starts: number[][] = [];
  await seedAcquireJob(state, job, {
    stepState: "downloading",
    progress: 0,
    error: null,
    assetState: "needs_source",
  });
  const via = "via" in job.rule ? job.rule.via : undefined;
  const hash = via?.type === "torrent" ? via.hash : "";
  if (options.selections) await seedPackSelections(state, hash, options.selections);
  const qb = {
    managed: async () => {
      calls.push("managed");
      if (options.managedError) throw Error(options.managedError);
      return { t: { state: torrentState }, files: structuredClone(files) };
    },
    stage: async () => {
      calls.push("stage");
    },
    stop: async () => {
      calls.push("stop");
      torrentState = "stoppedDL";
    },
    start: async (_storage: unknown, _hash: unknown, wanted: number[]) => {
      calls.push("start");
      starts.push([...wanted]);
      for (const file of files) file.priority = wanted.includes(file.index) ? 1 : 0;
      torrentState = "downloading";
    },
    selection: async () => {
      calls.push("selection");
    },
  } as unknown as QBittorrent;
  const storage = {
    verify: async () => ({ free: 2 ** 40 }),
    dir: async () => "managed",
    publishLarge: async () => {
      throw Error("PUBLISH_SENTINEL");
    },
  } as unknown as Storage;
  const acquisition = new Acquisition(state, storage, qb);
  return {
    files,
    calls,
    starts,
    hash,
    acquisition,
    setState(next: string) {
      torrentState = next;
    },
  };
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
    await withSchema(async (state) => {
      const rule = seasonPackRule(1, 0, files, hash);
      const job = seasonPackJob(rule);
      const harness = await seasonSetup(state, job, { files, state: "stoppedDL" });
      assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(harness.starts, [[0]]);
      assert.ok(!harness.calls.includes("stage"));
      assert.deepEqual(await packSelections(state, hash), [0]);
      const saved = await stepRow(state, SEASON_ASSET);
      assert.equal(saved.state, "downloading");
      assert.equal(Number(saved.progress), 0);
      assert.equal(saved.error, null);
      assert.equal(saved.request, SEASON_REQUEST);
      assert.equal(saved.key, "key-season");
      assert.equal(Number(saved.revision), 1);
    });
  }
  {
    const files2 = seasonPackFiles();
    files2[0] = { ...files2[0], priority: 1, progress: 1 };
    await withSchema(async (state) => {
      const rule = seasonPackRule(2, 1, files2, hash);
      const job = seasonPackJob(rule);
      const harness = await seasonSetup(state, job, { files: files2, state: "stoppedUP" });
      assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(harness.starts, [[0, 1]]);
      assert.ok(!harness.calls.includes("stage"));
      assert.ok(!harness.calls.includes("stop"));
      assert.deepEqual(files2[0], { ...files2[0], priority: 1, progress: 1 });
      assert.deepEqual(await packSelections(state, hash), [0, 1]);
      const saved = await stepRow(state, SEASON_ASSET);
      assert.equal(saved.state, "downloading");
      assert.equal(saved.error, null);
    });
  }
  {
    const files3 = seasonPackFiles();
    files3[0] = { ...files3[0], priority: 1, progress: 1 };
    await withSchema(async (state) => {
      const rule = seasonPackRule(2, 1, files3, hash);
      const job = seasonPackJob(rule);
      const harness = await seasonSetup(state, job, { files: files3, state: "downloading" });
      assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(harness.starts, []);
      assert.deepEqual(harness.calls, ["managed", "stop"]);
      const stopped = await stepRow(state, SEASON_ASSET);
      assert.equal(stopped.error, "APP_STOPPED");
      assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(harness.starts, [[0, 1]]);
      assert.ok(!harness.calls.includes("stage"));
      const restarted = await stepRow(state, SEASON_ASSET);
      assert.equal(restarted.state, "downloading");
      assert.equal(restarted.error, null);
    });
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
    await withSchema(async (state) => {
      const rule = seasonPackRule(1, 0, single, hash);
      const job = seasonPackJob(rule);
      const harness = await seasonSetup(state, job, { files: single, state: "stoppedDL" });
      assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
      assert.deepEqual(harness.starts, [[0]]);
      assert.deepEqual(await packSelections(state, hash), [0]);
    });
  }
});

test("app stop for season selection records restart marker before stopping", async () => {
  const hash = "8".repeat(40);
  const files = seasonPackFiles();
  files[0] = { ...files[0], priority: 1, progress: 1 };
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, files, hash);
    const job = { ...seasonPackJob(rule), error: null };
    const harness = await seasonSetup(state, job, { files, state: "downloading" });
    assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(harness.calls, ["managed", "stop"]);
    const marked = await stepRow(state, SEASON_ASSET);
    assert.equal(marked.error, "APP_STOPPED");
    assert.equal(marked.state, "downloading");
    assert.equal(
      await harness.acquisition.transfer({ ...job, error: "APP_STOPPED" }, async () => true),
      "pending",
    );
    assert.deepEqual(harness.starts, [[0, 1]]);
    const restarted = await stepRow(state, SEASON_ASSET);
    assert.equal(restarted.error, null);
    assert.equal(restarted.state, "downloading");
  });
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
    await withSchema(async (state) => {
      const rule = seasonPackRule(unit, index, source, hash);
      const job = seasonPackJob(rule);
      const harness = await seasonSetup(state, job, { files: source, state: "stoppedDL" });
      await assert.rejects(harness.acquisition.transfer(job, async () => true), error);
      assert.deepEqual(harness.starts, []);
      assert.deepEqual(harness.calls, ["managed"]);
      assert.deepEqual(await packSelections(state, hash), []);
      const saved = await stepRow(state, SEASON_ASSET);
      assert.equal(saved.state, "downloading");
      assert.equal(saved.error, null);
    });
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
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, {
      files,
      state: "downloading",
      selections: [0, 1, 2, 3],
    });
    assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(harness.starts, []);
    assert.deepEqual(harness.calls, ["managed"]);
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2, 3]);
    const saved = await stepRow(state, SEASON_ASSET);
    assert.equal(saved.state, "downloading");
    assert.equal(Number(saved.progress), 100);
    assert.equal(saved.error, null);
  });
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
  await withSchema(async (state) => {
    const second = seasonPackRule(2, 1, files, hash);
    const fourth = seasonPackRule(4, 3, files, hash);
    const job = seasonPackJob(second);
    const harness = await seasonSetup(state, job, {
      files,
      state: "stoppedDL",
      selections: [0, 2],
    });
    const results = await Promise.all([
      harness.acquisition.transfer({ ...job, rule: second }, async () => true),
      harness.acquisition.transfer({ ...job, rule: fourth }, async () => true),
    ]);
    assert.deepEqual(results, ["pending", "pending"]);
    assert.equal(harness.starts.length, 1);
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2, 3]);
    assert.equal(
      await harness.acquisition.transfer({ ...job, rule: second }, async () => true),
      "pending",
    );
    assert.equal(
      await harness.acquisition.transfer({ ...job, rule: fourth }, async () => true),
      "pending",
    );
    assert.deepEqual(harness.starts.at(-1), [0, 1, 2, 3]);
    assert.ok(harness.files.every((file) => file.priority === 1));
  });
});

test("owner-added unmanaged pack is refused without changing priorities", async () => {
  const hash = "3".repeat(40);
  const files = seasonPackFiles()
    .slice(0, 4)
    .map((file) => ({ ...file, priority: 1 }));
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, {
      files,
      managedError: "UNMANAGED_TORRENT",
    });
    await assert.rejects(
      harness.acquisition.transfer(job, async () => true),
      /UNMANAGED_TORRENT/,
    );
    assert.deepEqual(harness.calls, ["managed"]);
    assert.ok(harness.files.every((file) => file.priority === 1));
    assert.deepEqual(await packSelections(state, hash), []);
    const saved = await stepRow(state, SEASON_ASSET);
    assert.equal(saved.state, "downloading");
    assert.equal(saved.error, null);
  });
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
  await withSchema(async (state) => {
    const rule = seasonPackRule(1, 0, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, { files, state: "stoppedUP" });
    assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(harness.starts, [[0]]);
    assert.deepEqual(await packSelections(state, hash), [0]);
    assert.deepEqual(
      harness.files.map((file) => file.priority),
      [1, 0, 0, 0],
    );
  });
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
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, {
      files,
      state: "stoppedUP",
      selections: [0, 1],
    });
    await assert.rejects(
      harness.acquisition.transfer(job, async () => true),
      /SELECTION_NOT_CONFIRMED/,
    );
    assert.deepEqual(harness.calls, ["managed"]);
    assert.deepEqual(await packSelections(state, hash), [0, 1]);
    const saved = await stepRow(state, SEASON_ASSET);
    assert.equal(saved.state, "downloading");
    assert.equal(saved.error, null);
  });
  await withSchema(async (state) => {
    const missing = seasonPackFiles().slice(0, 1);
    const rule = seasonPackRule(2, 0, missing, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, { files: missing, state: "stoppedUP" });
    await assert.rejects(harness.acquisition.transfer(job, async () => true), /EPISODE_MISSING/);
    assert.deepEqual(harness.calls, ["managed"]);
    assert.deepEqual(await packSelections(state, hash), []);
  });
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 0, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, {
      files,
      state: "stoppedUP",
      selections: [0, 1],
    });
    await assert.rejects(harness.acquisition.transfer(job, async () => true), /BAD_MANIFEST/);
    assert.deepEqual(harness.calls, ["managed"]);
    assert.deepEqual(await packSelections(state, hash), [0, 1]);
  });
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
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, files, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, { files, state: "stoppedUP" });
    assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(harness.starts, [[0, 1]]);
    assert.deepEqual(await packSelections(state, hash), [0, 1]);
  });
  const allFiles = seasonPackFiles()
    .slice(0, 4)
    .map((file, index) => ({
      ...file,
      priority: 1,
      progress: index === 0 ? 1 : index === 1 ? 0.5 : 0,
    }));
  await withSchema(async (state) => {
    const rule = seasonPackRule(2, 1, allFiles, hash);
    const job = seasonPackJob(rule);
    const harness = await seasonSetup(state, job, { files: allFiles, state: "downloading" });
    assert.equal(await harness.acquisition.transfer(job, async () => true), "pending");
    assert.deepEqual(harness.starts, []);
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2, 3]);
    const saved = await stepRow(state, SEASON_ASSET);
    assert.equal(Number(saved.progress), 100);
    assert.equal(saved.state, "downloading");
  });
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
  await withSchema(async (state) => {
    const second = seasonPackRule(2, 1, files, hash);
    const fourth = seasonPackRule(4, 3, files, hash);
    const job = seasonPackJob(second);
    const harness = await seasonSetup(state, job, {
      files,
      state: "stoppedDL",
      selections: [0, 2],
    });
    assert.equal(
      await harness.acquisition.transfer({ ...job, rule: second }, async () => true),
      "pending",
    );
    assert.deepEqual(harness.starts, [[0, 1, 2]]);
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2]);
    harness.setState("stoppedDL");
    harness.files[1].progress = 0;
    assert.equal(
      await harness.acquisition.transfer({ ...job, rule: fourth }, async () => true),
      "pending",
    );
    assert.deepEqual(harness.starts.at(-1), [0, 1, 2, 3]);
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2, 3]);
    harness.setState("stoppedUP");
    harness.files[1].progress = 1;
    harness.files[3].progress = 1;
    await assert.rejects(
      harness.acquisition.transfer({ ...job, rule: fourth }, async () => true),
      /PUBLISH_SENTINEL/,
    );
    assert.deepEqual(await packSelections(state, hash), [0, 1, 2, 3]);
  });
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
    await withSchema(async (state) => {
      await seedAcquireJob(state, job, {
        title,
        stepState: "downloading",
        progress: 0,
        assetState: "needs_source",
      });
      const { storage, published, intakeNames } = syntheticStorage(fixture);
      const qbControl = syntheticQb("stoppedUP", files);
      const acquisition = new Acquisition(state, storage, qbControl.qb);
      await withSyntheticRuntime(virtualFiles, async () => {
        await assert.rejects(acquisition.transfer(job, async () => true), error);
        assert.deepEqual(qbControl.calls, ["managed"]);
        assert.equal(published.length, 0);
        assert.equal(intakeNames.length, 0);
        assert.equal((await assetRow(state, job.asset)).state, "needs_source");
        assert.deepEqual(await sourceRows(state, job.asset), []);
        const saved = await stepRow(state, job.asset);
        assert.equal(saved.state, "downloading");
        assert.equal(Number(saved.progress), 0);
        assert.equal(saved.error, null);
      });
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
  await withSchema(async (state) => {
    await seedAcquireJob(state, job, {
      title,
      stepState: "downloading",
      progress: 0,
      assetState: "needs_source",
    });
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
      const seeding = await stepRow(state, job.asset);
      assert.equal(seeding.error, "TORRENT_SEEDING");
      assert.equal(seeding.state, "downloading");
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
      assert.equal((await sourceRows(state, job.asset)).length, 1);
      const bound = await stepRow(state, job.asset);
      assert.equal(bound.state, "bound");
      assert.equal(bound.error, null);
      assert.equal((await assetRow(state, job.asset)).state, "queued");
    });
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
  await withSchema(async (state) => {
    await seedAcquireJob(state, job, {
      title,
      stepState: "downloading",
      progress: 0,
      assetState: "needs_source",
    });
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
      const pendingPack = await stepRow(state, job.asset);
      assert.equal(pendingPack.error, "TORRENT_PACK_PENDING");
      assert.equal(publications.length, 0);
      assert.equal(virtualFiles.has(wanted), true);
      assert.equal(virtualFiles.has(other), true);
      qbControl.set("stoppedDL", [
        files[0],
        { ...files[1], progress: 0 },
      ]);
      await assert.rejects(acquisition.transfer(job, async () => true), /STALLED/);
      assert.equal((await stepRow(state, job.asset)).error, "TORRENT_PACK_PENDING");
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
      assert.deepEqual(
        forgetCalls,
        [],
        "the torrent entry stays while another selected file remains",
      );
      assert.equal((await sourceRows(state, job.asset)).length, 1);
      const bound = await stepRow(state, job.asset);
      assert.equal(bound.state, "bound");
      assert.equal(bound.error, null);
    });
  });
});
