import assert from "node:assert/strict";
import test from "node:test";
import { FilmMetadata } from "../packages/core/films";

type ClaimValue = { id?: string; time?: string; precision?: number };

const claim = (value: ClaimValue, rank = "normal") => ({
  rank,
  mainsnak: { datavalue: { value } },
});

const entity = (id: string, name: string, year: number, type: string, labelLanguage = "en") => ({
  id,
  labels: { [labelLanguage]: { value: name } },
  claims: {
    P31: [claim({ id: type })],
    P577: [claim({ time: `+${year}-00-00T00:00:00Z`, precision: 9 })],
  },
});

const entities: Record<string, unknown> = {
  Q1984: entity("Q1984", "Dune", 1984, "Q11424"),
  Q2024: entity("Q2024", "Dune: Part Two", 2024, "Q11424"),
  Q900: entity("Q900", "Dune", 2021, "Q7725634"),
  Q60834962: entity("Q60834962", "Dune", 2021, "Q11424", "mul"),
};
const searchIds = [
  "Q1984",
  "Q2024",
  "Q900",
  ...Array.from({ length: 11 }, (_, i) => `Q${1001 + i}`),
  "Q60834962",
];

function mockedWikidata() {
  const actions: string[] = [];
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://www.wikidata.org");
    assert.equal(url.pathname, "/w/api.php");
    assert.equal(init?.redirect, "error");
    const action = url.searchParams.get("action");
    assert.ok(action);
    actions.push(action);
    if (action === "wbsearchentities") {
      assert.equal(url.searchParams.get("search"), "Dune");
      const limit = Number(url.searchParams.get("limit"));
      assert.ok(Number.isSafeInteger(limit) && limit > 0 && limit <= 50);
      return Response.json({ search: searchIds.slice(0, limit).map((id) => ({ id })) });
    }
    if (action === "wbgetentities") {
      const requested = (url.searchParams.get("ids") ?? "").split("|").filter(Boolean);
      assert.ok(requested.length);
      assert.ok(requested.length <= 50);
      const selected: Record<string, unknown> = {};
      for (const id of requested) if (Object.hasOwn(entities, id)) selected[id] = entities[id];
      return Response.json({ entities: selected });
    }
    assert.fail(`unexpected Wikidata action: ${action}`);
  };
  return { http, actions };
}

for (const query of ["Dune 2021", "Dune (2021)"]) {
  test(`film search resolves ${query} to the 2021 film only`, async () => {
    const { http, actions } = mockedWikidata();
    const titles = await new FilmMetadata(http).search(query);
    assert.deepEqual(
      titles.map(({ id, kind, name, year }) => ({ id, kind, name, year })),
      [{ id: "wikidata:Q60834962", kind: "movie", name: "Dune", year: 2021 }],
    );
    assert.ok(actions.includes("wbsearchentities"));
    assert.ok(actions.includes("wbgetentities"));
  });
}
