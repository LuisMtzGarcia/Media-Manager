import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import timersPromises = require("node:timers/promises");
import { strToU8, unzipSync, zipSync } from "fflate";
import sharp from "sharp";
import { State, digest } from "../packages/core/state";
import { seedReadinessFixtures } from "./readiness-fixtures";
import { Searches, type Job, type Transport } from "../packages/core/search";
import { Discovery } from "../packages/core/discovery";
import { Acquisition } from "../packages/core/acquire";
import { Pipeline } from "../packages/core/worker";
import { Storage } from "../packages/core/storage";
import { bookPath, inspectBook } from "../packages/core/books";
import { control } from "../packages/core/controls";
import type { Title } from "../packages/core/catalog";
import { parseListingName } from "../packages/core/comic-intake";

async function withSchema<T>(
  fn: (state: State, reopen: () => Promise<State>) => Promise<T>,
): Promise<T> {
  assert.equal((globalThis as any).__READINESS_ISOLATION_ACTIVE__, true);
  const port = Number(process.env.READINESS_PG_PORT);
  assert.ok(Number.isInteger(port) && port > 20000 && port !== 15432 && port !== 16379);
  const parent = new State();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  let state: State | undefined;
  let current: State | undefined;
  try {
    await parent.pool.query("create schema " + schema);
    state = new State(schema);
    await state.migrate();
    await seedReadinessFixtures(state);
    current = state;
    const adopt = (s: State) => {
      const origClose = s.close.bind(s);
      let done = false;
      s.close = async () => {
        if (done) return;
        done = true;
        await origClose();
      };
      current = s;
    };
    adopt(state);
    const reopen = async () => {
      await current?.close();
      const s = new State(schema);
      await s.migrate();
      adopt(s);
      return s;
    };
    return await fn(state, reopen);
  } finally {
    try {
      if (current) await current.close();
    } finally {
      await parent.pool.query("drop schema if exists " + schema + " cascade").catch(() => undefined);
      await parent.close();
    }
  }
}

const count = async (state: State, sql: string, p: unknown[] = []) =>
  (await state.pool.query(sql, p)).rows[0].n as number;

const yTitle: Title = {
  id: "comic:y-share-proof",
  name: "Y: The Last Man",
  year: 2002,
  kind: "comic",
  aliases: ["Y The Last Man"],
  finished: true,
  released: 60,
};

async function makePack(series: string, year: number, pages = 900) {
  const samplePages = await Promise.all(
    [0, 1, 2].map((index) =>
      sharp({
        create: {
          width: 120,
          height: 180,
          channels: 3,
          background: { r: 20 + index * 30, g: 50, b: 80 + index * 20 },
        },
      })
        .jpeg({ quality: 80 })
        .toBuffer(),
    ),
  );
  const files: Record<string, Uint8Array> = {};
  for (let page = 0; page < pages; page++)
    files[String(page + 1).padStart(4, "0") + ".jpg"] = samplePages[page % samplePages.length]!;
  files["ComicInfo.xml"] = strToU8(
    `<ComicInfo><Series>${series}</Series><Number>1</Number><Year>${year}</Year><PageCount>${pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
  );
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

async function makeMarkerlessBook(
  series: string,
  year: number,
  pages: number,
  extraInfo = "",
) {
  const sample = await sharp({
    create: { width: 120, height: 180, channels: 3, background: { r: 30, g: 70, b: 110 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  const files: Record<string, Uint8Array> = {};
  for (let page = 0; page < pages; page++)
    files[String(page + 1).padStart(4, "0") + ".jpg"] = sample;
  files["ComicInfo.xml"] = strToU8(
    `<ComicInfo><Series>${series}</Series><Number>1</Number><Year>${year}</Year>${extraInfo}<PageCount>${pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
  );
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

async function makeOmnibusWithExtras(series: string, year: number, pages = 900) {
  const files = unzipSync(await makePack(series, year, pages));
  const extra = await sharp({
    create: { width: 120, height: 180, channels: 3, background: { r: 190, g: 40, b: 90 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  files["Extras/001.jpg"] = extra;
  files["Extras/002.jpg"] = extra;
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

async function makeBooksPack(series: string, year: number) {
  const files: Record<string, Uint8Array> = {};
  for (let volume = 1; volume <= 5; volume++)
    files[`${series} \u2013 Book ${volume}.cbz`] = await makePack(series, year, 180);
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function multiArchiveHttp(
  routes: Array<{ ref: string; id: string; archive: Buffer }>,
  downloads: Record<string, number>,
) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === "https://getcomics.org") {
      const route = routes.find(
        (entry) => url.pathname === entry.ref || url.pathname === entry.ref.replace(/\/$/, ""),
      );
      if (!route) throw Error("UNEXPECTED_HTTP " + url.href);
      return new Response(`<a href="https://pixeldrain.com/u/${route.id}">mirror</a>`, {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.origin === "https://pixeldrain.com") {
      const match = /^\/api\/file\/([^/]+)(\/info)?$/.exec(url.pathname);
      const id = match?.[1];
      const route = routes.find((entry) => entry.id === id);
      const archive = route?.archive;
      if (!id || !archive) throw Error("UNEXPECTED_HTTP " + url.href);
      if (match?.[2])
        return Response.json({
          name: "pack.cbz",
          size: archive.length,
          hash_sha256: digest(archive),
        });
      downloads[id] = (downloads[id] ?? 0) + 1;
      return new Response(new Uint8Array(archive), {
        status: 200,
        headers: { "content-length": String(archive.length) },
      });
    }
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
}

const listing = (name: string, ref: string, bytes = 2400000000) => ({
  provider: "getcomics" as const,
  ref,
  name,
  bytes,
  issuer: "The Comic Guy",
});

const yListing = (ref = "/other-comics/y-the-last-man-1-60/") =>
  listing("Y \u2013 The Last Man #1 \u2013 60 + TPB Vol. 1 \u2013 10 + Extras (2003-2008)", ref);

async function insertTitle(state: State, title: Title) {
  await state.pool.query("insert into titles(id,data) values($1,$2::jsonb) on conflict(id) do update set data=excluded.data", [
    title.id,
    JSON.stringify(title),
  ]);
}

async function createRequest(state: State, title: Title, units: number[]) {
  const id = (
    await state.pool.query(
      "insert into requests(actor,title,season,units) values('local',$1,1,$2::int[]) returning id",
      [title.id, units],
    )
  ).rows[0].id as string;
  await state.pool.query(
    "insert into assets(title,season,unit,state) select $1,1,n,'needs_source' from unnest($2::int[]) n on conflict do nothing",
    [title.id, units],
  );
  await state.pool.query("insert into searches(request,enabled) values($1,true)", [id]);
  return id;
}

function discoveryFor(hits: ReturnType<typeof listing>[]) {
  return { collect: async () => ({ hits, notes: [] }) } as unknown as ConstructorParameters<
    typeof Searches
  >[2];
}

async function storageFixture(titles: Title[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "mm-share-proof-")));
  for (const dir of ["Downloads/Complete", "Downloads/Incomplete", "Processing", "Quarantine", "Library"])
    await mkdir(join(base, dir), { recursive: true });
  for (const title of titles) {
    const dest = bookPath({ ...title, volumesOnly: true }, 1);
    await mkdir(join(base, ...dest.parts), { recursive: true });
  }
  const storage = new Storage(base);
  storage.verify = async () => ({ free: 10 ** 12, total: 2 * 10 ** 12 });
  return { base, storage };
}

function acquisitionHttp(archives: Record<string, Buffer>, downloads: Record<string, number>) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === "https://getcomics.org") {
      const id = url.pathname.includes("bad") ? "Bad12345" : "Good1234";
      return new Response(`<a href="https://pixeldrain.com/u/${id}">mirror</a>`, {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.origin === "https://pixeldrain.com") {
      const match = /^\/api\/file\/([^/]+)(\/info)?$/.exec(url.pathname);
      const id = match?.[1];
      const book = id ? archives[id] : undefined;
      if (!id || !book) throw Error("UNEXPECTED_HTTP " + url.href);
      if (match?.[2])
        return Response.json({ name: "pack.cbz", size: book.length, hash_sha256: digest(book) });
      downloads[id] = (downloads[id] ?? 0) + 1;
      return new Response(new Uint8Array(book), {
        status: 200,
        headers: { "content-length": String(book.length) },
      });
    }
    throw Error("UNEXPECTED_HTTP " + url.href);
  }) as typeof fetch;
}

async function diagnostics(state: State, requests: string[]) {
  const searches = (
    await state.pool.query(
      "select request,phase,summary from searches where request=any($1::uuid[]) order by request",
      [requests],
    )
  ).rows;
  const logs = (
    await state.pool.query(
      "select request,code,left(detail,160) detail from search_log where request=any($1::uuid[]) order by id desc limit 12",
      [requests],
    )
  ).rows;
  const steps = (
    await state.pool.query(
      "select request,state,error from acquisition_steps where request=any($1::uuid[]) order by request",
      [requests],
    )
  ).rows;
  return JSON.stringify({ searches, logs, steps });
}

async function runUntilBound(engine: Searches, state: State, request: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    const bound = (
      await state.pool.query(
        "select asset from acquisition_steps where request=$1 and state='bound' limit 1",
        [request],
      )
    ).rows[0] as { asset: string } | undefined;
    if (bound) return bound.asset;
  }
  throw Error("NOT_BOUND " + (await diagnostics(state, [request])));
}

async function settle(
  engine: Searches,
  state: State,
  pipeline: Pipeline,
  requests: string[],
  processed = new Set<string>(),
) {
  for (let round = 0; round < 16; round++) {
    await state.pool.query("update searches set due=now() where request=any($1::uuid[])", [requests]);
    for (const request of requests) await engine.run(request);
    const bound = (
      await state.pool.query(
        "select distinct asset from acquisition_steps where request=any($1::uuid[]) and state='bound'",
        [requests],
      )
    ).rows as { asset: string }[];
    for (const row of bound) {
      if (processed.has(row.asset)) continue;
      await pipeline.process(row.asset);
      processed.add(row.asset);
    }
    const complete = await count(
      state,
      "select count(*)::int n from searches where request=any($1::uuid[]) and phase='complete'",
      [requests],
    );
    if (complete === requests.length) return;
  }
  throw Error("NOT_COMPLETE " + (await diagnostics(state, requests)));
}

async function shareFixture(state: State, hits = [yListing()]) {
  await insertTitle(state, yTitle);
  const first = await createRequest(state, yTitle, [1, 2, 3]);
  const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
  const { base, storage } = await storageFixture([yTitle]);
  const book = await makePack("Y: The Last Man", 2002);
  const downloads: Record<string, number> = {};
  const http = acquisitionHttp({ Good1234: book, Bad12345: book }, downloads);
  const pipeline = new Pipeline(state, { verify: async () => true } as never);
  (pipeline as unknown as { storage: Storage }).storage = storage;
  const acquisition = new Acquisition(state, storage, undefined, http);
  const engine = new Searches(state, acquisition, discoveryFor(hits), async () => []);
  return { first, second, base, storage, pipeline, engine, downloads };
}

test("one stored release completes both open requests in either start order and simultaneously", async () => {
  for (const mode of ["first-then-second", "second-then-first", "simultaneous"] as const) {
    await withSchema(async (state) => {
      const f = await shareFixture(state);
      try {
        if (mode === "simultaneous") {
          await Promise.all([
            state.pool.query("update searches set due=now() where request=$1", [f.first]).then(() =>
              f.engine.run(f.first),
            ),
            state.pool.query("update searches set due=now() where request=$1", [f.second]).then(() =>
              f.engine.run(f.second),
            ),
          ]);
          await settle(f.engine, state, f.pipeline, [f.first, f.second]);
        } else {
          const order = mode === "first-then-second" ? [f.first, f.second] : [f.second, f.first];
          await runUntilBound(f.engine, state, order[0]!);
          await settle(f.engine, state, f.pipeline, [order[0]!, order[1]!]);
        }
        assert.equal(f.downloads.Good1234, 1, mode);
        assert.equal(
          await count(
            state,
            "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
            [yTitle.id],
          ),
          1,
          mode,
        );
        assert.equal(
          await count(state, "select count(*)::int n from searches where phase='complete'"),
          2,
          mode,
        );
        assert.equal(
          await count(state, "select count(*)::int n from comic_intake_questions"),
          0,
          mode,
        );
        assert.equal(
          await count(
            state,
            "select count(*)::int n from assets where title=$1 and state='available' and covered_by is not null",
            [yTitle.id],
          ),
          59,
          mode,
        );
      } finally {
        await f.pipeline.close();
        await rm(f.base, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }
});

test("a second request made after the first finished shares the stored archive", async () => {
  await withSchema(async (state) => {
    await insertTitle(state, yTitle);
    const first = await createRequest(state, yTitle, [1, 2, 3]);
    const { base, storage } = await storageFixture([yTitle]);
    const book = await makePack("Y: The Last Man", 2002);
    const downloads: Record<string, number> = {};
    const http = acquisitionHttp({ Good1234: book }, downloads);
    const pipeline = new Pipeline(state, { verify: async () => true } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;
    const engine = new Searches(
      state,
      new Acquisition(state, storage, undefined, http),
      discoveryFor([yListing()]),
      async () => [],
    );
    try {
      await settle(engine, state, pipeline, [first]);
      const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
      await settle(engine, state, pipeline, [second]);
      assert.equal(downloads.Good1234, 1);
      assert.equal(
        await count(
          state,
          "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
          [yTitle.id],
        ),
        1,
      );
      assert.equal(
        await count(state, "select count(*)::int n from searches where phase='complete'"),
        2,
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from assets where title=$1 and unit between 4 and 60 and state='available' and covered_by is not null",
          [yTitle.id],
        ),
        57,
      );
    } finally {
      await pipeline.close();
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test("worker restart between download and import keeps one stored archive and completes both", async () => {
  await withSchema(async (state, reopen) => {
    const f = await shareFixture(state);
    try {
      const parent = await runUntilBound(f.engine, state, f.first);
      await f.pipeline.close();
      const fresh = await reopen();
      const pipeline = new Pipeline(fresh, { verify: async () => true } as never);
      (pipeline as unknown as { storage: Storage }).storage = f.storage;
      const engine = new Searches(
        fresh,
        new Acquisition(fresh, f.storage, undefined, acquisitionHttp({ Good1234: await makePack("Y: The Last Man", 2002) }, f.downloads)),
        discoveryFor([yListing()]),
        async () => [],
      );
      try {
        await settle(engine, fresh, pipeline, [f.first, f.second]);
        assert.equal(f.downloads.Good1234, 1);
        assert.equal(
          await count(
            fresh,
            "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
            [yTitle.id],
          ),
          1,
        );
        assert.equal(
          await count(fresh, "select count(*)::int n from searches where phase='complete'"),
          2,
        );
        assert.equal(
          await count(
            fresh,
            "select count(*)::int n from assets where id=$1 and state='available'",
            [parent],
          ),
          1,
        );
      } finally {
        await pipeline.close();
      }
    } finally {
      await rm(f.base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test("a failed shared release moves both requests to the next option with one good download", async () => {
  await withSchema(async (state) => {
    const badListing = listing("Y \u2013 The Last Man #1 \u2013 60 + TPB (2003-2008)", "/other-comics/y-bad/");
    const goodListing = yListing("/other-comics/y-good/");
    const f = await shareFixture(state, [badListing, goodListing]);
    try {
      // Replace the default archive with a wrong-work archive for the bad ref.
      const bad = await makePack("Wrong Work", 2002);
      const good = await makePack("Y: The Last Man", 2002);
      const http = acquisitionHttp({ Bad12345: bad, Good1234: good }, f.downloads);
      const pipeline = new Pipeline(state, { verify: async () => true } as never);
      (pipeline as unknown as { storage: Storage }).storage = f.storage;
      const engine = new Searches(
        state,
        new Acquisition(state, f.storage, undefined, http),
        discoveryFor([badListing, goodListing]),
        async () => [],
      );
      try {
        await settle(engine, state, pipeline, [f.first, f.second]);
        assert.equal(f.downloads.Bad12345, 1);
        assert.equal(f.downloads.Good1234, 1);
        assert.equal(
          await count(
            state,
            "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
            [yTitle.id],
          ),
          1,
        );
        assert.equal(
          await count(state, "select count(*)::int n from searches where phase='complete'"),
          2,
        );
        assert.equal(
          await count(
            state,
            "select count(*)::int n from discoveries where rejected and release->>'ref' like '%y-bad%'",
          ),
          2,
        );
        assert.equal(
          await count(
            state,
            "select count(*)::int n from content_rejections cr join requests r on r.id=cr.request where r.title=$1 and cr.ref='/other-comics/y-bad/'",
            [yTitle.id],
          ),
          2,
        );
        assert.equal(
          await count(
            state,
            "select count(*)::int n from discoveries where not rejected and release->>'ref' like '%y-good%'",
          ),
          2,
        );
      } finally {
        await pipeline.close();
        await f.pipeline.close();
      }
    } finally {
      await rm(f.base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test("real-schema content rejections block same identity and same hash before file GET while allowing a new hash", async () => {
  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:monsters:2021",
      name: "MONSTERS",
      year: 2021,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const wrong = await makeMarkerlessBook("Wrong Work", 2021, 20);
    const good = await makeMarkerlessBook("MONSTERS", 2021, 80);
    const downloads: Record<string, number> = {};
    const baseHttp = multiArchiveHttp(
      [
        { ref: "/other-comics/monsters-a/", id: "MonA0001", archive: wrong },
        { ref: "/other-comics/monsters-b/", id: "MonB0002", archive: wrong },
        { ref: "/other-comics/monsters-c/", id: "MonC0003", archive: good },
      ],
      downloads,
    );
    let httpCalls = 0;
    const http = (async (input: RequestInfo | URL) => {
      httpCalls++;
      return (baseHttp as unknown as (value: RequestInfo | URL) => Promise<Response>)(input);
    }) as typeof fetch;
    const { base, storage } = await storageFixture([title]);
    const pipeline = new Pipeline(state, { verify: async () => true } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;
    const acquisition = new Acquisition(state, storage, undefined, http);
    const prepareRequest = async (units = [1]) => {
      const request = await createRequest(state, title, units);
      await state.pool.query(
        "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
        [request],
      );
      await state.pool.query(
        "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      return request;
    };
    const waitWaiting = async (
      engine: Searches,
      request: string,
    ) => {
      for (let round = 0; round < 16; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
        const phase = (
          await state.pool.query("select phase from searches where request=$1", [request])
        ).rows[0]?.phase;
        if (phase === "waiting") return;
      }
      throw Error("NOT_WAITING " + (await diagnostics(state, [request])));
    };
    try {
      const first = await prepareRequest();
      const firstEngine = new Searches(
        state,
        acquisition,
        discoveryFor([listing("MONSTERS (2021)", "/other-comics/monsters-a/")]),
        async () => [],
      );
      await waitWaiting(firstEngine, first);
      assert.equal(downloads.MonA0001, 1);
      assert.equal(
        await count(state, "select count(*)::int n from content_rejections where request=$1", [first]),
        1,
      );
      const rejectionBeforeRetry = (
        await state.pool.query(
          "select id from content_rejections where request=$1",
          [first],
        )
      ).rows[0].id as string;
      // Same request/release identity is blocked before any HTTP call.
      await state.pool.query(
        "update discoveries set rejected=false,reject_source=null where request=$1",
        [first],
      );
      await state.pool.query(
        "update searches set phase='transferring',due=now() where request=$1",
        [first],
      );
      const callsBeforeRetry = httpCalls;
      await waitWaiting(firstEngine, first);
      assert.equal(httpCalls, callsBeforeRetry);
      assert.equal(downloads.MonA0001, 1);
      // A sibling request for the same title/ref also has a rejection row;
      // explicit /retry on A must still unblock A (and clear this work's
      // strong-identity rejections so inherited rows cannot re-block it).
      const peer = await prepareRequest();
      await state.pool.query(
        `insert into content_rejections
           (request,title_id,season,provider,ref,release_name,content_hash,code,reason)
         values($1,$2,1,'getcomics','/other-comics/monsters-a/','MONSTERS (2021)',$3,'BAD_METADATA','different work')`,
        [peer, title.id, digest(wrong)],
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from content_rejections where request=any($1::uuid[])",
          [[first, peer]],
        ),
        2,
      );
      // Explicit /retry clears the rejection for this work/request and allows A again.
      await state.tx((db) => control(db, "local", `/retry ${first.slice(0, 8)}`));
      assert.equal(
        await count(
          state,
          "select count(*)::int n from content_rejections where request=any($1::uuid[])",
          [[first, peer]],
        ),
        0,
      );
      await waitWaiting(firstEngine, first);
      assert.ok(httpCalls > callsBeforeRetry);
      const rejectionAfterRetry = (
        await state.pool.query(
          "select count(*)::int n,max(id)::text id from content_rejections where request=$1",
          [first],
        )
      ).rows[0] as { n: number; id: string };
      assert.equal(rejectionAfterRetry.n, 1);
      assert.notEqual(rejectionAfterRetry.id, rejectionBeforeRetry);
      // A different ref with the same name but identical bytes is blocked at
      // PixelDrain /info by the exact content hash before the file GET.
      const second = await prepareRequest();
      const secondEngine = new Searches(
        state,
        acquisition,
        discoveryFor([listing("MONSTERS (2021)", "/other-comics/monsters-b/")]),
        async () => [],
      );
      await waitWaiting(secondEngine, second);
      assert.equal(downloads.MonB0002 ?? 0, 0);
      // A different ref with the same display name and different bytes is allowed.
      const third = await prepareRequest();
      const thirdEngine = new Searches(
        state,
        acquisition,
        discoveryFor([listing("MONSTERS (2021)", "/other-comics/monsters-c/")]),
        async () => [],
      );
      for (let round = 0; round < 8 && !downloads.MonC0003; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [third]);
        await thirdEngine.run(third);
      }
      assert.equal(downloads.MonC0003, 1);
    } finally {
      await pipeline.close();
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test("cancelled first request or dead worker never holds the second request forever", async () => {
  for (const mode of ["cancelled", "dead-worker"] as const) {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const first = await createRequest(state, yTitle, [1, 2, 3]);
      const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
      const jobs: Job[] = [];
      const transport: Transport = {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      };
      const engine = new Searches(state, transport, discoveryFor([yListing()]), async () => []);
      await engine.run(first);
      await engine.run(first);
      await engine.run(second);
      // Second request must wait while the first is active.
      assert.equal(
        await count(state, "select count(*)::int n from acquisition_steps where request=$1", [second]),
        0,
      );
      assert.equal(
        await count(state, "select count(*)::int n from acquisition_steps where request=$1", [first]),
        1,
      );
      if (mode === "cancelled") {
        await state.tx((db) => control(db, "local", `/cancel ${first.slice(0, 8)}`));
      } else {
        await state.pool.query(
          "update acquisition_steps set changed=now()-interval '1 hour' where request=$1",
          [first],
        );
      }
      await state.pool.query("update searches set due=now() where request=$1", [second]);
      await engine.run(second);
      assert.equal(
        await count(state, "select count(*)::int n from acquisition_steps where request=$1", [second]),
        1,
        mode,
      );
      assert.ok(jobs.some((job) => job.request === second), mode);
      if (mode === "dead-worker") {
        assert.equal(
          await count(state, "select count(*)::int n from acquisition_steps where request=$1 and state='failed'", [first]),
          1,
        );
      }
    });
  }
});

test("a live quiet step or planned retry keeps the shared wait while expired or truly dead steps free it", async () => {
  for (const mode of ["live-checking", "planned-retry", "expired", "stale-dead"] as const) {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const first = await createRequest(state, yTitle, [1, 2, 3]);
      const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
      const jobs: Job[] = [];
      const transport: Transport = {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      };
      const engine = new Searches(state, transport, discoveryFor([yListing()]), async () => []);
      await engine.run(first);
      await engine.run(first);
      await engine.run(second);
      assert.equal(
        await count(state, "select count(*)::int n from acquisition_steps where request=$1", [second]),
        0,
      );
      if (mode === "live-checking") {
        await state.pool.query(
          "update acquisition_steps set state='checking',changed=now()-interval '10 minutes' where request=$1",
          [first],
        );
      } else if (mode === "planned-retry") {
        await state.pool.query(
          "update acquisition_steps set state='planned',failures=1,error='PROVIDER_TIMEOUT',changed=now()+interval '10 minutes' where request=$1",
          [first],
        );
      } else if (mode === "expired") {
        await state.pool.query(
          "update searches set phase='expired',expires=now()-interval '1 minute' where request=$1",
          [first],
        );
      } else {
        await state.pool.query(
          "update acquisition_steps set changed=now()-interval '31 minutes' where request=$1",
          [first],
        );
      }
      await state.pool.query("update searches set due=now() where request=$1", [second]);
      await engine.run(second);
      if (mode === "live-checking" || mode === "planned-retry") {
        assert.equal(
          await count(state, "select count(*)::int n from acquisition_steps where request=$1", [second]),
          0,
          mode + " took over a live shared step",
        );
        assert.equal(
          await count(state, "select count(*)::int n from acquisition_steps where request=$1 and state='failed'", [first]),
          0,
          mode + " failed a live shared step",
        );
      } else {
        assert.equal(
          await count(state, "select count(*)::int n from acquisition_steps where request=$1", [second]),
          1,
          mode + " did not free the second request",
        );
        assert.ok(jobs.some((job) => job.request === second), mode);
        assert.equal(
          await count(state, "select count(*)::int n from acquisition_steps where request=$1 and state='failed'", [first]),
          1,
          mode + " did not fail the dead step",
        );
      }
    });
  }
});

test("different works and runs with similar names never share a stored file", async () => {
  await withSchema(async (state) => {
    const zombie: Title = {
      id: "comic:marvel-zombies",
      name: "Marvel Zombies",
      year: 2006,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 5,
    };
    const zombie2: Title = {
      id: "comic:marvel-zombies-2",
      name: "Marvel Zombies 2",
      year: 2007,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 5,
    };
    const hawkeye2012: Title = {
      id: "comic:hawkeye-2012",
      name: "Hawkeye",
      year: 2012,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 22,
    };
    const hawkeye2016: Title = {
      id: "comic:hawkeye-2016",
      name: "Hawkeye",
      year: 2016,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 16,
    };
    for (const title of [zombie, zombie2, hawkeye2012, hawkeye2016]) await insertTitle(state, title);
    // Seed an available stored collection for the first work only.
    for (const [title, edition] of [
      [zombie, "listing-collection-1-5"],
      [hawkeye2012, "listing-collection-1-22"],
    ] as const) {
      const parent = (
        await state.pool.query(
          "insert into assets(title,season,unit,state,filename,hash,report) values($1,1,1,'available',$2,$3,'{}'::jsonb) returning id",
          [title.id, "Library/pack.cbz", "hash-" + title.id],
        )
      ).rows[0].id as string;
      await state.pool.query(
        "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,'pack.cbz',1000,'{}'::jsonb,1,$3)",
        [parent, "hash-" + title.id, edition],
      );
      const request = await createRequest(state, title, [1]);
      const release = listing(
        title.id === zombie.id
          ? "Marvel Zombies #1-5 (2006)"
          : "Hawkeye #1-22 (2012)",
        title.id === zombie.id ? "/other-comics/marvel-zombies/" : "/other-comics/hawkeye-2012/",
      );
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,accepted,attempt) values($1,'seed',$2,'{}'::jsonb,true,1)",
        [request, JSON.stringify(release)],
      );
      await state.pool.query(
        "insert into acquisition_steps(asset,request,key,state) values($1,$2,'seed','bound')",
        [parent, request],
      );
    }
    const jobs: Job[] = [];
    const transport: Transport = {
      async transfer(job) {
        jobs.push(job);
        return "bound";
      },
      async stop() {},
    };
    for (const [title, name, ref] of [
      [zombie2, "Marvel Zombies 2 #1-5 (2007)", "/other-comics/marvel-zombies-2/"],
      [hawkeye2016, "Hawkeye #1-16 (2016)", "/other-comics/hawkeye-2016/"],
    ] as const) {
      const request = await createRequest(state, title, [1, 2, 3, 4, 5]);
      const engine = new Searches(
        state,
        transport,
        discoveryFor([listing(name, ref)]),
        async () => [],
      );
      await engine.run(request);
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      assert.ok(jobs.some((job) => job.request === request), name);
      assert.equal(
        await count(
          state,
          "select count(*)::int n from assets where title=$1 and covered_by is not null",
          [title.id],
        ),
        0,
        name,
      );
    }
  });
});

test("an issue the user already has is not downloaded again or replaced", async () => {
  await withSchema(async (state) => {
    await insertTitle(state, yTitle);
    const request = await createRequest(state, yTitle, [1, 2, 3]);
    const existing = (
      await state.pool.query(
        "update assets set state='available',filename='Library/y-001.cbz',hash='existing-hash',report='{\"keep\":true}'::jsonb where title=$1 and season=1 and unit=1 returning id",
        [yTitle.id],
      )
    ).rows[0].id as string;
    await state.pool.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,'existing-hash','y-001.cbz',100,'{}'::jsonb)",
      [existing],
    );
    const jobs: Job[] = [];
    const transport: Transport = {
      async transfer(job) {
        jobs.push(job);
        return "bound";
      },
      async stop() {},
    };
    const engine = new Searches(state, transport, discoveryFor([yListing()]), async () => []);
    await engine.run(request);
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    assert.equal(jobs.length, 1);
    assert.notEqual(jobs[0]!.asset, existing);
    const row = (
      await state.pool.query(
        "select state,filename,hash,report from assets where id=$1",
        [existing],
      )
    ).rows[0];
    assert.deepEqual(row, {
      state: "available",
      filename: "Library/y-001.cbz",
      hash: "existing-hash",
      report: { keep: true },
    });
    assert.equal(
      await count(state, "select count(*)::int n from acquisition_steps where asset=$1", [existing]),
      0,
    );
  });
});

test("all three real Y: The Last Man releases start in order and stop with a plain retry message", async () => {
  await withSchema(async (state) => {
    await insertTitle(state, yTitle);
    const first = await createRequest(state, yTitle, [1, 2, 3]);
    const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
    const hits = [
      listing("Y â€“ The Last Man Omnibus (Fan Made) (2019)", "/other-comics/y-omnibus/"),
      listing(
        "Y â€“ The Last Man #1 â€“ 60 + TPB Vol. 1 â€“ 10 + Extras (2003-2008)",
        "/other-comics/y-pack/",
      ),
      listing("Y â€“ The Last Man â€“ Book 1 â€“ 5 (2014-2015)", "/other-comics/y-books/"),
    ];
    const jobs: Job[] = [];
    const transport: Transport = {
      async transfer(job) {
        jobs.push(job);
        throw Error(
          /Omnibus/.test(job.rule.name)
            ? "CONTENT_WRONG_WORK"
            : /Book/.test(job.rule.name)
              ? "CONTENT_MISMATCH"
              : "CONTENT_INCOMPLETE",
        );
      },
      async stop() {},
    };
    const engine = new Searches(state, transport, discoveryFor(hits), async () => []);
    for (let round = 0; round < 12; round++) {
      await state.pool.query("update searches set due=now() where request=any($1::uuid[])", [
        [first, second],
      ]);
      await engine.run(first);
      await engine.run(second);
      const phases = (
        await state.pool.query(
          "select request,phase,summary from searches where request=any($1::uuid[])",
          [[first, second]],
        )
      ).rows as { request: string; phase: string; summary: string }[];
      if (phases.every((row) => row.phase === "waiting")) break;
    }
    assert.deepEqual(
      jobs.map((job) => job.rule.name),
      [
        "Y â€“ The Last Man Omnibus (Fan Made) (2019)",
        "Y â€“ The Last Man #1 â€“ 60 + TPB Vol. 1 â€“ 10 + Extras (2003-2008)",
        "Y â€“ The Last Man â€“ Book 1 â€“ 5 (2014-2015)",
      ],
    );
    const rows = (
      await state.pool.query(
        "select request,phase,summary from searches where request=any($1::uuid[])",
        [[first, second]],
      )
    ).rows as { request: string; phase: string; summary: string }[];
    for (const row of rows) {
      assert.equal(row.phase, "waiting");
      assert.match(row.summary, /Retrying daily|Will look again/);
    }
    assert.equal(await count(state, "select count(*)::int n from comic_intake_questions"), 0);
    assert.equal(
      await count(state, "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'", [first]),
      3,
    );
  });
});

test("another run evidence blocks yearless or later edition auto-start and prefers the dated right run", async () => {
  const bound = (jobs: Job[]): Transport => ({
    async transfer(job) {
      jobs.push(job);
      return "bound";
    },
    async stop() {},
  });
  const run = async (
    state: State,
    title: Title,
    units: number[],
    hits: ReturnType<typeof listing>[],
  ) => {
    await insertTitle(state, title);
    const request = await createRequest(state, title, units);
    const jobs: Job[] = [];
    const engine = new Searches(state, bound(jobs), discoveryFor(hits), async () => []);
    await engine.run(request);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    const accepted = (
      await state.pool.query(
        "select release->>'name' as name from discoveries where request=$1 and accepted",
        [request],
      )
    ).rows as { name: string }[];
    return { request, row, accepted, jobs };
  };
  const hawkeye = {
    id: "comic:hawkeye-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic" as const,
    aliases: [],
    finished: true,
    released: 22,
  };
  const hawkeyeUnits = Array.from({ length: 22 }, (_, i) => i + 1);
  await withSchema(async (state) => {
    const result = await run(state, hawkeye, hawkeyeUnits, [
      listing("Hawkeye #1-22 (2012-2015)", "/other-comics/hawkeye-2012/"),
      listing("Hawkeye #1-16 (2016)", "/other-comics/hawkeye-2016/"),
      listing("Hawkeye #1-22", "/other-comics/hawkeye-yearless/"),
    ]);
    assert.equal(result.row.phase, "transferring");
    assert.equal(result.accepted.length, 1);
    assert.equal(result.accepted[0]?.name, "Hawkeye #1-22 (2012-2015)");
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discoveries where request=$1 and decision->>'outcome'='reject' and release->>'name' like '%2016%'",
        [result.request],
      ),
      1,
    );
  });
  await withSchema(async (state) => {
    const result = await run(state, hawkeye, hawkeyeUnits, [
      listing("Hawkeye #1-16 (2016)", "/other-comics/hawkeye-2016/"),
      listing("Hawkeye #1-22", "/other-comics/hawkeye-yearless/"),
    ]);
    assert.equal(result.row.phase, "review");
    assert.equal(result.accepted.length, 0);
    assert.match(result.row.summary, /Automatic approval skipped/);
  });
  await withSchema(async (state) => {
    await insertTitle(state, {
      id: "comic:hawkeye-2016-db",
      name: "Hawkeye",
      year: 2016,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 16,
    });
    const result = await run(state, hawkeye, hawkeyeUnits, [
      listing("Hawkeye #1-22", "/other-comics/hawkeye-yearless/"),
    ]);
    assert.equal(result.row.phase, "review");
    assert.equal(result.accepted.length, 0);
  });
  await withSchema(async (state) => {
    const result = await run(state, hawkeye, hawkeyeUnits, [
      listing("Hawkeye #1-21 (2012)", "/other-comics/hawkeye-1-21/"),
      listing("Hawkeye #1-22 (2012-2015)", "/other-comics/hawkeye-2012/"),
    ]);
    assert.equal(result.row.phase, "transferring");
    assert.equal(result.accepted.length, 1);
    assert.equal(result.accepted[0]?.name, "Hawkeye #1-22 (2012-2015)");
  });
  await withSchema(async (state) => {
    const vader = {
      id: "comic:darth-vader-2015",
      name: "Darth Vader",
      year: 2015,
      kind: "comic" as const,
      aliases: [],
      finished: true,
      released: 25,
    };
    const result = await run(state, vader, [1, 2, 3], [
      listing("Darth Vader Omnibus (2025)", "/other-comics/vader-omnibus/"),
      listing("Darth Vader #1-25 (2020)", "/other-comics/vader-2020/"),
    ]);
    assert.equal(result.row.phase, "review");
    assert.equal(result.accepted.length, 0);
  });
  await withSchema(async (state) => {
    const result = await run(state, yTitle, [1, 2, 3], [
      listing("Y – The Last Man Omnibus (Fan Made)", "/other-comics/y-omnibus-noyear/"),
      listing("Y – The Last Man – Book 1 – 5 (2014-2015)", "/other-comics/y-books/"),
      listing(
        "Y – The Last Man #1 – 60 + TPB Vol. 1 – 10 + Extras (2003-2008)",
        "/other-comics/y-pack/",
      ),
    ]);
    assert.equal(result.row.phase, "transferring");
    assert.equal(result.accepted.length, 1);
    assert.match(result.accepted[0]?.name ?? "", /Omnibus \(Fan Made\)/);
  });
});

test("single issue starts, volume-less finished TPB starts, and five queued chosen editions still start", async () => {
  const bound = (jobs: Job[]): Transport => ({
    async transfer(job) {
      jobs.push(job);
      return "bound";
    },
    async stop() {},
  });
  const one = async (
    state: State,
    title: Title,
    units: number[],
    hits: ReturnType<typeof listing>[],
    chosen?: { name: string; year: number },
  ) => {
    await insertTitle(state, title);
    const request = await createRequest(state, title, units);
    if (chosen) {
      await state.pool.query(
        "update requests set auto_approve=true,auto_approve_basis='comic_choice' where id=$1",
        [request],
      );
      const parsed = parseListingName({
        provider: "getcomics",
        ref: hits[0]!.ref,
        name: chosen.name,
      });
      const intake = (
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,last_error,request,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'ready','exact',null,$4,1,now(),now()+interval '30 days') returning id",
          [title.name, title.name.toLowerCase().replace(/[^a-z0-9]/g, ""), "queued-" + crypto.randomUUID(), request],
        )
      ).rows[0].id as number;
      await state.pool.query(
        "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,issue,issue_from,issue_to,chosen) values($1,1,'getcomics',$2,$3,$4,$5,$6,null,null,null,null,true)",
        [
          intake,
          chosen.name,
          parsed?.series ?? title.name,
          chosen.year,
          hits[0]!.ref,
          parsed?.kind === "range" || parsed?.kind === "single" ? parsed.kind : "edition",
        ],
      );
    }
    const jobs: Job[] = [];
    const engine = new Searches(state, bound(jobs), discoveryFor(hits), async () => []);
    await engine.run(request);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    const accepted = (
      await state.pool.query(
        "select release->>'name' as name from discoveries where request=$1 and accepted",
        [request],
      )
    ).rows as { name: string }[];
    return { row, accepted };
  };
  const hawkeye = {
    id: "comic:hawkeye-single-2012",
    name: "Hawkeye",
    year: 2012,
    kind: "comic" as const,
    aliases: [],
    finished: true,
    released: 22,
  };
  await withSchema(async (state) => {
    const result = await one(state, hawkeye, [1], [
      listing("Hawkeye #1 (2012)", "/other-comics/hawkeye-1/"),
    ]);
    assert.equal(result.row.phase, "transferring");
    assert.equal(result.accepted[0]?.name, "Hawkeye #1 (2012)");
  });
  await withSchema(async (state) => {
    const result = await one(state, hawkeye, [1], [
      listing("Hawkeye #1-16 (2016)", "/other-comics/hawkeye-2016/"),
      listing("Hawkeye #1", "/other-comics/hawkeye-yearless/"),
    ]);
    assert.equal(result.row.phase, "review");
    assert.equal(result.accepted.length, 0);
  });
  const miracle = {
    id: "comic:mister-miracle-2017",
    name: "Mister Miracle",
    year: 2017,
    kind: "comic" as const,
    aliases: [],
    finished: true,
    released: 12,
  };
  await withSchema(async (state) => {
    const result = await one(state, miracle, Array.from({ length: 12 }, (_, i) => i + 1), [
      listing("Mister Miracle (TPB) (2019)", "/other-comics/miracle-tpb/"),
    ]);
    assert.equal(result.row.phase, "transferring");
    assert.equal(result.accepted[0]?.name, "Mister Miracle (TPB) (2019)");
  });
  await withSchema(async (state) => {
    const result = await one(state, miracle, Array.from({ length: 12 }, (_, i) => i + 1), [
      listing("Mister Miracle (TPB) (2019)", "/other-comics/miracle-tpb/"),
      listing("Mister Miracle Vol. 2 (TPB) (2020)", "/other-comics/miracle-v2/"),
    ]);
    assert.equal(result.row.phase, "review");
    assert.equal(result.accepted.length, 0);
  });
  await withSchema(async (state) => {
    const result = await one(state, miracle, Array.from({ length: 12 }, (_, i) => i + 1), [
      listing("Mister Miracle Vol. 1 (TPB) (2019)", "/other-comics/miracle-v1/"),
    ]);
    assert.notEqual(result.row.phase, "transferring");
    assert.equal(result.accepted.length, 0);
  });
  const queued: Array<[string, number, string]> = [
    [
      "Ultimate Fantastic Four Vol. 1 \u2013 11 (TPB)",
      2005,
      "Ultimate Fantastic Four Vol. 1 \u2013 11 (TPB) (2005-2009)",
    ],
    ["30 Days of Night (TPB)", 2002, "30 Days of Night (TPB) (2002)"],
    [
      "Young Avengers Ultimate Collection (TPB)",
      2010,
      "Young Avengers Ultimate Collection (TPB) (2010)",
    ],
    [
      "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
      2021,
      "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
    ],
    ["Mister Miracle (TPB)", 2019, "Mister Miracle (TPB) (2019)"],
  ];
  for (const [name, year, listingName] of queued) {
    await withSchema(async (state) => {
      const title: Title = {
        id: "comic:queued-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name,
        year,
        kind: "comic",
        aliases: [],
        finished: true,
        released: 12,
      };
      const result = await one(
        state,
        title,
        [1],
        [listing(listingName, "/other-comics/queued/")],
        { name: listingName, year },
      );
      assert.equal(result.row.phase, "transferring", name);
      assert.equal(result.accepted[0]?.name, listingName, name);
    });
  }
});

test("Y attempt 11 after midnight with 13 waiting comic lookups auto-starts the omnibus when never disabled", async () => {
  await withSchema(async (state) => {
    await insertTitle(state, yTitle);
    const request = await createRequest(state, yTitle, [1, 2, 3]);
    await state.pool.query(
      "update searches set enabled=false,attempt=11,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    for (let index = 0; index < 13; index++) {
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',1,now(),now()+interval '30 days')",
        ["Waiting Lookup " + index, "waitinglookup" + index, "lookup-" + index],
      );
    }
    for (const table of [
      "discovery_shared_budget",
      "acquisition_budget",
      "comic_intake_budget",
      "discovery_clock",
      "search_cache",
    ])
      await state.pool.query("delete from " + table);
    const http = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      return url.searchParams.get("feed") === "rss2"
        ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
        : new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch;
    const realDiscovery = new Discovery(state, http);
    const discovery = {
      collect: async (id: string) => {
        await realDiscovery.fetchPage(
          id,
          "getcomics-rss",
          "https://getcomics.org/?s=Y+The+Last+Man&feed=rss2",
          () => [],
        );
        return {
          hits: [listing("Y \u2013 The Last Man Omnibus (Fan Made) (2019)", "/other-comics/y-omnibus/")],
          notes: [],
        };
      },
    } as unknown as ConstructorParameters<typeof Searches>[2];
    const jobs: Job[] = [];
    const engine = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      },
      discovery,
      async () => [],
    );
    for (let round = 0; round < 3; round++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
    }
    assert.ok(jobs.some((job) => job.request === request), "omnibus transfer did not start");
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discoveries where request=$1 and accepted and not rejected and release->>'ref'=$2",
        [request, "/other-comics/y-omnibus/"],
      ),
      1,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discovery_shared_budget where provider='getcomics:repeat' and day=current_date and used>0",
      ),
      1,
    );
  });
});

test("explicit user disable, cancel or stop never auto-starts a complete comic match", async () => {
  for (const mode of ["disabled", "cancelled", "stopped"] as const) {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const request = await createRequest(state, yTitle, [1, 2, 3]);
      await state.pool.query(
        "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      if (mode === "disabled") {
        const revision = (
          await state.pool.query("select revision from searches where request=$1", [request])
        ).rows[0].revision as number;
        assert.match(
          await state.tx((db) => control(db, "local", `/unacquire ${request.slice(0, 8)} ${revision}`)),
          /disabled/i,
        );
        await state.pool.query("update searches set due=now() where request=$1", [request]);
      } else if (mode === "cancelled") {
        await state.pool.query("update searches set enabled=false where request=$1", [request]);
        await state.tx((db) => control(db, "local", `/cancel ${request.slice(0, 8)}`));
      } else {
        await state.pool.query("update searches set enabled=false where request=$1", [request]);
        const asset = (
          await state.pool.query(
            "select id from assets where title=$1 and season=1 and unit=1",
            [yTitle.id],
          )
        ).rows[0].id as string;
        await state.pool.query(
          "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source) values($1,'stopped','{}'::jsonb,'{}'::jsonb,1,true,'user')",
          [request],
        );
        await state.pool.query(
          "insert into acquisition_steps(asset,request,key,state,error) values($1,$2,'stopped','prestopped','CANCELLED')",
          [asset, request],
        );
      }
      const jobs: Job[] = [];
      const engine = new Searches(
        state,
        {
          async transfer(job) {
            jobs.push(job);
            return "pending";
          },
          async stop() {},
        },
        discoveryFor([
          listing("Y \u2013 The Last Man Omnibus (Fan Made) (2019)", "/other-comics/y-omnibus/"),
        ]),
        async () => [],
      );
      for (let round = 0; round < 3; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
      }
      assert.equal(jobs.length, 0, mode + " must not start a transfer");
      assert.equal(
        await count(
          state,
          "select count(*)::int n from acquisition_steps where request=$1 and state in ('planned','downloading','checking','staging','bound')",
          [request],
        ),
        0,
        mode + " must not start a step",
      );
      if (mode === "cancelled") {
        assert.equal(
          (await state.pool.query("select phase from searches where request=$1", [request]))
            .rows[0].phase,
          "cancelled",
        );
      }
      if (mode === "stopped") {
        assert.match(
          String(
            (
              await state.pool.query("select summary from searches where request=$1", [request])
            ).rows[0].summary,
          ),
          /Staging was stopped/,
        );
      }
    });
  }
});

test("after midnight 13 comic lookups and two Y repeats all get searches oldest first", async () => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  try {
  await withSchema(async (state) => {
    await insertTitle(state, yTitle);
    const older = await createRequest(state, yTitle, [1, 2, 3]);
    const newer = await createRequest(state, yTitle, [4, 5, 6]);
    await state.pool.query("update requests set created=now()-interval '2 hours' where id=$1", [
      older,
    ]);
    await state.pool.query("update requests set created=now()-interval '1 hour' where id=$1", [
      newer,
    ]);
    await state.pool.query(
      "update searches set enabled=false,attempt=5,phase='waiting',due=now()-interval '2 hours',expires=now()+interval '30 days' where request=$1",
      [older],
    );
    await state.pool.query(
      "update searches set enabled=false,attempt=5,phase='waiting',due=now()-interval '1 hour',expires=now()+interval '30 days' where request=$1",
      [newer],
    );
    const intakeIds: number[] = [];
    for (let index = 0; index < 13; index++) {
      const id = (
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires,created) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',1,now(),now()+interval '30 days',now()-interval '4 hours'+($4 * interval '1 second')) returning id",
          ["Waiting Lookup " + index, "waitinglookup" + index, "lookup-" + index, index],
        )
      ).rows[0].id as number;
      intakeIds.push(id);
    }
    for (const table of [
      "discovery_shared_budget",
      "acquisition_budget",
      "comic_intake_budget",
      "discovery_clock",
      "search_cache",
    ])
      await state.pool.query("delete from " + table);
    const fetched: string[] = [];
    const http = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      fetched.push(url.href);
      if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
      return url.searchParams.get("feed") === "rss2"
        ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
        : new Response("<html><body>No results</body></html>", { status: 200 });
    }) as typeof fetch;
    const realDiscovery = new Discovery(state, http);
    const engine = new Searches(
      state,
      { async transfer() { return "pending"; }, async stop() {} },
      realDiscovery,
      async () => [],
    );
    const due = (await engine.due()).map((row) => row.request);
    assert.deepEqual(due, [older, newer]);
    for (const request of due) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      const before = fetched.filter((href) => !href.includes("Waiting+Lookup+")).length;
      await engine.run(request);
      const after = fetched.filter((href) => !href.includes("Waiting+Lookup+")).length;
      assert.ok(after > before, "Y repeat must get a real provider search: " + request);
    }
    for (const request of [older, newer]) {
      const first = (
        await state.pool.query(
          "select min(id) as id, count(*)::int as n from search_log where request=$1 and code='QUERY'",
          [request],
        )
      ).rows[0] as { id: number | null; n: number };
      assert.ok(first.n > 0, "missing queries for " + request);
    }
    const olderFirst = (
      await state.pool.query(
        "select min(id) as id from search_log where request=$1 and code='QUERY'",
        [older],
      )
    ).rows[0].id as number;
    const newerFirst = (
      await state.pool.query(
        "select min(id) as id from search_log where request=$1 and code='QUERY'",
        [newer],
      )
    ).rows[0].id as number;
    assert.ok(olderFirst < newerFirst, "oldest Y repeat must be served first");
    for (const [index, intakeId] of intakeIds.entries()) {
      await realDiscovery.fetchPage(
        { comicIntake: intakeId },
        "getcomics-rss",
        `https://getcomics.org/?s=Waiting+Lookup+${index}&feed=rss2`,
        () => [],
      );
      await state.pool.query("update comic_intakes set state='ready' where id=$1", [intakeId]);
    }
    assert.equal(
      fetched.filter((href) => href.includes("s=Waiting+Lookup+")).length,
      13,
      "every waiting comic lookup must get a search",
    );
    const budgets = (
      await state.pool.query(
        "select provider,used from discovery_shared_budget where provider in ('getcomics','getcomics:new','getcomics:repeat') and day=current_date",
      )
    ).rows as { provider: string; used: number }[];
    const total = budgets.find((row) => row.provider === "getcomics")?.used ?? 0;
    assert.ok(total > 13 && total <= 90, "daily budget total " + total);
    assert.ok(
      (budgets.find((row) => row.provider === "getcomics:repeat")?.used ?? 0) <= 30,
      "repeat pool must stay capped at one third",
    );
  });
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("limited Nyaa search names Nyaa in the budget message", async () => {
  await withSchema(async (state) => {
    const title: Title = {
      id: "mangabaka:blame-budget",
      name: "BLAME!",
      year: 1997,
      kind: "manga",
      aliases: [],
      finished: true,
      released: 66,
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1, 2, 3]);
    await state.pool.query("update searches set attempt=5,phase='searching',due=now() where request=$1", [
      request,
    ]);
    const discovery = {
      collect: async (id: string) => {
        await state.pool.query(
          "insert into search_log(request,code,detail) values($1,'QUERY',$2)",
          [id, ["nyaa-rss", "BLAME!", "BUDGET"].join(" \u00b7 ")],
        );
        return { hits: [], notes: [] };
      },
    } as unknown as ConstructorParameters<typeof Searches>[2];
    const engine = new Searches(
      state,
      { async transfer() { return "pending"; }, async stop() {} },
      discovery,
      async () => [],
    );
    await engine.run(request);
    const row = (
      await state.pool.query("select phase,summary from searches where request=$1", [request])
    ).rows[0] as { phase: string; summary: string };
    assert.equal(row.phase, "waiting");
    assert.match(row.summary, /Limited search: daily Nyaa search limit reached/);
    assert.doesNotMatch(row.summary, /GetComics/);
  });
});

test("live MONSTERS (2021) markerless one-book starts automatically and explicit approval starts it", async () => {
  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:monsters:2021",
      name: "MONSTERS",
      year: 2021,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1]);
    await state.pool.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
      [request],
    );
    await state.pool.query(
      "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    const release = {
      provider: "getcomics",
      ref: "/other-comics/monsters-2021/",
      name: "MONSTERS (2021)",
      mirrors: ["intermediate page", "pixeldrain:dygvLP19"],
    };
    const jobs: Job[] = [];
    const engine = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      },
      { collect: async () => ({ hits: [release], notes: [] }) } as never,
      async () => [],
    );
    for (let round = 0; round < 3; round++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
    }
    assert.ok(jobs.length >= 1, "markerless single book should start");
    assert.match(String(jobs[0]?.rule.name ?? ""), /^MONSTERS \(2021\)$/);
    assert.equal(
      await count(
        state,
        "select count(*)::int n from search_log where request=$1 and code='AUTO_APPROVED'",
        [request],
      ),
      1,
    );
  });
  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:monsters:2021",
      name: "MONSTERS",
      year: 2021,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1]);
    const key = "2c26517d8268a1477fb4aec1";
    const release = {
      provider: "getcomics",
      ref: "/other-comics/monsters-2021/",
      name: "MONSTERS (2021)",
      mirrors: ["intermediate page", "pixeldrain:dygvLP19"],
    };
    await state.pool.query(
      "insert into discoveries(request,key,release,decision,attempt) values($1,$2,$3,$4,1)",
      [
        request,
        key,
        JSON.stringify(release),
        JSON.stringify({
          key,
          outcome: "review",
          reasons: ["unknown coverage"],
          units: [],
        }),
      ],
    );
    await state.pool.query(
      "update searches set enabled=false,attempt=1,phase='review',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    assert.match(
      await state.tx((db) => control(db, "local", `/approve ${request.slice(0, 8)} ${key}`)),
      /^Approved /,
    );
    const jobs: Job[] = [];
    const engine = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      },
      { collect: async () => ({ hits: [], notes: [] }) } as never,
      async () => [],
    );
    await state.pool.query("update searches set due=now() where request=$1", [request]);
    await engine.run(request);
    assert.ok(jobs.length >= 1, "explicit approval should start the right work");
    assert.equal(
      await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [request]),
      1,
    );
  });
});

test("live Marvel Zombies failed chosen listing lets the next verified complete copy start", async () => {
  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:marvelzombies:2005",
      name: "Marvel Zombies",
      year: 2005,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1]);
    await state.pool.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
      [request],
    );
    const intake = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,request,attempts,next_attempt,expires) values('local','Marvel Zombies','marvelzombies','{\"kind\":\"comic\",\"year\":2005,\"issueFrom\":1,\"issueTo\":5}'::jsonb,'marvel-zombies-live','ready','exact',$1,1,now(),now()+interval '30 days') returning id",
        [request],
      )
    ).rows[0].id as number;
    const chosenName =
      "Marvel Zombies (+Extras) (Story Arc \u2013 Chronological Order) (2005-2006)";
    const chosenRef = "/marvel/marvel-zombies-extras-story-arc-chronological-order/";
    await state.pool.query(
      "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,chosen) values($1,1,'getcomics',$2,'Marvel Zombies',2005,$3,'edition','Extras + Story Arc',true)",
      [intake, chosenName, chosenRef],
    );
    await state.pool.query(
      "update searches set attempt=2,phase='transferring',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    const chosenRelease = {
      provider: "getcomics",
      ref: chosenRef,
      name: chosenName,
      bytes: 1700000000,
      issuer: "The Comic Guy",
    };
    const completeRelease = {
      provider: "getcomics",
      ref: "/marvel/marvel-zombies-the-complete-collection-vol-1-2-2013-2014/",
      name: "Marvel Zombies \u2013 The Complete Collection Vol. 1 \u2013 3 (2013-2014)",
      bytes: 2300000000,
      issuer: "The Comic Guy",
    };
    const otherRun = {
      provider: "getcomics",
      ref: "/marvel/marvel-zombies-war-zone-1-2026/",
      name: "Marvel Zombies \u2013 War Zone #1 (2026)",
      bytes: 36000000,
      issuer: "The Comic Guy",
    };
    const rows: Array<[string, object, boolean, string | null, object]> = [
      [
        "caa2cefa5f544f6a36cb79d3",
        chosenRelease,
        true,
        "auto",
        { key: "caa2cefa5f544f6a36cb79d3", outcome: "review", reasons: ["unknown coverage"], units: [] },
      ],
      [
        "4d48bf13e6a1f3a67c5b48e9",
        completeRelease,
        false,
        null,
        {
          key: "4d48bf13e6a1f3a67c5b48e9",
          outcome: "review",
          reasons: [
            "spin-off or different title",
            "needs authorized file manifest",
            "ranking: comic \u00b7 standard edition",
            "edition/volume mapping uncertain; confirmation required before download",
          ],
          units: [],
        },
      ],
      [
        "7409289437a58eb2cfeabb20",
        otherRun,
        false,
        null,
        {
          key: "7409289437a58eb2cfeabb20",
          outcome: "reject",
          reasons: ["spin-off or different title", "wrong year or run"],
          units: [1],
        },
      ],
    ];
    for (const [key, release, rejected, source, decision] of rows)
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source) values($1,$2,$3,$4,2,$5,$6)",
        [request, key, JSON.stringify(release), JSON.stringify(decision), rejected, source],
      );
    const jobs: Job[] = [];
    const engine = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      },
      { collect: async () => ({ hits: [], notes: [] }) } as never,
      async () => [],
    );
    for (let round = 0; round < 3; round++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
    }
    assert.ok(jobs.length >= 1, "replacement complete copy should start");
    assert.match(
      String(jobs[0]?.rule.name ?? ""),
      /The Complete Collection Vol\. 1/,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discoveries where request=$1 and key='4d48bf13e6a1f3a67c5b48e9' and accepted",
        [request],
      ),
      1,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discoveries where request=$1 and key='caa2cefa5f544f6a36cb79d3' and rejected",
        [request],
      ),
      1,
    );
  });
});

test("failed chosen copy never lets a yearless Hawkeye run bypass the 2016 run check", async () => {
  await withSchema(async (state) => {
    const hawkeye2012: Title = {
      id: "comic:hawkeye-2012",
      name: "Hawkeye",
      year: 2012,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 22,
    };
    const hawkeye2016: Title = {
      id: "comic:hawkeye-2016",
      name: "Hawkeye",
      year: 2016,
      kind: "comic",
      aliases: [],
      finished: true,
      released: 16,
    };
    await insertTitle(state, hawkeye2012);
    await insertTitle(state, hawkeye2016);
    const units = Array.from({ length: 22 }, (_, index) => index + 1);
    const request = await createRequest(state, hawkeye2012, units);
    await state.pool.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
      [request],
    );
    const intake = (
      await state.pool.query(
        "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,request,attempts,next_attempt,expires) values('local','Hawkeye','hawkeye','{\"kind\":\"comic\",\"year\":2012,\"issueFrom\":1,\"issueTo\":22}'::jsonb,'hawkeye-2012','ready','exact',$1,1,now(),now()+interval '30 days') returning id",
        [request],
      )
    ).rows[0].id as number;
    const chosenName = "Hawkeye #1-22 (2012-2015)";
    const chosenRef = "/marvel/hawkeye-1-22/";
    await state.pool.query(
      "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,issue_from,issue_to,chosen) values($1,1,'getcomics',$2,'Hawkeye',2012,$3,'range',null,1,22,true)",
      [intake, chosenName, chosenRef],
    );
    await state.pool.query(
      "update searches set attempt=2,phase='transferring',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    const rows: Array<[string, object, boolean, string | null, object]> = [
      [
        "aaaaaaaaaaaaaaaaaaaaaaaa",
        {
          provider: "getcomics",
          ref: chosenRef,
          name: chosenName,
          bytes: 1800000000,
          issuer: "The Comic Guy",
        },
        true,
        "auto",
        {
          key: "aaaaaaaaaaaaaaaaaaaaaaaa",
          outcome: "review",
          reasons: ["unknown coverage"],
          units: [],
        },
      ],
      [
        "bbbbbbbbbbbbbbbbbbbbbbbb",
        {
          provider: "getcomics",
          ref: "/marvel/hawkeye-yearless-1-22/",
          name: "Hawkeye #1-22",
          bytes: 1800000000,
          issuer: "The Comic Guy",
        },
        false,
        null,
        {
          key: "bbbbbbbbbbbbbbbbbbbbbbbb",
          outcome: "review",
          reasons: ["needs authorized file manifest"],
          units: [],
        },
      ],
    ];
    for (const [key, release, rejected, source, decision] of rows)
      await state.pool.query(
        "insert into discoveries(request,key,release,decision,attempt,rejected,reject_source) values($1,$2,$3,$4,2,$5,$6)",
        [request, key, JSON.stringify(release), JSON.stringify(decision), rejected, source],
      );
    const jobs: Job[] = [];
    const engine = new Searches(
      state,
      {
        async transfer(job) {
          jobs.push(job);
          return "pending";
        },
        async stop() {},
      },
      { collect: async () => ({ hits: [], notes: [] }) } as never,
      async () => [],
    );
    for (let round = 0; round < 3; round++) {
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      const phase = (
        await state.pool.query("select phase from searches where request=$1", [request])
      ).rows[0]?.phase;
      if (phase === "review" || jobs.length > 0) break;
    }
    assert.equal(jobs.length, 0, "yearless Hawkeye run must not start while the 2016 run exists");
    assert.equal(
      await count(
        state,
        "select count(*)::int n from discoveries where request=$1 and key='bbbbbbbbbbbbbbbbbbbbbbbb' and accepted",
        [request],
      ),
      0,
    );
    assert.equal(
      await count(
        state,
        "select count(*)::int n from searches where request=$1 and phase='review'",
        [request],
      ),
      1,
    );
  });
});

test("budget-share waiter is scheduled again the same day and succeeds after lending", async () => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  try {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const request = await createRequest(state, yTitle, [1, 2, 3]);
      await state.pool.query(
        "update searches set attempt=0,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      for (let index = 0; index < 13; index++) {
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',1,now(),now()+interval '30 days')",
          ["Waiting Lookup " + index, "waitinglookup" + index, "waiting-share-" + index],
        );
      }
      const fetched: string[] = [];
      const http = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        fetched.push(url.href);
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return url.searchParams.get("feed") === "rss2"
          ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
          : new Response("<html><body>No results</body></html>", { status: 200 });
      }) as typeof fetch;
      const engine = new Searches(
        state,
        { async transfer() { return "pending"; }, async stop() {} },
        new Discovery(state, http),
        async () => [],
      );
      await engine.run(request);
      const waiting = (
        await state.pool.query(
          "select phase,summary,extract(epoch from (due-now()))::int as delay from searches where request=$1",
          [request],
        )
      ).rows[0] as { phase: string; summary: string; delay: number };
      assert.equal(waiting.phase, "waiting");
      assert.match(waiting.summary, /reserved for other work/);
      assert.ok(waiting.delay > 0 && waiting.delay <= 120, String(waiting.delay));
      const before = fetched.length;
      await state.pool.query("update comic_intakes set state='ready' where actor='local'");
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      assert.ok(fetched.length > before, "waiting lookup should retry and search same day");
      const latest = (
        await state.pool.query(
          "select detail from search_log where request=$1 and code='QUERY' order by id desc limit 1",
          [request],
        )
      ).rows[0] as { detail: string } | undefined;
      assert.ok(latest);
      assert.doesNotMatch(latest.detail, /BUDGET(_SHARE)?$/);
    });
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("Y: The Last Man shared search auto-starts, checks the download and stores one book path for both open requests", async () => {
  const hits = [
    listing("Y \u2013 The Last Man Omnibus (Fan Made) (2019)", "/other-comics/y-omnibus/"),
    listing(
      "Y \u2013 The Last Man #1 \u2013 60 + TPB Vol. 1 \u2013 10 + Extras (2003-2008)",
      "/other-comics/y-pack/",
    ),
    listing("Y \u2013 The Last Man \u2013 Book 1 \u2013 5 (2014-2015)", "/other-comics/y-books/"),
  ];
  const omnibusExtras = await makeOmnibusWithExtras("Y: The Last Man", 2002, 900);
  const packArchive = await makePack("Y: The Last Man", 2002, 900);
  const booksArchive = await makeBooksPack("Y: The Last Man", 2002);
  for (const mode of ["omnibus-extras", "damaged-omnibus"] as const) {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const first = await createRequest(state, yTitle, [1, 2, 3]);
      const second = await createRequest(state, yTitle, Array.from({ length: 57 }, (_, i) => i + 4));
      const { base, storage } = await storageFixture([yTitle]);
      const pipeline = new Pipeline(state, { verify: async () => true } as never);
      (pipeline as unknown as { storage: Storage }).storage = storage;
      const downloads: Record<string, number> = {};
      const omnibusArchive =
        mode === "omnibus-extras" ? omnibusExtras : Buffer.from("damaged omnibus archive");
      const http = multiArchiveHttp(
        [
          { ref: "/other-comics/y-omnibus/", id: "Omni0001", archive: omnibusArchive },
          { ref: "/other-comics/y-pack/", id: "Pack0001", archive: packArchive },
          { ref: "/other-comics/y-books/", id: "Books001", archive: booksArchive },
        ],
        downloads,
      );
      const engine = new Searches(
        state,
        new Acquisition(state, storage, undefined, http),
        discoveryFor(hits),
        async () => [],
      );
      try {
        await settle(engine, state, pipeline, [first, second]);
        assert.equal(
          await count(state, "select count(*)::int n from searches where phase='complete'"),
          2,
          mode,
        );
        assert.equal(
          await count(state, "select count(*)::int n from comic_intake_questions"),
          0,
          mode + " must not ask a question",
        );
        assert.equal(downloads.Omni0001, 1, mode + " omnibus download count");
        assert.equal(
          downloads.Pack0001 ?? 0,
          mode === "omnibus-extras" ? 0 : 1,
          mode + " #1-60 download count",
        );
        assert.equal(downloads.Books001 ?? 0, 0, mode + " Books 1-5 download count");
        assert.equal(
          await count(
            state,
            "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
            [yTitle.id],
          ),
          1,
          mode + " must store one copy",
        );
        const stored = (
          await state.pool.query(
            "select distinct filename from assets where title=$1 and state='available' and filename is not null",
            [yTitle.id],
          )
        ).rows as { filename: string }[];
        assert.equal(stored.length, 1, mode + " must have one stored book path");
        assert.equal(existsSync(stored[0]!.filename), true, mode + " stored path exists");
        assert.equal(
          await count(
            state,
            "select count(*)::int n from assets where title=$1 and state='available' and covered_by is not null",
            [yTitle.id],
          ),
          59,
          mode + " covers every requested issue",
        );
        const accepted = (
          await state.pool.query(
            "select distinct release->>'ref' as ref from discoveries where accepted and not rejected order by ref",
          )
        ).rows as { ref: string }[];
        assert.deepEqual(
          accepted.map((row) => row.ref),
          [mode === "omnibus-extras" ? "/other-comics/y-omnibus/" : "/other-comics/y-pack/"],
          mode + " selected listing",
        );
      } finally {
        await pipeline.close();
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  const tinyPage = await sharp({
    create: { width: 120, height: 180, channels: 3, background: { r: 60, g: 90, b: 120 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  const liveShapes: Array<{
    id: string;
    name: string;
    year: number;
    series: string;
    seriesYear: number;
    volumeYear: number;
    pages: number;
    issues: number;
    listingName: string;
  }> = [
    {
      id: "uff-live",
      name: "Ultimate Fantastic Four Vol. 1 \u2013 11 (TPB)",
      year: 2005,
      series: "Ultimate Fantastic Four",
      seriesYear: 2005,
      volumeYear: 2005,
      pages: 1540,
      issues: 11,
      listingName: "Ultimate Fantastic Four Vol. 1 \u2013 11 (TPB) (2005-2009)",
    },
    {
      id: "30-live",
      name: "30 Days of Night (TPB)",
      year: 2002,
      series: "30 Days of Night",
      seriesYear: 2002,
      volumeYear: 2002,
      pages: 100,
      issues: 3,
      listingName: "30 Days of Night (TPB) (2002)",
    },
    {
      id: "ya-live",
      name: "Young Avengers Ultimate Collection (TPB)",
      year: 2010,
      series: "Young Avengers",
      seriesYear: 2005,
      volumeYear: 2005,
      pages: 350,
      issues: 12,
      listingName: "Young Avengers Ultimate Collection (TPB) (2010)",
    },
    {
      id: "hawk-live",
      name: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB)",
      year: 2021,
      series: "Hawkeye",
      seriesYear: 2012,
      volumeYear: 2012,
      pages: 500,
      issues: 22,
      listingName: "Hawkeye by Fraction & Aja \u2013 The Saga of Barton and Bishop (TPB) (2021)",
    },
    {
      id: "mm-live",
      name: "Mister Miracle (TPB)",
      year: 2019,
      series: "Mister Miracle",
      seriesYear: 2017,
      volumeYear: 2017,
      pages: 320,
      issues: 12,
      listingName: "Mister Miracle (TPB) (2019)",
    },
  ];
  for (const shape of liveShapes) {
    await withSchema(async (state) => {
      const title: Title = {
        id: "comic:live-" + shape.id,
        name: shape.name,
        year: shape.year,
        kind: "comic",
        aliases: [],
        finished: true,
        released: shape.issues,
      };
      await insertTitle(state, title);
      const request = await createRequest(state, title, [1]);
      const ref = `/dc/${shape.id}/`;
      const hit = listing(shape.listingName, ref);
      await state.pool.query(
        "update requests set auto_approve=true,auto_approve_basis='comic_choice' where id=$1",
        [request],
      );
      const parsed = parseListingName({
        provider: "getcomics",
        ref,
        name: shape.listingName,
      });
      const intake = (
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,last_error,request,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'ready','exact',null,$4,1,now(),now()+interval '30 days') returning id",
          [title.name, title.name.toLowerCase().replace(/[^a-z0-9]/g, ""), "queued-" + crypto.randomUUID(), request],
        )
      ).rows[0].id as number;
      await state.pool.query(
        "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,issue,issue_from,issue_to,chosen) values($1,1,'getcomics',$2,$3,$4,$5,$6,null,null,null,null,true)",
        [
          intake,
          shape.listingName,
          parsed?.series ?? title.name,
          shape.year,
          ref,
          parsed?.kind === "range" || parsed?.kind === "single" ? parsed.kind : "edition",
        ],
      );
      const files: Record<string, Uint8Array> = {};
      for (let page = 1; page <= shape.pages; page++)
        files[String(page).padStart(4, "0") + ".jpg"] = tinyPage;
      files["ComicInfo.xml"] = strToU8(
        `<ComicInfo><Series>${shape.series}</Series><Number>1</Number><Year>${shape.seriesYear}</Year><Volume>${shape.volumeYear}</Volume><PageCount>${shape.pages}</PageCount><LanguageISO>en</LanguageISO></ComicInfo>`,
      );
      const archive = Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
      const { base, storage } = await storageFixture([title]);
      const pipeline = new Pipeline(state, { verify: async () => true } as never);
      (pipeline as unknown as { storage: Storage }).storage = storage;
      const downloads: Record<string, number> = {};
      const http = multiArchiveHttp(
        [{ ref, id: "Live" + shape.id, archive }],
        downloads,
      );
      const engine = new Searches(
        state,
        new Acquisition(state, storage, undefined, http),
        discoveryFor([hit]),
        async () => [],
      );
      try {
        await settle(engine, state, pipeline, [request]);
        assert.equal(
          await count(state, "select count(*)::int n from searches where phase='complete'"),
          1,
          shape.id + " must complete",
        );
        assert.equal(
          await count(state, "select count(*)::int n from comic_intake_questions"),
          0,
          shape.id + " must not ask a question",
        );
        assert.equal(downloads["Live" + shape.id], 1, shape.id + " download count");
        assert.equal(
          await count(
            state,
            "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
            [title.id],
          ),
          1,
          shape.id + " must store one copy",
        );
        const stored = (
          await state.pool.query(
            "select distinct filename from assets where title=$1 and state='available' and filename is not null",
            [title.id],
          )
        ).rows as { filename: string }[];
        assert.equal(stored.length, 1, shape.id + " must have one stored book path");
        assert.equal(existsSync(stored[0]!.filename), true, shape.id + " stored path exists");
        const { pages } = await inspectBook(await readFile(stored[0]!.filename));
        assert.equal(pages, shape.pages, shape.id + " stored page count");
        assert.equal(
          await count(
            state,
            "select count(*)::int n from discoveries where request=$1 and accepted and release->>'name'=$2",
            [request, shape.listingName],
          ),
          1,
          shape.id + " chosen listing accepted",
        );
      } finally {
        await pipeline.close();
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }
});

test("new lookup refused by BUDGET_SHARE stays new, logs one line and retries the same day", async () => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  try {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const request = await createRequest(state, yTitle, [1, 2, 3]);
      await state.pool.query(
        "update searches set attempt=0,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      for (let index = 0; index < 22; index++) {
        await state.pool.query(
          "insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,attempts,next_attempt,expires) values('local',$1,$2,'{\"kind\":\"comic\"}'::jsonb,$3,'pending',2,date_trunc('day',now())+interval '12 hours',now()+interval '30 days')",
          ["Waiting Share " + index, "waitingshare" + index, "waiting-share-" + index],
        );
      }
      await state.pool.query(
        "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,70),('getcomics:new',current_date,30),('getcomics:repeat',current_date,3)",
      );
      const fetched: string[] = [];
      const http = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        fetched.push(url.href);
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return url.searchParams.get("feed") === "rss2"
          ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
          : new Response("<html><body>No results</body></html>", { status: 200 });
      }) as typeof fetch;
      const engine = new Searches(
        state,
        { async transfer() { return "pending"; }, async stop() {} },
        new Discovery(state, http),
        async () => [],
      );
      await engine.run(request);
      const waiting = (
        await state.pool.query(
          "select phase,summary,attempt,extract(epoch from (due-now()))::int as delay from searches where request=$1",
          [request],
        )
      ).rows[0] as { phase: string; summary: string; attempt: number; delay: number };
      assert.equal(waiting.phase, "waiting");
      assert.match(waiting.summary, /reserved for other work/);
      assert.equal(waiting.attempt, 0, "refused new lookup must not become a repeat");
      assert.ok(waiting.delay > 0 && waiting.delay <= 120, String(waiting.delay));
      assert.equal(fetched.length, 0);
      assert.equal(
        await count(state, "select count(*)::int n from search_log where request=$1", [request]),
        1,
        "one line for the waiting state change",
      );
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      assert.equal(fetched.length, 0);
      assert.equal(
        await count(state, "select count(*)::int n from search_log where request=$1", [request]),
        1,
        "retry while still blocked adds no log line",
      );
      await state.pool.query("delete from comic_intakes where title_text like 'Waiting Share %'");
      await state.pool.query("delete from discovery_shared_budget where day=current_date");
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      assert.ok(fetched.length > 0, "waiting new lookup should search after the share frees");
      assert.equal(
        (await state.pool.query("select attempt from searches where request=$1", [request])).rows[0]
          .attempt,
        1,
      );
      const budgets = (
        await state.pool.query(
          "select provider,used from discovery_shared_budget where day=current_date and provider in ('getcomics:new','getcomics:repeat')",
        )
      ).rows as { provider: string; used: number }[];
      assert.ok((budgets.find((row) => row.provider === "getcomics:new")?.used ?? 0) > 0);
      assert.equal(budgets.find((row) => row.provider === "getcomics:repeat")?.used ?? 0, 0);
    });
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("midnight rollover keeps a refused new search new and spends the new pool", async () => {
  const originalWait = (timersPromises as unknown as Record<string, unknown>).setTimeout;
  (timersPromises as unknown as Record<string, unknown>).setTimeout = async () => undefined;
  try {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const request = await createRequest(state, yTitle, [1, 2, 3]);
      await state.pool.query(
        "update searches set attempt=0,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      await state.pool.query(
        "insert into discovery_shared_budget(provider,day,used) values ('getcomics',current_date,90),('getcomics:new',current_date,60),('getcomics:repeat',current_date,30)",
      );
      const fetched: string[] = [];
      const http = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        fetched.push(url.href);
        if (url.origin !== "https://getcomics.org") throw Error("UNEXPECTED_HTTP " + url.href);
        return url.searchParams.get("feed") === "rss2"
          ? new Response("<rss><channel><title>GetComics</title></channel></rss>", { status: 200 })
          : new Response("<html><body>No results</body></html>", { status: 200 });
      }) as typeof fetch;
      const engine = new Searches(
        state,
        { async transfer() { return "pending"; }, async stop() {} },
        new Discovery(state, http),
        async () => [],
      );
      await engine.run(request);
      const waiting = (
        await state.pool.query(
          "select phase,summary,attempt,extract(epoch from (due-now()))::int as delay from searches where request=$1",
          [request],
        )
      ).rows[0] as { phase: string; summary: string; attempt: number; delay: number };
      assert.equal(waiting.phase, "waiting");
      assert.match(waiting.summary, /daily GetComics search limit reached/);
      assert.equal(waiting.attempt, 0);
      assert.ok(waiting.delay > 0 && waiting.delay <= 86400, String(waiting.delay));
      assert.equal(fetched.length, 0);
      for (const table of [
        "discovery_shared_budget",
        "acquisition_budget",
        "comic_intake_budget",
        "discovery_clock",
        "search_cache",
      ])
        await state.pool.query("delete from " + table);
      await state.pool.query("update searches set due=now() where request=$1", [request]);
      await engine.run(request);
      assert.ok(fetched.length > 0, "new search should run after midnight");
      assert.equal(
        (await state.pool.query("select attempt from searches where request=$1", [request])).rows[0]
          .attempt,
        1,
      );
      const budgets = (
        await state.pool.query(
          "select provider,used from discovery_shared_budget where day=current_date and provider in ('getcomics:new','getcomics:repeat')",
        )
      ).rows as { provider: string; used: number }[];
      assert.ok((budgets.find((row) => row.provider === "getcomics:new")?.used ?? 0) > 0);
      assert.equal(budgets.find((row) => row.provider === "getcomics:repeat")?.used ?? 0, 0);
    });
  } finally {
    (timersPromises as unknown as Record<string, unknown>).setTimeout = originalWait;
  }
});

test("cancelled or completed request never starts from a discovery race", async () => {
  for (const mode of ["cancelled", "complete"] as const) {
    await withSchema(async (state) => {
      await insertTitle(state, yTitle);
      const request = await createRequest(state, yTitle, [1, 2, 3]);
      await state.pool.query(
        "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      const jobs: Job[] = [];
      const discovery = {
        collect: async (id: string) => {
          await state.pool.query(
            "update searches set phase=$2,changed=now() where request=$1",
            [id, mode],
          );
          return {
            hits: [listing("Y \u2013 The Last Man Omnibus (Fan Made) (2019)", "/other-comics/y-omnibus/")],
            notes: [],
          };
        },
      } as unknown as ConstructorParameters<typeof Searches>[2];
      const engine = new Searches(
        state,
        {
          async transfer(job) {
            jobs.push(job);
            return "pending";
          },
          async stop() {},
        },
        discovery,
        async () => [],
      );
      for (let round = 0; round < 3; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
      }
      assert.equal(jobs.length, 0, mode + " must not start a transfer");
      assert.equal(
        (await state.pool.query("select phase from searches where request=$1", [request])).rows[0]
          .phase,
        mode,
        mode + " phase must be preserved",
      );
    });
  }
});

test("two markerless copies that are one issue are refused, keep nothing and end in one waiting state", async () => {
  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:monsters:2021",
      name: "MONSTERS",
      year: 2021,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1]);
    await state.pool.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
      [request],
    );
    await state.pool.query(
      "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    const hits = [
      listing("MONSTERS (2021)", "/other-comics/monsters-a/"),
      listing("MONSTERS (2021)", "/other-comics/monsters-b/"),
    ];
    const { base, storage } = await storageFixture([title]);
    const downloads: Record<string, number> = {};
    const http = multiArchiveHttp(
      [
        {
          ref: "/other-comics/monsters-a/",
          id: "MonA0001",
          archive: await makeMarkerlessBook("MONSTERS", 2021, 20),
        },
        {
          ref: "/other-comics/monsters-b/",
          id: "MonB0001",
          archive: await makeMarkerlessBook("MONSTERS", 2021, 80, "<Count>6</Count>"),
        },
      ],
      downloads,
    );
    const engine = new Searches(
      state,
      new Acquisition(state, storage, undefined, http),
      discoveryFor(hits),
      async () => [],
    );
    try {
      for (let round = 0; round < 10; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
        const phase = (
          await state.pool.query("select phase from searches where request=$1", [request])
        ).rows[0]?.phase;
        if (phase === "waiting") break;
      }
      const row = (
        await state.pool.query("select phase,summary from searches where request=$1", [request])
      ).rows[0] as { phase: string; summary: string };
      assert.equal(row.phase, "waiting");
      assert.match(row.summary, /no available file passed the content check/);
      assert.equal(downloads.MonA0001, 1, "tiny one-issue copy downloaded once");
      assert.equal(downloads.MonB0001, 1, "multi-issue ComicInfo copy downloaded once");
      assert.equal(
        await count(
          state,
          "select count(*)::int n from discoveries where request=$1 and rejected and reject_source='auto'",
          [request],
        ),
        2,
      );
      assert.equal(
        await count(state, "select count(*)::int n from discoveries where request=$1 and accepted", [request]),
        0,
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from assets where title=$1 and state='available'",
          [title.id],
        ),
        0,
      );
      assert.equal(
        await count(
          state,
          "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
          [title.id],
        ),
        0,
      );
      for (const dir of ["Quarantine", "Downloads/Complete", "Downloads/Incomplete"])
        assert.deepEqual(await readdir(join(base, ...dir.split("/"))), [], dir + " kept nothing");
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

test("same-search single-issue evidence blocks markerless auto-start and is persisted", async () => {
  for (const [name, year, slug] of [
    ["Nightwing", 2016, "nightwing"],
    ["Batman", 2016, "batman"],
    ["Hawkeye", 2012, "hawkeye"],
  ] as const) {
    await withSchema(async (state) => {
      const title: Title = {
        id: `getcomics:${slug}:${year}`,
        name,
        year,
        kind: "comic",
        aliases: [],
      };
      await insertTitle(state, title);
      const request = await createRequest(state, title, [1]);
      await state.pool.query(
        "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
        [request],
      );
      await state.pool.query(
        "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      const markerlessName = `${name} (${year})`;
      const issueName = `${name} #1 (${year})`;
      const hits = [
        listing(markerlessName, `/other-comics/${slug}-${year}/`),
        listing(issueName, `/other-comics/${slug}-1-${year}/`),
      ];
      const jobs: Job[] = [];
      const engine = new Searches(
        state,
        {
          async transfer(job) {
            jobs.push(job);
            return "pending";
          },
          async stop() {},
        },
        discoveryFor(hits),
        async () => [],
      );
      for (let round = 0; round < 4; round++) {
        await state.pool.query("update searches set due=now() where request=$1", [request]);
        await engine.run(request);
        if (jobs.length) break;
      }
      const rows = (
        await state.pool.query(
          "select release->>'name' as name,accepted from discoveries where request=$1 order by priority,key",
          [request],
        )
      ).rows as { name: string; accepted: boolean }[];
      assert.ok(
        rows.some((row) => row.name === issueName),
        name + " single-issue evidence must be persisted",
      );
      assert.ok(
        rows.some((row) => row.name === markerlessName),
        name + " markerless listing remains visible",
      );
      assert.equal(
        rows.find((row) => row.name === markerlessName)?.accepted,
        false,
        name + " markerless listing must not be approved",
      );
      assert.ok(
        jobs.every((job) => job.rule.name !== markerlessName),
        name + " markerless listing must not start a transfer",
      );
    });
  }
});

test("trailing-The markerless listings still require the one-book content check", async () => {
  for (const [name, year, listingName, ref, id] of [
    [
      "MONSTERS",
      2021,
      "MONSTERS, The (2021)",
      "/other-comics/monsters-the-2021/",
      "MonThe01",
    ],
    [
      "Batman",
      2016,
      "Batman: The (2016)",
      "/other-comics/batman-the-2016/",
      "BatThe01",
    ],
  ] as const) {
    await withSchema(async (state) => {
      const title: Title = {
        id: `getcomics:${name.toLowerCase()}:${year}`,
        name,
        year,
        kind: "comic",
        aliases: [],
      };
      await insertTitle(state, title);
      const request = await createRequest(state, title, [1]);
      await state.pool.query(
        "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
        [request],
      );
      await state.pool.query(
        "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
        [request],
      );
      const { base, storage } = await storageFixture([title]);
      const downloads: Record<string, number> = {};
      const http = multiArchiveHttp(
        [{ ref, id, archive: await makeMarkerlessBook(name, year, 20) }],
        downloads,
      );
      const engine = new Searches(
        state,
        new Acquisition(state, storage, undefined, http),
        discoveryFor([listing(listingName, ref)]),
        async () => [],
      );
      try {
        for (let round = 0; round < 10; round++) {
          await state.pool.query("update searches set due=now() where request=$1", [request]);
          await engine.run(request);
          const phase = (
            await state.pool.query("select phase from searches where request=$1", [request])
          ).rows[0]?.phase;
          if (phase === "waiting") break;
        }
        const row = (
          await state.pool.query("select phase,summary from searches where request=$1", [request])
        ).rows[0] as { phase: string; summary: string };
        assert.equal(row.phase, "waiting", listingName);
        assert.match(row.summary, /no available file passed the content check/);
        assert.equal(downloads[id], 1);
        assert.equal(
          await count(
            state,
            "select count(*)::int n from discoveries where request=$1 and rejected and reject_source='auto'",
            [request],
          ),
          1,
          listingName,
        );
        assert.equal(
          await count(state, "select count(*)::int n from sources where asset in (select id from assets where title=$1)", [title.id]),
          0,
          listingName + " kept nothing",
        );
        assert.equal(
          await count(state, "select count(*)::int n from assets where title=$1 and state='available'", [title.id]),
          0,
          listingName + " stored no asset",
        );
        for (const dir of ["Quarantine", "Downloads/Complete", "Downloads/Incomplete"])
          assert.deepEqual(await readdir(join(base, ...dir.split("/"))), [], dir + " kept nothing");
      } finally {
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  await withSchema(async (state) => {
    const title: Title = {
      id: "getcomics:monsters:2021",
      name: "MONSTERS",
      year: 2021,
      kind: "comic",
      aliases: [],
    };
    await insertTitle(state, title);
    const request = await createRequest(state, title, [1]);
    await state.pool.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_exact' where id=$1",
      [request],
    );
    await state.pool.query(
      "update searches set attempt=1,phase='searching',due=now(),expires=now()+interval '30 days' where request=$1",
      [request],
    );
    const ref = "/other-comics/monsters-2021/";
    const { base, storage } = await storageFixture([title]);
    const downloads: Record<string, number> = {};
    const http = multiArchiveHttp(
      [{ ref, id: "MonOk001", archive: await makeMarkerlessBook("MONSTERS", 2021, 60) }],
      downloads,
    );
    const pipeline = new Pipeline(state, { verify: async () => true } as never);
    (pipeline as unknown as { storage: Storage }).storage = storage;
    const engine = new Searches(
      state,
      new Acquisition(state, storage, undefined, http),
      discoveryFor([listing("MONSTERS (2021)", ref)]),
      async () => [],
    );
    try {
      await settle(engine, state, pipeline, [request]);
      assert.equal(downloads.MonOk001, 1);
      assert.equal(
        await count(
          state,
          "select count(*)::int n from sources where asset in (select id from assets where title=$1)",
          [title.id],
        ),
        1,
      );
      assert.equal(
        await count(state, "select count(*)::int n from searches where request=$1 and phase='complete'", [request]),
        1,
      );
    } finally {
      await pipeline.close();
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
