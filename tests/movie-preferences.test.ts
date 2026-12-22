import assert from "node:assert/strict";
import test from "node:test";
import {
  audioEvidence,
  evaluateMovieAudioPreference,
  normalizeAudioLanguage,
  releaseAudioEvidence,
} from "../packages/core/movie-preferences";
import { postAlertBody } from "../packages/core/post-alerts";
import { decide, type Hit, type Target } from "../packages/core/selection";

const movie = { id: "test:movie", name: "Transformers", year: 2007, kind: "movie" as const, aliases: [] };
const target = (preferences?: Target["preferences"]): Target => ({
  data: movie,
  season: 1,
  units: [1],
  ...(preferences ? { preferences } : {}),
});
const hit = (ref: string, name: string, extra: Partial<Hit> = {}): Hit => ({
  provider: "prowlarr",
  origin: "1337x",
  ref,
  name,
  infoHash: ref.padEnd(40, "a").slice(0, 40),
  seeds: 10,
  bytes: 20 * 1024 ** 3,
  ...extra,
});

test("audio evidence distinguishes explicit audio from subtitle-only text and never assumes original", () => {
  assert.equal(normalizeAudioLanguage("es-419"), "Spanish");
  assert.equal(normalizeAudioLanguage("eng"), "English");
  assert.equal(normalizeAudioLanguage("jpn"), "Japanese");
  assert.equal(normalizeAudioLanguage("und"), undefined);

  assert.deepEqual(releaseAudioEvidence({ name: "Movie 2020 1080p Spanish Audio" }), {
    languages: ["Spanish"],
    original: false,
  });
  assert.deepEqual(releaseAudioEvidence({ name: "Movie 2020 1080p Spanish Subs" }), {
    languages: [],
    original: false,
  });
  assert.deepEqual(releaseAudioEvidence({ description: "Subtitles: Spanish\nAudio: English" }), {
    languages: ["English"],
    original: false,
  });
  assert.deepEqual(releaseAudioEvidence({ description: "Audio: Spanish 5.1\nSubtitles: English" }), {
    languages: ["Spanish"],
    original: false,
  });
  assert.deepEqual(
    { ...releaseAudioEvidence({ name: "Movie 2020 1080p Dual Audio English Spanish" }), languages: undefined },
    { languages: undefined, original: false },
  );
  assert.deepEqual(
    releaseAudioEvidence({ name: "Movie 2020 1080p Dual Audio English Spanish" }).languages.sort(),
    ["English", "Spanish"],
  );
  for (const [text, expected] of [
    ["English Audio Spanish Subs", ["English"]],
    ["Spanish Subs English Audio", ["English"]],
    ["Spanish Audio English Subs", ["Spanish"]],
    ["English Subs Spanish Audio", ["Spanish"]],
    ["English Audio / Spanish Subs", ["English"]],
    ["Spanish Subs / English Audio", ["English"]],
    ["English Audio, Spanish Subs", ["English"]],
    ["Spanish Subs, English Audio", ["English"]],
    ["English Audio - Spanish Subs", ["English"]],
    ["English Audio | Spanish Subs", ["English"]],
    ["English Audio; Spanish Subs", ["English"]],
    ["English Audio (Spanish Subs)", ["English"]],
    ["Spanish Audio (English Subtitles)", ["Spanish"]],
    ["Audio: English; Subtítulos: Español", ["English"]],
    ["Subtítulos: Español | Audio: English", ["English"]],
    ["Audio: English, Subtitles: Spanish", ["English"]],
    ["Subtitles: English, Audio: Spanish", ["Spanish"]],
    ["English Audio & Spanish Subs", ["English"]],
    ["English Audio\nSpanish Subs", ["English"]],
    ["Spanish Subs\nEnglish Audio", ["English"]],
    ["Subtitles English Audio Spanish", []],
    ["Subtitles Spanish Audio English", []],
    ["Audio Spanish Subtitles English", []],
    ["Audio English Subtitles Spanish", []],
  ] as const) {
    assert.deepEqual(
      releaseAudioEvidence({ name: text }).languages.sort(),
      [...expected].sort(),
      text,
    );
  }
  for (const text of [
    "Subtitles English Audio Spanish",
    "Subtitles Spanish Audio English",
  ]) {
    assert.deepEqual(releaseAudioEvidence({ name: text }), { languages: [], original: false }, text);
    assert.equal(evaluateMovieAudioPreference("English", { name: text }).state, "unknown", text);
    assert.equal(evaluateMovieAudioPreference("Spanish", { name: text }).state, "unknown", text);
  }
  const vose = releaseAudioEvidence({ name: "Movie 2020 1080p VOSE" });
  assert.deepEqual(vose, { languages: [], original: true });
  assert.equal(evaluateMovieAudioPreference("Spanish", { name: "Movie 2020 1080p VOSE" }).state, "unknown");
  assert.equal(evaluateMovieAudioPreference("original", { name: "Movie 2020 1080p VOSE" }).state, "match");
  assert.equal(
    evaluateMovieAudioPreference("original", {
      name: "Movie 2020 1080p Original Audio",
      probed: [{ language: "eng" }],
    }).state,
    "unknown",
  );
  assert.equal(
    evaluateMovieAudioPreference("original", {
      name: "Movie 2020 1080p Original Audio",
      probed: [{}],
    }).state,
    "unknown",
  );
  assert.equal(
    evaluateMovieAudioPreference("original", {
      name: "Movie 2020 1080p",
      probed: [{ language: "eng" }],
      originalAudio: true,
    }).state,
    "match",
  );
  assert.equal(
    evaluateMovieAudioPreference("Spanish", { name: "Movie 2020 1080p Spanish Audio" }).state,
    "match",
  );
  assert.equal(
    evaluateMovieAudioPreference("Spanish", { name: "Movie 2020 1080p English Audio" }).state,
    "mismatch",
  );
  assert.equal(evaluateMovieAudioPreference("Spanish", { name: "Movie 2020 1080p" }).state, "unknown");
  assert.equal(
    evaluateMovieAudioPreference("original", { name: "Movie 2020 1080p Spanish Audio" }).state,
    "unknown",
  );
  const probeWins = evaluateMovieAudioPreference("Spanish", {
    name: "Movie 2020 1080p Spanish Audio",
    probed: [{ language: "eng" }],
  });
  assert.equal(probeWins.state, "mismatch");
  assert.equal(probeWins.source, "probe");
  assert.equal(
    evaluateMovieAudioPreference("Spanish", {
      name: "Movie 2020 1080p English Audio",
      probed: [{ language: "spa" }],
    }).state,
    "match",
  );
  const untaggedProbe = evaluateMovieAudioPreference("Spanish", {
    name: "Movie 2020 1080p Spanish Audio",
    probed: [{}],
  });
  assert.equal(untaggedProbe.state, "unknown");
  assert.equal(untaggedProbe.source, "probe");
  assert.deepEqual(audioEvidence({ audioLanguages: ["spa"] }).languages, ["Spanish"]);
});

test("audio preference only breaks equal quality movie ties and surfaces match, mismatch and unknown", () => {
  const matched = hit("match", "Transformers 2007 2160p HDR10 Spanish Audio");
  const unknown = hit("unknown", "Transformers 2007 2160p HDR10");
  const subtitlesOnly = hit("subs", "Transformers 2007 2160p HDR10 Spanish Subs");
  const mismatch = hit("mismatch", "Transformers 2007 2160p HDR10 English Audio");
  assert.deepEqual(releaseAudioEvidence({ name: subtitlesOnly.name }).languages, []);
  const ranked = decide(target({ audio: "Spanish" }), [mismatch, subtitlesOnly, unknown, matched]);
  assert.equal(ranked[0].hit.ref, "match");
  assert.equal(ranked.at(-1)?.hit.ref, "mismatch");
  assert.deepEqual(
    ranked
      .slice(1, 3)
      .map((row) => row.hit.ref)
      .sort(),
    ["subs", "unknown"],
  );
  const byRef = new Map(ranked.map((row) => [row.hit.ref, row]));
  assert.equal(byRef.get("match")?.audioPreference?.state, "match");
  assert.equal(byRef.get("unknown")?.audioPreference?.state, "unknown");
  assert.equal(byRef.get("subs")?.audioPreference?.state, "unknown");
  assert.equal(byRef.get("mismatch")?.audioPreference?.state, "mismatch");
  assert.ok(byRef.get("match")?.reasons.some((reason) => /Spanish audio matched/.test(reason)));
  assert.ok(byRef.get("mismatch")?.reasons.some((reason) => /Spanish audio mismatch/.test(reason)));
  assert.match(byRef.get("mismatch")?.ranking.summary ?? "", /Spanish audio mismatch/);
  assert.equal(byRef.get("match")?.quality, byRef.get("mismatch")?.quality);

  const higherQuality = hit(
    "higher",
    "Transformers 2007 2160p HDR10 English Audio",
    { bytes: 30 * 1024 ** 3 },
  );
  const lowerQuality = hit("lower", "Transformers 2007 1080p WEB-DL Spanish Audio", {
    bytes: 8 * 1024 ** 3,
  });
  const qualityFirst = decide(target({ audio: "Spanish" }), [lowerQuality, higherQuality]);
  assert.equal(qualityFirst[0].hit.ref, "higher");
  assert.equal(qualityFirst[0].audioPreference?.state, "mismatch");
  assert.equal(qualityFirst[1].audioPreference?.state, "match");

  const original = decide(target({ audio: "original" }), [
    hit("english", "Transformers 2007 2160p HDR10 English Audio"),
    hit("original", "Transformers 2007 2160p HDR10 Original Audio"),
  ]);
  assert.deepEqual(
    original.map((row) => [row.hit.ref, row.audioPreference?.state]),
    [
      ["original", "match"],
      ["english", "unknown"],
    ],
  );
  const originalProbed = decide(target({ audio: "original" }), [
    hit("original-probe", "Transformers 2007 2160p HDR10 Original Audio", {
      audioLanguages: ["eng"],
    }),
  ]);
  assert.equal(originalProbed[0].audioPreference?.state, "unknown");
  assert.equal(originalProbed[0].audioPreference?.source, "probe");

  const probed = decide(target({ audio: "Spanish" }), [
    hit("probe:en", "Transformers 2007 2160p HDR10", { audioLanguages: ["eng"] }),
    hit("probe:es", "Transformers 2007 2160p HDR10", { audioLanguages: ["spa"] }),
  ]);
  assert.deepEqual(
    probed.map((row) => [row.hit.ref, row.audioPreference?.state]),
    [
      ["probe:es", "match"],
      ["probe:en", "mismatch"],
    ],
  );

  // Legacy requests and non-movie media keep their existing behavior.
  const legacy = decide(target(), [mismatch, matched]);
  assert.ok(legacy.every((row) => row.audioPreference === undefined));
  const tv = decide(
    { data: { ...movie, kind: "tv", id: "test:tv" }, season: 1, units: [1], preferences: { audio: "Spanish" } },
    [hit("tv", "Transformers 2007 2160p HDR10 English Audio")],
  );
  assert.equal(tv[0].audioPreference, undefined);
});

test("post-transfer alerts surface audio preference status without claiming unverified audio", () => {
  const body = postAlertBody("1234abcd-0000-0000-0000-000000000000", "handed", null, {
    subtitlesPending: true,
    audioPreference: "Spanish audio mismatch (probed streams: English)",
  });
  assert.match(body, /subtitles pending for English and Spanish and will be sought later/);
  assert.match(body, /Audio preference: Spanish audio mismatch \(probed streams: English\)/);
  assert.equal(postAlertBody("1234abcd-0000-0000-0000-000000000000", "handed").includes("Audio preference"), false);
});
