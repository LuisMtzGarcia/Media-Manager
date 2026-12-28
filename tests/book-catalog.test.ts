import assert from "node:assert/strict";
import test from "node:test";
import {
  type BookTitle,
  curatedComicTitles,
  parseMangaResults,
  parseMetronResults,
  searchCuratedComics,
} from "../packages/core/book-catalog";
import { parse, resolve, sample, titleMatchKey, type Title } from "../packages/core/catalog";
import { enrich, Metadata } from "../packages/core/providers";
import { Requests } from "../packages/core/requests";
import type { State } from "../packages/core/state";
import {
  loadVerifiedEditionCatalogSync,
  parseComicCollectionRelease,
  verifiedComicCollection,
} from "../packages/core/verified-editions";

const yuyu = {
  id: 5380,
  type: "manga",
  status: "completed",
  total_chapters: 176,
  final_volume: 19,
  published: {
    start_date: "1990-11-20",
    end_date: "1994-07-05",
    start_date_is_estimated: false,
    end_date_is_estimated: false,
  },
  canonical_url: "https://mangabaka.org/manga/5380/Yu-Yu-Hakusho",
  titles: [
    { title: "Yu Yu Hakusho", language: "en", is_primary: true },
    { title: "Yuu☆Yuu☆Hakusho", language: "ja-Latn", is_primary: true },
    { title: "幽☆遊☆白書", language: "ja", is_primary: true },
    { title: "Yu degli spettri", language: "it", is_primary: true },
  ],
  cover: { raw: "https://images.mangabaka.dev/example/yu-yu-hakusho" },
};

const kagura = {
  id: 708,
  type: "manga",
  status: "releasing",
  total_chapters: 143,
  final_volume: 10,
  published: { start_date: "2023-09-18", end_date: null },
  canonical_url: "https://mangabaka.org/manga/708/Kagurabachi",
  titles: [
    { title: "Kagurabachi", language: "en", is_primary: true },
    { title: "Kagurabachi", language: "ja-Latn", is_primary: true },
    { title: "カグラバチ", language: "ja", is_primary: true },
    { title: "KAGURABACHI", language: "pt", is_primary: true },
  ],
  cover: { raw: "https://images.mangabaka.dev/example/kagurabachi" },
};

const kaguraBonus = {
  id: 598209,
  type: "manga",
  status: "completed",
  total_chapters: 1,
  final_volume: null,
  published: { start_date: "2026-02-24", end_date: "2026-02-24" },
  titles: [
    {
      title: "Kagurabachi: Bonus Chapter - Soya Sazanami's Memories, Begone!",
      language: "en",
      is_primary: true,
    },
  ],
  cover: { raw: "https://images.mangabaka.dev/example/bonus" },
};

function mangaHttp(rows: unknown[], expectedQuery: string) {
  let calls = 0;
  const http = async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.mangabaka.org");
    assert.equal(url.pathname, "/v2/series/search");
    assert.equal(url.searchParams.get("q"), expectedQuery);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("accept"), "application/json");
    assert.equal(headers.get("authorization"), null);
    return Response.json({ status: 200, data: rows });
  };
  return { http: http as typeof fetch, calls: () => calls };
}

test("manga lookup verifies Yu Yu Hakusho identity, aliases and finite original chapters", async () => {
  const fake = mangaHttp(
    [
      {
        id: 131923,
        type: "manga",
        status: "completed",
        total_chapters: 3,
        published: { start_date: "2013-12-14" },
        titles: [{ title: "A Leisurely Report", language: "en", is_primary: true }],
      },
      yuyu,
    ],
    "Yu Yu Hakusho",
  );
  const titles = (await new Metadata("mangabaka", fake.http).search("Yu Yu Hakusho")) as BookTitle[];
  assert.equal(fake.calls(), 1);
  assert.equal(titles.length, 1);
  const title = titles[0];
  assert.equal(title.id, "mangabaka:5380");
  assert.equal(title.name, "Yu Yu Hakusho");
  assert.equal(title.year, 1990);
  assert.equal(title.kind, "manga");
  assert.equal(title.finished, true);
  assert.equal(title.released, 175);
  assert.deepEqual(title.publication, { through: 175, finished: true, source: "mangabaka" });
  assert.ok(title.aliases.includes("YuYu Hakusho"));
  assert.ok(title.aliases.includes("Yuu Yuu Hakusho"));
  assert.ok(title.aliases.includes("Yuu☆Yuu☆Hakusho"));
  assert.ok(title.aliases.includes("幽☆遊☆白書"));
  assert.ok(!title.aliases.includes("Yu Yu Hakusho"));
  assert.deepEqual(title.artwork, ["https://images.mangabaka.dev/example/yu-yu-hakusho"]);
});

test("manga lookup puts exact Kagurabachi first and omits ongoing totals and volumes", async () => {
  const fake = mangaHttp([kaguraBonus, kagura], "Kagurabachi");
  const titles = (await new Metadata("mangabaka", fake.http).search("Kagurabachi")) as BookTitle[];
  assert.equal(titles[0].id, "mangabaka:708");
  assert.equal(titles[0].name, "Kagurabachi");
  assert.equal(titles[0].year, 2023);
  assert.equal(titles[0].kind, "manga");
  assert.equal(titles[0].finished, false);
  assert.equal(titles[0].released, undefined);
  assert.equal(Object.hasOwn(titles[0], "released"), false);
  assert.deepEqual(titles[0].publication, { through: 143, finished: false, source: "mangabaka" });
  assert.ok(titles[0].aliases.includes("カグラバチ"));
  assert.ok(titles[0].aliases.includes("KAGURABACHI"));
  assert.ok(!titles[0].aliases.includes("Kagurabachi"));
  assert.equal(titles[1].id, "mangabaka:598209");
  assert.equal(titles[1].released, 1);
});

test("manga lookup accepts aliases and preserves the exact encoded query", async () => {
  for (const query of ["YuYu Hakusho", "Yuu Yuu Hakusho", "Yuu☆Yuu☆Hakusho", "幽☆遊☆白書"]) {
    const fake = mangaHttp([yuyu], query);
    const titles = await new Metadata("mangabaka", fake.http).search(query);
    assert.equal(titles[0].id, "mangabaka:5380");
    assert.equal(fake.calls(), 1);
  }
});

test("manga lookup only marks reliable completion states and finite chapter counts", async () => {
  const rows = [
    {
      id: 1,
      type: "manga",
      status: "completed",
      total_chapters: 12,
      final_volume: 3,
      published: { start_date: "2001-01-01" },
      titles: [{ title: "Finished Twelve", language: "en", is_primary: false }],
    },
    {
      id: 2,
      type: "manga",
      status: "releasing",
      total_chapters: 143,
      final_volume: 10,
      published: { start_date: "2023-01-01" },
      titles: [{ title: "Ongoing Many", language: "en", is_primary: true }],
    },
    {
      id: 3,
      type: "manga",
      status: "completed",
      total_chapters: null,
      final_volume: 2,
      published: { start_date: "1999-01-01" },
      titles: [{ title: "Unknown Chapters", language: "en", is_primary: true }],
    },
    {
      id: 4,
      type: "manga",
      status: "hiatus",
      total_chapters: 20,
      published: { start_date: "2010-01-01" },
      titles: [{ title: "Hiatus Series", language: "en", is_primary: true }],
    },
    {
      id: 5,
      type: "novel",
      status: "completed",
      total_chapters: 9,
      published: { start_date: "2010-01-01" },
      titles: [{ title: "Finished Twelve Novel", language: "en", is_primary: true }],
    },
  ];
  for (const query of ["Finished Twelve", "Ongoing Many", "Unknown Chapters", "Hiatus Series"]) {
    const titles = (await new Metadata("mangabaka", mangaHttp(rows, query).http).search(
      query,
    )) as BookTitle[];
    assert.equal(titles.length, 1);
    assert.equal(titles[0].kind, "manga");
  }
  const finished = (await new Metadata("mangabaka", mangaHttp(rows, "Finished Twelve").http).search(
    "Finished Twelve",
  )) as BookTitle[];
  assert.equal(finished[0].finished, true);
  assert.equal(finished[0].released, 12);
  const ongoing = (await new Metadata("mangabaka", mangaHttp(rows, "Ongoing Many").http).search(
    "Ongoing Many",
  )) as BookTitle[];
  assert.equal(ongoing[0].finished, false);
  assert.equal(Object.hasOwn(ongoing[0], "released"), false);
  const unknown = (await new Metadata("mangabaka", mangaHttp(rows, "Unknown Chapters").http).search(
    "Unknown Chapters",
  )) as BookTitle[];
  assert.equal(unknown[0].finished, true);
  assert.equal(Object.hasOwn(unknown[0], "released"), false);
  assert.equal(Object.hasOwn(unknown[0], "publication"), false);
  const hiatus = (await new Metadata("mangabaka", mangaHttp(rows, "Hiatus Series").http).search(
    "Hiatus Series",
  )) as BookTitle[];
  assert.equal(Object.hasOwn(hiatus[0], "finished"), false);
  assert.equal(Object.hasOwn(hiatus[0], "released"), false);
  assert.equal(Object.hasOwn(hiatus[0], "publication"), false);
});

test("provider statuses map to finished, cancelled, hiatus, ongoing and unknown distinctly", () => {
  const cases = [
    ["completed", "finished"],
    ["releasing", "ongoing"],
    ["hiatus", "hiatus"],
    ["cancelled", "cancelled"],
    ["canceled", "cancelled"],
    ["on hold", "hiatus"],
    ["mystery", "unknown"],
    [undefined, "unknown"],
  ] as const;
  for (const [provider, expected] of cases) {
    const row = {
      id: 9000,
      type: "manga",
      ...(provider === undefined ? {} : { status: provider }),
      total_chapters: 10,
      published: { start_date: "2020-01-01" },
      titles: [{ title: "Status Series", language: "en", is_primary: true }],
    };
    const [manga] = parseMangaResults("Status Series", { data: [row] });
    assert.ok(manga, String(provider));
    assert.equal(manga.status, expected, "manga " + String(provider));
    if (expected === "finished") assert.equal(manga.finished, true);
    else assert.notEqual(manga.finished, true, "manga " + String(provider));
    if (expected === "ongoing") assert.equal(manga.finished, false);
    const [comic] = parseMetronResults("Status Comic", {
      results: [
        {
          id: 9001,
          name: "Status Comic",
          year_began: 2020,
          ...(provider === undefined ? {} : { status: provider }),
        },
      ],
    });
    assert.ok(comic, String(provider));
    assert.equal(comic.status, expected, "metron " + String(provider));
    if (expected === "finished") assert.equal(comic.finished, true);
    else assert.notEqual(comic.finished, true, "metron " + String(provider));
  }
});

test("manga lookup reports negatives and provider failures without inventing matches", async () => {
  const negative = await new Metadata("mangabaka", mangaHttp([yuyu], "Naruto").http).search("Naruto");
  assert.deepEqual(negative, []);
  assert.deepEqual(await new Metadata("mangabaka", mangaHttp([yuyu], "!!!").http).search("!!!"), []);
  for (const [status, code] of [
    [429, "RATE_LIMIT"],
    [503, "PROVIDER_HTTP"],
    [500, "PROVIDER_HTTP"],
  ] as const) {
    await assert.rejects(
      new Metadata("mangabaka", async () => new Response("", { status })).search("Yu Yu Hakusho"),
      new RegExp(code),
    );
  }
  await assert.rejects(
    new Metadata("mangabaka", async () => new Response("x".repeat(4 * 1024 ** 2 + 1))).search(
      "Yu Yu Hakusho",
    ),
    /SIZE_LIMIT/,
  );
  await assert.rejects(
    new Metadata("mangabaka", async () => Response.json({ data: "not-an-array" })).search(
      "Yu Yu Hakusho",
    ),
  );
  await assert.rejects(new Metadata("mangabaka").search("   "), /INVALID_QUERY/);
  await assert.rejects(new Metadata("mangabaka").search("x".repeat(151)), /INVALID_QUERY/);
  await assert.rejects(new Metadata("unknown").search("x"), /UNKNOWN_PROVIDER/);
});

test("credentialless metron lookup returns verified comics without a token or network call", async () => {
  const previous = process.env.METRON_TOKEN;
  delete process.env.METRON_TOKEN;
  let calls = 0;
  const offline = (async () => {
    calls++;
    throw Error("NETWORK_SHOULD_NOT_BE_CALLED");
  }) as typeof fetch;
  try {
    const provider = new Metadata("metron", offline);
    const dkr = (await provider.search("Batman The Dark Knight Returns")) as BookTitle[];
    assert.equal(dkr.length, 1);
    assert.equal(dkr[0].id, "comic:batman-the-dark-knight-returns");
    assert.equal(dkr[0].name, "Batman: The Dark Knight Returns");
    assert.equal(dkr[0].year, 1986);
    assert.equal(dkr[0].kind, "comic");
    assert.deepEqual(dkr[0].aliases, ["The Dark Knight Returns", "Batman: The Dark Knight"]);
    assert.equal(dkr[0].finished, true);
    assert.equal(dkr[0].released, 4);
    for (const query of [
      "The Dark Knight Returns",
      "Batman: The Dark Knight Returns",
      "Batman: The Dark Knight",
      "Batman Dark Knight Returns",
    ]) {
      const found = await provider.search(query);
      assert.equal(found[0].id, "comic:batman-the-dark-knight-returns", query);
    }
    const absolute = (await provider.search("Absolute Batman")) as BookTitle[];
    assert.equal(absolute.length, 1);
    assert.equal(absolute[0].id, "absolute");
    assert.equal(absolute[0].name, "Absolute Batman");
    assert.equal(absolute[0].year, 2024);
    assert.equal(absolute[0].kind, "comic");
    assert.deepEqual(absolute[0].aliases, []);
    assert.equal(absolute[0].finished, false);
    assert.equal(absolute[0].released, undefined);
    assert.equal(Object.hasOwn(absolute[0], "released"), false);
    for (const query of [
      "Absolute Superman",
      "Batman",
      "Yu Yu Hakusho",
      "The Dark Knight Returns: The Last Crusade",
      "Absolute Batman 2099",
    ]) {
      assert.deepEqual(await provider.search(query), [], query);
    }
    await assert.rejects(provider.search("   "), /INVALID_QUERY/);
    await assert.rejects(provider.search("x".repeat(151)), /INVALID_QUERY/);
    assert.equal(calls, 0);
    assert.deepEqual(
      curatedComicTitles().map((t) => t.id),
      [
        "comic:batman-the-dark-knight-returns",
        "comic:iron-man-crash",
        "comic:batman-digital-justice",
        "comic:spider-man-quality-of-life",
        "comic:batman-year-100",
        "absolute",
        "comic:daredevil-born-again",
        "comic:midnight-spider-man",
        "comic:transformers-2023",
        "comic:odin-2026",
        "comic:captain-america-2025",
        "comic:saga-2012",
        "comic:alias-2001",
        "comic:space-relic-hunters-2026",
        "comic:y-the-last-man-2002",
        "comic:saviour-1989",
        "comic:walking-dead-2003",
        "comic:us-war-machine-2-0-2003",
        "comic:300-1998",
        "comic:superman-by-grant-morrison-omnibus-2021",
        "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
        "comic:omega-book-2026",
        "comic:radiant-black-2021",
        "comic:deicidium-vol-1-returned-2026",
        "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
        "comic:last-starfighter-2026",
        "comic:daredevil-man-without-fear-1993",
        "comic:batman-the-impostor-2021",
        "comic:spider-man-blue-2002",
        "comic:batman-arkham-asylum-1989",
        "comic:violent-cases-1987",
        "comic:black-orchid-1988",
        "comic:marvels-1994",
        "comic:kingdom-come-1996",
      ],
    );
    assert.equal(searchCuratedComics("Absolute Batman")[0].id, "absolute");
    const copy = curatedComicTitles();
    copy[0].aliases.push("mutated");
    assert.ok(!curatedComicTitles()[0].aliases.includes("mutated"));
  } finally {
    if (previous === undefined) delete process.env.METRON_TOKEN;
    else process.env.METRON_TOKEN = previous;
  }
});

test("credentialless curated Iron Man: Crash is the finished 1988 one-shot only", () => {
  const titles = searchCuratedComics("Iron Man Crash");
  assert.equal(titles.length, 1);
  assert.deepEqual(titles[0], {
    id: "comic:iron-man-crash",
    name: "Iron Man: Crash",
    year: 1988,
    kind: "comic",
    aliases: ["Iron Man Crash", "Marvel Iron Man: Crash"],
    finished: true,
    released: 1,
  });
  for (const query of ["Iron Man: Crash", "Iron Man Crash", "Marvel Iron Man: Crash"]) {
    const found = searchCuratedComics(query);
    assert.equal(found.length, 1, query);
    assert.equal(found[0].id, "comic:iron-man-crash", query);
  }
  assert.equal(curatedComicTitles().find((t) => t.id === "comic:iron-man-crash")?.released, 1);
  for (const query of ["Iron Man", "Iron Man 2020", "Crash", "Iron Man: Crash ongoing"]) {
    assert.deepEqual(searchCuratedComics(query), [], query);
  }
  const copy = curatedComicTitles().find((t) => t.id === "comic:iron-man-crash");
  assert.ok(copy);
  copy.aliases.push("mutated");
  assert.ok(
    !curatedComicTitles()
      .find((t) => t.id === "comic:iron-man-crash")
      ?.aliases.includes("mutated"),
  );
});

test("curated 1990, 2002 and 2006 comics keep finite units and numeric title parsing", () => {
  const spider = searchCuratedComics("Spider-Man: Quality of Life");
  assert.equal(spider.length, 1);
  assert.deepEqual(spider[0], {
    id: "comic:spider-man-quality-of-life",
    name: "Spider-Man: Quality of Life",
    year: 2002,
    kind: "comic",
    aliases: ["Spider-Man Quality of Life"],
    finished: true,
    released: 4,
  });
  assert.equal(searchCuratedComics("Spider-Man Quality of Life")[0]?.id, spider[0].id);
  const digital = searchCuratedComics("Batman: Digital Justice");
  assert.equal(digital.length, 1);
  assert.deepEqual(digital[0], {
    id: "comic:batman-digital-justice",
    name: "Batman: Digital Justice",
    year: 1990,
    kind: "comic",
    aliases: ["Batman Digital Justice", "Digital Justice"],
    finished: true,
    released: 1,
  });
  for (const query of ["Batman Digital Justice", "Digital Justice"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, digital[0].id, query);
  }
  const year100 = searchCuratedComics("Batman: Year 100");
  assert.equal(year100.length, 1);
  assert.deepEqual(year100[0], {
    id: "comic:batman-year-100",
    name: "Batman: Year 100",
    year: 2006,
    kind: "comic",
    aliases: ["Batman Year 100", "Year 100"],
    finished: true,
    released: 4,
  });
  for (const query of ["Batman Year 100", "Year 100"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, year100[0].id, query);
  }
  assert.deepEqual(searchCuratedComics("Batman: Year One"), []);
  assert.deepEqual(searchCuratedComics("Batman: Year 100 2007"), []);
  const titles = curatedComicTitles();
  assert.deepEqual(parse("Download Spider-Man: Quality of Life 2002 comic"), {
    query: "Spider-Man: Quality of Life",
    kind: "comic",
    year: 2002,
  });
  assert.deepEqual(parse("Download Batman: Digital Justice 1990 comic"), {
    query: "Batman: Digital Justice",
    kind: "comic",
    year: 1990,
  });
  assert.deepEqual(parse("Download Batman: Year 100 2006 comic"), {
    query: "Batman: Year 100",
    kind: "comic",
    year: 2006,
  });
  assert.deepEqual(parse("Download Batman: Year 100 comic"), {
    query: "Batman: Year 100",
    kind: "comic",
    year: undefined,
  });
  for (const [query, id] of [
    ["Download Spider-Man: Quality of Life 2002 comic", "comic:spider-man-quality-of-life"],
    ["Download Batman: Digital Justice 1990 comic", "comic:batman-digital-justice"],
    ["Download Batman: Year 100 2006 comic", "comic:batman-year-100"],
    ["Download Batman: Year 100 comic", "comic:batman-year-100"],
  ] as const) {
    assert.deepEqual(
      resolve(query, titles).map((t) => t.id),
      [id],
      query,
    );
  }
  assert.deepEqual(resolve("Download Batman: Year One comic", titles), []);
  const spiderTitle = titles.find((t) => t.id === spider[0].id);
  const year100Title = titles.find((t) => t.id === year100[0].id);
  const digitalTitle = titles.find((t) => t.id === digital[0].id);
  assert.ok(spiderTitle);
  assert.ok(year100Title);
  assert.ok(digitalTitle);
  assert.deepEqual(sample(spiderTitle, 1, true), [1, 2, 3, 4]);
  assert.deepEqual(sample(year100Title, 1, true), [1, 2, 3, 4]);
  assert.deepEqual(sample(digitalTitle, 1, true), [1]);
});

test("catalog refresh preserves validated units, progress, installed state and finished metadata when counts are omitted", async () => {
  const old = {
    id: "mangabaka:5380",
    name: "Yu Yu Hakusho",
    year: 1990,
    kind: "manga",
    aliases: ["Old Alias"],
    units: [1, 25],
    released: 2,
    firstVolume: [1],
    volumesOnly: true,
    artwork: ["https://images.mangabaka.dev/example/old"],
    finished: true,
  };
  const records = {
    titles: new Map<string, Record<string, unknown>>([[old.id, structuredClone(old)]]),
    assets: [{ id: "asset-1", title: old.id, season: 1, unit: 1, state: "available" }],
    editions: [{ title: old.id, id: "ed-1", first_unit: 1, last_unit: 1 }],
    progress: [{ actor: "local", title: old.id, season: 1, unit: 1, position: 7, completed: false }],
    readingOrder: [{ title: old.id, unit: 1, edition: "ed-1" }],
    releaseChecks: [{ title: old.id, season: 1, state: "finished" }],
  };
  const before = JSON.stringify({
    assets: records.assets,
    editions: records.editions,
    progress: records.progress,
    readingOrder: records.readingOrder,
    releaseChecks: records.releaseChecks,
  });
  const statements: string[] = [];
  const puts: unknown[] = [];
  const state = {
    async tx<T>(fn: (db: { query: (sql: string, params: unknown[]) => Promise<unknown> }) => Promise<T>) {
      return fn({
        query: async (sql: string, params: unknown[]) => {
          statements.push(sql);
          assert.match(sql, /^select data from titles where id=\$1$/);
          const found = records.titles.get(String(params[0]));
          return { rows: found ? [{ data: structuredClone(found) }] : [] };
        },
      });
    },
    async put(_db: unknown, title: Title) {
      puts.push(structuredClone(title));
      records.titles.set(title.id, structuredClone(title) as unknown as Record<string, unknown>);
    },
  };
  const refreshed = {
    id: old.id,
    name: "Yu Yu Hakusho",
    year: 1990,
    kind: "manga",
    aliases: ["New Alias"],
    artwork: ["https://images.mangabaka.dev/example/new"],
    released: undefined,
    units: undefined,
    finished: undefined,
  } as unknown as Title;
  const result = await enrich(
    state as unknown as State,
    { search: async () => [refreshed] },
    "Yu Yu Hakusho",
  );
  assert.equal(puts.length, 1);
  assert.ok(statements.every((sql) => /^select /i.test(sql)));
  const saved = records.titles.get(old.id);
  assert.ok(saved);
  assert.deepEqual(saved.units, [1, 25]);
  assert.equal(saved.released, 2);
  assert.equal(saved.finished, true);
  assert.deepEqual(saved.firstVolume, [1]);
  assert.equal(saved.volumesOnly, true);
  assert.deepEqual(saved.aliases, ["Old Alias", "New Alias"]);
  assert.deepEqual(saved.artwork, ["https://images.mangabaka.dev/example/new"]);
  assert.equal(records.assets.length, 1);
  assert.equal(records.editions.length, 1);
  assert.equal(records.progress[0].position, 7);
  assert.equal(records.readingOrder[0].edition, "ed-1");
  assert.equal(records.releaseChecks[0].state, "finished");
  assert.equal(
    JSON.stringify({
      assets: records.assets,
      editions: records.editions,
      progress: records.progress,
      readingOrder: records.readingOrder,
      releaseChecks: records.releaseChecks,
    }),
    before,
  );
  assert.deepEqual(result, [{ id: old.id, name: old.name, year: old.year }]);
});

test("metron token lookup preserves the API path and adds only verified curated facts", async () => {
  const previous = process.env.METRON_TOKEN;
  process.env.METRON_TOKEN = "synthetic-token";
  try {
    const provider = new Metadata("metron", async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://metron.cloud");
      assert.equal(url.pathname, "/api/series/");
      assert.equal(url.searchParams.get("q"), "Comic Query");
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("accept"), "application/json");
      assert.equal(headers.get("authorization"), "Token synthetic-token");
      return Response.json({
        results: [
          { id: 11, name: "Comic Query", year_began: 1999 },
          { id: 22, name: "Absolute Batman", year_began: 2024 },
          { id: 33, name: "Missing Year", year_began: null },
        ],
      });
    });
    const titles = (await provider.search("Comic Query")) as BookTitle[];
    assert.deepEqual(
      titles.map((t) => [t.id, t.name, t.year, t.kind]),
      [
        ["metron:11", "Comic Query", 1999, "comic"],
        ["absolute", "Absolute Batman", 2024, "comic"],
      ],
    );
    assert.equal(Object.hasOwn(titles[0], "finished"), false);
    assert.equal(Object.hasOwn(titles[0], "released"), false);
    assert.deepEqual(titles[0].aliases, []);
    assert.equal(titles[1].finished, false);
    assert.equal(Object.hasOwn(titles[1], "released"), false);
    await assert.rejects(
      new Metadata("metron", async () => new Response("", { status: 503 })).search("Comic Query"),
      /PROVIDER_HTTP/,
    );
    await assert.rejects(
      new Metadata("metron", async () => new Response("", { status: 429 })).search("Comic Query"),
      /RATE_LIMIT/,
    );
  } finally {
    if (previous === undefined) delete process.env.METRON_TOKEN;
    else process.env.METRON_TOKEN = previous;
  }
});

class LookupState {
  readonly titles = new Map<string, Title>();
  readonly messages = new Map<string, unknown>();
  readonly conversations = new Map<string, Record<string, unknown>>();
  private async query(sqlText: string, params: unknown[] = []) {
    const sql = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    if (sql.startsWith("select reply from messages")) {
      const reply = this.messages.get(`${String(params[0])}|${String(params[1])}`);
      return reply ? { rows: [{ reply: structuredClone(reply) }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("select context from conversations"))
      return {
        rows: [{ context: structuredClone(this.conversations.get(String(params[0])) ?? {}) }],
        rowCount: 1,
      };
    if (sql.startsWith("insert into conversations")) {
      if (!this.conversations.has(String(params[0]))) this.conversations.set(String(params[0]), {});
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("update conversations set context")) {
      this.conversations.set(String(params[1]), structuredClone(params[0] as Record<string, unknown>));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("insert into messages")) {
      this.messages.set(`${String(params[0])}|${String(params[1])}`, structuredClone(params[2]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("select intake_id from comic_intake_questions")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("delete from comic_intake_questions")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("select data from titles where id=$1")) {
      const title = this.titles.get(String(params[0]));
      return title
        ? { rows: [{ data: structuredClone(title) }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("select data from titles where id=any")) {
      const rows = (params[0] as string[])
        .map((id) => this.titles.get(id))
        .filter((title): title is Title => !!title)
        .map((title) => ({ data: structuredClone(title) }));
      return { rows, rowCount: rows.length };
    }
    throw Error("UNEXPECTED_LOOKUP_QUERY " + sql);
  }
  readonly pool = { query: (sql: string, params?: unknown[]) => this.query(sql, params) };
  async tx<T>(
    fn: (db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }> }) => Promise<T>,
  ): Promise<T> {
    return fn({ query: (sql, params) => this.query(sql, params) });
  }
  async put(_db: unknown, title: Title) {
    this.titles.set(title.id, structuredClone(title));
  }
  async event() {}
}

test("curated comic batch metadata keeps verified released counts and finished boundaries", () => {
  const byId = new Map(curatedComicTitles().map((comic) => [comic.id, comic]));
  const daredevil = byId.get("comic:daredevil-born-again");
  assert.ok(daredevil);
  assert.deepEqual(daredevil.units, [227, 228, 229, 230, 231, 232, 233]);
  assert.equal(daredevil.finished, true);
  const expected: [string, boolean, number][] = [
    ["comic:midnight-spider-man", false, 3],
    ["comic:transformers-2023", false, 39],
    ["comic:odin-2026", false, 6],
    ["comic:captain-america-2025", false, 19],
    ["comic:saga-2012", false, 72],
    ["comic:alias-2001", true, 28],
    ["comic:space-relic-hunters-2026", true, 1],
    ["comic:y-the-last-man-2002", true, 60],
    ["comic:saviour-1989", true, 6],
    ["comic:walking-dead-2003", true, 12],
    ["comic:us-war-machine-2-0-2003", true, 3],
  ];
  for (const [id, finished, released] of expected) {
    const title = byId.get(id);
    assert.ok(title, id);
    assert.equal(title.kind, "comic", id);
    assert.equal(title.finished, finished, id);
    assert.equal(title.released, released, id);
  }
  assert.equal(byId.get("comic:us-war-machine-2-0-2003")?.name, "U.S. War Machine 2.0");
  assert.ok(byId.get("comic:us-war-machine-2-0-2003")?.aliases.includes("us war machine 2.0"));
  assert.ok(byId.get("comic:midnight-spider-man")?.aliases.includes("Midnight Spiderman"));
  assert.equal(searchCuratedComics("U.S. War Machine").length, 0);
  assert.equal(searchCuratedComics("U.S. War Machine 20").length, 0);
});

test("curated publisher-verified books keep exact edition scopes and ongoing boundaries", () => {
  const byId = new Map(curatedComicTitles().map((comic) => [comic.id, comic]));
  const expected: [string, string, number, boolean, number][] = [
    ["comic:300-1998", "300", 1998, true, 5],
    [
      "comic:superman-by-grant-morrison-omnibus-2021",
      "Superman by Grant Morrison Omnibus",
      2021,
      true,
      1,
    ],
    [
      "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
      "Iron Man Epic Collection Vol. 1: The Golden Avenger",
      2014,
      true,
      1,
    ],
    ["comic:omega-book-2026", "The Omega Book", 2026, true, 5],
    ["comic:radiant-black-2021", "Radiant Black", 2021, false, 44],
    [
      "comic:deicidium-vol-1-returned-2026",
      "Deicidium Vol. 1: Returned",
      2026,
      true,
      1,
    ],
    [
      "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
      "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
      2014,
      true,
      1,
    ],
    ["comic:last-starfighter-2026", "The Last Starfighter", 2026, true, 5],
    ["comic:batman-the-impostor-2021", "Batman: The Impostor", 2021, true, 3],
    ["comic:spider-man-blue-2002", "Spider-Man: Blue", 2002, true, 6],
  ];
  for (const [id, name, year, finished, released] of expected) {
    const title = byId.get(id);
    assert.ok(title, id);
    assert.equal(title.name, name, id);
    assert.equal(title.year, year, id);
    assert.equal(title.kind, "comic", id);
    assert.equal(title.finished, finished, id);
    assert.equal(title.released, released, id);
    assert.equal(title.units, undefined, id);
  }
  for (const query of [
    "300",
    "300 Frank Miller",
    "Frank Miller 300",
    "Frank Miller's 300",
  ]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:300-1998", query);
  }
  for (const query of [
    "Superman by Grant Morrison Omnibus",
    "Superman by Grant Morrison Omnibus 2021",
    "Superman by Grant Morrison Omnibus (2021)",
  ]) {
    assert.equal(
      searchCuratedComics(query)[0]?.id,
      "comic:superman-by-grant-morrison-omnibus-2021",
      query,
    );
  }
  assert.deepEqual(searchCuratedComics("Superman by Grant Morrison Omnibus 2020"), []);
  for (const query of [
    "Iron Man Epic Collection Vol. 1: The Golden Avenger",
    "Iron Man Epic Collection Vol 1 The Golden Avenger",
    "Iron Man Epic Collection Volume 1 The Golden Avenger",
    "Iron Man Epic Collection: The Golden Avenger",
  ]) {
    assert.equal(
      searchCuratedComics(query)[0]?.id,
      "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
      query,
    );
  }
  for (const query of [
    "Iron Man Epic Collection",
    "Iron Man Epic Collection Vol. 12",
    "Iron Man Epic Collection Vol 12",
    "Iron Man Epic Collection: The Enemy Within",
  ]) {
    assert.ok(
      !searchCuratedComics(query).some(
        (title) => title.id === "comic:iron-man-epic-collection-vol-1-golden-avenger-2014",
      ),
      query,
    );
  }
  for (const query of ["The Omega Book", "Omega Book", "The Omega Book James Patrick"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:omega-book-2026", query);
  }
  for (const query of ["Radiant Black", "Radiant Black Image"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:radiant-black-2021", query);
  }
  for (const query of [
    "Deicidium",
    "Deicidium Vol. 1: Returned",
    "Deicidium Vol 1 Returned",
    "Deicidium Volume 1 Returned",
  ]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:deicidium-vol-1-returned-2026", query);
  }
  assert.deepEqual(searchCuratedComics("Deicidium Vol. 2"), []);
  for (const query of [
    "Amazing Spider-Man Epic Collection Vol. 1: Great Power",
    "Amazing Spider-Man Epic Collection Vol 1 Great Power",
    "Amazing Spider-Man Epic Collection Volume 1 Great Power",
    "Amazing Spider-Man Epic Collection: Great Power",
  ]) {
    assert.equal(
      searchCuratedComics(query)[0]?.id,
      "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
      query,
    );
  }
  for (const query of [
    "Amazing Spider-Man Epic Collection",
    "Amazing Spider-Man Epic Collection Vol. 29",
    "Amazing Spider-Man Epic Collection Vol 29",
  ]) {
    assert.ok(
      !searchCuratedComics(query).some(
        (title) =>
          title.id === "comic:amazing-spider-man-epic-collection-vol-1-great-power-2014",
      ),
      query,
    );
  }
  for (const query of [
    "The Last Starfighter",
    "Last Starfighter",
    "The Last Starfighter Mad Cave",
  ]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:last-starfighter-2026", query);
  }
});

test("curated Gaiman and McKean one-shots and Black Orchid keep verified finite contents", () => {
  const byId = new Map(curatedComicTitles().map((comic) => [comic.id, comic]));
  assert.deepEqual(byId.get("comic:batman-arkham-asylum-1989"), {
    id: "comic:batman-arkham-asylum-1989",
    name: "Batman: Arkham Asylum – A Serious House on Serious Earth",
    year: 1989,
    kind: "comic",
    aliases: [
      "Batman: Arkham Asylum",
      "Batman Arkham Asylum",
      "Batman: Arkham Asylum - A Serious House on Serious Earth",
      "Arkham Asylum: A Serious House on Serious Earth",
      "Arkham Asylum",
    ],
    finished: true,
    released: 1,
  });
  assert.deepEqual(byId.get("comic:violent-cases-1987"), {
    id: "comic:violent-cases-1987",
    name: "Violent Cases",
    year: 1987,
    kind: "comic",
    aliases: ["Violent Cases Neil Gaiman", "Violent Cases Gaiman McKean"],
    finished: true,
    released: 1,
  });
  assert.deepEqual(byId.get("comic:black-orchid-1988"), {
    id: "comic:black-orchid-1988",
    name: "Black Orchid",
    year: 1988,
    kind: "comic",
    aliases: ["Black Orchid Neil Gaiman", "Black Orchid Gaiman McKean", "Black Orchid DC"],
    finished: true,
    released: 3,
  });
  for (const query of [
    "Batman: Arkham Asylum – A Serious House on Serious Earth",
    "Batman: Arkham Asylum - A Serious House on Serious Earth",
    "Batman Arkham Asylum A Serious House on Serious Earth",
    "Batman: Arkham Asylum",
    "Arkham Asylum",
  ]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:batman-arkham-asylum-1989", query);
  }
  for (const query of ["Violent Cases", "Violent Cases Neil Gaiman", "Violent Cases Gaiman McKean"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:violent-cases-1987", query);
  }
  for (const query of ["Black Orchid", "Black Orchid Gaiman McKean", "Black Orchid DC"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:black-orchid-1988", query);
  }
  for (const query of [
    "Batman: Arkham Asylum 2",
    "Violent Cases 1988",
    "Black Orchid 2",
    "Black Orchid 1989",
  ]) {
    assert.ok(
      !searchCuratedComics(query).some((title) =>
        [
          "comic:batman-arkham-asylum-1989",
          "comic:violent-cases-1987",
          "comic:black-orchid-1988",
        ].includes(title.id),
      ),
      query,
    );
  }
  const titles = curatedComicTitles();
  const arkham = titles.find((t) => t.id === "comic:batman-arkham-asylum-1989");
  const violent = titles.find((t) => t.id === "comic:violent-cases-1987");
  const orchid = titles.find((t) => t.id === "comic:black-orchid-1988");
  assert.ok(arkham && violent && orchid);
  assert.deepEqual(sample(arkham, 1, true), [1]);
  assert.deepEqual(sample(violent, 1, true), [1]);
  assert.deepEqual(sample(orchid, 1, true), [1, 2, 3]);
  for (const [query, id] of [
    ["Download Batman: Arkham Asylum 1989 comic", "comic:batman-arkham-asylum-1989"],
    ["Download Violent Cases 1987 comic", "comic:violent-cases-1987"],
    ["Download Black Orchid 1988 comic", "comic:black-orchid-1988"],
    ["Download Black Orchid comic", "comic:black-orchid-1988"],
  ] as const) {
    assert.deepEqual(
      resolve(query, titles).map((t) => t.id),
      [id],
      query,
    );
  }
});

test("curated Marvels and Kingdom Come are finished four-issue miniseries", () => {
  const byId = new Map(curatedComicTitles().map((comic) => [comic.id, comic]));
  assert.deepEqual(byId.get("comic:marvels-1994"), {
    id: "comic:marvels-1994",
    name: "Marvels",
    year: 1994,
    kind: "comic",
    aliases: ["Marvels 1994", "Marvels Kurt Busiek", "Marvels Alex Ross"],
    finished: true,
    released: 4,
  });
  assert.deepEqual(byId.get("comic:kingdom-come-1996"), {
    id: "comic:kingdom-come-1996",
    name: "Kingdom Come",
    year: 1996,
    kind: "comic",
    aliases: ["Kingdom Come 1996", "Kingdom Come Mark Waid", "Kingdom Come Alex Ross"],
    finished: true,
    released: 4,
  });
  for (const query of ["Marvels", "Marvels 1994", "Marvels Kurt Busiek", "Marvels Alex Ross"]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:marvels-1994", query);
  }
  for (const query of [
    "Kingdom Come",
    "Kingdom Come 1996",
    "Kingdom Come Mark Waid",
    "Kingdom Come Alex Ross",
  ]) {
    assert.equal(searchCuratedComics(query)[0]?.id, "comic:kingdom-come-1996", query);
  }
  assert.deepEqual(searchCuratedComics("Marvels 1995"), []);
  assert.deepEqual(searchCuratedComics("Kingdom Come 1995"), []);
  const titles = curatedComicTitles();
  const marvels = titles.find((t) => t.id === "comic:marvels-1994");
  const kingdom = titles.find((t) => t.id === "comic:kingdom-come-1996");
  assert.ok(marvels && kingdom);
  assert.deepEqual(sample(marvels, 1, true), [1, 2, 3, 4]);
  assert.deepEqual(sample(kingdom, 1, true), [1, 2, 3, 4]);
  for (const [query, id] of [
    ["Download Marvels 1994 comic", "comic:marvels-1994"],
    ["Download Kingdom Come 1996 comic", "comic:kingdom-come-1996"],
    ["Download Kingdom Come comic", "comic:kingdom-come-1996"],
  ] as const) {
    assert.deepEqual(
      resolve(query, titles).map((t) => t.id),
      [id],
      query,
    );
  }
});

test("manga lookup ranks the finished original Battle Angel Alita ahead of sequels", async () => {
  const original = {
    id: 8221,
    type: "manga",
    status: "completed",
    total_chapters: 54,
    final_volume: 9,
    published: { start_date: "1990-12-15", end_date: "1995-04-01" },
    titles: [
      { title: "Battle Angel Alita", language: "en", is_primary: true },
      { title: "GUNNM", language: "ja-Latn", is_primary: true },
    ],
    cover: { raw: "https://images.mangabaka.dev/example/battle-angel-alita" },
  };
  const sequel = {
    ...original,
    id: 9001,
    status: "completed",
    total_chapters: 172,
    published: { start_date: "2000-11-01", end_date: "2014-04-01" },
    titles: [
      { title: "Battle Angel Alita: Last Order", language: "en", is_primary: true },
      { title: "GUNNM: Last Order", language: "ja-Latn", is_primary: true },
    ],
  };
  const fake = mangaHttp([sequel, original], "Battle Angel Alita");
  const titles = (await new Metadata("mangabaka", fake.http).search("Battle Angel Alita")) as BookTitle[];
  assert.equal(titles[0].id, "mangabaka:8221");
  assert.equal(titles[0].name, "Battle Angel Alita");
  assert.equal(titles[0].year, 1990);
  assert.equal(titles[0].kind, "manga");
  assert.equal(titles[0].finished, true);
  assert.equal(titles[0].released, 53);
  assert.deepEqual(titles[0].publication, { through: 53, finished: true, source: "mangabaka" });
  assert.ok(titles[0].aliases.includes("GUNNM"));
  assert.ok(!titles[0].aliases.some((alias) => /last order|mars chronicle/i.test(alias)));
  assert.equal(titles[1].id, "mangabaka:9001");
  assert.equal(titles[1].released, 172);
  assert.deepEqual(titles[1].publication, { through: 172, finished: true, source: "mangabaka" });
});

test("exact-title-first normalization equates Spider-Man spacing but not unrelated runs", () => {
  assert.equal(titleMatchKey("Midnight Spider-Man"), titleMatchKey("midnight spiderman"));
  assert.equal(titleMatchKey("Spider Man"), titleMatchKey("Spiderman"));
  assert.notEqual(titleMatchKey("U.S. War Machine 2.0"), titleMatchKey("U.S. War Machine 20"));
  assert.notEqual(titleMatchKey("U.S. War Machine 2.0"), titleMatchKey("U.S. War Machine 2"));
  assert.notEqual(titleMatchKey("Midnight Spider-Woman"), titleMatchKey("Midnight Spider-Man"));
  for (const query of [
    "midnight spiderman",
    "Midnight Spider-Man",
    "midnight spider man",
    "MidnightSpiderman",
  ]) {
    const found = searchCuratedComics(query);
    assert.equal(found.length, 1, query);
    assert.equal(found[0].id, "comic:midnight-spider-man", query);
  }
  for (const query of [
    "Midnight Spider-Man 2",
    "Midnight Spider-Woman",
    "Midnight Spider-Man 2099",
    "Spider-Man",
    "Superior Spider-Man",
    "Spider-Man: Quality of Life 2",
  ]) {
    assert.ok(
      !searchCuratedComics(query).some((title) => title.id === "comic:midnight-spider-man"),
      query,
    );
  }
  for (const query of ["US War Machine 2.0", "us war machine 2.0", "U.S. War Machine 2.0"]) {
    const found = searchCuratedComics(query);
    assert.equal(found.length, 1, query);
    assert.equal(found[0].id, "comic:us-war-machine-2-0-2003", query);
  }
  assert.equal(searchCuratedComics("U.S. War Machine").length, 0);
  assert.equal(searchCuratedComics("U.S. War Machine 2001").length, 0);
});

test("credentialless lookup resolves midnight spiderman and reports local-only misses", async () => {
  const previous = process.env.METRON_TOKEN;
  delete process.env.METRON_TOKEN;
  try {
    const state = new LookupState();
    const requests = new Requests(state as unknown as State);
    const found = await requests.handle("local", "midnight-1", "/lookup metron midnight spiderman");
    assert.equal(state.titles.get("comic:midnight-spider-man")?.name, "Midnight Spider-Man");
    assert.match(found.text, /Midnight Spider-Man \(2026, comic\)/);
    assert.match(found.text, /#1–3/);
    const missing = await requests.handle("local", "midnight-2", "/lookup metron Not A Real Comic");
    assert.match(missing.text, /local curated/i);
    assert.match(missing.text, /Metron is not configured/i);
    assert.ok(!missing.text.includes("midnight"));
  } finally {
    if (previous === undefined) delete process.env.METRON_TOKEN;
    else process.env.METRON_TOKEN = previous;
  }
});

test("strict-identity comic holds reject GetComics near-miss listings", () => {
  const catalog = loadVerifiedEditionCatalogSync();
  const y: Title = {
    id: "comic:y-the-last-man-2002",
    name: "Y: The Last Man",
    year: 2002,
    kind: "comic",
    aliases: ["Y The Last Man", "Y The Last Man Brian Vaughan", "Y: The Last Man Vaughan"],
    finished: true,
  };
  const walkingDead: Title = {
    id: "comic:walking-dead-2003",
    name: "The Walking Dead",
    year: 2003,
    kind: "comic",
    aliases: ["Walking Dead", "The Walking Dead 2003"],
    finished: true,
  };
  const threeHundred: Title = {
    id: "comic:300-1998",
    name: "300",
    year: 1998,
    kind: "comic",
    aliases: ["300 Frank Miller", "Frank Miller 300", "Frank Miller's 300"],
    finished: true,
  };
  const saviour: Title = {
    id: "comic:saviour-1989",
    name: "Saviour",
    year: 1989,
    kind: "comic",
    aliases: ["The Saviour", "Mark Millar Saviour", "Saviour Mark Millar"],
    finished: true,
  };
  const impostor: Title = {
    id: "comic:batman-the-impostor-2021",
    name: "Batman: The Impostor",
    year: 2021,
    kind: "comic",
    aliases: ["Batman The Impostor", "Batman: Impostor", "Batman Impostor Mattson Tomlin"],
    finished: true,
  };
  // Real GetComics listings researched 2026-12-23: packs, colored Deluxe
  // fan-made editions, wrong runs (2011 Impostors / 2016 Savior), and a
  // year-ambiguous 2006 300 reprint must not resolve to verified editions.
  // A fan-made omnibus is accepted only when its exact contents resolve.
  const yFanMade = parseComicCollectionRelease(
    y,
    "Y – The Last Man Omnibus (Fan Made) (2019)",
  );
  assert.deepEqual(yFanMade, { kind: "omnibus" });
  assert.ok(yFanMade);
  const yVerified = verifiedComicCollection(catalog, y, yFanMade, "2026-12-23");
  assert.equal(yVerified?.edition.id, "y-last-man-omnibus-fan-v01");
  assert.deepEqual(
    yVerified?.units,
    Array.from({ length: 60 }, (_, index) => index + 1),
  );

  // Original black-and-white Walking Dead TPBs remain verified while the
  // colorized Deluxe fan-made editions stay rejected.
  const walkingDeadTpb = parseComicCollectionRelease(
    walkingDead,
    "The Walking Dead (2003) TPB Vol. 1",
  );
  assert.deepEqual(walkingDeadTpb, { kind: "tpb", volume: 1 });
  assert.ok(walkingDeadTpb);
  assert.equal(
    verifiedComicCollection(catalog, walkingDead, walkingDeadTpb, "2026-12-23")?.edition.id,
    "walking-dead-tpb-v01",
  );

  const rejected: [Title, string][] = [
    [y, "Y – The Last Man #1 – 60 + TPB Vol. 1 – 10 + Extras (2003-2008)"],
    [y, "Y – The Last Man – Book 1 – 5 (2014-2015)"],
    [walkingDead, "The Walking Dead Deluxe Vol. 1 – Days Gone Bye (2021) (Fan Made TPB)"],
    [walkingDead, "The Walking Dead Deluxe Vol. 2 – Miles Behind Us (2021) (Fan Made TPB)"],
    [walkingDead, "The Walking Dead Deluxe Compendium Vol. 1 (2022) (Fan Made TPB)"],
    [walkingDead, "The Walking Dead Vol. 1 – 32 (TPB) + Extras (Ultimate Collection) (2004-2019)"],
    [threeHundred, "300 (2006)"],
    [saviour, "Savior (2016)"],
    [impostor, "Batman – Impostors (TPB) (2011)"],
  ];
  for (const [title, listing] of rejected) {
    const parsed = parseComicCollectionRelease(title, listing);
    const verified = parsed
      ? verifiedComicCollection(catalog, title, parsed, "2026-12-23")
      : undefined;
    assert.equal(verified, undefined, listing);
  }
});
