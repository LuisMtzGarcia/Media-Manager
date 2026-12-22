import type { Title } from "./catalog";
import type { AudioPreferenceResult } from "./movie-preferences";

// Optional release evidence supplied by providers or authorized manifests.
// Subtitle availability is intentionally absent: quality never depends on it.
export type RankingInput = {
  name: string;
  bytes?: number;
  source?: string;
  bitrateKbps?: number;
  description?: string;
  edition?: string;
  runtimeMinutes?: number;
};

export type CutName =
  | "theatrical"
  | "director"
  | "extended"
  | "final"
  | "unrated"
  | "redux"
  | "assembly"
  | "ultimate"
  | "special"
  | "imax"
  | "open-matte"
  | "alternate";

export type CutEvidence = {
  requested?: string;
  release: CutName[];
  state: "none" | "match" | "conflict" | "unknown" | "ambiguous";
  match: boolean;
  label: string;
};

export type RankingEvidence = {
  resolution: string;
  uhd: boolean;
  hdr: boolean;
  dolbyVision: boolean;
  atmos: boolean;
  remux: boolean;
  criterion: boolean;
  source: string;
  sourceOrigin: "metadata" | "description" | "name" | "missing";
  bitrateKbps?: number;
  bitrateOrigin?: "metadata" | "description";
  proxyMib: number;
  proxyOrigin: "bitrate" | "size" | "missing";
  missing: string[];
  cut: CutEvidence;
  audioPreference?: AudioPreferenceResult;
};

export type RankingExplanation = {
  score: number;
  band:
    | "grant"
    | "criterion-4k"
    | "criterion"
    | "edition-match"
    | "edition-unknown"
    | "edition-conflict"
    | "edition-ambiguous"
    | "technical"
    | "claim"
    | "measured"
    | "other";
  summary: string;
  reasons: string[];
  evidence?: RankingEvidence;
};

const CRITERION_4K = 150_000_000_000;
const CRITERION = 120_000_000_000;
const EDITION_MATCH = 90_000_000_000;
const EDITION_UNKNOWN = 60_000_000_000;
const EDITION_CONFLICT = 30_000_000_000;
const EDITION_AMBIGUOUS = 15_000_000_000;
const DEFAULT_RUNTIME_MINUTES = 120;

const CUT_PATTERNS: { name: CutName; pattern: RegExp }[] = [
  { name: "final", pattern: /\bfinal\s+cut\b/g },
  { name: "director", pattern: /\bdirectors?\s+cut\b/g },
  { name: "theatrical", pattern: /\btheatrical(?:\s+(?:cut|version|edition|release))?\b/g },
  { name: "extended", pattern: /\bextended(?:\s+(?:cut|version|edition|release))?\b/g },
  { name: "unrated", pattern: /\bunrated(?:\s+(?:cut|version|edition))?\b/g },
  { name: "redux", pattern: /\bredux\b/g },
  { name: "assembly", pattern: /\bassembly\s+cut\b/g },
  { name: "ultimate", pattern: /\bultimate\s+(?:cut|edition)\b/g },
  { name: "special", pattern: /\bspecial\s+edition\b/g },
  { name: "imax", pattern: /\bimax\b/g },
  { name: "open-matte", pattern: /\bopen\s+matte\b/g },
  { name: "alternate", pattern: /\balternate\s+(?:cut|version)\b/g },
];

const SOURCE_BONUS: Record<string, number> = {
  remux: 50,
  bluray: 30,
  webdl: 20,
  webrip: 10,
  hdtv: 5,
  dvd: 0,
  cam: -50,
  unknown: 0,
};

function cleaned(name: string) {
  return name
    .normalize("NFKC")
    .replace(/[–—−]/g, "-")
    .replace(/[._]+/g, " ")
    .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lower(name: string) {
  return cleaned(name)
    .toLowerCase()
    .replace(/['\u2018\u2019`]/g, "")
    .replace(/[\[\](){}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripNoise(text: string) {
  let result = text;
  // A tag explicitly negated next to a label is not evidence for that label.
  result = result.replace(
    /\b(?:not|no|non|never|without|fake|faux)\s+(?:a\s+|an\s+|the\s+)?(?:real\s+)?(?:2160p|4320p|1080p|720p|480p|576p|4k|8k|uhd|hdr10\+?|hdr|sdr|dv|dovi|dolby\s+vision|remux|blu\s*ray|bluray|web\s*-?\s*dl|webrip|atmos|criterion|final\s+cut|directors?\s+cut|theatrical(?:\s+cut)?|extended(?:\s+cut)?|unrated(?:\s+cut)?|redux|assembly\s+cut|ultimate\s+(?:cut|edition)|special\s+edition|imax|open\s+matte|alternate\s+(?:cut|version))\b/g,
    " ",
  );
  result = result.replace(/\bnon[-\s]*(?:criterion|4k|2160p|1080p|hdr|remux|uhd)\b/g, " ");
  return result;
}

export function titleYears(name: string) {
  const text = stripNoise(lower(name)).replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/g, " ");
  const found = [...text.matchAll(/\b((?:19|20)\d{2})\b/g)]
    .map((match) => Number(match[1]))
    .filter((year) => year >= 1888);
  return [...new Set(found)];
}

const PRE_TECH_TOKENS = new Set([
  "final",
  "cut",
  "director",
  "directors",
  "theatrical",
  "extended",
  "unrated",
  "redux",
  "assembly",
  "ultimate",
  "special",
  "edition",
  "version",
  "release",
  "criterion",
  "collection",
  "uncut",
  "imax",
  "open",
  "matte",
  "the",
  "a",
  "an",
]);

const TECH_TOKENS = new Set([
  "2160p",
  "4320p",
  "1080p",
  "720p",
  "576p",
  "480p",
  "4k",
  "8k",
  "uhd",
  "hdr",
  "hdr10",
  "hdr10+",
  "sdr",
  "hlg",
  "dv",
  "dovi",
  "dolby",
  "vision",
  "atmos",
  "remux",
  "bluray",
  "blu",
  "ray",
  "bd",
  "bdrip",
  "brrip",
  "web",
  "webdl",
  "webrip",
  "hdtv",
  "dvd",
  "dvdrip",
  "cam",
  "hdcam",
  "x264",
  "x265",
  "h264",
  "h265",
  "hevc",
  "avc",
  "10bit",
  "8bit",
  "repack",
  "proper",
]);

// Punctuation-normalized releases can split a contraction across a space
// ("Don t" for "Don't"). Merge those remnants so all apostrophe spellings share
// one canonical token while keeping every other word boundary intact.
const APOSTROPHE_SUFFIXES = new Set(["t", "s", "d", "m", "re", "ve", "ll"]);

function textTokens(value: string) {
  const raw = lower(value)
    .replace(/&/g, " and ")
    .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/g, " ")
    .split(/[^a-z0-9+]+/)
    .filter(Boolean);
  const tokens: string[] = [];
  for (const token of raw) {
    const previous = tokens[tokens.length - 1];
    if (previous && APOSTROPHE_SUFFIXES.has(token) && /[a-z]$/.test(previous))
      tokens[tokens.length - 1] = previous + token;
    else tokens.push(token);
  }
  return tokens;
}

export type MovieTitleCheck = {
  matched: boolean;
  issue?: "ambiguous title" | "ambiguous year" | "wrong year or run";
  verifyYear: boolean;
};

export function checkMovieTitle(
  name: string,
  aliases: string[],
  targetYear: number,
): MovieTitleCheck {
  const release = textTokens(name);
  let best: string[] | undefined;
  for (const alias of aliases) {
    const candidate = textTokens(alias);
    if (!candidate.length || candidate.length > release.length) continue;
    if (!candidate.every((token, index) => release[index] === token)) continue;
    if (!best || candidate.length > best.length) best = candidate;
  }
  if (!best) return { matched: false, verifyYear: false };
  const suffix = release.slice(best.length);
  const years = [
    ...new Set(
      suffix
        .map((token) => (/^(?:19|20)\d{2}$/.test(token) ? Number(token) : NaN))
        .filter((year) => Number.isInteger(year) && year >= 1888),
    ),
  ];
  const stop = suffix.findIndex(
    (token) =>
      /^(?:19|20)\d{2}$/.test(token) ||
      TECH_TOKENS.has(token) ||
      /^(?:s\d{1,3}(?:e\d{1,4})?|season|episode)$/.test(token),
  );
  const beforeTech = stop === -1 ? suffix : suffix.slice(0, stop);
  const extra = beforeTech.find((token) => !PRE_TECH_TOKENS.has(token));
  if (extra) return { matched: true, issue: "ambiguous title", verifyYear: false };
  if (years.length > 1) return { matched: true, issue: "ambiguous year", verifyYear: false };
  if (years.length === 1 && years[0] !== targetYear)
    return { matched: true, issue: "wrong year or run", verifyYear: false };
  if (!years.length) return { matched: true, verifyYear: true };
  return { matched: true, verifyYear: false };
}

export function parseCuts(text: string) {
  const value = stripNoise(lower(text));
  const cuts: CutName[] = [];
  for (const { name, pattern } of CUT_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(value)) cuts.push(name);
  }
  return cuts;
}

function customEditionMatch(name: string, edition: string) {
  const tokens = lower(edition)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!tokens.length) return false;
  const hay = new Set(
    lower(name)
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  return tokens.every((token) => hay.has(token));
}

export function evaluateCut(name: string, edition?: string, explicitEdition?: string): CutEvidence {
  const rawName = explicitEdition ? name + " " + explicitEdition : name;
  const release = parseCuts(rawName);
  const requestedText = edition?.trim();
  if (!requestedText) {
    return {
      release,
      state: "none",
      match: false,
      label: release.length ? "cut " + release.join(" + ") : "no cut tags",
    };
  }
  const requestedCuts = parseCuts(requestedText);
  const requested = requestedCuts[0] ?? lower(requestedText);
  if (requestedCuts.length > 1) {
    return {
      requested,
      release,
      state: "ambiguous",
      match: false,
      label: "preferred edition has ambiguous cut tags: " + requestedCuts.join(" + "),
    };
  }
  if (requestedCuts.length === 1) {
    if (release.length > 1) {
      return {
        requested,
        release,
        state: "ambiguous",
        match: false,
        label: "ambiguous cut tags: " + release.join(" + ") + " (requested " + requested + ")",
      };
    }
    if (!release.length) {
      return {
        requested,
        release,
        state: "unknown",
        match: false,
        label: "requested " + requested + " cut not confirmed",
      };
    }
    if (release[0] === requestedCuts[0]) {
      return {
        requested,
        release,
        state: "match",
        match: true,
        label: "requested " + requested + " cut matched",
      };
    }
    return {
      requested,
      release,
      state: "conflict",
      match: false,
      label: "alternate cut: " + release[0] + " (requested " + requested + ")",
    };
  }
  const matched = customEditionMatch(rawName, requestedText);
  return {
    requested,
    release,
    state: matched ? "match" : release.length ? "conflict" : "unknown",
    match: matched,
    label: matched
      ? "requested edition " + requestedText + " matched"
      : "requested edition " + requestedText + " not confirmed",
  };
}

function parseSource(value: string | undefined): string {
  if (!value) return "unknown";
  const text = lower(value);
  if (/\bremux\b/.test(text)) return "remux";
  if (/\bweb[ .-]*rip\b/.test(text)) return "webrip";
  if (/\bweb[ .-]*dl\b/.test(text) || /\bweb\b/.test(text)) return "webdl";
  if (/\bblu[ .-]*ray\b|\bbluray\b|\bbdrip\b|\bbrrip\b|\bbdremux\b|\bbd\b/.test(text)) return "bluray";
  if (/\bhdtv\b/.test(text)) return "hdtv";
  if (/\bdvd(?:rip|scr|r)?\b/.test(text)) return "dvd";
  if (/\b(?:camrip|hdcam|telesync|telecine|hdts|cam)\b/.test(text)) return "cam";
  return "unknown";
}

function descriptionLines(description: string | undefined) {
  if (!description) return [];
  return description
    .slice(0, 20_000)
    .split(/\r?\n/)
    .slice(0, 120)
    .map((line) => line.slice(0, 500));
}

function descriptionSource(description: string | undefined) {
  for (const line of descriptionLines(description)) {
    const match = line.match(/\b(?:video\s+)?source\s*[:\-]\s*([a-z0-9 ._-]{2,40})/i);
    if (!match) continue;
    const parsed = parseSource(match[1]);
    if (parsed !== "unknown") return parsed;
  }
  return undefined;
}

function parseDescriptionBitrate(description: string | undefined) {
  let best: { kbps: number; priority: number } | undefined;
  for (const line of descriptionLines(description)) {
    const nonVideo =
      /\b(?:audio|ac-?3|e-?ac-?3|dts|truehd|aac|flac|opus|mp3|subtitle|subtitles|subs|srt|pgs|vobsub|caption|captions)\b/i.test(
        line,
      ) && !/\b(?:video|overall|total|average)\b/i.test(line);
    if (nonVideo) continue;
    const priority = /\bvideo\b/i.test(line)
      ? 3
      : /\b(?:overall|total|average)\b/i.test(line)
        ? 2
        : 1;
    for (const match of line.matchAll(
      /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(gbps|gbit\/s|gb\/s|mbps|mbit\/s|mb\/s|megabits?\/s|kbps|kbit\/s|kb\/s|kilobits?\/s)\b/gi,
    )) {
      const value = Number(match[1].replaceAll(",", ""));
      if (!Number.isFinite(value)) continue;
      const unit = match[2].toLowerCase();
      const kbps = value * (unit.startsWith("g") ? 1_000_000 : unit.startsWith("m") ? 1000 : 1);
      if (kbps < 50 || kbps > 1_000_000) continue;
      if (
        !best ||
        priority > best.priority ||
        (priority === best.priority && kbps > best.kbps)
      )
        best = { kbps: Math.round(kbps), priority };
    }
  }
  return best?.kbps;
}

function parseResolution(text: string) {
  let value = stripNoise(text);
  // 4K restoration/remaster labels are not proof of a 4K encode.
  value = value.replace(/\b(?:4k|8k)\b[\s._-]*(?:restor|remaster|scan|transfer)[a-z]*/g, " ");
  const tags: number[] = [];
  for (const match of value.matchAll(/\b(4320p|2160p|1080p|720p|576p|480p|4k|8k|uhd)\b/g)) {
    const tag = match[1];
    tags.push(
      tag === "8k" ? 4320 : tag === "4k" || tag === "uhd" ? 2160 : Number(tag.slice(0, -1)),
    );
  }
  const upscaled =
    /\b(?:upscal|upconver|fake|faux)[a-z]*\s+(?:to\s+)?(?:4k|2160p|8k|uhd)\b/i.test(value);
  if (upscaled) return { resolution: 1080, label: "upscaled/ambiguous", ambiguous: true };
  if (!tags.length) return { resolution: 0, label: "unknown resolution", ambiguous: false };
  const unique = [...new Set(tags)];
  const resolution = unique.length > 1 ? Math.min(...unique) : unique[0];
  return {
    resolution,
    label: resolution === 2160 ? "2160p" : resolution + "p",
    ambiguous: unique.length > 1,
  };
}

function formatBitrate(kbps: number) {
  return kbps >= 1000 ? (kbps / 1000).toFixed(kbps % 1000 === 0 ? 0 : 1) + " Mbps" : kbps + " kbps";
}

export function parseReleaseEvidence(
  hit: RankingInput,
  edition?: string,
): RankingEvidence {
  const cleanedName = cleaned(hit.name);
  const text = stripNoise(lower(hit.name));
  const missing: string[] = [];

  const resolution = parseResolution(text);
  const uhd = resolution.resolution >= 2160;
  const hdrToken =
    uhd &&
    (/\bhdr(?:10)?\+?\b|\bhlg\b|\b(?:dv|dovi)\b|\bdolby\s*vision\b/.test(text));
  const sdrToken = /\bsdr\b/.test(text);
  const hdr = hdrToken && !sdrToken;
  if (hdrToken && sdrToken) missing.push("conflicting HDR and SDR tags");
  const dolbyVision = hdr && (/\b(?:dv|dovi)\b|\bdolby\s*vision\b/.test(text));
  const atmos = /\batmos\b/.test(text);

  const explicitSource = hit.source ? parseSource(hit.source) : "unknown";
  const describedSource = descriptionSource(hit.description);
  const nameSource = parseSource(text);
  const source =
    explicitSource !== "unknown"
      ? explicitSource
      : describedSource && describedSource !== "unknown"
        ? describedSource
        : nameSource;
  const sourceOrigin: RankingEvidence["sourceOrigin"] =
    explicitSource !== "unknown"
      ? "metadata"
      : describedSource && describedSource !== "unknown"
        ? "description"
        : nameSource !== "unknown"
          ? "name"
          : "missing";
  const remux = source === "remux" || /\bremux\b/.test(text);
  if (source === "unknown" && !remux) missing.push("source");

  const metadataBitrate =
    typeof hit.bitrateKbps === "number" &&
    Number.isFinite(hit.bitrateKbps) &&
    hit.bitrateKbps >= 50 &&
    hit.bitrateKbps <= 1_000_000
      ? Math.round(hit.bitrateKbps)
      : undefined;
  const descriptionBitrate =
    metadataBitrate === undefined ? parseDescriptionBitrate(hit.description) : undefined;
  const bitrateKbps = metadataBitrate ?? descriptionBitrate;
  const bitrateOrigin =
    metadataBitrate !== undefined
      ? ("metadata" as const)
      : descriptionBitrate !== undefined
        ? ("description" as const)
        : undefined;

  const bytes =
    typeof hit.bytes === "number" && Number.isFinite(hit.bytes) && hit.bytes > 0
      ? hit.bytes
      : 0;
  const sizeMib = bytes / 2 ** 20;
  const runtime =
    typeof hit.runtimeMinutes === "number" &&
    Number.isFinite(hit.runtimeMinutes) &&
    hit.runtimeMinutes > 0 &&
    hit.runtimeMinutes <= 1000
      ? hit.runtimeMinutes
      : undefined;
  let proxyMib = sizeMib;
  let proxyOrigin: RankingEvidence["proxyOrigin"] = sizeMib > 0 ? "size" : "missing";
  if (bitrateKbps !== undefined) {
    const minutes = runtime ?? DEFAULT_RUNTIME_MINUTES;
    proxyMib = (bitrateKbps * 1000 * minutes * 60) / 8 / 2 ** 20;
    proxyOrigin = "bitrate";
  } else if (!sizeMib) {
    missing.push("bitrate/size");
  }
  if (!bytes && bitrateKbps === undefined) missing.push("size");

  const criterion = /\bcriterion\b/.test(text);
  const cut = evaluateCut(cleanedName, edition, hit.edition);
  if (resolution.ambiguous) missing.push("ambiguous resolution");
  if (parseCuts(cleanedName).length > 1) missing.push("ambiguous cut tags");

  return {
    resolution: resolution.label,
    uhd,
    hdr,
    dolbyVision,
    atmos,
    remux,
    criterion,
    source,
    sourceOrigin,
    bitrateKbps,
    bitrateOrigin,
    proxyMib,
    proxyOrigin,
    missing,
    cut,
  };
}

function resolutionPoints(evidence: RankingEvidence) {
  const match = evidence.resolution.match(/^(\d+)p$/);
  if (!match) return 1;
  const value = Number(match[1]);
  if (value >= 2160) return 4;
  if (value >= 1080) return 3;
  if (value >= 720) return 2;
  return 1;
}

export function rankMovieRelease(
  title: Title,
  hit: RankingInput,
  edition?: string,
): RankingExplanation {
  if (title.kind !== "movie" && title.kind !== "tv") {
    throw Error("MOVIE_TITLE_REQUIRED");
  }
  const evidence = parseReleaseEvidence(hit, edition);
  const reasons: string[] = [];
  let band: RankingExplanation["band"] = "technical";
  let bandScore = 0;
  if (evidence.criterion) {
    band = evidence.uhd ? "criterion-4k" : "criterion";
    bandScore = evidence.uhd ? CRITERION_4K : CRITERION;
    reasons.push(evidence.uhd ? "Criterion 4K tier" : "Criterion tier");
  } else if (edition?.trim()) {
    switch (evidence.cut.state) {
      case "match":
        band = "edition-match";
        bandScore = EDITION_MATCH;
        reasons.push(evidence.cut.label);
        break;
      case "conflict":
        band = "edition-conflict";
        bandScore = EDITION_CONFLICT;
        reasons.push(evidence.cut.label);
        break;
      case "ambiguous":
        band = "edition-ambiguous";
        bandScore = EDITION_AMBIGUOUS;
        reasons.push(evidence.cut.label);
        break;
      default:
        band = "edition-unknown";
        bandScore = EDITION_UNKNOWN;
        reasons.push(evidence.cut.label);
        break;
    }
  }

  const sourceBonus = evidence.remux ? 50 : (SOURCE_BONUS[evidence.source] ?? 0);
  const sub =
    resolutionPoints(evidence) * 100 +
    sourceBonus +
    Number(evidence.dolbyVision) * 10 +
    Number(evidence.atmos);
  const proxy = Math.min(Math.floor(evidence.proxyMib), 999_999);
  const tech = evidence.hdr
    ? 2_000_000_000 + sub * 1_000_000 + proxy
    : Math.min(Math.floor(evidence.proxyMib), 1_000_000) * 1000 + sub;
  const score = bandScore + tech;

  if (evidence.sourceOrigin === "metadata") reasons.push("source from release metadata");
  else if (evidence.sourceOrigin === "description") reasons.push("source from description");
  else if (evidence.sourceOrigin === "name") reasons.push("source from release name");
  if (evidence.bitrateOrigin === "metadata")
    reasons.push("explicit bitrate " + formatBitrate(evidence.bitrateKbps!) + " from metadata");
  else if (evidence.bitrateOrigin === "description")
    reasons.push(
      "explicit bitrate " +
        formatBitrate(evidence.bitrateKbps!) +
        " from description overrides size proxy",
    );
  else if (evidence.proxyOrigin === "size")
    reasons.push("bitrate estimated from size proxy");
  else reasons.push("bitrate and size missing");
  if (evidence.resolution.includes("ambiguous")) reasons.push("ambiguous resolution tags");
  if (evidence.cut.state === "conflict" || evidence.cut.state === "ambiguous")
    reasons.push(evidence.cut.label);
  if (evidence.missing.length) reasons.push("missing evidence: " + evidence.missing.join(", "));

  const bandLabel =
    band === "criterion-4k"
      ? "Criterion 4K"
      : band === "criterion"
        ? "Criterion"
        : band === "edition-match"
          ? "preferred edition match"
          : band === "edition-conflict"
            ? "alternate cut"
            : band === "edition-ambiguous"
              ? "ambiguous cut"
              : band === "edition-unknown"
                ? "edition not confirmed"
                : "technical";
  const parts = [
    bandLabel,
    evidence.resolution,
    evidence.hdr ? (evidence.dolbyVision ? "HDR DV" : "HDR") : "",
    evidence.remux ? "remux" : evidence.source !== "unknown" ? evidence.source : "",
    evidence.bitrateKbps
      ? "explicit " + formatBitrate(evidence.bitrateKbps)
      : evidence.proxyMib > 0
        ? "size proxy " + Math.round(evidence.proxyMib) + " MiB"
        : "bitrate/size unknown",
    evidence.atmos ? "Atmos" : "",
    edition?.trim() ? evidence.cut.label : "",
    evidence.missing.length ? "missing " + evidence.missing.join(", ") : "",
  ].filter(Boolean);

  return {
    score,
    band,
    summary: parts.join(" · "),
    reasons,
    evidence,
  };
}
