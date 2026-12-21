import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { catalog, resolve, type Title } from "../packages/core/catalog";
import { FilmMetadata } from "../packages/core/films";
import type { MetadataProvider } from "../packages/core/providers";
import { movieRequest, type Reply, Requests } from "../packages/core/requests";
import type { State } from "../packages/core/state";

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

class MemoryState {
  readonly titles = new Map<string, Title>(catalog.map((entry) => [entry.id, entry]));
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Reply>();
  readonly requests: { id: string; actor: string; title: string; season: number; units: number[] }[] =
    [];
  readonly searches: string[] = [];
  private follows = new Map<string, { requested: number[] }>();
  private assets = new Map<string, string>();
  private next = 0;
  readonly pool = { query: (sql: string, params: unknown[] = []) => this.query(sql, params) };
  async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = {
      query: (sql: string, params: unknown[] = []) => this.query(sql, params),
    } as unknown as PoolClient;
    return fn(db);
  }
  async search(_db: PoolClient, text: string) {
    return resolve(
      text,
      [...this.titles.values()].filter((entry) => !entry.retired),
    );
  }
  async put(_db: PoolClient, title: Title) {
    this.titles.set(title.id, title);
  }
  async event() {}
  private async query(sqlText: string, params: unknown[]) {
    const sql = sqlText.replace(/\s+/g, " ").trim();
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql.startsWith("insert into conversations")) {
      const actor = String(params[0]);
      if (!this.conversations.has(actor)) this.conversations.set(actor, {});
      return ok([], 0);
    }
    if (sql.startsWith("select context from conversations"))
      return ok([{ context: structuredClone(this.conversations.get(String(params[0])) ?? {}) }]);
    if (sql.startsWith("select reply from messages")) {
      const key = `${String(params[0])}|${String(params[1])}`;
      return this.messages.has(key) ? ok([{ reply: this.messages.get(key) }]) : ok([], 0);
    }
    if (sql.startsWith("update conversations set context")) {
      this.conversations.set(String(params[1]), structuredClone(params[0] as Record<string, unknown>));
      return ok([], 1);
    }
    if (sql.startsWith("insert into messages values")) {
      this.messages.set(`${String(params[0])}|${String(params[1])}`, params[2] as Reply);
      return ok([], 1);
    }
    if (sql.startsWith("select data from titles where id="))
      return ok([{ data: this.titles.get(String(params[0])) }]);
    if (sql.startsWith("insert into follows")) {
      const key = [params[0], params[1], params[2]].join("|");
      if (!this.follows.has(key)) this.follows.set(key, { requested: [] });
      return ok([], 0);
    }
    if (sql.startsWith("select requested from follows")) {
      const key = [params[0], params[1], params[2]].join("|");
      return ok([{ requested: this.follows.get(key)?.requested ?? [] }]);
    }
    if (sql.startsWith("update follows set requested")) {
      const key = [params[0], params[1], params[2]].join("|");
      const row = this.follows.get(key) ?? { requested: [] };
      row.requested = [...row.requested, ...(params[3] as number[])];
      this.follows.set(key, row);
      return ok([], 1);
    }
    if (sql.startsWith("insert into requests")) {
      const id = `req-${++this.next}`;
      this.requests.push({
        id,
        actor: String(params[0]),
        title: String(params[1]),
        season: Number(params[2]),
        units: params[3] as number[],
      });
      return ok([{ id }], 1);
    }
    if (sql.startsWith("insert into assets")) {
      for (const unit of params[2] as number[])
        this.assets.set([params[0], params[1], unit].join("|"), String(params[3]));
      return ok([], 0);
    }
    if (sql.startsWith("select unit,state from assets")) {
      const rows = (params[2] as number[]).flatMap((unit) => {
        const state = this.assets.get([params[0], params[1], unit].join("|"));
        return state ? [{ unit, state }] : [];
      });
      return ok(rows);
    }
    if (sql.startsWith("update follows set downloaded")) return ok([], 1);
    if (sql.startsWith("insert into searches")) {
      this.searches.push(String(params[0]));
      return ok([], 1);
    }
    if (sql.startsWith("insert into events")) return ok([], 1);
    throw Error(`unexpected sql: ${sql}`);
  }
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
  const state = new MemoryState();
  const searched: string[] = [];
  const requests = new Requests(
    state as unknown as State,
    () => new FilmMetadata(wikidataFixture(searched)),
  );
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
  assert.equal(state.requests.length, 0);
  assert.equal(state.searches.length, 0);
  assert.deepEqual(searched, ["raygun", "ray gun"]);

  const confirmed = await requests.handle("telegram:42", "movie-2", "yes");
  assert.ok(confirmed.request);
  assert.match(confirmed.text, /Ray Gunn \(2026, movie\) · 1 · searching/);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].title, "wikidata:Q126722991");
  assert.equal(state.searches.length, 1);
});

test("compact spelling, trailing repeated letter and year queries resolve through the same path", async () => {
  for (const message of [
    "download the raygunn movie with Spanish subtitles",
    "Download Ray Gunn movie",
    "download the raygun 2026 movie with Spanish subs",
  ]) {
    const state = new MemoryState();
    const requests = new Requests(
      state as unknown as State,
      () => new FilmMetadata(wikidataFixture([])),
    );
    const reply = await requests.handle("telegram:42", crypto.randomUUID(), message);
    assert.match(reply.text, /Ray Gunn \(2026, movie\) #1/);
    assert.match(reply.text, /Reply yes to confirm, or cancel\./);
    assert.equal(state.requests.length, 0);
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
  const negative = new MemoryState();
  const seen: string[] = [];
  const missing = new Requests(
    negative as unknown as State,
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
  assert.equal(negative.requests.length, 0);

  const ambiguous = new MemoryState();
  const both = new Requests(
    ambiguous as unknown as State,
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
  assert.equal(ambiguous.requests.length, 0);
});

test("local catalog movie and typo requests remain local without public lookup calls", async () => {
  const state = new MemoryState();
  let calls = 0;
  const requests = new Requests(state as unknown as State, () => ({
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
  assert.equal(state.requests.length, 0);
});
