import { isAbsolute, resolve } from "node:path";
import {
  DvToolError,
  localDvFs,
  localDvTools,
  type DvFs,
  type DvTools,
  type FrameHashes,
  type Inspection,
  type MkvmergeView,
  type ProbeChapter,
  type ProbeTrack,
  type ProbeVideo,
  type RpuFrameInfo,
  type RpuSummary,
  scratchPath,
} from "./dv-verify-tools";

export interface DvVerifyResult {
  verified: boolean;
  issues: string[];
  sourceHash: string;
  outputHash: string;
}

const MAX_FRAMES = 2_000_000;
const MAX_TIMESTAMPS = 5_000_000;
const PROBE_DURATION_TOLERANCE_NS = 5_000_000;
const SOURCE_CANDIDATE_DURATION_TOLERANCE_NS = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function arraysOfTracks(value: unknown): value is ProbeTrack[] {
  return Array.isArray(value) && value.every((track) => isRecord(track));
}

function sameOptional<T>(left: T | undefined, right: T | undefined): boolean {
  return left === right;
}

function sameTrackMetadata(left: ProbeTrack, right: ProbeTrack): boolean {
  return (
    left.codec === right.codec &&
    sameOptional(left.language, right.language) &&
    sameOptional(left.title, right.title) &&
    sameOptional(left.forced, right.forced) &&
    sameOptional(left.default, right.default) &&
    sameOptional(left.channels, right.channels) &&
    sameOptional(left.sampleRate, right.sampleRate)
  );
}

function sameChapters(left: ProbeChapter[], right: ProbeChapter[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (
      a.startNs !== b.startNs ||
      a.endNs !== b.endNs ||
      !sameOptional(a.title, b.title) ||
      !sameOptional(a.language, b.language)
    )
      return false;
  }
  return true;
}

function validateChapters(chapters: unknown): chapters is ProbeChapter[] {
  if (!Array.isArray(chapters)) return false;
  return chapters.every(
    (chapter) =>
      isRecord(chapter) &&
      isNonNegativeInt(chapter.startNs) &&
      isNonNegativeInt(chapter.endNs) &&
      chapter.endNs >= chapter.startNs &&
      (chapter.title === undefined || typeof chapter.title === "string") &&
      (chapter.language === undefined || typeof chapter.language === "string"),
  );
}

function videoMetadataKey(video: ProbeVideo): string {
  return [
    video.codec,
    video.width,
    video.height,
    video.bitDepth ?? "",
    video.pixFmt ?? "",
    video.colorTransfer ?? "",
    video.colorPrimaries ?? "",
    video.colorMatrix ?? "",
  ].join("|");
}

function checkSelfEvidence(
  view: Inspection,
  label: "source" | "candidate",
  expectedProfile: 7 | 8,
  issues: string[],
): void {
  const error = (message: string) => issues.push(`${label}: ${message}`);
  if (
    !isRecord(view) ||
    !isRecord(view.ffprobe) ||
    !isRecord(view.mediainfo) ||
    !isRecord(view.mkvmerge)
  ) {
    error("inspection evidence is malformed");
    return;
  }
  const ff = view.ffprobe;
  const mi = view.mediainfo;
  const mk = view.mkvmerge;
  if (
    !isRecord(ff.video) ||
    !isRecord(mi.video) ||
    !isRecord(mk.video) ||
    !arraysOfTracks(ff.audio) ||
    !arraysOfTracks(ff.subtitles) ||
    !arraysOfTracks(ff.tracks) ||
    !arraysOfTracks(mi.audio) ||
    !arraysOfTracks(mi.subtitles) ||
    !arraysOfTracks(mk.tracks) ||
    !validateChapters(ff.chapters)
  ) {
    error("inspection evidence is malformed");
    return;
  }
  const durations = [ff.durationNs, mi.durationNs, mk.durationNs];
  if (!durations.every(isPositiveInt)) {
    error("duration evidence is missing or invalid");
  } else if (Math.max(...durations) - Math.min(...durations) > PROBE_DURATION_TOLERANCE_NS) {
    error("duration probes disagree");
  }
  const fv = ff.video;
  const mv = mi.video;
  const kv = mk.video;
  const dimensionsValid =
    isPositiveInt(fv.width) &&
    isPositiveInt(fv.height) &&
    isPositiveInt(mv.width) &&
    isPositiveInt(mv.height) &&
    isPositiveInt(kv.width) &&
    isPositiveInt(kv.height);
  if (!dimensionsValid) {
    error("video dimensions evidence is missing or invalid");
  } else if (
    fv.width !== mv.width ||
    fv.width !== kv.width ||
    fv.height !== mv.height ||
    fv.height !== kv.height
  ) {
    error("video dimension probes disagree");
  }
  if (fv.codec !== "hevc" || mv.codec !== "hevc" || kv.codec !== "hevc") {
    error("video codec probe disagreement or unsupported codec");
  }
  if (fv.bitDepth !== 10 || mv.bitDepth !== 10 || (kv.bitDepth !== undefined && kv.bitDepth !== 10)) {
    error("HDR10 base bit depth evidence is missing or conflicting");
  }
  if (
    fv.colorTransfer !== "smpte2084" ||
    fv.colorPrimaries !== "bt2020" ||
    fv.colorMatrix !== "bt2020nc" ||
    mv.colorTransfer !== "smpte2084" ||
    mv.colorPrimaries !== "bt2020" ||
    mv.colorMatrix !== "bt2020nc"
  ) {
    error("HDR10 base colour metadata is missing or conflicting");
  }
  if (typeof fv.pixFmt !== "string" || fv.pixFmt === "") {
    error("video pixel format evidence is missing");
  }
  if (
    (kv.colorTransfer !== undefined && kv.colorTransfer !== fv.colorTransfer) ||
    (kv.colorPrimaries !== undefined && kv.colorPrimaries !== fv.colorPrimaries) ||
    (kv.colorMatrix !== undefined && kv.colorMatrix !== fv.colorMatrix) ||
    (kv.bitDepth !== undefined && kv.bitDepth !== fv.bitDepth)
  ) {
    error("video colour or bit depth probe disagreement");
  }
  if (
    fv.dvProfile === undefined ||
    fv.elPresent === undefined ||
    fv.rpuPresent === undefined ||
    fv.blPresent === undefined ||
    (expectedProfile === 8 && fv.dvBlCompatId === undefined)
  ) {
    error("Dolby Vision profile or layer evidence is missing");
  } else {
    if (expectedProfile === 7) {
      if (fv.dvProfile !== 7) error("source is not Dolby Vision Profile 7");
      if (fv.elPresent !== true) error("Profile 7 enhancement layer is not confirmed");
    } else {
      if (fv.dvProfile !== 8 || fv.dvBlCompatId !== 1)
        error("candidate is not Dolby Vision Profile 8.1");
      if (fv.elPresent !== false) error("candidate enhancement layer is present or unconfirmed");
    }
    if (fv.rpuPresent !== true) error("RPU presence is not confirmed");
    if (fv.blPresent !== true) error("base layer presence is not confirmed");
  }
  if (mv.dvProfile === undefined) {
    error("MediaInfo Dolby Vision profile evidence is missing");
  } else if (expectedProfile === 7) {
    if (mv.dvProfile !== 7) error("MediaInfo Dolby Vision Profile 7 evidence conflicts");
  } else if (mv.dvProfile !== 8 || mv.dvBlCompatId !== 1) {
    error("MediaInfo Dolby Vision Profile 8.1 evidence conflicts");
  }
  if (fv.dvLevel !== undefined && mv.dvLevel !== undefined && fv.dvLevel !== mv.dvLevel) {
    error("Dolby Vision level probes disagree");
  }
  if (
    (kv.dvProfile !== undefined && kv.dvProfile !== fv.dvProfile) ||
    (kv.dvBlCompatId !== undefined &&
      fv.dvBlCompatId !== undefined &&
      kv.dvBlCompatId !== fv.dvBlCompatId) ||
    (kv.elPresent !== undefined && kv.elPresent !== fv.elPresent) ||
    (kv.rpuPresent !== undefined && kv.rpuPresent !== fv.rpuPresent) ||
    (kv.blPresent !== undefined && kv.blPresent !== fv.blPresent)
  ) {
    error("Dolby Vision probe disagreement");
  }
  const ffAudio = ff.audio;
  const ffSubtitles = ff.subtitles;
  const miAudio = mi.audio;
  const miSubtitles = mi.subtitles;
  const mkTracks = mk.tracks;
  if (
    ff.tracks.filter((track) => track.kind === "video").length !== 1 ||
    mkTracks.filter((track) => track.kind === "video").length !== 1
  ) {
    error("video track inventory is ambiguous or malformed");
    return;
  }
  const mkAudio = mkTracks.filter((track) => track.kind === "audio");
  const mkSubtitles = mkTracks.filter((track) => track.kind === "subtitle");
  if (
    ffAudio.length !== miAudio.length ||
    ffAudio.length !== mkAudio.length ||
    ffSubtitles.length !== miSubtitles.length ||
    ffSubtitles.length !== mkSubtitles.length
  ) {
    error("audio or subtitle track count probes disagree");
  }
  if (
    !ffAudio.every((track) => track.kind === "audio") ||
    !mkAudio.every((track) => track.kind === "audio")
  ) {
    error("audio track evidence is malformed");
  }
  if (
    !ffSubtitles.every((track) => track.kind === "subtitle") ||
    !mkSubtitles.every((track) => track.kind === "subtitle")
  ) {
    error("subtitle track evidence is malformed");
  }
  const ids = new Set<number>();
  for (const track of mkTracks) {
    if (
      !isNonNegativeInt(track.id) ||
      ids.has(track.id) ||
      typeof track.codec !== "string" ||
      track.codec === ""
    ) {
      error("MKV track identifiers or codecs are malformed");
      return;
    }
    ids.add(track.id);
  }
  if (!isNonNegativeInt(kv.id) || kv.id < 0) {
    error("video track identifier evidence is missing");
  }
  for (let index = 0; index < Math.min(ffAudio.length, mkAudio.length); index++) {
    const ffTrack = ffAudio[index];
    const mkTrack = mkAudio[index];
    if (
      ffTrack.forced === undefined ||
      ffTrack.default === undefined ||
      mkTrack.forced === undefined ||
      mkTrack.default === undefined
    ) {
      error("audio track flag evidence is missing");
      continue;
    }
    if (ffTrack.forced !== mkTrack.forced || ffTrack.default !== mkTrack.default) {
      error("audio track flag probes disagree");
    }
  }
  for (let index = 0; index < Math.min(ffSubtitles.length, mkSubtitles.length); index++) {
    const ffTrack = ffSubtitles[index];
    const mkTrack = mkSubtitles[index];
    if (
      ffTrack.forced === undefined ||
      ffTrack.default === undefined ||
      mkTrack.forced === undefined ||
      mkTrack.default === undefined
    ) {
      error("subtitle track flag evidence is missing");
      continue;
    }
    if (ffTrack.forced !== mkTrack.forced || ffTrack.default !== mkTrack.default) {
      error("subtitle track flag probes disagree");
    }
  }
  if (!isNonNegativeInt(mk.chapters)) {
    error("chapter count evidence is missing or malformed");
  } else if (mk.chapters !== ff.chapters.length) {
    error("chapter count probes disagree");
  }
}

function checkCrossFileEvidence(source: Inspection, candidate: Inspection, issues: string[]): void {
  const sf = source.ffprobe;
  const sc = candidate.ffprobe;
  const sm = source.mkvmerge;
  const cm = candidate.mkvmerge;
  if (
    videoMetadataKey(sf.video) !== videoMetadataKey(sc.video) ||
    source.mediainfo.video.width !== candidate.mediainfo.video.width ||
    source.mediainfo.video.height !== candidate.mediainfo.video.height
  ) {
    issues.push("base layer: video metadata differs between source and candidate");
  }
  if (!sameOptional(sm.video.defaultDurationNs, cm.video.defaultDurationNs)) {
    issues.push("video: default frame duration differs between source and candidate");
  }
  for (const [label, left, right] of [
    ["source/candidate ffprobe", sf.durationNs, sc.durationNs],
    ["source/candidate mediainfo", source.mediainfo.durationNs, candidate.mediainfo.durationNs],
    ["source/candidate mkvmerge", sm.durationNs, cm.durationNs],
  ] as const) {
    if (
      typeof left !== "number" ||
      typeof right !== "number" ||
      Math.abs(left - right) > SOURCE_CANDIDATE_DURATION_TOLERANCE_NS
    ) {
      issues.push(`duration: ${label} differs`);
    }
  }
  if (!sameChapters(sf.chapters, sc.chapters)) {
    issues.push("chapters: differ between source and candidate");
  }
  const sourceMkAudio = sm.tracks.filter((track) => track.kind === "audio");
  const candidateMkAudio = cm.tracks.filter((track) => track.kind === "audio");
  const sourceMkSubtitles = sm.tracks.filter((track) => track.kind === "subtitle");
  const candidateMkSubtitles = cm.tracks.filter((track) => track.kind === "subtitle");
  const compareTracks = (label: string, left: ProbeTrack[], right: ProbeTrack[]) => {
    if (left.length !== right.length) {
      issues.push(`${label}: track count differs between source and candidate`);
      return;
    }
    for (let index = 0; index < left.length; index++) {
      if (!sameTrackMetadata(left[index], right[index])) {
        issues.push(`${label}: track ${index + 1} metadata differs between source and candidate`);
      }
    }
  };
  compareTracks("audio", sf.audio, sc.audio);
  compareTracks("subtitles", sf.subtitles, sc.subtitles);
  compareTracks("audio", sourceMkAudio, candidateMkAudio);
  compareTracks("subtitles", sourceMkSubtitles, candidateMkSubtitles);
  compareTracks("audio", source.mediainfo.audio, candidate.mediainfo.audio);
  compareTracks("subtitles", source.mediainfo.subtitles, candidate.mediainfo.subtitles);
}

function validateRpuSummary(summary: unknown): summary is RpuSummary {
  if (!isRecord(summary)) return false;
  if (!isPositiveInt(summary.frames) || summary.frames > MAX_FRAMES) return false;
  if (!isNonNegativeInt(summary.validFrames) || summary.validFrames !== summary.frames) return false;
  if (typeof summary.dmVersion !== "string" || summary.dmVersion.trim() === "") return false;
  if (summary.cmV29Count !== undefined && !isNonNegativeInt(summary.cmV29Count)) return false;
  if (summary.cmV40Count !== undefined && !isNonNegativeInt(summary.cmV40Count)) return false;
  return true;
}

function validateRpuFrameInfo(info: unknown): info is RpuFrameInfo {
  if (!isRecord(info)) return false;
  return isPositiveInt(info.doviProfile) && info.doviProfile <= 8;
}

function validateFrameHashes(value: unknown): value is FrameHashes {
  if (!isRecord(value)) return false;
  return (
    isPositiveInt(value.count) &&
    value.count <= MAX_FRAMES &&
    isHex64(value.digest) &&
    isHex64(value.firstHash) &&
    isHex64(value.lastHash)
  );
}

function sameNumbers(left: number[], right: number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

interface TimestampSet {
  values: Map<string, number[]>;
}

function timestampSpecs(mk: MkvmergeView): { key: string; id: number; out: string }[] {
  const specs: { key: string; id: number; out: string }[] = [];
  const video = mk.video;
  if (!isNonNegativeInt(video.id)) throw new DvToolError();
  specs.push({ key: "video:0", id: video.id, out: "" });
  let audioIndex = 0;
  let subtitleIndex = 0;
  for (const track of mk.tracks) {
    if (track.kind === "video") continue;
    if (!isNonNegativeInt(track.id)) throw new DvToolError();
    if (track.kind === "audio") {
      specs.push({ key: `audio:${audioIndex++}`, id: track.id, out: "" });
    } else if (track.kind === "subtitle") {
      specs.push({ key: `subtitle:${subtitleIndex++}`, id: track.id, out: "" });
    }
  }
  return specs;
}

export async function verifyDv(
  source: string,
  candidate: string,
  workDir: string,
  tools: DvTools = localDvTools,
  fs: DvFs = localDvFs,
): Promise<DvVerifyResult> {
  const issues: string[] = [];
  let sourceHash = "";
  let outputHash = "";
  const scratchFiles: string[] = [];
  const result = (): DvVerifyResult => ({
    verified: issues.length === 0,
    issues,
    sourceHash,
    outputHash,
  });

  try {
    if (
      [source, candidate, workDir].some(
        (value) => typeof value !== "string" || value.trim() === "" || !isAbsolute(value),
      )
    ) {
      issues.push("paths: source, candidate and workDir must be absolute paths");
      return result();
    }
    if (resolve(source).toLowerCase() === resolve(candidate).toLowerCase()) {
      issues.push("paths: source and candidate must differ");
      return result();
    }
    let sourceState: "file" | "missing" | "invalid" = "invalid";
    let candidateState: "file" | "missing" | "invalid" = "invalid";
    let workDirEmpty = false;
    try {
      sourceState = await fs.checkFile(source);
      candidateState = await fs.checkFile(candidate);
      workDirEmpty = await fs.checkEmptyDir(workDir);
    } catch {
      issues.push("paths: filesystem validation failed");
      return result();
    }
    if (sourceState !== "file") issues.push("source: missing or not a regular file");
    if (candidateState !== "file") issues.push("candidate: missing or not a regular file");
    if (!workDirEmpty) issues.push("workDir: must be an existing empty directory");
    if (issues.length > 0) return result();

    try {
      const hash = (await fs.hashFile(source)).toLowerCase();
      if (!isHex64(hash)) issues.push("source: invalid SHA-256 hash");
      else sourceHash = hash;
    } catch {
      issues.push("source: hash failed");
    }
    try {
      const hash = (await fs.hashFile(candidate)).toLowerCase();
      if (!isHex64(hash)) issues.push("candidate: invalid SHA-256 hash");
      else outputHash = hash;
    } catch {
      issues.push("candidate: hash failed");
    }
    if (issues.length > 0) return result();
    if (sourceHash === outputHash) {
      issues.push("files: source and candidate are identical");
      return result();
    }

    let sourceInspection: Inspection;
    let candidateInspection: Inspection;
    try {
      sourceInspection = await tools.inspect(source);
    } catch {
      issues.push("source: inspection failed");
      return result();
    }
    try {
      candidateInspection = await tools.inspect(candidate);
    } catch {
      issues.push("candidate: inspection failed");
      return result();
    }
    try {
      checkSelfEvidence(sourceInspection, "source", 7, issues);
      checkSelfEvidence(candidateInspection, "candidate", 8, issues);
      checkCrossFileEvidence(sourceInspection, candidateInspection, issues);
    } catch {
      issues.push("inspection: malformed evidence");
    }
    if (issues.length > 0) return result();

    const sanitizeHash = (value: unknown): string | undefined => {
      if (typeof value !== "string") return undefined;
      const normalized = value.toLowerCase();
      return isHex64(normalized) ? normalized : undefined;
    };

    const analyzeRpu = async (
      label: "source" | "candidate",
      file: string,
      expectedProfile: 7 | 8,
    ): Promise<{ frames: number; dmVersion: string } | undefined> => {
      const rpuPath = scratchPath(workDir, `${label}.rpu`);
      scratchFiles.push(rpuPath);
      try {
        await tools.extractRpu(file, rpuPath);
      } catch {
        issues.push(`rpu: ${label} extraction failed`);
        return undefined;
      }
      let summary: RpuSummary;
      try {
        const rawSummary = await tools.rpuSummary(rpuPath);
        if (!validateRpuSummary(rawSummary)) {
          issues.push(`rpu: ${label} summary evidence is malformed`);
          return undefined;
        }
        summary = rawSummary;
      } catch {
        issues.push(`rpu: ${label} summary failed`);
        return undefined;
      }
      const frameIndices = summary.frames === 1 ? [0] : [0, summary.frames - 1];
      for (const frameIndex of frameIndices) {
        try {
          const info = await tools.rpuFrameInfo(rpuPath, frameIndex);
          if (!validateRpuFrameInfo(info)) {
            issues.push(`rpu: ${label} frame evidence is malformed`);
            return undefined;
          }
          if (info.doviProfile !== expectedProfile) {
            issues.push(`rpu: ${label} RPU profile mismatch`);
          }
          if (info.elType === "NONE" && label === "source") {
            issues.push("rpu: source enhancement layer evidence is absent");
          }
          if (info.elType !== undefined && info.elType !== "NONE" && label === "candidate") {
            issues.push("rpu: candidate enhancement layer evidence is present");
          }
        } catch {
          issues.push(`rpu: ${label} frame evidence failed`);
          return undefined;
        }
      }
      return { frames: summary.frames, dmVersion: summary.dmVersion };
    };

    const sourceRpu = await analyzeRpu("source", source, 7);
    const candidateRpu = await analyzeRpu("candidate", candidate, 8);
    if (!sourceRpu || !candidateRpu || issues.length > 0) return result();
    if (sourceRpu.frames !== candidateRpu.frames) {
      issues.push("rpu: source and candidate frame counts differ");
    }
    if (sourceRpu.dmVersion !== candidateRpu.dmVersion) {
      issues.push("rpu: CM version differs between source and candidate");
    }
    if (issues.length > 0) return result();

    const expectedRpuPath = scratchPath(workDir, "source-expected.rpu");
    const candidateRpuPath = scratchPath(workDir, "candidate.rpu");
    scratchFiles.push(expectedRpuPath);
    try {
      await tools.extractNormalizedRpu(source, expectedRpuPath);
    } catch {
      issues.push("rpu: source mode-2 normalized extraction failed");
      return result();
    }
    const sequenceHash = async (
      label: "expected" | "candidate",
      rpuPath: string,
    ): Promise<{ bytes: number; sha256: string } | undefined> => {
      let evidence: unknown;
      try {
        evidence = await tools.rpuSequenceHash(rpuPath);
      } catch {
        issues.push(`rpu: ${label} sequence hash failed`);
        return undefined;
      }
      if (!isRecord(evidence) || !isPositiveInt(evidence.bytes) || !isHex64(evidence.sha256)) {
        issues.push(`rpu: ${label} sequence hash evidence is malformed`);
        return undefined;
      }
      return { bytes: evidence.bytes, sha256: evidence.sha256 };
    };
    const expectedSequence = await sequenceHash("expected", expectedRpuPath);
    const candidateSequence = await sequenceHash("candidate", candidateRpuPath);
    if (!expectedSequence || !candidateSequence || issues.length > 0) return result();
    if (
      expectedSequence.bytes !== candidateSequence.bytes ||
      expectedSequence.sha256 !== candidateSequence.sha256
    ) {
      issues.push("rpu: ordered RPU sequence differs between mode-2 normalized source and candidate");
      return result();
    }

    const readTimestamps = async (
      label: "source" | "candidate",
      file: string,
      mk: MkvmergeView,
    ): Promise<TimestampSet | undefined> => {
      let specs: { key: string; id: number; out: string }[];
      try {
        specs = timestampSpecs(mk);
      } catch {
        issues.push(`timestamps: ${label} track identifiers are missing or malformed`);
        return undefined;
      }
      for (const spec of specs) {
        spec.out = scratchPath(workDir, `${label}-${spec.key.replace(":", "-")}.timestamps`);
        scratchFiles.push(spec.out);
      }
      let arrays: number[][];
      try {
        arrays = await tools.timestamps(
          file,
          specs.map((spec) => ({ id: spec.id, out: spec.out })),
        );
      } catch {
        issues.push(`timestamps: ${label} extraction failed`);
        return undefined;
      }
      if (!Array.isArray(arrays) || arrays.length !== specs.length) {
        issues.push(`timestamps: ${label} evidence is incomplete`);
        return undefined;
      }
      const values = new Map<string, number[]>();
      for (let specIndex = 0; specIndex < specs.length; specIndex++) {
        const spec = specs[specIndex];
        const list = arrays[specIndex];
        const kind = spec.key.split(":")[0];
        if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TIMESTAMPS) {
          issues.push(`timestamps: ${label} ${spec.key} list is missing or malformed`);
          return undefined;
        }
        for (let index = 0; index < list.length; index++) {
          const value = list[index];
          if (!isNonNegativeInt(value)) {
            issues.push(`timestamps: ${label} ${spec.key} contains invalid timestamps`);
            return undefined;
          }
          if (index > 0) {
            const previous = list[index - 1];
            if (kind === "video" ? value <= previous : value < previous) {
              issues.push(`timestamps: ${label} ${spec.key} ordering is invalid`);
              return undefined;
            }
          }
        }
        values.set(spec.key, list);
      }
      return { values };
    };

    const sourceTimestamps = await readTimestamps("source", source, sourceInspection.mkvmerge);
    const candidateTimestamps = await readTimestamps(
      "candidate",
      candidate,
      candidateInspection.mkvmerge,
    );
    if (!sourceTimestamps || !candidateTimestamps || issues.length > 0) return result();
    if (sourceTimestamps.values.size !== candidateTimestamps.values.size) {
      issues.push("timestamps: source and candidate track inventories differ");
      return result();
    }
    for (const [key, sourceList] of sourceTimestamps.values) {
      const candidateList = candidateTimestamps.values.get(key);
      if (!candidateList) {
        issues.push("timestamps: source and candidate track inventories differ");
        continue;
      }
      if (!sameNumbers(sourceList, candidateList)) {
        const category = key.startsWith("video")
          ? "video"
          : key.startsWith("audio")
            ? "audio"
            : "subtitles";
        issues.push(`timestamps: ${category} ${key} differs between source and candidate`);
      }
    }
    if (issues.length > 0) return result();
    const sourceVideoTimestamps = sourceTimestamps.values.get("video:0");
    const candidateVideoTimestamps = candidateTimestamps.values.get("video:0");
    if (!sourceVideoTimestamps || !candidateVideoTimestamps) {
      issues.push("timestamps: video timestamp evidence is missing");
      return result();
    }
    const videoFrameCount = sourceVideoTimestamps.length;
    if (
      candidateVideoTimestamps.length !== videoFrameCount ||
      sourceRpu.frames !== videoFrameCount ||
      candidateRpu.frames !== videoFrameCount
    ) {
      issues.push("rpu: RPU count does not align with video frame count");
      return result();
    }

    const audioCount = sourceInspection.ffprobe.audio.length;
    const subtitleCount = sourceInspection.ffprobe.subtitles.length;
    const expectedPacketHashes = audioCount + subtitleCount;
    const packetHashes = async (
      label: "source" | "candidate",
      file: string,
    ): Promise<string[] | undefined> => {
      let hashes: string[];
      try {
        hashes = await tools.packetHashes(file);
      } catch {
        issues.push(`audio/subtitles: ${label} copied track packet hash extraction failed`);
        return undefined;
      }
      if (!Array.isArray(hashes) || hashes.length !== expectedPacketHashes) {
        issues.push(`audio/subtitles: ${label} copied track packet hash evidence is incomplete`);
        return undefined;
      }
      const normalized: string[] = [];
      for (const hash of hashes) {
        const safeHash = sanitizeHash(hash);
        if (!safeHash) {
          issues.push(`audio/subtitles: ${label} copied track packet hash evidence is malformed`);
          return undefined;
        }
        normalized.push(safeHash);
      }
      return normalized;
    };
    if (expectedPacketHashes > 0) {
      const sourcePacketHashes = await packetHashes("source", source);
      const candidatePacketHashes = await packetHashes("candidate", candidate);
      if (!sourcePacketHashes || !candidatePacketHashes || issues.length > 0) {
        return result();
      }
      for (let index = 0; index < expectedPacketHashes; index++) {
        if (sourcePacketHashes[index] !== candidatePacketHashes[index]) {
          if (index < audioCount) {
            issues.push(
              `audio: copied audio track ${index + 1} packet hash differs between source and candidate`,
            );
          } else {
            issues.push(
              `subtitles: copied subtitle track ${index - audioCount + 1} packet hash differs between source and candidate`,
            );
          }
        }
      }
      if (issues.length > 0) return result();
    }

    const decodedFrames = async (
      label: "source" | "candidate",
      file: string,
    ): Promise<FrameHashes | undefined> => {
      let hashes: FrameHashes;
      try {
        hashes = await tools.frameHashes(file);
      } catch {
        issues.push(`base layer: ${label} decoded frame hash extraction failed`);
        return undefined;
      }
      if (!validateFrameHashes(hashes)) {
        issues.push(`base layer: ${label} decoded frame hash evidence is malformed`);
        return undefined;
      }
      return {
        count: hashes.count,
        digest: hashes.digest.toLowerCase(),
        firstHash: hashes.firstHash.toLowerCase(),
        lastHash: hashes.lastHash.toLowerCase(),
      };
    };
    const sourceFrames = await decodedFrames("source", source);
    const candidateFrames = await decodedFrames("candidate", candidate);
    if (!sourceFrames || !candidateFrames || issues.length > 0) return result();
    if (sourceFrames.count !== candidateFrames.count) {
      issues.push("base layer: decoded frame count differs between source and candidate");
    } else if (
      sourceFrames.digest !== candidateFrames.digest ||
      sourceFrames.firstHash !== candidateFrames.firstHash ||
      sourceFrames.lastHash !== candidateFrames.lastHash
    ) {
      issues.push("base layer: decoded HDR10 frame hashes differ between source and candidate");
    }
    if (sourceFrames.count !== videoFrameCount || candidateFrames.count !== videoFrameCount) {
      issues.push("video: decoded frame count does not align with timestamps and RPU count");
    }
    return result();
  } catch {
    issues.push("verification: failed closed");
    return result();
  } finally {
    for (const path of scratchFiles) {
      try {
        await fs.remove(path);
      } catch {
        // Cleanup must not touch source, candidate or non-scratch files.
      }
    }
  }
}
