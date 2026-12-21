import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import {
  convertDv,
  inspectDv,
  type DvInspection,
  type DvIo,
  type DvToolName,
} from "../packages/core/dv-engine";

const SOURCE = "D:\\MediaManager\\Downloads\\Complete\\sample.mkv";
const WORK = "D:\\MediaManager\\Processing\\dv-tests\\work";

type Entry = { kind: "file" | "dir" | "symlink"; content: Buffer };

type Fixture = {
  sourceContent: Buffer;
  convertedContent: Buffer;
  outputContent: Buffer;
  sourceProbe: Record<string, unknown>;
  outputProbe: Record<string, unknown>;
  sourceMkv: Record<string, unknown>;
  outputMkv?: Record<string, unknown>;
  transformOutputMkv?: (mkv: Record<string, unknown>, io: MemoryIo) => Record<string, unknown>;
  sourceRpu: unknown;
  outputRpu: unknown;
  sourceRpuText?: string;
  outputRpuText?: string;
  sourceSummary: string;
  outputSummary: string;
  availableBytes: number;
  failError?: string;
  sourceTimestamps: Record<number, string>;
  outputTimestamps: Record<number, string>;
  chaptersXml: string;
  outputChaptersXml: string;
  versions: Record<DvToolName, string>;
  fail?: (tool: DvToolName, args: string[], io: MemoryIo) => boolean;
  onConvert?: (args: string[], io: MemoryIo) => void;
  onMux?: (args: string[], output: string, io: MemoryIo) => Promise<void> | void;
};

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const VIDEO_TS = "# timestamp format v2\n0\n41.666\n83.333\n";
const AUDIO_TS = "# timestamp format v2\n0\n21.333\n42.666\n";
const SUB_TS = "# timestamp format v2\n1000\n5000\n";
const CHAPTERS_XML =
  '<?xml version="1.0"?><Chapters><EditionEntry><ChapterAtom><ChapterTimeStart>00:00:00.000000000</ChapterTimeStart><ChapterTimeEnd>00:00:10.000000000</ChapterTimeEnd><ChapterDisplay><ChapterString>Opening</ChapterString><ChapterLanguage>eng</ChapterLanguage></ChapterDisplay></ChapterAtom><ChapterAtom><ChapterTimeStart>00:00:10.000000000</ChapterTimeStart><ChapterTimeEnd>00:02:03.456000000</ChapterTimeEnd><ChapterDisplay><ChapterString>Ending</ChapterString><ChapterLanguage>eng</ChapterLanguage></ChapterDisplay></ChapterAtom></EditionEntry></Chapters>';

const VIDEO_PROPS = {
  language: "eng",
  language_ietf: "en",
  track_name: "Main Video",
  default_track: true,
  forced_track: false,
  enabled_track: true,
  flag_original: true,
  uid: 100,
};

function makeMkv(overrides: Record<string, unknown> = {}) {
  return {
    container: { recognized: true, supported: true, type: "Matroska" },
    errors: [],
    identification_format_version: 20,
    tracks: [
      { id: 0, type: "video", codec: "hevc", properties: { ...VIDEO_PROPS } },
      {
        id: 1,
        type: "audio",
        codec: "truehd",
        properties: {
          language: "eng",
          language_ietf: "en",
          track_name: "Atmos",
          default_track: false,
          forced_track: false,
          enabled_track: true,
          uid: 200,
        },
      },
      {
        id: 2,
        type: "subtitles",
        codec: "subrip",
        properties: {
          language: "spa",
          language_ietf: "es",
          track_name: "Español Latino",
          default_track: false,
          forced_track: true,
          enabled_track: true,
          uid: 300,
        },
      },
    ],
    attachments: [
      {
        id: 0,
        file_name: "font.ttf",
        content_type: "font/ttf",
        size: 123,
        description: "Font",
        uid: 400,
      },
    ],
    chapters: 2,
    global_tags: { TAG: [{ Simple: "Source" }] },
    track_tags: { "1": [{ Simple: "AudioTag" }] },
    ...overrides,
  };
}

function dvSide(dv: { profile?: number; compat?: number; rpu?: number; el?: number; bl?: number }) {
  const side: Record<string, unknown> = {
    side_data_type: "DOVI configuration record",
  };
  if (dv.profile !== undefined) side.dv_profile = dv.profile;
  if (dv.compat !== undefined) side.dv_bl_signal_compatibility_id = dv.compat;
  if (dv.rpu !== undefined) side.rpu_present_flag = dv.rpu;
  if (dv.el !== undefined) side.el_present_flag = dv.el;
  if (dv.bl !== undefined) side.bl_present_flag = dv.bl;
  return side;
}

function makeProbe(dv?: Parameters<typeof dvSide>[0], videoExtras: Record<string, unknown> = {}) {
  return {
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "hevc",
        profile: "Main 10",
        width: 3840,
        height: 2160,
        color_transfer: "smpte2084",
        nb_frames: "3",
        disposition: { attached_pic: 0 },
        side_data_list: dv ? [dvSide(dv)] : [],
        ...videoExtras,
      },
      { index: 1, codec_type: "audio", codec_name: "truehd", profile: "Dolby TrueHD + Atmos" },
      {
        index: 2,
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { language: "spa", title: "Español Latino" },
      },
    ],
    format: { duration: "123.456", format_name: "matroska,webm" },
  };
}

type CmKind = "29" | "40" | "both" | "none";

function cmMetadata(kind: CmKind) {
  return {
    compressed: false,
    cmv29_metadata:
      kind === "29" || kind === "both"
        ? { num_ext_blocks: 1, ext_metadata_blocks: [{ Level1: {} }] }
        : null,
    cmv40_metadata:
      kind === "40" || kind === "both"
        ? { num_ext_blocks: 1, ext_metadata_blocks: [{ Level8: {} }] }
        : null,
  };
}

function rpus(count: number, profile: number, elType?: string | null, cm: CmKind = "29") {
  return Array.from({ length: count }, () =>
    elType === undefined
      ? { dovi_profile: profile, vdr_dm_data: cmMetadata(cm) }
      : { dovi_profile: profile, el_type: elType, vdr_dm_data: cmMetadata(cm) },
  );
}

function summary(count: number, c29 = count, c40 = 0) {
  return [
    "Parsing RPU file...",
    `Number of valid RPUs parsed: ${count}`,
    "Summary:",
    `  Frames: ${count}`,
    c40 > 0 && c29 > 0
      ? "  DM version: 1 + 2 (CM 2.9 and 4.0)"
      : c40 > 0
        ? "  DM version: 2 (CM v4.0)"
        : "  DM version: 1 (CM v2.9)",
    `    v2.9 count: ${c29}`,
    `    v4.0 count: ${c40}`,
    "  Scene/shot count: 1",
    "  RPU content light level (L1): MaxCLL: 1000 nits, MaxFALL: 400 nits",
  ].join("\n");
}

function defaults(): Fixture {
  return {
    sourceContent: Buffer.from("synthetic-source-media"),
    convertedContent: Buffer.from("synthetic-converted-hevc"),
    outputContent: Buffer.from("synthetic-output-mkv"),
    sourceProbe: makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 }),
    outputProbe: makeProbe({ profile: 8, compat: 1, rpu: 1, el: 0, bl: 1 }),
    sourceMkv: makeMkv(),
    sourceRpu: rpus(3, 7, "MEL"),
    outputRpu: rpus(3, 8, null),
    sourceSummary: summary(3),
    outputSummary: summary(3),
    availableBytes: 64 * 1024 ** 3,
    sourceTimestamps: { 0: VIDEO_TS, 1: AUDIO_TS, 2: SUB_TS },
    outputTimestamps: { 0: VIDEO_TS, 1: AUDIO_TS, 2: SUB_TS },
    chaptersXml: CHAPTERS_XML,
    outputChaptersXml: CHAPTERS_XML,
    versions: {
      ffprobe: "ffprobe version 8.1.3-Jellyfin Copyright (c) 2007-2026 the FFmpeg developers\n",
      dovi_tool: "dovi_tool 2.3.4\n",
      mkvextract: "mkvextract v104.0 ('Chimera') 64-bit\n",
      mkvmerge: "mkvmerge v104.0 ('Chimera') 64-bit\n",
    },
  };
}

class MemoryIo implements DvIo {
  entries = new Map<string, Entry>();
  calls: { tool: DvToolName; args: string[] }[] = [];
  events: string[] = [];
  availableBytes = 64 * 1024 ** 3;
  chunkPattern: number[] = [];
  readFileCalls: string[] = [];
  streamFileCalls: string[] = [];
  freeBytesCalls: string[] = [];
  handler: (
    tool: DvToolName,
    args: string[],
    io: MemoryIo,
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(
    handler: (
      tool: DvToolName,
      args: string[],
      io: MemoryIo,
    ) => Promise<{ stdout: string; stderr: string }>,
  ) {
    this.handler = handler;
  }

  key(path: string) {
    return win32.resolve(path).toLowerCase();
  }

  putFile(path: string, content: string | Buffer) {
    this.entries.set(this.key(path), {
      kind: "file",
      content: Buffer.isBuffer(content) ? content : Buffer.from(content),
    });
  }

  createFile(path: string, content: string | Buffer) {
    const key = this.key(path);
    if (this.entries.has(key)) throw new Error(`mock overwrite refused: ${path}`);
    this.putFile(path, content);
  }

  putDir(path: string) {
    this.entries.set(this.key(path), { kind: "dir", content: Buffer.alloc(0) });
  }

  putSymlink(path: string) {
    this.entries.set(this.key(path), { kind: "symlink", content: Buffer.alloc(0) });
  }

  private fileEntry(path: string) {
    const entry = this.entries.get(this.key(path));
    if (!entry) throw new Error(`ENOENT: ${path}`);
    return entry;
  }

  async lstat(path: string) {
    const entry = this.entries.get(this.key(path));
    if (!entry) return null;
    return {
      isFile: entry.kind === "file",
      isDirectory: entry.kind === "dir",
      isSymbolicLink: entry.kind === "symlink",
      size: entry.kind === "file" ? entry.content.length : 0,
    };
  }

  async realpath(path: string) {
    return win32.resolve(path);
  }

  async readdir(path: string) {
    const dirKey = this.key(path);
    const entry = this.entries.get(dirKey);
    if (entry?.kind !== "dir") throw new Error(`ENOENT: ${path}`);
    const names: string[] = [];
    for (const key of this.entries.keys()) {
      if (key === dirKey) continue;
      const rel = win32.relative(dirKey, key);
      if (rel && !rel.startsWith("..") && !rel.includes("\\")) names.push(win32.basename(key));
    }
    return names;
  }

  async readFile(path: string) {
    this.readFileCalls.push(path);
    return this.fileEntry(path).content.toString("utf8");
  }

  async *streamFile(path: string) {
    this.streamFileCalls.push(path);
    const text = this.fileEntry(path).content.toString("utf8");
    if (!this.chunkPattern.length) {
      yield text;
      return;
    }
    let offset = 0;
    let index = 0;
    while (offset < text.length) {
      const size = Math.max(1, this.chunkPattern[index % this.chunkPattern.length]);
      yield text.slice(offset, offset + size);
      offset += size;
      index++;
    }
  }

  async freeBytes(path: string) {
    this.freeBytesCalls.push(path);
    return this.availableBytes;
  }

  async unlink(path: string) {
    const key = this.key(path);
    if (!this.entries.has(key)) return;
    this.entries.delete(key);
    this.events.push(`unlink:${path}`);
  }

  async hashFile(path: string) {
    return sha256(this.fileEntry(path).content);
  }

  async run(tool: DvToolName, args: string[]) {
    this.calls.push({ tool, args: [...args] });
    this.events.push(`run:${tool}:${args.join(" ")}`);
    return this.handler(tool, args, this);
  }

  filesUnder(path: string) {
    const key = this.key(path);
    return [...this.entries.keys()].filter((entry) => {
      const rel = win32.relative(key, entry);
      return rel && !rel.startsWith("..");
    });
  }
}

function specPath(spec: string) {
  const index = spec.indexOf(":");
  return { id: Number(spec.slice(0, index)), path: spec.slice(index + 1) };
}

function isOutputMedia(path: string) {
  return win32.basename(path).startsWith("candidate-");
}

function setup(overrides: Partial<Fixture> = {}) {
  const fixture = { ...defaults(), ...overrides };
  const sourceHash = sha256(fixture.sourceContent);
  const io = new MemoryIo(async (tool, args, current) => {
    if (fixture.fail?.(tool, args, current))
      throw new Error(fixture.failError ?? `mock ${tool} failure`);
    if (args.includes("--version") || args.includes("-version")) {
      if (tool === "ffprobe") return { stdout: fixture.versions.ffprobe, stderr: "" };
      if (tool === "dovi_tool") return { stdout: fixture.versions.dovi_tool, stderr: "" };
      if (tool === "mkvextract") return { stdout: fixture.versions.mkvextract, stderr: "" };
      if (tool === "mkvmerge") return { stdout: fixture.versions.mkvmerge, stderr: "" };
    }
    if (tool === "ffprobe") {
      const file = args[args.length - 1];
      return {
        stdout: JSON.stringify(isOutputMedia(file) ? fixture.outputProbe : fixture.sourceProbe),
        stderr: "",
      };
    }
    if (tool === "mkvmerge" && args[0] === "-J") {
      const file = args[1];
      if (isOutputMedia(file)) {
        const base =
          fixture.outputMkv ??
          (JSON.parse(JSON.stringify(fixture.sourceMkv)) as Record<string, unknown>);
        const transformed = fixture.transformOutputMkv?.(base, current) ?? base;
        return { stdout: JSON.stringify(transformed), stderr: "" };
      }
      return { stdout: JSON.stringify(fixture.sourceMkv), stderr: "" };
    }
    if (tool === "mkvextract") {
      const file = args[0];
      const output = isOutputMedia(file);
      if (args[1] === "tracks") {
        const spec = specPath(args[2]);
        current.createFile(spec.path, output ? "raw-output-hevc" : "raw-source-hevc");
        return { stdout: "", stderr: "" };
      }
      if (args[1] === "timestamps_v2") {
        for (const raw of args.slice(2)) {
          const spec = specPath(raw);
          const table = output ? fixture.outputTimestamps : fixture.sourceTimestamps;
          const text = table[spec.id];
          if (text === undefined) throw new Error(`missing mock timestamps for track ${spec.id}`);
          current.createFile(spec.path, text);
        }
        return { stdout: "", stderr: "" };
      }
      if (args[1] === "chapters") {
        current.createFile(args[2], output ? fixture.outputChaptersXml : fixture.chaptersXml);
        return { stdout: "", stderr: "" };
      }
    }
    if (tool === "dovi_tool") {
      if (args[0] === "extract-rpu") {
        const out = args[args.indexOf("-o") + 1];
        current.createFile(out, "synthetic-rpu-binary");
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "export") {
        const input = args[args.indexOf("-i") + 1];
        const data = args[args.indexOf("-d") + 1];
        const out = data.slice("all=".length);
        const isVerify = input.includes("verify-output");
        const text = isVerify
          ? (fixture.outputRpuText ?? JSON.stringify(fixture.outputRpu))
          : (fixture.sourceRpuText ?? JSON.stringify(fixture.sourceRpu));
        current.createFile(out, text);
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "info") {
        const input = args[args.indexOf("-i") + 1];
        return {
          stdout: input.includes("verify-output") ? fixture.outputSummary : fixture.sourceSummary,
          stderr: "",
        };
      }
      if (args.includes("convert")) {
        fixture.onConvert?.(args, current);
        const out = args[args.indexOf("-o") + 1];
        current.createFile(out, fixture.convertedContent);
        return { stdout: "", stderr: "" };
      }
    }
    if (tool === "mkvmerge" && args[0] !== "--version" && args[0] !== "-J") {
      const out = args[args.indexOf("--output") + 1];
      if (fixture.onMux) {
        await fixture.onMux(args, out, current);
      } else {
        current.createFile(out, fixture.outputContent);
      }
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unhandled mock command ${tool} ${args.join(" ")}`);
  });
  io.availableBytes = fixture.availableBytes;
  io.putFile(SOURCE, fixture.sourceContent);
  io.putDir(WORK);
  return { io, fixture, sourceHash };
}

function assertNoEligibility(
  result: DvInspection,
  profile: DvInspection["profile"],
  layer: DvInspection["layer"],
) {
  assert.equal(result.profile, profile);
  assert.equal(result.layer, layer);
  assert.equal(result.eligible, false);
  assert.deepEqual(result.losses, []);
  assert.deepEqual(Object.keys(result.tools).sort(), ["dovi_tool", "ffprobe", "mkvextract", "mkvmerge"]);
  assert.equal(result.tools.dovi_tool, "2.3.4");
  assert.equal(result.tools.mkvextract, "104.0");
  assert.equal(result.tools.mkvmerge, "104.0");
  assert.equal(result.tools.ffprobe, "8.1.3-Jellyfin");
}

test("inspect classifies none, 5 and 8.1 as preserved and never converts", async () => {
  const none = setup({
    sourceProbe: makeProbe(undefined),
    sourceMkv: makeMkv(),
  });
  const noneResult = await inspectDv(SOURCE, WORK, none.io);
  assertNoEligibility(noneResult, "none", "none");
  assert.equal(noneResult.sourceHash, none.sourceHash);
  assert.equal(
    none.io.calls.some((call) => call.tool === "dovi_tool" && call.args[0] === "convert"),
    false,
  );
  assert.equal(
    none.io.calls.some((call) => call.tool === "mkvextract" && !call.args.includes("--version")),
    false,
  );
  assert.deepEqual(none.io.filesUnder(WORK), []);

  const p5 = setup({
    sourceProbe: makeProbe({ profile: 5, compat: 0, rpu: 1, el: 0, bl: 1 }),
    sourceRpu: rpus(3, 5),
  });
  const p5Result = await inspectDv(SOURCE, WORK, p5.io);
  assertNoEligibility(p5Result, "5", "none");
  assert.equal(p5Result.sourceHash, p5.sourceHash);
  assert.equal(
    p5.io.calls.some((call) => call.tool === "dovi_tool" && call.args[0] === "convert"),
    false,
  );
  assert.deepEqual(p5.io.filesUnder(WORK), []);

  const p81 = setup({
    sourceProbe: makeProbe({ profile: 8, compat: 1, rpu: 1, el: 0, bl: 1 }),
    sourceRpu: rpus(3, 8),
  });
  const p81Result = await inspectDv(SOURCE, WORK, p81.io);
  assertNoEligibility(p81Result, "8.1", "none");
  assert.equal(
    p81.io.calls.some((call) => call.tool === "dovi_tool" && call.args[0] === "convert"),
    false,
  );
  assert.deepEqual(p81.io.filesUnder(WORK), []);
});

test("inspect classifies Profile 7 MEL and FEL with disclosed losses and RPU evidence", async () => {
  const mel = setup();
  const melResult = await inspectDv(SOURCE, WORK, mel.io);
  assert.equal(melResult.profile, "7");
  assert.equal(melResult.layer, "MEL");
  assert.equal(melResult.sourceHash, mel.sourceHash);
  assert.equal(melResult.eligible, true);
  assert.match(melResult.losses.join(" "), /MEL/);
  assert.match(melResult.losses.join(" "), /discard/i);
  assert.equal(melResult.losses.length, 2);
  assert.equal(
    mel.io.calls.some((call) => call.tool === "dovi_tool" && call.args[0] === "convert"),
    false,
  );
  assert.deepEqual(mel.io.filesUnder(WORK), []);

  const fel = setup({
    sourceRpu: rpus(3, 7, "FEL"),
  });
  const felResult = await inspectDv(SOURCE, WORK, fel.io);
  assert.equal(felResult.profile, "7");
  assert.equal(felResult.layer, "FEL");
  assert.equal(felResult.eligible, true);
  const lossText = felResult.losses.join(" ");
  assert.match(lossText, /FEL/);
  assert.match(lossText, /luma\/chroma mapping/);
  assert.match(lossText, /residual detail/);
  assert.match(lossText, /discard/i);

  const tagged = setup({
    sourceMkv: makeMkv({
      track_tags: { "0": [{ Simple: "VideoTag" }], "1": [{ Simple: "AudioTag" }] },
    }),
  });
  const taggedResult = await inspectDv(SOURCE, WORK, tagged.io);
  assert.equal(taggedResult.profile, "7");
  assert.equal(taggedResult.layer, "MEL");
  assert.equal(taggedResult.eligible, false);
  assert.match(taggedResult.losses.join(" "), /MEL/);
});

test("inspect fails closed to unknown on ambiguous, unsupported or malformed Dolby Vision evidence", async () => {
  const cases: [string, Partial<Fixture>][] = [
    [
      "8.4 unsupported",
      { sourceProbe: makeProbe({ profile: 8, compat: 4, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 8) },
    ],
    [
      "8 missing compat",
      { sourceProbe: makeProbe({ profile: 8, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 8) },
    ],
    [
      "5 with EL",
      { sourceProbe: makeProbe({ profile: 5, compat: 0, rpu: 1, el: 1, bl: 1 }), sourceRpu: rpus(3, 5) },
    ],
    [
      "7 with EL flag 0",
      {
        sourceProbe: makeProbe({ profile: 7, compat: 6, rpu: 1, el: 0, bl: 1 }),
        sourceRpu: rpus(3, 7, "MEL"),
      },
    ],
    ["RPU flag 0", { sourceProbe: makeProbe({ profile: 7, compat: 6, rpu: 0, el: 1, bl: 1 }) }],
    [
      "malformed DOVI side data",
      { sourceProbe: makeProbe({ compat: 1, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 8) },
    ],
    [
      "conflicting duplicate side data",
      {
        sourceProbe: makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 }, {}),
        sourceRpu: rpus(3, 7, "MEL"),
      },
    ],
    ["mixed MEL FEL", { sourceRpu: [...rpus(1, 7, "MEL"), ...rpus(2, 7, "FEL")] }],
    ["RPU count mismatch", { sourceRpu: rpus(2, 7, "MEL") }],
    ["RPU profile disagrees", { sourceRpu: rpus(3, 8, "MEL") }],
    ["RPU el_type unknown", { sourceRpu: rpus(3, 7, "UNKNOWN") }],
    ["RPU export malformed", { sourceRpu: "not-json" }],
    ["summary frames mismatch", { sourceSummary: summary(2) }],
    ["summary coverage mismatch", { sourceSummary: summary(3, 2, 0) }],
    ["summary invalid marker", { sourceSummary: `Found invalid RPU: 1\n${summary(3)}` }],
    [
      "RPU extraction failure",
      { fail: (tool, args) => tool === "dovi_tool" && args[0] === "extract-rpu" },
    ],
    [
      "frame count probe disagreement",
      { sourceProbe: makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 }, { nb_frames: "4" }) },
    ],
  ];
  for (const [name, overrides] of cases) {
    const { io, sourceHash } = setup(overrides);
    if (name === "conflicting duplicate side data") {
      const probe = makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 });
      (
        probe.streams[0] as {
          side_data_list: unknown[];
        }
      ).side_data_list.push(dvSide({ profile: 8, compat: 1, rpu: 1, el: 0, bl: 1 }));
      overrides.sourceProbe = probe;
      const repeated = setup(overrides);
      const result = await inspectDv(SOURCE, WORK, repeated.io);
      assert.equal(result.profile, "unknown", name);
      assert.equal(result.layer, "unknown", name);
      assert.equal(result.eligible, false, name);
      assert.equal(result.sourceHash, repeated.sourceHash, name);
      assert.deepEqual(repeated.io.filesUnder(WORK), [], name);
      continue;
    }
    const result = await inspectDv(SOURCE, WORK, io);
    assert.equal(result.profile, "unknown", name);
    assert.equal(result.layer, "unknown", name);
    assert.equal(result.eligible, false, name);
    assert.deepEqual(result.losses, [], name);
    assert.equal(result.sourceHash, sourceHash, name);
    assert.deepEqual(io.filesUnder(WORK), [], name);
  }
});

test("non-Matroska and structurally invalid probes fail closed", async () => {
  const mp4 = setup({
    sourceMkv: makeMkv({ container: { recognized: true, supported: true, type: "MPEG-4" } }),
  });
  const mp4Result = await inspectDv(SOURCE, WORK, mp4.io);
  assert.equal(mp4Result.profile, "unknown");
  assert.equal(mp4Result.eligible, false);

  const noVideo = setup({
    sourceProbe: { streams: [{ codec_type: "audio", codec_name: "aac" }], format: { duration: "10" } },
  });
  const noVideoResult = await inspectDv(SOURCE, WORK, noVideo.io);
  assert.equal(noVideoResult.profile, "unknown");

  const badDuration = setup({
    sourceProbe: {
      ...makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 }),
      format: { duration: "0" },
    },
  });
  assert.equal((await inspectDv(SOURCE, WORK, badDuration.io)).profile, "unknown");

  const probeFail = setup({
    fail: (tool, args) => tool === "ffprobe" && args.includes("-show_streams"),
  });
  await assert.rejects(inspectDv(SOURCE, WORK, probeFail.io), /DV_PROBE_FAILED/);
});

test("export JSON is parsed as a bounded stream across arbitrary chunk boundaries", async () => {
  for (const pattern of [[1], [2, 3, 5], [7], [13, 1, 29], [64]]) {
    const { io, sourceHash } = setup();
    io.chunkPattern = pattern;
    const result = await inspectDv(SOURCE, WORK, io);
    assert.equal(result.profile, "7", `chunk ${pattern.join(",")}`);
    assert.equal(result.layer, "MEL", `chunk ${pattern.join(",")}`);
    assert.equal(result.eligible, true, `chunk ${pattern.join(",")}`);
    assert.equal(result.sourceHash, sourceHash);
    assert.equal(
      io.streamFileCalls.some((path) => path.endsWith(".dv-inspect-rpu.json")),
      true,
    );
    assert.equal(
      io.readFileCalls.some((path) => path.endsWith(".dv-inspect-rpu.json")),
      false,
    );
    assert.deepEqual(io.filesUnder(WORK), []);
  }

  const convertRun = setup();
  convertRun.io.chunkPattern = [3, 1, 4, 1, 5, 9];
  const result = await convertDv(SOURCE, WORK, convertRun.sourceHash, convertRun.io);
  assert.equal(result.inspection.profile, "7");
  assert.equal(
    convertRun.io.streamFileCalls.some((path) => path.endsWith("source.rpu.json")),
    true,
  );
  assert.equal(
    convertRun.io.streamFileCalls.some((path) => path.endsWith("verify-output.rpu.json")),
    true,
  );
  assert.equal(
    convertRun.io.readFileCalls.some(
      (path) => path.endsWith("source.rpu.json") || path.endsWith("verify-output.rpu.json"),
    ),
    false,
  );

  const frames = rpus(3, 7, "MEL");
  const escaped = frames.map((item) => ({
    ...item,
    note: 'brace } comma , quote \\" escaped \\\\ nested {"x":1}',
  }));
  for (const text of [
    `\uFEFF${JSON.stringify(frames, null, 2)}\n`,
    `{"rpus": ${JSON.stringify(frames, null, 1)}}`,
    JSON.stringify(escaped),
  ]) {
    const wrapper = setup({ sourceRpuText: text, sourceSummary: "" });
    wrapper.io.chunkPattern = [1, 2, 9];
    const wrappedResult = await inspectDv(SOURCE, WORK, wrapper.io);
    assert.equal(wrappedResult.profile, "7");
    assert.equal(wrappedResult.layer, "MEL");
    assert.equal(wrappedResult.eligible, true);
  }
});

test("export stream rejects malformed, truncated, mixed and mis-counted frames", async () => {
  const valid = rpus(3, 7, "MEL");
  const frame = (overrides: Record<string, unknown>) => ({ ...valid[0], ...overrides });
  const cases: [string, string][] = [
    ["truncated", JSON.stringify(valid).slice(0, -1)],
    ["trailing garbage", `${JSON.stringify(valid)} trailing`],
    ["missing comma", JSON.stringify(valid).replace("},{", "}{")],
    ["empty array", "[]"],
    ["too few frames", JSON.stringify(valid.slice(0, 2))],
    ["too many frames", JSON.stringify([...valid, valid[0]])],
    ["non-object frame", JSON.stringify([1, 2, 3])],
    ["mixed profile", JSON.stringify([valid[0], frame({ dovi_profile: 8 }), valid[2]])],
    ["mixed layer", JSON.stringify([valid[0], frame({ el_type: "FEL" }), valid[2]])],
    ["missing dm data", JSON.stringify([valid[0], { ...valid[1], vdr_dm_data: undefined }, valid[2]])],
    [
      "missing cm metadata",
      JSON.stringify([valid[0], frame({ vdr_dm_data: cmMetadata("none") }), valid[2]]),
    ],
    [
      "contradictory cm metadata shape",
      JSON.stringify([
        valid[0],
        frame({
          vdr_dm_data: {
            cmv29_metadata: { num_ext_blocks: 2, ext_metadata_blocks: [{ Level1: {} }] },
            cmv40_metadata: null,
          },
        }),
        valid[2],
      ]),
    ],
    [
      "invalid cm metadata type",
      JSON.stringify([
        valid[0],
        frame({ vdr_dm_data: { cmv29_metadata: 5, cmv40_metadata: null } }),
        valid[2],
      ]),
    ],
    [
      "oversized frame",
      `[${JSON.stringify({
        ...valid[0],
        padding: "x".repeat(2 * 1024 * 1024 + 1024),
      })}]`,
    ],
  ];
  for (const [name, sourceRpuText] of cases) {
    const { io, sourceHash } = setup({ sourceRpuText, sourceSummary: "" });
    io.chunkPattern = [3, 7, 1];
    const result = await inspectDv(SOURCE, WORK, io);
    assert.equal(result.profile, "unknown", name);
    assert.equal(result.layer, "unknown", name);
    assert.equal(result.eligible, false, name);
    assert.equal(result.sourceHash, sourceHash, name);
    assert.deepEqual(io.filesUnder(WORK), [], name);
  }
});

test("CM coverage comes from export evidence while optional human summary lines are optional", async () => {
  const cases: [string, Partial<Fixture>][] = [
    ["summary lines absent", { sourceSummary: "", outputSummary: "" }],
    ["summary partial", { sourceSummary: "Parsing RPU file...\nDone.\n", outputSummary: "" }],
    ["CMv2.9 export", { sourceRpu: rpus(3, 7, "MEL", "29"), sourceSummary: "" }],
    ["CMv4.0 export", { sourceRpu: rpus(3, 7, "MEL", "40"), sourceSummary: "" }],
    [
      "mixed CM export",
      {
        sourceRpu: [
          ...rpus(1, 7, "MEL", "29"),
          ...rpus(1, 7, "MEL", "40"),
          ...rpus(1, 7, "MEL", "both"),
        ],
        sourceSummary: "",
      },
    ],
    ["combined CM export", { sourceRpu: rpus(3, 7, "MEL", "both"), sourceSummary: "" }],
    [
      "inclusive human v2.9 count is not a contradiction",
      {
        sourceRpu: rpus(3, 7, "MEL", "both"),
        sourceSummary: summary(3, 3, 3),
      },
    ],
  ];
  for (const [name, overrides] of cases) {
    const { io, sourceHash } = setup(overrides);
    io.chunkPattern = [5, 2, 11];
    const result = await inspectDv(SOURCE, WORK, io);
    assert.equal(result.profile, "7", name);
    assert.equal(result.layer, "MEL", name);
    assert.equal(result.eligible, true, name);
    assert.equal(result.sourceHash, sourceHash, name);
  }

  const conversion = setup({ sourceSummary: "", outputSummary: "" });
  const converted = await convertDv(SOURCE, WORK, conversion.sourceHash, conversion.io);
  assert.equal(converted.inspection.profile, "7");
  assert.equal(converted.inspection.layer, "MEL");

  const infoUnavailable = setup({
    fail: (tool, args) => tool === "dovi_tool" && args[0] === "info",
    sourceSummary: "",
  });
  const infoResult = await inspectDv(SOURCE, WORK, infoUnavailable.io);
  assert.equal(infoResult.profile, "7");
  assert.equal(infoResult.layer, "MEL");
  assert.equal(infoResult.eligible, true);
});

test("human summary contradictions fail closed when summary lines are present", async () => {
  const cases: [string, Partial<Fixture>][] = [
    ["valid RPU count", { sourceSummary: "Number of valid RPUs parsed: 2\n" }],
    ["frame count", { sourceSummary: "Frames: 2\n" }],
    ["v4 count on 2.9 export", { sourceSummary: "v4.0 count: 1\n" }],
    ["v2.9 count mismatch", { sourceSummary: "v2.9 count: 2\n" }],
    ["malformed count", { sourceSummary: "v4.0 count: many\n" }],
    ["v4 DM claim on 2.9 export", { sourceSummary: "DM version: 2 (CM v4.0)\n" }],
    [
      "summary claims v2.9 only on v4 export",
      { sourceRpu: rpus(3, 7, "MEL", "40"), sourceSummary: "DM version: 1 (CM v2.9)\n" },
    ],
    ["invalid RPU marker", { sourceSummary: "Found invalid RPU: Index 1\n" }],
  ];
  for (const [name, overrides] of cases) {
    const { io } = setup(overrides);
    const result = await inspectDv(SOURCE, WORK, io);
    assert.equal(result.profile, "unknown", name);
    assert.equal(result.layer, "unknown", name);
    assert.equal(result.eligible, false, name);
  }
});

test("free-space preflight refuses before extraction using conservative scratch needs", async () => {
  const lowInspect = setup({ availableBytes: 1024 });
  await assert.rejects(inspectDv(SOURCE, WORK, lowInspect.io), /DV_LOW_SPACE/);
  assert.equal(
    lowInspect.io.calls.some((call) => call.tool === "mkvextract" && call.args[1] === "tracks"),
    false,
  );
  assert.equal(
    lowInspect.io.calls.some((call) => call.tool === "dovi_tool" && call.args[0] === "extract-rpu"),
    false,
  );
  assert.deepEqual(lowInspect.io.filesUnder(WORK), []);
  assert.ok(lowInspect.io.freeBytesCalls.length > 0);

  const lowConvert = setup({ availableBytes: 1024 });
  await assert.rejects(convertDv(SOURCE, WORK, lowConvert.sourceHash, lowConvert.io), /DV_LOW_SPACE/);
  assert.equal(
    lowConvert.io.calls.some((call) => call.tool === "dovi_tool" && call.args.includes("convert")),
    false,
  );
  assert.equal(
    lowConvert.io.calls.some((call) => call.tool === "mkvmerge" && call.args[0] === "--output"),
    false,
  );
  assert.deepEqual(lowConvert.io.filesUnder(WORK), []);
  assert.equal(await lowConvert.io.hashFile(SOURCE), lowConvert.sourceHash);
});

test("tool failure errors strip raw stderr, stdout and paths", async () => {
  const raw = "stderr: open C:\\private\\secret.mkv failed; raw stdout bytes";
  const conversion = setup({
    fail: (tool, args) => tool === "dovi_tool" && args.includes("convert"),
    failError: raw,
  });
  await assert.rejects(
    convertDv(SOURCE, WORK, conversion.sourceHash, conversion.io),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "DV_TOOL_FAILED:dovi_tool");
      assert.equal(error.message.includes("secret"), false);
      assert.equal(error.message.includes("stderr"), false);
      return true;
    },
  );

  const unavailable = setup({
    fail: (tool, args) => tool === "ffprobe" && args.includes("-version"),
    failError: raw,
  });
  await assert.rejects(inspectDv(SOURCE, WORK, unavailable.io), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "DV_TOOL_UNAVAILABLE:DV_TOOL_FAILED:ffprobe");
    assert.equal(error.message.includes("secret"), false);
    return true;
  });
});

test("inspect validates paths, staging root, emptiness, symlinks and tool availability", async () => {
  const base = setup();
  await assert.rejects(inspectDv("relative\\sample.mkv", WORK, base.io), /DV_UNSAFE_PATH/);
  await assert.rejects(
    inspectDv(SOURCE, "C:\\Users\\Public\\dv-work", base.io),
    /DV_WORKDIR_OUTSIDE_STAGING/,
  );
  await assert.rejects(
    inspectDv(SOURCE, "D:\\MediaManager\\Processing\\..\\Library\\work", base.io),
    /DV_WORKDIR_OUTSIDE_STAGING/,
  );
  await assert.rejects(
    inspectDv(SOURCE, "D:\\MediaManager\\Processing", base.io),
    /DV_WORKDIR_OUTSIDE_STAGING/,
  );
  await assert.rejects(
    inspectDv(SOURCE, "D:\\MediaManager\\Processing\\missing", base.io),
    /DV_WORKDIR_MISSING/,
  );
  await assert.rejects(
    inspectDv("D:\\MediaManager\\Downloads\\Complete\\missing.mkv", WORK, base.io),
    /DV_SOURCE_MISSING/,
  );

  const nonEmpty = setup();
  nonEmpty.io.putFile(`${WORK}\\existing.txt`, "user-data");
  await assert.rejects(inspectDv(SOURCE, WORK, nonEmpty.io), /DV_WORKDIR_NOT_EMPTY/);
  assert.ok(nonEmpty.io.lstat(`${WORK}\\existing.txt`));

  const symlinkWork = setup();
  symlinkWork.io.putSymlink(WORK);
  await assert.rejects(inspectDv(SOURCE, WORK, symlinkWork.io), /DV_WORKDIR_UNSAFE/);

  const symlinkSource = setup();
  symlinkSource.io.putSymlink(SOURCE);
  await assert.rejects(inspectDv(SOURCE, WORK, symlinkSource.io), /DV_SOURCE_UNSAFE/);

  const missingTool = setup({
    fail: (tool, args) => tool === "dovi_tool" && args.includes("--version"),
  });
  await assert.rejects(inspectDv(SOURCE, WORK, missingTool.io), /DV_TOOL_UNAVAILABLE/);

  const badVersion = setup({
    versions: { ...defaults().versions, dovi_tool: "dovi_tool unknown\n" },
  });
  await assert.rejects(inspectDv(SOURCE, WORK, badVersion.io), /DV_TOOL_VERSION_UNKNOWN/);
});

test("convert runs verified mode 2 EL discard, preserves tracks, metadata and timestamps, and cleans scratch", async () => {
  const { io, fixture, sourceHash } = setup();
  const result = await convertDv(SOURCE, WORK, sourceHash, io);
  assert.equal(result.inspection.profile, "7");
  assert.equal(result.inspection.layer, "MEL");
  assert.equal(result.inspection.eligible, true);
  assert.equal(result.inspection.sourceHash, sourceHash);
  assert.match(
    result.output,
    /^D:\\MediaManager\\Processing\\dv-tests\\work\\candidate-[a-f0-9]{12}-[0-9a-f-]+\.mkv$/i,
  );
  assert.equal(result.outputHash, sha256(fixture.outputContent));

  const convertCall = io.calls.find(
    (call) => call.tool === "dovi_tool" && call.args.includes("convert"),
  );
  assert.ok(convertCall);
  assert.deepEqual(convertCall.args, [
    "-m",
    "2",
    "convert",
    "--discard",
    "-i",
    "D:\\MediaManager\\Processing\\dv-tests\\work\\source.hevc",
    "-o",
    "D:\\MediaManager\\Processing\\dv-tests\\work\\converted.hevc",
  ]);

  const muxCall = io.calls.find((call) => call.tool === "mkvmerge" && call.args[0] === "--output");
  assert.ok(muxCall);
  const args = muxCall.args;
  assert.equal(args[0], "--output");
  assert.equal(args[1], result.output);
  assert.equal(args.includes("--overwrite"), false);
  assert.equal(args.includes("-c"), false);
  assert.equal(args.includes("--no-video"), true);
  assert.equal(args[args.length - 1], SOURCE);
  assert.ok(args.includes("--disable-track-statistics-tags"));
  assert.equal(
    args[args.indexOf("--timestamps") + 1],
    "0:D:\\MediaManager\\Processing\\dv-tests\\work\\source.video.timestamps.txt",
  );
  assert.equal(args[args.indexOf("--track-order") + 1], "0:0,1:1,1:2");
  assert.equal(args[args.indexOf("--language") + 1], "0:en");
  assert.equal(args[args.indexOf("--track-name") + 1], "0:Main Video");
  assert.equal(args[args.indexOf("--default-track-flag") + 1], "0:1");
  assert.equal(args[args.indexOf("--forced-display-flag") + 1], "0:0");
  assert.equal(args[args.indexOf("--track-enabled-flag") + 1], "0:1");
  assert.equal(args[args.indexOf("--original-flag") + 1], "0:1");

  assert.equal(
    io.calls.some((call) => call.tool === "ffprobe" && call.args.includes("ffmpeg")),
    false,
  );
  assert.equal(
    io.calls.some((call) => call.tool === "mkvmerge" && call.args.includes("--no-audio")),
    false,
  );
  assert.equal(
    io.calls.some((call) => call.tool === "mkvmerge" && call.args.includes("--no-subtitles")),
    false,
  );
  assert.equal(
    io.calls.filter((call) => call.tool === "mkvextract" && call.args[1] === "tracks").length,
    2,
  );
  assert.equal(
    io.calls.some((call) => call.tool === "mkvextract" && call.args[1] === "chapters"),
    true,
  );
  assert.deepEqual(
    io.filesUnder(WORK).map((key) => win32.basename(key)),
    [win32.basename(result.output).toLowerCase()],
  );
  assert.equal(await io.hashFile(SOURCE), sourceHash);
  assert.equal(await io.hashFile(result.output), result.outputHash);
});

test("convert supports FEL disclosure and video-only containers", async () => {
  const fel = setup({ sourceRpu: rpus(3, 7, "FEL") });
  const felResult = await convertDv(SOURCE, WORK, fel.sourceHash, fel.io);
  assert.equal(felResult.inspection.layer, "FEL");
  assert.match(felResult.inspection.losses.join(" "), /luma\/chroma mapping/);

  const videoOnlyMkv = makeMkv({
    tracks: [{ id: 0, type: "video", codec: "hevc", properties: { ...VIDEO_PROPS } }],
    attachments: [],
    chapters: 0,
    global_tags: {},
    track_tags: {},
  });
  const videoOnly = setup({
    sourceMkv: videoOnlyMkv,
    sourceTimestamps: { 0: VIDEO_TS },
    outputTimestamps: { 0: VIDEO_TS },
  });
  const result = await convertDv(SOURCE, WORK, videoOnly.sourceHash, videoOnly.io);
  const muxCall = videoOnly.io.calls.find(
    (call) => call.tool === "mkvmerge" && call.args[0] === "--output",
  );
  assert.ok(muxCall);
  assert.equal(muxCall.args[muxCall.args.indexOf("--track-order") + 1], "0:0");
  assert.equal(result.inspection.profile, "7");

  const baseTracks = makeMkv().tracks as Record<string, unknown>[];
  const reordered = makeMkv({
    tracks: [
      { ...baseTracks[1], id: 0 },
      { ...baseTracks[0], id: 1 },
      { ...baseTracks[2], id: 2 },
    ],
    track_tags: { "0": [{ Simple: "AudioTag" }] },
  });
  const orderRun = setup({
    sourceMkv: reordered,
    sourceTimestamps: { 0: AUDIO_TS, 1: VIDEO_TS, 2: SUB_TS },
    outputTimestamps: { 0: AUDIO_TS, 1: VIDEO_TS, 2: SUB_TS },
  });
  await convertDv(SOURCE, WORK, orderRun.sourceHash, orderRun.io);
  const orderMux = orderRun.io.calls.find(
    (call) => call.tool === "mkvmerge" && call.args[0] === "--output",
  );
  assert.ok(orderMux);
  assert.equal(orderMux.args[orderMux.args.indexOf("--track-order") + 1], "1:0,0:0,1:2");
});

test("convert verifies source hash before any tool call or write", async () => {
  const { io, sourceHash } = setup();
  const wrong = "0".repeat(64) === sourceHash ? "1".repeat(64) : "0".repeat(64);
  await assert.rejects(convertDv(SOURCE, WORK, wrong, io), /SOURCE_HASH_MISMATCH/);
  assert.deepEqual(io.calls, []);
  assert.deepEqual(io.filesUnder(WORK), []);
  assert.equal(await io.hashFile(SOURCE), sourceHash);

  await assert.rejects(convertDv(SOURCE, WORK, "not-a-hash", io), /DV_EXPECTED_HASH_INVALID/);
  assert.deepEqual(io.calls, []);
  const upper = sourceHash.toUpperCase();
  const upperRun = setup();
  const result = await convertDv(SOURCE, WORK, upper, upperRun.io);
  assert.equal(result.inspection.sourceHash, upperRun.sourceHash);
});

test("convert refuses non-eligible profiles, video tags and wrong tool versions without converting", async () => {
  const refusals: [string, Partial<Fixture>, RegExp][] = [
    [
      "none",
      { sourceProbe: makeProbe(undefined), sourceMkv: makeMkv({ track_tags: {} }) },
      /DV_NOT_ELIGIBLE:none\/none/,
    ],
    [
      "profile 5",
      { sourceProbe: makeProbe({ profile: 5, compat: 0, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 5) },
      /DV_NOT_ELIGIBLE:5\/none/,
    ],
    [
      "profile 8.1",
      { sourceProbe: makeProbe({ profile: 8, compat: 1, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 8) },
      /DV_NOT_ELIGIBLE:8\.1\/none/,
    ],
    [
      "unknown",
      { sourceProbe: makeProbe({ profile: 8, compat: 4, rpu: 1, el: 0, bl: 1 }), sourceRpu: rpus(3, 8) },
      /DV_NOT_ELIGIBLE:unknown\/unknown/,
    ],
    ["RPU malformed", { sourceRpu: rpus(2, 7, "MEL") }, /DV_NOT_ELIGIBLE:unknown\/unknown/],
    [
      "video tags",
      { sourceMkv: makeMkv({ track_tags: { "0": [{ Simple: "VideoTag" }] } }) },
      /DV_NOT_ELIGIBLE:7\/MEL/,
    ],
    [
      "dovi version",
      { versions: { ...defaults().versions, dovi_tool: "dovi_tool 2.3.5\n" } },
      /DV_TOOL_VERSION:dovi_tool:2\.3\.5/,
    ],
    [
      "mkvextract version",
      { versions: { ...defaults().versions, mkvextract: "mkvextract v103.0 ('X') 64-bit\n" } },
      /DV_TOOL_VERSION:mkvextract:103\.0/,
    ],
    [
      "mkvmerge version",
      { versions: { ...defaults().versions, mkvmerge: "mkvmerge v103.0 ('X') 64-bit\n" } },
      /DV_TOOL_VERSION:mkvmerge:103\.0/,
    ],
  ];
  for (const [name, overrides, error] of refusals) {
    const { io, sourceHash } = setup(overrides);
    await assert.rejects(convertDv(SOURCE, WORK, sourceHash, io), error, name);
    assert.equal(
      io.calls.some((call) => call.tool === "dovi_tool" && call.args.includes("convert")),
      false,
      name,
    );
    assert.equal(
      io.calls.some((call) => call.tool === "mkvmerge" && call.args[0] === "--output"),
      false,
      name,
    );
    assert.deepEqual(io.filesUnder(WORK), [], name);
  }
});

test("convert failures after preflight quarantine artifacts and never report success", async () => {
  const convertFail = setup({
    fail: (tool, args) => tool === "dovi_tool" && args.includes("convert"),
  });
  await assert.rejects(
    convertDv(SOURCE, WORK, convertFail.sourceHash, convertFail.io),
    /DV_TOOL_FAILED:dovi_tool/,
  );
  assert.equal(
    convertFail.io.calls.some((call) => call.tool === "mkvmerge" && call.args[0] === "--output"),
    false,
  );
  assert.ok(convertFail.io.filesUnder(WORK).length > 0);
  assert.equal(
    convertFail.io.filesUnder(WORK).some((key) => win32.basename(key).startsWith("candidate-")),
    false,
  );

  const muxFail = setup({
    fail: (tool, args) => tool === "mkvmerge" && args[0] === "--output",
  });
  await assert.rejects(
    convertDv(SOURCE, WORK, muxFail.sourceHash, muxFail.io),
    /DV_TOOL_FAILED:mkvmerge/,
  );
  assert.ok(muxFail.io.filesUnder(WORK).some((key) => win32.basename(key) === "converted.hevc"));

  const sourceChanged = setup({
    onConvert: (_args, io) => {
      io.putFile(SOURCE, Buffer.from("changed-source-during-conversion"));
    },
  });
  await assert.rejects(
    convertDv(SOURCE, WORK, sourceChanged.sourceHash, sourceChanged.io),
    /SOURCE_CHANGED/,
  );
  assert.equal(
    sourceChanged.io.filesUnder(WORK).some((key) => win32.basename(key).startsWith("candidate-")),
    true,
  );
});

test("convert never overwrites an existing output and does not delete it on failure", async () => {
  const { io, sourceHash } = setup({
    onMux: async (_args, output, current) => {
      current.putFile(output, "preexisting-candidate");
      throw new Error("File exists");
    },
  });
  await assert.rejects(convertDv(SOURCE, WORK, sourceHash, io), /DV_TOOL_FAILED:mkvmerge/);
  const candidates = io.filesUnder(WORK).filter((key) => win32.basename(key).startsWith("candidate-"));
  assert.equal(candidates.length, 1);
  assert.equal(await io.readFile(candidates[0]), "preexisting-candidate");
});

test("convert verifies output profile, EL absence, tracks, metadata, timing, chapters and hashes", async () => {
  const verificationFailures: [string, Partial<Fixture>, RegExp][] = [
    [
      "output still Profile 7",
      {
        outputProbe: makeProbe({ profile: 7, compat: 6, rpu: 1, el: 1, bl: 1 }),
        outputRpu: rpus(3, 7, "MEL"),
      },
      /DV_VERIFY_FAILED:profile/,
    ],
    [
      "output EL present",
      {
        outputProbe: makeProbe({ profile: 8, compat: 1, rpu: 1, el: 1, bl: 1 }),
      },
      /DV_VERIFY_FAILED:profile/,
    ],
    [
      "output EL not explicitly absent",
      {
        outputProbe: makeProbe({ profile: 8, compat: 1, rpu: 1, bl: 1 }),
      },
      /DV_VERIFY_FAILED:/,
    ],
    [
      "output compat id 4",
      {
        outputProbe: makeProbe({ profile: 8, compat: 4, rpu: 1, el: 0, bl: 1 }),
      },
      /DV_VERIFY_FAILED:profile/,
    ],
    [
      "output RPU count mismatch",
      {
        outputRpu: rpus(2, 8),
      },
      /DV_VERIFY_FAILED:profile/,
    ],
    [
      "output RPU malformed",
      {
        outputSummary: `Found invalid RPU\n${summary(3)}`,
      },
      /DV_VERIFY_FAILED:profile/,
    ],
    [
      "video timestamp drift",
      {
        outputTimestamps: { 0: "# timestamp format v2\n0\n41.666\n84.000\n", 1: AUDIO_TS, 2: SUB_TS },
      },
      /DV_VERIFY_FAILED:video-timestamps/,
    ],
    [
      "video frame dropped",
      {
        outputTimestamps: { 0: "# timestamp format v2\n0\n41.666\n", 1: AUDIO_TS, 2: SUB_TS },
      },
      /DV_VERIFY_FAILED:/,
    ],
    [
      "audio timestamp drift",
      {
        outputTimestamps: { 0: VIDEO_TS, 1: "# timestamp format v2\n0\n22.000\n42.666\n", 2: SUB_TS },
      },
      /DV_VERIFY_FAILED:track-timestamps-1/,
    ],
    [
      "subtitle timestamp drift",
      {
        outputTimestamps: { 0: VIDEO_TS, 1: AUDIO_TS, 2: "# timestamp format v2\n1001\n5000\n" },
      },
      /DV_VERIFY_FAILED:track-timestamps-2/,
    ],
    [
      "duration mismatch",
      {
        outputProbe: {
          ...makeProbe({ profile: 8, compat: 1, rpu: 1, el: 0, bl: 1 }),
          format: { duration: "123.600" },
        },
      },
      /DV_VERIFY_FAILED:duration/,
    ],
    [
      "audio language changed",
      {
        transformOutputMkv: (mkv) => {
          const tracks = mkv.tracks as { id: number; properties: Record<string, unknown> }[];
          tracks[1].properties.language = "spa";
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:track-language/,
    ],
    [
      "subtitle forced flag changed",
      {
        transformOutputMkv: (mkv) => {
          const tracks = mkv.tracks as { id: number; properties: Record<string, unknown> }[];
          tracks[2].properties.forced_track = false;
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:track-forced_track/,
    ],
    [
      "track dropped",
      {
        transformOutputMkv: (mkv) => {
          const tracks = mkv.tracks as unknown[];
          mkv.tracks = tracks.slice(0, 2);
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:track-count/,
    ],
    [
      "attachment lost",
      {
        transformOutputMkv: (mkv) => {
          mkv.attachments = [];
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:attachments/,
    ],
    [
      "global tags changed",
      {
        transformOutputMkv: (mkv) => {
          mkv.global_tags = { TAG: [{ Simple: "Changed" }] };
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:global-tags/,
    ],
    [
      "track tags changed",
      {
        transformOutputMkv: (mkv) => {
          mkv.track_tags = {};
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:track-tags/,
    ],
    [
      "chapters changed",
      {
        outputChaptersXml: CHAPTERS_XML.replace("Opening", "Different"),
      },
      /DV_VERIFY_FAILED:chapters/,
    ],
    [
      "chapter count changed",
      {
        transformOutputMkv: (mkv) => {
          mkv.chapters = 1;
          return mkv;
        },
      },
      /DV_VERIFY_FAILED:chapter-count/,
    ],
  ];
  for (const [name, overrides, error] of verificationFailures) {
    const { io, sourceHash } = setup(overrides);
    await assert.rejects(convertDv(SOURCE, WORK, sourceHash, io), error, name);
    const candidates = io.filesUnder(WORK).filter((key) => win32.basename(key).startsWith("candidate-"));
    assert.equal(candidates.length, 1, `${name} keeps quarantined output`);
    assert.ok(io.filesUnder(WORK).length > 1, `${name} keeps quarantine evidence`);
    assert.equal(await io.hashFile(SOURCE), sourceHash, `${name} leaves source untouched`);
  }
});
