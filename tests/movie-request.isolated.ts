import assert from "node:assert/strict";
import test from "node:test";
import { resolve, type Title } from "../packages/core/catalog";
import { FilmMetadata } from "../packages/core/films";
import { interpretMovieRequest } from "../packages/core/movie-requests";
import type { MetadataProvider } from "../packages/core/providers";
import { movieRequest, Requests } from "../packages/core/requests";
import type { State } from "../packages/core/state";
import { withSchema } from "./helpers/pg";

type ClaimValue = { id?: string; time?: string; precision?: number };
const claim = (value: ClaimValue) => ({ rank: "normal", mainsnak: { datavalue: { value } } });
const entity = (id: string, name: string, year: number, type: string) => ({
  id,
  labels: { en: { value: name } },
  claims: {
    P31: [claim({ id: type })],
    P577: [claim({ time: `+${year}-00-00T00:00:00Z`, precision: 9 })],
  },
});

// Offline fixture of public catalog records: compact "raygun" does not return the
// film from Wikidata entity search, while the split spelling "ray gun" does.
const raygunEntities: Record<string, unknown> = {
  Q1048664: entity("Q1048664", "raygun", 2024, "Q728"),
  Q7297558: entity("Q7297558", "Ray Gun", 1993, "Q1002697"),
  Q126722991: entity("Q126722991", "Ray Gunn", 2026, "Q11424"),
  Q65032373: entity("Q65032373", "Ray Gun Virus", 1966, "Q11424"),
  Q100798457: entity("Q100798457", "Ray Gunn", 1952, "Q5"),
};
function wikidataFixture(searched: string[]) {
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://www.wikidata.org");
    assert.equal(url.pathname, "/w/api.php");
    assert.equal(init?.redirect, "error");
    const action = url.searchParams.get("action");
    if (action === "wbsearchentities") {
      const term = url.searchParams.get("search") ?? "";
      searched.push(term);
      const ids =
        term === "raygun"
          ? ["Q1048664", "Q7297558"]
          : term === "ray gun"
            ? ["Q7297558", "Q126722991", "Q65032373", "Q100798457"]
            : term === "ray gunn"
              ? ["Q126722991", "Q100798457"]
              : term === "Ray Gunn"
                ? ["Q126722991"]
                : term === "raygun 2026"
                  ? ["Q126722991"]
                  : [];
      return Response.json({ search: ids.map((id) => ({ id })) });
    }
    if (action === "wbgetentities") {
      const requested = (url.searchParams.get("ids") ?? "").split("|").filter(Boolean);
      const selected: Record<string, unknown> = {};
      for (const id of requested)
        if (Object.hasOwn(raygunEntities, id)) selected[id] = raygunEntities[id];
      return Response.json({ entities: selected });
    }
    assert.fail(`unexpected Wikidata action: ${action}`);
  };
  return http;
}

async function seedTitles(state: State, titles: Title[]) {
  await state.tx(async (db) => {
    for (const title of titles) await state.put(db, title);
  });
}

async function requestRows(state: State) {
  return (
    await state.pool.query("select id,actor,title,season,units from requests order by created,id")
  ).rows as { id: string; actor: string; title: string; season: number; units: number[] }[];
}

async function searchCount(state: State) {
  return Number(
    (await state.pool.query("select count(*)::int as n from searches")).rows[0]?.n ?? 0,
  );
}

async function conversation(state: State, actor: string) {
  const rows = (
    await state.pool.query("select context from conversations where actor=$1", [actor])
  ).rows as { context: Record<string, unknown> }[];
  return rows[0]?.context;
}

const providerFor =
  (titles: Title[], seen?: string[]): ((name: string) => MetadataProvider) =>
  (name) => {
    assert.equal(name, "movie");
    return {
      search: async (query) => {
        seen?.push(query);
        return titles;
      },
    };
  };

test("compact film retrieval finds Ray Gunn through bounded public search and title ranking", async () => {
  const searched: string[] = [];
  const titles = await new FilmMetadata(wikidataFixture(searched)).search("raygun");
  assert.deepEqual(
    titles.map(({ id, name, kind, year }) => ({ id, name, kind, year })),
    [
      { id: "wikidata:Q126722991", name: "Ray Gunn", kind: "movie", year: 2026 },
      { id: "wikidata:Q65032373", name: "Ray Gun Virus", kind: "movie", year: 1966 },
    ],
  );
  assert.deepEqual(searched, ["raygun", "ray gun"]);

  const repeated: string[] = [];
  const trailing = await new FilmMetadata(wikidataFixture(repeated)).search("raygunn");
  assert.deepEqual(
    trailing.map((entry) => entry.id),
    ["wikidata:Q126722991"],
  );
  assert.deepEqual(repeated, ["raygunn", "raygun", "ray gunn"]);
  assert.ok(searched.length <= 6 && repeated.length <= 6);
});

test("non-film entities and unknown compact titles never produce a film match", async () => {
  const searched: string[] = [];
  const http = wikidataFixture(searched);
  const provider = new FilmMetadata(http);
  assert.deepEqual(await provider.search("zqxjv"), []);
  const onlyNonFilm = await new FilmMetadata(async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("action") === "wbsearchentities")
      return Response.json({ search: [{ id: "Q7297558" }, { id: "Q100798457" }] });
    return Response.json({
      entities: { Q7297558: raygunEntities.Q7297558, Q100798457: raygunEntities.Q100798457 },
    });
  }).search("raygun");
  assert.deepEqual(onlyNonFilm, []);
});

test("exact Telegram request identifies Ray Gunn, requires explicit yes and keeps Spanish subtitles requested for later seeking", async () => {
  await withSchema(async (state) => {
    const searched: string[] = [];
    const requests = new Requests(state, () => new FilmMetadata(wikidataFixture(searched)));
    const offer = await requests.handle(
      "telegram:42",
      "movie-1",
      "download the raygun movie with Spanish subs",
    );
    assert.match(
      offer.text,
      /1\. Ray Gunn \(2026, movie\) #1 · search for sources · Spanish subtitles requested; movie imports first, subtitles sought later/,
    );
    assert.match(offer.text, /Reply yes to confirm, or cancel\./);
    assert.ok(!offer.text.includes("Ray Gun Virus"));
    assert.equal(offer.request, undefined);
    assert.equal((await requestRows(state)).length, 0);
    assert.equal(await searchCount(state), 0);
    assert.deepEqual(searched, ["raygun", "ray gun"]);

    const confirmed = await requests.handle("telegram:42", "movie-2", "yes");
    assert.ok(confirmed.request);
    assert.match(confirmed.text, /Ray Gunn \(2026, movie\) · 1 · searching/);
    const rows = await requestRows(state);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "wikidata:Q126722991");
    assert.equal(rows[0].id, confirmed.request);
    assert.equal(await searchCount(state), 1);
  });
});

test("compact spelling, trailing repeated letter and year queries resolve through the same path", async () => {
  for (const message of [
    "download the raygunn movie with Spanish subtitles",
    "Download Ray Gunn movie",
    "download the raygun 2026 movie with Spanish subs",
  ]) {
    await withSchema(async (state) => {
      const requests = new Requests(state, () => new FilmMetadata(wikidataFixture([])));
      const reply = await requests.handle("telegram:42", crypto.randomUUID(), message);
      assert.match(reply.text, /Ray Gunn \(2026, movie\) #1/);
      assert.match(reply.text, /Reply yes to confirm, or cancel\./);
      assert.equal((await requestRows(state)).length, 0);
    });
  }
  assert.deepEqual(movieRequest("download the director's cut raygun movie with Spanish subs"), {
    query: "director's cut raygun",
    local: "director's cut raygun movie",
    subtitles: "Spanish subtitles requested; movie imports first, subtitles sought later",
  });
  assert.equal(movieRequest("yes"), undefined);
  assert.equal(movieRequest("/lookup movie raygun"), undefined);
  assert.equal(movieRequest("download the movie"), undefined);
});

test("negative movie requests and ambiguous titles do not auto-confirm", async () => {
  const seen: string[] = [];
  await withSchema(async (negative) => {
    const missing = new Requests(
      negative,
      providerFor([{ id: "wikidata:Q999", name: "Harbor", year: 2020, kind: "movie", aliases: [] }], seen),
    );
    const none = await missing.handle(
      "telegram:42",
      "neg-1",
      "download the zorblax movie with Spanish subs",
    );
    assert.match(none.text, /No reliable match/);
    assert.ok(!none.text.includes("Spanish subtitles requested; movie imports first, subtitles sought later"));
    assert.deepEqual(seen, ["zorblax"]);
    assert.equal((await requestRows(negative)).length, 0);
  });

  await withSchema(async (ambiguous) => {
    const both = new Requests(
      ambiguous,
      providerFor([
        { id: "wikidata:Q2", name: "Ray Gunn", year: 2026, kind: "movie", aliases: [] },
        { id: "wikidata:Q1", name: "Ray Gunn", year: 1988, kind: "movie", aliases: [] },
      ]),
    );
    const options = await both.handle(
      "telegram:42",
      "amb-1",
      "download the raygun movie with Spanish subs",
    );
    assert.match(options.text, /1\. Ray Gunn \(1988, movie\)/);
    assert.match(options.text, /2\. Ray Gunn \(2026, movie\)/);
    assert.match(options.text, /Spanish subtitles requested; movie imports first, subtitles sought later/);
    assert.match(options.text, /Reply with a number to confirm, or cancel\./);
    assert.equal((await requestRows(ambiguous)).length, 0);
  });
});

test("local catalog movie and typo requests remain local without public lookup calls", async () => {
  await withSchema(async (state) => {
    let calls = 0;
    const requests = new Requests(state, () => ({
      search: async () => {
        calls++;
        return [];
      },
    }));
    const movies = await requests.handle("local", "local-1", "Download the Transformers movie");
    assert.match(movies.text, /Transformers \(2007, movie\)/);
    assert.match(movies.text, /The Transformers: The Movie \(1986, movie\)/);
    assert.match(movies.text, /Reply with a number to confirm, or cancel\./);
    const typo = await requests.handle("local", "local-2", "Download Superior Spidermna");
    assert.match(typo.text, /2013/);
    assert.match(typo.text, /2018/);
    assert.match(typo.text, /2023/);
    assert.equal(calls, 0);
    assert.equal((await requestRows(state)).length, 0);
  });
});

const naturalClaim = (value: ClaimValue) => ({
  rank: "normal",
  mainsnak: { datavalue: { value } },
});
const naturalEntity = (id: string, name: string, year: number, type: string, director?: string) => ({
  id,
  labels: { en: { value: name } },
  claims: {
    P31: [naturalClaim({ id: type })],
    P577: [naturalClaim({ time: `+${year}-00-00T00:00:00Z`, precision: 9 })],
    ...(director ? { P57: [naturalClaim({ id: director })] } : {}),
  },
});
const naturalLabels = (id: string, name: string) => ({ id, labels: { en: { value: name } } });
const naturalNormalize = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function naturalWikidata(searched: string[]) {
  const films: Record<string, unknown> = {
    Q1048664: naturalEntity("Q1048664", "raygun", 2024, "Q728"),
    Q7297558: naturalEntity("Q7297558", "Ray Gun", 1993, "Q1002697"),
    Q126722991: naturalEntity("Q126722991", "Ray Gunn", 2026, "Q11424", "Q900001"),
    Q126722992: naturalEntity("Q126722992", "Ray Gunn", 1988, "Q11424", "Q900003"),
    Q65032373: naturalEntity("Q65032373", "Ray Gun Virus", 1966, "Q11424"),
    Q126722993: naturalEntity(
      "Q126722993",
      "Good Luck, Have Fun, Don't Die",
      2025,
      "Q11424",
      "Q900002",
    ),
    Q1984: naturalEntity("Q1984", "Dune", 1984, "Q11424"),
    Q2021: naturalEntity("Q2021", "Dune", 2021, "Q11424"),
  };
  const directors: Record<string, unknown> = {
    Q900001: naturalLabels("Q900001", "Brad Bird"),
    Q900002: naturalLabels("Q900002", "Gore Verbinski"),
    Q900003: naturalLabels("Q900003", "Other Director"),
  };
  const idsFor = (term: string): string[] => {
    const normalized = naturalNormalize(term);
    if (normalized === "raygun") return ["Q1048664", "Q7297558"];
    if (normalized === "ray gun" || normalized === "ray gunn") {
      return ["Q126722991", "Q126722992", "Q65032373"];
    }
    if (normalized.includes("good luck") || normalized.includes("good luk")) {
      return ["Q126722993"];
    }
    if (normalized === "dune" || normalized === "dune 2021") return ["Q1984", "Q2021"];
    return [];
  };
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://www.wikidata.org");
    assert.equal(init?.redirect, "error");
    const action = url.searchParams.get("action");
    if (action === "wbsearchentities") {
      const term = url.searchParams.get("search") ?? "";
      searched.push(term);
      return Response.json({ search: idsFor(term).map((id) => ({ id })) });
    }
    if (action === "wbgetentities") {
      const requested = (url.searchParams.get("ids") ?? "").split("|").filter(Boolean);
      const selected: Record<string, unknown> = {};
      for (const id of requested) {
        const value = films[id] ?? directors[id];
        if (value) selected[id] = value;
      }
      return Response.json({ entities: selected });
    }
    assert.fail(`unexpected Wikidata action: ${action}`);
  };
  return { http, searched };
}

test("informal English and Spanish movie requests keep subtitle and audio scope distinct", async () => {
  const informal = interpretMovieRequest(
    "yo can u grab the raygunn movie 2026 with spanish subs plz",
  );
  assert.ok(informal);
  assert.equal(informal.title, "raygunn");
  assert.equal(informal.year, 2026);
  assert.equal(informal.subtitleLanguage, "Spanish");
  assert.equal(informal.audio, undefined);

  const spanishSubs = interpretMovieRequest(
    "descarga la película raygun 2026 con subtítulos en español, por favor",
  );
  assert.ok(spanishSubs);
  const spanishAudio = interpretMovieRequest(
    "bájame la película raygun 2026 con audio en español",
  );
  assert.ok(spanishAudio);
  assert.deepEqual(
    {
      title: spanishSubs.title,
      year: spanishSubs.year,
      subtitles: spanishSubs.subtitleLanguage,
      audio: spanishSubs.audio,
    },
    { title: "raygun", year: 2026, subtitles: "Spanish", audio: undefined },
  );
  assert.deepEqual(
    {
      title: spanishAudio.title,
      year: spanishAudio.year,
      subtitles: spanishAudio.subtitleLanguage,
      audio: spanishAudio.audio,
    },
    { title: "raygun", year: 2026, subtitles: undefined, audio: "Spanish" },
  );
  const both = interpretMovieRequest(
    "descarga raygun con subtítulos en español y audio original",
  );
  assert.equal(both?.subtitleLanguage, "Spanish");
  assert.equal(both?.audio, "original");

  await withSchema(async (state) => {
    const requests = new Requests(
      state,
      () => new FilmMetadata(naturalWikidata([]).http),
    );
    const subtitleOffer = await requests.handle(
      "telegram:42",
      "scope-sub",
      "yo can u grab the raygunn movie 2026 with spanish subs plz",
    );
    assert.match(
      subtitleOffer.text,
      /Ray Gunn \(2026, movie\) #1 · search for sources · Spanish subtitles requested; movie imports first, subtitles sought later/,
    );
    assert.ok(!subtitleOffer.text.includes("audio requested"));
    const audioOffer = await requests.handle(
      "telegram:42",
      "scope-audio",
      "bájame la película raygun 2026 con audio en español",
    );
    assert.match(audioOffer.text, /Ray Gunn \(2026, movie\) #1/);
    assert.match(audioOffer.text, /Spanish audio requested; not yet verified or guaranteed/);
    assert.ok(!audioOffer.text.includes("subtitles requested"));
    assert.equal((await requestRows(state)).length, 0);
    const audioContext = (await conversation(state, "telegram:42")) as {
      choices?: { preference?: { audio?: string; subtitleLanguage?: string } }[];
    };
    assert.equal(audioContext.choices?.[0]?.preference?.audio, "Spanish");
    assert.equal(audioContext.choices?.[0]?.preference?.subtitleLanguage, undefined);

    const audioConfirmed = await requests.handle("telegram:42", "scope-audio-yes", "yes");
    assert.ok(audioConfirmed.request);
    assert.match(audioConfirmed.text, /Ray Gunn \(2026, movie\) · 1 · searching/);
    assert.match(audioConfirmed.text, /Spanish audio requested; not yet verified or guaranteed/);
    assert.ok(!audioConfirmed.text.includes("subtitles requested"));
    const confirmedContext = (await conversation(state, "telegram:42")) as {
      preference?: { audio?: string; subtitleLanguage?: string };
    };
    assert.equal(confirmedContext.preference?.audio, "Spanish");
    assert.equal(confirmedContext.preference?.subtitleLanguage, undefined);
    const rows = await requestRows(state);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, audioConfirmed.request);
  });
});

test("director, platform and incomplete or mistyped titles resolve to a verified film without invented facts", async () => {
  const { http, searched } = naturalWikidata([]);
  const spanish = interpretMovieRequest(
    "descarga la película raygun de Brad Bird en Netflix con subtítulos en español",
  );
  assert.ok(spanish);
  assert.equal(spanish.title, "raygun");
  assert.equal(spanish.director, "Brad Bird");
  assert.equal(spanish.platform, "Netflix");
  await withSchema(async (state) => {
    const requests = new Requests(state, () => new FilmMetadata(http));
    const offer = await requests.handle(
      "telegram:42",
      "ctx-1",
      "descarga la película raygun de Brad Bird en Netflix con subtítulos en español",
    );
    assert.match(
      offer.text,
      /1\. Ray Gunn \(2026, movie\) #1 · search for sources · Spanish subtitles requested/,
    );
    assert.ok(!offer.text.includes("1988"));
    assert.ok(!offer.text.includes("Ray Gun Virus"));
    assert.ok(!offer.text.includes("Brad Bird"));
    assert.ok(!offer.text.includes("Netflix"));
    assert.ok(searched.length <= 8);

    const incomplete = await requests.handle(
      "telegram:42",
      "ctx-2",
      "download the Good Luck Don’t Die movie directed by Gore Verbinski with Spanish subs",
    );
    assert.match(
      incomplete.text,
      /Good Luck, Have Fun, Don't Die \(2025, movie\) #1 · search for sources · Spanish subtitles requested/,
    );
    assert.ok(!incomplete.text.includes("Gore Verbinski"));
    const typo = await requests.handle(
      "telegram:42",
      "ctx-3",
      "download the good luk dont die movie",
    );
    assert.match(typo.text, /Good Luck, Have Fun, Don't Die \(2025, movie\)/);
    const unknown = await requests.handle(
      "telegram:42",
      "ctx-4",
      "download the Good Luck Dont Cry movie",
    );
    assert.match(unknown.text, /No reliable match/);
  });

  const rawContext = await new FilmMetadata(naturalWikidata([]).http).search(
    "raygun Brad Bird Netflix",
  );
  assert.deepEqual(
    rawContext.map(({ name, year }) => ({ name, year })),
    [{ name: "Ray Gunn", year: 2026 }],
  );
});

test("ambiguous remakes clarify and explicit year narrows the request", async () => {
  const { http } = naturalWikidata([]);
  await withSchema(async (state) => {
    const requests = new Requests(state, () => new FilmMetadata(http));
    const ambiguous = await requests.handle("telegram:42", "amb-remake", "download the Dune movie");
    assert.match(ambiguous.text, /1\. Dune \(1984, movie\)/);
    assert.match(ambiguous.text, /2\. Dune \(2021, movie\)/);
    assert.match(ambiguous.text, /Reply with a number to confirm, or cancel\./);
    assert.equal((await requestRows(state)).length, 0);

    const explicit = await requests.handle(
      "telegram:42",
      "amb-year",
      "download the Dune (2021) movie with Spanish subs",
    );
    assert.match(
      explicit.text,
      /1\. Dune \(2021, movie\) #1 · search for sources · Spanish subtitles requested/,
    );
    assert.ok(!explicit.text.includes("1984"));
    assert.match(explicit.text, /Reply yes to confirm, or cancel\./);
    assert.equal((await requestRows(state)).length, 0);

    const spanish = interpretMovieRequest(
      "descarga la película Dune del 2021 con subtítulos en español",
    );
    assert.ok(spanish);
    assert.equal(spanish.title, "Dune");
    assert.equal(spanish.year, 2021);
    assert.equal(spanish.subtitleLanguage, "Spanish");
    const localized = await requests.handle(
      "telegram:42",
      "amb-es",
      "descarga la película Dune del 2021 con subtítulos en español",
    );
    assert.match(localized.text, /1\. Dune \(2021, movie\) #1/);
    assert.ok(!localized.text.includes("1984"));
  });
});

test("audio and subtitle preferences persist distinctly through numbered selection and confirmation", async () => {
  const { http } = naturalWikidata([]);
  await withSchema(async (state) => {
    const requests = new Requests(state, () => new FilmMetadata(http));
    const offer = await requests.handle(
      "telegram:42",
      "pref-offer",
      "descarga la película Dune con subtítulos en español y audio en inglés",
    );
    assert.match(offer.text, /1\. Dune \(1984, movie\).*Spanish subtitles requested.*English audio requested; not yet verified or guaranteed/);
    assert.match(offer.text, /2\. Dune \(2021, movie\).*Spanish subtitles requested.*English audio requested; not yet verified or guaranteed/);
    assert.ok(!offer.text.includes("audio sought later"));
    const ctx = (await conversation(state, "telegram:42")) as {
      choices?: { preference?: { subtitleLanguage?: string; audio?: string } }[];
    };
    assert.equal(ctx.choices?.[1]?.preference?.subtitleLanguage, "Spanish");
    assert.equal(ctx.choices?.[1]?.preference?.audio, "English");
    const chosen = await requests.handle("telegram:42", "pref-pick", "2");
    assert.ok(chosen.request);
    assert.match(chosen.text, /Dune \(2021, movie\) · 1 · searching/);
    assert.match(chosen.text, /Spanish subtitles requested; movie imports first, subtitles sought later/);
    assert.match(chosen.text, /English audio requested; not yet verified or guaranteed/);
    const rows = await requestRows(state);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "wikidata:Q2021");
    const chosenContext = (await conversation(state, "telegram:42")) as {
      preference?: { subtitleLanguage?: string; audio?: string };
    };
    assert.equal(chosenContext.preference?.subtitleLanguage, "Spanish");
    assert.equal(chosenContext.preference?.audio, "English");
  });
});

test("literal movie and film title words and numeric titles resolve through raw requests", async () => {
  await withSchema(async (state) => {
    await seedTitles(state, [
      {
        id: "movie-43",
        name: "Movie 43",
        year: 2013,
        kind: "movie",
        aliases: [],
      },
      {
        id: "lego-movie",
        name: "The Lego Movie",
        year: 2014,
        kind: "movie",
        aliases: [],
      },
      {
        id: "film-stars",
        name: "Film Stars Don't Die in Liverpool",
        year: 2017,
        kind: "movie",
        aliases: [],
      },
      {
        id: "blade-2049",
        name: "Blade Runner 2049",
        year: 2017,
        kind: "movie",
        aliases: [],
      },
      {
        id: "nineteen17",
        name: "1917",
        year: 2019,
        kind: "movie",
        aliases: [],
      },
    ]);
    let providerCalls = 0;
    const requests = new Requests(state, () => ({
      search: async () => {
        providerCalls++;
        return [];
      },
    }));
    for (const [mid, message, expected] of [
      ["lit-1", "download the movie Movie 43", /Movie 43 \(2013, movie\)/],
      ["lit-2", "download Movie 43 movie", /Movie 43 \(2013, movie\)/],
      ["lit-3", "download the Lego Movie movie", /The Lego Movie \(2014, movie\)/],
      [
        "lit-4",
        "download the Film Stars Don't Die in Liverpool movie",
        /Film Stars Don't Die in Liverpool \(2017, movie\)/,
      ],
      ["lit-5", "download the Blade Runner 2049 movie", /Blade Runner 2049 \(2017, movie\)/],
      ["lit-7", "download 1917 movie", /1917 \(2019, movie\)/],
      ["lit-8", "bájame la película Movie 43", /Movie 43 \(2013, movie\)/],
    ] as const) {
      const reply = await requests.handle("telegram:42", mid, message);
      assert.match(reply.text, expected, message);
      assert.match(reply.text, /Reply yes to confirm, or cancel\./, message);
    }
    assert.equal(providerCalls, 0);
    const items = (
      (await state.pool.query("select data from titles order by id")).rows as {
        data: Title;
      }[]
    ).map((row) => row.data);
    assert.deepEqual(
      resolve("Download the Lego Movie", items).map((entry) => entry.name),
      ["The Lego Movie"],
    );
    assert.deepEqual(
      resolve("Download Blade Runner 2049", items).map((entry) => entry.name),
      ["Blade Runner 2049"],
    );
    assert.deepEqual(
      resolve("Download 1917", items).map((entry) => entry.name),
      ["1917"],
    );
  });
});

test("raw requests preserve full movie titles, capitalized title words and Spanish watch phrasing", async () => {
  for (const [message, title, year] of [
    ["download the Good Luck, Have Fun, Don't Die movie", "Good Luck, Have Fun, Don't Die", undefined],
    ["download Killers of the Flower Moon movie", "Killers of the Flower Moon", undefined],
    ["download No Country for Old Men movie", "No Country for Old Men", undefined],
    ["download The Lego Movie 2014", "The Lego Movie", 2014],
    ["download The Lego Movie 2014 movie", "The Lego Movie", 2014],
  ] as const) {
    const parsed = interpretMovieRequest(message);
    assert.equal(parsed?.title, title, message);
    assert.equal(parsed?.year, year, message);
    assert.equal(parsed?.director, undefined, message);
  }

  await withSchema(async (state) => {
    await seedTitles(state, [
      {
        id: "good-full",
        name: "Good Luck, Have Fun, Don't Die",
        year: 2025,
        kind: "movie",
        aliases: [],
      },
      {
        id: "killers-moon",
        name: "Killers of the Flower Moon",
        year: 2023,
        kind: "movie",
        aliases: [],
      },
      {
        id: "no-country",
        name: "No Country for Old Men",
        year: 2007,
        kind: "movie",
        aliases: [],
      },
      {
        id: "lego-movie",
        name: "The Lego Movie",
        year: 2014,
        kind: "movie",
        aliases: [],
      },
    ]);
    let providerCalls = 0;
    const requests = new Requests(state, () => ({
      search: async () => {
        providerCalls++;
        return [];
      },
    }));
    for (const [mid, message, expected] of [
      ["full-1", "download the Good Luck, Have Fun, Don't Die movie", /Good Luck, Have Fun, Don't Die \(2025, movie\)/],
      ["full-2", "download Killers of the Flower Moon movie", /Killers of the Flower Moon \(2023, movie\)/],
      ["full-3", "download No Country for Old Men movie", /No Country for Old Men \(2007, movie\)/],
      ["full-4", "download The Lego Movie 2014", /The Lego Movie \(2014, movie\)/],
      ["full-5", "download The Lego Movie 2014 movie", /The Lego Movie \(2014, movie\)/],
    ] as const) {
      const reply = await requests.handle("telegram:42", mid, message);
      assert.match(reply.text, expected, message);
      assert.match(reply.text, /Reply yes to confirm, or cancel\./, message);
    }
    assert.equal(providerCalls, 0);
  });

  const { http } = naturalWikidata([]);
  await withSchema(async (duneState) => {
    const dune = new Requests(duneState, () => new FilmMetadata(http));
    const watch = await dune.handle("telegram:42", "es-watch", "quiero ver la película Dune");
    assert.match(watch.text, /1\. Dune \(1984, movie\)/);
    assert.match(watch.text, /2\. Dune \(2021, movie\)/);
    assert.ok(!watch.text.includes("audio requested"));
    assert.ok(!watch.text.includes("subtitles requested"));
    for (const [mid, message] of [
      ["es-would", "me gustaría ver la película Dune 2021"],
      ["es-put", "ponme la película Dune 2021"],
    ] as const) {
      const reply = await dune.handle("telegram:42", mid, message);
      assert.match(reply.text, /1\. Dune \(2021, movie\) #1/, message);
      assert.match(reply.text, /Reply yes to confirm, or cancel\./, message);
      assert.ok(!reply.text.includes("1984"), message);
    }
    const audio = await dune.handle(
      "telegram:42",
      "es-audio",
      "descarga la película Dune con audio español",
    );
    assert.match(audio.text, /Dune \(1984, movie\).*Spanish audio requested; not yet verified or guaranteed/);
    assert.match(audio.text, /Dune \(2021, movie\).*Spanish audio requested; not yet verified or guaranteed/);
    assert.ok(!audio.text.includes("subtitles requested"));
  });
});
