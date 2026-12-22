export type MovieLanguage = "Spanish" | "English";
export type MovieAudio = MovieLanguage | "original";
export type MoviePreferences = { audio?: MovieAudio; subtitles?: MovieLanguage };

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

function languageNames(value: string) {
  LANGUAGE_MATCH.lastIndex = 0;
  const found = new Set<string>();
  for (const match of value.matchAll(LANGUAGE_MATCH)) {
    const language = ALIASES.get(flat(match[1]));
    if (language) found.add(language);
  }
  return [...found];
}

const ORIGINAL_MARKER =
  /\b(?:original\s+(?:audio|language|version|track)|(?:audio|language|version)\s+original|idioma\s+original|versi[oó]n\s+original|vose|vostfr|vosi)\b/giu;
const ORIGINAL_CODE = /\b(?:VOSE|VOSTFR|VO)\b/u;

export function releaseAudioEvidence(input: Pick<AudioEvidenceInput, "name" | "description">) {
  const raw = [input.name ?? "", input.description ?? ""].join("\n");
  ORIGINAL_MARKER.lastIndex = 0;
  let original = ORIGINAL_MARKER.test(raw) || ORIGINAL_CODE.test(raw);
  const masked = raw
    // Remove subtitle-only clauses so "Spanish subs" or "Subtitles: Spanish"
    // never becomes a dub/audio match.
    .replace(
      /\b(?:multi[ -]?)?(?:subs?|subtitles?|subt[ií]tulos?|subbed|subtitulad[ao]s?)\b(?:(?!\b(?:audio|sound|language|idioma|doblaje|dubbing|dub)\b)[^\n\r|;])*/giu,
      " ",
    )
    .replace(/\b(?:vose|vostfr|vosi|vosub|sub\s*espa[nñ]ol|sub\s*eng)\b/giu, " ")
    .replace(/\b[\p{L}]+\s+(?:subs?|subtitles?|subt[ií]tulos?)\b/giu, " ");
  const languages = new Set<string>();
  const segments: string[] = [];
  const cue =
    /\b(?:audio|sound|language|idioma|doblaje|dubbing|dub(?:bed)?)\b(?:\s+(?:track|tracks|stream|streams|language|lang|idioma))?\s*[:=\-]?\s*([^\n\r|;]{0,100})/giu;
  for (const match of masked.matchAll(cue)) {
    segments.push(match[1]);
    if (/\boriginal\b/iu.test(match[1])) original = true;
  }
  const dual = /\b(?:dual|multi)[ -]?audio\b\s*[:=\-]?\s*([^\n\r|;]{0,100})/giu;
  for (const match of masked.matchAll(dual)) {
    segments.push(match[1]);
    if (/\boriginal\b/iu.test(match[1])) original = true;
  }
  const before = new RegExp(
    `(?:${aliasPattern})(?:\\s*[/&+,]\\s*(?:${aliasPattern}))*\\s+(?:audio|dub(?:bed)?|doblaje|doblada|doblado|sound)\\b`,
    "giu",
  );
  for (const match of masked.matchAll(before)) segments.push(match[0]);
  for (const segment of segments) for (const language of languageNames(segment)) languages.add(language);
  if (original) ORIGINAL_MARKER.lastIndex = 0;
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
    original: input.originalAudio === true || release.original,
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
        label: "Original audio matched (release metadata explicitly marks original audio)",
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
