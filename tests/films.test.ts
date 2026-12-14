import test from "node:test";
import assert from "node:assert/strict";
import { FilmMetadata } from "../packages/core/films";
import { AnimeMetadata } from "../packages/core/anime";
import { metadataProvider } from "../packages/core/requests";

test("chat and CLI resolve media names to the same public providers", () => {
  assert.ok(metadataProvider("movie") instanceof FilmMetadata);
  assert.ok(metadataProvider("anime") instanceof AnimeMetadata);
  assert.deepEqual(metadataProvider("Manga"), metadataProvider("mangabaka"));
});

test("movie search verifies type, item ID and earliest credible release, keeping same-name years distinct", async () => {
  const claim = (value: unknown, rank = "normal") => ({ rank, mainsnak: { datavalue: { value } } });
  const item = (id: string, type: string, year: number) => ({
    id,
    labels: { en: { value: "Harbor" } },
    aliases: { en: [{ value: "The Harbor" }] },
    claims: {
      P31: [claim({ id: type }), claim({ id: "Q11424" }, "deprecated")],
      P577: [
        claim({ time: "+1990-01-01T00:00:00Z", precision: 11 }, "deprecated"),
        claim({ time: "+1880-00-00T00:00:00Z", precision: 8 }),
        claim({ time: "+2022-01-01T00:00:00Z", precision: 11 }),
        claim({ time: "+" + year + "-00-00T00:00:00Z", precision: 9 }),
      ],
    },
  });
  const entities = {
    Q1: item("Q1", "Q11424", 2018),
    Q2: item("Q2", "Q5", 2010),
    Q3: item("Q3", "Q24869", 2001),
    Q4: item("Q5", "Q11424", 1994),
  };
  let calls = 0;
  const provider = new FilmMetadata(async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://www.wikidata.org");
    calls++;
    if (calls === 1) {
      assert.equal(url.searchParams.get("search"), "Harbor & Co");
      return Response.json({ search: Object.keys(entities).map((id) => ({ id })) });
    }
    assert.equal(url.searchParams.get("ids"), "Q1|Q2|Q3|Q4");
    return Response.json({ entities });
  });
  const titles = await provider.search("Harbor & Co");
  assert.deepEqual(
    titles.map((t) => [t.id, t.kind, t.year]),
    [
      ["wikidata:Q1", "movie", 2018],
      ["wikidata:Q3", "movie", 2001],
    ],
  );
  assert.deepEqual(titles[0].aliases, ["The Harbor"]);
  assert.equal(calls, 2);
});
test("movie lookup respects rate limits and empty search results", async () => {
  await assert.rejects(
    new FilmMetadata(async () => new Response("", { status: 429 })).search("Film"),
    /RATE_LIMIT/,
  );
  assert.deepEqual(await new FilmMetadata(async () => Response.json({ search: [] })).search("Film"), []);
});
