import assert from "node:assert/strict";
import test from "node:test";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { Discovery } from "../packages/core/discovery";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import {
  approveAndAcquire,
  cleanup,
  createPipeline,
  detailHtml,
  generatedBook,
  komgaBooks,
  nyaaFeed,
  offerLocal,
  packQbit,
  runSearch,
  runUntilBound,
  setup,
} from "./readiness-manga-flow-helpers";

test("G2 partial pack fetches only missing chapters, complete pack finishes without false completion", async () => {
  const { parent, schema, state } = await setup();
  const { pipeline, storage } = createPipeline(state);
  try {
    const title: Title = {
      id: "manga:g2-pack-ledger",
      name: "Pack Ledger",
      year: 2025,
      kind: "manga",
      aliases: [],
      finished: true,
      publication: { through: 5, finished: true, source: "test" },
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    assert.match((await ask("Download Pack Ledger chapter 2")).text, /#2/);
    const chapterTwo = (await ask("yes")).request as string;
    assert.ok(chapterTwo);
    await offerLocal(state, storage, chapterTwo, title, 2);
    const localEngine = new Searches(state, new Acquisition(state, storage));
    await localEngine.run(chapterTwo);
    const keyTwo = (
      await state.pool.query("select key from discoveries where request=$1", [chapterTwo])
    ).rows[0].key as string;
    await approveAndAcquire(state, chapterTwo, [keyTwo]);
    const assetTwo = await runUntilBound(state, localEngine, chapterTwo, title.id);
    await pipeline.process(assetTwo);
    assert.match((await ask("Download Pack Ledger")).text, /#1–5/);
    const request = (await ask("yes")).request as string;
    assert.ok(request);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [request])).rows[0].units,
      [1, 3, 4, 5],
    );
    const rawByFile = new Map<string, Buffer>();
    for (let unit = 1; unit <= 5; unit++) {
      const name = `Pack Ledger c${String(unit).padStart(3, "0")}.cbz`;
      const bytes = await generatedBook(title, unit);
      rawByFile.set(name, bytes);
      await storage.publish(["Downloads", "Incomplete"], name, bytes);
    }
    const partial = {
      id: 7101,
      hash: "a".repeat(40),
      name: "Pack Ledger c001-004 (2025) (Digital) (Group)",
      files: [1, 2, 3, 4].map((n) => `Pack Ledger c${String(n).padStart(3, "0")}.cbz`),
    };
    const complete = {
      id: 7102,
      hash: "b".repeat(40),
      name: "Pack Ledger c001-005 (2025) (Digital) (Group)",
      files: [1, 2, 3, 4, 5].map((n) => `Pack Ledger c${String(n).padStart(3, "0")}.cbz`),
    };
    let mode: "partial" | "complete" = "partial";
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== "https://nyaa.si") throw Error("UNEXPECTED_HTTP " + url.href);
      const pack = mode === "partial" ? partial : complete;
      if (url.pathname === "/") {
        assert.equal(url.searchParams.get("c"), "3_1");
        assert.equal(url.searchParams.get("page"), "rss");
        return new Response(
          nyaaFeed([{ id: pack.id, title: pack.name, hash: pack.hash }]),
          { status: 200 },
        );
      }
      if (url.pathname === "/view/" + pack.id)
        return new Response(detailHtml(pack.files), { status: 200 });
      throw Error("UNEXPECTED_HTTP " + url.href);
    }) as typeof fetch;
    const qbit = packQbit([partial, complete], rawByFile);
    const discovery = new Discovery(state, http);
    const engine = new Searches(
      state,
      new Acquisition(state, storage, qbit.qb, http),
      discovery,
    );
    await engine.run(request);
    const partialRow = (
      await state.pool.query(
        "select key,decision from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, partial.hash],
      )
    ).rows[0] as {
      key: string;
      decision: { planFiles: Array<{ number: number; file: string }>; planMissing: number[] };
    };
    assert.deepEqual(
      partialRow.decision.planFiles.map((entry) => entry.number),
      [1, 3, 4],
    );
    assert.ok(partialRow.decision.planFiles.every((entry) => !entry.file.includes("c002")));
    assert.deepEqual(partialRow.decision.planMissing, [5]);
    const partialSummary = (
      await state.pool.query("select summary from searches where request=$1", [request])
    ).rows[0].summary as string;
    assert.match(partialSummary, /selected collection plan \(3 files\)/);
    await approveAndAcquire(state, request, [partialRow.key]);
    for (let step = 0; step < 3; step++) {
      const bound = await runUntilBound(state, engine, request, title.id);
      await pipeline.process(bound);
    }
    assert.deepEqual(
      qbit.starts.flat().sort((a, b) => a - b),
      [0, 2, 3],
    );
    const partialAssets = (
      await state.pool.query("select unit,state from assets where title=$1 order by unit", [title.id])
    ).rows as Array<{ unit: number; state: string }>;
    assert.deepEqual(
      partialAssets.map((a) => [a.unit, a.state]),
      [
        [1, "available"],
        [2, "available"],
        [3, "available"],
        [4, "available"],
        [5, "needs_source"],
      ],
    );
    const partialCollection = (await ask("/collection Pack Ledger")).text;
    assert.match(partialCollection, /missing 5/);
    assert.match(partialCollection, /coverage incomplete/);
    assert.doesNotMatch(partialCollection, /collection complete/);
    let books = (await komgaBooks(storage, "Manga", title)).books;
    assert.equal(books.length, 4);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3, 4],
    );
    mode = "complete";
    await state.pool.query("delete from search_cache");
    await runSearch(state, engine, request);
    await runSearch(state, engine, request);
    const completeRow = (
      await state.pool.query(
        "select key,decision from discoveries where request=$1 and release->>'infoHash'=$2",
        [request, complete.hash],
      )
    ).rows[0] as {
      key: string;
      decision: { planFiles: Array<{ number: number; file: string }>; planMissing: number[] };
    };
    assert.deepEqual(
      completeRow.decision.planFiles.map((entry) => entry.number),
      [5],
    );
    assert.ok(completeRow.decision.planFiles[0].file.includes("c005"));
    assert.deepEqual(completeRow.decision.planMissing, []);
    const completeSummary = (
      await state.pool.query("select summary from searches where request=$1", [request])
    ).rows[0].summary as string;
    assert.match(completeSummary, /selected collection plan \(1 file\)/);
    await approveAndAcquire(state, request, [completeRow.key]);
    const boundFive = await runUntilBound(state, engine, request, title.id);
    await pipeline.process(boundFive);
    assert.deepEqual(
      qbit.starts.flat().sort((a, b) => a - b),
      [0, 2, 3, 4],
    );
    const completeAssets = (
      await state.pool.query("select unit,state from assets where title=$1 order by unit", [title.id])
    ).rows as Array<{ unit: number; state: string }>;
    assert.deepEqual(
      completeAssets.map((a) => a.state),
      Array(5).fill("available"),
    );
    const completeCollection = (await ask("/collection Pack Ledger")).text;
    assert.match(completeCollection, /collection complete/);
    assert.doesNotMatch(completeCollection, /coverage incomplete/);
    books = (await komgaBooks(storage, "Manga", title)).books;
    assert.equal(books.length, 5);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3, 4, 5],
    );
    await runSearch(state, engine, request);
    await pipeline.deliver();
    const startsBeforeReplay = qbit.starts.length;
    await runSearch(state, engine, request);
    assert.equal(qbit.starts.length, startsBeforeReplay);
    assert.equal(
      (await state.pool.query("select * from assets where title=$1", [title.id])).rowCount,
      5,
    );
    assert.equal((await komgaBooks(storage, "Manga", title)).books.length, 5);
  } finally {
    await cleanup(parent, schema, state, pipeline);
  }
});
