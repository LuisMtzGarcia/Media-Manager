import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import {
  annualRequestPlan,
  createAnnual,
  listAnnuals,
  placeAnnual,
  resolveSeriesOrder,
  setAnnualState,
} from "../packages/core/annuals";
import type { Title } from "../packages/core/catalog";
import { readingList } from "../packages/core/releases";
import { digest, State } from "../packages/core/state";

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
        done = true;
        await close();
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

test("annual after #12 resolves to 12.5, stays linked across reopen and appears in the reading list", async () => {
  await withSchema(async (state, reopen) => {
    await seedSeries(state);
    const created = await createAnnual(state, {
      id: "asm-2018-annual-1",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      required: true,
      source: "curated-guide",
      provenance: { note: "between issues 12 and 13" },
      editionId: "annual-ed-1",
      fileHash: "a".repeat(64),
      fileName: "The Amazing Spider-Man Annual #1 (2019).cbz",
    });
    assert.equal(created.sortKey, 12.5);
    assert.equal(created.afterIssue, 12);
    assert.equal(created.beforeIssue, null);
    assert.equal(created.required, true);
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

    // Reopen/restart preserves the annual row and placement.
    const reopened = await reopen();
    rows = await readingList(reopened, series.id);
    assert.equal(rows[2]?.id, "asm-2018-annual-1");
    assert.equal(rows[2]?.sort_key, 12.5);

    // Moving the explicit anchor updates the fractional key; before_issue agrees.
    const moved = await placeAnnual(reopened, "asm-2018-annual-1", { beforeIssue: 13 });
    assert.equal(moved.sortKey, 12.5);
    const after13 = await placeAnnual(reopened, "asm-2018-annual-1", { afterIssue: 13 });
    assert.equal(after13.sortKey, 13.5);
    rows = await readingList(reopened, series.id);
    assert.deepEqual(
      rows.map((row) => row.unit),
      [11, 12, 13, 13.5],
    );
  });
});

test("unplaced annuals keep a date suggestion only and are excluded until explicitly placed", async () => {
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
    assert.equal(unplaced.afterIssue, null);
    assert.equal(unplaced.beforeIssue, null);
    assert.equal(unplaced.releaseDate, "2019-07-01");
    let rows = await readingList(state, series.id);
    assert.equal(
      rows.some((row) => row.id === "dated-annual"),
      false,
    );
    const resolved = await resolveSeriesOrder(state, series.id);
    assert.equal(resolved.unplaced.length, 1);
    const plan = await annualRequestPlan(state, series.id);
    assert.deepEqual(plan.annuals, []);
    assert.equal(plan.unplaced.length, 1);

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

test("multiple annuals in one year are distinct and ambiguous or duplicate placements are rejected", async () => {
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
      afterIssue: 13,
      source: "guide",
    });
    assert.equal(second.sortKey, 13.5);
    // Move the second annual into the same gap with an explicit rank.
    const placedSecond = await placeAnnual(state, "annual-2024-2", { afterIssue: 12 }, { orderRank: 2 });
    assert.equal(placedSecond.sortKey, 12.666667);
    const listed = await listAnnuals(state, series.id);
    assert.deepEqual(
      listed.map((entry) => [entry.id, entry.sortKey]),
      [
        ["annual-2024-1", 12.333333],
        ["annual-2024-2", 12.666667],
      ],
    );
    const rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["issue-11", "issue-12", "annual-2024-1", "annual-2024-2", "issue-13"],
    );

    // Duplicate rank in the same gap is ambiguous and rolls back.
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
    // A second annual in a shared gap without a rank is ambiguous.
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
    assert.equal((await listAnnuals(state, series.id)).length, 3);
    assert.equal(
      (await listAnnuals(state, series.id)).some((entry) => entry.id === "annual-2024-5"),
      false,
    );
  });
});

test("wrong series/annual, duplicate copies, optional vs required and cancelled/stopped exclusion", async () => {
  await withSchema(async (state) => {
    await seedSeries(state);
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
    });
    assert.equal(requiredAnnual.sortKey, 12.5);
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
    assert.equal(optionalAnnual.sortKey, 12.666667);
    assert.equal(
      (await listAnnuals(state, series.id)).find((entry) => entry.id === "required-annual")?.sortKey,
      12.333333,
    );

    // One copy / one file per annual identity.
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
    assert.equal((await listAnnuals(state, series.id)).length, 2);

    const cancelled = await createAnnual(state, {
      id: "cancelled-annual",
      parentTitle: series.id,
      annualNumber: 5,
      year: 2020,
      afterIssue: 13,
      state: "cancelled",
      source: "guide",
    });
    const stopped = await createAnnual(state, {
      id: "stopped-annual",
      parentTitle: series.id,
      annualNumber: 6,
      year: 2020,
      afterIssue: 13,
      state: "stopped",
      source: "guide",
    });
    assert.equal(cancelled.sortKey, null);
    assert.equal(stopped.sortKey, null);

    let plan = await annualRequestPlan(state, series.id);
    assert.deepEqual(plan.issueUnits, [11, 12, 13]);
    assert.deepEqual(
      plan.annuals.map((entry) => entry.id),
      ["required-annual"],
    );
    assert.deepEqual(
      plan.optional.map((entry) => entry.id),
      ["optional-annual"],
    );
    assert.deepEqual(plan.excluded.map((entry) => entry.id).sort(), [
      "cancelled-annual",
      "stopped-annual",
    ]);
    const selected = await annualRequestPlan(state, series.id, {
      selectedAnnualIds: ["optional-annual"],
    });
    assert.deepEqual(
      selected.annuals.map((entry) => entry.id),
      ["required-annual", "optional-annual"],
    );
    assert.deepEqual(selected.optional, []);

    // Cancelled/stopped annual records never enter the reading list.
    const rows = await readingList(state, series.id);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["issue-11", "issue-12", "required-annual", "optional-annual", "issue-13"],
    );

    // Cancelling/stopping an annual later also removes it from requests.
    await setAnnualState(state, "optional-annual", "cancelled");
    plan = await annualRequestPlan(state, series.id);
    assert.deepEqual(
      plan.annuals.map((entry) => entry.id),
      ["required-annual"],
    );
    assert.equal(
      plan.excluded.some((entry) => entry.id === "optional-annual"),
      true,
    );

    // A cancelled or stopped series creates no annual or issue request plan.
    await state.pool.query(
      "update titles set data=jsonb_set(data,'{status}','\"cancelled\"') where id=$1",
      [series.id],
    );
    const cancelledSeries = await annualRequestPlan(state, series.id);
    assert.equal(cancelledSeries.stopped, true);
    assert.deepEqual(cancelledSeries.issueUnits, []);
    assert.deepEqual(cancelledSeries.annuals, []);
    const stoppedSeries = await annualRequestPlan(state, series.id, { stopped: true });
    assert.equal(stoppedSeries.stopped, true);
    assert.deepEqual(stoppedSeries.annuals, []);
  });
});

test("migration 0133 upgrades additively to 0134, preserves existing reading state and is idempotent", async () => {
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
    const before = await state.pool.query("select count(*)::int as count from migrations");
    assert.equal(before.rows[0].count, files.length);
    assert.equal(
      (
        await state.pool.query(
          "select 1 from information_schema.tables where table_schema=$1 and table_name='annual_records'",
          [schema],
        )
      ).rowCount,
      0,
      "annual_records must not exist before the new migration",
    );
    await seedSeries(state);
    await state.pool.query(
      "insert into progress(actor,title,season,unit,position,completed) values('local',$1,1,12,7,false)",
      [series.id],
    );

    await state.migrate();
    const ledger = (
      await state.pool.query(
        "select name,hash from migrations where name='0134_annual_reading_order.sql'",
      )
    ).rows[0];
    assert.ok(ledger);
    assert.equal(
      ledger.hash,
      digest(
        (await readFile("migrations/0134_annual_reading_order.sql", "utf8")).replaceAll("\r\n", "\n"),
      ),
    );
    const columns = (
      await state.pool.query(
        "select column_name from information_schema.columns where table_schema=$1 and table_name='annual_records'",
        [schema],
      )
    ).rows.map((row: { column_name: string }) => row.column_name);
    for (const column of [
      "parent_title",
      "annual_number",
      "year",
      "after_issue",
      "before_issue",
      "required",
      "order_rank",
      "sort_key",
      "state",
      "release_date",
      "source",
      "provenance",
      "file_hash",
      "edition_id",
      "file_name",
    ])
      assert.ok(columns.includes(column), column);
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

    const created = await createAnnual(state, {
      id: "post-migration-annual",
      parentTitle: series.id,
      annualNumber: 1,
      year: 2019,
      afterIssue: 12,
      source: "guide",
    });
    assert.equal(created.sortKey, 12.5);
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
