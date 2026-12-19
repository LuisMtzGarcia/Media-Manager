import assert from "node:assert/strict";
import test from "node:test";
import { catalog, type Title } from "../packages/core/catalog";
import { recommendCollection, type CollectionInput } from "../packages/core/collection";
import { authorizedHits, manifest, type Grant } from "../packages/core/grants";
import { decide, evaluateQuality, fingerprint, type Hit } from "../packages/core/selection";

function title(id: string): Title {
  const found = catalog.find((entry) => entry.id === id);
  assert.ok(found);
  return found;
}

const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
  provider: "prowlarr",
  origin: "1337x",
  ref,
  name,
  seeds: 10,
  ...extra,
});

function movieGrant(film: Title, name: string, file: string, bytes: number, sha: string): Grant {
  return manifest([
    {
      title: film.id,
      year: film.year,
      kind: film.kind,
      season: 1,
      unit: 1,
      name,
      authorized: true,
      bytes,
      sha256: sha,
      via: { type: "local", file },
      sidecar: "proof.json",
    },
  ])[0];
}

test("collection advice recommends missing units advisably and uses the real decide order", () => {
  const series = title("demo-tv");
  const discovered = [
    hit("tv:720", "Harbor Lights S02E02 720p", { bytes: 1_000_000_000 }),
    hit("tv:1080", "Harbor Lights S02E02 1080p WEB-DL", { bytes: 4_000_000_000 }),
    hit("tv:wrong", "Harbor Lights S02E03 1080p WEB-DL", { bytes: 4_000_000_000 }),
  ];
  const input: CollectionInput = {
    title: series,
    season: 2,
    units: [1, 2, 3],
    owned: [
      { unit: 1 },
      { unit: 2, state: "downloading" },
      { unit: 4, state: "needs_source" },
    ],
    discovered,
  };
  const snapshot = structuredClone(input);
  const advice = recommendCollection(input);
  assert.deepEqual(input, snapshot, "collection advice must not mutate its inputs");
  assert.equal(advice.advisory, true);
  assert.equal(advice.automatic, false);
  assert.deepEqual(advice.desiredUnits, [1, 2, 3]);
  assert.deepEqual(advice.installedUnits, [1]);
  assert.deepEqual(advice.pendingUnits, [2]);
  assert.deepEqual(advice.missingUnits, [3]);
  assert.ok(advice.notes.some((note) => /Unit 2 is already pending/.test(note)));

  const missing2 = advice.recommendations.find((row) => row.unit === 2);
  assert.equal(missing2, undefined, "pending units must not receive duplicate recommendations");
  const missing3 = advice.recommendations.find((row) => row.unit === 3);
  assert.ok(missing3);
  assert.equal(missing3.kind, "missing");
  assert.equal(missing3.advisory, true);
  assert.equal(missing3.automatic, false);
  assert.equal(missing3.requiresConfirmation, true);
  assert.equal(missing3.candidate?.key, fingerprint(discovered[2]));
  assert.match(missing3.reason, /Advisory only/);
  assert.equal(missing3.candidate?.authorizationRequired, true);

  const real = decide(
    { data: series, season: 2, units: [3] },
    discovered,
  ).find((row) => row.outcome !== "reject");
  assert.ok(real);
  assert.equal(missing3.candidate?.key, real?.key);
  assert.equal(missing3.candidate?.quality, real?.quality);
  assert.equal(missing3.candidate?.rankingSummary, real?.ranking.summary);

  const noCandidates = recommendCollection({
    title: title("demo-manga"),
    units: [1, 2],
    owned: [],
  });
  assert.deepEqual(noCandidates.missingUnits, [1, 2]);
  assert.equal(noCandidates.recommendations.length, 2);
  assert.ok(noCandidates.recommendations.every((row) => row.kind === "missing"));
  assert.ok(noCandidates.recommendations.every((row) => row.candidate === undefined));
  assert.ok(noCandidates.recommendations.every((row) => row.advisory && !row.automatic));
});

test("movie collection upgrades are advisory, strictly better, and preserve Criterion and authorization", () => {
  const film = title("tmdb:1858");
  const gb = (n: number) => n * 1024 ** 3;
  const installedName = "Transformers 2007 1080p WEB-DL";
  const installedBytes = gb(10);
  const installed = {
    unit: 1,
    name: installedName,
    bytes: installedBytes,
  };
  const installedScore = evaluateQuality(
    film,
    { provider: "library", ref: "installed:1", name: installedName, bytes: installedBytes },
    undefined,
  ).quality;

  const candidate = hit("upgrade:hdr", "Transformers 2007 2160p HDR10", { bytes: gb(20) });
  const input: CollectionInput = {
    title: film,
    units: [1],
    owned: [installed],
    discovered: [candidate],
  };
  const snapshot = structuredClone(input);
  const advice = recommendCollection(input);
  assert.deepEqual(input, snapshot, "upgrade advice must not mutate its inputs");
  assert.equal(advice.advisory, true);
  assert.equal(advice.automatic, false);
  assert.deepEqual(advice.installedUnits, [1]);
  assert.deepEqual(advice.missingUnits, []);
  const upgrade = advice.recommendations[0];
  assert.ok(upgrade);
  assert.equal(upgrade.kind, "upgrade");
  assert.equal(upgrade.unit, 1);
  assert.equal(upgrade.advisory, true);
  assert.equal(upgrade.automatic, false);
  assert.equal(upgrade.requiresConfirmation, true);
  assert.equal(upgrade.installed?.quality, installedScore);
  assert.equal(upgrade.candidate?.key, fingerprint(candidate));
  assert.ok((upgrade.candidate?.quality ?? 0) > installedScore);
  assert.match(upgrade.reason, /no automatic replacement/);
  assert.match(upgrade.reason, /existing media and progress are preserved/);
  assert.match(upgrade.reason, /Installed release: Transformers 2007 1080p WEB-DL/);
  assert.match(upgrade.reason, /Candidate: Transformers 2007 2160p HDR10/);
  assert.ok(upgrade.reason.includes(upgrade.candidate?.key.slice(0, 12) ?? "missing-key"));
  assert.ok(upgrade.warnings.some((warning) => /permissions and authorization/.test(warning)));

  const real = decide({ data: film, season: 1, units: [1] }, [candidate])[0];
  assert.equal(upgrade.candidate?.quality, real.quality);
  assert.equal(upgrade.candidate?.rankingSummary, real.ranking.summary);

  const downgrade = recommendCollection({
    title: film,
    units: [1],
    owned: [{ unit: 1, name: "Transformers 2007 2160p HDR10", bytes: gb(20) }],
    discovered: [hit("lower", installedName, { bytes: installedBytes })],
  });
  assert.equal(downgrade.recommendations.length, 0, "a lower-quality candidate is never an upgrade");
  assert.ok(downgrade.notes.some((note) => /retained installed release/.test(note)));

  const equalHit = hit("equal", "Transformers 2007 1080p");
  const equal = recommendCollection({
    title: film,
    units: [1],
    owned: [{ unit: 1, quality: evaluateQuality(film, equalHit).quality }],
    discovered: [equalHit],
  });
  assert.equal(equal.recommendations.length, 0, "equal quality is not an upgrade");
  assert.ok(equal.notes.some((note) => /no strictly better compatible candidate/.test(note)));

  const unknownInstalled = recommendCollection({
    title: film,
    units: [1],
    owned: [{ unit: 1 }],
    discovered: [candidate],
  });
  assert.equal(unknownInstalled.recommendations.length, 0);
  assert.ok(unknownInstalled.notes.some((note) => /metadata is missing/.test(note)));
  assert.ok(unknownInstalled.notes.some((note) => /Add release name, size or bitrate evidence/.test(note)));

  const equalQuality = evaluateQuality(film, equalHit).quality;
  const notBetter = recommendCollection({
    title: film,
    units: [1],
    owned: [{ unit: 1, quality: equalQuality }],
    discovered: [equalHit],
  });
  assert.equal(notBetter.recommendations.length, 0);
  assert.ok(
    notBetter.notes.some(
      (note) =>
        /no strictly better compatible candidate/.test(note) &&
        note.includes("installed quality " + equalQuality) &&
        note.includes("best compatible quality"),
    ),
  );

  const pendingHeld = recommendCollection({
    title: title("demo-manga"),
    units: [1],
    owned: [{ unit: 1, state: "held" }],
    discovered: [],
  });
  assert.deepEqual(pendingHeld.pendingUnits, [1]);
  assert.deepEqual(pendingHeld.missingUnits, []);
  assert.ok(
    pendingHeld.notes.some(
      (note) =>
        /Unit 1 is already pending; no duplicate recommendation/.test(note) &&
        /Current state: held/.test(note) &&
        /Resolve the hold before retrying/.test(note),
    ),
  );
  assert.ok(pendingHeld.recommendations.every((row) => row.advisory && !row.automatic));

  const criterion = hit("criterion", "Transformers 2007 Criterion 1080p", { bytes: gb(10) });
  const criterionAdvice = recommendCollection({
    title: film,
    units: [1],
    owned: [{ unit: 1, name: installedName, bytes: installedBytes }],
    discovered: [candidate, criterion],
  });
  assert.equal(criterionAdvice.recommendations.length, 1);
  assert.equal(criterionAdvice.recommendations[0].candidate?.key, fingerprint(criterion));
  assert.match(criterionAdvice.recommendations[0].candidate?.rankingSummary ?? "", /Criterion/);

  const grant = movieGrant(
    film,
    "Transformers 2007 2160p HDR10",
    "transformers.mkv",
    gb(20),
    "a".repeat(64),
  );
  const granted = authorizedHits({ data: film, season: 1, units: [1] }, [grant])[0];
  const grantedAdvice = recommendCollection({
    title: film,
    units: [1],
    owned: [installed],
    discovered: [granted],
  });
  const grantedUpgrade = grantedAdvice.recommendations[0];
  assert.ok(grantedUpgrade);
  assert.equal(grantedUpgrade.kind, "upgrade");
  assert.equal(grantedUpgrade.candidate?.grant, true);
  assert.equal(grantedUpgrade.candidate?.authorizationRequired, false);
  assert.equal(grantedUpgrade.advisory, true);
  assert.equal(grantedUpgrade.automatic, false);
  assert.ok(grantedUpgrade.warnings.some((warning) => /explicit approval/.test(warning)));
});

test("movie advisory upgrades do not substitute alternate or ambiguous cuts and ignore subtitle state", () => {
  const film = title("tmdb:1858");
  const gb = (n: number) => n * 1024 ** 3;
  const installed = {
    unit: 1,
    name: "Transformers 2007 Final Cut 1080p WEB-DL",
    bytes: gb(10),
  };
  const theatrical = hit("cut:theatrical", "Transformers 2007 Theatrical Cut 2160p HDR10", {
    bytes: gb(30),
  });
  const ambiguous = hit("cut:ambiguous", "Transformers 2007 Final Cut Theatrical Cut 2160p HDR10", {
    bytes: gb(30),
  });
  const unlabeled = hit("cut:unlabeled", "Transformers 2007 2160p HDR10", { bytes: gb(30) });
  const advice = recommendCollection({
    title: film,
    units: [1],
    edition: "Final Cut",
    owned: [installed],
    discovered: [theatrical, ambiguous, unlabeled],
  });
  assert.equal(advice.recommendations.length, 0);
  assert.ok(advice.notes.some((note) => /alternate cut: theatrical/.test(note)));
  assert.ok(advice.notes.some((note) => /requested final cut not confirmed/.test(note)));
  assert.ok(!advice.recommendations.some((row) => row.candidate?.key === fingerprint(ambiguous)));

  const subtitleMissing = {
    ...hit("cut:final", "Transformers 2007 Final Cut 2160p HDR10", {
      bytes: gb(20),
      description: "Video Bitrate: 18 Mbps",
    }),
    subtitles: [],
    subtitleReady: false,
  } as unknown as Hit;
  const compatible = recommendCollection({
    title: film,
    units: [1],
    edition: "Final Cut",
    owned: [installed],
    discovered: [theatrical, subtitleMissing],
  });
  assert.equal(compatible.recommendations.length, 1);
  assert.equal(compatible.recommendations[0].kind, "upgrade");
  assert.equal(compatible.recommendations[0].candidate?.key, fingerprint(subtitleMissing));
  assert.ok(
    compatible.recommendations[0].advisory && !compatible.recommendations[0].automatic,
  );

  const criterion = hit("cut:criterion", "Transformers 2007 Criterion Collection 1080p", {
    bytes: gb(10),
  });
  const criterionAdvice = recommendCollection({
    title: film,
    units: [1],
    edition: "Final Cut",
    owned: [installed],
    discovered: [criterion],
  });
  assert.equal(criterionAdvice.recommendations.length, 1);
  assert.equal(criterionAdvice.recommendations[0].candidate?.key, fingerprint(criterion));
  assert.match(criterionAdvice.recommendations[0].candidate?.rankingSummary ?? "", /Criterion/);
  assert.ok(
    criterionAdvice.recommendations[0].warnings.some((warning) => /Criterion/.test(warning)),
  );

  const criterionTheatrical = hit(
    "cut:criterion-theatrical",
    "Transformers 2007 Criterion Theatrical Cut 2160p HDR10",
    { bytes: gb(30) },
  );
  const blockedCriterion = recommendCollection({
    title: film,
    units: [1],
    edition: "Final Cut",
    owned: [installed],
    discovered: [criterionTheatrical],
  });
  assert.equal(blockedCriterion.recommendations.length, 0);
  assert.ok(blockedCriterion.notes.some((note) => /alternate cut: theatrical/.test(note)));
});
