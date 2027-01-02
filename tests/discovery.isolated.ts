import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { html, rss, details, releases, page, magnetHash } from "../packages/core/listings";
import { Discovery } from "../packages/core/discovery";
import { catalog, type Title } from "../packages/core/catalog";
import { decide, queries, type Hit } from "../packages/core/selection";
import { AnimeMetadata } from "../packages/core/anime";
import { Requests } from "../packages/core/requests";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";
test("AniList uses released episodes, separates relations and requires mapped absolute numbering", async () => {
  const meta = new AnimeMetadata(async () =>
    Response.json({
      data: {
        Page: {
          media: [
            {
              id: 1,
              format: "TV",
              status: "RELEASING",
              title: { english: "Harbor", romaji: "Minato", native: null },
              startDate: { year: 2025 },
              episodes: 12,
              nextAiringEpisode: { episode: 4 },
              relations: { edges: [{ relationType: "SEQUEL", node: { id: 2 } }] },
            },
          ],
        },
      },
    }),
  );
  const [data] = await meta.search("Minato");
  assert.equal(data.seasons?.[0].released, 3);
  assert.equal(data.related?.[0].id, "anilist:2");
  const target = { data, season: 2, units: [1] };
  assert.deepEqual(decide(target, [hit("Minato - 13 [1080p]")])[0].units, []);
  data.absoluteOffsets = [0, 12];
  assert.deepEqual(decide(target, [hit("Minato - 13 [1080p]")])[0].units, [1]);
  assert.equal(decide(target, [hit("Minato S02E02")])[0].outcome, "reject");
  assert.equal(decide(target, [hit("Minato - 14 [1080p]")])[0].outcome, "reject");
});
const hit = (name: string): Hit => ({ provider: "nyaa", ref: "/" + name, name, seeds: 5 });
const rank = (t: Title, names: string[]) =>
  decide({ data: t, season: 1, units: [1, 2, 3] }, names.map(hit));
test("independent RSS and HTML parsers distinguish empty feeds, markup drift and unsafe detail pages", () => {
  const main = "<rss><channel><title>GetComics</title>";
  assert.deepEqual(rss("getcomics", main + "</channel></rss>"), []);
  const [r] = rss(
    "getcomics",
    main +
      "<item><title>Signal Harbor #1 &#8211; 3</title><link>https://getcomics.org/other/harbor/</link><description>Size : 25 MB</description></item></channel></rss>",
  );
  assert.equal(r.name, "Signal Harbor #1 – 3");
  assert.equal(r.bytes, 25000000);
  const [fallback] = html(
    "getcomics",
    '<article><h2><a href="/other/harbor/">Signal Harbor #1 – 3</a></h2></article>',
  );
  assert.equal(r.ref, fallback.ref);
  assert.throws(() => rss("getcomics", "<html>blocked</html>"));
  assert.throws(() => html("getcomics", "<article>new layout</article>"));
  assert.throws(() => page("getcomics", "//other.org/a/"));
  assert.deepEqual(
    details(
      r,
      '<a href="https://pixeldrain.com/u/Test123">mirror</a><a href="https://example.org">sponsored</a>',
    ).mirrors,
    ["pixeldrain:Test123"],
  );
});
test("current GetComics search cards, empty-result marker and review holds", () => {
  const rows = html("getcomics", readFileSync("tests/fixtures/getcomics-search.html.txt", "utf8"));
  assert.deepEqual(rows, [
    {
      provider: "getcomics",
      ref: "/dc/batman-faces-tpb-1995/",
      name: "Batman – Faces (TPB) (1995)",
      bytes: undefined,
    },
    {
      provider: "getcomics",
      ref: "/dc/absolute-batman-25-2026/",
      name: "Absolute Batman #25 (2026)",
      bytes: undefined,
    },
  ]);
  const empty = readFileSync("tests/fixtures/getcomics-empty.html.txt", "utf8");
  assert.deepEqual(html("getcomics", empty), []);
  assert.deepEqual(html("getcomics", '<nav class="pagination-noresults"></nav>'), []);
  assert.throws(
    () =>
      html(
        "getcomics",
        '<article class="post"><h1 class="post-title">New card without link</h1></article>',
      ),
    /LAYOUT_CHANGED/,
  );
  assert.throws(() => html("getcomics", "<html><body>Search</body></html>"), /LAYOUT_CHANGED/);
  for (const href of [
    "http://getcomics.org/dc/absolute-batman-25-2026/",
    "https://evil.example/dc/absolute-batman-25-2026/",
    "https://user:pass@getcomics.org/dc/absolute-batman-25-2026/",
    "https://getcomics.org/dc/absolute-batman-25-2026/extra/",
    "https://getcomics.org/dls/opaque-token/",
  ])
    assert.throws(
      () =>
        html(
          "getcomics",
          `<article><h1 class="post-title"><a href="${href}">Absolute Batman #25 (2026)</a></h1></article>`,
        ),
      /LAYOUT_CHANGED/,
      href,
    );
  const target = {
    data: {
      id: "absolute",
      name: "Absolute Batman",
      year: 2024,
      kind: "comic",
      aliases: [],
      finished: false,
    } as Title,
    season: 1,
    units: [25],
  };
  const decisions = decide(target, rows);
  const absolute = decisions.find((d) => d.hit.ref === "/dc/absolute-batman-25-2026/");
  assert.equal(absolute?.outcome, "review");
  assert.equal(absolute?.hit.grant, undefined);
  assert.ok(decisions.every((d) => d.outcome !== "eligible"));
});
test("Nyaa category, user, file list, hash and deduplication", () => {
  const hash = "0".repeat(40);
  const body =
    "<rss><channel><title>Nyaa</title><item><title>Paper Comet v01</title><guid>https://nyaa.si/view/123</guid><nyaa:infoHash>" +
    hash +
    "</nyaa:infoHash><nyaa:categoryId>3_1</nyaa:categoryId><nyaa:seeders>5</nyaa:seeders><nyaa:size>1 GiB</nyaa:size></item></channel></rss>";
  const h = rss("nyaa", body, "3_1")[0];
  assert.equal(h.bytes, 2 ** 30);
  assert.equal(h.infoHash, hash);
  assert.throws(() => rss("nyaa", body, "1_2"));
  const detail = details(
    h,
    '<div><b>Submitter:</b><a href="/user/owner">owner</a></div><div class="torrent-file-list"><ul><li>Paper Comet v01.cbz</li></ul></div>',
  );
  assert.equal(detail.issuer, "owner");
  assert.equal(detail.files?.length, 1);
  const [other] = releases([
    { guid: "sensitive", indexerId: 23, infoHash: hash, title: h.name, indexer: "source", size: 23 },
  ]);
  assert.ok(!JSON.stringify(other).includes("sensitive"));
  assert.equal(decide({ data: catalog[1], season: 1, units: [1] }, [detail, other]).length, 1);
});
test("Prowlarr detail magnets resolve a bounded hash without persisting credentials", async () => {
  const hash = "a".repeat(40);
  assert.equal(magnetHash("magnet:?xt=urn:btih:" + "A".repeat(40) + "&dn=x"), hash);
  assert.equal(magnetHash("magnet:?dn=x&xt=urn:btih:" + "A".repeat(40)), hash);
  assert.equal(magnetHash("magnet:?xt=urn:btih:" + "a".repeat(32)), "0".repeat(40));
  assert.equal(magnetHash("https://example.org/a.torrent"), undefined);
  const old = process.env.PROWLARR_KEY;
  process.env.PROWLARR_KEY = "private-key";
  try {
    const d = new Discovery({} as never);
    d.fetchPage = async (_request, provider, _url, parse) => {
      if (provider === "prowlarr-directory")
        return parse(JSON.stringify([{ id: 7, protocol: "torrent", enable: true, name: "1337x" }]));
      if (provider === "prowlarr")
        return parse(
          JSON.stringify([
            {
              indexerId: 7,
              guid: "https://1337x.to/torrent/1/Big-Buck-Bunny-2008-1080p/",
              title: "Big Buck Bunny 2008 1080p",
              indexer: "1337x",
              size: 123,
              seeders: 4,
              downloadUrl: "http://127.0.0.1:9696/7/download?apikey=private-key&link=private-link",
            },
          ]),
        );
      throw Error("ACCESS_REQUIRED");
    };
    const requests: { url: string; redirect?: string }[] = [];
    (d as unknown as { http: typeof fetch }).http = async (input, init) => {
      requests.push({ url: String(input), redirect: init?.redirect });
      return new Response(null, {
        status: 301,
        headers: { location: "magnet:?xt=urn:btih:" + "A".repeat(40) + "&dn=x" },
      });
    };
    const result = await d.collect(
      crypto.randomUUID(),
      {
        data: { id: "film", name: "Big Buck Bunny", aliases: [], kind: "movie", year: 2008 },
        season: 1,
        units: [1],
      },
      async () => true,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].redirect, "manual");
    const found = result.hits.find((h) => h.provider === "prowlarr");
    assert.equal(found?.origin, "1337x");
    assert.equal(found?.infoHash, hash);
    assert.doesNotMatch(JSON.stringify(result), /private-key|private-link|1337x\.to\/torrent/);
  } finally {
    if (old === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = old;
  }
});
test("reject spin-offs, alternate runs, incorrect ranges, specials and wrong seasons", () => {
  const manga = rank(catalog[1], [
    "Paper Comet v012-023",
    "Paper Comet Heroines v01-02",
    "Paper Comet v01-02",
  ]);
  assert.deepEqual(
    manga.map((x) => x.outcome),
    ["review", "reject", "reject"],
  );
  const series = catalog.find((t) => t.id === "superior-2013");
  assert.ok(series);
  const rows = rank(series, [
    "Superior Spider-Man #1 – 33 + Extras (2013-2014)",
    "Superior Spider-Man Team-Up #1 (2013)",
    "Amazing Spider-Man #1 (2013)",
    "Superior Spider-Man #1 (2023)",
  ]);
  assert.deepEqual(rows[0].units, [1, 2, 3]);
  assert.ok(rows.slice(1).every((r) => r.outcome === "reject"));
  assert.ok(
    rank(catalog[2], ["Harbor Lights S02E01", "Harbor Lights S01E01 Trailer"]).every(
      (r) => r.outcome === "reject",
    ),
  );
  assert.ok(queries({ data: series, season: 1, units: [1] }).includes("Superior Spider-Man 2013"));
});
test("rank actual release names without extensions, stable against order and duplicates", () => {
  const film = catalog.find((t) => t.id === "tmdb:1858");
  assert.ok(film);
  const names = [
    "Transformers 2007 1080p Remux",
    "Transformers 2007 2160p HDR10 Remux",
    "Transformers 2007 2160p DV Remux",
    "Transformers 2007 trailer",
  ];
  const ranked = rank(film, names);
  assert.equal(ranked[0].hit.name, names[2]);
  assert.deepEqual(ranked, rank(film, [...names, names[2]].reverse()));
  const anime = rank({ ...catalog[2], kind: "anime" }, [
    "Harbor Lights S01 BD 1080p",
    "Harbor Lights S01 2160p Remux",
  ]);
  assert.match(anime[0].hit.name, /1080p/);
  assert.ok(anime.every((x) => x.outcome !== "eligible"));
});
test("Criterion tiers dominate and sub-4K-HDR ranks by size", () => {
  const film = catalog.find((t) => t.id === "tmdb:1858");
  assert.ok(film);
  const make = (name: string, bytes: number): Hit => ({
    provider: "nyaa",
    ref: "/" + name,
    name,
    bytes,
  });
  const gb = (n: number) => n * 1024 ** 3;
  const ranked = decide({ data: film!, season: 1, units: [1] }, [
    make("Transformers 2007 1080p", gb(12)),
    make("Transformers 2007 2160p SDR", gb(8)),
    make("Transformers 2007 2160p HDR10", gb(20)),
    make("Transformers 2007 Criterion 1080p", gb(10)),
    make("Transformers 2007 Criterion 2160p DV", gb(30)),
  ]);
  assert.deepEqual(
    ranked.map((v) => v.hit.name),
    [
      "Transformers 2007 Criterion 2160p DV",
      "Transformers 2007 Criterion 1080p",
      "Transformers 2007 2160p HDR10",
      "Transformers 2007 1080p",
      "Transformers 2007 2160p SDR",
    ],
  );
  const restored = decide({ data: film!, season: 1, units: [1] }, [
    make("Transformers 2007 Criterion 4K Restored 1080p", gb(11)),
    make("Transformers 2007 Criterion 2160p DV", gb(30)),
  ]);
  assert.equal(restored[0].hit.name, "Transformers 2007 Criterion 2160p DV");
});

async function seedTitles(state: State, titles: Title[]) {
  await state.tx(async (db) => {
    for (const title of titles) await state.put(db, title);
  });
}

async function seedSearch(state: State, request: string, titleId: string) {
  await state.pool.query(
    "insert into requests(id,actor,title,season,units) values($1,'test',$2,1,$3)",
    [request, titleId, [1]],
  );
  await state.pool.query("insert into searches(request,attempt) values($1,1)", [request]);
}

const sixKinds: { kind: Title["kind"]; marker: string; name: string; typo: string; title: Title }[] = [
  {
    kind: "movie",
    marker: "movie",
    name: "Quantum Harbor",
    typo: "qntm hrb",
    title: { id: "test-movie", name: "Quantum Harbor", year: 2024, kind: "movie", aliases: [] },
  },
  {
    kind: "tv",
    marker: "tv show",
    name: "Velvet Horizon",
    typo: "vlvt hrzon",
    title: {
      id: "test-tv",
      name: "Velvet Horizon",
      year: 2024,
      kind: "tv",
      aliases: [],
      seasons: [{ total: 4, released: 4 }],
    },
  },
  {
    kind: "animeMovie",
    marker: "anime movie",
    name: "Amber Meridian",
    typo: "ambr mrdan",
    title: {
      id: "test-anime-movie",
      name: "Amber Meridian",
      year: 2024,
      kind: "animeMovie",
      aliases: [],
    },
  },
  {
    kind: "anime",
    marker: "anime",
    name: "Cobalt Lantern",
    typo: "cblt lntrn",
    title: {
      id: "test-anime",
      name: "Cobalt Lantern",
      year: 2024,
      kind: "anime",
      aliases: [],
      seasons: [{ total: 6, released: 6 }],
    },
  },
  {
    kind: "comic",
    marker: "comic",
    name: "Signal Lantern",
    typo: "sgnl lntrn",
    title: {
      id: "test-comic",
      name: "Signal Lantern",
      year: 2024,
      kind: "comic",
      aliases: [],
      released: 4,
    },
  },
  {
    kind: "manga",
    marker: "manga",
    name: "Silent Tide",
    typo: "slnt td",
    title: {
      id: "test-manga",
      name: "Silent Tide",
      year: 2024,
      kind: "manga",
      aliases: [],
      released: 4,
      finished: true,
      publication: { through: 4, finished: true, source: "test" },
    },
  },
];

async function seedSixKinds(state: State) {
  await seedTitles(
    state,
    sixKinds.map((entry) => entry.title),
  );
}

test("literal matches use zero title inference with Brave enabled across all six media types", async () => {
  const previous = process.env.BRAVE_SEARCH_KEY;
  process.env.BRAVE_SEARCH_KEY = "test-brave-key";
  try {
    await withSchema(async (state) => {
      await seedSixKinds(state);
      let calls = 0;
      const requests = new Requests(
        state,
        () => ({ search: async () => [] }),
        undefined,
        {
          suggest: async () => {
            calls++;
            return null;
          },
        },
      );
      for (const [index, entry] of sixKinds.entries()) {
        const reply = await requests.handle(
          "telegram:42",
          `literal-${index}`,
          `download ${entry.name} ${entry.marker}`,
        );
        assert.match(
          reply.text,
          new RegExp(`${entry.name} \\(2024, ${entry.kind}\\)`),
          entry.kind,
        );
        assert.match(reply.text, /Reply yes to confirm, or cancel\./, entry.kind);
      }
      assert.equal(calls, 0);
    });
  } finally {
    if (previous === undefined) delete process.env.BRAVE_SEARCH_KEY;
    else process.env.BRAVE_SEARCH_KEY = previous;
  }
});

test("unresolved typos use optional local inference with Brave disabled across all six media types", async () => {
  const previous = process.env.BRAVE_SEARCH_KEY;
  delete process.env.BRAVE_SEARCH_KEY;
  try {
    await withSchema(async (state) => {
      await seedSixKinds(state);
      const inputs: string[] = [];
      const requests = new Requests(
        state,
        () => ({ search: async () => [] }),
        undefined,
        {
          suggest: async (task, input) => {
            assert.equal(task, "title");
            inputs.push(input);
            return sixKinds.find((entry) => input.includes(entry.typo))?.name ?? null;
          },
        },
      );
      for (const [index, entry] of sixKinds.entries()) {
        const reply = await requests.handle(
          "telegram:42",
          `typo-${index}`,
          `download ${entry.typo} ${entry.marker}`,
        );
        assert.match(
          reply.text,
          new RegExp(`${entry.name} \\(2024, ${entry.kind}\\)`),
          entry.kind,
        );
        assert.match(reply.text, /Reply yes to confirm, or cancel\./, entry.kind);
      }
      assert.equal(inputs.length, sixKinds.length);
    });
  } finally {
    if (previous !== undefined) process.env.BRAVE_SEARCH_KEY = previous;
  }
});

test("unresolved input keeps a usable clarification or retry path on every inference failure", async () => {
  await withSchema(async (state) => {
  await seedSixKinds(state);
  const provider = () => ({ search: async () => [] });
  const ask = (requests: Requests, mid: string, text: string) =>
    requests.handle("telegram:42", mid, text);

  const offline = new Requests(state as unknown as State, provider, undefined, {
    suggest: async () => null,
  });
  const offlineMovie = await ask(offline, "offline-1", "download zorblax movie");
  assert.match(offlineMovie.text, /No reliable match/);
  assert.match(offlineMovie.text, /\/lookup movie, \/lookup manga or \/lookup anime/);
  const offlineComic = await ask(offline, "offline-2", "download zorblax comic");
  assert.match(offlineComic.text, /^Looking for "zorblax"\. I'll start it if I find an exact match, and ask you if I'm not sure\.$/);
  assert.doesNotMatch(offlineComic.text, /No reliable match/);

  const throws = new Requests(state as unknown as State, provider, undefined, {
    suggest: async () => {
      throw Error("AI_OFFLINE");
    },
  });
  const crashed = await ask(throws, "throw-1", "download zorblax tv show");
  assert.match(crashed.text, /No reliable match/);
  assert.match(crashed.text, /\/lookup/);

  for (const [index, bad] of [
    "",
    "   ",
    "line\nbreak",
    "x".repeat(121),
    "bad\u0000output",
    42,
  ].entries()) {
    const invalid = new Requests(state as unknown as State, provider, undefined, {
      suggest: async () => bad as unknown as string,
    });
    const reply = await ask(invalid, `bad-${index}`, `download zorblax${index} manga`);
    assert.match(reply.text, /No reliable match/);
    assert.match(reply.text, /\/lookup/);
    assert.ok(!reply.text.includes("Did you mean"), `bad output leaked: ${String(bad)}`);
  }

  const unmatched = new Requests(state as unknown as State, provider, undefined, {
    suggest: async () => "Unknown Garbage",
  });
  const clarified = await ask(unmatched, "unmatched-1", "download zorblax unmatched comic");
  assert.match(clarified.text, /^Looking for "zorblax unmatched"\. I'll start it/);
  assert.doesNotMatch(clarified.text, /No reliable match/);
  assert.doesNotMatch(clarified.text, /Unknown Garbage/);

  for (const [index, failure] of ["TMDB_CONFIG", "PROVIDER_DOWN"].entries()) {
    const outage = new Requests(
      state as unknown as State,
      () => ({
        search: async () => {
          throw Error(failure);
        },
      }),
      undefined,
      {
        suggest: async (_task, input) => (input.includes("qntm hrb") ? "Quantum Harbor" : null),
      },
    );
    const recovered = await ask(outage, `outage-${index}-ok`, "download qntm hrb movie");
    assert.match(recovered.text, /Quantum Harbor \(2024, movie\)/);
    assert.match(
      recovered.text,
      failure === "TMDB_CONFIG" ? /TMDB_CONFIG/ : /Metadata provider unavailable/,
    );
    const fallback = await ask(outage, `outage-${index}-miss`, `download zorblax outage ${index} comic`);
    assert.match(fallback.text, new RegExp(`^Looking for "zorblax outage ${index}"\\. I'll start it`));
    assert.doesNotMatch(fallback.text, /No reliable match/);
  }
  });
});

test("explicit comic miss persists intake, announces discovery, and replays once", async () => {
  await withSchema(async (state) => {
    await seedSixKinds(state);
    const intakeRows = async () =>
      (
        await state.pool.query(
          "select title_text,normalized,scope from comic_intakes where actor=$1 order by id",
          ["telegram:42"],
        )
      ).rows as { title_text: string; normalized: string; scope: Record<string, unknown> }[];
    const requests = new Requests(
      state,
      () => ({ search: async () => [] }),
      undefined,
      { suggest: async () => null },
    );
    const first = await requests.handle(
      "telegram:42",
      "comic-miss-1",
      "download Harbor Signal comic #2-4",
    );
    assert.match(first.text, /^Looking for "Harbor Signal" #2-4\. I'll start it if I find an exact match, and ask you if I'm not sure\.$/);
    assert.doesNotMatch(first.text, /No reliable match/);
    let intakes = await intakeRows();
    assert.equal(intakes.length, 1);
    assert.equal(intakes[0].title_text, "Harbor Signal");
    assert.equal(intakes[0].normalized, "harborsignal");
    assert.deepEqual(intakes[0].scope, { kind: "comic", issueFrom: 2, issueTo: 4 });
    const replay = await requests.handle(
      "telegram:42",
      "comic-miss-2",
      "download Harbor Signal comic #2-4",
    );
    assert.match(replay.text, /Already looking for Harbor Signal #2-4/);
    assert.doesNotMatch(replay.text, /No reliable match/);
    assert.doesNotMatch(replay.text, /Discovery started/);
    assert.equal((await intakeRows()).length, 1);
    const invalid = await requests.handle(
      "telegram:42",
      "comic-invalid-1",
      "download Harbor Signal comic #2-4.5",
    );
    assert.match(invalid.text, /No reliable match/);
    assert.doesNotMatch(invalid.text, /Discovery started/);
    assert.equal((await intakeRows()).length, 1);
    const plain = await requests.handle("telegram:42", "comic-plain-1", "download zorblax comic");
    assert.match(plain.text, /^Looking for "zorblax"\. I'll start it if I find an exact match, and ask you if I'm not sure\.$/);
    assert.doesNotMatch(plain.text, /No reliable match/);
    intakes = await intakeRows();
    assert.equal(intakes.length, 2);
    assert.equal(intakes[1].title_text, "zorblax");
    assert.deepEqual(intakes[1].scope, { kind: "comic" });
  });
});

test("discovery never runs local title inference when Brave is enabled, including provider outage", async () => {
  const previousBrave = process.env.BRAVE_SEARCH_KEY;
  const previousProwlarr = process.env.PROWLARR_KEY;
  const originalFetch = globalThis.fetch;
  process.env.BRAVE_SEARCH_KEY = "test-brave-key";
  delete process.env.PROWLARR_KEY;
  const globalCalls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    globalCalls.push(String(input));
    throw Error("UNEXPECTED_GLOBAL_FETCH");
  }) as typeof fetch;
  try {
    const film = catalog.find((entry) => entry.id === "tmdb:1858");
    assert.ok(film);
    await withSchema(async (state) => {
      const healthyRequest = crypto.randomUUID();
      await seedSearch(state, healthyRequest, film.id);
      const target = { data: film, season: 1, units: [1] };
      const seen: string[] = [];
      const http: typeof fetch = async (input) => {
        const url = new URL(String(input));
        seen.push(url.href);
        if (url.hostname === "archive.org") return Response.json({ response: { docs: [] } });
        if (url.hostname === "api.search.brave.com") return Response.json({ web: { results: [] } });
        throw Error("UNEXPECTED_PROVIDER");
      };
      const healthy = await new Discovery(state, http).collect(
        healthyRequest,
        target,
        async () => true,
      );
      assert.deepEqual(globalCalls, []);
      assert.ok(seen.some((url) => url.includes("api.search.brave.com")));
      assert.ok(healthy.notes.some((note) => note.startsWith("web")));
    });
    await withSchema(async (state) => {
      const outageRequest = crypto.randomUUID();
      await seedSearch(state, outageRequest, film.id);
      const target = { data: film, season: 1, units: [1] };
      const outageHttp: typeof fetch = async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "archive.org") return Response.json({ response: { docs: [] } });
        if (url.hostname === "api.search.brave.com") return new Response("down", { status: 503 });
        throw Error("UNEXPECTED_PROVIDER");
      };
      const degraded = await new Discovery(state, outageHttp).collect(
        outageRequest,
        target,
        async () => true,
      );
      assert.deepEqual(globalCalls, []);
      assert.ok(degraded.notes.some((note) => note.includes("RATE_LIMIT")));
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousBrave === undefined) delete process.env.BRAVE_SEARCH_KEY;
    else process.env.BRAVE_SEARCH_KEY = previousBrave;
    if (previousProwlarr === undefined) delete process.env.PROWLARR_KEY;
    else process.env.PROWLARR_KEY = previousProwlarr;
  }
});
