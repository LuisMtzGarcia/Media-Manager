import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { catalog, resolve, sample, type Title } from "../packages/core/catalog";
import { authorizedHits, manifest, type Grant } from "../packages/core/grants";
import { videoPath } from "../packages/core/intake";
import {
  decide,
  fingerprint,
  identity,
  queries,
  type Hit,
  type Target,
} from "../packages/core/selection";
import { digest } from "../packages/core/state";
import { rank, selectPack } from "../packages/core/transfer";

function title(id: string): Title {
  const found = catalog.find((entry) => entry.id === id);
  assert.ok(found);
  return found;
}

const local = (file: string): Grant["via"] => ({ type: "local", file });
function torrent(hash: string, index: number, path: string, file?: string): Grant["via"] {
  return { type: "torrent", hash, index, path, ...(file ? { file } : {}) };
}

function videoGrant(target: Title, name: string, via: Grant["via"], extra: Partial<Grant> = {}): Grant {
  return manifest([
    {
      title: target.id,
      year: target.year,
      kind: target.kind,
      season: 1,
      unit: 1,
      name,
      authorized: true,
      bytes: 1_000_000,
      sha256: "a".repeat(64),
      via,
      sidecar: "proof.json",
      ...extra,
    },
  ])[0];
}

const withoutQuality = (name: string, bytes: number): Hit => ({
  provider: "nyaa",
  ref: `/${name}`,
  name,
  bytes,
  seeds: 5,
});

test("catalog resolution scopes movie and TV requests and generates deterministic query plans", () => {
  const film = title("tmdb:1858");
  const series = title("demo-tv");

  assert.deepEqual(
    resolve("Download Transformers 2007 movie").map((entry) => entry.id),
    ["tmdb:1858"],
  );
  assert.deepEqual(
    resolve("Download Harbor Lights tv show").map((entry) => entry.id),
    ["demo-tv"],
  );
  assert.deepEqual(resolve("Download Transformers 2007 tv show"), []);

  assert.deepEqual(sample(film), [1]);
  assert.ok(sample(series, 2).includes(2));

  const movieQueries = queries({ data: film, season: 1, units: [1] });
  assert.equal(movieQueries[0], "Transformers 2007");
  for (const term of [
    "Transformers",
    "Transformers 2007 Remux",
    "Transformers 2160p",
    "Transformers 1080p",
  ])
    assert.ok(movieQueries.includes(term));
  assert.equal(new Set(movieQueries).size, movieQueries.length);
  assert.deepEqual(queries({ data: film, season: 1, units: [1] }), movieQueries);

  const tvQueries = queries({ data: series, season: 2, units: [2] });
  assert.equal(tvQueries[0], "Harbor Lights S02E02");
  for (const term of [
    "Harbor Lights S02",
    "Harbor Lights",
    "Harbor Lights Season 2",
    "Harbor Lights S02 Complete",
  ])
    assert.ok(tvQueries.includes(term));
  assert.ok(!tvQueries.some((term) => term.includes("S01")));
  assert.equal(new Set(tvQueries).size, tvQueries.length);
  assert.deepEqual(queries({ data: series, season: 2, units: [2] }), tvQueries);
});

test("authorized manifest hits match torrent and local transports and propagate metadata", () => {
  const film = title("tmdb:1858");
  const target: Target = { data: film, season: 1, units: [1] };
  const hash = "d".repeat(40);

  const torrentRule = videoGrant(
    film,
    "Transformers 2007 2160p HDR10 Remux",
    torrent(hash, 0, "Film/Transformers.mkv", "film.torrent"),
    { issuer: "Example Studio", bytes: 123_456_789, quality: 875 },
  );
  const listing: Hit = {
    provider: "prowlarr",
    ref: "/listing/9",
    name: "Listing title that must not replace the grant name",
    infoHash: hash,
    seeds: 42,
    bytes: 1,
  };
  const [matched] = authorizedHits(target, [torrentRule], [listing]);
  assert.equal(matched.provider, "torrent");
  assert.equal(matched.ref, "/listing/9");
  assert.equal(matched.origin, "prowlarr");
  assert.equal(matched.name, torrentRule.name);
  assert.equal(matched.issuer, "Example Studio");
  assert.equal(matched.infoHash, hash);
  assert.equal(matched.seeds, 42);
  assert.equal(matched.grant, digest(JSON.stringify(torrentRule)));
  assert.deepEqual(matched.coverage, [1]);
  assert.equal(matched.bytes, 123_456_789);
  assert.equal(matched.quality, 875);
  assert.equal(matched.extra, false);
  assert.equal(matched.volume, undefined);
  assert.equal(identity(matched), "torrent/Example Studio");
  assert.equal(fingerprint(matched), digest(`manifest/${matched.grant}`).slice(0, 24));

  const [fallback] = authorizedHits(
    target,
    [torrentRule],
    [{ ...listing, infoHash: "e".repeat(40), ref: "/other" }],
  );
  assert.equal(fallback.provider, "torrent");
  assert.equal(fallback.ref, matched.grant.slice(0, 16));
  assert.equal(fallback.origin, undefined);
  assert.equal(fallback.seeds, undefined);
  assert.equal(fallback.infoHash, hash);
  assert.equal(fallback.name, torrentRule.name);
  assert.equal(fallback.bytes, 123_456_789);

  const localRule = videoGrant(film, "Transformers 2007 Criterion 1080p", local("transformers.mkv"), {
    issuer: "Owner Archive",
    bytes: 5_000_000_000,
    quality: 920,
  });
  const [localHit] = authorizedHits(target, [localRule], [listing]);
  assert.equal(localHit.provider, "local");
  assert.equal(localHit.origin, undefined);
  assert.equal(localHit.name, localRule.name);
  assert.equal(localHit.issuer, "Owner Archive");
  assert.equal(localHit.infoHash, undefined);
  assert.equal(localHit.seeds, undefined);
  assert.equal(localHit.grant, digest(JSON.stringify(localRule)));
  assert.ok(localHit.grant);
  assert.equal(localHit.ref, localHit.grant.slice(0, 16));
  assert.deepEqual(localHit.coverage, [1]);
  assert.equal(localHit.bytes, 5_000_000_000);
  assert.equal(localHit.quality, 920);
  assert.equal(identity(localHit), "local/Owner Archive");
  assert.equal(fingerprint(localHit), digest(`manifest/${localHit.grant}`).slice(0, 24));
  assert.equal(identity({ ...localHit, issuer: undefined }), undefined);
});

test("movie selection flows from catalog through authorized manifest, exact pack file and publication path", () => {
  const film = title("tmdb:1858");
  const resolved = resolve("Download Transformers 2007 movie")[0];
  assert.equal(resolved.id, film.id);
  const target: Target = { data: resolved, season: 1, units: sample(resolved) };
  assert.deepEqual(target.units, [1]);

  const hash = "1".repeat(40);
  const rule = videoGrant(
    film,
    "Transformers 2007 2160p HDR10",
    torrent(hash, 0, "Transformers (2007)/Transformers.mkv"),
    { issuer: "Example Studio", bytes: 4_500_000_000, sidecar: "transformers.json" },
  );
  const listing: Hit = {
    provider: "prowlarr",
    ref: "/torrent/101",
    name: "Transformers 2007 2160p HDR10",
    infoHash: hash,
    seeds: 37,
    bytes: 4_500_000_000,
  };
  const handoff = authorizedHits(target, [rule], [listing]);
  assert.equal(handoff.length, 1);
  const [hit] = handoff;
  assert.equal(hit.provider, "torrent");
  assert.equal(hit.ref, "/torrent/101");
  assert.equal(hit.origin, "prowlarr");
  assert.equal(hit.infoHash, hash);
  assert.equal(hit.issuer, "Example Studio");
  assert.deepEqual(hit.coverage, [1]);

  const ranked = decide(target, handoff);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].outcome, "eligible");
  assert.deepEqual(ranked[0].units, [1]);
  assert.equal(ranked[0].key, fingerprint(hit));
  assert.equal(ranked[0].hit.grant, digest(JSON.stringify(rule)));

  const files = [
    { name: "Transformers (2007)/Transformers.mkv", index: 0, size: 4_500_000_000 },
    { name: "Transformers (2007)/Behind the Scenes.mkv", index: 1, size: 200_000_000 },
    { name: "Transformers (2007)/release.nfo", index: 2, size: 1_200 },
  ];
  assert.equal(typeof rule.via === "object" && rule.via.type === "torrent", true);
  const index = rule.via.type === "torrent" ? rule.via.index : -1;
  assert.equal(files[index].name, rule.via.type === "torrent" ? rule.via.path : "");
  const pick = selectPack(files, [index]);
  assert.equal(pick.bytes, 4_500_000_000);
  assert.equal(pick.wanted, "0");
  assert.equal(pick.unwanted, "1|2");

  const destination = videoPath(target.data, target.season, target.units[0]);
  assert.deepEqual(destination.parts, ["Library", "Movies", "Transformers (2007)"]);
  assert.equal(destination.stem, "Transformers (2007)");
  assert.equal(
    join(...destination.parts, `${destination.stem}.mkv`),
    join("Library", "Movies", "Transformers (2007)", "Transformers (2007).mkv"),
  );
});

test("TV episode selection filters season and unit, rejects wrong units and builds episode path", () => {
  const series = title("demo-tv");
  const resolved = resolve("Download Harbor Lights tv show")[0];
  assert.equal(resolved.id, series.id);
  assert.ok(sample(series, 2).includes(2));
  const target: Target = { data: resolved, season: 2, units: [2] };

  const hash = "2".repeat(40);
  const valid = videoGrant(
    series,
    "Harbor Lights S02E02 1080p",
    torrent(hash, 1, "Season 02/Harbor.Lights.S02E02.mkv"),
    { season: 2, unit: 2, issuer: "Example Studio", bytes: 2_000_000_000, sidecar: "episode.json" },
  );
  const wrongSeason = videoGrant(
    series,
    "Harbor Lights S01E02 1080p",
    torrent("3".repeat(40), 0, "Season 01/Harbor.Lights.S01E02.mkv"),
    { season: 1, unit: 2, sidecar: "episode.json" },
  );
  const wrongUnit = videoGrant(
    series,
    "Harbor Lights S02E03 1080p",
    torrent("4".repeat(40), 0, "Season 02/Harbor.Lights.S02E03.mkv"),
    { season: 2, unit: 3, sidecar: "episode.json" },
  );
  const wrongTitle = videoGrant(series, "Other Show S02E02 1080p", local("other.mkv"), {
    title: "other-show",
    season: 2,
    unit: 2,
    sidecar: "episode.json",
  });
  const wrongYear = videoGrant(series, "Harbor Lights S02E02 1080p", local("old.mkv"), {
    year: 2025,
    season: 2,
    unit: 2,
    sidecar: "episode.json",
  });
  const wrongKind = videoGrant(series, "Harbor Lights S02E02 1080p", local("movie.mkv"), {
    kind: "movie",
    season: 2,
    unit: 2,
    sidecar: "episode.json",
  });
  const listing: Hit = {
    provider: "nyaa",
    ref: "/view/202",
    name: "Harbor Lights S02E02 1080p",
    infoHash: hash,
    seeds: 12,
    bytes: 2_000_000_000,
  };
  const handoff = authorizedHits(
    target,
    [wrongTitle, wrongSeason, wrongUnit, wrongYear, wrongKind, valid],
    [listing],
  );
  assert.equal(handoff.length, 1);
  const [hit] = handoff;
  assert.equal(hit.provider, "torrent");
  assert.equal(hit.ref, "/view/202");
  assert.equal(hit.origin, "nyaa");
  assert.equal(hit.infoHash, hash);
  assert.equal(hit.seeds, 12);
  assert.equal(hit.issuer, "Example Studio");
  assert.deepEqual(hit.coverage, [2]);

  const ranked = decide(target, handoff);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].outcome, "eligible");
  assert.deepEqual(ranked[0].units, [2]);
  assert.equal(ranked[0].key, fingerprint(hit));

  const wrongCoverage = decide(target, [{ ...hit, coverage: [3] }]);
  assert.equal(wrongCoverage.length, 1);
  assert.equal(wrongCoverage[0].outcome, "reject");
  assert.deepEqual(wrongCoverage[0].units, []);
  assert.ok(wrongCoverage[0].reasons.includes("no requested units"));

  const raw: Hit[] = [
    { provider: "nyaa", ref: "/1", name: "Harbor Lights S02E02 1080p", seeds: 4, bytes: 2_000_000_000 },
    { provider: "nyaa", ref: "/3", name: "Harbor Lights S02E03 1080p", seeds: 4, bytes: 2_000_000_000 },
    { provider: "nyaa", ref: "/4", name: "Harbor Lights S01E02 1080p", seeds: 4, bytes: 2_000_000_000 },
  ];
  const verdicts = decide(target, raw);
  assert.equal(verdicts.length, 3);
  const rightEpisode = verdicts.find((verdict) => verdict.hit.ref === "/1");
  const wrongEpisode = verdicts.find((verdict) => verdict.hit.ref === "/3");
  const wrongSeasonVerdict = verdicts.find((verdict) => verdict.hit.ref === "/4");
  assert.equal(rightEpisode?.outcome, "review");
  assert.deepEqual(rightEpisode?.units, [2]);
  assert.equal(wrongEpisode?.outcome, "reject");
  assert.ok(wrongEpisode?.reasons.includes("no requested episodes"));
  assert.equal(wrongSeasonVerdict?.outcome, "reject");
  assert.ok(wrongSeasonVerdict?.reasons.includes("wrong season"));

  const files = [
    { name: "Season 02/Harbor.Lights.S02E01.mkv", index: 0, size: 1_500_000_000 },
    { name: "Season 02/Harbor.Lights.S02E02.mkv", index: 1, size: 2_000_000_000 },
    { name: "Season 02/Harbor.Lights.S02E03.mkv", index: 2, size: 2_100_000_000 },
    { name: "Season 02/Harbor.Lights.S02E02.en.srt", index: 3, size: 40_000 },
  ];
  assert.equal(valid.via.type, "torrent");
  const index = valid.via.type === "torrent" ? valid.via.index : -1;
  assert.equal(files[index].name, valid.via.type === "torrent" ? valid.via.path : "");
  const pick = selectPack(files, [index]);
  assert.equal(pick.bytes, 2_000_000_000);
  assert.equal(pick.wanted, "1");
  assert.equal(pick.unwanted, "0|2|3");

  const destination = videoPath(target.data, target.season, target.units[0]);
  assert.deepEqual(destination.parts, ["Library", "TV Shows", "Harbor Lights (2026)", "Season 02"]);
  assert.equal(destination.stem, "Harbor Lights (2026) - S02E02");
  assert.equal(
    join(...destination.parts, `${destination.stem}.mkv`),
    join(
      "Library",
      "TV Shows",
      "Harbor Lights (2026)",
      "Season 02",
      "Harbor Lights (2026) - S02E02.mkv",
    ),
  );
});

test("duplicate listings, hashes and manifest deliveries keep one deterministic handoff candidate", () => {
  const film = title("tmdb:1858");
  const target: Target = { data: film, season: 1, units: [1] };
  const hash = "f".repeat(40);
  const rule = videoGrant(
    film,
    "Transformers 2007 2160p HDR10",
    torrent(hash, 0, "Film/Transformers.mkv"),
    { issuer: "Example Studio", bytes: 4_000_000_000, sidecar: "film.json" },
  );
  const listingA: Hit = {
    provider: "prowlarr",
    ref: "/torrent/1",
    name: "Transformers 2007 2160p HDR10",
    infoHash: hash,
    seeds: 10,
    bytes: 4_000_000_000,
  };
  const listingB: Hit = {
    ...listingA,
    provider: "nyaa",
    ref: "/view/2",
    seeds: 20,
  };

  const baseline = decide(target, authorizedHits(target, [rule], [listingA]));
  assert.equal(baseline.length, 1);
  assert.equal(baseline[0].outcome, "eligible");
  const key = baseline[0].key;

  const repeated = decide(target, [
    ...authorizedHits(target, [rule, { ...rule }], [listingA, listingA]),
    ...authorizedHits(target, [rule], [listingA]),
  ]);
  assert.deepEqual(repeated, baseline);

  const [fromA] = authorizedHits(target, [rule], [listingA, listingB]);
  const [fromB] = authorizedHits(target, [rule], [listingB, listingA]);
  assert.equal(fingerprint(fromA), key);
  assert.equal(fingerprint(fromB), key);
  assert.deepEqual(
    decide(target, [fromA, fromB]).map((verdict) => verdict.key),
    [key],
  );
  assert.deepEqual(
    decide(target, authorizedHits(target, [rule], [listingB, listingA])).map((verdict) => verdict.key),
    [key],
  );

  const rawA: Hit = {
    provider: "nyaa",
    ref: "/view/10",
    name: "Transformers 2007 2160p HDR10",
    infoHash: "9".repeat(40),
    seeds: 5,
    bytes: 4_000_000_000,
  };
  const rawB: Hit = { ...rawA, provider: "prowlarr", ref: "/dl/11" };
  const rawAB = decide(target, [rawA, rawB]);
  const rawBA = decide(target, [rawB, rawA]);
  assert.equal(rawAB.length, 1);
  assert.deepEqual(rawAB, rawBA);
  assert.equal(decide(target, [rawA, rawA]).length, 1);
  assert.equal(decide(target, [rawA, rawA])[0].key, rawAB[0].key);
});

test("repeated pack selection and transfer ranking remain stable", () => {
  const files = [
    { name: "Season 01/Show.S01E01.mkv", index: 0, size: 100 },
    { name: "Season 01/Show.S01E02.mkv", index: 1, size: 200 },
    { name: "Season 01/Show.S01E02.srt", index: 2, size: 10 },
    { name: "Season 01/Extras/Behind.mkv", index: 3, size: 300 },
  ];
  const pick = selectPack(files, [1]);
  assert.deepEqual(pick, { bytes: 200, wanted: "1", unwanted: "0|2|3" });
  assert.deepEqual(selectPack(files, [1]), pick);
  assert.deepEqual(selectPack([...files], [1]), pick);
  assert.throws(() => selectPack(files, [1, 1]), /BAD_SELECTION/);
  assert.throws(() => selectPack(files, [9]), /BAD_SELECTION/);

  const candidates = [
    { name: "a.mkv", bytes: 1_000, source: "local", allowed: true, quality: 1080 },
    { name: "b.mkv", bytes: 1_000, source: "pixeldrain", allowed: true, quality: 720 },
    { name: "c.mkv", bytes: 1_000, source: "local", allowed: true, quality: 720, remux: true },
    { name: "d.mkv", bytes: 1_000, source: "local", allowed: false, quality: 9999 },
  ];
  const ranked = rank(candidates, "tv").map((candidate) => candidate.name);
  assert.deepEqual(ranked, ["c.mkv", "a.mkv", "b.mkv"]);
  assert.deepEqual(
    rank(candidates, "tv").map((candidate) => candidate.name),
    ranked,
  );
  assert.deepEqual(
    rank([...candidates].reverse(), "tv").map((candidate) => candidate.name),
    ranked,
  );
});

test("edition priority covers Criterion 4K, Criterion, preferred edition and non-matching bands", () => {
  const film = title("tmdb:1858");
  const gb = (n: number) => n * 1024 ** 3;
  const target: Target = { data: film, season: 1, units: [1], edition: "Final Cut" };
  const ranked = decide(target, [
    withoutQuality("Transformers 2007 Final Cut 1080p", gb(15)),
    withoutQuality("Transformers 2007 Theatrical Cut 2160p HDR10", gb(100)),
    withoutQuality("Transformers 2007 Final Cut 2160p SDR", gb(50)),
    withoutQuality("Transformers 2007 Criterion 1080p", gb(10)),
    withoutQuality("Transformers 2007 Final Cut 2160p HDR10", gb(4)),
    withoutQuality("Transformers 2007 Criterion 4K HDR10", gb(30)),
    withoutQuality("Transformers 2007 Director's Cut 1080p", gb(200)),
  ]);
  assert.deepEqual(
    ranked.map((verdict) => verdict.hit.name),
    [
      "Transformers 2007 Criterion 4K HDR10",
      "Transformers 2007 Criterion 1080p",
      "Transformers 2007 Final Cut 2160p HDR10",
      "Transformers 2007 Final Cut 2160p SDR",
      "Transformers 2007 Final Cut 1080p",
      "Transformers 2007 Theatrical Cut 2160p HDR10",
      "Transformers 2007 Director's Cut 1080p",
    ],
  );
  assert.ok(ranked.every((verdict) => verdict.outcome !== "reject"));
});

test("edition override flows from queries through authorized handoff into selection", () => {
  const film = title("tmdb:1858");
  const base: Target = { data: film, season: 1, units: [1] };
  const target: Target = { ...base, edition: "Final Cut" };
  const withEditionQueries = queries(target);
  assert.equal(withEditionQueries[0], "Transformers Final Cut");
  assert.equal(withEditionQueries[1], "Transformers 2007");
  assert.ok(!queries(base)[0].includes("Final Cut"));

  const rules = manifest([
    {
      title: film.id,
      year: film.year,
      kind: film.kind,
      season: 1,
      unit: 1,
      name: "Transformers 2007 Criterion 1080p",
      authorized: true,
      bytes: 10 * 1024 ** 3,
      sha256: "b".repeat(64),
      via: local("criterion.mkv"),
      sidecar: "criterion.json",
    },
    {
      title: film.id,
      year: film.year,
      kind: film.kind,
      season: 1,
      unit: 1,
      name: "Transformers 2007 Theatrical Cut 2160p HDR10 Remux",
      authorized: true,
      bytes: 80 * 1024 ** 3,
      sha256: "c".repeat(64),
      via: local("theatrical.mkv"),
      sidecar: "theatrical.json",
    },
    {
      title: film.id,
      year: film.year,
      kind: film.kind,
      season: 1,
      unit: 1,
      name: "Transformers 2007 Final Cut 2160p HDR10",
      authorized: true,
      bytes: 20 * 1024 ** 3,
      sha256: "d".repeat(64),
      via: local("final-cut-4k.mkv"),
      sidecar: "final-cut-4k.json",
    },
    {
      title: film.id,
      year: film.year,
      kind: film.kind,
      season: 1,
      unit: 1,
      name: "Transformers 2007 Final Cut 1080p",
      authorized: true,
      bytes: 12 * 1024 ** 3,
      sha256: "e".repeat(64),
      via: local("final-cut-1080.mkv"),
      sidecar: "final-cut-1080.json",
    },
  ]);

  const handoff = authorizedHits(target, rules);
  assert.equal(handoff.length, 4);
  assert.deepEqual(handoff.map((hit) => hit.name).sort(), rules.map((rule) => rule.name).sort());
  assert.ok(handoff.every((hit) => hit.provider === "local" && hit.grant));

  const withEdition = decide(target, handoff);
  assert.deepEqual(
    withEdition.map((verdict) => verdict.hit.name),
    [
      "Transformers 2007 Criterion 1080p",
      "Transformers 2007 Final Cut 2160p HDR10",
      "Transformers 2007 Final Cut 1080p",
      "Transformers 2007 Theatrical Cut 2160p HDR10 Remux",
    ],
  );
  assert.ok(withEdition.every((verdict) => verdict.outcome === "eligible"));
  assert.deepEqual(
    withEdition.map((verdict) => verdict.units),
    [[1], [1], [1], [1]],
  );

  const withoutEdition = decide(base, authorizedHits(base, rules));
  assert.deepEqual(
    withoutEdition.map((verdict) => verdict.hit.name),
    [
      "Transformers 2007 Criterion 1080p",
      "Transformers 2007 Theatrical Cut 2160p HDR10 Remux",
      "Transformers 2007 Final Cut 2160p HDR10",
      "Transformers 2007 Final Cut 1080p",
    ],
  );
  assert.ok(withoutEdition.every((verdict) => verdict.outcome === "eligible"));
  assert.deepEqual(
    decide(target, authorizedHits(target, [...rules, rules[2]])).map((verdict) => verdict.key),
    withEdition.map((verdict) => verdict.key),
  );
});
