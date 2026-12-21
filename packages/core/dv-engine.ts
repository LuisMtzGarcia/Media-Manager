import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath, statfs, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

export type DvProfile = "none" | "5" | "8.1" | "7" | "unknown";
export type DvLayer = "MEL" | "FEL" | "none" | "unknown";

export type DvInspection = {
  profile: DvProfile;
  layer: DvLayer;
  sourceHash: string;
  eligible: boolean;
  losses: string[];
  tools: Record<string, string>;
};

export type DvConversion = {
  output: string;
  outputHash: string;
  inspection: DvInspection;
};

export type DvToolName = "ffprobe" | "dovi_tool" | "mkvextract" | "mkvmerge";

export type DvStat = {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
};

export type DvIo = {
  lstat(path: string): Promise<DvStat | null>;
  realpath(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  streamFile(path: string): AsyncIterable<string>;
  unlink(path: string): Promise<void>;
  hashFile(path: string): Promise<string>;
  freeBytes(path: string): Promise<number>;
  run(tool: DvToolName, args: string[]): Promise<{ stdout: string; stderr: string }>;
};

type ToolVersions = Record<DvToolName, string>;

type FfprobeSideData = {
  side_data_type?: unknown;
  dv_profile?: unknown;
  dv_bl_signal_compatibility_id?: unknown;
  rpu_present_flag?: unknown;
  el_present_flag?: unknown;
  bl_present_flag?: unknown;
  [key: string]: unknown;
};

type FfprobeStream = {
  index?: unknown;
  codec_type?: unknown;
  codec_name?: unknown;
  profile?: unknown;
  disposition?: { attached_pic?: unknown; [key: string]: unknown };
  side_data_list?: unknown;
  nb_frames?: unknown;
  [key: string]: unknown;
};

type FfprobeJson = {
  streams?: unknown;
  format?: { duration?: unknown; [key: string]: unknown };
  [key: string]: unknown;
};

type MkvTrack = {
  id?: unknown;
  type?: unknown;
  codec?: unknown;
  properties?: unknown;
  [key: string]: unknown;
};

type MkvAttachment = {
  file_name?: unknown;
  content_type?: unknown;
  size?: unknown;
  description?: unknown;
  [key: string]: unknown;
};

type MkvIdentify = {
  container?: { recognized?: unknown; supported?: unknown; type?: unknown };
  errors?: unknown;
  tracks?: unknown;
  attachments?: unknown;
  chapters?: unknown;
  global_tags?: unknown;
  track_tags?: unknown;
  [key: string]: unknown;
};

type StatValue = { profile: number; compat?: number; rpu?: number; el?: number; bl?: number };
type SideParse = { kind: "none" } | { kind: "invalid" } | ({ kind: "dv" } & StatValue);

type AnalyzePaths = {
  raw: string;
  timestamps: string;
  rpuBin: string;
  rpuJson: string;
};

type AnalyzeResult = {
  profile: DvProfile;
  layer: DvLayer;
  eligible: boolean;
  losses: string[];
  probe?: FfprobeJson;
  mkv?: MkvIdentify;
  videoTrack?: MkvTrack;
  videoProps: Record<string, unknown>;
  videoStream?: FfprobeStream;
  timestamps?: number[];
  frameCount?: number;
  flags?: { dvProfile: number; compatId?: number; rpu?: number; el?: number; bl?: number };
  rpu?: { cmVersion: string; elType?: "MEL" | "FEL" };
};

const STAGING_ROOT = "D:\\MediaManager\\Processing";
const DOVI_VERSION = "2.3.4";
const MKVTOOLNIX_VERSION = "104.0";
const LONG_TIMEOUT_MS = 3 * 60 * 60_000;
const SHORT_TIMEOUT_MS = 60_000;
const MIB = 1024 ** 2;
const FREE_SPACE_MARGIN = 1024 * MIB;
const MAX_FRAME_CHARS = 2 * MIB;

const MEL_LOSSES = [
  "Profile 7 MEL enhancement layer is discarded by dovi_tool mode 2 convert --discard; the candidate is not lossless and does not equal the original.",
  "The original Profile 7 RPU is rewritten for Profile 8.1 compatibility; the source RPU encoding is not retained.",
];

const FEL_LOSSES = [
  "Profile 7 FEL enhancement layer is discarded, including luma/chroma mapping and residual detail; the candidate is not lossless and does not equal the original.",
  "Mode 2 removes luma/chroma mapping while rewriting the RPU for Profile 8.1 compatibility; the original Profile 7 RPU encoding is not retained.",
];

function toolPath(tool: DvToolName) {
  if (tool === "ffprobe") return resolve(".tools/jellyfin/ffprobe.exe");
  if (tool === "dovi_tool") return resolve(".tools/dovi/dovi_tool.exe");
  if (tool === "mkvextract") return resolve(".tools/mkv/mkvtoolnix/mkvextract.exe");
  return resolve(".tools/mkv/mkvtoolnix/mkvmerge.exe");
}

function isLongCommand(tool: DvToolName, args: string[]) {
  if (tool === "dovi_tool") return args.includes("convert") || args.includes("extract-rpu") || args.includes("export");
  if (tool === "mkvextract") return args[0] !== "--version";
  if (tool === "mkvmerge") return args[0] !== "-J" && args[0] !== "--version";
  return false;
}

function runDefault(tool: DvToolName, args: string[]) {
  return new Promise<{ stdout: string; stderr: string }>((ok, fail) => {
    execFile(
      toolPath(tool),
      args,
      {
        windowsHide: true,
        timeout: isLongCommand(tool, args) ? LONG_TIMEOUT_MS : SHORT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          fail(new Error(`DV_TOOL_FAILED:${tool}`));
          return;
        }
        ok({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

async function runTool(io: DvIo, tool: DvToolName, args: string[]) {
  try {
    return await io.run(tool, args);
  } catch {
    throw new Error(`DV_TOOL_FAILED:${tool}`);
  }
}

async function* streamFileDefault(path: string): AsyncIterable<string> {
  const decoder = new StringDecoder("utf8");
  for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) {
    const text = decoder.write(chunk);
    if (text) yield text;
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

async function hashFileDefault(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 ** 2 })) hash.update(chunk);
  return hash.digest("hex");
}

const defaultIo: DvIo = {
  async lstat(path) {
    try {
      const st = await lstat(path);
      return {
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        size: st.size,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  realpath,
  readdir,
  readFile: (path) => readFile(path, "utf8"),
  streamFile: streamFileDefault,
  async unlink(path) {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  },
  hashFile: hashFileDefault,
  async freeBytes(path) {
    const fs = await statfs(path);
    return Math.max(0, Math.floor(fs.bavail * fs.bsize));
  },
  run: runDefault,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function intField(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? value : Number.NaN;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function parseDvSideData(stream: FfprobeStream): SideParse {
  const list = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  const entries = list.filter((item): item is FfprobeSideData => {
    if (!isRecord(item)) return false;
    return (
      item.dv_profile !== undefined || /DOVI|Dolby\s*Vision/i.test(String(item.side_data_type ?? ""))
    );
  });
  if (!entries.length) return { kind: "none" };
  const profiles = new Set<number>();
  const compat = new Set<number>();
  const rpu = new Set<number>();
  const el = new Set<number>();
  const bl = new Set<number>();
  for (const entry of entries) {
    const profile = intField(entry.dv_profile);
    if (profile === undefined || !Number.isInteger(profile)) return { kind: "invalid" };
    profiles.add(profile);
    for (const [source, target, allowed] of [
      [entry.dv_bl_signal_compatibility_id, compat, (n: number) => n >= 0 && n <= 15],
      [entry.rpu_present_flag, rpu, (n: number) => n === 0 || n === 1],
      [entry.el_present_flag, el, (n: number) => n === 0 || n === 1],
      [entry.bl_present_flag, bl, (n: number) => n === 0 || n === 1],
    ] as const) {
      if (source === undefined || source === null) continue;
      const value = intField(source);
      if (value === undefined || !allowed(value)) return { kind: "invalid" };
      target.add(value);
    }
  }
  if (profiles.size !== 1 || compat.size > 1 || rpu.size > 1 || el.size > 1 || bl.size > 1)
    return { kind: "invalid" };
  const one = (set: Set<number>) => (set.size === 1 ? [...set][0] : undefined);
  return {
    kind: "dv",
    profile: [...profiles][0],
    compat: one(compat),
    rpu: one(rpu),
    el: one(el),
    bl: one(bl),
  };
}

function validateIdentify(value: unknown): MkvIdentify | null {
  if (!isRecord(value)) return null;
  if (!isRecord(value.container)) return null;
  if (
    value.container.recognized !== true ||
    value.container.supported !== true ||
    value.container.type !== "Matroska"
  )
    return null;
  if (Array.isArray(value.errors) && value.errors.length) return null;
  if (!Array.isArray(value.tracks) || !value.tracks.length) return null;
  const ids = new Set<number>();
  for (const raw of value.tracks) {
    if (!isRecord(raw)) return null;
    const id = raw.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || ids.has(id)) return null;
    ids.add(id);
    if (typeof raw.type !== "string" || !raw.type) return null;
    if (typeof raw.codec !== "string" || !raw.codec) return null;
  }
  return value as MkvIdentify;
}

function parseTimestamps(text: string): number[] | null {
  const values: number[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(line)) return null;
    const value = Number(line);
    if (!Number.isFinite(value) || value < 0) return null;
    if (values.length && value < values[values.length - 1]) return null;
    values.push(value);
  }
  return values;
}

function parseOptionalPositiveInt(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && /^(?:N\/A|unknown)$/i.test(value.trim())) return undefined;
  const parsed = intField(value);
  if (parsed === undefined || !Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

type RpuExportSignals = {
  elType?: "MEL" | "FEL";
  cm29OnlyFrames: number;
  cm29AnyFrames: number;
  cm40Frames: number;
  cmVersion: string;
};

type ExportParseState = {
  count: number;
  elType?: "MEL" | "FEL";
  cm29OnlyFrames: number;
  cm29AnyFrames: number;
  cm40Frames: number;
};

function cmPresent(value: unknown): boolean | null {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (!isRecord(value)) return null;
  if (!Object.keys(value).length) return false;
  if ("ext_metadata_blocks" in value) {
    if (!Array.isArray(value.ext_metadata_blocks)) return null;
    if (!value.ext_metadata_blocks.length) {
      if ("num_ext_blocks" in value) {
        const count = intField(value.num_ext_blocks);
        if (count !== 0) return null;
      }
      return false;
    }
    if ("num_ext_blocks" in value) {
      const count = intField(value.num_ext_blocks);
      if (count === undefined || !Number.isInteger(count) || count !== value.ext_metadata_blocks.length)
        return null;
    }
    return true;
  }
  if ("num_ext_blocks" in value) {
    const count = intField(value.num_ext_blocks);
    if (count === undefined || !Number.isInteger(count) || count < 0) return null;
    if (count === 0) return false;
  }
  return true;
}

function acceptRpuFrame(item: unknown, expectedProfile: 5 | 7 | 8, state: ExportParseState) {
  if (!isRecord(item)) return false;
  const header = isRecord(item.header) ? item.header : undefined;
  const profile = intField(item.dovi_profile ?? header?.dovi_profile);
  if (profile !== expectedProfile) return false;
  if (expectedProfile === 7) {
    const rawEl = item.el_type ?? header?.el_type;
    if (rawEl !== "MEL" && rawEl !== "FEL") return false;
    if (state.elType !== undefined && state.elType !== rawEl) return false;
    state.elType = rawEl;
  }
  const dm = item.vdr_dm_data;
  if (!isRecord(dm)) return false;
  const cm29 = cmPresent(dm.cmv29_metadata);
  const cm40 = cmPresent(dm.cmv40_metadata);
  if (cm29 === null || cm40 === null) return false;
  if (!cm29 && !cm40) return false;
  if (cm29) state.cm29AnyFrames++;
  if (cm40) state.cm40Frames++;
  else state.cm29OnlyFrames++;
  return true;
}

function isJsonWhitespace(ch: string) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

async function parseRpuExportStream(
  chunks: AsyncIterable<string>,
  expectedProfile: 5 | 7 | 8,
  frameCount: number,
): Promise<RpuExportSignals | null> {
  if (!Number.isSafeInteger(frameCount) || frameCount <= 0) return null;
  const state: ExportParseState = {
    count: 0,
    cm29OnlyFrames: 0,
    cm29AnyFrames: 0,
    cm40Frames: 0,
  };
  let stage: "start" | "prefix" | "array" | "afterArray" | "done" = "start";
  let prefix = "";
  let wrapped = false;
  let arrayState: "beforeFirst" | "expectValue" | "afterValue" = "beforeFirst";
  let inObject = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let segments: string[] = [];
  let segmentLength = 0;
  let firstChunk = true;

  const append = (text: string) => {
    if (!text) return true;
    segmentLength += text.length;
    if (segmentLength > MAX_FRAME_CHARS) return false;
    segments.push(text);
    return true;
  };
  const finishFrame = () => {
    const text = segments.join("");
    segments = [];
    segmentLength = 0;
    let item: unknown;
    try {
      item = JSON.parse(text);
    } catch {
      return false;
    }
    state.count++;
    if (state.count > frameCount) return false;
    return acceptRpuFrame(item, expectedProfile, state);
  };

  for await (const rawChunk of chunks) {
    if (typeof rawChunk !== "string") return null;
    let chunk = rawChunk;
    if (!chunk.length) continue;
    if (firstChunk) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      firstChunk = false;
      if (!chunk.length) continue;
    }
    let i = 0;
    while (i < chunk.length) {
      if (stage === "start") {
        const ch = chunk[i];
        if (isJsonWhitespace(ch)) {
          i++;
          continue;
        }
        if (ch === "[") {
          wrapped = false;
          stage = "array";
          arrayState = "beforeFirst";
          i++;
          continue;
        }
        if (ch === "{") {
          wrapped = true;
          stage = "prefix";
          prefix = "{";
          i++;
          continue;
        }
        return null;
      }
      if (stage === "prefix") {
        const ch = chunk[i];
        if (ch === "[") {
          if (!/^\{\s*"rpus"\s*:\s*$/.test(prefix)) return null;
          stage = "array";
          arrayState = "beforeFirst";
          i++;
          continue;
        }
        prefix += ch;
        if (prefix.length > 256) return null;
        i++;
        continue;
      }
      if (stage === "array") {
        if (!inObject) {
          const ch = chunk[i];
          if (arrayState === "beforeFirst" || arrayState === "expectValue") {
            if (isJsonWhitespace(ch)) {
              i++;
              continue;
            }
            if (arrayState === "beforeFirst" && ch === "]") {
              stage = "afterArray";
              i++;
              continue;
            }
            if (ch === "{") {
              inObject = true;
              depth = 0;
              inString = false;
              escaped = false;
              segments = [];
              segmentLength = 0;
              continue;
            }
            return null;
          }
          if (isJsonWhitespace(ch)) {
            i++;
            continue;
          }
          if (ch === ",") {
            arrayState = "expectValue";
            i++;
            continue;
          }
          if (ch === "]") {
            stage = "afterArray";
            i++;
            continue;
          }
          return null;
        }
        const segmentStart = i;
        let closed = false;
        while (i < chunk.length) {
          const ch = chunk[i];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            i++;
          } else if (ch === '"') {
            inString = true;
            i++;
          } else if (ch === "{") {
            depth++;
            i++;
          } else if (ch === "}") {
            depth--;
            i++;
            if (depth === 0) {
              if (!append(chunk.slice(segmentStart, i))) return null;
              if (!finishFrame()) return null;
              inObject = false;
              arrayState = "afterValue";
              closed = true;
              break;
            }
          } else {
            i++;
          }
        }
        if (!closed && !append(chunk.slice(segmentStart))) return null;
        continue;
      }
      if (stage === "afterArray") {
        const ch = chunk[i];
        if (isJsonWhitespace(ch)) {
          i++;
          continue;
        }
        if (wrapped && ch === "}") {
          stage = "done";
          i++;
          continue;
        }
        return null;
      }
      if (stage === "done") {
        if (!isJsonWhitespace(chunk[i])) return null;
        i++;
      }
    }
  }
  if (inObject || depth !== 0 || inString || segments.length) return null;
  if (wrapped ? stage !== "done" : stage !== "afterArray") return null;
  if (state.count !== frameCount) return null;
  return {
    elType: state.elType,
    cm29OnlyFrames: state.cm29OnlyFrames,
    cm29AnyFrames: state.cm29AnyFrames,
    cm40Frames: state.cm40Frames,
    cmVersion: state.cm40Frames > 0 ? (state.cm29OnlyFrames > 0 ? "CMv2.9+CMv4.0" : "CMv4.0") : "CMv2.9",
  };
}

function crossCheckRpuSummary(text: string, frameCount: number, exported: RpuExportSignals): boolean {
  if (/Found invalid RPU|Number of valid RPUs different|No RPU (?:found|was found)/i.test(text))
    return false;
  const valid = text.match(/Number of valid RPUs parsed:\s*(\d+)/);
  if (text.includes("Number of valid RPUs parsed:") && !valid) return false;
  if (valid && Number(valid[1]) !== frameCount) return false;
  const frames = text.match(/^\s*Frames:\s*(\d+)\s*$/m);
  if (/^\s*Frames:\s*/m.test(text) && !frames) return false;
  if (frames && Number(frames[1]) !== frameCount) return false;
  const dm = text.match(/^\s*DM version:\s*(.+?)\s*$/m);
  if (/^\s*DM version:\s*/m.test(text) && !dm) return false;
  if (dm) {
    const has29 = /2\.9/.test(dm[1]);
    const has40 = /4\.0/.test(dm[1]);
    if (!has29 && !has40) return false;
    if (has40 && exported.cm40Frames === 0) return false;
    if (!has40 && exported.cm40Frames > 0) return false;
  }
  const count29 = text.match(/v2\.9 count:\s*(\d+)/);
  const count40 = text.match(/v4\.0 count:\s*(\d+)/);
  if (text.includes("v2.9 count:") && !count29) return false;
  if (text.includes("v4.0 count:") && !count40) return false;
  if (count29) {
    const value = Number(count29[1]);
    if (value !== exported.cm29OnlyFrames && value !== exported.cm29AnyFrames) return false;
  }
  if (count40 && Number(count40[1]) !== exported.cm40Frames) return false;
  return true;
}

function requiredScratchBytes(sourceBytes: number, mode: "inspect" | "convert"): number | null {
  if (!Number.isSafeInteger(sourceBytes) || sourceBytes <= 0) return null;
  // Bounded conservative budget: source hevc <= source, RPU bin+JSON, converted hevc <= source,
  // candidate mkv <= 1.1x source, verification hevc <= candidate, verification RPU copy, margin.
  const rpuBudget = Math.max(512 * MIB, Math.ceil(sourceBytes * 0.25));
  const candidate = Math.ceil(sourceBytes * 1.1);
  const need =
    mode === "inspect"
      ? sourceBytes + rpuBudget + FREE_SPACE_MARGIN
      : sourceBytes + sourceBytes + candidate + candidate + rpuBudget * 2 + FREE_SPACE_MARGIN;
  return Number.isSafeInteger(need) ? need : null;
}

function hasTrackTags(trackTags: unknown, trackId: number): boolean {
  if (!isRecord(trackTags)) return false;
  const value = trackTags[String(trackId)];
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function unknownResult(): AnalyzeResult {
  return { profile: "unknown", layer: "unknown", eligible: false, losses: [], videoProps: {} };
}

async function analyze(
  io: DvIo,
  file: string,
  paths: AnalyzePaths,
  spaceMode?: "inspect" | "convert",
): Promise<AnalyzeResult> {
  for (const path of [paths.raw, paths.timestamps, paths.rpuBin, paths.rpuJson]) {
    if (await io.lstat(path)) throw new Error("DV_CONFLICT");
  }
  let probeResult: { stdout: string; stderr: string };
  let mkvResult: { stdout: string; stderr: string };
  try {
    [probeResult, mkvResult] = await Promise.all([
      runTool(io, "ffprobe", [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-show_streams",
        "-show_format",
        "-of",
        "json",
        file,
      ]),
      runTool(io, "mkvmerge", ["-J", file]),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`DV_PROBE_FAILED:${message}`);
  }
  let probe: FfprobeJson;
  let mkv: MkvIdentify | null;
  try {
    probe = JSON.parse(probeResult.stdout) as FfprobeJson;
    mkv = validateIdentify(JSON.parse(mkvResult.stdout) as unknown);
  } catch {
    throw new Error("DV_PROBE_FAILED:json");
  }
  if (!isRecord(probe) || !Array.isArray(probe.streams) || !isRecord(probe.format))
    return unknownResult();
  const duration = Number(probe.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) return unknownResult();
  if (!mkv) return unknownResult();

  const streams = probe.streams.filter((item): item is FfprobeStream => isRecord(item));
  if (streams.length !== probe.streams.length) return unknownResult();
  const probeVideos = streams.filter(
    (stream) =>
      stream.codec_type === "video" &&
      Number(isRecord(stream.disposition) ? stream.disposition.attached_pic : 0) !== 1,
  );
  const tracks = mkv.tracks as MkvTrack[];
  const videoTracks = tracks.filter((track) => track.type === "video");
  if (probeVideos.length !== 1 || videoTracks.length !== 1) return unknownResult();
  const videoStream = probeVideos[0];
  const videoTrack = videoTracks[0];
  const videoId = videoTrack.id as number;
  const videoProps = isRecord(videoTrack.properties) ? videoTrack.properties : {};
  const base: AnalyzeResult = {
    profile: "unknown",
    layer: "unknown",
    eligible: false,
    losses: [],
    probe,
    mkv,
    videoTrack,
    videoProps,
    videoStream,
  };

  const side = parseDvSideData(videoStream);
  if (side.kind === "none") {
    return { ...base, profile: "none", layer: "none", eligible: false, losses: [] };
  }
  if (side.kind === "invalid") return unknownResult();
  if (videoStream.codec_name !== "hevc" || videoTrack.codec !== "hevc") return unknownResult();
  if (side.rpu === 0 || side.bl === 0) return unknownResult();
  let expected: 5 | 7 | 8;
  if (side.profile === 5) {
    if (side.el === 1) return unknownResult();
    if (side.compat !== undefined && side.compat !== 0) return unknownResult();
    expected = 5;
  } else if (side.profile === 8) {
    if (side.compat !== 1) return unknownResult();
    if (side.el === 1) return unknownResult();
    expected = 8;
  } else if (side.profile === 7) {
    if (side.el === 0) return unknownResult();
    expected = 7;
  } else {
    return unknownResult();
  }

  if (spaceMode) {
    // Caller verifies ExtHDD identity; the engine independently checks free bytes on the workdir volume.
    const sourceStat = await io.lstat(file);
    if (!sourceStat?.isFile || sourceStat.size <= 0) throw new Error("DV_SOURCE_UNSAFE");
    const need = requiredScratchBytes(sourceStat.size, spaceMode);
    if (need === null) throw new Error("DV_LOW_SPACE");
    let free: number;
    try {
      free = await io.freeBytes(dirname(paths.raw));
    } catch {
      throw new Error("DV_LOW_SPACE");
    }
    if (!Number.isFinite(free) || free < need) throw new Error("DV_LOW_SPACE");
  }

  let timestamps: number[];
  let rpuInfo: { cmVersion: string; elType?: "MEL" | "FEL" };
  try {
    await runTool(io, "mkvextract", [file, "tracks", `${videoId}:${paths.raw}`]);
    await runTool(io, "mkvextract", [file, "timestamps_v2", `${videoId}:${paths.timestamps}`]);
    const rawStat = await io.lstat(paths.raw);
    if (!rawStat?.isFile || rawStat.isSymbolicLink || rawStat.size <= 0)
      throw new Error("DV_RAW_MISSING");
    const parsedTimestamps = parseTimestamps(await io.readFile(paths.timestamps));
    if (!parsedTimestamps?.length) throw new Error("DV_TIMESTAMPS_INVALID");
    timestamps = parsedTimestamps;
    const frameCount = timestamps.length;
    const probeFrames = parseOptionalPositiveInt(videoStream.nb_frames);
    if (probeFrames === null) throw new Error("DV_FRAME_INVALID");
    if (probeFrames !== undefined && probeFrames !== frameCount)
      throw new Error("DV_FRAME_DISAGREEMENT");
    await runTool(io, "dovi_tool", ["extract-rpu", "-i", paths.raw, "-o", paths.rpuBin]);
    const rpuStat = await io.lstat(paths.rpuBin);
    if (!rpuStat?.isFile || rpuStat.isSymbolicLink || rpuStat.size <= 0)
      throw new Error("DV_RPU_MISSING");
    await runTool(io, "dovi_tool", ["export", "-i", paths.rpuBin, "-d", `all=${paths.rpuJson}`]);
    const exported = await parseRpuExportStream(io.streamFile(paths.rpuJson), expected, frameCount);
    if (!exported) throw new Error("DV_RPU_EXPORT_INVALID");
    let summaryText = "";
    try {
      const summary = await runTool(io, "dovi_tool", ["info", "-i", paths.rpuBin, "-s"]);
      summaryText = `${summary.stdout}\n${summary.stderr}`;
    } catch {
      summaryText = "";
    }
    if (summaryText && !crossCheckRpuSummary(summaryText, frameCount, exported))
      throw new Error("DV_RPU_SUMMARY_CONTRADICTION");
    rpuInfo = {
      cmVersion: exported.cmVersion,
      ...(exported.elType ? { elType: exported.elType } : {}),
    };
  } catch {
    return unknownResult();
  }

  const flags = {
    dvProfile: side.profile,
    compatId: side.compat,
    rpu: side.rpu,
    el: side.el,
    bl: side.bl,
  };
  const frameCount = timestamps.length;
  if (expected === 5) {
    return {
      ...base,
      profile: "5",
      layer: "none",
      eligible: false,
      losses: [],
      timestamps,
      frameCount,
      flags,
      rpu: rpuInfo,
    };
  }
  if (expected === 8) {
    return {
      ...base,
      profile: "8.1",
      layer: "none",
      eligible: false,
      losses: [],
      timestamps,
      frameCount,
      flags,
      rpu: rpuInfo,
    };
  }
  if (!rpuInfo.elType) return unknownResult();
  const layer = rpuInfo.elType;
  return {
    ...base,
    profile: "7",
    layer,
    eligible: !hasTrackTags(mkv.track_tags, videoId),
    losses: layer === "FEL" ? [...FEL_LOSSES] : [...MEL_LOSSES],
    timestamps,
    frameCount,
    flags,
    rpu: rpuInfo,
  };
}

function toolVersions(io: DvIo): Promise<ToolVersions> {
  return (async () => {
    try {
      const [ffprobe, dovi, extract, merge] = await Promise.all([
        runTool(io, "ffprobe", ["-version"]),
        runTool(io, "dovi_tool", ["--version"]),
        runTool(io, "mkvextract", ["--version"]),
        runTool(io, "mkvmerge", ["--version"]),
      ]);
      const ff = ffprobe.stdout.match(/ffprobe version\s+(\S+)/);
      const dv = dovi.stdout.match(/dovi_tool[^\d]*(\d+\.\d+\.\d+)/);
      const ex = extract.stdout.match(/^mkvextract\s+v?(\d+(?:\.\d+)*)/m);
      const mm = merge.stdout.match(/^mkvmerge\s+v?(\d+(?:\.\d+)*)/m);
      if (!ff || !dv || !ex || !mm) throw new Error("DV_TOOL_VERSION_UNKNOWN");
      return {
        ffprobe: ff[1],
        dovi_tool: dv[1],
        mkvextract: ex[1],
        mkvmerge: mm[1],
      };
    } catch (error) {
      if (error instanceof Error && error.message === "DV_TOOL_VERSION_UNKNOWN") throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`DV_TOOL_UNAVAILABLE:${message}`);
    }
  })();
}

function assertConversionTools(tools: ToolVersions) {
  if (tools.dovi_tool !== DOVI_VERSION) throw new Error(`DV_TOOL_VERSION:dovi_tool:${tools.dovi_tool}`);
  if (tools.mkvextract !== MKVTOOLNIX_VERSION)
    throw new Error(`DV_TOOL_VERSION:mkvextract:${tools.mkvextract}`);
  if (tools.mkvmerge !== MKVTOOLNIX_VERSION)
    throw new Error(`DV_TOOL_VERSION:mkvmerge:${tools.mkvmerge}`);
}

function toInspection(sourceHash: string, tools: ToolVersions, result: AnalyzeResult): DvInspection {
  return {
    profile: result.profile,
    layer: result.layer,
    sourceHash,
    eligible: result.eligible,
    losses: [...result.losses],
    tools: { ...tools },
  };
}

function inspectPaths(root: string): AnalyzePaths {
  return {
    raw: join(root, ".dv-inspect-source.hevc"),
    timestamps: join(root, ".dv-inspect-video.timestamps.txt"),
    rpuBin: join(root, ".dv-inspect-rpu.bin"),
    rpuJson: join(root, ".dv-inspect-rpu.json"),
  };
}

async function cleanupPaths(io: DvIo, paths: Iterable<string>) {
  for (const path of paths) {
    try {
      await io.unlink(path);
    } catch {
      // Best effort cleanup of engine-owned scratch files only.
    }
  }
}

async function prepare(io: DvIo, source: string, workDir: string) {
  if (typeof source !== "string" || typeof workDir !== "string") throw new Error("DV_UNSAFE_PATH");
  if (!source || !workDir || source.includes("\0") || workDir.includes("\0"))
    throw new Error("DV_UNSAFE_PATH");
  if (!isAbsolute(source) || !isAbsolute(workDir)) throw new Error("DV_UNSAFE_PATH");
  const sourcePath = resolve(source);
  const workDirPath = resolve(workDir);
  const sourceLower = sourcePath.toLowerCase();
  const workLower = workDirPath.toLowerCase();
  const rootLower = resolve(STAGING_ROOT).toLowerCase();
  if (!workLower.startsWith(rootLower + sep)) throw new Error("DV_WORKDIR_OUTSIDE_STAGING");
  if (sourceLower === workLower) throw new Error("DV_UNSAFE_PATH");
  const rel = relative(workLower, sourceLower);
  if (!rel || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error("DV_SOURCE_IN_WORKDIR");

  const sourceStat = await io.lstat(sourcePath);
  if (!sourceStat) throw new Error("DV_SOURCE_MISSING");
  if (!sourceStat.isFile || sourceStat.isSymbolicLink || sourceStat.size <= 0)
    throw new Error("DV_SOURCE_UNSAFE");
  const sourceReal = await io.realpath(sourcePath);
  if (sourceReal.toLowerCase() !== sourceLower) throw new Error("DV_SOURCE_UNSAFE");

  const workStat = await io.lstat(workDirPath);
  if (!workStat) throw new Error("DV_WORKDIR_MISSING");
  if (!workStat.isDirectory || workStat.isSymbolicLink) throw new Error("DV_WORKDIR_UNSAFE");
  const workReal = await io.realpath(workDirPath);
  if (workReal.toLowerCase() !== workLower) throw new Error("DV_WORKDIR_UNSAFE");
  const entries = await io.readdir(workDirPath);
  if (entries.length) throw new Error("DV_WORKDIR_NOT_EMPTY");
  return { sourcePath, workDirPath };
}

function assertHash(hash: string, error = "DV_HASH_INVALID") {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(error);
}

export function inspectDv(source: string, workDir: string): Promise<DvInspection>;
export function inspectDv(source: string, workDir: string, io: DvIo): Promise<DvInspection>;
export async function inspectDv(
  source: string,
  workDir: string,
  io: DvIo = defaultIo,
): Promise<DvInspection> {
  const prepared = await prepare(io, source, workDir);
  const sourceHash = (await io.hashFile(prepared.sourcePath)).toLowerCase();
  assertHash(sourceHash);
  const tools = await toolVersions(io);
  const paths = inspectPaths(prepared.workDirPath);
  try {
    const result = await analyze(io, prepared.sourcePath, paths, "inspect");
    return toInspection(sourceHash, tools, result);
  } finally {
    await cleanupPaths(io, Object.values(paths));
  }
}

async function expectAbsent(io: DvIo, path: string) {
  if (await io.lstat(path)) throw new Error("DV_OUTPUT_EXISTS");
}

function appendVideoMetadata(args: string[], props: Record<string, unknown>) {
  const stringValue = (value: unknown) =>
    typeof value === "string" && value.length ? value : undefined;
  const boolValue = (value: unknown) => (typeof value === "boolean" ? value : undefined);
  const language = stringValue(props.language_ietf) ?? stringValue(props.language);
  if (language !== undefined) args.push("--language", `0:${language}`);
  const name = stringValue(props.track_name);
  if (name !== undefined) args.push("--track-name", `0:${name}`);
  const defaultTrack = boolValue(props.default_track);
  if (defaultTrack !== undefined) args.push("--default-track-flag", `0:${defaultTrack ? 1 : 0}`);
  const forced = boolValue(props.forced_track);
  if (forced !== undefined) args.push("--forced-display-flag", `0:${forced ? 1 : 0}`);
  const enabled = boolValue(props.enabled_track);
  if (enabled !== undefined) args.push("--track-enabled-flag", `0:${enabled ? 1 : 0}`);
  const flags: [string, string][] = [
    ["flag_commentary", "--commentary-flag"],
    ["flag_hearing_impaired", "--hearing-impaired-flag"],
    ["flag_visual_impaired", "--visual-impaired-flag"],
    ["flag_original", "--original-flag"],
    ["flag_text_descriptions", "--text-descriptions-flag"],
  ];
  for (const [key, option] of flags) {
    const value = boolValue(props[key]);
    if (value !== undefined) args.push(option, `0:${value ? 1 : 0}`);
  }
}

function buildMuxArgs(input: {
  outputPath: string;
  converted: string;
  videoTimestamps: string;
  source: string;
  sourceTracks: MkvTrack[];
  videoId: number;
  videoProps: Record<string, unknown>;
}) {
  const order = input.sourceTracks
    .map((track) => (track.id === input.videoId ? "0:0" : `1:${String(track.id)}`))
    .join(",");
  const args = [
    "--output",
    input.outputPath,
    "--disable-track-statistics-tags",
    "--track-order",
    order,
    "--timestamps",
    `0:${input.videoTimestamps}`,
  ];
  appendVideoMetadata(args, input.videoProps);
  args.push(input.converted, "--no-video", input.source);
  return args;
}

function failVerification(reason: string): never {
  throw new Error(`DV_VERIFY_FAILED:${reason}`);
}

function numberArraysEqual(a: number[] | undefined, b: number[] | undefined) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  );
}

function sameData(a: unknown, b: unknown) {
  return JSON.stringify(stableValue(a ?? {})) === JSON.stringify(stableValue(b ?? {}));
}

function normalizeTrackTags(value: unknown) {
  if (!isRecord(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue;
    if (Array.isArray(item) && !item.length) continue;
    if (isRecord(item) && !Object.keys(item).length) continue;
    result[key] = item;
  }
  return result;
}

function compareTrackMetadata(source: MkvTrack, output: MkvTrack) {
  if (source.type !== output.type) failVerification("track-type");
  if (source.codec !== output.codec) failVerification("track-codec");
  const sp = isRecord(source.properties) ? source.properties : {};
  const op = isRecord(output.properties) ? output.properties : {};
  if (sp.language !== undefined && sp.language !== op.language) failVerification("track-language");
  if (sp.language_ietf !== undefined && sp.language_ietf !== op.language_ietf)
    failVerification("track-language-ietf");
  const sourceName = typeof sp.track_name === "string" ? sp.track_name : "";
  const outputName = typeof op.track_name === "string" ? op.track_name : "";
  if (sourceName !== outputName) failVerification("track-name");
  for (const key of [
    "default_track",
    "forced_track",
    "enabled_track",
    "flag_commentary",
    "flag_hearing_impaired",
    "flag_visual_impaired",
    "flag_original",
    "flag_text_descriptions",
  ]) {
    if (Boolean(sp[key]) !== Boolean(op[key])) failVerification(`track-${key}`);
  }
}

function attachmentSignature(list: unknown) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (!isRecord(item)) return null;
    const attachment = item as MkvAttachment;
    return {
      file_name: attachment.file_name ?? "",
      content_type: attachment.content_type ?? "",
      size: attachment.size ?? 0,
      description: attachment.description ?? "",
    };
  });
}

function chapterCount(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.length;
  return 0;
}

function chapterSignature(xml: string) {
  const collect = (tag: string) => {
    const values: string[] = [];
    const pattern = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "g");
    for (const match of xml.matchAll(pattern)) values.push(match[1].trim());
    return values;
  };
  return {
    starts: collect("ChapterTimeStart"),
    ends: collect("ChapterTimeEnd"),
    names: collect("ChapterString"),
    languages: collect("ChapterLanguage"),
  };
}

function assertStrictOutput(output: AnalyzeResult, sourceFrames: number) {
  if (output.profile !== "8.1" || output.layer !== "none") failVerification("profile");
  if (!output.rpu) failVerification("rpu");
  if (output.frameCount !== sourceFrames || output.timestamps?.length !== sourceFrames)
    failVerification("frames");
  const flags = output.flags;
  if (flags?.dvProfile !== 8 || flags.compatId !== 1) failVerification("probe-profile");
  if (flags.el !== 0) failVerification("el-present-or-unproven");
  if (flags.rpu === 0 || flags.bl === 0) failVerification("rpu-or-bl-missing");
}

async function verifyConversion(input: {
  io: DvIo;
  sourcePath: string;
  outputPath: string;
  expectedHash: string;
  sourceHash: string;
  outputHash: string;
  source: AnalyzeResult;
  output: AnalyzeResult;
  nonVideo: MkvTrack[];
  sourceTrackTimestamps: Map<number, string>;
  outputTrackTimestamps: Map<number, string>;
  chaptersSource: string;
  chaptersOutput: string;
  sourceChapters: number;
}) {
  const { source, output } = input;
  if (!source.probe || !source.mkv || !source.videoTrack || !source.timestamps)
    failVerification("source-evidence");
  if (!output.probe || !output.mkv || !output.timestamps) failVerification("output-evidence");
  assertStrictOutput(output, source.timestamps.length);
  if (!numberArraysEqual(source.timestamps, output.timestamps)) failVerification("video-timestamps");

  const sourceDuration = Number(source.probe.format?.duration);
  const outputDuration = Number(output.probe.format?.duration);
  if (
    !Number.isFinite(outputDuration) ||
    outputDuration <= 0 ||
    Math.abs(outputDuration - sourceDuration) > 0.05
  )
    failVerification("duration");

  const sourceTracks = source.mkv.tracks as MkvTrack[];
  const outputTracks = output.mkv.tracks as MkvTrack[];
  if (outputTracks.length !== sourceTracks.length) failVerification("track-count");
  let outputVideo: MkvTrack | undefined;
  for (let i = 0; i < sourceTracks.length; i++) {
    const expected = sourceTracks[i];
    const actual = outputTracks[i];
    if (!actual) failVerification("track-missing");
    if (expected.id === source.videoTrack.id) {
      if (actual.type !== "video" || actual.codec !== "hevc") failVerification("video-track");
      compareTrackMetadata(source.videoTrack, actual);
      outputVideo = actual;
    } else {
      compareTrackMetadata(expected, actual);
    }
  }
  if (!outputVideo) failVerification("video-track");

  if (
    !sameData(attachmentSignature(source.mkv.attachments), attachmentSignature(output.mkv.attachments))
  )
    failVerification("attachments");
  if (!sameData(source.mkv.global_tags ?? {}, output.mkv.global_tags ?? {}))
    failVerification("global-tags");
  const sourceTrackTags = normalizeTrackTags(source.mkv.track_tags);
  if (!sameData(sourceTrackTags, normalizeTrackTags(output.mkv.track_tags)))
    failVerification("track-tags");
  if (hasTrackTags(output.mkv.track_tags, outputVideo.id as number)) failVerification("video-tags");

  for (const sourceTrack of input.nonVideo) {
    const sourcePath = input.sourceTrackTimestamps.get(sourceTrack.id as number);
    const outputPath = input.outputTrackTimestamps.get(sourceTrack.id as number);
    if (!sourcePath || !outputPath) failVerification("track-timestamps-missing");
    const sourceTs = parseTimestamps(await input.io.readFile(sourcePath));
    const outputTs = parseTimestamps(await input.io.readFile(outputPath));
    if (!sourceTs || !outputTs || !numberArraysEqual(sourceTs, outputTs))
      failVerification(`track-timestamps-${String(sourceTrack.id)}`);
  }

  const outputChapters = chapterCount(output.mkv.chapters);
  if (outputChapters !== input.sourceChapters) failVerification("chapter-count");
  if (input.sourceChapters > 0) {
    const sourceXml = chapterSignature(await input.io.readFile(input.chaptersSource));
    const outputXml = chapterSignature(await input.io.readFile(input.chaptersOutput));
    if (!sourceXml.starts.length || !sameData(sourceXml, outputXml)) failVerification("chapters");
  }

  const currentSourceHash = (await input.io.hashFile(input.sourcePath)).toLowerCase();
  if (currentSourceHash !== input.expectedHash) throw new Error("SOURCE_CHANGED");
  const currentOutputHash = (await input.io.hashFile(input.outputPath)).toLowerCase();
  if (currentOutputHash !== input.outputHash) failVerification("output-hash");
  if (input.outputHash === input.sourceHash) failVerification("hash-unchanged");
}

export function convertDv(source: string, workDir: string, expectedHash: string): Promise<DvConversion>;
export function convertDv(
  source: string,
  workDir: string,
  expectedHash: string,
  io: DvIo,
): Promise<DvConversion>;
export async function convertDv(
  source: string,
  workDir: string,
  expectedHash: string,
  io: DvIo = defaultIo,
): Promise<DvConversion> {
  if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash))
    throw new Error("DV_EXPECTED_HASH_INVALID");
  const expected = expectedHash.toLowerCase();
  const prepared = await prepare(io, source, workDir);
  const sourceHash = (await io.hashFile(prepared.sourcePath)).toLowerCase();
  assertHash(sourceHash);
  if (sourceHash !== expected) throw new Error("SOURCE_HASH_MISMATCH");

  const tools = await toolVersions(io);
  assertConversionTools(tools);

  const root = prepared.workDirPath;
  const paths: AnalyzePaths = {
    raw: join(root, "source.hevc"),
    timestamps: join(root, "source.video.timestamps.txt"),
    rpuBin: join(root, "source.rpu.bin"),
    rpuJson: join(root, "source.rpu.json"),
  };
  const converted = join(root, "converted.hevc");
  const verifyPaths: AnalyzePaths = {
    raw: join(root, "verify-output.hevc"),
    timestamps: join(root, "verify-output.video.timestamps.txt"),
    rpuBin: join(root, "verify-output.rpu.bin"),
    rpuJson: join(root, "verify-output.rpu.json"),
  };
  const chaptersSource = join(root, "source.chapters.xml");
  const chaptersOutput = join(root, "output.chapters.xml");
  const created = new Set<string>([
    ...Object.values(paths),
    ...Object.values(verifyPaths),
    converted,
    chaptersSource,
    chaptersOutput,
  ]);

  let sourceAnalysis: AnalyzeResult;
  try {
    sourceAnalysis = await analyze(io, prepared.sourcePath, paths, "convert");
  } catch (error) {
    await cleanupPaths(io, created);
    throw error;
  }
  const inspection = toInspection(sourceHash, tools, sourceAnalysis);
  if (
    sourceAnalysis.profile !== "7" ||
    !sourceAnalysis.eligible ||
    (sourceAnalysis.layer !== "MEL" && sourceAnalysis.layer !== "FEL")
  ) {
    await cleanupPaths(io, created);
    throw new Error(`DV_NOT_ELIGIBLE:${inspection.profile}/${inspection.layer}`);
  }
  if (
    !sourceAnalysis.mkv ||
    !sourceAnalysis.probe ||
    !sourceAnalysis.videoTrack ||
    !sourceAnalysis.videoProps ||
    !sourceAnalysis.timestamps
  ) {
    await cleanupPaths(io, created);
    throw new Error("DV_NOT_ELIGIBLE:incomplete-evidence");
  }

  const mkv = sourceAnalysis.mkv;
  const sourceTracks = mkv.tracks as MkvTrack[];
  const videoTrack = sourceAnalysis.videoTrack;
  const videoId = videoTrack.id as number;
  const nonVideo = sourceTracks.filter((track) => track.id !== videoId);
  const sourceTrackTimestamps = new Map<number, string>();
  for (const track of nonVideo) {
    const path = join(root, `source-track-${String(track.id)}.timestamps.txt`);
    sourceTrackTimestamps.set(track.id as number, path);
    created.add(path);
  }
  const sourceChapters = chapterCount(mkv.chapters);

  for (const track of nonVideo) {
    const path = sourceTrackTimestamps.get(track.id as number) as string;
    await expectAbsent(io, path);
    await runTool(io, "mkvextract", [
      prepared.sourcePath,
      "timestamps_v2",
      `${String(track.id)}:${path}`,
    ]);
  }
  if (sourceChapters > 0) {
    await expectAbsent(io, chaptersSource);
    await runTool(io, "mkvextract", [prepared.sourcePath, "chapters", chaptersSource]);
  }

  await expectAbsent(io, converted);
  await runTool(io, "dovi_tool", ["-m", "2", "convert", "--discard", "-i", paths.raw, "-o", converted]);
  const convertedStat = await io.lstat(converted);
  if (!convertedStat?.isFile || convertedStat.isSymbolicLink || convertedStat.size <= 0)
    throw new Error("DV_CONVERT_OUTPUT_MISSING");

  const outputPath = join(root, `candidate-${sourceHash.slice(0, 12)}-${randomUUID()}.mkv`);
  if (outputPath.toLowerCase() === prepared.sourcePath.toLowerCase())
    throw new Error("DV_OUTPUT_CONFLICT");
  created.add(outputPath);
  await expectAbsent(io, outputPath);
  const muxArgs = buildMuxArgs({
    outputPath,
    converted,
    videoTimestamps: paths.timestamps,
    source: prepared.sourcePath,
    sourceTracks,
    videoId,
    videoProps: sourceAnalysis.videoProps,
  });
  await runTool(io, "mkvmerge", muxArgs);
  const outputStat = await io.lstat(outputPath);
  if (!outputStat?.isFile || outputStat.isSymbolicLink || outputStat.size <= 0)
    failVerification("output-missing");
  const outputHash = (await io.hashFile(outputPath)).toLowerCase();
  assertHash(outputHash, "DV_VERIFY_FAILED:output-hash");
  if (outputHash === sourceHash) failVerification("hash-unchanged");

  const outputAnalysis = await analyze(io, outputPath, verifyPaths);
  assertStrictOutput(outputAnalysis, sourceAnalysis.timestamps.length);
  if (!outputAnalysis.mkv || !outputAnalysis.timestamps) failVerification("output-evidence");
  const outputTracks = outputAnalysis.mkv.tracks as MkvTrack[];
  if (outputTracks.length !== sourceTracks.length) failVerification("track-count");
  const outputTrackTimestamps = new Map<number, string>();
  for (const sourceTrack of nonVideo) {
    const index = sourceTracks.findIndex((track) => track.id === sourceTrack.id);
    const outputTrack = outputTracks[index];
    if (!outputTrack) failVerification("track-missing");
    const path = join(root, `output-track-${String(outputTrack.id)}.timestamps.txt`);
    outputTrackTimestamps.set(sourceTrack.id as number, path);
    created.add(path);
    await expectAbsent(io, path);
    await runTool(io, "mkvextract", [outputPath, "timestamps_v2", `${String(outputTrack.id)}:${path}`]);
  }
  if (sourceChapters > 0) {
    await expectAbsent(io, chaptersOutput);
    await runTool(io, "mkvextract", [outputPath, "chapters", chaptersOutput]);
  }

  await verifyConversion({
    io,
    sourcePath: prepared.sourcePath,
    outputPath,
    expectedHash: expected,
    sourceHash,
    outputHash,
    source: sourceAnalysis,
    output: outputAnalysis,
    nonVideo,
    sourceTrackTimestamps,
    outputTrackTimestamps,
    chaptersSource,
    chaptersOutput,
    sourceChapters,
  });

  const removable = [...created].filter((path) => path.toLowerCase() !== outputPath.toLowerCase());
  await cleanupPaths(io, removable);
  return { output: outputPath, outputHash, inspection };
}
