import test from "node:test";
import assert from "node:assert/strict";
import { approval, compatibility } from "../packages/core/video";
import { language, checkSubtitles, shiftSrt, cues } from "../packages/core/subtitles";
const en = { language: "eng", full: true, forced: false, confidence: 1, driftMs: 0, release: "A" },
  es = { ...en, language: "es-MX" };
function report(profile: number, compat = 1, codec = "eac3", audioProfile = "") {
  return compatibility(
    {
      format: { duration: "100" },
      streams: [
        {
          codec_type: "video",
          codec_name: "hevc",
          side_data_list: [{ dv_profile: profile, dv_bl_signal_compatibility_id: compat }],
        },
        { codec_type: "audio", codec_name: codec, profile: audioProfile },
        { codec_type: "subtitle", codec_name: "srt", tags: { title: "Forced" } },
      ],
    },
    [en, es],
  );
}
test("missing, forced, drift, unknown sync, low confidence and different releases hold publication", () => {
  for (const bad of [
    { forced: true },
    { full: false },
    { driftMs: 600 },
    { driftMs: undefined },
    { confidence: 0.5 },
    { release: "B" },
  ])
    assert.equal(checkSubtitles([en, { ...es, ...bad }], "A").ready, false);
  assert.equal(checkSubtitles([en]).ready, false);
  assert.equal(language("spa"), "es");
  assert.equal(checkSubtitles([en, { ...es, language: "spa" }, es]).spanish, es);
});
test("fixed offset correction preserves source and checks bounds", () => {
  const s = "1\n00:00:00,100 --> 00:00:01,900\nHello\n";
  assert.equal(cues(shiftSrt(s, 200, 3), 3)[0].start, 0.3);
  assert.equal(cues(s, 3)[0].start, 0.1);
  assert.throws(() => shiftSrt(s, 2000, 2));
});
test("profile 7 and unknown DV held, 5 and 8.1 preserved", () => {
  assert.equal(report(7).ready, false);
  assert.match(report(7).enhancementLoss ?? "", /FEL/);
  assert.equal(report(8, 4).ready, false);
  assert.equal(report(5).ready, true);
  assert.equal(report(8).ready, true);
  assert.equal(report(8).hardwareVerified, false);
  assert.equal(report(8).embedded[0].forced, true);
});
test("no inferred Atmos on generic EAC3 or TrueHD", () => {
  assert.equal(report(5).audio[0].delivery, "no verified Atmos");
  assert.match(report(5, 1, "truehd", "Atmos").audio[0].delivery, /fallback/);
  assert.match(report(5, 1, "eac3", "JOC").audio[0].delivery, /candidate/);
});
test("stale, swapped and unverified conversion approvals fail closed", () => {
  const a = "1".repeat(64),
    b = "2".repeat(64),
    grant = { source: a, output: b, allowRemoval: true };
  assert.ok(approval(a, b, true, grant));
  assert.ok(
    !approval(a, b, false, grant) &&
      !approval(b, a, true, grant) &&
      !approval(a, "3".repeat(64), true, grant),
  );
});
