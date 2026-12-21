import assert from "node:assert/strict";
import test from "node:test";
import { checkMovieTitle } from "../packages/core/ranking";
import { decide, queries, type Hit, type Target } from "../packages/core/selection";

const title = {
  id: "test:apostrophe",
  name: "Good Luck, Have Fun, Don't Die",
  year: 2025,
  kind: "movie" as const,
  aliases: [],
};
const target: Target = { data: title, season: 1, units: [1] };
const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
  provider: "prowlarr",
  origin: "1337x",
  ref,
  name,
  seeds: 10,
  bytes: 60 * 1024 ** 3,
  ...extra,
});

test("movie query plan keeps exact punctuation first and adds one bounded stripped variant", () => {
  const plan = queries(target);
  assert.equal(plan[0], "Good Luck, Have Fun, Don't Die 2025");
  assert.equal(plan[1], "Good Luck Have Fun Dont Die 2025");
  assert.equal(new Set(plan).size, plan.length);
  assert.ok(plan.length <= 6);
  assert.ok(plan.every((query) => query.length <= 160));
  assert.ok(plan.includes("Good Luck, Have Fun, Don't Die 2025 Remux"));
  assert.ok(plan.includes("Good Luck, Have Fun, Don't Die 2160p"));
  assert.ok(plan.includes("Good Luck, Have Fun, Don't Die 1080p"));
});

test("canonical movie title matching accepts apostrophe spellings without relaxing title or year checks", () => {
  const releases = [
    "Good Luck Have Fun Dont Die 2025 2160p UHD Blu ray Remux DV",
    "Good Luck, Have Fun, Don't Die 2025 2160p UHD Blu ray Remux DV",
    "Good Luck Have Fun Don\u2019t Die 2025 2160p UHD Blu ray Remux DV",
    "Good Luck Have Fun Don t Die 2025 2160p UHD Blu ray Remux DV",
    "Good.Luck.Have.Fun.Don.t.Die.2025.UHD.Blu.ray.Remux.DV.mkv",
  ];
  const aliases = [
    "Good Luck, Have Fun, Don't Die",
    "Good Luck Have Fun Dont Die",
    "Good Luck Have Fun Don t Die",
  ];
  for (const alias of aliases) {
    for (const release of releases) {
      const check = checkMovieTitle(release, [alias], title.year);
      assert.equal(check.matched, true, `${release} vs ${alias}`);
      assert.equal(check.issue, undefined, `${release} vs ${alias}`);
      assert.equal(check.verifyYear, false, `${release} vs ${alias}`);
    }
  }
  assert.deepEqual(checkMovieTitle("Good Luck Have Fun Dont Die 2024", [title.name], 2025), {
    matched: true,
    issue: "wrong year or run",
    verifyYear: false,
  });
  assert.equal(
    checkMovieTitle("Good Luck Have Fun Don t Die Again 2025", [title.name], 2025).issue,
    "ambiguous title",
  );
  assert.equal(checkMovieTitle("Good Luck Have Fun Dont Cry 2025", [title.name], 2025).matched, false);
  assert.deepEqual(checkMovieTitle("Good Luck Have Fun Dont Die", [title.name], 2025), {
    matched: true,
    verifyYear: true,
  });
});

test("UHD Blu ray Remux DV releases rank through canonical titles and keep year and edition filters", () => {
  const variants = decide(target, [
    hit("dont", "Good Luck Have Fun Dont Die 2025 UHD Blu ray Remux DV"),
    hit("apostrophe", "Good Luck Have Fun Don't Die 2025 UHD Blu ray Remux DV"),
    hit("split", "Good Luck Have Fun Don t Die 2025 UHD Blu ray Remux DV"),
    hit("selected", "Good.Luck.Have.Fun.Dont.Die.2025.2160p.UHD.Blu.ray.Remux.DV-GROUP.mkv"),
  ]);
  assert.equal(variants.length, 4);
  for (const verdict of variants) {
    assert.equal(verdict.outcome, "review", verdict.hit.name);
    assert.deepEqual(verdict.units, [1]);
    assert.ok(!verdict.reasons.includes("different title"), verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.resolution, "2160p", verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.uhd, true, verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.hdr, true, verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.dolbyVision, true, verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.remux, true, verdict.hit.name);
    assert.equal(verdict.ranking.evidence?.source, "remux", verdict.hit.name);
  }
  assert.equal(new Set(variants.map((verdict) => verdict.quality)).size, 1);

  const rejected = decide(target, [
    hit("year", "Good Luck Have Fun Dont Die 2024 UHD Blu ray Remux DV"),
    hit("extra", "Good Luck Have Fun Don t Die Again 2025 UHD Blu ray Remux DV"),
    hit("wrong", "Good Luck Have Fun Dont Cry 2025 UHD Blu ray Remux DV"),
  ]);
  assert.ok(rejected.every((verdict) => verdict.outcome === "reject"));
  assert.ok(
    rejected.find((verdict) => verdict.hit.ref === "year")?.reasons.includes("wrong year or run"),
  );
  assert.ok(
    rejected.find((verdict) => verdict.hit.ref === "extra")?.reasons.includes("ambiguous title"),
  );
  assert.ok(
    rejected.find((verdict) => verdict.hit.ref === "wrong")?.reasons.includes("different title"),
  );

  const edition: Target = { ...target, edition: "Director's Cut" };
  const [matched] = decide(edition, [
    hit("cut:match", "Good Luck Have Fun Dont Die 2025 Directors Cut UHD Blu ray Remux DV"),
  ]);
  const [conflict] = decide(edition, [
    hit("cut:conflict", "Good Luck Have Fun Don t Die 2025 Theatrical Cut UHD Blu ray Remux DV"),
  ]);
  assert.equal(matched.ranking.evidence?.cut.state, "match");
  assert.equal(conflict.ranking.evidence?.cut.state, "conflict");
});
