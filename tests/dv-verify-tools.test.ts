import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalDvTools,
  DvToolError,
  parseFfprobe,
  parseFrameHashOutput,
  parseMediaInfo,
  parseMkvmerge,
  parseRpuFrameInfo,
  parseRpuSummary,
  parseStreamHashOutput,
  parseTimestampsText,
  type DvRunner,
} from "../packages/core/dv-verify-tools";

const hex = (char: string) => char.repeat(64);

function ffprobeJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    format: { duration: "120.000000" },
    streams: [
      {
        codec_type: "video",
        codec_name: "hevc",
        width: 3840,
        height: 2160,
        pix_fmt: "yuv420p10le",
        color_transfer: "smpte2084",
        color_primaries: "bt2020",
        color_space: "bt2020nc",
        side_data_list: [
          {
            dv_profile: 7,
            dv_level: 6,
            dv_bl_signal_compatibility_id: 0,
            el_present_flag: 1,
            rpu_present_flag: 1,
            bl_present_flag: 1,
          },
        ],
      },
      {
        codec_type: "audio",
        codec_name: "eac3",
        channels: 6,
        sample_rate: "48000",
        tags: { language: "eng", title: "English" },
        disposition: { default: 1, forced: 0 },
      },
      {
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { language: "spa", title: "Español Latino" },
        disposition: { default: 0, forced: 0 },
      },
    ],
    chapters: [
      { start_time: "0.000000", end_time: "30.500000", tags: { title: "Opening", language: "eng" } },
      { start_time: "30.500000", end_time: "120.000000", tags: { title: "Main", language: "eng" } },
    ],
    ...overrides,
  });
}

function mediaInfoJson(profile = "dvhe.07.06", compatibility = "HDR10") {
  return JSON.stringify({
    media: {
      track: [
        { "@type": "General", Duration: "120.000" },
        {
          "@type": "Video",
          Format: "HEVC",
          Width: 3840,
          Height: 2160,
          BitDepth: "10",
          transfer_characteristics: "PQ",
          colour_primaries: "BT.2020",
          matrix_coefficients: "BT.2020 non-constant",
          HDR_Format: "Dolby Vision",
          HDR_Format_Profile: profile,
          HDR_Format_Compatibility: compatibility,
        },
        {
          "@type": "Audio",
          Format: "E-AC-3",
          Channels: "6",
          SamplingRate: "48000",
          Language: "en",
          Title: "English",
          Default: "Yes",
          Forced: "No",
        },
        {
          "@type": "Text",
          Format: "UTF-8",
          Language: "es",
          Title: "Español Latino",
          Default: "No",
          Forced: "No",
        },
      ],
    },
  });
}

function mkvmergeJson() {
  return JSON.stringify({
    container: {
      recognized: true,
      supported: true,
      properties: { duration: 120_000_000_000 },
    },
    errors: [],
    tracks: [
      {
        id: 0,
        type: "video",
        codec: "HEVC/H.265",
        properties: {
          codec_id: "V_MPEGH/ISO/HEVC",
          pixel_dimensions: "3840x2160",
          default_duration: 41_708_333,
          colour_primaries: "BT.2020",
          transfer_characteristics: "PQ",
          matrix_coefficients: "BT.2020 non-constant",
          bits_per_raw_sample: 10,
          dolby_vision_profile: 7,
          el_present_flag: true,
        },
      },
      {
        id: 1,
        type: "audio",
        codec: "E-AC-3",
        properties: {
          codec_id: "A_EAC3",
          language: "eng",
          track_name: "English",
          forced_track: false,
          default_track: true,
          audio_channels: 6,
          audio_sampling_rate: 48000,
        },
      },
      {
        id: 2,
        type: "subtitles",
        codec: "SubRip",
        properties: {
          codec_id: "S_TEXT/UTF8",
          language: "spa",
          track_name: "Español Latino",
          forced_track: false,
          default_track: false,
        },
      },
    ],
    chapters: 2,
  });
}

test("real probe parsers normalize source Profile 7 Dolby Vision evidence", () => {
  const ffprobe = parseFfprobe(ffprobeJson());
  assert.equal(ffprobe.durationNs, 120_000_000_000);
  assert.equal(ffprobe.video.codec, "hevc");
  assert.equal(ffprobe.video.bitDepth, 10);
  assert.equal(ffprobe.video.colorTransfer, "smpte2084");
  assert.equal(ffprobe.video.colorPrimaries, "bt2020");
  assert.equal(ffprobe.video.colorMatrix, "bt2020nc");
  assert.equal(ffprobe.video.dvProfile, 7);
  assert.equal(ffprobe.video.elPresent, true);
  assert.equal(ffprobe.video.rpuPresent, true);
  assert.equal(ffprobe.audio[0].codec, "eac3");
  assert.equal(ffprobe.audio[0].default, true);
  assert.equal(ffprobe.audio[0].forced, false);
  assert.equal(ffprobe.subtitles[0].language, "spa");
  assert.equal(ffprobe.chapters.length, 2);
  assert.equal(ffprobe.chapters[1].startNs, 30_500_000_000);

  const mediaInfo = parseMediaInfo(mediaInfoJson());
  assert.equal(mediaInfo.video.dvProfile, 7);
  assert.equal(mediaInfo.video.dvBlCompatId, 1);
  assert.equal(mediaInfo.video.bitDepth, 10);
  assert.equal(mediaInfo.audio[0].channels, 6);

  const candidateMedia = parseMediaInfo(mediaInfoJson("dvhe.08.06", "HDR10"));
  assert.equal(candidateMedia.video.dvProfile, 8);
  assert.equal(candidateMedia.video.dvBlCompatId, 1);
  assert.equal(parseMediaInfo(mediaInfoJson("dvhe.08.06", "HLG")).video.dvBlCompatId, 4);

  const mkvmerge = parseMkvmerge(mkvmergeJson());
  assert.equal(mkvmerge.durationNs, 120_000_000_000);
  assert.equal(mkvmerge.video.defaultDurationNs, 41_708_333);
  assert.equal(mkvmerge.video.dvProfile, 7);
  assert.equal(mkvmerge.tracks.length, 3);
  assert.equal(mkvmerge.tracks[1].kind, "audio");
  assert.equal(mkvmerge.tracks[2].kind, "subtitle");
  assert.equal(mkvmerge.chapters, 2);
});

test("probe parsers reject malformed, partial and conflicting evidence", () => {
  assert.throws(() => parseFfprobe("{"), DvToolError);
  assert.throws(() => parseFfprobe(ffprobeJson({ format: { duration: "0" } })), DvToolError);
  assert.throws(
    () =>
      parseFfprobe(
        ffprobeJson({
          streams: [
            { codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 },
            { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          ],
        }),
      ),
    DvToolError,
  );
  assert.throws(() => parseFfprobe(ffprobeJson({ chapters: [{ start_time: "3" }] })), DvToolError);
  assert.throws(() => parseFfprobe(ffprobeJson({ chapters: "none" })), DvToolError);
  assert.throws(
    () =>
      parseFfprobe(
        ffprobeJson({
          streams: [
            {
              codec_type: "video",
              codec_name: "hevc",
              width: 3840,
              height: 2160,
              side_data_list: [
                { dv_profile: 7, el_present_flag: 1 },
                { dv_profile: 8, el_present_flag: 0 },
              ],
            },
          ],
        }),
      ),
    DvToolError,
  );

  assert.throws(() => parseMediaInfo("{"), DvToolError);
  assert.throws(
    () => parseMediaInfo(mediaInfoJson("dvhe.07.06").replace('"120.000"', '"-1"')),
    DvToolError,
  );
  assert.throws(() => parseMediaInfo(mediaInfoJson("unrecognized", "HDR10")), DvToolError);
  assert.throws(
    () =>
      parseMediaInfo(
        JSON.stringify({
          media: {
            track: [
              { "@type": "General", Duration: "120" },
              { "@type": "Video", Format: "HEVC", Width: 1920, Height: 1080 },
            ],
          },
        }),
      ),
    DvToolError,
  );

  assert.throws(() => parseMkvmerge("{"), DvToolError);
  assert.throws(
    () => parseMkvmerge(mkvmergeJson().replace('"errors":[]', '"errors":["bad"]')),
    DvToolError,
  );
  assert.throws(
    () => parseMkvmerge(mkvmergeJson().replace('"chapters":2', '"chapters":-1')),
    DvToolError,
  );
  assert.throws(
    () => parseMkvmerge(mkvmergeJson().replace("V_MPEGH/ISO/HEVC", "V_MPEG4/ISO/AVC")),
    DvToolError,
  );
});

test("RPU summary, frame and frame-hash parsers require complete ordered evidence", () => {
  const summary = parseRpuSummary(
    [
      "Parsing RPU file...",
      "Number of valid RPUs parsed: 12",
      "Summary:",
      "  Frames: 12",
      "  Profile: 8.1",
      "  DM version: 2 (CM v4.0)",
      "    v2.9 count: 12",
      "    v4.0 count: 12",
      "  Scene/shot count: 3",
    ].join("\n"),
  );
  assert.deepEqual(summary, {
    frames: 12,
    validFrames: 12,
    dmVersion: "2 (CM v4.0)",
    cmV29Count: 12,
    cmV40Count: 12,
  });
  assert.throws(() => parseRpuSummary("Summary:\n  Frames: 12\n"), DvToolError);
  assert.throws(
    () => parseRpuSummary("Number of valid RPUs parsed: 11\nSummary:\n  Frames: 12\n  DM version: 2"),
    DvToolError,
  );

  const info = parseRpuFrameInfo(
    `Parsing RPU file...\n${JSON.stringify({
      dovi_profile: 7,
      el_type: "FEL",
      header: { rpu_type: 2, vdr_rpu_profile: 1, rpu_format: 18 },
    })}`,
  );
  assert.deepEqual(info, { doviProfile: 7, elType: "FEL" });
  assert.equal(
    parseRpuFrameInfo(JSON.stringify({ dovi_profile: 8, el_type: null, header: {} })).elType,
    undefined,
  );
  assert.equal(
    parseRpuFrameInfo(JSON.stringify({ dovi_profile: 8, el_type: "NONE", header: {} })).elType,
    "NONE",
  );
  assert.throws(() => parseRpuFrameInfo("{"), DvToolError);
  assert.throws(
    () => parseRpuFrameInfo(JSON.stringify({ dovi_profile: 8, header: { rpu_type: 3 } })),
    DvToolError,
  );
  assert.throws(
    () => parseRpuFrameInfo(JSON.stringify({ dovi_profile: 8, header: { vdr_rpu_profile: 0 } })),
    DvToolError,
  );
  assert.throws(() => parseRpuFrameInfo(JSON.stringify({ header: {} })), DvToolError);

  const frames = parseFrameHashOutput(
    [
      "#format: frame checksums",
      "#version: 1",
      "#hash: SHA256",
      `0, 0, 0, 1, 6220800, ${hex("a")}`,
      `0, 1, 1, 1, 6220800, ${hex("b")}`,
    ].join("\n"),
  );
  assert.equal(frames.count, 2);
  assert.equal(frames.firstHash, hex("a"));
  assert.equal(frames.lastHash, hex("b"));
  assert.match(frames.digest, /^[a-f0-9]{64}$/);
  assert.throws(() => parseFrameHashOutput(""), DvToolError);
  assert.throws(() => parseFrameHashOutput(`0, 0, 0, 1, 0, ${hex("a")}`), DvToolError);
  assert.throws(() => parseFrameHashOutput("0, 0, 0, 1, 1, nothex"), DvToolError);
  assert.throws(() => parseFrameHashOutput(`0, 0, 0, 1, 1, ${hex("a")}, extra`), DvToolError);

  assert.deepEqual(parseStreamHashOutput(`#format: streamhash\n0, 0, ${hex("c")}\n`), [hex("c")]);
  assert.throws(() => parseStreamHashOutput("0, 0, short"), DvToolError);
  assert.throws(() => parseStreamHashOutput(`${hex("a")} ${hex("b")}`), DvToolError);

  assert.deepEqual(parseTimestampsText("# timestamp format v2\n0\n10416666\n"), [0, 10416666]);
  assert.throws(() => parseTimestampsText("12.5"), DvToolError);
  assert.throws(() => parseTimestampsText("-1"), DvToolError);
});

test("local adapters invoke real tool binaries through argument arrays with bounded options", async () => {
  const calls: { tool: string; args: string[]; timeoutMs: number; maxBuffer: number }[] = [];
  const runners: DvRunner = async (tool, args, options) => {
    calls.push({ tool, args, ...options });
    if (tool === "ffprobe") return { stdout: ffprobeJson(), stderr: "" };
    if (tool === "mediainfo") return { stdout: mediaInfoJson(), stderr: "" };
    if (tool === "mkvmerge") return { stdout: mkvmergeJson(), stderr: "" };
    if (tool === "ffmpeg" && args.includes("framehash")) {
      return {
        stdout: `0, 0, 0, 1, 6220800, ${hex("a")}\n0, 1, 1, 1, 6220800, ${hex("b")}\n`,
        stderr: "",
      };
    }
    if (tool === "ffmpeg" && args.includes("streamhash")) {
      return { stdout: `#format: streamhash\n0, 0, ${hex("d")}\n1, 0, ${hex("e")}\n`, stderr: "" };
    }
    if (tool === "dovi" && args[0] === "info" && args.includes("-s")) {
      return {
        stdout: "Number of valid RPUs parsed: 2\nSummary:\n  Frames: 2\n  DM version: 1 (CM v2.9)\n",
        stderr: "",
      };
    }
    if (tool === "dovi" && args[0] === "info") {
      return {
        stdout: JSON.stringify({ dovi_profile: 8, header: { rpu_type: 2, vdr_rpu_profile: 1 } }),
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  };
  const tools = createLocalDvTools({ run: runners });
  const weird = "C:\\Media Folder\\movie (1) & test.mkv";
  const inspection = await tools.inspect(weird);
  assert.equal(inspection.ffprobe.video.dvProfile, 7);
  assert.equal(inspection.mediainfo.video.dvProfile, 7);
  assert.equal(inspection.mkvmerge.video.dvProfile, 7);
  const ffprobeCall = calls.find((call) => call.tool === "ffprobe");
  assert.ok(ffprobeCall);
  assert.equal(ffprobeCall.args.at(-1), weird);
  assert.ok(ffprobeCall.args.includes("file,pipe"));
  assert.equal(ffprobeCall.timeoutMs > 0 && ffprobeCall.timeoutMs <= 60_000, true);
  assert.equal(ffprobeCall.maxBuffer <= 64 * 1024 ** 2, true);
  assert.ok(ffprobeCall.args.every((arg) => typeof arg === "string"));

  await tools.extractRpu(weird, "C:\\work\\source.rpu");
  const extractCall = calls.find((call) => call.tool === "dovi" && call.args[0] === "extract-rpu");
  assert.deepEqual(extractCall?.args, ["extract-rpu", "-i", weird, "-o", "C:\\work\\source.rpu"]);

  await tools.extractNormalizedRpu(weird, "C:\\work\\source-expected.rpu");
  const normalizedCall = calls.find((call) => call.tool === "dovi" && call.args[0] === "-m");
  assert.deepEqual(normalizedCall?.args, [
    "-m",
    "2",
    "extract-rpu",
    "-i",
    weird,
    "-o",
    "C:\\work\\source-expected.rpu",
  ]);
  assert.ok(normalizedCall && normalizedCall.timeoutMs > 0 && normalizedCall.timeoutMs <= 20 * 60_000);
  assert.ok(normalizedCall && normalizedCall.maxBuffer <= 64 * 1024 ** 2);

  const summary = await tools.rpuSummary("C:\\work\\source.rpu");
  assert.equal(summary.frames, 2);
  const frameInfo = await tools.rpuFrameInfo("C:\\work\\source.rpu", 1);
  assert.equal(frameInfo.doviProfile, 8);
  const lastInfoCall = calls.filter((call) => call.tool === "dovi" && call.args[0] === "info").at(-1);
  assert.ok(lastInfoCall?.args.includes("1"));

  const frames = await tools.frameHashes(weird);
  assert.equal(frames.count, 2);
  const frameCall = calls.find((call) => call.tool === "ffmpeg" && call.args.includes("framehash"));
  assert.ok(frameCall);
  assert.ok(frameCall.args.includes("framehash"));
  assert.ok(frameCall.args.includes("sha256"));
  assert.ok(frameCall.args.includes("-format_version"));
  assert.ok(frameCall.args.includes("passthrough"));
  assert.ok(frameCall.args.includes("yuv420p10le"));
  assert.ok(frameCall.timeoutMs > 0 && frameCall.maxBuffer <= 256 * 1024 ** 2);
  assert.equal(frameCall.args.at(-1), "-");

  const packet = await tools.packetHashes(weird);
  assert.deepEqual(packet, [hex("d"), hex("e")]);
  const packetCall = calls.find((call) => call.tool === "ffmpeg" && call.args.includes("streamhash"));
  assert.ok(packetCall);
  assert.ok(packetCall.args.includes("0:a?"));
  assert.ok(packetCall.args.includes("0:s?"));
  assert.ok(packetCall.args.includes("copy"));

  assert.deepEqual(await tools.timestamps(weird, []), []);
});

test("local adapters fail closed with generic errors and bounded arguments", async () => {
  const failing: DvRunner = async (_tool, args) => {
    if (args.includes("framehash") || args.includes("streamhash")) {
      return { stdout: "", stderr: "private path C:\\secret\\leak.mkv" };
    }
    throw new DvToolError();
  };
  const tools = createLocalDvTools({ run: failing });
  await assert.rejects(
    () => tools.inspect("C:\\media\\source.mkv"),
    (error: unknown) => error instanceof DvToolError && !String(error).includes("secret"),
  );
  await assert.rejects(
    () => tools.frameHashes("C:\\media\\source.mkv"),
    (error: unknown) =>
      error instanceof DvToolError &&
      error.message === "DV verification tool failed" &&
      !String(error).includes("secret"),
  );
  await assert.rejects(
    () => tools.packetHashes("C:\\media\\source.mkv"),
    (error: unknown) => error instanceof DvToolError && !String(error).includes("secret"),
  );
  await assert.rejects(
    () => tools.rpuFrameInfo("C:\\work\\source.rpu", -1),
    (error: unknown) => error instanceof DvToolError,
  );
  await assert.rejects(
    () => tools.extractNormalizedRpu("C:\\media\\source.mkv", "C:\\work\\expected.rpu"),
    (error: unknown) => error instanceof DvToolError && error.message === "DV verification tool failed",
  );
  await assert.rejects(
    () => tools.rpuSequenceHash("Z:\\opencode-dv-missing-rpu-sequence.bin"),
    (error: unknown) => error instanceof DvToolError && !String(error).includes("opencode"),
  );
  await assert.rejects(
    () => tools.timestamps("C:\\media\\source.mkv", [{ id: -1, out: "C:\\work\\bad" }]),
    (error: unknown) => error instanceof DvToolError,
  );
  await assert.rejects(
    () => tools.timestamps("C:\\media\\source.mkv", [{ id: 0, out: "C:\\work\\missing" }]),
    (error: unknown) => error instanceof DvToolError,
  );
});
