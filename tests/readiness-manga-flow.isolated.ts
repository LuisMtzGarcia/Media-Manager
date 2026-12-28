import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { control } from "../packages/core/controls";
import { Releases, readingList, recordProgress } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import { State } from "../packages/core/state";
import { Pipeline } from "../packages/core/worker";
import {
  approveAndAcquire,
  cleanup,
  createPipeline,
  komgaBooks,
  nyaaFeed,
  offerLocal,
  runSearch,
  runUntilBound,
  setup,
} from "./readiness-manga-flow-helpers";

test("G1 sample chapters then overlapping English volumes keep progress, order and no duplicate books", async () => {
  const { parent, schema, state } = await setup();
  const { pipeline, storage } = createPipeline(state);
  try {
    const title: Title = {
      id: "manga:g1-sample-ledger",
      name: "Sample Ledger",
      year: 2025,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 6, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const feed = new Releases(state);
    const volume = {
      format: "volume" as const,
      language: "en",
      quality: 80,
      released: "2024-01-01",
    };
    await feed.importFeed([
      {
        title: title.id,
        editions: [
          { ...volume, id: "g1-v1", volume: 1, start: 1, end: 3 },
          { ...volume, id: "g1-v2", volume: 2, start: 4, end: 6 },
        ],
      },
    ]);
    const requests = new Requests(state);
    const ask = (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    assert.match((await ask("Download Sample Ledger sample")).text, /#1–3/);
    const request = (await ask("yes")).request as string;
    assert.ok(request);
    await offerLocal(state, storage, request, title, 1, "volume-g1-v1");
    const engine = new Searches(state, new Acquisition(state, storage));
    await engine.run(request);
    const key = (await state.pool.query("select key from discoveries where request=$1", [request]))
      .rows[0].key as string;
    assert.match((await ask("/results " + request)).text, /chapters 1–3/);
    await approveAndAcquire(state, request, [key]);
    await engine.run(request);
    const parentAsset = (
      await state.pool.query("select id from assets where title=$1 and unit=1", [title.id])
    ).rows[0].id as string;
    await pipeline.process(parentAsset);
    const assets = (
      await state.pool.query("select id,unit,state,covered_by from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows as Array<{ id: string; unit: number; state: string; covered_by: string | null }>;
    assert.deepEqual(
      assets.map((a) => [a.unit, a.state, a.covered_by === parentAsset]),
      [
        [1, "available", false],
        [2, "available", true],
        [3, "available", true],
      ],
    );
    const child2 = assets.find((a) => a.unit === 2)!;
    await recordProgress(state, child2.id, 5, false);
    await feed.importFeed([
      {
        title: title.id,
        editions: [{ ...volume, id: "g1-v1-hq", volume: 1, start: 1, end: 3, quality: 97 }],
      },
    ]);
    let rows = await readingList(state, title.id);
    assert.equal(rows[0].id, "g1-v1-hq");
    assert.equal(rows[1].position, 5);
    assert.equal(rows[1].installed_edition, "g1-v1");
    assert.equal(rows[1].upgrade_available, true);
    assert.match((await ask("continue")).text, /#1–6/);
    const second = (await ask("yes")).request as string;
    assert.ok(second);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [second])).rows[0].units,
      [4, 5, 6],
    );
    await offerLocal(state, storage, second, title, 4, "volume-g1-v2", 2);
    await engine.run(second);
    const key2 = (await state.pool.query("select key from discoveries where request=$1", [second]))
      .rows[0].key as string;
    await approveAndAcquire(state, second, [key2]);
    await engine.run(second);
    const parent2 = (
      await state.pool.query("select id from assets where title=$1 and unit=4", [title.id])
    ).rows[0].id as string;
    await pipeline.process(parent2);
    const after = (
      await state.pool.query("select unit,state,covered_by from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows as Array<{ unit: number; state: string; covered_by: string | null }>;
    assert.deepEqual(
      after.map((a) => a.state),
      Array(6).fill("available"),
    );
    assert.equal(after.find((a) => a.unit === 5)?.covered_by, parent2);
    assert.equal(after.find((a) => a.unit === 6)?.covered_by, parent2);
    rows = await readingList(state, title.id);
    assert.equal(rows.length, 6);
    assert.equal(rows[1].position, 5);
    assert.equal(rows[1].installed_edition, "g1-v1");
    assert.equal(rows[1].upgrade_available, true);
    assert.equal(rows[3].installed_edition, "g1-v2");
    assert.equal(rows[3].upgrade_available, false);
    const { books } = await komgaBooks(storage, "Manga", title);
    assert.equal(books.length, 2);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2],
    );
    assert.ok(books.every((b) => b.media.status === "READY" && b.media.pagesCount === 3));
  } finally {
    await cleanup(parent, schema, state, pipeline);
  }
});

test("G2 indivisible volume pack needs separate pack consent for extra chapters", async () => {
  const { parent, schema, state } = await setup();
  const { pipeline, storage } = createPipeline(state);
  try {
    const title: Title = {
      id: "manga:g2-volume-ledger",
      name: "Volume Ledger",
      year: 2025,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 4, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    await new Releases(state).importFeed([
      {
        title: title.id,
        editions: [
          {
            id: "g2-v1",
            format: "volume",
            volume: 1,
            language: "en",
            quality: 80,
            start: 1,
            end: 4,
            released: "2024-01-01",
          },
        ],
      },
    ]);
    const requests = new Requests(state);
    const ask = (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    assert.match((await ask("Download Volume Ledger chapter 1")).text, /#1/);
    const request = (await ask("yes")).request as string;
    assert.ok(request);
    await offerLocal(state, storage, request, title, 1, "volume-g2-v1");
    const engine = new Searches(state, new Acquisition(state, storage));
    await engine.run(request);
    const key = (await state.pool.query("select key from discoveries where request=$1", [request]))
      .rows[0].key as string;
    const results = (await ask("/results " + request)).text;
    assert.match(results, /chapters 1–4/);
    assert.match(results, /To allow extras use \/pack/);
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/approve ${request} ${key}`),
      /Approved/i,
    );
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/acquire ${request}`),
      /enabled/i,
    );
    await engine.run(request);
    assert.equal(
      (await state.pool.query("select count(*)::int as n from acquisition_steps")).rows[0].n,
      0,
    );
    assert.equal(
      (await state.pool.query("select count(*)::int as n from assets where state='queued'")).rows[0]
        .n,
      0,
    );
    assert.match(
      await control(state.pool as unknown as PoolClient, "local", `/pack ${request} ${key}`),
      /Allowed the entire/,
    );
    const parentAsset = await runUntilBound(state, engine, request, title.id);
    await pipeline.process(parentAsset);
    const assets = (
      await state.pool.query("select unit,state,covered_by from assets where title=$1 order by unit", [
        title.id,
      ])
    ).rows as Array<{ unit: number; state: string; covered_by: string | null }>;
    assert.deepEqual(
      assets.map((a) => [a.unit, a.state, a.covered_by === parentAsset]),
      [
        [1, "available", false],
        [2, "available", true],
        [3, "available", true],
        [4, "available", true],
      ],
    );
    assert.match((await ask("/collection Volume Ledger")).text, /collection complete/);
    const { books } = await komgaBooks(storage, "Manga", title);
    assert.equal(books.length, 1);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1],
    );
    assert.equal(books[0].media.status, "READY");
    assert.equal(books[0].media.pagesCount, 3);
  } finally {
    await cleanup(parent, schema, state, pipeline);
  }
});

test("G3 ongoing manga gets one new English chapter after restart, refuses foreign release and never repeats", async () => {
  const { parent, schema, state } = await setup();
  let currentState: State | undefined = state;
  const initial = createPipeline(state);
  let currentPipeline: Pipeline | undefined = initial.pipeline;
  try {
    const title: Title = {
      id: "manga:g3-follow-ledger",
      name: "Follow Ledger",
      year: 2025,
      kind: "manga",
      aliases: [],
      finished: false,
      publication: { through: 2, finished: false, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    assert.match((await ask("Download Follow Ledger")).text, /#1–2 \+ monitor/);
    const request = (await ask("yes")).request as string;
    assert.ok(request);
    const monitor = (
      await state.pool.query(
        "select state,auto_acquire from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0] as { state: string; auto_acquire: boolean } | undefined;
    assert.ok(monitor);
    assert.equal(monitor.state, "active");
    assert.equal(monitor.auto_acquire, true);
    const storage = initial.storage;
    await offerLocal(state, storage, request, title, 1);
    await offerLocal(state, storage, request, title, 2);
    const engine = new Searches(state, new Acquisition(state, storage));
    await engine.run(request);
    const keys = (
      await state.pool.query("select key from discoveries where request=$1 order by key", [request])
    ).rows.map((row) => row.key as string);
    assert.equal(keys.length, 2);
    await approveAndAcquire(state, request, keys);
    for (let step = 0; step < 2; step++) {
      const bound = await runUntilBound(state, engine, request, title.id);
      await currentPipeline.process(bound);
    }
    let books = (await komgaBooks(storage, "Manga", title)).books;
    assert.equal(books.length, 2);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2],
    );
    await currentPipeline.close();
    await state.close();
    currentState = new State(schema);
    const restartedRun = createPipeline(currentState);
    currentPipeline = restartedRun.pipeline;
    const restarted = currentState;
    const restartedPipeline = currentPipeline;
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== "https://nyaa.si" || url.pathname !== "/")
        throw Error("UNEXPECTED_HTTP " + url.href);
      assert.equal(url.searchParams.get("q"), "Follow Ledger");
      assert.equal(url.searchParams.get("c"), "3_1");
      assert.equal(url.searchParams.get("page"), "rss");
      return new Response(
        nyaaFeed([
          {
            id: 7301,
            title: "[ScanGroup] Follow Ledger - Chapter 3 [English]",
            hash: "c".repeat(40),
          },
          {
            id: 7302,
            title: "[Spanish] Follow Ledger - Chapter 4",
            hash: "d".repeat(40),
            category: "3_2",
          },
        ]),
        { status: 200 },
      );
    }) as typeof fetch;
    const releases = new Releases(restarted, http);
    const overdue = () =>
      restarted.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    const requestUnits = async () =>
      (
        await restarted.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units);
    const assetUnits = async () =>
      (
        await restarted.pool.query("select unit from assets where title=$1 order by unit", [
          title.id,
        ])
      ).rows.map((row) => row.unit);
    assert.deepEqual(await requestUnits(), [[1, 2], [3]]);
    assert.deepEqual(await assetUnits(), [1, 2, 3]);
    assert.equal((await restarted.pool.query("select * from assets where unit=4")).rowCount, 0);
    const requestThree = (
      await restarted.pool.query(
        "select id from requests where actor='local' and title=$1 and units='{3}'",
        [title.id],
      )
    ).rows[0].id as string;
    const restartedStorage = restartedRun.storage;
    await offerLocal(restarted, restartedStorage, requestThree, title, 3);
    const engineTwo = new Searches(restarted, new Acquisition(restarted, restartedStorage));
    await engineTwo.run(requestThree);
    const keyThree = (
      await restarted.pool.query("select key from discoveries where request=$1", [requestThree])
    ).rows[0].key as string;
    await approveAndAcquire(restarted, requestThree, [keyThree]);
    const boundThree = await runUntilBound(restarted, engineTwo, requestThree, title.id);
    await restartedPipeline.process(boundThree);
    assert.deepEqual(await assetUnits(), [1, 2, 3]);
    books = (await komgaBooks(restartedStorage, "Manga", title)).books;
    assert.equal(books.length, 3);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3],
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1, 2], [3]]);
    assert.deepEqual(await assetUnits(), [1, 2, 3]);
    assert.equal((await restarted.pool.query("select * from assets where unit=4")).rowCount, 0);
    await runSearch(restarted, engineTwo, requestThree);
    await restartedPipeline.deliver();
    await runSearch(restarted, engineTwo, requestThree);
    assert.deepEqual(await assetUnits(), [1, 2, 3]);
    assert.equal((await komgaBooks(restartedStorage, "Manga", title)).books.length, 3);
  } finally {
    await cleanup(parent, schema, currentState, currentPipeline);
  }
});
