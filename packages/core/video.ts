import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { checkSubtitles, cues, type Track } from "./subtitles";
import type { SubtitleLanguage } from "./movie-preferences";
import { fileHash, type Storage } from "./storage";
import { digest } from "./state";
const run = promisify(execFile);
type Stream = {
  codec_type: string;
  codec_name: string;
  profile?: string;
  width?: number;
  height?: number;
  color_transfer?: string;
  tags?: { language?: string; title?: string };
  disposition?: { forced?: number };
  side_data_list?: {
    dv_profile?: number;
    dv_bl_signal_compatibility_id?: number;
    el_present_flag?: number;
  }[];
};
type Probe = { streams: Stream[]; format: { duration: string } };
export function compatibility(
  probe: Probe,
  tracks: Track[],
  release?: string,
  required: readonly SubtitleLanguage[] = ["en", "es"],
) {
  const v = probe.streams.find((s) => s.codec_type === "video");
  const dv = v?.side_data_list?.find((x) => x.dv_profile !== undefined);
  const audio = probe.streams
    .filter((s) => s.codec_type === "audio")
    .map((s) => ({
      language: s.tags?.language,
      codec: s.codec_name,
      delivery:
        s.codec_name === "eac3" && /\bJOC\b/i.test(s.profile ?? "")
          ? "native Atmos candidate"
          : s.codec_name === "truehd"
            ? "multichannel spatial fallback"
            : "no verified Atmos",
    }));
  const profile = !dv
    ? "none"
    : dv.dv_profile === 8 && dv.dv_bl_signal_compatibility_id === 1
      ? "8.1"
      : String(dv.dv_profile);
  const action = ["none", "5", "8.1"].includes(profile)
    ? "preserve"
    : profile === "7"
      ? "review enhancement-layer loss"
      : "hold unsupported profile";
  const embedded = probe.streams
    .filter((s) => s.codec_type === "subtitle")
    .map((s) => ({
      language: s.tags?.language,
      forced: !!s.disposition?.forced || /forced|signs only/i.test(s.tags?.title ?? ""),
      codec: s.codec_name,
    }));
  const subtitles = checkSubtitles(tracks, release, required);
  const duration = Number(probe.format.duration);
  return {
    profile,
    action,
    duration,
    width: v?.width,
    height: v?.height,
    codec: v?.codec_name,
    pq: v?.color_transfer === "smpte2084",
    enhancementLoss:
      profile === "7"
        ? "Conversion discards EL, including any FEL residual. Preserve original."
        : undefined,
    audio,
    embedded,
    subtitles,
    hardwareVerified: false,
    ready: !!v && duration > 0 && audio.length > 0 && subtitles.ready && action === "preserve",
  };
}
export function approval(
  source: string,
  output: string,
  verified: boolean,
  grant?: { source: string; output: string; allowRemoval: boolean },
) {
  return (
    verified &&
    source !== output &&
    [source, output].every((x) => /^[a-f0-9]{64}$/.test(x)) &&
    grant?.source === source &&
    grant.output === output &&
    grant.allowRemoval === true
  );
}
export async function inspectVideo(
  file: string,
  tracks: Track[],
  release?: string,
  required: readonly SubtitleLanguage[] = ["en", "es"],
) {
  const { stdout } = await run(
    resolve(".tools/jellyfin/ffprobe.exe"),
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      file,
    ],
    { windowsHide: true, timeout: 30000, maxBuffer: 2 ** 21 },
  );
  const opts = { windowsHide: true, timeout: 30000, maxBuffer: 2 ** 21 };
  const [mi, mkv] = await Promise.all([
    run(resolve(".tools/mi/MediaInfo.exe"), ["--Output=JSON", file], opts),
    run(resolve(".tools/mkv/mkvtoolnix/mkvmerge.exe"), ["-J", file], opts),
  ]);
  const media = JSON.parse(mi.stdout).media.track as {
    ["@type"]: string;
    Format: string;
    Format_AdditionalFeatures?: string;
  }[];
  const streams = JSON.parse(mkv.stdout).tracks as { type: string }[];
  const probe: Probe = JSON.parse(stdout);
  const audio = media.filter((t) => t["@type"] === "Audio");
  probe.streams
    .filter((s) => s.codec_type === "audio")
    .forEach((s, i) => {
      if (s.codec_name === "eac3" && audio[i]?.Format_AdditionalFeatures?.split(" ").includes("JOC"))
        s.profile = "JOC";
    });
  const result = compatibility(probe, tracks, release, required);
  if (
    !streams.some((t) => t.type === "video") ||
    !media.some((t) => t["@type"] === "Video") ||
    streams.filter((t) => t.type === "subtitles").length !== result.embedded.length
  )
    throw Error("PROBE_DISAGREEMENT");
  return { ...result, mediaInfo: media.map((t) => t.Format), mkvTracks: streams.length };
}
export async function sampleClip(
  storage: Storage,
  season: number,
  unit: number,
  audioLanguage: "eng" | "jpn" = "eng",
) {
  const num = (n: number) => String(n).padStart(2, "0");
  const slug = "Harbor Lights (2026) - S" + num(season) + "E" + num(unit);
  const sub = ["The lights appear.", "A signal returns.", "The harbor sleeps."];
  const es = ["Aparecen las luces.", "Regresa una señal.", "El puerto duerme."];
  const srt = (lines: string[]) =>
    lines
      .map(
        (x, i) => i + 1 + "\n00:00:0" + i * 2 + ",100 --> 00:00:0" + (i * 2 + 1) + ",900\n" + x + "\n\n",
      )
      .join("");
  const stage = ["Processing", slug];
  const tracks: Track[] = [];
  const inputs: string[] = [];
  for (const [lang, lines] of [
    ["eng", sub],
    ["spa", es],
  ] as const) {
    const bytes = srt([...lines]);
    cues(bytes, 6);
    inputs.push("-i", await storage.publish(stage, lang + ".srt", Buffer.from(bytes)));
    tracks.push({
      language: lang === "spa" ? "es-MX" : lang,
      forced: false,
      full: true,
      driftMs: 0,
      confidence: 1,
      release: slug,
    });
  }
  const out = resolve(await storage.dir(stage), crypto.randomUUID() + ".mkv");
  const args = [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=24:duration=6",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=" + (220 + unit * 15) + ":duration=6",
    ...inputs,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-map",
    "2:s",
    "-map",
    "3:s",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-preset",
    "veryfast",
    "-c:a",
    "aac",
    "-c:s",
    "srt",
    "-metadata:s:a:0",
    "language=" + audioLanguage,
    "-metadata:s:s:0",
    "language=eng",
    "-metadata:s:s:1",
    "language=spa",
    "-metadata:s:s:1",
    "title=Español Latino",
    "-fflags",
    "+bitexact",
    "-flags:v",
    "+bitexact",
    "-flags:a",
    "+bitexact",
    "-f",
    "matroska",
    "-n",
    out,
  ];
  await run(resolve(".tools/jellyfin/ffmpeg.exe"), args, {
    windowsHide: true,
    encoding: "buffer",
    timeout: 30000,
    maxBuffer: 8 * 1024 ** 2,
  });
  const bytes = await readFile(out);
  const stageFile = out;
  const report = await inspectVideo(stageFile, tracks, slug);
  if (!report.ready || report.embedded.length !== 2 || Math.abs(report.duration - 6) > 0.2)
    throw Error("SUBTITLE_REVIEW");
  return { bytes, report, num, slug };
}
export async function generateVideo(storage: Storage, season: number, unit: number) {
  const { bytes, report, num, slug } = await sampleClip(storage, season, unit);
  const filename = await storage.publish(
    ["Library", "TV Shows", "Harbor Lights (2026)", "Season " + num(season)],
    slug + ".mkv",
    bytes,
  );
  return { filename, report, bytes: bytes.length, hash: digest(bytes) };
}
export class Jellyfin {
  constructor(private storage: Storage) {}
  async api(path: string, method = "GET") {
    if (!process.env.JELLY_KEY) throw Error("JELLY_CONFIG");
    const res = await fetch("http://127.0.0.1:18096/" + path, {
      method,
      redirect: "error",
      headers: { Authorization: 'MediaBrowser Token="' + process.env.JELLY_KEY + '"' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw Error("JELLY_HTTP");
    if (method === "GET") return res.json();
  }
  async verify(filename: string, hash: string) {
    const libs = (await this.api("Library/VirtualFolders")) as {
      Locations: string[];
      LibraryOptions: { EnableRealtimeMonitor: boolean };
    }[];
    const tasks = (await this.api("ScheduledTasks")) as { Key: string; Triggers: unknown[] }[];
    const scan = tasks.find((t) => /RefreshLibrary|ScanMediaLibrary/.test(t.Key));
    if (!scan || scan.Triggers.length || libs.length !== 4) throw Error("UNSAFE_LIBRARY");
    const folders = ["Movies", "TV Shows", "Anime Movies", "Anime Shows"];
    for (const name of folders) {
      const dir = await this.storage.dir(["Library", name]);
      if (
        !libs.some(
          (l) =>
            l.Locations.length === 1 &&
            l.Locations[0] === dir &&
            !l.LibraryOptions.EnableRealtimeMonitor,
        )
      )
        throw Error("UNSAFE_LIBRARY");
    }
    await this.api("Library/Refresh", "POST");
    for (let i = 0; i < 30; i++) {
      await wait(800);
      const data = (await this.api(
        "Items?Recursive=true&IncludeItemTypes=Episode,Movie&Fields=Path&Limit=100&SortBy=DateCreated&SortOrder=Descending",
      )) as { Items: { Path: string; Id: string }[] };
      const item = data.Items.find((x) => x.Path === filename);
      if (item) {
        await this.storage.verify();
        if ((await fileHash(filename)) !== hash) throw Error("CHECKSUM");
        return item.Id;
      }
    }
    throw Error("SCAN_PENDING");
  }
}
