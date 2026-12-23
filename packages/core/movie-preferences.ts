export type MovieLanguage = "Spanish" | "English";
export type MovieAudio = MovieLanguage | "original";
export type MoviePreferences = { audio?: MovieAudio; subtitles?: MovieLanguage };
export type SubtitleLanguage = "en" | "es";

// English subtitle evidence is always required. Spanish (es or es-419) is only
// required when the request explicitly asks for Spanish subtitles.
export function requiredSubtitleLanguages(preference?: unknown): SubtitleLanguage[] {
  return normalizeMovieLanguage(preference) === "Spanish" ||
    normalizeAudioLanguage(preference) === "Spanish"
    ? ["en", "es"]
    : ["en"];
}

export function subtitleLanguagesPresent(
  languages: Iterable<string>,
  required: readonly SubtitleLanguage[],
): boolean {
  const present = new Set(languages);
  return required.every((language) =>
    language === "es" ? present.has("es") || present.has("es-419") : present.has(language),
  );
}

export type AudioPreferenceState = "none" | "match" | "mismatch" | "unknown";
export type AudioPreferenceResult = {
  requested?: MovieAudio;
  state: AudioPreferenceState;
  languages: string[];
  original: boolean;
  source: "probe" | "release" | "none";
  label: string;
};

export type AudioEvidenceInput = {
  name?: string;
  description?: string;
  audioLanguages?: string[];
  originalAudio?: boolean;
  probed?: Array<string | { language?: string } | null | undefined>;
};

const LANGUAGE_ALIASES: Record<string, string[]> = {
  Spanish: [
    "spanish",
    "espanol",
    "castellano",
    "castilian",
    "latino",
    "latina",
    "latinoamericano",
    "latinoamericana",
    "latin american spanish",
    "spanish latino",
    "spanish latin",
    "spa",
    "es",
    "es-419",
    "es-mx",
    "es-es",
    "es-ar",
    "es-co",
    "es-cl",
    "es-pe",
    "es-us",
    "es-005",
    "es-la",
    "spanish-spanish",
  ],
  English: [
    "english",
    "ingles",
    "eng",
    "en",
    "en-us",
    "en-gb",
    "en-ca",
    "en-au",
    "en-ie",
  ],
  Japanese: ["japanese", "japones", "jpn", "ja", "jp"],
  French: ["french", "frances", "francais", "fra", "fre", "fr", "fr-fr", "fr-ca"],
  German: ["german", "aleman", "deu", "ger", "de", "de-de"],
  Italian: ["italian", "italiano", "ita", "it", "it-it"],
  Portuguese: ["portuguese", "portugues", "por", "pt", "pt-br", "pt-pt"],
  Korean: ["korean", "coreano", "kor", "ko", "ko-kr"],
  Chinese: [
    "chinese",
    "chino",
    "mandarin",
    "cantonese",
    "chi",
    "zho",
    "zh",
    "cmn",
    "yue",
    "zh-cn",
    "zh-tw",
    "zh-hk",
  ],
  Russian: ["russian", "ruso", "rus", "ru", "ru-ru"],
  Arabic: ["arabic", "arabe", "ara", "ar", "ar-sa"],
  Hindi: ["hindi", "hin", "hi"],
  Turkish: ["turkish", "turco", "tur", "tr"],
  Polish: ["polish", "polaco", "pol", "pl"],
  Dutch: ["dutch", "neerlandes", "nld", "dut", "nl"],
  Swedish: ["swedish", "sueco", "swe", "sv"],
  Norwegian: ["norwegian", "noruego", "nor", "no", "nb"],
  Danish: ["danish", "danes", "dan", "da"],
  Finnish: ["finnish", "finlandes", "fin", "fi"],
  Czech: ["czech", "checo", "ces", "cze", "cs"],
  Greek: ["greek", "griego", "ell", "gre", "el"],
  Hebrew: ["hebrew", "hebreo", "heb", "he", "iw"],
  Thai: ["thai", "tailandes", "tha", "th"],
  Indonesian: ["indonesian", "indonesio", "ind", "id"],
  Vietnamese: ["vietnamese", "vietnamita", "vie", "vi"],
  Ukrainian: ["ukrainian", "ucraniano", "ukr", "uk"],
  Romanian: ["romanian", "rumano", "ron", "rum", "ro"],
  Hungarian: ["hungarian", "hungaro", "hun", "hu"],
  Tamil: ["tamil", "tam", "ta"],
  Telugu: ["telugu", "tel", "te"],
  Malay: ["malay", "malayo", "msa", "may", "ms"],
  Bengali: ["bengali", "ben", "bn"],
  Punjabi: ["punjabi", "pan", "pa"],
  Filipino: ["filipino", "tagalog", "fil", "tl"],
};

const flat = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/_/g, "-")
    .replace(/\s+/g, " ")
    .trim();

const ALIASES = new Map<string, string>();
for (const [language, names] of Object.entries(LANGUAGE_ALIASES)) {
  for (const name of names) ALIASES.set(flat(name), language);
}
const aliasPattern = [...new Set([...ALIASES.keys()].flatMap((name) => [name, name.replaceAll(" ", "\\s+")]))]
  .sort((a, b) => b.length - a.length)
  .join("|");
const LANGUAGE_MATCH = new RegExp(`(?<![\\p{L}\\p{N}])(${aliasPattern})(?![\\p{L}\\p{N}])`, "giu");

export function normalizeAudioLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const normalized = flat(value);
  if (!normalized || /^(?:und|unknown|zxx|mul|mis|none|n\/a)$/.test(normalized)) return;
  return ALIASES.get(normalized);
}

export function normalizeMovieAudio(value: unknown): MovieAudio | undefined {
  if (typeof value !== "string") return;
  const normalized = flat(value);
  if (normalized === "original") return "original";
  if (normalized === "spanish" || normalized === "espanol" || normalized === "es") return "Spanish";
  if (normalized === "english" || normalized === "ingles" || normalized === "en") return "English";
}

export function normalizeMovieLanguage(value: unknown): MovieLanguage | undefined {
  const audio = normalizeMovieAudio(value);
  return audio === "Spanish" || audio === "English" ? audio : undefined;
}

export function parseStoredMoviePreferences(
  audio: unknown,
  subtitles: unknown,
): MoviePreferences | undefined {
  const audioPreference = normalizeMovieAudio(audio);
  const subtitlePreference = normalizeMovieLanguage(subtitles);
  if (!audioPreference && !subtitlePreference) return;
  return {
    ...(audioPreference ? { audio: audioPreference } : {}),
    ...(subtitlePreference ? { subtitles: subtitlePreference } : {}),
  };
}

const ORIGINAL_MARKER =
  /\b(?:original\s+(?:audio|language|version|track)|(?:audio|language|version)\s+original|idioma\s+original|versi[oó]n\s+original|vose|vostfr|vosi)\b/iu;
const ORIGINAL_CODE = /\b(?:VOSE|VOSTFR|VO)\b/u;
const CUE_MATCH =
  /(?<![\p{L}\p{N}])(?:(audio|sound|language|idioma|doblaje|dubbing|dub(?:bed)?|doblada|doblado)|(captions?|subs?|subtitles?|subt[ií]tulos?|subbed|subtitulad[ao]s?))(?![\p{L}\p{N}])/giu;

type ClauseToken =
  | { kind: "language"; start: number; end: number; language: string }
  | { kind: "cue"; start: number; end: number; cue: "audio" | "sub" };

function clauseTokens(line: string): ClauseToken[] {
  const tokens: ClauseToken[] = [];
  LANGUAGE_MATCH.lastIndex = 0;
  for (const match of line.matchAll(LANGUAGE_MATCH)) {
    const language = ALIASES.get(flat(match[1]));
    if (language)
      tokens.push({
        kind: "language",
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        language,
      });
  }
  CUE_MATCH.lastIndex = 0;
  for (const match of line.matchAll(CUE_MATCH)) {
    tokens.push({
      kind: "cue",
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      cue: match[1] ? "audio" : "sub",
    });
  }
  return tokens.sort((a, b) => a.start - b.start || a.end - b.end);
}

// Parse each line's clauses by cue ownership. A language attaches to a cue by
// explicit label ("Audio: English"), a prefix phrase ("English Audio") or its
// nearest preceding cue; subtitle cues never contribute audio languages.
function lineAudioEvidence(line: string) {
  const tokens = clauseTokens(line);
  // A delimiterless cue-first alternating run such as
  // "Subtitles English Audio Spanish" can be read as either prefix pairing
  // (English Audio) or suffix pairing (Subtitles English / Audio Spanish).
  // Do not guess an audio language when every cue-language boundary is bare whitespace.
  const uncertainCueRun =
    tokens.length >= 3 &&
    tokens[0]?.kind === "cue" &&
    tokens.every((token, index) => token.kind === (index % 2 === 0 ? "cue" : "language")) &&
    tokens
      .slice(0, -1)
      .every((token, index) => /^\s*$/u.test(line.slice(token.end, tokens[index + 1].start)));
  if (uncertainCueRun) return new Set<string>();
  const assigned = new Set<number>();
  const cueLanguages = new Map<number, string[]>();
  const assign = (cueIndex: number, language: string) => {
    const list = cueLanguages.get(cueIndex) ?? [];
    list.push(language);
    cueLanguages.set(cueIndex, list);
  };
  for (let i = 0; i < tokens.length; i++) {
    const cue = tokens[i];
    if (cue.kind !== "cue") continue;
    const next = tokens[i + 1];
    if (next?.kind !== "language") continue;
    const gap = line.slice(cue.end, next.start);
    if (/^\s*[:=]\s*$/u.test(gap)) {
      assign(i, next.language);
      assigned.add(i + 1);
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const language = tokens[i];
    if (language.kind !== "language" || assigned.has(i)) continue;
    const next = tokens[i + 1];
    if (next?.kind !== "cue") continue;
    const gap = line.slice(language.end, next.start);
    if (/^[\s(\[]*$/u.test(gap)) {
      assign(i + 1, language.language);
      assigned.add(i);
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const language = tokens[i];
    if (language.kind !== "language" || assigned.has(i)) continue;
    let previous = -1;
    let following = -1;
    for (let j = 0; j < tokens.length; j++) {
      if (tokens[j].kind !== "cue") continue;
      if (j < i) previous = j;
      if (j > i && following === -1) following = j;
    }
    if (previous >= 0) assign(previous, language.language);
    else if (following >= 0) assign(following, language.language);
  }
  const languages = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const cue = tokens[i];
    if (cue.kind !== "cue" || cue.cue !== "audio") continue;
    for (const language of cueLanguages.get(i) ?? []) languages.add(language);
  }
  return languages;
}

export function releaseAudioEvidence(input: Pick<AudioEvidenceInput, "name" | "description">) {
  const raw = [input.name ?? "", input.description ?? ""].join("\n");
  const original = ORIGINAL_MARKER.test(raw) || ORIGINAL_CODE.test(raw);
  const languages = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const language of lineAudioEvidence(line)) languages.add(language);
  }
  return { languages: [...languages], original };
}

export function probedAudioLanguages(
  input: AudioEvidenceInput["probed"] | { audio?: Array<{ language?: string }> } | null | undefined,
): string[] {
  const values = Array.isArray(input)
    ? input
    : input && typeof input === "object" && Array.isArray(input.audio)
      ? input.audio
      : [];
  const found = new Set<string>();
  for (const item of values) {
    const raw = typeof item === "string" ? item : item?.language;
    const language = normalizeAudioLanguage(raw);
    if (language) found.add(language);
  }
  return [...found];
}

export function audioEvidence(input: AudioEvidenceInput) {
  const rawProbe = input.probed ?? input.audioLanguages;
  const probePresent = Array.isArray(rawProbe) && rawProbe.length > 0;
  const probed = probedAudioLanguages(rawProbe);
  const release = releaseAudioEvidence(input);
  // Existing probed streams are authoritative when present: an untagged or
  // mismatching probe is not replaced by optimistic release text.
  const languages = probePresent ? probed : release.languages;
  return {
    languages,
    // Existing stream probes (tagged or untagged) are authoritative. Release
    // text cannot claim original audio over them; only structured verified
    // original evidence counts once a probe exists.
    original: input.originalAudio === true || (!probePresent && release.original),
    originalVerified: input.originalAudio === true,
    source: probePresent
      ? ("probe" as const)
      : release.languages.length
        ? ("release" as const)
        : ("none" as const),
  };
}

export function evaluateMovieAudioPreference(
  requested: MovieAudio | undefined,
  input: AudioEvidenceInput,
): AudioPreferenceResult {
  if (!requested)
    return { state: "none", languages: [], original: false, source: "none", label: "" };
  const evidence = audioEvidence(input);
  const sourceLabel =
    evidence.source === "probe"
      ? "probed streams"
      : evidence.source === "release"
        ? "release metadata"
        : "no trustworthy audio evidence";
  const found = evidence.languages.length ? `: ${evidence.languages.join(", ")}` : "";
  if (requested === "original") {
    if (evidence.original)
      return {
        requested,
        state: "match",
        languages: evidence.languages,
        original: true,
        source: "release",
        label: evidence.originalVerified
          ? "Original audio matched (verified original audio evidence)"
          : "Original audio matched (release metadata explicitly marks original audio)",
      };
    return {
      requested,
      state: "unknown",
      languages: evidence.languages,
      original: false,
      source: evidence.source,
      label: "Original audio unknown (original language is not verified; not assumed)",
    };
  }
  if (evidence.languages.includes(requested))
    return {
      requested,
      state: "match",
      languages: evidence.languages,
      original: evidence.original,
      source: evidence.source,
      label: `${requested} audio matched (${sourceLabel}${found})`,
    };
  if (evidence.languages.length)
    return {
      requested,
      state: "mismatch",
      languages: evidence.languages,
      original: evidence.original,
      source: evidence.source,
      label: `${requested} audio mismatch (${sourceLabel}${found})`,
    };
  return {
    requested,
    state: "unknown",
    languages: [],
    original: evidence.original,
    source: evidence.source,
    label:
      evidence.source === "probe"
        ? `${requested} audio unknown (probed streams do not name an audio language)`
        : `${requested} audio unknown (no trustworthy audio evidence)`,
  };
}

export function audioPreferenceRank(result: AudioPreferenceResult | undefined) {
  if (!result || result.state === "none") return 1;
  return result.state === "match" ? 2 : result.state === "unknown" ? 1 : 0;
}
