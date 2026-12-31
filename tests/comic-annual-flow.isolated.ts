import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { PoolClient } from "pg";
import { unzipSync, strFromU8 } from "fflate";
import {
  ANNUAL_SYNC_MAX_ATTEMPTS,
  type AnnualKomgaMetadataPatch,
  type AnnualKomgaReadList,
  type AnnualKomgaSyncClient,
  annualRequestPlan,
  annualsOverview,
  annualSyncNeeded,
  annualSyncRetryDelayMs,
  annualSyncRetryState,
  bindAnnual,
  createAnnual,
  listAnnuals,
  placeAnnual,
  reconcileAnnualSyncRetries,
  resolveSeriesOrder,
  setAnnualRequired,
  setAnnualState,
  setAnnualStateAndSync,
  syncAnnualReadingState,
} from "../packages/core/annuals";
import {
  annualBookPath,
  generateBook,
  inspectBook,
  parseAnnualComicInfo,
  repackAnnualBook,
} from "../packages/core/books";
import type { Title } from "../packages/core/catalog";
import { readingList } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { digest, State } from "../packages/core/state";

async function acquireExclusiveFileLock(path: string, marker: string, seconds: number) {
  const script =
    "$f=[IO.File]::Open($env:LOCKPATH,'Open','Read','None'); Set-Content -LiteralPath $env:LOCKMARK '1'; Start-Sleep -Seconds $env:LOCKSECONDS; $f.Close()";
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: {
      ...process.env,
      LOCKPATH: path,
      LOCKMARK: marker,
      LOCKSECONDS: String(seconds),
    },
    windowsHide: true,
    stdio: "ignore",
  });
  for (let i = 0; i < 200 && !existsSync(marker); i++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!existsSync(marker)) {
    try {
      child.kill();
    } catch {
      // Ignore failed cleanup of the test locker.
    }
    throw Error("LOCK_NOT_ACQUIRED");
  }
  return {
    async release() {
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.kill();
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      }
      await rm(marker, { force: true }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
  };
}

async function waitForAnnualSession(
  state: State,
  applicationPattern: string,
  queryPattern: string,
) {
  for (let i = 0; i < 250; i++) {
    const found = await state.pool.query(
      "select 1 from pg_stat_activity where datname=current_database() and pid <> pg_backend_pid() and application_name like $1 and query ilike $2 limit 1",
      [applicationPattern, queryPattern],
    );
    if (found.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error("ANNUAL_SESSION_NOT_READY");
}

async function restoreFileMtimeNs(path: string, mtimeNs: bigint) {
  const fileTimeTicks = (mtimeNs / 100n) + 116444736000000000n;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[IO.File]::SetLastWriteTimeUtc($env:TARGETPATH,[DateTime]::FromFileTimeUtc([long]$env:TARGETTICKS))",
      ],
      {
        env: { ...process.env, TARGETPATH: path, TARGETTICKS: fileTimeTicks.toString() },
        windowsHide: true,
        stdio: "ignore",
      },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(Error("MTIME_RESTORE_FAILED")),
    );
  });
}

async function withSchema<T>(fn: (state: State, reopen: () => Promise<State>) => Promise<T>) {
  assert.equal(
    (globalThis as { __READINESS_ISOLATION_ACTIVE__?: boolean }).__READINESS_ISOLATION_ACTIVE__,
    true,
    "readiness-isolation.cjs must activate before State",
  );
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 20000 && ![15432, 16379].includes(port));
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let current: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    const state = new State(schema);
    await state.migrate();
    current = state;
    const adopt = (s: State) => {
      current = s;
      const close = s.close.bind(s);
      let done = false;
      s.close = async () => {
        if (done) return;
        await close();
        done = true;
      };
    };
    adopt(state);
    const reopen = async () => {
      await current?.close();
      const next = new State(schema);
      await next.migrate();
      adopt(next);
      return next;
    };
    return await fn(state, reopen);
  } finally {
    try {
      if (current) await current.close();
    } finally {
      try {
        await parent.pool.query("drop schema if exists " + schema + " cascade");
      } finally {
        await parent.close();
      }
    }
  }
}

const series: Title = {
  id: "test-annual-spider-2018",
  name: "The Amazing Spider-Man",
  year: 2018,
  kind: "comic",
  aliases: ["Amazing Spider-Man"],
};

async function seedSeries(state: State, title = series, units = [11, 12, 13]) {
  await state.tx(async (db) => {
    await state.put(db, title);
    for (const unit of units) {
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released) values($1,$2,'issue','en',90,$3,$3,'2019-01-01')",
        [title.id, "issue-" + unit, unit],
      );
      await db.query("insert into reading_order(title,unit,edition) values($1,$2,$3)", [
        title.id,
        unit,
        "issue-" + unit,
      ]);
    }
  });
}

class FakeKomga implements AnnualKomgaSyncClient {
  readonly metadataPatches: { bookId: string; patch: AnnualKomgaMetadataPatch }[] = [];
  readonly createCalls: { name: string; ordered: boolean; bookIds: string[] }[] = [];
  readonly updateCalls: { id: string; ordered: boolean; bookIds: string[] }[] = [];
  readonly deleteCalls: string[] = [];
  readonly lists: AnnualKomgaReadList[] = [];
  readonly scanCalls: { filename: string; collection: string }[] = [];
  missing = new Set<string>();
  createDelayMs = 0;
  latencyMs = 0;
  listReadListFailures = 0;
  onResolve?: () => Promise<void>;
  onCreate?: (input: { name: string; ordered: boolean; bookIds: string[] }) => Promise<void>;

  constructor(protected readonly prefix = "book:") {}

  async libraryId(collection: string) {
    assert.ok(collection === "Comics" || collection === "Manga");
    return "lib-" + collection.toLowerCase();
  }
  async resolveBookIds(_collection: string, filenames: string[]) {
    if (this.latencyMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    if (this.onResolve) await this.onResolve();
    const found = new Map<string, string>();
    for (const filename of filenames)
      if (!this.missing.has(filename)) found.set(filename, this.prefix + filename);
    return found;
  }
  async updateBookMetadata(bookId: string, patch: AnnualKomgaMetadataPatch) {
    this.metadataPatches.push({ bookId, patch: { ...patch } });
  }
  async listReadLists() {
    if (this.listReadListFailures > 0) {
      this.listReadListFailures--;
      throw Error("KOMGA_HTTP");
    }
    return this.lists.map((list) => ({ ...list, bookIds: [...(list.bookIds ?? [])] }));
  }
  async createReadList(input: { name: string; ordered: boolean; bookIds: string[] }) {
    if (this.onCreate) await this.onCreate(input);
    if (this.createDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.createDelayMs));
    this.createCalls.push({ name: input.name, ordered: input.ordered, bookIds: [...input.bookIds] });
    const id = "rl-" + this.createCalls.length;
    this.lists.push({ id, name: input.name, ordered: input.ordered, bookIds: [...input.bookIds] });
    return { id };
  }
  async updateReadList(id: string, input: { ordered: boolean; bookIds: string[] }) {
    this.updateCalls.push({ id, ordered: input.ordered, bookIds: [...input.bookIds] });
    const list = this.lists.find((entry) => entry.id === id);
    if (list) {
      list.ordered = input.ordered;
      list.bookIds = [...input.bookIds];
    }
  }
  async deleteReadList(id: string) {
    this.deleteCalls.push(id);
    const index = this.lists.findIndex((entry) => entry.id === id);
    if (index < 0) throw Error("KOMGA_HTTP");
    this.lists.splice(index, 1);
  }
}

class FakeScanKomga extends FakeKomga {
  failVerifyOnce = false;
  async verify(filename: string, collection: string) {
    if (this.failVerifyOnce) {
      this.failVerifyOnce = false;
      throw Error("KOMGA_HTTP");
    }
    this.scanCalls.push({ filename, collection });
    this.missing.delete(filename);
    return this.prefix + filename;
  }
}

test("annual after #12 resolves to 12.5, stays linked across reopen and appears in the reading list", async () => {
  await withSchema(async (state, reopen) => {
    await seedSeries(state);
    const created = await createAnnual(state, {
      id: "asm-2018-annual-1",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      required: true,
      source: "curated-guide",
      provenance: { note: "between issues 12 and 13" },
      editionId: "issue-12",
      fileHash: "a".repeat(64),
      fileName: "The Amazing Spider-Man Annual #1 (2019).cbz",
    });
    assert.equal(created.sortKey, 12.5);
    assert.equal(created.afterIssue, 12);
    assert.equal(created.beforeIssue, null);
    assert.equal(created.required, true);
    assert.equal(created.editionId, "issue-12");
    assert.deepEqual(created.provenance, { note: "between issues 12 and 13" });
    assert.equal((await listAnnuals(state, series.id)).length, 1);

    let rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => [row.kind, row.unit, row.format, row.id]),
      [
        ["issue", 11, "issue", "issue-11"],
        ["issue", 12, "issue", "issue-12"],
        ["annual", 12.5, "annual", "asm-2018-annual-1"],
        ["issue", 13, "issue", "issue-13"],
      ],
    );
    assert.equal(rows[2]?.sort_key, 12.5);
    assert.equal(rows[2]?.annual_number, 1);
    assert.equal(rows[2]?.year, 2019);
    assert.equal(rows[2]?.required, true);
    assert.equal(rows[2]?.annual_id, "asm-2018-annual-1");
    assert.equal(rows[2]?.label, "Annual #1");
    assert.equal(rows[2]?.installed_edition, "issue-12");
    assert.equal(rows[3]?.unit, 13, "issue 13 keeps its integer unit");

    const resolved = await resolveSeriesOrder(state, series.id);
    assert.deepEqual(
      resolved.slots.map((slot) => [slot.kind, slot.unit ?? slot.annualNumber, slot.sortKey]),
      [
        ["issue", 11, 11],
        ["issue", 12, 12],
        ["annual", 1, 12.5],
        ["issue", 13, 13],
      ],
    );

    const reopened = await reopen();
    rows = await readingList(reopened, series.id);
    assert.equal(rows[2]?.id, "asm-2018-annual-1");
    assert.equal(rows[2]?.sort_key, 12.5);

    const moved = await placeAnnual(reopened, "asm-2018-annual-1", { beforeIssue: 13 });
    assert.equal(moved.sortKey, 12.5);
    await assert.rejects(
      () => placeAnnual(reopened, "asm-2018-annual-1", { afterIssue: 13 }),
      /ANNUAL_PLACEMENT_IMMUTABLE/,
      "published annual placement is immutable",
    );
    // Unpublished records can still be moved explicitly.
    const unpublished = await createAnnual(reopened, {
      id: "unpublished-annual",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2020,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
    });
    assert.equal(unpublished.required, false, "required must be explicit and defaults optional");
    assert.equal((await placeAnnual(reopened, "unpublished-annual", { afterIssue: 13 })).sortKey, 13.5);
    rows = await readingList(reopened, series.id);
    assert.deepEqual(
      rows.map((row) => row.unit),
      [11, 12, 12.5, 13, 13.5],
    );
  });
});

test("unplaced annuals keep a date suggestion only and future anchors stay hidden", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    const unplaced = await createAnnual(state, {
      id: "dated-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      releaseDate: "2019-07-01",
      source: "publisher-solicitation",
    });
    assert.equal(unplaced.sortKey, null);
    assert.equal(unplaced.required, false);
    assert.equal(unplaced.releaseDate, "2019-07-01");
    let rows = await readingList(state, series.id);
    assert.equal(rows.some((row) => row.id === "dated-annual"), false);
    let resolved = await resolveSeriesOrder(state, series.id);
    assert.equal(resolved.unplaced.length, 1);
    const plan = await annualRequestPlan(state, series.id);
    assert.deepEqual(plan.annuals, []);
    assert.equal(plan.unplaced.length, 1);

    await createAnnual(state, {
      id: "future-anchor",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2021,
      afterIssue: 99,
      source: "guide",
    });
    rows = await readingList(state, series.id);
    assert.equal(rows.some((row) => row.id === "future-anchor"), false);
    resolved = await resolveSeriesOrder(state, series.id);
    assert.deepEqual(
      resolved.hidden.map((entry) => entry.id),
      ["future-anchor"],
    );

    const placed = await placeAnnual(state, "dated-annual", { afterIssue: 12 });
    assert.equal(placed.sortKey, 12.5);
    rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.unit),
      [11, 12, 12.5, 13],
    );
    await assert.rejects(
      () => placeAnnual(state, "dated-annual", { afterIssue: null, beforeIssue: null }),
      /ANNUAL_ANCHOR_REQUIRED/,
    );
    await assert.rejects(
      () => placeAnnual(state, "dated-annual", { afterIssue: 12, beforeIssue: 14 }),
      /ANNUAL_ANCHOR_CONFLICT/,
    );
  });
});

test("multiple annuals same year keep existing sibling keys stable and reject ambiguity", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "annual-2024-1",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2024,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const second = await createAnnual(state, {
      id: "annual-2024-2",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2024,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
    });
    assert.equal(second.sortKey, 12.75);
    const listed = await listAnnuals(state, series.id);
    assert.deepEqual(
      listed.map((entry) => [entry.id, entry.sortKey]),
      [
        ["annual-2024-1", 12.5],
        ["annual-2024-2", 12.75],
      ],
      "adding sibling 2 must not renumber sibling 1",
    );
    const rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["issue-11", "issue-12", "annual-2024-1", "annual-2024-2", "issue-13"],
    );

    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "annual-2024-3",
          parentTitle: series.id,
          annualNumber: 3,
          year: 2024,
          afterIssue: 12,
          orderRank: 2,
          source: "guide",
        }),
      /ANNUAL_AMBIGUOUS_PLACEMENT/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "annual-2024-4",
          parentTitle: series.id,
          annualNumber: 4,
          year: 2024,
          afterIssue: 11,
          source: "guide",
        }).then(() =>
          createAnnual(state, {
            id: "annual-2024-5",
            parentTitle: series.id,
            annualNumber: 5,
            year: 2024,
            afterIssue: 11,
            source: "guide",
          }),
        ),
      /ANNUAL_AMBIGUOUS_PLACEMENT/,
    );
    const after = await listAnnuals(state, series.id);
    assert.equal(after.some((entry) => entry.id === "annual-2024-5"), false);
    assert.equal(after.find((entry) => entry.id === "annual-2024-1")?.sortKey, 12.5);
    assert.equal(after.find((entry) => entry.id === "annual-2024-2")?.sortKey, 12.75);
  });
});

test("wrong series/annual, edition FK, duplicate copies, optional vs required and cancellation", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    const other: Title = {
      id: "test-annual-batman-2016",
      name: "Batman",
      year: 2016,
      kind: "comic",
      aliases: [],
    };
    await state.tx(async (db) => {
      await state.put(db, other);
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released) values($1,'b-ed','issue','en',90,1,1,'2016-01-01')",
        [other.id],
      );
    });
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "wrong-series",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2019,
          afterIssue: 12,
          seriesName: "Batman",
          source: "guide",
        }),
      /ANNUAL_WRONG_SERIES/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "wrong-annual",
          parentTitle: series.id,
          annualNumber: 0,
          year: 2019,
          afterIssue: 12,
          source: "guide",
        }),
      /ANNUAL_WRONG_ANNUAL/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "wrong-year",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2014,
          afterIssue: 12,
          source: "guide",
        }),
      /ANNUAL_WRONG_YEAR/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "missing-edition",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2019,
          afterIssue: 12,
          editionId: "does-not-exist",
          source: "guide",
        }),
      /ANNUAL_EDITION_INVALID/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "cross-series-edition",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2019,
          afterIssue: 12,
          editionId: "b-ed",
          source: "guide",
        }),
      /ANNUAL_EDITION_INVALID/,
    );
    await assert.rejects(
      state.pool.query(
        "insert into book_annuals(annual_id,parent_title,annual_number,year,after_issue,edition_id,source) values('direct-fk',$1,9,2019,12,'does-not-exist','test')",
        [series.id],
      ),
      /foreign key|23503/i,
    );

    const requiredAnnual = await createAnnual(state, {
      id: "required-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      required: true,
      source: "guide",
      fileHash: "b".repeat(64),
      editionId: "issue-11",
    });
    assert.equal(requiredAnnual.required, true);
    assert.equal(requiredAnnual.sortKey, 12.5);
    await state.pool.query(
      "insert into editions(title,id,format,language,quality,first_unit,last_unit,released) values($1,'optional-edition','annual','en',90,2,2,'2019-01-01')",
      [series.id],
    );
    const optionalAnnual = await createAnnual(state, {
      id: "optional-annual",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2019,
      afterIssue: 12,
      orderRank: 2,
      required: false,
      source: "guide",
      editionId: "optional-edition",
    });
    assert.equal(optionalAnnual.required, false);
    assert.equal(optionalAnnual.sortKey, 12.75);

    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "duplicate-identity",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2019,
          afterIssue: 13,
          source: "guide",
        }),
      /ANNUAL_DUPLICATE/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "duplicate-file-hash",
          parentTitle: series.id,
          annualNumber: 3,
          year: 2019,
          afterIssue: 13,
          source: "guide",
          fileHash: "b".repeat(64),
        }),
      /ANNUAL_DUPLICATE_FILE/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "duplicate-edition",
          parentTitle: series.id,
          annualNumber: 4,
          year: 2019,
          afterIssue: 13,
          source: "guide",
          editionId: "optional-edition",
        }),
      /ANNUAL_DUPLICATE_FILE/,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "duplicate-filename-case",
          parentTitle: series.id,
          annualNumber: 5,
          year: 2019,
          afterIssue: 13,
          source: "guide",
          fileName: "Same.CBZ",
        }).then(() =>
          createAnnual(state, {
            id: "duplicate-filename-case-2",
            parentTitle: series.id,
            annualNumber: 6,
            year: 2019,
            afterIssue: 13,
            source: "guide",
            fileName: "same.cbz",
          }),
        ),
      /ANNUAL_DUPLICATE_FILE/,
    );
    await state.pool.query("delete from book_annuals where annual_id='duplicate-filename-case'");
    // A hash already held by an existing asset is refused (one-copy rule).
    await state.pool.query(
      "insert into assets(title,season,unit,state,hash) values($1,1,11,'available',$2)",
      [series.id, "c".repeat(64)],
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "duplicate-asset-hash",
          parentTitle: series.id,
          annualNumber: 7,
          year: 2019,
          afterIssue: 13,
          source: "guide",
          fileHash: "c".repeat(64),
        }),
      /ANNUAL_DUPLICATE_FILE/,
    );
    await state.pool.query("delete from assets where title=$1 and unit=11", [series.id]);

    const cancelled = await createAnnual(state, {
      id: "cancelled-annual",
      parentTitle: series.id,
      annualNumber: 8,
      year: 2020,
      afterIssue: 13,
      state: "cancelled",
      source: "guide",
    });
    const stopped = await createAnnual(state, {
      id: "stopped-annual",
      parentTitle: series.id,
      annualNumber: 9,
      year: 2020,
      afterIssue: 13,
      state: "stopped",
      source: "guide",
    });
    assert.equal(cancelled.sortKey, null);
    assert.equal(stopped.sortKey, null);

    let plan = await annualRequestPlan(state, series.id, { scope: "single" });
    assert.deepEqual(plan.annuals, []);
    plan = await annualRequestPlan(state, series.id, { complete: true });
    assert.deepEqual(
      plan.annuals.map((entry) => entry.id),
      ["required-annual"],
    );
    assert.deepEqual(
      plan.optional.map((entry) => entry.id),
      ["optional-annual"],
    );
    assert.deepEqual(
      plan.excluded.map((entry) => entry.id).sort(),
      ["cancelled-annual", "stopped-annual"],
    );
    const selected = await annualRequestPlan(state, series.id, {
      selectedAnnualIds: ["optional-annual"],
    });
    assert.deepEqual(
      selected.annuals.map((entry) => entry.id),
      ["optional-annual"],
    );
    await setAnnualRequired(state, "optional-annual", true);
    plan = await annualRequestPlan(state, series.id, { complete: true });
    assert.deepEqual(
      plan.annuals.map((entry) => entry.id),
      ["required-annual", "optional-annual"],
    );

    const rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["issue-11", "issue-12", "required-annual", "optional-annual", "issue-13"],
    );
    await setAnnualState(state, "optional-annual", "cancelled");
    plan = await annualRequestPlan(state, series.id, { complete: true });
    assert.deepEqual(
      plan.annuals.map((entry) => entry.id),
      ["required-annual"],
    );
    assert.equal(
      plan.excluded.some((entry) => entry.id === "optional-annual"),
      true,
    );

    await state.pool.query(
      "update titles set data=jsonb_set(data,'{status}','\"cancelled\"') where id=$1",
      [series.id],
    );
    const cancelledSeries = await annualRequestPlan(state, series.id, { complete: true });
    assert.equal(cancelledSeries.stopped, true);
    assert.deepEqual(cancelledSeries.issueUnits, []);
    assert.deepEqual(cancelledSeries.annuals, []);
  });
});

test("concurrent placement/state writes serialize without deadlocks", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "race-a",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 11,
      orderRank: 1,
      source: "guide",
    });
    await createAnnual(state, {
      id: "race-b",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const mixed = await Promise.allSettled([
      setAnnualState(state, "race-a", "cancelled"),
      placeAnnual(state, "race-b", { afterIssue: 11 }, { orderRank: 2 }),
    ]);
    assert.deepEqual(
      mixed.map((result) => result.status),
      ["fulfilled", "fulfilled"],
      mixed.map((result) => (result.status === "rejected" ? String(result.reason) : "ok")).join("; "),
    );
    let listed = await listAnnuals(state, series.id);
    assert.equal(listed.find((entry) => entry.id === "race-a")?.state, "cancelled");
    const raceB = listed.find((entry) => entry.id === "race-b");
    assert.ok(raceB);
    assert.ok(raceB.sortKey !== null && raceB.sortKey > 11 && raceB.sortKey < 12);

    await createAnnual(state, {
      id: "race-c",
      parentTitle: series.id,
      annualNumber: 3,
      year: 2019,
      afterIssue: 13,
      orderRank: 1,
      source: "guide",
    });
    await createAnnual(state, {
      id: "race-d",
      parentTitle: series.id,
      annualNumber: 4,
      year: 2019,
      afterIssue: 13,
      orderRank: 2,
      source: "guide",
    });
    const placed = await Promise.allSettled([
      placeAnnual(state, "race-c", { afterIssue: 12 }, { orderRank: 1 }),
      placeAnnual(state, "race-d", { afterIssue: 12 }, { orderRank: 2 }),
    ]);
    assert.deepEqual(
      placed.map((result) => result.status),
      ["fulfilled", "fulfilled"],
      placed.map((result) => (result.status === "rejected" ? String(result.reason) : "ok")).join("; "),
    );
    listed = await listAnnuals(state, series.id);
    for (const id of ["race-c", "race-d"]) {
      const entry = listed.find((row) => row.id === id);
      assert.ok(entry);
      assert.ok(entry.sortKey !== null && entry.sortKey > 12 && entry.sortKey < 13, id);
    }
    assert.notEqual(
      listed.find((entry) => entry.id === "race-c")?.sortKey,
      listed.find((entry) => entry.id === "race-d")?.sortKey,
    );
  });
});

test("Komga metadata and read-list sync is idempotent, updates and refuses user list conflicts", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    const created = await createAnnual(state, {
      id: "sync-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      required: true,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "d".repeat(64),
    });
    assert.equal(created.sortKey, 12.5);
    const overview = await annualsOverview(state, series.id, { complete: true });
    assert.equal(overview.parent.id, series.id);
    assert.deepEqual(
      overview.reading.map((slot) => [slot.kind, slot.sortKey]),
      [
        ["issue", 11],
        ["issue", 12],
        ["annual", 12.5],
        ["issue", 13],
      ],
    );
    assert.deepEqual(
      overview.requestPlan.annuals.map((entry) => entry.id),
      ["sync-annual"],
    );

    const komga = new FakeKomga();
    const first = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(first.skipped, false);
    assert.deepEqual(first.metadataPatched, ["sync-annual"]);
    assert.deepEqual(first.metadataSkipped, []);
    assert.equal(first.readList?.action, "created");
    assert.deepEqual(first.readList?.bookIds, ["book:12.cbz", "book:Annual 1.cbz", "book:13.cbz"]);
    assert.match(first.readList?.name ?? "", /\(2018\) — Reading Order$/);
    assert.deepEqual(komga.metadataPatches, [
      {
        bookId: "book:Annual 1.cbz",
        patch: { title: "Annual #1", numberSort: 12.5, numberSortLock: true },
      },
    ]);
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.updateCalls.length, 0);
    const synced = (await listAnnuals(state, series.id))[0];
    assert.equal(synced?.komgaBookId, "book:Annual 1.cbz");
    assert.equal(synced?.komgaNumberSortLocked, true);

    const second = await syncAnnualReadingState(state, komga, series.id);
    assert.deepEqual(second.metadataPatched, []);
    assert.deepEqual(second.metadataSkipped, ["sync-annual"]);
    assert.equal(second.readList?.action, "unchanged");
    assert.equal(komga.metadataPatches.length, 1);
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.updateCalls.length, 0);

    // Remote drift is reconciled with one PATCH, then becomes idempotent again.
    komga.lists[0]!.bookIds = ["stale"];
    const third = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(third.readList?.action, "updated");
    assert.equal(komga.updateCalls.length, 1);
    assert.deepEqual(komga.updateCalls[0], {
      id: "rl-1",
      ordered: true,
      bookIds: ["book:12.cbz", "book:Annual 1.cbz", "book:13.cbz"],
    });
    const fourth = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(fourth.readList?.action, "unchanged");
    assert.equal(komga.updateCalls.length, 1);

    // A same-named list not tracked by Media Manager is never overwritten.
    await state.pool.query("delete from komga_readlists where title=$1", [series.id]);
    const conflict = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(conflict.readList?.action, "conflict");
    assert.equal(komga.updateCalls.length, 1);
    assert.equal(komga.createCalls.length, 1);

    // Pending provenance never authorizes overwriting a same-named untracked
    // list whose current content does not match the persisted intent.
    const managedName = komga.lists[0]!.name;
    await state.pool.query(
      "insert into komga_readlist_create(title,season,name,book_ids,token) values($1,1,$2,$3::jsonb,'pending-user-conflict')",
      [
        series.id,
        managedName,
        JSON.stringify(["book:12.cbz", "book:Annual 1.cbz", "book:13.cbz"]),
      ],
    );
    komga.lists[0]!.bookIds = ["user:x"];
    const pendingConflict = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(pendingConflict.readList?.action, "conflict");
    assert.deepEqual(komga.lists[0]?.bookIds, ["user:x"]);
    assert.equal(komga.updateCalls.length, 1);
    assert.equal(komga.createCalls.length, 1);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlists where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlist_create where title=$1 and name=$2",
          [series.id, managedName],
        )
      ).rows[0].n,
      1,
    );

    komga.missing.add("12.cbz");
    await assert.rejects(() => syncAnnualReadingState(state, komga, series.id), /SCAN_PENDING/);
  });
});

test("pending read-list recovery handles owned versions and rejects user lists", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "versions-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "e".repeat(64),
    });
    const name = (await syncAnnualReadingState(state, new FakeKomga(), series.id)).readList!.name;
    const reset = async () => {
      await state.pool.query("delete from komga_readlists where title=$1", [series.id]);
      await state.pool.query("delete from komga_readlist_create where title=$1", [series.id]);
    };
    const insertPending = async (desired: string[], owned: string[][]) => {
      await state.pool.query(
        "insert into komga_readlist_create(title,season,name,book_ids,owned_book_ids,token) values($1,1,$2,$3::jsonb,$4::jsonb,'tok')",
        [series.id, name, JSON.stringify(desired), JSON.stringify(owned)],
      );
    };
    const E = ["book:12.cbz", "book:Annual 1.cbz", "book:13.cbz"];
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,11,'available','11.cbz')",
      [series.id],
    );
    const O = ["book:11.cbz", "book:12.cbz", "book:Annual 1.cbz", "book:13.cbz"];

    // (a) pending O, remote E, desired O -> one update, track, clear.
    await reset();
    await insertPending(O, [E, O]);
    const a = new FakeKomga();
    a.lists.push({ id: "rl-1", name, ordered: true, bookIds: [...E] });
    const aResult = await syncAnnualReadingState(state, a, series.id);
    assert.equal(aResult.readList?.action, "created");
    assert.deepEqual(aResult.readList?.bookIds, O);
    assert.equal(a.updateCalls.length, 1);
    assert.deepEqual(a.lists[0]?.bookIds, O);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlist_create where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );
    const aSecond = await syncAnnualReadingState(state, a, series.id);
    assert.equal(aSecond.readList?.action, "unchanged");
    assert.equal(a.updateCalls.length, 1);

    // (b) pending O, remote O, desired O -> adopt with zero update.
    await reset();
    await insertPending(O, [E, O]);
    const b = new FakeKomga();
    b.lists.push({ id: "rl-1", name, ordered: true, bookIds: [...O] });
    const bResult = await syncAnnualReadingState(state, b, series.id);
    assert.equal(bResult.readList?.action, "created");
    assert.equal(b.updateCalls.length, 0);
    assert.equal(b.deleteCalls.length, 0);
    assert.deepEqual(b.lists[0]?.bookIds, O);

    // (c) pending E, untracked user list, desired O -> conflict untouched.
    await reset();
    await insertPending(E, [E]);
    const c = new FakeKomga();
    c.lists.push({ id: "user-1", name, ordered: true, bookIds: ["user:x"] });
    const cResult = await syncAnnualReadingState(state, c, series.id);
    assert.equal(cResult.readList?.action, "conflict");
    assert.equal(c.updateCalls.length, 0);
    assert.equal(c.deleteCalls.length, 0);
    assert.deepEqual(c.lists[0]?.bookIds, ["user:x"]);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlists where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlist_create where title=$1",
          [series.id],
        )
      ).rows[0].n,
      1,
    );

    // (c2) legacy owned_book_ids=[] pending E + subset-like ordered user list
    // ["book:12.cbz"] (not equal to pending E or desired O) -> conflict.
    await reset();
    await insertPending(E, []);
    const legacyConflict = new FakeKomga();
    legacyConflict.lists.push({
      id: "user-1",
      name,
      ordered: true,
      bookIds: ["book:12.cbz"],
    });
    const legacyConflictResult = await syncAnnualReadingState(state, legacyConflict, series.id);
    assert.equal(legacyConflictResult.readList?.action, "conflict");
    assert.equal(legacyConflict.updateCalls.length, 0);
    assert.equal(legacyConflict.deleteCalls.length, 0);
    assert.deepEqual(legacyConflict.lists[0]?.bookIds, ["book:12.cbz"]);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlists where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );
    const legacyPending = (
      await state.pool.query(
        "select book_ids from komga_readlist_create where title=$1 and season=1",
        [series.id],
      )
    ).rows[0] as { book_ids: string[] } | undefined;
    assert.deepEqual(legacyPending?.book_ids, E);

    // (c3) legacy pending E + remote E, desired O -> recover with one update.
    await reset();
    await insertPending(E, []);
    const legacyOwn = new FakeKomga();
    legacyOwn.lists.push({ id: "rl-1", name, ordered: true, bookIds: [...E] });
    const legacyOwnResult = await syncAnnualReadingState(state, legacyOwn, series.id);
    assert.equal(legacyOwnResult.readList?.action, "created");
    assert.equal(legacyOwn.updateCalls.length, 1);
    assert.deepEqual(legacyOwn.lists[0]?.bookIds, O);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlist_create where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );

    // (c4) legacy pending E + remote desired O, desired O -> adopt, no update.
    await reset();
    await insertPending(E, []);
    const legacyDesired = new FakeKomga();
    legacyDesired.lists.push({ id: "rl-1", name, ordered: true, bookIds: [...O] });
    const legacyDesiredResult = await syncAnnualReadingState(state, legacyDesired, series.id);
    assert.equal(legacyDesiredResult.readList?.action, "created");
    assert.equal(legacyDesired.updateCalls.length, 0);
    assert.equal(legacyDesired.deleteCalls.length, 0);
    assert.deepEqual(legacyDesired.lists[0]?.bookIds, O);

    // (d) fresh pending E + remote E, desired E -> adopt, zero remote mutations.
    await reset();
    await state.pool.query("delete from assets where title=$1 and unit=11", [series.id]);
    await insertPending(E, [E]);
    const d = new FakeKomga();
    d.lists.push({ id: "rl-1", name, ordered: true, bookIds: [...E] });
    const dResult = await syncAnnualReadingState(state, d, series.id);
    assert.equal(dResult.readList?.action, "created");
    assert.deepEqual(dResult.readList?.bookIds, E);
    assert.equal(d.updateCalls.length, 0);
    assert.equal(d.createCalls.length, 0);
    assert.equal(d.deleteCalls.length, 0);
    assert.equal(
      (
        await state.pool.query(
          "select count(*)::int as n from komga_readlist_create where title=$1",
          [series.id],
        )
      ).rows[0].n,
      0,
    );
  });
});

test("published null-rank annual allows same-gap sibling append and rank backfill, while before #1 is rejected", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    const first = await createAnnual(state, {
      id: "annual-1",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "a".repeat(64),
    });
    assert.equal(first.orderRank, null);
    assert.equal(first.sortKey, 12.5);
    const second = await createAnnual(state, {
      id: "annual-2",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2020,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
      fileName: "Annual 2.cbz",
      fileHash: "b".repeat(64),
    });
    assert.equal(second.sortKey, 12.75);
    const backfilled = await placeAnnual(
      state,
      "annual-1",
      { afterIssue: 12 },
      { orderRank: 1 },
    );
    assert.equal(backfilled.orderRank, 1);
    assert.equal(backfilled.sortKey, 12.5);
    assert.equal(
      (await listAnnuals(state, series.id)).find((entry) => entry.id === "annual-2")?.sortKey,
      12.75,
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "annual-before-1",
          parentTitle: series.id,
          annualNumber: 4,
          year: 2022,
          beforeIssue: 1,
          source: "guide",
        }),
      /ANNUAL_ANCHOR_INVALID/,
    );

    // Published default null-rank annual reactivates after cancellation with a same-gap sibling.
    const reactivated = await createAnnual(state, {
      id: "null-rank-1",
      parentTitle: series.id,
      annualNumber: 3,
      year: 2021,
      afterIssue: 13,
      source: "guide",
      fileName: "Null 1.cbz",
      fileHash: "e".repeat(64),
    });
    assert.equal(reactivated.orderRank, null);
    assert.equal(reactivated.sortKey, 13.5);
    await setAnnualState(state, "null-rank-1", "cancelled");
    const sibling = await createAnnual(state, {
      id: "null-rank-2",
      parentTitle: series.id,
      annualNumber: 4,
      year: 2021,
      afterIssue: 13,
      orderRank: 2,
      source: "guide",
      fileName: "Null 2.cbz",
      fileHash: "f".repeat(64),
    });
    assert.equal(sibling.sortKey, 13.75, "cancelled published placement key stays reserved");
    await assert.rejects(
      () => placeAnnual(state, "null-rank-1", { afterIssue: 12 }),
      /ANNUAL_PLACEMENT_IMMUTABLE/,
      "published cancellation cannot bypass immutable placement",
    );
    const revived = await setAnnualState(state, "null-rank-1", "active");
    assert.equal(revived.orderRank, null);
    assert.equal(revived.sortKey, 13.5);
    assert.equal(revived.afterIssue, 13);
    await assert.rejects(
      () => placeAnnual(state, "null-rank-1", { afterIssue: 11 }),
      /ANNUAL_PLACEMENT_IMMUTABLE/,
    );
  });
});

test("reactivation re-patches stale fractional Komga sort and cancelling last annual clears read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "ord-a",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
      fileName: "A.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    const first = await syncAnnualReadingState(state, komga, series.id);
    assert.deepEqual(first.metadataPatched, ["ord-a"]);
    assert.equal(
      (await listAnnuals(state, series.id))[0]?.komgaNumberSort,
      12.5,
    );
    await setAnnualState(state, "ord-a", "cancelled");
    const ordB = await createAnnual(state, {
      id: "ord-b",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2020,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
      fileName: "B.cbz",
      fileHash: "b".repeat(64),
    });
    assert.equal(ordB.sortKey, 12.75);
    await syncAnnualReadingState(state, komga, series.id);
    const reactivated = await setAnnualState(state, "ord-a", "active");
    assert.equal(reactivated.sortKey, 12.5);
    assert.equal(reactivated.afterIssue, 12);
    const patchesBefore = komga.metadataPatches.length;
    const third = await syncAnnualReadingState(state, komga, series.id);
    assert.deepEqual(third.metadataPatched, []);
    assert.deepEqual(third.metadataSkipped.sort(), ["ord-a", "ord-b"]);
    assert.equal(komga.metadataPatches.length, patchesBefore);
    assert.equal(
      (await listAnnuals(state, series.id)).find((entry) => entry.id === "ord-a")
        ?.komgaNumberSort,
      12.5,
    );

    const updatedBefore = komga.updateCalls.length;
    await setAnnualState(state, "ord-a", "cancelled");
    await setAnnualState(state, "ord-b", "cancelled");
    assert.equal(
      await annualSyncNeeded(state, series.id),
      true,
      "worker gate must include cancelled/stale annuals or tracked read lists",
    );
    const cleaned = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(cleaned.readList?.action, "updated");
    assert.deepEqual(cleaned.readList?.bookIds, ["book:12.cbz", "book:13.cbz"]);
    assert.equal(komga.updateCalls.length, updatedBefore + 1);
    assert.deepEqual(komga.lists[0]?.bookIds, ["book:12.cbz", "book:13.cbz"]);

    // State-change helper performs automatic cleanup in production callers.
    await createAnnual(state, {
      id: "cleanup-annual",
      parentTitle: series.id,
      annualNumber: 3,
      year: 2021,
      afterIssue: 12,
      orderRank: 3,
      source: "guide",
      fileName: "Cleanup.cbz",
      fileHash: "e".repeat(64),
    });
    await syncAnnualReadingState(state, komga, series.id);
    assert.ok(komga.lists[0]?.bookIds?.includes("book:Cleanup.cbz"));
    await setAnnualStateAndSync(state, komga, "cleanup-annual", "cancelled");
    assert.deepEqual(komga.lists[0]?.bookIds, ["book:12.cbz", "book:13.cbz"]);
  });
});

test("concurrent Komga sync serializes and creates one read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "concurrent-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Concurrent.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    komga.latencyMs = 600;
    const results = await Promise.all(
      Array.from({ length: 16 }, () => syncAnnualReadingState(state, komga, series.id)),
    );
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.lists.length, 1);
    assert.deepEqual(
      results.map((result) => result.readList?.action).sort(),
      ["created", ...Array(15).fill("unchanged")].sort(),
    );
    const tracked = await state.pool.query(
      "select count(*)::int as n, min(komga_id) as id from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows[0].n, 1);
    assert.equal(tracked.rows[0].id, "rl-1");
    assert.equal(komga.lists[0]?.id, "rl-1");
  });
});

test("sixteen concurrent distinct-title Komga syncs with 600ms latency do not starve the pool", async () => {
  await withSchema(async (state) => {
    const titles: Title[] = [];
    for (let index = 0; index < 16; index++) {
      const title: Title = {
        id: "test-concurrent-title-" + index,
        name: "Concurrent Series " + index,
        year: 2018,
        kind: "comic",
        aliases: [],
      };
      await seedSeries(state, title, [12]);
      await state.pool.query(
        "insert into assets(title,season,unit,state,filename) values($1,1,12,'available',$2)",
        [title.id, "issue-" + index + ".cbz"],
      );
      await createAnnual(state, {
        id: "concurrent-annual-" + index,
        parentTitle: title.id,
        annualNumber: 1,
        year: 2019,
        afterIssue: 12,
        source: "guide",
        fileName: "annual-" + index + ".cbz",
      });
      titles.push(title);
    }
    const komga = new FakeKomga();
    komga.latencyMs = 600;
    const results = await Promise.allSettled(
      titles.map((title) => syncAnnualReadingState(state, komga, title.id)),
    );
    assert.deepEqual(
      results.map((result) => result.status),
      Array(16).fill("fulfilled"),
      results
        .map((result) => (result.status === "rejected" ? String(result.reason) : "ok"))
        .join("; "),
    );
    assert.equal(komga.createCalls.length, 16);
    assert.equal(komga.lists.length, 16);
    const tracked = await state.pool.query(
      "select count(*)::int as n from komga_readlists where title like 'test-concurrent-title-%'",
    );
    assert.equal(tracked.rows[0].n, 16);
  });
});

test("shared volume/whole-edition issue filenames are deduped in the ordered read list", async () => {
  await withSchema(async (state) => {
    const manga: Title = {
      id: "test-shared-annual-manga",
      name: "Volume Ledger",
      year: 2020,
      kind: "manga",
      aliases: [],
      units: [1, 2],
      released: 2,
    };
    await seedSeries(state, manga, [1, 2]);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,1,'available','vol1.cbz'),($1,1,2,'available','vol1.cbz')",
      [manga.id],
    );
    await createAnnual(state, {
      id: "shared-volume-annual",
      parentTitle: manga.id,
      annualNumber: 1,
      year: 2021,
      afterIssue: 1,
      source: "guide",
      fileName: "Annual.cbz",
    });
    const komga = new FakeKomga();
    komga.latencyMs = 0;
    const result = await syncAnnualReadingState(state, komga, manga.id);
    assert.equal(result.readList?.action, "created");
    assert.deepEqual(result.readList?.bookIds, ["book:vol1.cbz", "book:Annual.cbz"]);
  });
});

test("bind is retry-safe after a Komga verify failure", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "retry-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-retry-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "annual-retry.cbz"), sourceBytes);
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      const komga = new FakeScanKomga();
      komga.failVerifyOnce = true;
      await assert.rejects(
        () => bindAnnual(state, storage, { id: "retry-annual", source: "annual-retry.cbz" }, { komga }),
        /KOMGA_HTTP/,
      );
      const afterFailure = (await listAnnuals(state, series.id))[0];
      assert.ok(afterFailure?.fileHash && afterFailure.fileName);
      assert.equal(komga.lists.length, 0);
      const retried = await bindAnnual(
        state,
        storage,
        { id: "retry-annual", source: "annual-retry.cbz" },
        { komga },
      );
      assert.equal(retried.fileHash, afterFailure.fileHash);
      assert.equal(komga.scanCalls.length, 1);
      assert.equal(komga.lists.length, 1);
      assert.equal(komga.metadataPatches.length, 1);
      const again = await bindAnnual(
        state,
        storage,
        { id: "retry-annual", source: "annual-retry.cbz" },
        { komga },
      );
      assert.equal(again.fileHash, retried.fileHash);
      assert.equal(komga.lists.length, 1);
      assert.equal(komga.createCalls.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("cancelling during paused bind prevents committing file facts", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "race-bind-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-race-bind-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "race-bind.cbz"), sourceBytes);
      let startedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishedPath = "";
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          startedResolve();
          await publishGate;
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          publishedPath = path;
          return path;
        },
      };
      const binding = bindAnnual(state, storage, {
        id: "race-bind-annual",
        source: "race-bind.cbz",
      });
      await publishStarted;
      await setAnnualState(state, "race-bind-annual", "cancelled");
      releasePublish();
      await assert.rejects(binding, /ANNUAL_NOT_ACTIVE/);
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.state, "cancelled");
      assert.equal(row?.fileHash, null);
      assert.equal(row?.fileName, null);
      assert.equal(row?.komgaBookId, null);
      assert.ok(publishedPath.length > 0);
      await assert.rejects(() => readFile(publishedPath), "managed orphan CBZ removed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("lock loss aborts stale reconciliation before creating a read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,11,'available','11.cbz'),($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "lock-loss-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Lock Loss.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    let pausedResolve: () => void = () => {};
    const resolveStarted = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    let releaseResolve: () => void = () => {};
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let firstResolve = true;
    komga.onResolve = async () => {
      if (!firstResolve) return;
      firstResolve = false;
      pausedResolve();
      await resolveGate;
    };
    const syncing = syncAnnualReadingState(state, komga, series.id);
    await resolveStarted;
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(syncing, /ANNUAL_LOCK_LOST/);
    const cancelling = setAnnualStateAndSync(state, komga, "lock-loss-annual", "cancelled");
    releaseResolve();
    await cancelling;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(komga.lists.length, 0, "stale sync must not recreate cancelled annual list");
    assert.equal(komga.createCalls.length, 0);
    const tracked = await state.pool.query(
      "select count(*)::int as n from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows[0].n, 0);
    const rows = await readingList(state, series.id);
    assert.equal(rows.some((row) => row.id === "lock-loss-annual"), false);
    const alive = await state.pool.query("select 1 as ok");
    assert.equal(alive.rows[0].ok, 1);
  });
});

test("lock loss with concurrent second sync yields at most one remote read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "lock-race-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Lock Race.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    let pausedResolve: () => void = () => {};
    const resolveStarted = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    let releaseResolve: () => void = () => {};
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let firstResolve = true;
    komga.onResolve = async () => {
      if (!firstResolve) return;
      firstResolve = false;
      pausedResolve();
      await resolveGate;
    };
    const staleSync = syncAnnualReadingState(state, komga, series.id);
    await resolveStarted;
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(staleSync, /ANNUAL_LOCK_LOST/);
    const freshPromise = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(komga.createCalls.length, 0, "fresh sync waits for stale callback exit");
    releaseResolve();
    const freshSync = await freshPromise;
    assert.equal(freshSync.readList?.action, "created");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(komga.lists.length, 1);
    assert.equal(komga.createCalls.length, 1);
    const tracked = await state.pool.query(
      "select count(*)::int as n from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows[0].n, 1);
  });
});

test("lock loss during in-flight createReadList keeps queue, compensates orphan, and never restores cancelled annual", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "lock-create-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "A.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    let createStartedResolve: () => void = () => {};
    const createStarted = new Promise<void>((resolve) => {
      createStartedResolve = resolve;
    });
    let releaseCreate: () => void = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let firstCreate = true;
    komga.onCreate = async () => {
      if (!firstCreate) return;
      firstCreate = false;
      createStartedResolve();
      await createGate;
    };
    const stale = syncAnnualReadingState(state, komga, series.id);
    await createStarted;
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(stale, /ANNUAL_LOCK_LOST/);
    const fresh = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(komga.createCalls.length, 0, "fresh sync must wait for stale callback exit");
    assert.equal(komga.lists.length, 0);
    releaseCreate();
    await fresh;
    await setAnnualStateAndSync(state, komga, "lock-create-annual", "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(komga.lists.length <= 1, "at most one remote read list");
    assert.equal(
      komga.lists.some((list) => (list.bookIds ?? []).includes("book:A.cbz")),
      false,
      "cancelled annual must not remain in any remote list",
    );
    const tracked = await state.pool.query(
      "select komga_id from komga_readlists where title=$1",
      [series.id],
    );
    const trackedCount = tracked.rows.length;
    assert.ok(!(trackedCount > 1));
    if (trackedCount > 0 && komga.lists.length > 0)
      assert.equal(tracked.rows[0]?.komga_id, komga.lists[0]?.id);
  });
});

test("lock loss during blocked sync update commits no post-loss DB mutation", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "blocked-update-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Blocked Update.cbz",
      fileHash: "a".repeat(64),
    });
    const blocker = await state.pool.connect();
    await blocker.query("begin");
    await blocker.query("select 1 from book_annuals where annual_id=$1 for update", [
      "blocked-update-annual",
    ]);
    const komga = new FakeKomga();
    const syncing = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(komga.metadataPatches.length, 1, "metadata PATCH was in flight");
    await waitForAnnualSession(state, "mm-annual-lock-%", "%pg_advisory_lock%");
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(syncing, /ANNUAL_LOCK_LOST/);
    await blocker.query("rollback");
    blocker.release();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const row = (await listAnnuals(state, series.id))[0];
    assert.equal(row?.komgaBookId, null);
    assert.equal(row?.komgaNumberSort, null);
    assert.equal(row?.komgaNumberSortLocked, false);
  });
});

test("bind source errors are preserved instead of misclassified as lock loss", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "missing-source-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const storage = {
      async intake() {
        throw Object.assign(Error("ENOENT: missing staged source"), { code: "ENOENT" });
      },
      async publish() {
        throw Error("should not publish");
      },
    };
    await assert.rejects(
      () => bindAnnual(state, storage, { id: "missing-source-annual", source: "missing.cbz" }),
      (error: unknown) => error instanceof Error && /ENOENT/.test(error.message),
    );
  });
});

test("bind fails cleanly when placement changes during publish", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "place-race-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-place-race-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "place-race.cbz"), sourceBytes);
      let startedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          startedResolve();
          await publishGate;
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      const binding = bindAnnual(state, storage, {
        id: "place-race-annual",
        source: "place-race.cbz",
      });
      await publishStarted;
      await placeAnnual(state, "place-race-annual", { afterIssue: 13 });
      releasePublish();
      await assert.rejects(binding, /ANNUAL_PLACEMENT_CHANGED/);
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.sortKey, 13.5);
      assert.equal(row?.fileHash, null);
      assert.equal(row?.fileName, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("stale bind publish from a different source never overwrites a fresh committed file", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "different-source-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-different-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const staleSource = await generateBook({ ...series, id: "demo", generated: true }, 1);
      const freshSource = await generateBook({ ...series, id: "demo", generated: true }, 2);
      await writeFile(join(downloads, "stale.cbz"), staleSource);
      await writeFile(join(downloads, "fresh.cbz"), freshSource);
      let calls = 0;
      let staleStartedResolve: () => void = () => {};
      const staleStarted = new Promise<void>((resolve) => {
        staleStartedResolve = resolve;
      });
      let releaseStale: () => void = () => {};
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          if (++calls === 1) {
            staleStartedResolve();
            await staleGate;
          }
          await writeFile(path, bytes);
          return path;
        },
      };
      const stale = bindAnnual(state, storage, {
        id: "different-source-annual",
        source: "stale.cbz",
      });
      await staleStarted;
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await assert.rejects(stale, /ANNUAL_LOCK_LOST/);
      const fresh = await bindAnnual(state, storage, {
        id: "different-source-annual",
        source: "fresh.cbz",
      });
      assert.ok(fresh.fileName && fresh.fileHash);
      releaseStale();
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(digest(await readFile(fresh.fileName)), fresh.fileHash);
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.fileHash, fresh.fileHash);
      assert.equal(row?.fileName, fresh.fileName);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("stale bind cleanup preserves fresh bind file published before fresh DB commit", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "uncommitted-overlap-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-uncommitted-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "overlap.cbz"), sourceBytes);
      let calls = 0;
      let staleStartedResolve: () => void = () => {};
      const staleStarted = new Promise<void>((resolve) => {
        staleStartedResolve = resolve;
      });
      let releaseStale: () => void = () => {};
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      let freshWrittenResolve: () => void = () => {};
      const freshWritten = new Promise<void>((resolve) => {
        freshWrittenResolve = resolve;
      });
      let releaseFresh: () => void = () => {};
      const freshGate = new Promise<void>((resolve) => {
        releaseFresh = resolve;
      });
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          const call = ++calls;
          if (call === 1) {
            staleStartedResolve();
            await staleGate;
            await writeFile(path, bytes);
            return path;
          }
          await writeFile(path, bytes);
          freshWrittenResolve();
          await freshGate;
          return path;
        },
      };
      const stale = bindAnnual(state, storage, {
        id: "uncommitted-overlap-annual",
        source: "overlap.cbz",
      });
      await staleStarted;
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await assert.rejects(stale, /ANNUAL_LOCK_LOST/);
      const fresh = bindAnnual(state, storage, {
        id: "uncommitted-overlap-annual",
        source: "overlap.cbz",
      });
      await freshWritten;
      releaseStale();
      await new Promise((resolve) => setTimeout(resolve, 80));
      releaseFresh();
      const freshResult = await fresh;
      assert.ok(freshResult.fileName && freshResult.fileHash);
      assert.equal(digest(await readFile(freshResult.fileName)), freshResult.fileHash);
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.fileHash, freshResult.fileHash);
      assert.equal(row?.fileName, freshResult.fileName);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("stale bind cleanup preserves a fresh bind's committed file after lock loss", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "overlap-bind-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-overlap-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "overlap.cbz"), sourceBytes);
      let firstPublish = true;
      let publishStartedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        publishStartedResolve = resolve;
      });
      let releaseStalePublish: () => void = () => {};
      const staleGate = new Promise<void>((resolve) => {
        releaseStalePublish = resolve;
      });
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          if (firstPublish) {
            firstPublish = false;
            publishStartedResolve();
            await staleGate;
          }
          await writeFile(path, bytes);
          return path;
        },
      };
      const stale = bindAnnual(state, storage, {
        id: "overlap-bind-annual",
        source: "overlap.cbz",
      });
      await publishStarted;
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await assert.rejects(stale, /ANNUAL_LOCK_LOST/);
      const fresh = await bindAnnual(state, storage, {
        id: "overlap-bind-annual",
        source: "overlap.cbz",
      });
      assert.ok(fresh.fileHash && fresh.fileName);
      releaseStalePublish();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(digest(await readFile(fresh.fileName)), fresh.fileHash);
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.fileHash, fresh.fileHash);
      assert.equal(row?.fileName, fresh.fileName);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("terminating operation lock during blocked bind transaction commits no file facts", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "blocked-bind-tx",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-tx-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "blocked.cbz"), sourceBytes);
      let publishedPath = "";
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          publishedPath = path;
          return path;
        },
      };
      const blocker = await state.pool.connect();
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "book_annuals:" + series.id,
      ]);
      const binding = bindAnnual(state, storage, { id: "blocked-bind-tx", source: "blocked.cbz" });
      await waitForAnnualSession(state, "mm-annual-lock-%", "%pg_advisory_lock%");
      await waitForAnnualSession(state, "mm-annual-op-%", "%pg_advisory_xact_lock%");
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      await blocker.query("rollback");
      blocker.release();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const row = (await listAnnuals(state, series.id))[0];
      assert.equal(row?.fileHash, null);
      assert.equal(row?.fileName, null);
      if (publishedPath) await assert.rejects(() => readFile(publishedPath));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("lock loss with blocked read-list INSERT compensates created remote list", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "blocked-insert-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "A.cbz",
      fileHash: "a".repeat(64),
    });
    const blocker = await state.pool.connect();
    let blockerReleased = false;
    const releaseBlocker = async () => {
      if (blockerReleased) return;
      blockerReleased = true;
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    };
    t.after(releaseBlocker);
    await blocker.query("begin");
    await blocker.query("lock table komga_readlists in exclusive mode");
    const komga = new FakeKomga();
    const syncing = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.lists.length, 1);
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(syncing, /ANNUAL_LOCK_LOST/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(komga.lists.length, 0, "untracked created list is compensated");
    await releaseBlocker();
    const fresh = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(fresh.readList?.action, "created");
    assert.equal(komga.lists.length, 1);
    const tracked = await state.pool.query(
      "select komga_id from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows.length, 1);
    assert.equal(tracked.rows[0]?.komga_id, komga.lists[0]?.id);
  });
});

test("failed compensation delete records tombstone and fresh sync retries cleanup", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "tombstone-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Tombstone.cbz",
      fileHash: "a".repeat(64),
    });
    const blocker = await state.pool.connect();
    let blockerReleased = false;
    const releaseBlocker = async () => {
      if (blockerReleased) return;
      blockerReleased = true;
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    };
    t.after(releaseBlocker);
    await blocker.query("begin");
    await blocker.query("lock table komga_readlists in exclusive mode");
    const komga = new FakeKomga();
    const originalDelete = komga.deleteReadList.bind(komga);
    let failCompensation = true;
    komga.deleteReadList = async (id: string) => {
      if (failCompensation) {
        failCompensation = false;
        throw Error("KOMGA_HTTP");
      }
      return originalDelete(id);
    };
    const syncing = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 180));
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(syncing, /ANNUAL_LOCK_LOST/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(komga.lists.length, 1, "orphan list waits for retry");
    const tombstones = await state.pool.query(
      "select komga_id from komga_readlist_cleanup where title=$1",
      [series.id],
    );
    assert.equal(tombstones.rows.length, 1);
    assert.equal(tombstones.rows[0]?.komga_id, komga.lists[0]?.id);
    await releaseBlocker();
    const fresh = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(fresh.readList?.action, "created");
    assert.equal(komga.lists.length, 1);
    assert.notEqual(komga.lists[0]?.id, tombstones.rows[0]?.komga_id);
    const tracked = await state.pool.query(
      "select komga_id from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows.length, 1);
    assert.equal(tracked.rows[0]?.komga_id, komga.lists[0]?.id);
    const remaining = await state.pool.query(
      "select count(*)::int as n from komga_readlist_cleanup where title=$1",
      [series.id],
    );
    assert.equal(remaining.rows[0].n, 0);
  });
});

test("lost-response compensation delete clears tombstone when remote list is already gone", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "lost-response-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Lost.cbz",
      fileHash: "a".repeat(64),
    });
    const blocker = await state.pool.connect();
    let blockerReleased = false;
    const releaseBlocker = async () => {
      if (blockerReleased) return;
      blockerReleased = true;
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    };
    t.after(releaseBlocker);
    await blocker.query("begin");
    await blocker.query("lock table komga_readlists in exclusive mode");
    const komga = new FakeKomga();
    const originalDelete = komga.deleteReadList.bind(komga);
    let lostResponse = true;
    komga.deleteReadList = async (id: string) => {
      if (lostResponse) {
        lostResponse = false;
        await originalDelete(id);
        throw Error("KOMGA_HTTP");
      }
      return originalDelete(id);
    };
    const syncing = syncAnnualReadingState(state, komga, series.id);
    await new Promise((resolve) => setTimeout(resolve, 180));
    await state.pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
    );
    await assert.rejects(syncing, /ANNUAL_LOCK_LOST/);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(komga.lists.length, 0);
    const tombstones = await state.pool.query(
      "select komga_id from komga_readlist_cleanup where title=$1",
      [series.id],
    );
    assert.equal(tombstones.rows.length, 1);
    await releaseBlocker();
    const fresh = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(fresh.readList?.action, "created");
    assert.equal(komga.lists.length, 1);
    const tracked = await state.pool.query(
      "select komga_id from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows.length, 1);
    assert.equal(tracked.rows[0]?.komga_id, komga.lists[0]?.id);
    const remaining = await state.pool.query(
      "select count(*)::int as n from komga_readlist_cleanup where title=$1",
      [series.id],
    );
    assert.equal(remaining.rows[0].n, 0);
    // Later syncs must not be affected by any delayed stale lock-loss cleanup.
    const followUp = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(followUp.readList?.action, "unchanged");
  });
});

test("failed bind publish releases its bind token and retry succeeds", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "token-release-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-token-release-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let failPublish = true;
      const storage = {
        async dir(parts: string[]) {
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          if (failPublish) {
            failPublish = false;
            throw Error("CONFLICT");
          }
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      await assert.rejects(
        () => bindAnnual(state, storage, { id: "token-release-annual", source: "source.cbz" }),
        /CONFLICT/,
      );
      const tokenRow = await state.pool.query(
        "select bind_token,hash,filename from book_annuals where annual_id=$1",
        ["token-release-annual"],
      );
      assert.equal(tokenRow.rows[0]?.bind_token, null);
      assert.equal(tokenRow.rows[0]?.hash, null);
      assert.equal(tokenRow.rows[0]?.filename, null);
      const retried = await bindAnnual(state, storage, {
        id: "token-release-annual",
        source: "source.cbz",
      });
      assert.ok(retried.fileHash && retried.fileName);
      assert.equal(digest(await readFile(retried.fileName)), retried.fileHash);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("transient dir failure with lock loss leaves no orphan and retry succeeds", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "dirfail-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-dirfail-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let dirThrew = false;
      let publishStartedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        publishStartedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishCalls = 0;
      const storage = {
        async dir(parts: string[]) {
          if (!dirThrew) {
            dirThrew = true;
            throw Error("EIO");
          }
          return join(dir, ...parts);
        },
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            publishStartedResolve();
            await publishGate;
          }
          return path;
        },
      };
      const blocker = await state.pool.connect();
      let released = false;
      const releaseBlocker = async () => {
        if (released) return;
        released = true;
        await blocker.query("rollback").catch(() => {});
        blocker.release();
      };
      t.after(releaseBlocker);
      const binding = bindAnnual(state, storage, { id: "dirfail-annual", source: "source.cbz" });
      await publishStarted;
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "book_annuals:" + series.id,
      ]);
      releasePublish();
      await new Promise((resolve) => setTimeout(resolve, 220));
      const destination = annualBookPath(series, {
        id: "dirfail-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      await readFile(finalPath);
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await releaseBlocker();
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await assert.rejects(() => readFile(finalPath));
      const row = await state.pool.query(
        "select hash,filename,bind_token from book_annuals where annual_id=$1",
        ["dirfail-annual"],
      );
      assert.equal(row.rows[0]?.hash, null);
      assert.equal(row.rows[0]?.filename, null);
      assert.equal(row.rows[0]?.bind_token, null);
      const retried = await bindAnnual(state, storage, {
        id: "dirfail-annual",
        source: "source.cbz",
      });
      assert.ok(retried.fileName && retried.fileHash);
      assert.equal(digest(await readFile(retried.fileName)), retried.fileHash);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("bind cleanup waits past statement_timeout and retry succeeds after lock release", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "timeout-cleanup-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-timeout-cleanup-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let publishStartedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        publishStartedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishCalls = 0;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            publishStartedResolve();
            await publishGate;
          }
          return path;
        },
      };
      const blocker = await state.pool.connect();
      let released = false;
      const releaseBlocker = async () => {
        if (released) return;
        released = true;
        await blocker.query("rollback").catch(() => {});
        blocker.release();
      };
      t.after(releaseBlocker);
      const binding = bindAnnual(state, storage, {
        id: "timeout-cleanup-annual",
        source: "source.cbz",
      });
      await publishStarted;
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "book_annuals:" + series.id,
      ]);
      releasePublish();
      await new Promise((resolve) => setTimeout(resolve, 220));
      const destination = annualBookPath(series, {
        id: "timeout-cleanup-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      await readFile(finalPath);
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname=current_database() and query ilike '%pg_advisory_lock%'",
      );
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      // Hold the series advisory lock past the pool's 15s statement_timeout;
      // cleanup must wait rather than abandon the unpublished file/token.
      await new Promise((resolve) => setTimeout(resolve, 16000));
      await releaseBlocker();
      await new Promise((resolve) => setTimeout(resolve, 400));
      await assert.rejects(() => readFile(finalPath));
      const row = await state.pool.query(
        "select hash,filename,bind_token from book_annuals where annual_id=$1",
        ["timeout-cleanup-annual"],
      );
      assert.equal(row.rows[0]?.hash, null);
      assert.equal(row.rows[0]?.filename, null);
      assert.equal(row.rows[0]?.bind_token, null);
      const retried = await bindAnnual(state, storage, {
        id: "timeout-cleanup-annual",
        source: "source.cbz",
      });
      assert.ok(retried.fileName && retried.fileHash);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("failed bind cleanup persists a locked final and retry adopts its own unpublished file", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "locked-final-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-locked-final-"));
    let locker: { release(): Promise<void> } | undefined;
    const blocker = await state.pool.connect();
    let blockerReleased = false;
    const releaseBlocker = async () => {
      if (blockerReleased) return;
      blockerReleased = true;
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    };
    t.after(async () => {
      if (locker) await locker.release();
      await releaseBlocker();
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let publishStartedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        publishStartedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishCalls = 0;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            publishStartedResolve();
            await publishGate;
          }
          return path;
        },
      };
      const binding = bindAnnual(state, storage, {
        id: "locked-final-annual",
        source: "source.cbz",
      });
      await publishStarted;
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "book_annuals:" + series.id,
      ]);
      releasePublish();
      const destination = annualBookPath(series, {
        id: "locked-final-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      for (let i = 0; i < 100 && !existsSync(finalPath); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 120));
      locker = await acquireExclusiveFileLock(
        finalPath,
        join(dir, "final-lock-marker"),
        20,
      );
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and application_name like 'mm-annual-lock-%' and pid <> pg_backend_pid()",
      );
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await releaseBlocker();
      let cleanupRow:
        | { bind_token: string | null; bind_cleanup: { artifact?: string }[] }
        | undefined;
      for (let i = 0; i < 60; i++) {
        const row = (
          await state.pool.query(
            "select bind_token,bind_cleanup from book_annuals where annual_id=$1",
            ["locked-final-annual"],
          )
        ).rows[0] as
          | { bind_token: string | null; bind_cleanup: { artifact?: string }[] }
          | undefined;
        if (row && Array.isArray(row.bind_cleanup) && row.bind_cleanup.length > 0) {
          cleanupRow = row;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(cleanupRow, "failed cleanup must persist a recoverable record");
      assert.ok(cleanupRow.bind_token, "failed cleanup must not clear the bind token");
      assert.ok(cleanupRow.bind_cleanup.some((entry) => entry.artifact === "final"));
      await assert.rejects(
        () =>
          bindAnnual(state, storage, {
            id: "locked-final-annual",
            source: "source.cbz",
          }),
        /ANNUAL_BIND_CLEANUP_PENDING/,
      );
      const pendingRow = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["locked-final-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: unknown[];
        hash: string | null;
        filename: string | null;
      };
      assert.ok(pendingRow.bind_token);
      assert.equal(pendingRow.bind_cleanup.length, 1);
      assert.equal(pendingRow.hash, null);
      assert.equal(pendingRow.filename, null);
      await locker.release();
      locker = undefined;
      const retried = await bindAnnual(state, storage, {
        id: "locked-final-annual",
        source: "source.cbz",
      });
      assert.equal(retried.fileName, finalPath);
      assert.ok(retried.fileHash);
      assert.equal(publishCalls, 1, "adoption must not publish another copy");
      const boundRow = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["locked-final-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: unknown[];
        hash: string | null;
        filename: string | null;
      };
      assert.equal(boundRow.bind_token, null);
      assert.deepEqual(boundRow.bind_cleanup, []);
      assert.equal(boundRow.hash, retried.fileHash);
      assert.equal(boundRow.filename, finalPath);
      assert.equal(digest(await readFile(finalPath)), retried.fileHash);
    } finally {
      if (locker) await locker.release();
      await releaseBlocker();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("in-place modified final with same size and mtime is never adopted with mismatched hash", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "modified-final-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-modified-final-"));
    let locker: { release(): Promise<void> } | undefined;
    const blocker = await state.pool.connect();
    let blockerReleased = false;
    const releaseBlocker = async () => {
      if (blockerReleased) return;
      blockerReleased = true;
      await blocker.query("rollback").catch(() => {});
      blocker.release();
    };
    t.after(async () => {
      if (locker) await locker.release();
      await releaseBlocker();
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let publishStartedResolve: () => void = () => {};
      const publishStarted = new Promise<void>((resolve) => {
        publishStartedResolve = resolve;
      });
      let releasePublish: () => void = () => {};
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishCalls = 0;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            publishStartedResolve();
            await publishGate;
          }
          return path;
        },
      };
      const binding = bindAnnual(state, storage, {
        id: "modified-final-annual",
        source: "source.cbz",
      });
      await publishStarted;
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "book_annuals:" + series.id,
      ]);
      releasePublish();
      const destination = annualBookPath(series, {
        id: "modified-final-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      for (let i = 0; i < 100 && !existsSync(finalPath); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 120));
      locker = await acquireExclusiveFileLock(
        finalPath,
        join(dir, "modified-final-lock-marker"),
        20,
      );
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and application_name like 'mm-annual-lock-%' and pid <> pg_backend_pid()",
      );
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await releaseBlocker();
      let cleanupRow:
        | {
            bind_token: string | null;
            bind_cleanup: { artifact?: string; hash?: string }[];
          }
        | undefined;
      for (let i = 0; i < 60; i++) {
        const row = (
          await state.pool.query(
            "select bind_token,bind_cleanup from book_annuals where annual_id=$1",
            ["modified-final-annual"],
          )
        ).rows[0] as
          | {
              bind_token: string | null;
              bind_cleanup: { artifact?: string; hash?: string }[];
            }
          | undefined;
        if (row && Array.isArray(row.bind_cleanup) && row.bind_cleanup.length > 0) {
          cleanupRow = row;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(cleanupRow, "failed cleanup must persist the locked final record");
      assert.ok(cleanupRow.bind_token);
      const finalEntry = cleanupRow.bind_cleanup.find((entry) => entry.artifact === "final");
      assert.ok(finalEntry?.hash);
      await locker.release();
      locker = undefined;
      const before = await lstat(finalPath, { bigint: true });
      const altered = Buffer.from(await readFile(finalPath));
      altered[0] = altered[0]! ^ 0xff;
      await writeFile(finalPath, altered);
      await restoreFileMtimeNs(finalPath, before.mtimeNs);
      const after = await lstat(finalPath, { bigint: true });
      assert.equal(after.ino, before.ino);
      assert.equal(after.birthtimeNs, before.birthtimeNs);
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.size, before.size);
      const modifiedDigest = digest(altered);
      assert.notEqual(modifiedDigest, finalEntry.hash);
      assert.equal(digest(await readFile(finalPath)), modifiedDigest);
      await assert.rejects(
        () =>
          bindAnnual(state, storage, {
            id: "modified-final-annual",
            source: "source.cbz",
          }),
        /ANNUAL_BIND_CLEANUP_MISMATCH/,
      );
      const row = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["modified-final-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: { artifact?: string; hash?: string }[];
        hash: string | null;
        filename: string | null;
      };
      assert.ok(row.bind_token, "mismatch must keep the bind token");
      assert.ok(
        row.bind_cleanup.some(
          (entry) => entry.artifact === "final" && entry.hash === finalEntry.hash,
        ),
        "mismatch must keep the cleanup record",
      );
      assert.equal(row.hash, null);
      assert.equal(row.filename, null);
      assert.equal(publishCalls, 1, "mismatch must not publish or commit mismatched facts");
      assert.equal(digest(await readFile(finalPath)), modifiedDigest);
    } finally {
      if (locker) await locker.release();
      await releaseBlocker();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("both locked temp and final cleanup survives temp unlink ctime change on retry", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "locked-both-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-locked-both-"));
    let tempLocker: { release(): Promise<void> } | undefined;
    let finalLocker: { release(): Promise<void> } | undefined;
    t.after(async () => {
      if (tempLocker) await tempLocker.release();
      if (finalLocker) await finalLocker.release();
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let publishCalls = 0;
      let tempPath: string | undefined;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            tempPath = path;
            tempLocker = await acquireExclusiveFileLock(
              path,
              join(dir, "both-temp-lock-marker"),
              20,
            );
          }
          return path;
        },
      };
      const destination = annualBookPath(series, {
        id: "locked-both-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      const binding = bindAnnual(state, storage, {
        id: "locked-both-annual",
        source: "source.cbz",
      });
      for (let i = 0; i < 200 && !(tempPath && existsSync(finalPath)); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(tempPath && existsSync(finalPath));
      finalLocker = await acquireExclusiveFileLock(
        finalPath,
        join(dir, "both-final-lock-marker"),
        20,
      );
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and application_name like 'mm-annual-lock-%' and pid <> pg_backend_pid()",
      );
      await assert.rejects(binding, /ANNUAL_LOCK_LOST/);
      // Let the stale callback attempt cleanup while both files are still locked.
      await new Promise((resolve) => setTimeout(resolve, 300));
      let cleanupRow:
        | { bind_token: string | null; bind_cleanup: { artifact?: string }[] }
        | undefined;
      for (let i = 0; i < 60; i++) {
        const row = (
          await state.pool.query(
            "select bind_token,bind_cleanup from book_annuals where annual_id=$1",
            ["locked-both-annual"],
          )
        ).rows[0] as
          | { bind_token: string | null; bind_cleanup: { artifact?: string }[] }
          | undefined;
        if (row && Array.isArray(row.bind_cleanup) && row.bind_cleanup.length >= 2) {
          cleanupRow = row;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(cleanupRow, "both locked artifacts must persist cleanup records");
      assert.ok(cleanupRow.bind_token, "failed cleanup must keep the bind token");
      if (tempLocker) await tempLocker.release();
      tempLocker = undefined;
      if (finalLocker) await finalLocker.release();
      finalLocker = undefined;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const retried = await bindAnnual(state, storage, {
        id: "locked-both-annual",
        source: "source.cbz",
      });
      assert.equal(retried.fileName, finalPath);
      assert.ok(retried.fileHash);
      assert.equal(publishCalls, 1, "retry must adopt the proven final without republishing");
      const row = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["locked-both-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: unknown[];
        hash: string | null;
        filename: string | null;
      };
      assert.equal(row.bind_token, null);
      assert.deepEqual(row.bind_cleanup, []);
      assert.equal(row.hash, retried.fileHash);
      assert.equal(row.filename, finalPath);
      const files = (await readdir(dirname(finalPath))).sort();
      assert.deepEqual(files, [destination.name]);
      assert.equal(digest(await readFile(finalPath)), retried.fileHash);
    } finally {
      if (tempLocker) await tempLocker.release();
      if (finalLocker) await finalLocker.release();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("locked temp unlink persists cleanup record and next sync removes the orphan temp", async (t) => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "locked-temp-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-locked-temp-"));
    let locker: { release(): Promise<void> } | undefined;
    t.after(async () => {
      if (locker) await locker.release();
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      let publishCalls = 0;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          if (++publishCalls === 1) {
            locker = await acquireExclusiveFileLock(
              path,
              join(dir, "temp-lock-marker"),
              15,
            );
          }
          return path;
        },
      };
      const bound = await bindAnnual(state, storage, {
        id: "locked-temp-annual",
        source: "source.cbz",
      });
      assert.ok(bound.fileName && bound.fileHash);
      assert.equal(publishCalls, 1);
      const folder = dirname(bound.fileName);
      const tempsBefore = (await readdir(folder)).filter((name) => name.endsWith(".tmp.cbz"));
      assert.equal(tempsBefore.length, 1);
      const pending = (
        await state.pool.query(
          "select bind_cleanup from book_annuals where annual_id=$1",
          ["locked-temp-annual"],
        )
      ).rows[0] as { bind_cleanup: { artifact?: string }[] };
      assert.ok(pending.bind_cleanup.some((entry) => entry.artifact === "temp"));
      if (locker) await locker.release();
      locker = undefined;
      // The locker's bounded sleep has expired by now even if termination is
      // delayed by Windows process teardown.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await syncAnnualReadingState(state, new FakeKomga(), series.id);
      const tempsAfter = (await readdir(folder)).filter((name) => name.endsWith(".tmp.cbz"));
      assert.deepEqual(tempsAfter, []);
      const cleaned = (
        await state.pool.query(
          "select bind_cleanup,filename,hash from book_annuals where annual_id=$1",
          ["locked-temp-annual"],
        )
      ).rows[0] as { bind_cleanup: unknown[]; filename: string | null; hash: string | null };
      assert.deepEqual(cleaned.bind_cleanup, []);
      assert.equal(cleaned.filename, bound.fileName);
      assert.equal(cleaned.hash, bound.fileHash);
      assert.equal(digest(await readFile(bound.fileName)), bound.fileHash);
    } finally {
      if (locker) await locker.release();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("failed bind preserves pre-existing destination file when dir cannot prove absence", async () => {
  for (const variant of ["missing-dir", "throwing-dir", "enoent-dir"] as const) {
    await withSchema(async (state) => {
      await seedSeries(state);
      const annualId = "preexisting-" + variant;
      await createAnnual(state, {
        id: annualId,
        parentTitle: series.id,
        annualNumber: 1,
        year: 2019,
        afterIssue: 12,
        orderRank: 1,
        source: "guide",
      });
      const dir = await mkdtemp(join(tmpdir(), "mm-annual-preexisting-"));
      try {
        const downloads = join(dir, "Downloads", "Complete");
        await mkdir(downloads, { recursive: true });
        const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
        await writeFile(join(downloads, "source.cbz"), sourceBytes);
        const destination = annualBookPath(series, {
          id: annualId,
          annualNumber: 1,
          year: 2019,
          sortKey: 12.5,
        });
        const userBytes = await repackAnnualBook(
          sourceBytes,
          series,
          { id: annualId, annualNumber: 1, year: 2019, sortKey: 12.5 },
          {},
        );
        const targetDir = join(dir, ...destination.parts);
        await mkdir(targetDir, { recursive: true });
        const targetPath = join(targetDir, destination.name);
        await writeFile(targetPath, userBytes);
        let startedResolve: () => void = () => {};
        const publishStarted = new Promise<void>((resolve) => {
          startedResolve = resolve;
        });
        let releasePublish: () => void = () => {};
        const publishGate = new Promise<void>((resolve) => {
          releasePublish = resolve;
        });
        const storage = {
          ...(variant === "throwing-dir"
            ? {
                async dir() {
                  throw Error("EIO");
                },
              }
            : variant === "enoent-dir"
              ? {
                  async dir() {
                    throw Object.assign(Error("ENOENT: missing dir"), { code: "ENOENT" });
                  },
                }
              : {}),
          async intake(name: string) {
            const path = join(downloads, name);
            return { path, bytes: (await readFile(path)).length };
          },
          async publish(parts: string[], name: string, bytes: Buffer) {
            startedResolve();
            await publishGate;
            const folder = join(dir, ...parts);
            await mkdir(folder, { recursive: true });
            const path = join(folder, name);
            await writeFile(path, bytes);
            return path;
          },
        };
        const binding = bindAnnual(state, storage, { id: annualId, source: "source.cbz" });
        await publishStarted;
        await setAnnualState(state, annualId, "cancelled");
        releasePublish();
        await assert.rejects(binding, /ANNUAL_NOT_ACTIVE/);
        assert.deepEqual(
          await readFile(targetPath),
          userBytes,
          "pre-existing user file must not be deleted when dir proof is unavailable",
        );
        const row = (await listAnnuals(state, series.id)).find((entry) => entry.id === annualId);
        assert.equal(row?.fileHash, null);
        assert.equal(row?.fileName, null);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("cancelled reserved siblings block rank collisions and inconsistent null-rank reactivation", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "rank-a",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
      fileName: "Rank A.cbz",
      fileHash: "a".repeat(64),
    });
    await createAnnual(state, {
      id: "rank-b",
      parentTitle: series.id,
      annualNumber: 2,
      year: 2019,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
      fileName: "Rank B.cbz",
      fileHash: "b".repeat(64),
    });
    await setAnnualState(state, "rank-b", "cancelled");
    await assert.rejects(
      () => placeAnnual(state, "rank-a", { afterIssue: 12 }, { orderRank: 2 }),
      /ANNUAL_AMBIGUOUS_PLACEMENT/,
    );
    const revivedB = await setAnnualState(state, "rank-b", "active");
    assert.equal(revivedB.sortKey, 12.75);
    const resolved = await resolveSeriesOrder(state, series.id);
    assert.deepEqual(
      resolved.annuals.map((slot) => slot.id),
      ["rank-a", "rank-b"],
    );

    // Null-rank reactivation must not contradict explicit rank ordering.
    const second: Title = {
      id: "test-null-rank-order",
      name: "Null Rank Order",
      year: 2018,
      kind: "comic",
      aliases: [],
    };
    await seedSeries(state, second, [12, 13]);
    await createAnnual(state, {
      id: "nr-a",
      parentTitle: second.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 2,
      source: "guide",
      fileName: "nr-a.cbz",
      fileHash: "c".repeat(64),
    });
    const nrB = await createAnnual(state, {
      id: "nr-b",
      parentTitle: second.id,
      annualNumber: 2,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "nr-b.cbz",
      fileHash: "d".repeat(64),
    });
    assert.equal(nrB.sortKey, 12.25);
    await setAnnualState(state, "nr-b", "cancelled");
    const nrC = await createAnnual(state, {
      id: "nr-c",
      parentTitle: second.id,
      annualNumber: 3,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
      fileName: "nr-c.cbz",
      fileHash: "e".repeat(64),
    });
    assert.equal(nrC.sortKey, 12.125);
    await assert.rejects(
      () => setAnnualState(state, "nr-b", "active"),
      /ANNUAL_AMBIGUOUS_PLACEMENT/,
    );
    assert.equal(
      (await listAnnuals(state, second.id)).find((entry) => entry.id === "nr-b")?.state,
      "cancelled",
    );
  });
});

test("unplaced annual with file facts can be placed once, then placement is immutable", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    const unplaced = await createAnnual(state, {
      id: "unplaced-with-facts",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      source: "guide",
      fileName: "Unplaced.cbz",
      fileHash: "a".repeat(64),
    });
    assert.equal(unplaced.sortKey, null);
    const placed = await placeAnnual(state, "unplaced-with-facts", { afterIssue: 12 });
    assert.equal(placed.sortKey, 12.5);
    await assert.rejects(
      () => placeAnnual(state, "unplaced-with-facts", { afterIssue: 13 }),
      /ANNUAL_PLACEMENT_IMMUTABLE/,
    );
  });
});

test("cancelling the sole annual with no issue books deletes the remote read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "sole-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Sole.cbz",
      fileHash: "a".repeat(64),
    });
    const komga = new FakeKomga();
    const created = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(created.readList?.action, "created");
    assert.deepEqual(created.readList?.bookIds, ["book:Sole.cbz"]);
    await setAnnualState(state, "sole-annual", "cancelled");
    const cleaned = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(cleaned.readList?.action, "deleted");
    assert.deepEqual(cleaned.readList?.bookIds, []);
    assert.deepEqual(komga.deleteCalls, ["rl-1"]);
    assert.equal(komga.lists.length, 0);
    assert.equal(komga.updateCalls.length, 0);
    const tracked = await state.pool.query(
      "select count(*)::int as n from komga_readlists where title=$1",
      [series.id],
    );
    assert.equal(tracked.rows[0].n, 0);
    const repeated = await syncAnnualReadingState(state, komga, series.id);
    assert.equal(repeated.readList, undefined);
    assert.equal(komga.deleteCalls.length, 1);
  });
});

test("annual file, name and edition validation rejects collisions, traversal and unsafe names", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz')",
      [series.id],
    );
    await assert.rejects(
      () =>
        createAnnual(state, {
          id: "asset-name-collision",
          parentTitle: series.id,
          annualNumber: 1,
          year: 2019,
          afterIssue: 12,
          source: "guide",
          fileName: "12.cbz",
        }),
      /ANNUAL_DUPLICATE_FILE/,
    );
    for (const fileName of [
      "x".repeat(261),
      123 as unknown as string,
      "../../escape.cbz",
      "C:\\evil.cbz",
      "bad\nname.cbz",
      "evil.",
      "CON.cbz",
    ]) {
      await assert.rejects(
        () =>
          createAnnual(state, {
            id: "bad-name",
            parentTitle: series.id,
            annualNumber: 1,
            year: 2019,
            afterIssue: 12,
            source: "guide",
            fileName,
          }),
        /ANNUAL_INVALID/,
        String(fileName),
      );
    }
    for (const editionId of ["e".repeat(121), 123 as unknown as string]) {
      await assert.rejects(
        () =>
          createAnnual(state, {
            id: "bad-edition",
            parentTitle: series.id,
            annualNumber: 1,
            year: 2019,
            afterIssue: 12,
            source: "guide",
            editionId,
          }),
        /ANNUAL_INVALID/,
      );
    }

    const longTitle: Title = {
      id: "test-annual-long-name",
      name: "N".repeat(216) + "😀",
      year: 2018,
      kind: "comic",
      aliases: [],
    };
    await state.tx(async (db) => {
      await state.put(db, longTitle);
      await db.query(
        "insert into editions(title,id,format,language,quality,first_unit,last_unit,released) values($1,'long-12','issue','en',90,12,12,'2019-01-01')",
        [longTitle.id],
      );
      await db.query("insert into reading_order(title,unit,edition) values($1,12,'long-12')", [
        longTitle.id,
      ]);
    });
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz')",
      [longTitle.id],
    );
    await createAnnual(state, {
      id: "long-annual",
      parentTitle: longTitle.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "d".repeat(64),
    });
    const komga = new FakeKomga();
    const first = await syncAnnualReadingState(state, komga, longTitle.id);
    assert.equal(first.readList?.action, "created");
    assert.ok((first.readList?.name.length ?? 0) <= 240);
    assert.ok((komga.createCalls[0]?.name.length ?? 0) <= 240);
    assert.doesNotMatch(
      first.readList?.name ?? "",
      /[\uD800-\uDFFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    const tracked = await state.pool.query(
      "select count(*)::int as n from komga_readlists where title=$1",
      [longTitle.id],
    );
    assert.equal(tracked.rows[0].n, 1);
    const second = await syncAnnualReadingState(state, komga, longTitle.id);
    assert.equal(second.readList?.action, "unchanged");
    assert.equal(komga.createCalls.length, 1);
  });
});

test("end-to-end bind publishes managed annual CBZ then worker sync patches Komga metadata and read list", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "bound-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      required: true,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceName = "annual-source.cbz";
      const sourceBytes = await generateBook(
        { ...series, id: "demo", generated: true },
        1,
      );
      await writeFile(join(downloads, sourceName), sourceBytes);
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      const komga = new FakeScanKomga();
      const bound = await bindAnnual(
        state,
        storage,
        { id: "bound-annual", source: sourceName },
        { komga },
      );
      assert.ok(bound.fileName);
      assert.deepEqual(komga.scanCalls, [
        { filename: bound.fileName, collection: "Comics" },
      ]);
      assert.equal(komga.lists.length, 1);
      assert.equal(komga.metadataPatches.length, 1);
      assert.ok(bound.fileHash);
      assert.equal(bound.fileHash, digest(await readFile(bound.fileName)));
      assert.equal(bound.fileName, join(dir, ...annualBookPath(series, { ...bound, sortKey: 12.5 }).parts, annualBookPath(series, { ...bound, sortKey: 12.5 }).name));
      const publishedBytes = await readFile(bound.fileName);
      const archive = unzipSync(publishedBytes);
      const infoXml = strFromU8(archive["ComicInfo.xml"] as Uint8Array);
      const info = parseAnnualComicInfo(infoXml);
      assert.equal(info.parentSeries, series.name);
      assert.equal(info.number, 12.5);
      assert.equal(info.title, "Annual #1");
      assert.equal(info.seriesGroup, "The Amazing Spider-Man (2018)");
      const inspected = await inspectBook(publishedBytes);
      assert.equal(inspected.info.Number, 12.5);
      assert.equal(inspected.pages, 3);

      const annualBookId = "book:" + bound.fileName;
      assert.deepEqual(komga.lists[0]?.bookIds, [
        "book:12.cbz",
        annualBookId,
        "book:13.cbz",
      ]);
      assert.deepEqual(komga.metadataPatches, [
        {
          bookId: annualBookId,
          patch: { title: "Annual #1", numberSort: 12.5, numberSortLock: true },
        },
      ]);
      const repeated = await syncAnnualReadingState(state, komga, series.id);
      assert.equal(repeated.readList?.action, "unchanged");
      assert.equal(komga.scanCalls.length, 1);
      assert.equal(komga.metadataPatches.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("transient Komga annual sync failure persists retry state and reconciles once without duplicate lists", async () => {
  await withSchema(async (state, reopen) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "retry-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      required: true,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "e".repeat(64),
    });
    const started = new Date();
    const komga = new FakeKomga();
    komga.listReadListFailures = 1;
    await assert.rejects(
      () => syncAnnualReadingState(state, komga, series.id, { now: started }),
      /KOMGA_HTTP/,
    );
    assert.equal(komga.createCalls.length, 0);
    assert.equal(komga.lists.length, 0);
    const marker = await annualSyncRetryState(state, series.id);
    assert.equal(marker?.attempts, 1);
    assert.equal(marker?.error, "KOMGA_HTTP");
    assert.ok(Date.parse(marker?.nextAt ?? "") > started.getTime());

    // Durable across a fresh State/connection and not due before backoff expires.
    const reopened = await reopen();
    const persisted = await annualSyncRetryState(reopened, series.id);
    assert.equal(persisted?.attempts, 1);
    const early = await reconcileAnnualSyncRetries(reopened, komga, {
      now: new Date(started.getTime() + 1000),
    });
    assert.equal(early.attempted, 0);
    assert.equal(early.skipped, 1);
    assert.equal(komga.createCalls.length, 0);

    // Retry after the backoff succeeds, creates exactly one list and clears state.
    const due = new Date(Date.parse(persisted?.nextAt ?? "") + 1000);
    const retried = await reconcileAnnualSyncRetries(reopened, komga, { now: due });
    assert.equal(retried.attempted, 1);
    assert.equal(retried.succeeded, 1);
    assert.equal(retried.failed, 0);
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.lists.length, 1);
    assert.deepEqual(komga.lists[0]?.bookIds, [
      "book:12.cbz",
      "book:Annual 1.cbz",
      "book:13.cbz",
    ]);
    assert.equal(await annualSyncRetryState(reopened, series.id), undefined);
    assert.equal(
      (await reopened.pool.query("select count(*)::int as n from komga_readlists where title=$1", [
        series.id,
      ])).rows[0].n,
      1,
    );

    // Later reconciliation ticks are no-ops and never duplicate the remote list.
    const later = await reconcileAnnualSyncRetries(reopened, komga, {
      now: new Date(due.getTime() + 3600000),
    });
    assert.equal(later.examined, 0);
    assert.equal(later.attempted, 0);
    assert.equal(komga.createCalls.length, 1);
    assert.equal(komga.lists.length, 1);
    assert.equal(komga.updateCalls.length, 0);
  });
});

test("annual sync retries are bounded by maximum attempts with capped backoff", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "bounded-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      required: true,
      source: "guide",
      fileName: "Annual 1.cbz",
      fileHash: "f".repeat(64),
    });
    assert.ok(annualSyncRetryDelayMs(1) < annualSyncRetryDelayMs(2));
    assert.ok(annualSyncRetryDelayMs(2) < annualSyncRetryDelayMs(3));
    assert.equal(annualSyncRetryDelayMs(50), annualSyncRetryDelayMs(ANNUAL_SYNC_MAX_ATTEMPTS));
    const komga = new FakeKomga();
    komga.listReadListFailures = 100;
    let now = new Date();
    await assert.rejects(
      () => syncAnnualReadingState(state, komga, series.id, { now }),
      /KOMGA_HTTP/,
    );
    for (let attempt = 2; attempt <= ANNUAL_SYNC_MAX_ATTEMPTS; attempt++) {
      const marker = await annualSyncRetryState(state, series.id);
      assert.equal(marker?.attempts, attempt - 1);
      now = new Date(Date.parse(marker?.nextAt ?? "") + 1000);
      const result = await reconcileAnnualSyncRetries(state, komga, { now });
      assert.equal(result.failed, 1);
      assert.equal(
        result.exhausted,
        attempt === ANNUAL_SYNC_MAX_ATTEMPTS ? 1 : 0,
      );
    }
    const exhausted = await annualSyncRetryState(state, series.id);
    assert.equal(exhausted?.attempts, ANNUAL_SYNC_MAX_ATTEMPTS);
    assert.equal(exhausted?.nextAt, null);
    const stopped = await reconcileAnnualSyncRetries(state, komga, {
      now: new Date(now.getTime() + 86400000),
    });
    assert.equal(stopped.attempted, 0);
    assert.equal(stopped.exhausted, 1);
    assert.equal(komga.createCalls.length, 0);
    assert.equal(komga.lists.length, 0);
  });
});

test("bind stores a custom label and Komga sync uses it consistently", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "label-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-label-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "label-source.cbz"), sourceBytes);
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      const komga = new FakeScanKomga();
      const bound = await bindAnnual(
        state,
        storage,
        { id: "label-annual", source: "label-source.cbz", label: "Annual #1 (2019)" },
        { komga },
      );
      assert.equal(bound.label, "Annual #1 (2019)");
      assert.ok(bound.fileName);
      const archive = unzipSync(await readFile(bound.fileName));
      const info = parseAnnualComicInfo(strFromU8(archive["ComicInfo.xml"] as Uint8Array));
      assert.equal(info.title, "Annual #1 (2019)");
      assert.equal(info.label, "Annual #1 (2019)");
      assert.equal(komga.metadataPatches[0]?.patch.title, "Annual #1 (2019)");
      const rows = await readingList(state, series.id);
      const annualRow = rows.find((row) => row.id === "label-annual");
      assert.equal(annualRow?.label, "Annual #1 (2019)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("Requests complete-run following surfaces planned required annuals", async () => {
  await withSchema(async (state) => {
    const finished: Title = {
      ...series,
      units: [11, 12, 13],
      released: 3,
      finished: true,
    };
    await seedSeries(state, finished);
    await createAnnual(state, {
      id: "request-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      required: true,
      source: "guide",
    });
    const requestId = crypto.randomUUID();
    await state.pool.query(
      "insert into requests(id,actor,title,season,units) values($1,'local',$2,1,$3::int[])",
      [requestId, series.id, [11, 12, 13]],
    );
    const requests = new Requests(state, undefined, undefined, {
      suggest: async () => null,
    });
    const reply = await requests.handle("local", crypto.randomUUID(), "/follow " + requestId + " complete");
    assert.match(reply.text, /Required annuals: Annual #1\./);
  });
});

test("hard-killed bind recovers persisted intent and adopts its unpublished final", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await createAnnual(state, {
      id: "bind-crash-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      orderRank: 1,
      source: "guide",
    });
    const schema = (await state.pool.query("select current_schema() as schema")).rows[0]
      .schema as string;
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-bind-crash-"));
    try {
      const downloads = join(dir, "Downloads", "Complete");
      await mkdir(downloads, { recursive: true });
      const sourceBytes = await generateBook({ ...series, id: "demo", generated: true }, 1);
      await writeFile(join(downloads, "source.cbz"), sourceBytes);
      await state.pool.query(
        "create function pause_final_update() returns trigger language plpgsql as $$ begin perform pg_sleep(30); return NEW; end $$",
      );
      await state.pool.query(
        "create trigger pause_final_update_trg before update on book_annuals for each row when (new.hash is not null and old.hash is null) execute function pause_final_update()",
      );
      const destination = annualBookPath(series, {
        id: "bind-crash-annual",
        annualNumber: 1,
        year: 2019,
        sortKey: 12.5,
      });
      const finalPath = join(dir, ...destination.parts, destination.name);
      const childScript = `
        const fs = require("node:fs/promises");
        const path = require("node:path");
        const { State } = require("./dist/packages/core/state.js");
        const { bindAnnual } = require("./dist/packages/core/annuals.js");
        (async () => {
          const state = new State(process.env.SCHEMA);
          const dir = process.env.DIR;
          const downloads = path.join(dir, "Downloads", "Complete");
          const storage = {
            async intake(name) { const p = path.join(downloads, name); return { path: p, bytes: (await fs.stat(p)).size }; },
            async publish(parts, name, bytes) { const folder = path.join(dir, ...parts); await fs.mkdir(folder, { recursive: true }); const p = path.join(folder, name); await fs.writeFile(p, bytes); return p; }
          };
          try { await bindAnnual(state, storage, { id: process.env.ANNUAL, source: "source.cbz" }); }
          catch (error) { console.error(error && error.message); process.exitCode = 1; }
          finally { await state.close().catch(() => {}); }
        })();
      `;
      const child = spawn(
        process.execPath,
        ["--import=./scripts/readiness-isolation.cjs", "-e", childScript],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            SCHEMA: schema,
            DIR: dir,
            ANNUAL: "bind-crash-annual",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let childErr = "";
      child.stderr.on("data", (chunk) => (childErr += String(chunk)));
      for (let i = 0; i < 300 && !existsSync(finalPath); i++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(existsSync(finalPath), childErr);
      for (let i = 0; i < 200; i++) {
        const files = await readdir(dirname(finalPath));
        if (files.length === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (child.exitCode === null) child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await state.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and application_name like 'mm-annual-op-%' and pid <> pg_backend_pid()",
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const crashed = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["bind-crash-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: { artifact?: string }[];
        hash: string | null;
        filename: string | null;
      };
      assert.ok(crashed.bind_token);
      assert.ok(crashed.bind_cleanup.some((entry) => entry.artifact === "final"));
      assert.equal(crashed.hash, null);
      assert.equal(crashed.filename, null);
      assert.ok(existsSync(finalPath));
      await state.pool.query("drop trigger pause_final_update_trg on book_annuals");
      let publishCalls = 0;
      const storage = {
        async intake(name: string) {
          const path = join(downloads, name);
          return { path, bytes: (await readFile(path)).length };
        },
        async publish(parts: string[], name: string, bytes: Buffer) {
          publishCalls++;
          const folder = join(dir, ...parts);
          await mkdir(folder, { recursive: true });
          const path = join(folder, name);
          await writeFile(path, bytes);
          return path;
        },
      };
      const recovered = await bindAnnual(state, storage, {
        id: "bind-crash-annual",
        source: "source.cbz",
      });
      assert.equal(recovered.fileName, finalPath);
      assert.ok(recovered.fileHash);
      assert.equal(publishCalls, 0, "recovered bind must adopt without publishing another copy");
      assert.equal(digest(await readFile(finalPath)), recovered.fileHash);
      const row = (
        await state.pool.query(
          "select bind_token,bind_cleanup,hash,filename from book_annuals where annual_id=$1",
          ["bind-crash-annual"],
        )
      ).rows[0] as {
        bind_token: string | null;
        bind_cleanup: unknown[];
        hash: string | null;
        filename: string | null;
      };
      assert.equal(row.bind_token, null);
      assert.deepEqual(row.bind_cleanup, []);
      assert.equal(row.hash, recovered.fileHash);
      assert.equal(row.filename, finalPath);
    } finally {
      await state.pool
        .query("drop trigger if exists pause_final_update_trg on book_annuals")
        .catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("hard-killed sync recovers a pending managed Komga read-list create without conflict", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "sync-crash-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "A.cbz",
      fileHash: "a".repeat(64),
    });
    const schema = (await state.pool.query("select current_schema() as schema")).rows[0]
      .schema as string;
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-sync-crash-"));
    const store = join(dir, "remote-lists.json");
    const blocker = await state.pool.connect();
    blocker.on("error", () => undefined);
    try {
      await blocker.query("begin");
      await blocker.query("lock table komga_readlists in exclusive mode");
      const childScript = `
        const fs = require("node:fs");
        const { State } = require("./dist/packages/core/state.js");
        const { syncAnnualReadingState } = require("./dist/packages/core/annuals.js");
        const store = process.env.REMOTE_STORE;
        const load = () => (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : []);
        const save = (lists) => fs.writeFileSync(store, JSON.stringify(lists));
        class FileKomga {
          async libraryId(collection) { return "lib-" + collection.toLowerCase(); }
          async resolveBookIds(_collection, names) { return new Map(names.map((name) => [name, "book:" + name])); }
          async updateBookMetadata() {}
          async listReadLists() { return load(); }
          async createReadList(input) { const lists = load(); const id = "rl-" + (lists.length + 1); lists.push({ id, name: input.name, ordered: input.ordered, bookIds: [...input.bookIds] }); save(lists); return { id }; }
          async updateReadList(id, input) { const lists = load(); const found = lists.find((entry) => entry.id === id); if (found) { found.ordered = input.ordered; found.bookIds = [...input.bookIds]; save(lists); } }
          async deleteReadList(id) { const lists = load(); const index = lists.findIndex((entry) => entry.id === id); if (index >= 0) { lists.splice(index, 1); save(lists); } }
        }
        (async () => {
          const state = new State(process.env.SCHEMA);
          try { await syncAnnualReadingState(state, new FileKomga(), process.env.SERIES); }
          catch (error) { console.error(error && error.message); process.exitCode = 1; }
          finally { await state.close().catch(() => {}); }
        })();
      `;
      const child = spawn(
        process.execPath,
        ["--import=./scripts/readiness-isolation.cjs", "-e", childScript],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            SCHEMA: schema,
            SERIES: series.id,
            REMOTE_STORE: store,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let childErr = "";
      child.stderr.on("data", (chunk) => (childErr += String(chunk)));
      for (let i = 0; i < 200; i++) {
        if (existsSync(store)) {
          try {
            if (JSON.parse(await readFile(store, "utf8")).length > 0) break;
          } catch {
            // Store may be mid-write.
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(existsSync(store), childErr);
      assert.equal(JSON.parse(await readFile(store, "utf8")).length, 1);
      if (child.exitCode === null) child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await blocker.query("rollback");
      blocker.release();
      const pendingAfterCrash = (
        await state.pool.query(
          "select book_ids from komga_readlist_create where title=$1 and season=1",
          [series.id],
        )
      ).rows;
      assert.equal(pendingAfterCrash.length, 1);
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int as n from komga_readlists where title=$1",
            [series.id],
          )
        ).rows[0].n,
        0,
      );
      const loadStore = async () =>
        existsSync(store) ? (JSON.parse(await readFile(store, "utf8")) as unknown[]) : [];
      const saveStore = async (lists: unknown[]) =>
        writeFile(store, JSON.stringify(lists));
      const komga = {
        async libraryId(collection: string) {
          return "lib-" + collection.toLowerCase();
        },
        async resolveBookIds(_collection: string, names: string[]) {
          return new Map(names.map((name) => [name, "book:" + name]));
        },
        async updateBookMetadata() {},
        async listReadLists() {
          return (await loadStore()) as {
            id: string;
            name: string;
            ordered?: boolean;
            bookIds?: string[];
          }[];
        },
        async createReadList(input: { name: string; ordered: boolean; bookIds: string[] }) {
          const lists = (await loadStore()) as Record<string, unknown>[];
          const id = "rl-" + (lists.length + 1);
          lists.push({ id, name: input.name, ordered: input.ordered, bookIds: [...input.bookIds] });
          await saveStore(lists);
          return { id };
        },
        async updateReadList(
          id: string,
          input: { ordered: boolean; bookIds: string[] },
        ) {
          const lists = (await loadStore()) as Record<string, unknown>[];
          const found = lists.find((entry) => entry.id === id);
          if (found) {
            found.ordered = input.ordered;
            found.bookIds = [...input.bookIds];
            await saveStore(lists);
          }
        },
        async deleteReadList(id: string) {
          const lists = (await loadStore()) as Record<string, unknown>[];
          const index = lists.findIndex((entry) => entry.id === id);
          if (index < 0) throw Error("KOMGA_HTTP");
          lists.splice(index, 1);
          await saveStore(lists);
        },
      };
      const fresh = await syncAnnualReadingState(state, komga, series.id);
      assert.equal(fresh.readList?.action, "created");
      const second = await syncAnnualReadingState(state, komga, series.id);
      assert.equal(second.readList?.action, "unchanged");
      assert.equal((await loadStore()).length, 1);
      const tracked = (
        await state.pool.query("select komga_id from komga_readlists where title=$1", [
          series.id,
        ])
      ).rows;
      assert.equal(tracked.length, 1);
      assert.equal(tracked[0]?.komga_id, "rl-1");
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int as n from komga_readlist_create where title=$1",
            [series.id],
          )
        ).rows[0].n,
        0,
      );
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      try {
        blocker.release();
      } catch {
        // Already released.
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("hard-killed pending recovery persists updated order before remote update", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
    await state.pool.query(
      "insert into assets(title,season,unit,state,filename) values($1,1,12,'available','12.cbz'),($1,1,13,'available','13.cbz')",
      [series.id],
    );
    await createAnnual(state, {
      id: "update-crash-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
      fileName: "A.cbz",
      fileHash: "a".repeat(64),
    });
    const schema = (await state.pool.query("select current_schema() as schema")).rows[0]
      .schema as string;
    const dir = await mkdtemp(join(tmpdir(), "mm-annual-update-crash-"));
    const store = join(dir, "remote-lists.json");
    let blocker: PoolClient | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let stopChild: () => Promise<void> = async () => {};
    const releaseBlocker = async () => {
      if (!blocker) return;
      await blocker.query("rollback").catch(() => undefined);
      try {
        blocker.release();
      } catch {
        // Already released.
      }
      blocker = undefined;
    };
    try {
      const childScript = `
        const fs = require("node:fs");
        const { State } = require("./dist/packages/core/state.js");
        const { syncAnnualReadingState } = require("./dist/packages/core/annuals.js");
        const store = process.env.REMOTE_STORE;
        const load = () => (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : []);
        const save = (lists) => fs.writeFileSync(store, JSON.stringify(lists));
        class FileKomga {
          async libraryId(collection) { return "lib-" + collection.toLowerCase(); }
          async resolveBookIds(_collection, names) { return new Map(names.map((name) => [name, "book:" + name])); }
          async updateBookMetadata() {}
          async listReadLists() { return load(); }
          async createReadList(input) { const lists = load(); const id = "rl-" + (lists.length + 1); lists.push({ id, name: input.name, ordered: input.ordered, bookIds: [...input.bookIds] }); save(lists); return { id }; }
          async updateReadList(id, input) { const lists = load(); const found = lists.find((entry) => entry.id === id); if (found) { found.ordered = input.ordered; found.bookIds = [...input.bookIds]; save(lists); } }
          async deleteReadList(id) { const lists = load(); const index = lists.findIndex((entry) => entry.id === id); if (index >= 0) { lists.splice(index, 1); save(lists); } }
        }
        (async () => {
          const state = new State(process.env.SCHEMA);
          try { await syncAnnualReadingState(state, new FileKomga(), process.env.SERIES); }
          catch (error) { console.error(error && error.message); process.exitCode = 1; }
          finally { await state.close().catch(() => {}); }
        })();
      `;
      const startChild = () =>
        spawn(
          process.execPath,
          ["--import=./scripts/readiness-isolation.cjs", "-e", childScript],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              SCHEMA: schema,
              SERIES: series.id,
              REMOTE_STORE: store,
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        );
      stopChild = async () => {
        if (!child) return;
        if (child.exitCode === null) child.kill();
        await new Promise<void>((resolve) => {
          if (child!.exitCode !== null) resolve();
          else child!.once("exit", () => resolve());
        });
        child = undefined;
      };
      const lockTrackedTable = async () => {
        blocker = await state.pool.connect();
        blocker.on("error", () => undefined);
        await blocker.query("begin");
        await blocker.query("lock table komga_readlists in exclusive mode");
      };
      const remoteLists = async () =>
        (existsSync(store)
          ? (JSON.parse(await readFile(store, "utf8")) as {
              id: string;
              name: string;
              ordered?: boolean;
              bookIds?: string[];
            }[])
          : []);
      // Stage 1: crash after createReadList while tracking is blocked.
      await lockTrackedTable();
      child = startChild();
      for (let i = 0; i < 200; i++) {
        if ((await remoteLists()).length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal((await remoteLists()).length, 1);
      await stopChild();
      await releaseBlocker();
      const firstRemote = await remoteLists();
      assert.equal(firstRemote[0]?.bookIds?.length, 3);
      assert.equal(
        JSON.parse(
          JSON.stringify(
            (
              await state.pool.query(
                "select book_ids from komga_readlist_create where title=$1 and season=1",
                [series.id],
              )
            ).rows[0]?.book_ids,
          ),
        ).length,
        3,
      );
      // O = E plus issue 11, so recovery must update the remote list.
      await state.pool.query(
        "insert into assets(title,season,unit,state,filename) values($1,1,11,'available','11.cbz')",
        [series.id],
      );
      // Stage 2: recovery updates pending intent + remote list, then crashes
      // while the tracking insert remains blocked.
      await lockTrackedTable();
      child = startChild();
      for (let i = 0; i < 240; i++) {
        const current = await remoteLists();
        if (current[0]?.bookIds?.length === 4) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal((await remoteLists())[0]?.bookIds?.length, 4);
      await stopChild();
      await releaseBlocker();
      const updatedRemote = await remoteLists();
      const pendingAfterCrash = (
        await state.pool.query(
          "select book_ids from komga_readlist_create where title=$1 and season=1",
          [series.id],
        )
      ).rows[0] as { book_ids: string[] } | undefined;
      assert.ok(pendingAfterCrash);
      assert.deepEqual(pendingAfterCrash.book_ids, updatedRemote[0]?.bookIds);
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int as n from komga_readlists where title=$1",
            [series.id],
          )
        ).rows[0].n,
        0,
      );
      // Stage 3: fresh sync adopts the matching pending list without mutating
      // the remote server again.
      const readOnlyKomga = {
        async libraryId(collection: string) {
          return "lib-" + collection.toLowerCase();
        },
        async resolveBookIds(_collection: string, names: string[]) {
          return new Map(names.map((name) => [name, "book:" + name]));
        },
        async updateBookMetadata() {},
        async listReadLists() {
          return remoteLists();
        },
        async createReadList() {
          throw Error("UNEXPECTED_CREATE");
        },
        async updateReadList() {
          throw Error("UNEXPECTED_UPDATE");
        },
        async deleteReadList() {
          throw Error("UNEXPECTED_DELETE");
        },
      };
      const fresh = await syncAnnualReadingState(state, readOnlyKomga, series.id);
      assert.equal(fresh.readList?.action, "created");
      assert.deepEqual(fresh.readList?.bookIds, updatedRemote[0]?.bookIds);
      const second = await syncAnnualReadingState(state, readOnlyKomga, series.id);
      assert.equal(second.readList?.action, "unchanged");
      assert.equal((await remoteLists()).length, 1);
      assert.equal(
        (
          await state.pool.query("select komga_id from komga_readlists where title=$1", [
            series.id,
          ])
        ).rows[0]?.komga_id,
        "rl-1",
      );
      assert.equal(
        (
          await state.pool.query(
            "select count(*)::int as n from komga_readlist_create where title=$1",
            [series.id],
          )
        ).rows[0].n,
        0,
      );
    } finally {
      await stopChild();
      await releaseBlocker();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("migration 0133 upgrades additively through 0134 and 0135 with FKs, defaults and preserved state", async () => {
  assert.equal(
    (globalThis as { __READINESS_ISOLATION_ACTIVE__?: boolean }).__READINESS_ISOLATION_ACTIVE__,
    true,
  );
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 20000 && ![15432, 16379].includes(port));
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.pool.query("create table migrations(name text primary key, hash text not null)");
    const files = (await readdir("migrations"))
      .filter((file) => file.endsWith(".sql") && file <= "0133_request_messages.sql")
      .sort();
    assert.ok(files.includes("0133_request_messages.sql"));
    for (const file of files) {
      const sql = await readFile("migrations/" + file, "utf8");
      await state.pool.query(sql);
      await state.pool.query("insert into migrations values($1,$2)", [
        file,
        digest(sql.replaceAll("\r\n", "\n")),
      ]);
    }
    assert.equal(
      (
        await state.pool.query(
          "select 1 from information_schema.tables where table_schema=$1 and table_name='book_annuals'",
          [schema],
        )
      ).rowCount,
      0,
      "book_annuals must not exist before the new migration",
    );
    await seedSeries(state);
    await state.pool.query(
      "insert into progress(actor,title,season,unit,position,completed) values('local',$1,1,12,7,false)",
      [series.id],
    );

    await state.migrate();
    const ledger = (
      await state.pool.query("select name,hash from migrations where name='0134_annual_reading_order.sql'")
    ).rows[0];
    assert.ok(ledger);
    assert.equal(
      ledger.hash,
      digest((await readFile("migrations/0134_annual_reading_order.sql", "utf8")).replaceAll("\r\n", "\n")),
    );
    const ledger135 = (
      await state.pool.query(
        "select name,hash from migrations where name='0135_annual_bind_cleanup.sql'",
      )
    ).rows[0];
    const cleanupSql = await readFile("migrations/0135_annual_bind_cleanup.sql", "utf8");
    assert.ok(ledger135);
    assert.equal(ledger135.hash, digest(cleanupSql.replaceAll("\r\n", "\n")));
    // The additive 0135 DDL is safe to re-run directly.
    await state.pool.query(cleanupSql);
    await state.pool.query(cleanupSql);
    const ledger136 = (
      await state.pool.query(
        "select name,hash from migrations where name='0136_annual_readlist_create_recovery.sql'",
      )
    ).rows[0];
    const recoverySql = await readFile(
      "migrations/0136_annual_readlist_create_recovery.sql",
      "utf8",
    );
    assert.ok(ledger136);
    assert.equal(ledger136.hash, digest(recoverySql.replaceAll("\r\n", "\n")));
    await state.pool.query(recoverySql);
    await state.pool.query(recoverySql);
    const ledger137 = (
      await state.pool.query(
        "select name,hash from migrations where name='0137_annual_readlist_owned_versions.sql'",
      )
    ).rows[0];
    const ownedSql = await readFile(
      "migrations/0137_annual_readlist_owned_versions.sql",
      "utf8",
    );
    assert.ok(ledger137);
    assert.equal(ledger137.hash, digest(ownedSql.replaceAll("\r\n", "\n")));
    await state.pool.query(ownedSql);
    await state.pool.query(ownedSql);
    const columns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=$1 and table_name='book_annuals'",
        [schema],
      )
    ).rows.map((row: { column_name: string }) => row.column_name);
    for (const column of [
      "annual_id",
      "parent_title",
      "annual_number",
      "year",
      "after_issue",
      "before_issue",
      "required",
      "order_rank",
      "sort_key",
      "placement_locked",
      "placement_key",
      "label",
      "state",
      "release_date",
      "source",
      "provenance",
      "hash",
      "filename",
      "edition_id",
      "komga_book_id",
      "bind_token",
      "bind_cleanup",
      "komga_number_sort",
      "komga_number_sort_locked",
    ])
      assert.ok(columns.includes(column), column);
    const readlistColumns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=$1 and table_name='komga_readlists'",
        [schema],
      )
    ).rows.map((row: { column_name: string }) => row.column_name);
    for (const column of ["title", "season", "name", "komga_id", "book_ids", "synced_at"])
      assert.ok(readlistColumns.includes(column), column);
    const createRecoveryColumns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=$1 and table_name='komga_readlist_create'",
        [schema],
      )
    ).rows.map((row: { column_name: string }) => row.column_name);
    for (const column of [
      "title",
      "season",
      "name",
      "book_ids",
      "owned_book_ids",
      "token",
      "created_at",
    ])
      assert.ok(createRecoveryColumns.includes(column), column);
    const progress = (
      await state.pool.query("select position,completed from progress where title=$1 and unit=12", [
        series.id,
      ])
    ).rows[0];
    assert.deepEqual(progress, { position: 7, completed: false });
    const preserved = await readingList(state, series.id);
    assert.deepEqual(
      preserved.map((row) => row.unit),
      [11, 12, 13],
    );

    const defaulted = await createAnnual(state, {
      id: "post-migration-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
    });
    assert.equal(defaulted.required, false);
    assert.equal(defaulted.sortKey, 12.5);
    const rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.unit),
      [11, 12, 12.5, 13],
    );
    const afterFirst = (await state.pool.query("select name,hash from migrations order by name")).rows;
    await state.migrate();
    const afterSecond = (await state.pool.query("select name,hash from migrations order by name")).rows;
    assert.deepEqual(afterSecond, afterFirst);
    assert.equal((await listAnnuals(state, series.id)).length, 1);
  } finally {
    if (state) await state.close();
    await parent.pool.query("drop schema if exists " + schema + " cascade");
    await parent.close();
  }
});
