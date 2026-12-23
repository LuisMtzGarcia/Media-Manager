import assert from "node:assert/strict";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { decide, type Hit } from "../packages/core/selection";

const foundFilm = catalog.find((entry) => entry.id === "tmdb:1858");
assert.ok(foundFilm);
const film: Title = foundFilm;
const target = { data: film, season: 1, units: [1] };
const gb = (n: number) => n * 1024 ** 3;

function hit(ref: string, name: string, extra: Partial<Hit> = {}): Hit {
  return {
    provider: "prowlarr",
    origin: "1337x",
    ref,
    name,
    infoHash: ref.padEnd(40, "0").slice(0, 40),
    seeds: 10,
    ...extra,
  };
}

test("4K HDR Dolby Vision ranks above 4K HDR10 at the same resolution", () => {
  const hdr10 = hit("hdr10:large", "Transformers 2007 2160p HDR10 BluRay", {
    bytes: gb(60),
    seeds: 10,
  });
  const dolbyVision = hit("dv:small", "Transformers 2007 2160p HDR10 DoVi BluRay", {
    bytes: gb(20),
    seeds: 10,
  });
  const ranked = decide(target, [hdr10, dolbyVision]);
  assert.deepEqual(
    ranked.map((verdict) => verdict.hit.ref),
    ["dv:small", "hdr10:large"],
  );
  assert.ok(ranked[0].quality > ranked[1].quality);
});

test("higher seeder count wins at equal quality", () => {
  const fewer = hit("seeds:low", "Transformers 2007 2160p HDR10 BluRay", {
    bytes: gb(20),
    seeds: 3,
  });
  const more = hit("seeds:high", "Transformers 2007 2160p HDR10 BluRay", {
    bytes: gb(20),
    seeds: 45,
  });
  for (const order of [
    [fewer, more],
    [more, fewer],
  ]) {
    const ranked = decide(target, order);
    assert.equal(ranked[0].hit.ref, "seeds:high");
    assert.equal(ranked[0].quality, ranked[1].quality);
  }
});

test("Criterion still outranks Dolby Vision", () => {
  const criterion = hit("criterion", "Transformers 2007 Criterion 1080p BluRay", {
    bytes: gb(12),
    seeds: 2,
  });
  const dolbyVision = hit("dv", "Transformers 2007 2160p HDR10 DoVi BluRay", {
    bytes: gb(60),
    seeds: 50,
  });
  const ranked = decide(target, [dolbyVision, criterion]);
  assert.deepEqual(
    ranked.map((verdict) => verdict.hit.ref),
    ["criterion", "dv"],
  );
  assert.equal(ranked[0].ranking.band, "criterion");
});

test("zero-seeder releases stay last even with better quality", () => {
  const zeroSeed = hit("zero", "Transformers 2007 2160p HDR10 DoVi BluRay", {
    bytes: gb(60),
    seeds: 0,
  });
  const seeded = hit("seeded", "Transformers 2007 1080p WEB-DL", {
    bytes: gb(8),
    seeds: 1,
  });
  const ranked = decide(target, [zeroSeed, seeded]);
  assert.deepEqual(
    ranked.map((verdict) => verdict.hit.ref),
    ["seeded", "zero"],
  );
  assert.equal(ranked[0].outcome, "review");
  assert.equal(ranked[1].outcome, "reject");
  assert.ok(ranked[1].reasons.includes("no confirmed seeder"));
});

test("torrent releases require confirmed positive seeders before review", () => {
  const zero = hit("zero", "Transformers 2007 1080p WEB-DL", { seeds: 0 });
  const unknown = hit("unknown", "Transformers 2007 1080p WEB-DL", { seeds: undefined });
  const seeded = hit("seeded", "Transformers 2007 1080p WEB-DL", { seeds: 1 });
  const ranked = decide(target, [zero, unknown, seeded]);
  const byRef = new Map(ranked.map((verdict) => [verdict.hit.ref, verdict]));
  assert.equal(byRef.get("zero")?.outcome, "reject");
  assert.ok(byRef.get("zero")?.reasons.includes("no confirmed seeder"));
  assert.equal(byRef.get("unknown")?.outcome, "reject");
  assert.ok(byRef.get("unknown")?.reasons.includes("unknown seeder count"));
  assert.equal(byRef.get("seeded")?.outcome, "review");
  assert.equal(ranked[0].hit.ref, "seeded");
  assert.ok(ranked.slice(1).every((verdict) => verdict.outcome === "reject"));
});

test("non-torrent providers without seeder counts remain reviewable", () => {
  const comic = catalog.find((entry) => entry.id === "tmdb:1858");
  assert.ok(comic);
  const hitWithoutSeeds: Hit = {
    provider: "getcomics",
    ref: "/comics/transformers-1/",
    name: "Transformers 2007 1080p WEB-DL",
    issuer: "Publisher",
  };
  const [verdict] = decide(target, [hitWithoutSeeds]);
  assert.equal(verdict.outcome, "review");
  assert.ok(!verdict.reasons.includes("unknown seeder count"));
  assert.ok(!verdict.reasons.includes("no confirmed seeder"));
});
