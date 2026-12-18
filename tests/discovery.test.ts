import assert from "node:assert/strict";
import test from "node:test";
import { html, rss, details, releases, page, magnetHash } from "../packages/core/listings";
import { Discovery } from "../packages/core/discovery";
import { catalog, type Title } from "../packages/core/catalog";
import { decide, queries, type Hit } from "../packages/core/selection";
import { AnimeMetadata } from "../packages/core/anime";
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
const hit = (name: string): Hit => ({ provider: "nyaa", ref: "/" + name, name });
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
        return parse(
          JSON.stringify([{ id: 7, protocol: "torrent", enable: true, name: "1337x" }]),
        );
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
  const ranked = decide(
    { data: film!, season: 1, units: [1] },
    [
      make("Transformers 2007 1080p", gb(12)),
      make("Transformers 2007 2160p SDR", gb(8)),
      make("Transformers 2007 2160p HDR10", gb(20)),
      make("Transformers 2007 Criterion 1080p", gb(10)),
      make("Transformers 2007 Criterion 2160p DV", gb(30)),
    ],
  );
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
  const restored = decide(
    { data: film!, season: 1, units: [1] },
    [
      make("Transformers 2007 Criterion 4K Restored 1080p", gb(11)),
      make("Transformers 2007 Criterion 2160p DV", gb(30)),
    ],
  );
  assert.equal(restored[0].hit.name, "Transformers 2007 Criterion 2160p DV");
});

test("an edition override outranks technical tiers except Criterion", () => {
  const film = catalog.find((t) => t.id === "tmdb:1858");
  assert.ok(film);
  const make = (name: string, bytes: number): Hit => ({
    provider: "nyaa",
    ref: "/" + name,
    name,
    bytes,
  });
  const gb = (n: number) => n * 1024 ** 3;
  const ranked = decide(
    { data: film!, season: 1, units: [1], edition: "Final Cut" },
    [
      make("Transformers 2007 Theatrical Cut 2160p HDR10", gb(40)),
      make("Transformers 2007 Final Cut 1080p", gb(12)),
      make("Transformers 2007 Final Cut 2160p HDR10", gb(30)),
      make("Transformers 2007 Criterion 1080p", gb(10)),
    ],
  );
  assert.deepEqual(
    ranked.map((v) => v.hit.name),
    [
      "Transformers 2007 Criterion 1080p",
      "Transformers 2007 Final Cut 2160p HDR10",
      "Transformers 2007 Final Cut 1080p",
      "Transformers 2007 Theatrical Cut 2160p HDR10",
    ],
  );
});
