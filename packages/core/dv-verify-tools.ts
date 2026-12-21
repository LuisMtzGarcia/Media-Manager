import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export class DvToolError extends Error {
  constructor() {
    super("DV verification tool failed");
    this.name = "DvToolError";
  }
}

export type ToolName = "ffprobe" | "ffmpeg" | "mediainfo" | "mkvmerge" | "mkvextract" | "dovi";
export type RunOptions = { timeoutMs: number; maxBuffer: number };
export type DvRunner = (
  tool: ToolName,
  args: string[],
  options: RunOptions,
) => Promise<{ stdout: string; stderr: string }>;

export type TrackKind = "video" | "audio" | "subtitle";
export interface ProbeTrack {
  id?: number;
  kind: TrackKind;
  order: number;
  codec: string;
  language?: string;
  title?: string;
  forced?: boolean;
  default?: boolean;
  channels?: number;
  sampleRate?: number;
}
export interface ProbeVideo extends ProbeTrack {
  kind: "video";
  width: number;
  height: number;
  pixFmt?: string;
  bitDepth?: number;
  colorTransfer?: string;
  colorPrimaries?: string;
  colorMatrix?: string;
  defaultDurationNs?: number;
  dvProfile?: number;
  dvLevel?: number;
  dvBlCompatId?: number;
  elPresent?: boolean;
  rpuPresent?: boolean;
  blPresent?: boolean;
}
export interface ProbeChapter {
  startNs: number;
  endNs: number;
  title?: string;
  language?: string;
}
export interface FfprobeView {
  durationNs: number;
  video: ProbeVideo;
  audio: ProbeTrack[];
  subtitles: ProbeTrack[];
  tracks: ProbeTrack[];
  chapters: ProbeChapter[];
}
export interface MediaInfoView {
  durationNs: number;
  video: ProbeVideo;
  audio: ProbeTrack[];
  subtitles: ProbeTrack[];
}
export interface MkvmergeView {
  durationNs: number;
  tracks: ProbeTrack[];
  video: ProbeVideo;
  chapters: number;
}
export interface Inspection {
  ffprobe: FfprobeView;
  mediainfo: MediaInfoView;
  mkvmerge: MkvmergeView;
}
export interface RpuSummary {
  frames: number;
  validFrames: number;
  dmVersion: string;
  cmV29Count?: number;
  cmV40Count?: number;
}
export interface RpuFrameInfo {
  doviProfile: number;
  elType?: "MEL" | "FEL" | "NONE";
}
export interface FrameHashes {
  count: number;
  digest: string;
  firstHash: string;
  lastHash: string;
}
export interface TimestampSpec {
  id: number;
  out: string;
}
export interface RpuSequenceHash {
  bytes: number;
  sha256: string;
}
export interface DvTools {
  inspect(file: string): Promise<Inspection>;
  extractRpu(file: string, out: string): Promise<void>;
  extractNormalizedRpu(file: string, out: string): Promise<void>;
  rpuSequenceHash(rpu: string): Promise<RpuSequenceHash>;
  rpuSummary(rpu: string): Promise<RpuSummary>;
  rpuFrameInfo(rpu: string, frame: number): Promise<RpuFrameInfo>;
  frameHashes(file: string): Promise<FrameHashes>;
  packetHashes(file: string): Promise<string[]>;
  timestamps(file: string, specs: TimestampSpec[]): Promise<number[][]>;
}
export interface DvFs {
  checkFile(path: string): Promise<"file" | "missing" | "invalid">;
  checkEmptyDir(path: string): Promise<boolean>;
  hashFile(path: string): Promise<string>;
  remove(path: string): Promise<void>;
}

const MAX_FRAMES = 2_000_000;
const MAX_TIMESTAMPS = 5_000_000;
const MAX_TIMESTAMP_BYTES = 128 * 1024 ** 2;
const MAX_FRAME_HASH_BYTES = 256 * 1024 ** 2;
const MAX_STREAM_HASH_BYTES = 8 * 1024 ** 2;
const MAX_RPU_SUMMARY_BYTES = 8 * 1024 ** 2;
const MAX_RPU_FRAME_BYTES = 16 * 1024 ** 2;
const MAX_RPU_SEQUENCE_BYTES = 2 * 1024 ** 3;
const MAX_PROBE_BYTES = 64 * 1024 ** 2;

const TOOLS: Record<ToolName, string> = {
  ffprobe: resolve(".tools/jellyfin/ffprobe.exe"),
  ffmpeg: resolve(".tools/jellyfin/ffmpeg.exe"),
  mediainfo: resolve(".tools/mi/MediaInfo.exe"),
  mkvmerge: resolve(".tools/mkv/mkvtoolnix/mkvmerge.exe"),
  mkvextract: resolve(".tools/mkv/mkvtoolnix/mkvextract.exe"),
  dovi: resolve(".tools/dovi/dovi_tool.exe"),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asInteger(value: unknown): number | undefined {
  const parsed = asNumber(value);
  return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
}

function asFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 0 ? false : value === 1 ? true : undefined;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes"].includes(normalized)) return true;
    if (["0", "false", "no"].includes(normalized)) return false;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizedLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "" ? undefined : normalized;
}

function normalizedTitle(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizedCodecVideo(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (
    normalized === "hevc" ||
    normalized === "h265" ||
    normalized === "h.265" ||
    normalized === "hevc/h.265" ||
    normalized.includes("hevc")
  )
    return "hevc";
  return normalized;
}

function normalizedTransfer(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "pq" || normalized.includes("2084") || normalized === "smpte2084")
    return "smpte2084";
  if (normalized === "hlg" || normalized.includes("arib-std-b67")) return "arib-std-b67";
  return normalized;
}

function normalizedPrimaries(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes("2020")) return "bt2020";
  if (normalized.includes("709")) return "bt709";
  return normalized;
}

function normalizedMatrix(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes("2020")) {
    if (normalized.includes("non") || normalized.includes("nc")) return "bt2020nc";
    return "bt2020";
  }
  if (normalized.includes("709")) return "bt709";
  return normalized;
}

function bitDepthFromPixFmt(pixFmt: string | undefined): number | undefined {
  if (!pixFmt) return undefined;
  if (/^p0?10(?:le|be)?$/i.test(pixFmt)) return 10;
  const match = /(\d{2})(?:le|be)$/i.exec(pixFmt);
  if (match) {
    const bits = Number(match[1]);
    if ([8, 9, 10, 12, 14, 16].includes(bits)) return bits;
  }
  return undefined;
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new DvToolError();
  return value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as unknown;
      } catch {
        throw new DvToolError();
      }
    }
    throw new DvToolError();
  }
}

function chaptersFromFfprobe(value: unknown): ProbeChapter[] {
  if (!Array.isArray(value)) throw new DvToolError();
  return value.map((entry) => {
    const chapter = requireObject(entry);
    const start = asNumber(chapter.start_time);
    const end = asNumber(chapter.end_time);
    if (start === undefined || end === undefined || start < 0 || end < start) throw new DvToolError();
    const startNs = Math.round(start * 1e9);
    const endNs = Math.round(end * 1e9);
    if (!Number.isSafeInteger(startNs) || !Number.isSafeInteger(endNs)) throw new DvToolError();
    const tags = isRecord(chapter.tags) ? chapter.tags : undefined;
    return {
      startNs,
      endNs,
      ...(tags && asString(tags.title) !== undefined ? { title: tags.title as string } : {}),
      ...(tags && normalizedLanguage(tags.language) !== undefined
        ? { language: normalizedLanguage(tags.language) }
        : {}),
    };
  });
}

export function parseFfprobe(text: string): FfprobeView {
  const root = requireObject(parseJson(text));
  const format = requireObject(root.format);
  const seconds = asNumber(format.duration);
  if (seconds === undefined || seconds <= 0) throw new DvToolError();
  const durationNs = Math.round(seconds * 1e9);
  if (!Number.isSafeInteger(durationNs) || durationNs <= 0) throw new DvToolError();
  if (!Array.isArray(root.streams)) throw new DvToolError();
  const streams = root.streams.map(requireObject);
  const videoStreams = streams.filter((stream) => stream.codec_type === "video");
  if (videoStreams.length !== 1) throw new DvToolError();
  const rawVideo = videoStreams[0];
  const videoCodec = normalizedCodecVideo(rawVideo.codec_name);
  const width = asInteger(rawVideo.width);
  const height = asInteger(rawVideo.height);
  if (!videoCodec || width === undefined || width <= 0 || height === undefined || height <= 0)
    throw new DvToolError();
  const pixFmt = asString(rawVideo.pix_fmt);
  const declaredBitDepth = asInteger(rawVideo.bits_per_raw_sample);
  const bitDepth = declaredBitDepth ?? bitDepthFromPixFmt(pixFmt);
  const sideData = Array.isArray(rawVideo.side_data_list)
    ? rawVideo.side_data_list.filter(isRecord)
    : [];
  const dvEntries = sideData.filter((entry) => entry.dv_profile !== undefined);
  if (dvEntries.length > 1) throw new DvToolError();
  const dv = dvEntries[0];
  let dvFields: Partial<ProbeVideo> = {};
  if (dv) {
    const dvProfile = asInteger(dv.dv_profile);
    if (dvProfile === undefined) throw new DvToolError();
    dvFields = {
      dvProfile,
      ...(asInteger(dv.dv_level) !== undefined ? { dvLevel: asInteger(dv.dv_level) } : {}),
      ...(asInteger(dv.dv_bl_signal_compatibility_id) !== undefined
        ? { dvBlCompatId: asInteger(dv.dv_bl_signal_compatibility_id) }
        : {}),
      ...(asFlag(dv.el_present_flag) !== undefined ? { elPresent: asFlag(dv.el_present_flag) } : {}),
      ...(asFlag(dv.rpu_present_flag) !== undefined ? { rpuPresent: asFlag(dv.rpu_present_flag) } : {}),
      ...(asFlag(dv.bl_present_flag) !== undefined ? { blPresent: asFlag(dv.bl_present_flag) } : {}),
    };
  }
  const video: ProbeVideo = {
    kind: "video",
    order: 0,
    codec: videoCodec,
    width,
    height,
    ...(pixFmt !== undefined ? { pixFmt } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    ...(normalizedTransfer(rawVideo.color_transfer) !== undefined
      ? { colorTransfer: normalizedTransfer(rawVideo.color_transfer) }
      : {}),
    ...(normalizedPrimaries(rawVideo.color_primaries) !== undefined
      ? { colorPrimaries: normalizedPrimaries(rawVideo.color_primaries) }
      : {}),
    ...(normalizedMatrix(rawVideo.color_space) !== undefined
      ? { colorMatrix: normalizedMatrix(rawVideo.color_space) }
      : {}),
    ...dvFields,
  };
  const audio: ProbeTrack[] = [];
  const subtitles: ProbeTrack[] = [];
  const tracks: ProbeTrack[] = [];
  let order = 0;
  for (const stream of streams) {
    const kind =
      stream.codec_type === "video"
        ? "video"
        : stream.codec_type === "audio"
          ? "audio"
          : stream.codec_type === "subtitle"
            ? "subtitle"
            : undefined;
    if (!kind) continue;
    const codec = asString(stream.codec_name)?.toLowerCase();
    if (!codec) throw new DvToolError();
    const tags = isRecord(stream.tags) ? stream.tags : undefined;
    const disposition = isRecord(stream.disposition) ? stream.disposition : undefined;
    const forced = disposition ? asFlag(disposition.forced) : undefined;
    const isDefault = disposition ? asFlag(disposition.default) : undefined;
    if (kind !== "video" && (!disposition || forced === undefined || isDefault === undefined))
      throw new DvToolError();
    const track: ProbeTrack = {
      kind,
      order: order++,
      codec: kind === "video" ? "hevc" : codec,
      ...(tags && normalizedLanguage(tags.language) !== undefined
        ? { language: normalizedLanguage(tags.language) }
        : {}),
      ...(tags && normalizedTitle(tags.title) !== undefined
        ? { title: normalizedTitle(tags.title) }
        : {}),
      ...(forced !== undefined ? { forced } : {}),
      ...(isDefault !== undefined ? { default: isDefault } : {}),
    };
    if (kind === "audio") {
      const channels = asInteger(stream.channels);
      const sampleRate = asInteger(stream.sample_rate);
      if (channels === undefined || channels <= 0 || sampleRate === undefined || sampleRate <= 0)
        throw new DvToolError();
      audio.push({ ...track, channels, sampleRate });
    } else if (kind === "subtitle") subtitles.push(track);
    tracks.push(track);
  }
  const chapters = chaptersFromFfprobe(root.chapters);
  return { durationNs, video, audio, subtitles, tracks, chapters };
}

function mediaInfoTracks(root: Record<string, unknown>): Record<string, unknown>[] {
  const media = requireObject(root.media);
  if (!Array.isArray(media.track)) throw new DvToolError();
  return media.track.map(requireObject);
}

function parseMediaInfoCodec(value: unknown): string | undefined {
  const text = asString(value);
  return text?.trim().toLowerCase();
}

function parseMediaInfoDv(track: Record<string, unknown>): Partial<ProbeVideo> {
  const hdrFormat = asString(track.HDR_Format) ?? "";
  const profileText = asString(track.HDR_Format_Profile);
  if (!/dolby\s*vision/i.test(hdrFormat) && !(profileText && /dv(?:he|h1|av)/i.test(profileText)))
    return {};
  if (!profileText) throw new DvToolError();
  const match = /dv[a-z0-9]+\.(\d{1,2})(?:\.(\d{1,2}))?/i.exec(profileText);
  if (!match) throw new DvToolError();
  const dvProfile = Number(match[1]);
  if (!Number.isInteger(dvProfile) || dvProfile <= 0) throw new DvToolError();
  const dvLevel = match[2] !== undefined ? Number(match[2]) : undefined;
  const compatibility = asString(track.HDR_Format_Compatibility)?.trim().toLowerCase() ?? "";
  let dvBlCompatId: number | undefined;
  if (/\bhlg\b/.test(compatibility)) dvBlCompatId = 4;
  else if (/\bhdr10\b/.test(compatibility) && !/\bhdr10\+/.test(compatibility)) dvBlCompatId = 1;
  return {
    dvProfile,
    ...(dvLevel !== undefined && Number.isInteger(dvLevel) ? { dvLevel } : {}),
    ...(dvBlCompatId !== undefined ? { dvBlCompatId } : {}),
  };
}

export function parseMediaInfo(text: string): MediaInfoView {
  const root = requireObject(parseJson(text));
  const tracks = mediaInfoTracks(root);
  const general = tracks.filter((track) => track["@type"] === "General");
  if (general.length !== 1) throw new DvToolError();
  const seconds = asNumber(general[0].Duration);
  if (seconds === undefined || seconds <= 0) throw new DvToolError();
  const durationNs = Math.round(seconds * 1e9);
  if (!Number.isSafeInteger(durationNs) || durationNs <= 0) throw new DvToolError();
  const videoTracks = tracks.filter((track) => track["@type"] === "Video");
  if (videoTracks.length !== 1) throw new DvToolError();
  const mv = videoTracks[0];
  const codec = normalizedCodecVideo(asString(mv.Format));
  const width = asInteger(mv.Width);
  const height = asInteger(mv.Height);
  const bitDepth = asInteger(mv.BitDepth);
  if (!codec || width === undefined || width <= 0 || height === undefined || height <= 0)
    throw new DvToolError();
  if (bitDepth === undefined || bitDepth <= 0) throw new DvToolError();
  const video: ProbeVideo = {
    kind: "video",
    order: 0,
    codec,
    width,
    height,
    bitDepth,
    ...(normalizedTransfer(mv.transfer_characteristics) !== undefined
      ? { colorTransfer: normalizedTransfer(mv.transfer_characteristics) }
      : {}),
    ...(normalizedPrimaries(mv.colour_primaries) !== undefined
      ? { colorPrimaries: normalizedPrimaries(mv.colour_primaries) }
      : {}),
    ...(normalizedMatrix(mv.matrix_coefficients) !== undefined
      ? { colorMatrix: normalizedMatrix(mv.matrix_coefficients) }
      : {}),
    ...parseMediaInfoDv(mv),
  };
  const audio: ProbeTrack[] = [];
  const subtitles: ProbeTrack[] = [];
  for (const track of tracks) {
    if (track["@type"] !== "Audio" && track["@type"] !== "Text") continue;
    const kind = track["@type"] === "Audio" ? "audio" : "subtitle";
    const parsedCodec = parseMediaInfoCodec(track.Format);
    if (!parsedCodec) throw new DvToolError();
    const parsed: ProbeTrack = {
      kind,
      order: kind === "audio" ? audio.length : subtitles.length,
      codec: parsedCodec,
      ...(normalizedLanguage(track.Language) !== undefined
        ? { language: normalizedLanguage(track.Language) }
        : {}),
      ...(normalizedTitle(track.Title) !== undefined ? { title: normalizedTitle(track.Title) } : {}),
      ...(asFlag(track.Forced) !== undefined ? { forced: asFlag(track.Forced) } : {}),
      ...(asFlag(track.Default) !== undefined ? { default: asFlag(track.Default) } : {}),
    };
    if (kind === "audio") {
      const channels = asInteger(track.Channels);
      const sampleRate = asInteger(track.SamplingRate);
      if (channels === undefined || channels <= 0 || sampleRate === undefined || sampleRate <= 0)
        throw new DvToolError();
      audio.push({ ...parsed, channels, sampleRate });
    } else {
      subtitles.push(parsed);
    }
  }
  return { durationNs, video, audio, subtitles };
}

function propertyLookup(properties: Record<string, unknown>, names: string[]): unknown {
  const keys = Object.keys(properties);
  for (const name of names) {
    const exact = keys.find((key) => key.toLowerCase() === name.toLowerCase());
    if (exact !== undefined) return properties[exact];
  }
  return undefined;
}

export function parseMkvmerge(text: string): MkvmergeView {
  const root = requireObject(parseJson(text));
  if (root.errors !== undefined) {
    if (!Array.isArray(root.errors) || root.errors.length > 0) throw new DvToolError();
  }
  const container = requireObject(root.container);
  if (container.recognized === false || container.supported === false) throw new DvToolError();
  const containerProperties = requireObject(container.properties);
  const durationNs = asInteger(containerProperties.duration);
  if (durationNs === undefined || durationNs <= 0) throw new DvToolError();
  if (!Array.isArray(root.tracks)) throw new DvToolError();
  const rawTracks = root.tracks.map(requireObject);
  const tracks: ProbeTrack[] = [];
  let video: ProbeVideo | undefined;
  const ids = new Set<number>();
  for (const raw of rawTracks) {
    const kind =
      raw.type === "video"
        ? "video"
        : raw.type === "audio"
          ? "audio"
          : raw.type === "subtitles"
            ? "subtitle"
            : undefined;
    if (!kind) continue;
    const id = asInteger(raw.id);
    if (id === undefined || id < 0 || ids.has(id)) throw new DvToolError();
    ids.add(id);
    const properties = isRecord(raw.properties) ? raw.properties : {};
    const language = normalizedLanguage(propertyLookup(properties, ["language", "language_ietf"]));
    const title = normalizedTitle(propertyLookup(properties, ["track_name", "name", "title"]));
    const forced = asFlag(propertyLookup(properties, ["forced_track", "forced"]));
    const isDefault = asFlag(propertyLookup(properties, ["default_track", "default"]));
    const rawCodec = propertyLookup(properties, ["codec_id"]) ?? raw.codec;
    if (rawCodec === undefined) throw new DvToolError();
    if (kind === "video") {
      const fromCodecId = normalizedCodecVideo(propertyLookup(properties, ["codec_id"]));
      const fromName = normalizedCodecVideo(raw.codec);
      if (
        (fromCodecId !== undefined && fromCodecId !== "hevc") ||
        (fromName !== undefined && fromName !== "hevc") ||
        (fromCodecId === undefined && fromName === undefined)
      )
        throw new DvToolError();
      if (video) throw new DvToolError();
      const width = asInteger(propertyLookup(properties, ["pixel_width"]));
      const height = asInteger(propertyLookup(properties, ["pixel_height"]));
      let parsedWidth = width;
      let parsedHeight = height;
      if (parsedWidth === undefined || parsedHeight === undefined) {
        const dims =
          asString(propertyLookup(properties, ["pixel_dimensions"])) ??
          asString(propertyLookup(properties, ["display_dimensions"]));
        const match = dims ? /^(\d+)x(\d+)$/i.exec(dims.trim()) : null;
        if (!match) throw new DvToolError();
        parsedWidth = Number(match[1]);
        parsedHeight = Number(match[2]);
      }
      if (
        parsedWidth === undefined ||
        parsedHeight === undefined ||
        parsedWidth <= 0 ||
        parsedHeight <= 0
      )
        throw new DvToolError();
      const defaultDuration = asInteger(
        propertyLookup(properties, ["default_duration", "default_duration_ns"]),
      );
      const bitDepth = asInteger(propertyLookup(properties, ["bits_per_raw_sample", "bit_depth"]));
      const colorTransfer = normalizedTransfer(
        propertyLookup(properties, ["transfer_characteristics", "colour_transfer_characteristics"]),
      );
      const colorPrimaries = normalizedPrimaries(
        propertyLookup(properties, ["colour_primaries", "color_primaries"]),
      );
      const colorMatrix = normalizedMatrix(
        propertyLookup(properties, ["matrix_coefficients", "colour_matrix_coefficients"]),
      );
      const dvProfile = asInteger(propertyLookup(properties, ["dolby_vision_profile", "dv_profile"]));
      const dvBlCompatId = asInteger(
        propertyLookup(properties, ["dv_bl_signal_compatibility_id", "dolby_vision_compatibility_id"]),
      );
      const elPresent = asFlag(propertyLookup(properties, ["el_present", "el_present_flag"]));
      const rpuPresent = asFlag(propertyLookup(properties, ["rpu_present", "rpu_present_flag"]));
      const blPresent = asFlag(propertyLookup(properties, ["bl_present", "bl_present_flag"]));
      video = {
        id,
        kind: "video",
        order: tracks.length,
        codec: "hevc",
        width: parsedWidth,
        height: parsedHeight,
        ...(defaultDuration !== undefined && defaultDuration > 0
          ? { defaultDurationNs: defaultDuration }
          : {}),
        ...(bitDepth !== undefined && bitDepth > 0 ? { bitDepth } : {}),
        ...(colorTransfer !== undefined ? { colorTransfer } : {}),
        ...(colorPrimaries !== undefined ? { colorPrimaries } : {}),
        ...(colorMatrix !== undefined ? { colorMatrix } : {}),
        ...(dvProfile !== undefined ? { dvProfile } : {}),
        ...(dvBlCompatId !== undefined ? { dvBlCompatId } : {}),
        ...(elPresent !== undefined ? { elPresent } : {}),
        ...(rpuPresent !== undefined ? { rpuPresent } : {}),
        ...(blPresent !== undefined ? { blPresent } : {}),
        ...(forced !== undefined ? { forced } : {}),
        ...(isDefault !== undefined ? { default: isDefault } : {}),
      };
      tracks.push(video);
    } else {
      const codec = String(rawCodec).trim().toLowerCase();
      if (!codec) throw new DvToolError();
      const track: ProbeTrack = {
        id,
        kind,
        order: tracks.length,
        codec,
        ...(language !== undefined ? { language } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(forced !== undefined ? { forced } : {}),
        ...(isDefault !== undefined ? { default: isDefault } : {}),
      };
      if (kind === "audio") {
        const channels = asInteger(propertyLookup(properties, ["audio_channels", "channels"]));
        const sampleRate = asInteger(
          propertyLookup(properties, [
            "audio_sampling_rate",
            "audio_sampling_frequency",
            "sampling_frequency",
            "sample_rate",
          ]),
        );
        if (channels !== undefined) track.channels = channels;
        if (sampleRate !== undefined) track.sampleRate = sampleRate;
      }
      tracks.push(track);
    }
  }
  if (!video) throw new DvToolError();
  let chapters: number;
  if (typeof root.chapters === "number") {
    if (!Number.isInteger(root.chapters) || root.chapters < 0) throw new DvToolError();
    chapters = root.chapters;
  } else if (Array.isArray(root.chapters)) {
    chapters = root.chapters.length;
  } else {
    throw new DvToolError();
  }
  return {
    durationNs,
    tracks,
    video,
    chapters,
  };
}

export function parseRpuSummary(text: string): RpuSummary {
  if (!text.includes("Summary:")) throw new DvToolError();
  const validMatch = /Number of valid RPUs parsed:\s*(\d+)/.exec(text);
  const framesMatch = /^\s*Frames:\s*(\d+)\s*$/m.exec(text);
  const dmMatch = /^\s*DM version:\s*([^\r\n]+?)\s*$/m.exec(text);
  if (!validMatch || !framesMatch || !dmMatch) throw new DvToolError();
  const validFrames = Number(validMatch[1]);
  const frames = Number(framesMatch[1]);
  const dmVersion = dmMatch[1].trim();
  if (
    !Number.isSafeInteger(frames) ||
    frames <= 0 ||
    !Number.isSafeInteger(validFrames) ||
    validFrames < 0 ||
    validFrames !== frames ||
    dmVersion === ""
  )
    throw new DvToolError();
  const cm29 = /v2\.9 count:\s*(\d+)/.exec(text);
  const cm40 = /v4\.0 count:\s*(\d+)/.exec(text);
  return {
    frames,
    validFrames,
    dmVersion,
    ...(cm29 ? { cmV29Count: Number(cm29[1]) } : {}),
    ...(cm40 ? { cmV40Count: Number(cm40[1]) } : {}),
  };
}

export function parseRpuFrameInfo(text: string): RpuFrameInfo {
  const root = requireObject(parseJson(text));
  const profile = asInteger(root.dovi_profile);
  if (profile === undefined || profile <= 0) throw new DvToolError();
  const header = root.header ?? root.rpu_data_header;
  if (!isRecord(header)) throw new DvToolError();
  if (header.vdr_rpu_profile !== undefined) {
    const vdrProfile = asInteger(header.vdr_rpu_profile);
    if (vdrProfile !== 1) throw new DvToolError();
  }
  if (header.rpu_type !== undefined) {
    const rpuType = asInteger(header.rpu_type);
    if (rpuType !== 2) throw new DvToolError();
  }
  const rawElType = root.el_type;
  let elType: RpuFrameInfo["elType"];
  if (typeof rawElType === "string") {
    const normalized = rawElType.trim().toUpperCase();
    if (normalized === "MEL" || normalized === "FEL") elType = normalized;
    else if (normalized === "NONE" || normalized === "NULL" || normalized === "") elType = "NONE";
  }
  return { doviProfile: profile, ...(elType !== undefined ? { elType } : {}) };
}

function parseHex64(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new DvToolError();
  return normalized;
}

export function parseFrameHashOutput(text: string): FrameHashes {
  const digest = createHash("sha256");
  let count = 0;
  let firstHash = "";
  let lastHash = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(",").map((field) => field.trim());
    if (fields.length !== 6) throw new DvToolError();
    const [stream, dts, pts, duration, size, hash] = fields;
    if (
      !/^\d+$/.test(stream) ||
      !/^-?\d+$/.test(dts) ||
      !/^-?\d+$/.test(pts) ||
      !/^-?\d+$/.test(duration) ||
      !/^\d+$/.test(size) ||
      Number(size) <= 0
    )
      throw new DvToolError();
    const normalizedHash = parseHex64(hash);
    count++;
    if (count > MAX_FRAMES) throw new DvToolError();
    if (!firstHash) firstHash = normalizedHash;
    lastHash = normalizedHash;
    digest.update(normalizedHash);
    digest.update(":");
    digest.update(size);
    digest.update("\n");
  }
  if (count === 0) throw new DvToolError();
  return {
    count,
    digest: digest.digest("hex"),
    firstHash,
    lastHash,
  };
}

export function parseStreamHashOutput(text: string): string[] {
  const hashes: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const matches = line.match(/[0-9a-fA-F]{64}/g);
    if (matches?.length !== 1) throw new DvToolError();
    hashes.push(parseHex64(matches[0]));
    if (hashes.length > 1024) throw new DvToolError();
  }
  return hashes;
}

export function parseTimestampsText(text: string): number[] {
  if (Buffer.byteLength(text, "utf8") > MAX_TIMESTAMP_BYTES) throw new DvToolError();
  const values: number[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!/^\d+$/.test(line)) throw new DvToolError();
    const value = Number(line);
    if (!Number.isSafeInteger(value)) throw new DvToolError();
    values.push(value);
    if (values.length > MAX_TIMESTAMPS) throw new DvToolError();
  }
  return values;
}

const defaultRunner: DvRunner = (tool, args, options) =>
  new Promise((resolveRun, rejectRun) => {
    execFile(
      TOOLS[tool],
      args,
      {
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
        shell: false,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectRun(new DvToolError());
          return;
        }
        resolveRun({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export function createLocalDvTools(options: { run?: DvRunner } = {}): DvTools {
  const run = options.run ?? defaultRunner;
  return {
    async inspect(file) {
      const [ffprobe, mediainfo, mkvmerge] = await Promise.all([
        run(
          "ffprobe",
          [
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-show_streams",
            "-show_format",
            "-show_chapters",
            "-of",
            "json",
            file,
          ],
          { timeoutMs: 60_000, maxBuffer: MAX_PROBE_BYTES },
        ),
        run("mediainfo", ["--Output=JSON", file], {
          timeoutMs: 90_000,
          maxBuffer: MAX_PROBE_BYTES,
        }),
        run("mkvmerge", ["-J", file], { timeoutMs: 90_000, maxBuffer: MAX_PROBE_BYTES }),
      ]);
      return {
        ffprobe: parseFfprobe(ffprobe.stdout),
        mediainfo: parseMediaInfo(mediainfo.stdout),
        mkvmerge: parseMkvmerge(mkvmerge.stdout),
      };
    },
    async extractRpu(file, out) {
      await run("dovi", ["extract-rpu", "-i", file, "-o", out], {
        timeoutMs: 3 * 60 * 60_000,
        maxBuffer: MAX_RPU_SUMMARY_BYTES,
      });
    },
    async extractNormalizedRpu(file, out) {
      await run("dovi", ["-m", "2", "extract-rpu", "-i", file, "-o", out], {
        timeoutMs: 3 * 60 * 60_000,
        maxBuffer: MAX_RPU_SUMMARY_BYTES,
      });
    },
    async rpuSequenceHash(rpu) {
      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(rpu);
      } catch {
        throw new DvToolError();
      }
      if (
        !stats.isFile() ||
        stats.isSymbolicLink() ||
        stats.size <= 0 ||
        stats.size > MAX_RPU_SEQUENCE_BYTES
      )
        throw new DvToolError();
      const hash = createHash("sha256");
      let bytes = 0;
      try {
        for await (const chunk of createReadStream(rpu, { highWaterMark: 1024 ** 2 })) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.byteLength;
          if (bytes > MAX_RPU_SEQUENCE_BYTES) throw new DvToolError();
          hash.update(buffer);
        }
      } catch (error) {
        if (error instanceof DvToolError) throw error;
        throw new DvToolError();
      }
      if (bytes <= 0 || bytes !== stats.size) throw new DvToolError();
      return { bytes, sha256: hash.digest("hex") };
    },
    async rpuSummary(rpu) {
      const result = await run("dovi", ["info", "-i", rpu, "-s"], {
        timeoutMs: 10 * 60_000,
        maxBuffer: MAX_RPU_SUMMARY_BYTES,
      });
      return parseRpuSummary(result.stdout);
    },
    async rpuFrameInfo(rpu, frame) {
      if (!Number.isSafeInteger(frame) || frame < 0) throw new DvToolError();
      const result = await run("dovi", ["info", "-i", rpu, "-f", String(frame)], {
        timeoutMs: 5 * 60_000,
        maxBuffer: MAX_RPU_FRAME_BYTES,
      });
      return parseRpuFrameInfo(result.stdout);
    },
    async frameHashes(file) {
      const result = await run(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-i",
          file,
          "-map",
          "0:v:0",
          "-an",
          "-sn",
          "-dn",
          "-fps_mode",
          "passthrough",
          "-pix_fmt",
          "yuv420p10le",
          "-f",
          "framehash",
          "-hash",
          "sha256",
          "-format_version",
          "1",
          "-",
        ],
        { timeoutMs: 6 * 60 * 60_000, maxBuffer: MAX_FRAME_HASH_BYTES },
      );
      if (result.stderr.trim() !== "") throw new DvToolError();
      return parseFrameHashOutput(result.stdout);
    },
    async packetHashes(file) {
      const result = await run(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-i",
          file,
          "-map",
          "0:a?",
          "-map",
          "0:s?",
          "-c",
          "copy",
          "-f",
          "streamhash",
          "-hash",
          "sha256",
          "-",
        ],
        { timeoutMs: 3 * 60 * 60_000, maxBuffer: MAX_STREAM_HASH_BYTES },
      );
      if (result.stderr.trim() !== "") throw new DvToolError();
      return parseStreamHashOutput(result.stdout);
    },
    async timestamps(file, specs) {
      if (specs.length === 0) return [];
      if (specs.some((spec) => !Number.isSafeInteger(spec.id) || spec.id < 0 || !spec.out))
        throw new DvToolError();
      await run(
        "mkvextract",
        [file, "timestamps_v2", ...specs.map((spec) => `${spec.id}:${spec.out}`)],
        { timeoutMs: 3 * 60 * 60_000, maxBuffer: MAX_PROBE_BYTES },
      );
      const values: number[][] = [];
      for (const spec of specs) {
        let text: string;
        try {
          const info = await lstat(spec.out);
          if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_TIMESTAMP_BYTES)
            throw new DvToolError();
          text = await readFile(spec.out, "utf8");
        } catch (error) {
          if (error instanceof DvToolError) throw error;
          throw new DvToolError();
        }
        values.push(parseTimestampsText(text));
      }
      return values;
    },
  };
}

export const localDvTools = createLocalDvTools();

export const localDvFs: DvFs = {
  async checkFile(path) {
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return "invalid";
      return info.isFile() ? "file" : "invalid";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid";
    }
  },
  async checkEmptyDir(path) {
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      return (await readdir(path)).length === 0;
    } catch {
      return false;
    }
  },
  async hashFile(path) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path, { highWaterMark: 1024 ** 2 })) {
      hash.update(chunk);
    }
    return hash.digest("hex");
  },
  async remove(path) {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  },
};

export function scratchPath(workDir: string, label: string): string {
  return join(workDir, `dv-verify-${label}`);
}
