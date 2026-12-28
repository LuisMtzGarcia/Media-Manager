import assert from "node:assert/strict";
import test from "node:test";
import { Acquisition } from "../packages/core/acquire";
import type { Title } from "../packages/core/catalog";
import { Releases } from "../packages/core/releases";
import { Requests } from "../packages/core/requests";
import { Searches } from "../packages/core/search";
import {
  approveAndAcquire,
  cleanup,
  comicFeed,
  createPipeline,
  komgaBooks,
  offerLocal,
  runSearch,
  runUntilBound,
  setup,
} from "./readiness-manga-flow-helpers";

test("C2 ongoing comic sample, continuation, one new issue and replay without duplicates", async () => {
  const { parent, schema, state } = await setup();
  const { pipeline, storage } = createPipeline(state);
  try {
    const title: Title = {
      id: "comic:g2-harbor-signal",
      name: "Harbor Signal",
      year: 2025,
      kind: "comic",
      aliases: [],
      released: 5,
      finished: false,
    };
    await state.tx((db) => state.put(db, title));
    const requests = new Requests(state);
    const ask = (msg: string) => requests.handle("local", crypto.randomUUID(), msg);
    assert.match((await ask("Download Harbor Signal comic")).text, /#1–3/);
    const first = (await ask("yes")).request as string;
    assert.ok(first);
    for (const unit of [1, 2, 3]) await offerLocal(state, storage, first, title, unit);
    const engine = new Searches(state, new Acquisition(state, storage));
    await engine.run(first);
    const firstKeys = (
      await state.pool.query("select key from discoveries where request=$1 order by key", [first])
    ).rows.map((row) => row.key as string);
    assert.equal(firstKeys.length, 3);
    await approveAndAcquire(state, first, firstKeys);
    for (let step = 0; step < 3; step++) {
      const bound = await runUntilBound(state, engine, first, title.id);
      await pipeline.process(bound);
    }
    let books = (await komgaBooks(storage, "Comics", title)).books;
    assert.equal(books.length, 3);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3],
    );
    assert.match((await ask("continue")).text, /#1–5 \+ monitor/);
    const second = (await ask("yes")).request as string;
    assert.ok(second);
    assert.deepEqual(
      (await state.pool.query("select units from requests where id=$1", [second])).rows[0].units,
      [4, 5],
    );
    assert.equal(
      (await state.pool.query("select enabled from follows where actor='local' and title=$1", [
        title.id,
      ])).rows[0].enabled,
      true,
    );
    const monitorAfterContinue = (
      await state.pool.query(
        "select state,auto_acquire from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0] as { state: string; auto_acquire: boolean } | undefined;
    if (!monitorAfterContinue) {
      assert.match((await ask(`/follow ${second}`)).text, /Monitoring enabled/);
    }
    const monitor = (
      await state.pool.query(
        "select state,auto_acquire from book_monitors where actor='local' and title=$1 and season=1",
        [title.id],
      )
    ).rows[0] as { state: string; auto_acquire: boolean } | undefined;
    assert.ok(monitor);
    assert.equal(monitor.state, "active");
    assert.equal(monitor.auto_acquire, true);
    for (const unit of [4, 5]) await offerLocal(state, storage, second, title, unit);
    await engine.run(second);
    const secondKeys = (
      await state.pool.query("select key from discoveries where request=$1 order by key", [second])
    ).rows.map((row) => row.key as string);
    assert.equal(secondKeys.length, 2);
    await approveAndAcquire(state, second, secondKeys);
    for (let step = 0; step < 2; step++) {
      const bound = await runUntilBound(state, engine, second, title.id);
      await pipeline.process(bound);
    }
    books = (await komgaBooks(storage, "Comics", title)).books;
    assert.equal(books.length, 5);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3, 4, 5],
    );
    const titles = [1, 2, 3, 4, 5, 6].map((n) => `Harbor Signal #${n} (2025)`);
    const http = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org" || url.pathname !== "/")
        throw Error("UNEXPECTED_HTTP " + url.href);
      assert.equal(url.searchParams.get("s"), "Harbor Signal");
      assert.equal(url.searchParams.get("feed"), "rss2");
      return new Response(comicFeed(titles), { status: 200 });
    }) as typeof fetch;
    const releases = new Releases(state, http);
    const overdue = () =>
      state.pool.query(
        "update follows set checked=now()-interval '2 hours' where actor='local' and title=$1",
        [title.id],
      );
    const requestUnits = async () =>
      (
        await state.pool.query(
          "select units from requests where actor='local' and title=$1 order by created,id",
          [title.id],
        )
      ).rows.map((row) => row.units);
    const assetUnits = async () =>
      (
        await state.pool.query("select unit from assets where title=$1 order by unit", [title.id])
      ).rows.map((row) => row.unit);
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1, 2, 3], [4, 5], [6]]);
    assert.deepEqual(await assetUnits(), [1, 2, 3, 4, 5, 6]);
    const requestSix = (
      await state.pool.query(
        "select id from requests where actor='local' and title=$1 and units='{6}'",
        [title.id],
      )
    ).rows[0].id as string;
    await offerLocal(state, storage, requestSix, title, 6);
    const engineSix = new Searches(state, new Acquisition(state, storage));
    await engineSix.run(requestSix);
    const keySix = (
      await state.pool.query("select key from discoveries where request=$1", [requestSix])
    ).rows[0].key as string;
    await approveAndAcquire(state, requestSix, [keySix]);
    const boundSix = await runUntilBound(state, engineSix, requestSix, title.id);
    await pipeline.process(boundSix);
    books = (await komgaBooks(storage, "Comics", title)).books;
    assert.equal(books.length, 6);
    assert.deepEqual(
      books.map((b) => b.metadata.numberSort),
      [1, 2, 3, 4, 5, 6],
    );
    await overdue();
    assert.equal(await releases.checkBooks(), 1);
    assert.deepEqual(await requestUnits(), [[1, 2, 3], [4, 5], [6]]);
    assert.deepEqual(await assetUnits(), [1, 2, 3, 4, 5, 6]);
    await runSearch(state, engineSix, requestSix);
    await pipeline.deliver();
    await runSearch(state, engineSix, requestSix);
    assert.deepEqual(await assetUnits(), [1, 2, 3, 4, 5, 6]);
    assert.equal((await komgaBooks(storage, "Comics", title)).books.length, 6);
    assert.ok(monitorAfterContinue, "continuation must enable book monitoring");
  } finally {
    await cleanup(parent, schema, state, pipeline);
  }
});
