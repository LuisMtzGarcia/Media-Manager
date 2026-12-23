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
});
