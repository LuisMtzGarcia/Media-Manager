import assert from "node:assert/strict";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { verifyDv } from "../packages/core/dv-verify";
import {
  DvToolError,
  type DvFs,
  type DvTools,
  type FrameHashes,
  type Inspection,
  type ProbeChapter,
  type ProbeTrack,
  type ProbeVideo,
  type RpuFrameInfo,
  type RpuSummary,
  type TimestampSpec,
} from "../packages/core/dv-verify-tools";

const root = resolve("synthetic-dv-worktree");
const source = join(root, "source.mkv");
const candidate = join(root, "candidate.mkv");
const workDir = join(root, "work");
const SOURCE_HASH = "a".repeat(64);
const CANDIDATE_HASH = "b".repeat(64);
const FRAME_COUNT = 4;
const VIDEO_TIMESTAMPS = [0, 41_708_333, 83_416_666, 125_125_000];
const AUDIO_TIMESTAMPS = [0, 21_333_333, 42_666_666];
const SUBTITLE_TIMESTAMPS = [100_000_000, 500_000_000];
const CHAPTERS: ProbeChapter[] = [
  { startNs: 0, endNs: 500_000_000, title: "Opening", language: "eng" },
  { startNs: 500_000_000, endNs: 1_000_000_000, title: "Main", language: "eng" },
];

function makeVideo(kind: "source" | "candidate"): ProbeVideo {
  const isSource = kind === "source";
  return {
    id: 0,
    kind: "video",
    order: 0,
    codec: "hevc",
    width: 3840,
    height: 2160,
    pixFmt: "yuv420p10le",
    bitDepth: 10,
    colorTransfer: "smpte2084",
    colorPrimaries: "bt2020",
    colorMatrix: "bt2020nc",
    defaultDurationNs: 41_708_333,
    dvProfile: isSource ? 7 : 8,
    dvLevel: 6,
    ...(isSource ? {} : { dvBlCompatId: 1 }),
    elPresent: isSource,
    rpuPresent: true,
    blPresent: true,
  };
}

function makeTrack(kind: "source" | "candidate"): ProbeTrack[] {
  void kind;
  const audio: ProbeTrack = {
    id: 1,
    kind: "audio",
    order: 1,
    codec: "eac3",
    language: "eng",
    title: "English",
    forced: false,
    default: true,
    channels: 6,
    sampleRate: 48_000,
  };
  const subtitle: ProbeTrack = {
    id: 2,
    kind: "subtitle",
    order: 2,
    codec: "subrip",
    language: "spa",
    title: "Español Latino",
    forced: false,
    default: false,
  };
  return [audio, subtitle];
}

function makeInspection(kind: "source" | "candidate"): Inspection {
  const isSource = kind === "source";
  const video = makeVideo(kind);
  const [audio, subtitle] = makeTrack(kind);
  const mediaVideo: ProbeVideo = {
    kind: "video",
    order: 0,
    codec: "hevc",
    width: 3840,
    height: 2160,
    bitDepth: 10,
    colorTransfer: "smpte2084",
    colorPrimaries: "bt2020",
    colorMatrix: "bt2020nc",
    dvProfile: isSource ? 7 : 8,
    dvLevel: 6,
    ...(isSource ? {} : { dvBlCompatId: 1 }),
  };
  return {
    ffprobe: {
      durationNs: 1_000_000_000,
      video,
      audio: [{ ...audio }],
      subtitles: [{ ...subtitle }],
      tracks: [{ ...video }, { ...audio }, { ...subtitle }],
      chapters: CHAPTERS.map((chapter) => ({ ...chapter })),
    },
    mediainfo: {
      durationNs: 1_000_000_000,
      video: mediaVideo,
      audio: [{ ...audio }],
      subtitles: [{ ...subtitle }],
    },
    mkvmerge: {
      durationNs: 1_000_000_000,
      tracks: [{ ...video }, { ...audio }, { ...subtitle }],
      video: { ...video },
      chapters: 2,
    },
  };
}

interface Env {
  tools: DvTools;
  fs: DvFs;
  calls: { method: string; args: unknown[] }[];
  removed: string[];
  workDirEmpty: boolean;
  hashes: Map<string, string>;
  hashFail: Set<string>;
  inspectFail: Set<string>;
  sourceInspection: Inspection;
  candidateInspection: Inspection;
  extractFail: Set<string>;
  normalizedFail: Set<string>;
  rpuHashFail: Set<string>;
  rpuHashValue: (label: "expected" | "candidate") => { bytes: number; sha256: string };
  summaryFail: Set<string>;
  summaryValue: (label: "source" | "candidate") => RpuSummary;
  frameInfoFail: Set<string>;
  frameInfoValue: (label: "source" | "candidate", frame: number) => RpuFrameInfo;
  timestampsFail: Set<string>;
  timestampsValue: (label: "source" | "candidate", file: string, specs: TimestampSpec[]) => number[][];
  packetFail: Set<string>;
  packetValue: (label: "source" | "candidate") => string[];
  framesFail: Set<string>;
  framesValue: (label: "source" | "candidate") => FrameHashes;
}

function makeEnv(): Env {
  const labelOf = (path: string): "source" | "candidate" =>
    path === candidate || basename(path).toLowerCase().includes("candidate") ? "candidate" : "source";
  const defaultFrameHashes = (): FrameHashes => ({
    count: FRAME_COUNT,
    digest: "e".repeat(64),
    firstHash: "f".repeat(64),
    lastHash: "0".repeat(64),
  });
  const defaultTimestamps = (specs: TimestampSpec[]): number[][] =>
    specs.map((spec) => {
      if (spec.id === 0) return [...VIDEO_TIMESTAMPS];
      if (spec.id === 1) return [...AUDIO_TIMESTAMPS];
      return [...SUBTITLE_TIMESTAMPS];
    });
  const env: Env = {
    calls: [],
    removed: [],
    workDirEmpty: true,
    hashes: new Map([
      [source, SOURCE_HASH],
      [candidate, CANDIDATE_HASH],
    ]),
    hashFail: new Set(),
    inspectFail: new Set(),
    sourceInspection: makeInspection("source"),
    candidateInspection: makeInspection("candidate"),
    extractFail: new Set(),
    normalizedFail: new Set(),
    rpuHashFail: new Set(),
    rpuHashValue: () => ({ bytes: 1024, sha256: "1".repeat(64) }),
    summaryFail: new Set(),
    summaryValue: () => ({
      frames: FRAME_COUNT,
      validFrames: FRAME_COUNT,
      dmVersion: "2 (CM v4.0)",
      cmV29Count: FRAME_COUNT,
      cmV40Count: FRAME_COUNT,
    }),
    frameInfoFail: new Set(),
    frameInfoValue: (label) => ({
      doviProfile: label === "source" ? 7 : 8,
      elType: label === "source" ? "FEL" : "NONE",
    }),
    timestampsFail: new Set(),
    timestampsValue: (_label, _file, specs) => defaultTimestamps(specs),
    packetFail: new Set(),
    packetValue: () => ["c".repeat(64), "d".repeat(64)],
    framesFail: new Set(),
    framesValue: () => defaultFrameHashes(),
    tools: {
      async inspect(file) {
        env.calls.push({ method: "inspect", args: [file] });
        if (env.inspectFail.has(file)) throw new DvToolError();
        return file === source ? env.sourceInspection : env.candidateInspection;
      },
      async extractRpu(file, out) {
        env.calls.push({ method: "extractRpu", args: [file, out] });
        if (env.extractFail.has(labelOf(file))) throw new DvToolError();
      },
      async extractNormalizedRpu(file, out) {
        env.calls.push({ method: "extractNormalizedRpu", args: [file, out] });
        if (env.normalizedFail.has(labelOf(file))) throw new DvToolError();
      },
      async rpuSequenceHash(rpu) {
        const label = rpu.includes("expected") ? "expected" : "candidate";
        env.calls.push({ method: "rpuSequenceHash", args: [rpu] });
        if (env.rpuHashFail.has(label)) throw new DvToolError();
        return env.rpuHashValue(label);
      },
      async rpuSummary(rpu) {
        const label = labelOf(rpu);
        env.calls.push({ method: "rpuSummary", args: [rpu] });
        if (env.summaryFail.has(label)) throw new DvToolError();
        return env.summaryValue(label);
      },
      async rpuFrameInfo(rpu, frame) {
        const label = labelOf(rpu);
        env.calls.push({ method: "rpuFrameInfo", args: [rpu, frame] });
        if (env.frameInfoFail.has(label)) throw new DvToolError();
        return env.frameInfoValue(label, frame);
      },
      async timestamps(file, specs) {
        const label = labelOf(file);
        env.calls.push({ method: "timestamps", args: [file, specs] });
        if (env.timestampsFail.has(label)) throw new DvToolError();
        return env.timestampsValue(label, file, specs);
      },
      async packetHashes(file) {
        const label = labelOf(file);
        env.calls.push({ method: "packetHashes", args: [file] });
        if (env.packetFail.has(label)) throw new DvToolError();
        return env.packetValue(label);
      },
      async frameHashes(file) {
        const label = labelOf(file);
        env.calls.push({ method: "frameHashes", args: [file] });
        if (env.framesFail.has(label)) throw new DvToolError();
        return env.framesValue(label);
      },
    },
    fs: {
      async checkFile(path) {
        if (path !== source && path !== candidate) return "missing";
        env.calls.push({ method: "checkFile", args: [path] });
        return "file";
      },
      async checkEmptyDir(path) {
        env.calls.push({ method: "checkEmptyDir", args: [path] });
        return path === workDir && env.workDirEmpty;
      },
      async hashFile(path) {
        env.calls.push({ method: "hashFile", args: [path] });
        if (env.hashFail.has(path)) throw new Error("hash failed");
        const value = env.hashes.get(path);
        if (!value) throw new Error("missing");
        return value;
      },
      async remove(path) {
        env.removed.push(path);
        env.calls.push({ method: "remove", args: [path] });
      },
    },
  };
  return env;
}

async function run(env: Env) {
  return verifyDv(source, candidate, workDir, env.tools, env.fs);
}

test("complete synthetic evidence verifies Profile 7 to 8.1 with ordered RPU and base-layer checks", async () => {
  const env = makeEnv();
  const result = await run(env);
  assert.deepEqual(result, {
    verified: true,
    issues: [],
    sourceHash: SOURCE_HASH,
    outputHash: CANDIDATE_HASH,
  });
  const sequence = env.calls
    .filter((call) =>
      [
        "inspect",
        "extractRpu",
        "extractNormalizedRpu",
        "rpuSequenceHash",
        "rpuSummary",
        "rpuFrameInfo",
        "timestamps",
        "packetHashes",
        "frameHashes",
      ].includes(call.method),
    )
    .map((call) => call.method);
  assert.deepEqual(sequence, [
    "inspect",
    "inspect",
    "extractRpu",
    "rpuSummary",
    "rpuFrameInfo",
    "rpuFrameInfo",
    "extractRpu",
    "rpuSummary",
    "rpuFrameInfo",
    "rpuFrameInfo",
    "extractNormalizedRpu",
    "rpuSequenceHash",
    "rpuSequenceHash",
    "timestamps",
    "timestamps",
    "packetHashes",
    "packetHashes",
    "frameHashes",
    "frameHashes",
  ]);
  const frameChecks = env.calls
    .filter((call) => call.method === "rpuFrameInfo")
    .map((call) => call.args[1]);
  assert.deepEqual(frameChecks, [0, FRAME_COUNT - 1, 0, FRAME_COUNT - 1]);
  const extracted = env.calls.filter((call) => call.method === "extractRpu").map((call) => call.args[1]);
  assert.deepEqual(extracted, [
    join(workDir, "dv-verify-source.rpu"),
    join(workDir, "dv-verify-candidate.rpu"),
  ]);
  assert.equal(env.removed.length, 9);
  assert.ok(env.removed.every((path) => path.startsWith(workDir)));
  assert.ok(env.removed.includes(join(workDir, "dv-verify-source.rpu")));
  assert.ok(env.removed.includes(join(workDir, "dv-verify-source-expected.rpu")));
  assert.ok(env.removed.includes(join(workDir, "dv-verify-candidate.rpu")));
  assert.ok(!env.removed.includes(source) && !env.removed.includes(candidate));
});

test("path, workDir and hash validation fail closed before tools or media access", async () => {
  const cases: {
    name: string;
    invoke: (env: Env) => Promise<unknown>;
    mutate?: (env: Env) => void;
    issue: RegExp;
  }[] = [
    {
      name: "relative source",
      invoke: (env) => verifyDv("relative-source.mkv", candidate, workDir, env.tools, env.fs),
      issue: /absolute/,
    },
    {
      name: "relative candidate",
      invoke: (env) => verifyDv(source, "relative.mkv", workDir, env.tools, env.fs),
      issue: /absolute/,
    },
    {
      name: "relative workDir",
      invoke: (env) => verifyDv(source, candidate, "relative-work", env.tools, env.fs),
      issue: /absolute/,
    },
    {
      name: "same path",
      invoke: (env) => verifyDv(source, source, workDir, env.tools, env.fs),
      issue: /must differ/,
    },
    {
      name: "missing source",
      invoke: (env) => verifyDv(join(root, "missing.mkv"), candidate, workDir, env.tools, env.fs),
      issue: /source: missing/,
    },
    {
      name: "missing candidate",
      invoke: (env) => verifyDv(source, join(root, "missing.mkv"), workDir, env.tools, env.fs),
      issue: /candidate: missing/,
    },
    {
      name: "nonempty workDir",
      invoke: (env) => run(env),
      mutate: (env) => {
        env.workDirEmpty = false;
      },
      issue: /workDir: must be an existing empty directory/,
    },
    {
      name: "source hash failure",
      invoke: (env) => run(env),
      mutate: (env) => {
        env.hashFail.add(source);
      },
      issue: /source: hash failed/,
    },
    {
      name: "candidate hash malformed",
      invoke: (env) => run(env),
      mutate: (env) => {
        env.hashes.set(candidate, "not-a-hash");
      },
      issue: /candidate: invalid SHA-256/,
    },
    {
      name: "identical hashes",
      invoke: (env) => run(env),
      mutate: (env) => {
        env.hashes.set(candidate, SOURCE_HASH);
      },
      issue: /identical/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate?.(env);
    const result = (await item.invoke(env)) as { verified: boolean; issues: string[] };
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
    assert.ok(
      !env.calls.some((call) =>
        ["inspect", "extractRpu", "frameHashes", "packetHashes"].includes(call.method),
      ),
      item.name,
    );
  }
});

test("profile, layer, HDR10, probe, track, chapter and duration conflicts fail closed", async () => {
  const cases: { name: string; mutate: (env: Env) => void; issue: RegExp }[] = [
    {
      name: "source wrong profile",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.dvProfile = 8;
      },
      issue: /not Dolby Vision Profile 7/,
    },
    {
      name: "source missing EL",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.elPresent = false;
      },
      issue: /Profile 7 enhancement layer/,
    },
    {
      name: "candidate wrong profile",
      mutate: (env) => {
        env.candidateInspection.ffprobe.video.dvProfile = 7;
      },
      issue: /not Dolby Vision Profile 8.1/,
    },
    {
      name: "candidate wrong compatibility",
      mutate: (env) => {
        env.candidateInspection.ffprobe.video.dvBlCompatId = 4;
      },
      issue: /not Dolby Vision Profile 8.1/,
    },
    {
      name: "candidate EL present",
      mutate: (env) => {
        env.candidateInspection.ffprobe.video.elPresent = true;
      },
      issue: /enhancement layer/,
    },
    {
      name: "candidate EL unknown",
      mutate: (env) => {
        env.candidateInspection.ffprobe.video.elPresent = undefined;
      },
      issue: /profile or layer evidence is missing/,
    },
    {
      name: "RPU presence missing",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.rpuPresent = false;
      },
      issue: /RPU presence/,
    },
    {
      name: "base layer presence missing",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.blPresent = undefined;
      },
      issue: /profile or layer evidence is missing/,
    },
    {
      name: "MediaInfo source conflict",
      mutate: (env) => {
        env.sourceInspection.mediainfo.video.dvProfile = 8;
      },
      issue: /MediaInfo Dolby Vision Profile 7 evidence conflicts/,
    },
    {
      name: "MediaInfo candidate compatibility missing",
      mutate: (env) => {
        env.candidateInspection.mediainfo.video.dvBlCompatId = undefined;
      },
      issue: /MediaInfo Dolby Vision Profile 8.1 evidence conflicts/,
    },
    {
      name: "mkvmerge DV conflict",
      mutate: (env) => {
        env.sourceInspection.mkvmerge.video.dvProfile = 8;
      },
      issue: /Dolby Vision probe disagreement/,
    },
    {
      name: "wrong transfer function",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.colorTransfer = "bt709";
      },
      issue: /HDR10 base colour metadata/,
    },
    {
      name: "MediaInfo transfer conflict",
      mutate: (env) => {
        env.candidateInspection.mediainfo.video.colorTransfer = "bt709";
      },
      issue: /HDR10 base colour metadata/,
    },
    {
      name: "mkvmerge colour conflict",
      mutate: (env) => {
        env.sourceInspection.mkvmerge.video.colorPrimaries = "bt709";
      },
      issue: /colour or bit depth probe disagreement/,
    },
    {
      name: "8-bit base",
      mutate: (env) => {
        env.sourceInspection.ffprobe.video.bitDepth = 8;
      },
      issue: /bit depth/,
    },
    {
      name: "dimension probe disagreement",
      mutate: (env) => {
        env.candidateInspection.mkvmerge.video.width = 1920;
      },
      issue: /video dimension probes disagree/,
    },
    {
      name: "duration probe disagreement",
      mutate: (env) => {
        env.sourceInspection.mediainfo.durationNs += 100_000_000;
      },
      issue: /duration probes disagree/,
    },
    {
      name: "source candidate duration mismatch",
      mutate: (env) => {
        env.sourceInspection.ffprobe.durationNs += 5_000_000;
        env.sourceInspection.mediainfo.durationNs += 5_000_000;
        env.sourceInspection.mkvmerge.durationNs += 5_000_000;
      },
      issue: /duration: source\/candidate ffprobe differs/,
    },
    {
      name: "audio track count disagreement",
      mutate: (env) => {
        env.candidateInspection.mediainfo.audio.push({ ...env.candidateInspection.mediainfo.audio[0] });
      },
      issue: /track count probes disagree/,
    },
    {
      name: "audio flag probe disagreement",
      mutate: (env) => {
        env.candidateInspection.mkvmerge.tracks[1].forced = true;
      },
      issue: /audio track flag probes disagree|audio: track 1 metadata differs/,
    },
    {
      name: "audio title differs",
      mutate: (env) => {
        env.candidateInspection.ffprobe.audio[0].title = "Other";
      },
      issue: /audio: track 1 metadata differs/,
    },
    {
      name: "subtitle language differs",
      mutate: (env) => {
        env.candidateInspection.mkvmerge.tracks[2].language = "eng";
      },
      issue: /subtitles: track 1 metadata differs/,
    },
    {
      name: "chapter count disagreement",
      mutate: (env) => {
        env.sourceInspection.mkvmerge.chapters = 1;
      },
      issue: /chapter count probes disagree/,
    },
    {
      name: "chapter content differs",
      mutate: (env) => {
        env.candidateInspection.ffprobe.chapters[1].startNs += 1;
      },
      issue: /chapters: differ between source and candidate/,
    },
    {
      name: "default duration differs",
      mutate: (env) => {
        env.candidateInspection.mkvmerge.video.defaultDurationNs =
          (env.candidateInspection.mkvmerge.video.defaultDurationNs ?? 0) + 1;
      },
      issue: /default frame duration differs/,
    },
    {
      name: "malformed inspection",
      mutate: (env) => {
        env.sourceInspection = {} as Inspection;
      },
      issue: /inspection evidence is malformed/,
    },
    {
      name: "source inspection failure",
      mutate: (env) => {
        env.inspectFail.add(source);
      },
      issue: /source: inspection failed/,
    },
    {
      name: "candidate inspection failure",
      mutate: (env) => {
        env.inspectFail.add(candidate);
      },
      issue: /candidate: inspection failed/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
  }
});

test("RPU extraction, summary, profile, enhancement evidence, count and CM conflicts fail closed", async () => {
  const cases: { name: string; mutate: (env: Env) => void; issue: RegExp }[] = [
    {
      name: "source extraction failure",
      mutate: (env) => {
        env.extractFail.add("source");
      },
      issue: /rpu: source extraction failed/,
    },
    {
      name: "candidate extraction failure",
      mutate: (env) => {
        env.extractFail.add("candidate");
      },
      issue: /rpu: candidate extraction failed/,
    },
    {
      name: "source summary failure",
      mutate: (env) => {
        env.summaryFail.add("source");
      },
      issue: /rpu: source summary failed/,
    },
    {
      name: "summary zero frames",
      mutate: (env) => {
        env.summaryValue = () => ({ frames: 0, validFrames: 0, dmVersion: "2 (CM v4.0)" });
      },
      issue: /rpu: source summary evidence is malformed/,
    },
    {
      name: "summary valid count mismatch",
      mutate: (env) => {
        env.summaryValue = () => ({
          frames: FRAME_COUNT,
          validFrames: FRAME_COUNT - 1,
          dmVersion: "2 (CM v4.0)",
        });
      },
      issue: /rpu: source summary evidence is malformed/,
    },
    {
      name: "summary missing DM version",
      mutate: (env) => {
        env.summaryValue = () => ({
          frames: FRAME_COUNT,
          validFrames: FRAME_COUNT,
          dmVersion: "",
        });
      },
      issue: /summary evidence is malformed/,
    },
    {
      name: "source frame info failure",
      mutate: (env) => {
        env.frameInfoFail.add("source");
      },
      issue: /rpu: source frame evidence failed/,
    },
    {
      name: "frame info malformed",
      mutate: (env) => {
        env.frameInfoValue = () => ({ doviProfile: 0, elType: "MEL" });
      },
      issue: /rpu: source frame evidence is malformed/,
    },
    {
      name: "source RPU profile mismatch",
      mutate: (env) => {
        env.frameInfoValue = (label) => ({
          doviProfile: 8,
          elType: label === "source" ? "FEL" : "NONE",
        });
      },
      issue: /rpu: source RPU profile mismatch/,
    },
    {
      name: "candidate RPU profile mismatch",
      mutate: (env) => {
        env.frameInfoValue = (label) => ({
          doviProfile: 7,
          elType: label === "source" ? "FEL" : "NONE",
        });
      },
      issue: /rpu: candidate RPU profile mismatch/,
    },
    {
      name: "source RPU explicitly has no EL",
      mutate: (env) => {
        env.frameInfoValue = (label) => ({
          doviProfile: label === "source" ? 7 : 8,
          elType: "NONE",
        });
      },
      issue: /source enhancement layer evidence is absent/,
    },
    {
      name: "candidate RPU has EL evidence",
      mutate: (env) => {
        env.frameInfoValue = (label) => ({
          doviProfile: label === "source" ? 7 : 8,
          elType: label === "source" ? "FEL" : "FEL",
        });
      },
      issue: /candidate enhancement layer evidence is present/,
    },
    {
      name: "source candidate RPU frame counts differ",
      mutate: (env) => {
        env.summaryValue = (label) => ({
          frames: label === "source" ? FRAME_COUNT : FRAME_COUNT - 1,
          validFrames: label === "source" ? FRAME_COUNT : FRAME_COUNT - 1,
          dmVersion: "2 (CM v4.0)",
        });
      },
      issue: /rpu: source and candidate frame counts differ/,
    },
    {
      name: "CM version differs",
      mutate: (env) => {
        env.summaryValue = (label) => ({
          frames: FRAME_COUNT,
          validFrames: FRAME_COUNT,
          dmVersion: label === "source" ? "1 (CM v2.9)" : "2 (CM v4.0)",
        });
      },
      issue: /rpu: CM version differs/,
    },
    {
      name: "RPU count does not align with video frames",
      mutate: (env) => {
        env.summaryValue = () => ({
          frames: FRAME_COUNT - 1,
          validFrames: FRAME_COUNT - 1,
          dmVersion: "2 (CM v4.0)",
        });
      },
      issue: /rpu: RPU count does not align with video frame count/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
    assert.ok(
      env.removed.every((path) => path.startsWith(workDir)),
      item.name,
    );
  }
});

test("full ordered mode-2 RPU sequence comparison rejects swapped interior RPUs with identical endpoints and counts", async () => {
  const env = makeEnv();
  // Endpoint profiles, frame count, valid RPU count and CM version all agree,
  // but the complete ordered RPU sequence hash differs for a swapped interior frame.
  env.rpuHashValue = (label) => ({
    bytes: 2048,
    sha256: label === "expected" ? "a".repeat(64) : "b".repeat(64),
  });
  const result = await run(env);
  assert.equal(result.verified, false);
  assert.match(result.issues.join(" | "), /rpu: ordered RPU sequence differs/);
  const normalized = env.calls.find((call) => call.method === "extractNormalizedRpu");
  assert.deepEqual(normalized?.args, [source, join(workDir, "dv-verify-source-expected.rpu")]);
  const hashed = env.calls
    .filter((call) => call.method === "rpuSequenceHash")
    .map((call) => call.args[0]);
  assert.deepEqual(hashed, [
    join(workDir, "dv-verify-source-expected.rpu"),
    join(workDir, "dv-verify-candidate.rpu"),
  ]);
  assert.ok(env.removed.includes(join(workDir, "dv-verify-source-expected.rpu")));
  assert.ok(env.removed.every((path) => path.startsWith(workDir)));
  assert.ok(!env.calls.some((call) => call.method === "frameHashes"));
});

test("missing, failed or malformed expected RPU sequence evidence fails closed", async () => {
  const cases: { name: string; mutate: (env: Env) => void; issue: RegExp }[] = [
    {
      name: "mode-2 normalized extraction unavailable",
      mutate: (env) => {
        env.normalizedFail.add("source");
      },
      issue: /rpu: source mode-2 normalized extraction failed/,
    },
    {
      name: "expected sequence hash unavailable",
      mutate: (env) => {
        env.rpuHashFail.add("expected");
      },
      issue: /rpu: expected sequence hash failed/,
    },
    {
      name: "candidate sequence hash unavailable",
      mutate: (env) => {
        env.rpuHashFail.add("candidate");
      },
      issue: /rpu: candidate sequence hash failed/,
    },
    {
      name: "expected sequence empty",
      mutate: (env) => {
        env.rpuHashValue = (label) => ({
          bytes: label === "expected" ? 0 : 1024,
          sha256: "1".repeat(64),
        });
      },
      issue: /rpu: expected sequence hash evidence is malformed/,
    },
    {
      name: "candidate sequence hash malformed",
      mutate: (env) => {
        env.rpuHashValue = (label) => ({
          bytes: 1024,
          sha256: label === "candidate" ? "nothex" : "1".repeat(64),
        });
      },
      issue: /rpu: candidate sequence hash evidence is malformed/,
    },
    {
      name: "same bytes different ordered hash",
      mutate: (env) => {
        env.rpuHashValue = (label) => ({
          bytes: 2048,
          sha256: label === "expected" ? "a".repeat(64) : "b".repeat(64),
        });
      },
      issue: /rpu: ordered RPU sequence differs/,
    },
    {
      name: "same hash different sequence length",
      mutate: (env) => {
        env.rpuHashValue = (label) => ({
          bytes: label === "expected" ? 2048 : 2047,
          sha256: "1".repeat(64),
        });
      },
      issue: /rpu: ordered RPU sequence differs/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
    assert.ok(env.removed.includes(join(workDir, "dv-verify-source-expected.rpu")), item.name);
    assert.ok(
      env.removed.every((path) => path.startsWith(workDir)),
      item.name,
    );
    assert.ok(!env.calls.some((call) => call.method === "frameHashes"), item.name);
  }
});

test("timestamp extraction, ordering, first/last and source/candidate timing conflicts fail closed", async () => {
  const cases: {
    name: string;
    mutate: (env: Env) => void;
    issue: RegExp;
    skipFrameHash?: boolean;
  }[] = [
    {
      name: "source timestamp failure",
      mutate: (env) => {
        env.timestampsFail.add("source");
      },
      issue: /timestamps: source extraction failed/,
    },
    {
      name: "incomplete timestamp arrays",
      mutate: (env) => {
        env.timestampsValue = (_label, _file, specs) =>
          specs
            .slice(0, -1)
            .map((spec) => (spec.id === 0 ? [...VIDEO_TIMESTAMPS] : [...AUDIO_TIMESTAMPS]));
      },
      issue: /timestamps: source evidence is incomplete/,
    },
    {
      name: "malformed timestamp value",
      mutate: (env) => {
        env.timestampsValue = (_label, _file, specs) =>
          specs.map((spec) => (spec.id === 0 ? [0, Number.NaN, 2, 3] : [0, 1]));
      },
      issue: /contains invalid timestamps/,
    },
    {
      name: "duplicate or out-of-order video timestamp",
      mutate: (env) => {
        env.timestampsValue = (_label, _file, specs) =>
          specs.map((spec) => (spec.id === 0 ? [0, 0, 83_416_666, 125_125_000] : [0, 1]));
      },
      issue: /video:0 ordering is invalid/,
    },
    {
      name: "out-of-order audio timestamp",
      mutate: (env) => {
        env.timestampsValue = (_label, _file, specs) =>
          specs.map((spec) => {
            if (spec.id === 0) return [...VIDEO_TIMESTAMPS];
            if (spec.id === 1) return [0, 22_000_000, 21_000_000];
            return [...SUBTITLE_TIMESTAMPS];
          });
      },
      issue: /audio:0 ordering is invalid/,
    },
    {
      name: "empty video timestamp list",
      mutate: (env) => {
        env.timestampsValue = (_label, _file, specs) =>
          specs.map((spec) => (spec.id === 0 ? [] : [0, 1]));
      },
      issue: /video:0 list is missing or malformed/,
    },
    {
      name: "video timing differs",
      mutate: (env) => {
        env.timestampsValue = (label, _file, specs) =>
          specs.map((spec) => {
            if (spec.id === 0)
              return label === "source"
                ? [...VIDEO_TIMESTAMPS]
                : [0, 41_708_334, 83_416_666, 125_125_000];
            if (spec.id === 1) return [...AUDIO_TIMESTAMPS];
            return [...SUBTITLE_TIMESTAMPS];
          });
      },
      issue: /timestamps: video video:0 differs/,
    },
    {
      name: "audio timing differs",
      mutate: (env) => {
        env.timestampsValue = (label, _file, specs) =>
          specs.map((spec) => {
            if (spec.id === 0) return [...VIDEO_TIMESTAMPS];
            if (spec.id === 1)
              return label === "source" ? [...AUDIO_TIMESTAMPS] : [0, 21_333_334, 42_666_666];
            return [...SUBTITLE_TIMESTAMPS];
          });
      },
      issue: /timestamps: audio audio:0 differs/,
    },
    {
      name: "subtitle timing differs",
      mutate: (env) => {
        env.timestampsValue = (label, _file, specs) =>
          specs.map((spec) => {
            if (spec.id === 0) return [...VIDEO_TIMESTAMPS];
            if (spec.id === 1) return [...AUDIO_TIMESTAMPS];
            return label === "source" ? [...SUBTITLE_TIMESTAMPS] : [100_000_001, 500_000_000];
          });
      },
      issue: /timestamps: subtitles subtitle:0 differs/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
    assert.ok(
      !env.calls.some((call) => call.method === "frameHashes"),
      `${item.name} must fail before expensive frame decoding`,
    );
  }
});

test("copied audio and subtitle packet integrity failures fail closed", async () => {
  const cases: { name: string; mutate: (env: Env) => void; issue: RegExp }[] = [
    {
      name: "packet hash tool failure",
      mutate: (env) => {
        env.packetFail.add("source");
      },
      issue: /copied track packet hash extraction failed/,
    },
    {
      name: "incomplete packet hash evidence",
      mutate: (env) => {
        env.packetValue = () => ["c".repeat(64)];
      },
      issue: /copied track packet hash evidence is incomplete/,
    },
    {
      name: "malformed packet hash",
      mutate: (env) => {
        env.packetValue = () => ["short", "d".repeat(64)];
      },
      issue: /copied track packet hash evidence is malformed/,
    },
    {
      name: "audio packet content differs",
      mutate: (env) => {
        env.packetValue = (label) => [
          label === "source" ? "c".repeat(64) : "e".repeat(64),
          "d".repeat(64),
        ];
      },
      issue: /audio: copied audio track 1 packet hash differs/,
    },
    {
      name: "subtitle packet content differs",
      mutate: (env) => {
        env.packetValue = (label) => [
          "c".repeat(64),
          label === "source" ? "d".repeat(64) : "f".repeat(64),
        ];
      },
      issue: /subtitles: copied subtitle track 1 packet hash differs/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
  }
});

test("decoded HDR10 base frame equality and alignment failures fail closed", async () => {
  const cases: { name: string; mutate: (env: Env) => void; issue: RegExp }[] = [
    {
      name: "source decoded frame hash failure",
      mutate: (env) => {
        env.framesFail.add("source");
      },
      issue: /base layer: source decoded frame hash extraction failed/,
    },
    {
      name: "candidate decoded frame hash malformed",
      mutate: (env) => {
        env.framesValue = (label) =>
          label === "source"
            ? {
                count: FRAME_COUNT,
                digest: "e".repeat(64),
                firstHash: "f".repeat(64),
                lastHash: "0".repeat(64),
              }
            : {
                count: FRAME_COUNT,
                digest: "nothex",
                firstHash: "f".repeat(64),
                lastHash: "0".repeat(64),
              };
      },
      issue: /base layer: candidate decoded frame hash evidence is malformed/,
    },
    {
      name: "decoded frame digest differs",
      mutate: (env) => {
        env.framesValue = (label) => ({
          count: FRAME_COUNT,
          digest: label === "source" ? "e".repeat(64) : "1".repeat(64),
          firstHash: "f".repeat(64),
          lastHash: "0".repeat(64),
        });
      },
      issue: /decoded HDR10 frame hashes differ/,
    },
    {
      name: "decoded first frame differs",
      mutate: (env) => {
        env.framesValue = (label) => ({
          count: FRAME_COUNT,
          digest: "e".repeat(64),
          firstHash: label === "source" ? "f".repeat(64) : "2".repeat(64),
          lastHash: "0".repeat(64),
        });
      },
      issue: /decoded HDR10 frame hashes differ/,
    },
    {
      name: "decoded frame count differs",
      mutate: (env) => {
        env.framesValue = (label) =>
          label === "source"
            ? {
                count: FRAME_COUNT,
                digest: "e".repeat(64),
                firstHash: "f".repeat(64),
                lastHash: "0".repeat(64),
              }
            : {
                count: FRAME_COUNT - 1,
                digest: "e".repeat(64),
                firstHash: "f".repeat(64),
                lastHash: "0".repeat(64),
              };
      },
      issue: /decoded frame count differs between source and candidate/,
    },
    {
      name: "decoded frame count does not align with timestamps and RPU",
      mutate: (env) => {
        env.framesValue = () => ({
          count: FRAME_COUNT - 1,
          digest: "e".repeat(64),
          firstHash: "f".repeat(64),
          lastHash: "0".repeat(64),
        });
      },
      issue: /decoded frame count does not align with timestamps and RPU count/,
    },
  ];
  for (const item of cases) {
    const env = makeEnv();
    item.mutate(env);
    const result = await run(env);
    assert.equal(result.verified, false, item.name);
    assert.match(result.issues.join(" | "), item.issue, item.name);
  }
});
