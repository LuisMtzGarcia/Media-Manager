import type { SubtitleLanguage } from "./movie-preferences";
export type Track = {
  language: string;
  forced: boolean;
  full: boolean;
  driftMs?: number;
  release?: string;
  confidence: number;
};
export function language(value: string) {
  const tag = value.toLowerCase().replaceAll("_", "-");
  if (/^(?:eng?|english)(?:-|$)/.test(tag)) return "en";
  if (/^(?:es|spa)-(?:419|mx|ar|cl|co|pe)$|latino|latin american/.test(tag)) return "es-419";
  if (/^(?:es|spa|spanish)(?:-|$)/.test(tag)) return "es";
  return "unknown";
}
export function checkSubtitles(
  tracks: Track[],
  release?: string,
  required: readonly SubtitleLanguage[] = ["en", "es"],
) {
  const reliable = tracks.filter(
    (t) =>
      !t.forced &&
      t.full &&
      Number.isFinite(t.driftMs) &&
      Math.abs(t.driftMs as number) <= 500 &&
      t.confidence >= 0.9 &&
      t.confidence <= 1 &&
      (!release || release === t.release),
  );
  const en = reliable.find((t) => language(t.language) === "en");
  const es =
    reliable.find((t) => language(t.language) === "es-419") ??
    reliable.find((t) => language(t.language) === "es");
  const missing = [
    ...(required.includes("en") && !en ? ["en"] : []),
    ...(required.includes("es") && !es ? ["es"] : []),
  ];
  return {
    ready: missing.length === 0,
    english: en,
    spanish: es,
    missing,
  };
}
export function cues(srt: string, duration: number) {
  if (!(duration > 0) || srt.length > 2 ** 20) throw Error("SUBTITLE_INVALID");
  const times = [
    ...srt.matchAll(
      /^(\d\d):([0-5]\d):([0-5]\d)[,.](\d{3}) --> (\d\d):([0-5]\d):([0-5]\d)[,.](\d{3})\s*?\r?\n[^\r\n]+/gm,
    ),
  ];
  const clock = (m: RegExpMatchArray, i: number) =>
    Number(m[i]) * 3600 + Number(m[i + 1]) * 60 + Number(m[i + 2]) + Number(m[i + 3]) / 1000;
  let last = 0;
  if (!times.length || times.length !== srt.split("-->").length - 1) throw Error("SUBTITLE_INVALID");
  return times.map((m) => {
    const start = clock(m, 1),
      end = clock(m, 5);
    if (start < last || end <= start || end > duration + 0.25) throw Error("SUBTITLE_DRIFT");
    last = end;
    return { start, end };
  });
}
export function shiftSrt(original: string, offsetMs: number, duration: number) {
  if (!Number.isSafeInteger(offsetMs) || Math.abs(offsetMs) > 60_000) throw Error("SUBTITLE_DRIFT");
  const result = original.replace(/^(\d\d:\d\d:\d\d,\d{3}) --> (\d\d:\d\d:\d\d,\d{3})/gm, (_, a, b) => {
    const shift = (t: string) => {
      const [h, m, s, ms] = t.split(/[:,]/).map(Number);
      const value = ((h * 60 + m) * 60 + s) * 1000 + ms + offsetMs;
      if (value < 0 || value >= 86400000) throw Error("SUBTITLE_DRIFT");
      return new Date(value).toISOString().slice(11, 23).replace(".", ",");
    };
    return shift(a) + " --> " + shift(b);
  });
  cues(result, duration);
  return result;
}
