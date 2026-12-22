import { parseFilmQuery } from "./films";

export type MovieLanguage = "Spanish" | "English";
export type MovieAudio = MovieLanguage | "original";

export type MovieIntent = {
  raw: string;
  title: string;
  query: string;
  local: string;
  year?: number;
  director?: string;
  platform?: string;
  subtitleLanguage?: MovieLanguage;
  subtitles?: string;
  audio?: MovieAudio;
  audioNote?: string;
};

const SUB = "(?:subs?|subtitles?|subt[ií]tulos?|captions?)";
const LANG_PARTS =
  "latin\\s+american\\s+spanish|castilian|castellano|spanish|english|espa[nñ]ol(?:\\s+latino(?:americana)?)?|ingl[eé]s|latino(?:americana)?|latina|mexican[ao]s?";
const lang = `(?<![\\p{L}])(${LANG_PARTS})(?![\\p{L}])`;

function languageOf(value: string): MovieLanguage {
  return /\b(?:english|ingl[eé]s)\b/i.test(value) ? "English" : "Spanish";
}

const subtitlePatterns = [
  new RegExp(`\\b(?:with|con)\\s+(?:the\\s+|los\\s+|las\\s+)?${SUB}\\s+(?:in|en)\\s+${lang}`, "giu"),
  new RegExp(`\\b(?:with|con)\\s+${lang}\\s+${SUB}`, "giu"),
  new RegExp(`\\b${lang}\\s+${SUB}`, "giu"),
  new RegExp(`\\b${SUB}\\s+(?:in|en)\\s+${lang}`, "giu"),
  new RegExp(`\\bsubtitulad[ao]s?\\s+(?:en|al)\\s+${lang}`, "giu"),
];
const audioPatterns = [
  new RegExp(`\\b(?:with|con)\\s+(?:the\\s+)?audio\\s+(?:in|en)\\s+${lang}`, "giu"),
  new RegExp(`\\b(?:with|con)\\s+${lang}\\s+audio\\b`, "giu"),
  new RegExp(`\\b${lang}\\s+audio\\b`, "giu"),
  new RegExp(`\\baudio\\s+(?:in|en)\\s+${lang}`, "giu"),
  new RegExp(`\\b(?:${LANG_PARTS})\\s+(?:doblada|doblado|doblaje|dub|dubbed)\\b`, "giu"),
  new RegExp(`\\b(?:doblada|doblado|doblaje|dub(?:bed)?)\\s+(?:al?\\s+|in\\s+|en\\s+|to\\s+)?${lang}`, "giu"),
  new RegExp(`\\b(?:versi[oó]n\\s+)?(?:doblada|doblado)\\s+(?:al?\\s+|en\\s+)${lang}`, "giu"),
];
const originalAudio = /\b(?:audio\s+original|original\s+audio|versi[oó]n\s+original)\b/giu;

const trailingNoise =
  /(?:^|[\s,;:.!?¡¿])(?:please|pls|plz|por\s+favor|porfa|porfavor|gracias|thanks|thank\s+you)(?=$|[\s,;:.!?¡¿])/giu;
const connectorEdges =
  /^(?:[\s,;:.!?¡¿"'“”‘’&+\-–]+|\b(?:with|con|and|y|plus|only|solo|sólo)\b\s*)+|(?:[\s,;:.!?¡¿"'“”‘’&+\-–]+|\s+\b(?:with|con|and|y|plus|only|solo|sólo)\b)+$/giu;

function extractScope(raw: string) {
  let text = raw.replace(/\s+/g, " ").trim();
  let subtitleLanguage: MovieLanguage | undefined;
  let audio: MovieAudio | undefined;
  const strip = (pattern: RegExp, kind: "sub" | "audio") => {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (match: string) => {
      const detected = languageOf(match);
      if (kind === "sub") subtitleLanguage ??= detected;
      else audio ??= detected;
      return " ";
    });
  };
  for (const pattern of subtitlePatterns) strip(pattern, "sub");
  originalAudio.lastIndex = 0;
  text = text.replace(originalAudio, () => {
    audio ??= "original";
    return " ";
  });
  for (const pattern of audioPatterns) strip(pattern, "audio");
  // Remove an orphaned unspecified "and audio"/"and subtitles" left behind by a
  // partially explicit scope phrase; never infer its language.
  text = text
    .replace(
      /\b(?:and|y)\s+(?:the\s+|los\s+|las\s+)?(?:audio|subtitles?|subs?|subt[ií]tulos?)\b/giu,
      " ",
    )
    .replace(trailingNoise, " ")
    .replace(/\s+/g, " ")
    .replace(connectorEdges, "")
    .replace(/\s+/g, " ")
    .trim();
  return { text, subtitleLanguage, audio };
}

const englishLead =
  /^(?:(?:hey|hi|yo|ok|okay|so|please|pls|plz|kindly)[\s,]+)*(?:(?:can|could|would|will)\s+(?:you|u)\s+(?:please\s+)?|(?:i|we)\s+(?:would\s+like|'d\s+like|want|wanna|need)\s+(?:to\s+)?|(?:i'?m|i\s+am)\s+looking\s+for\s+|(?:help\s+me\s+)?(?:to\s+)?)?(download|get|grab|find|fetch|add|request|pull|search(?:\s+for)?|look\s+up|looking\s+for)\b\s*/iu;
const englishPolite = /^(?:(?:hey|hi|yo|ok|okay|so|please|pls|plz|kindly)[\s,]+)+/iu;
const spanishLead =
  /^(?:(?:hola|oye|disculpa|perdona|por\s+favor|porfa|porfavor)[\s,]*)*(?:(?:me\s+gustar[ií]a|quiero|necesito|(?:me\s+)?puedes|(?:me\s+)?puede|(?:me\s+)?podr[ií]as|me\s+ayudas\s+a|ay[uú]dame\s+a)\s+)?(?:desc[aá]rgal[ao]s?|desc[aá]rgame|desc[aá]rga(?:me|la|lo|las|los)?|desc[aá]rgar|b[aá]jame|b[aá]jalo|b[aá]jala|b[aá]ja(?:me|la|lo|las|los)?|bajar|cons[ií]gueme|consigue|conseguir|busca(?:me)?|buscar|encuentra(?:me)?|encontrar|obt[eé]n|obtener|a[nñ]ade(?:me)?|a[nñ]adir|agrega(?:me)?|agregar|pide|pedir)\b\s*/iu;
const spanishWant = /^(?:(?:quiero|necesito|me\s+gustar[ií]a|me\s+gustaría)\b\s*)+/iu;

const kindWord = /\b(?:movie|film|flick|pel[ií]cula|peli|filme)\b/iu;
const otherKind =
  /\b(?:anime|manga|c[oó]mic(?:book|\s+book)?|tv\s+show|tv\s+series|serie|temporada|season|episode|episodio|cap[ií]tulo|chapter|issue)\b/iu;
const statusQuestion =
  /^(?:what|what's|whats|how|which|status|qu[eé]|c[oó]mo|cu[aá]l|stop\b|yes\b|no\b|cancel\b|confirm\b|next\b|more\b|rest\b|continue\b)/iu;

function stripEdges(value: string) {
  return value
    .replace(/[?!¡¿]+$/g, "")
    .replace(/^[\s,;:.!?¡¿"'“”‘’&+\-–]+|[\s,;:.!?¡¿"'“”‘’&+\-–]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTarget(value: string) {
  let text = value.trim();
  for (let i = 0; i < 2; i++) {
    const next = text
      .replace(/^(?:me|us|for)(?:\s+|$)/iu, "")
      .replace(
        /^(?:the|a|an|that|this|my|la|el|una|un|los|las|ese|esa|mi)(?:\s+|$)/iu,
        "",
      )
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

function trailingPerson(words: string[]) {
  if (words.length < 3) return;
  for (let drop = 2; drop <= 3 && drop < words.length; drop++) {
    const suffix = words.slice(-drop);
    const remaining = words.slice(0, -drop);
    const suffixProper = suffix.every((word) => /^\p{Lu}[\p{L}'’.-]*$/u.test(word));
    if (!suffixProper) continue;
    if (remaining.length < 3) {
      if (remaining.length === 1 && !/^\p{Ll}/u.test(remaining[0])) continue;
      if (remaining.length === 2 && !remaining.some((word) => /^\p{Ll}/u.test(word))) continue;
    }
    if (remaining.every((word) => /^(?:the|a|an|el|la|los|las)$/i.test(word))) continue;
    return { title: remaining.join(" "), person: suffix.join(" ") };
  }
}

function parseContext(raw: string): {
  title: string;
  year?: number;
  director?: string;
  platform?: string;
} {
  const parsed = parseFilmQuery(raw);
  let title = parsed.base;
  let director = parsed.director;
  const platform = parsed.platform;
  const words = title.split(/\s+/).filter(Boolean);
  const trailing = !director ? trailingPerson(words) : undefined;
  if (trailing) {
    title = trailing.title;
    director = trailing.person;
  }
  return {
    title,
    ...(parsed.year !== undefined ? { year: parsed.year } : {}),
    ...(director ? { director } : {}),
    ...(platform ? { platform } : {}),
  };
}

const KIND_SOURCE = "movie|film|flick|pel[ií]cula|peli|filme";
const LEAD_KIND = new RegExp(
  `^(?:the|a|an|la|el|una|un|los|las|mi|my)\\s+(${KIND_SOURCE})\\b\\s*(.*)$`,
  "iu",
);
const SPANISH_KIND = /^(?:pel[ií]cula|peli|filme)$/iu;

// Split media-kind markers from literal title words. "Movie 43", "Film Stars
// Don't Die in Liverpool" and "The Lego Movie" keep their title word; trailing
// lowercase markers and explicit leading markers are removed.
function splitMovieText(input: string): { titleText: string; afterKind: string } {
  const text = input.trim();
  if (!text) return { titleText: "", afterKind: "" };
  const lead = text.match(LEAD_KIND);
  if (lead) {
    const token = lead[1];
    const rest = lead[2].trim();
    const marker = /^\p{Ll}/u.test(token) || SPANISH_KIND.test(token) || !rest;
    if (marker) return splitMovieText(rest);
  }
  const matches = [...text.matchAll(new RegExp(`\\b(?:${KIND_SOURCE})\\b`, "giu"))];
  if (!matches.length) return { titleText: text, afterKind: "" };
  const last = matches[matches.length - 1];
  if (!last) return { titleText: text, afterKind: "" };
  const tail = text.slice((last.index ?? 0) + last[0].length).trim();
  const before = text.slice(0, last.index).trim();
  if (before && (!tail || /^[.!?,;]+$/.test(tail))) {
    const words = before.split(/\s+/).filter(Boolean);
    const startsArticle =
      /^(?:the|a|an|la|el|una|un|los|las|mi|my)\b/iu.test(before);
    const marker =
      matches.length > 1 ||
      /^\p{Ll}/u.test(last[0]) ||
      (words.length === 1 && !startsArticle);
    if (marker) return splitMovieText(before);
    return { titleText: text, afterKind: "" };
  }
  const first = matches[0];
  if (first.index === 0) {
    const rest = text.slice(first[0].length).trim();
    if (!rest) return { titleText: "", afterKind: "" };
    if (matches.length > 1) return splitMovieText(rest);
    if (/^\p{Ll}/u.test(first[0]) && !/^\d/.test(rest)) return splitMovieText(rest);
    return { titleText: text, afterKind: "" };
  }
  const after = text.slice((first.index ?? 0) + first[0].length).trim();
  if (/^(?:\d{1,2}\b|ii\b|iii\b|iv\b|v\b|part\b|chapter\b|episode\b)/iu.test(after))
    return { titleText: text, afterKind: "" };
  const beforeFirst = text.slice(0, first.index).trim();
  const beforeWords = beforeFirst.split(/\s+/).filter(Boolean);
  if (
    beforeWords.every((word) => /^(?:the|a|an|la|el|una|un|los|las|mi|my)$/iu.test(word)) &&
    /^\p{Lu}/u.test(first[0])
  )
    return { titleText: text, afterKind: "" };
  return { titleText: beforeFirst, afterKind: after };
}

// Interpret a natural movie request in informal English or Spanish without
// public lookups. Title text and explicit scope stay separate: a Spanish
// audio/dub request is never converted into a subtitle request and vice versa.
export function interpretMovieRequest(raw: string): MovieIntent | undefined {
  if (!raw || raw.length > 500) return;
  let text = raw.trim().replace(/^[¿¡]+\s*/, "");
  if (!text || text.startsWith("/") || statusQuestion.test(text)) return;
  const scope = extractScope(text);
  text = scope.text;
  const hasKind = kindWord.test(text);
  const hasOtherKind = otherKind.test(text);
  if (!hasKind && hasOtherKind) return;
  if (!hasKind && statusQuestion.test(text)) return;
  const english = text.match(englishLead);
  if (english) {
    text = text.slice(english[0].length);
  } else {
    const polite = text.match(englishPolite);
    if (polite) text = text.slice(polite[0].length);
    const spanish = text.match(spanishLead);
    if (spanish) {
      text = text.slice(spanish[0].length);
      const want = text.match(spanishWant);
      if (want) text = text.slice(want[0].length);
    } else {
      const want = text.match(spanishWant);
      if (want) text = text.slice(want[0].length);
    }
  }
  if (!hasKind) {
    const probe = parseFilmQuery(text);
    const contextual =
      scope.subtitleLanguage !== undefined ||
      scope.audio !== undefined ||
      probe.platform !== undefined ||
      probe.year !== undefined ||
      probe.director !== undefined ||
      trailingPerson(probe.base.split(/\s+/).filter(Boolean)) !== undefined;
    if (!contextual) return;
  }
  if (hasOtherKind) return;
  const split = splitMovieText(text);
  let titleText = split.titleText;
  const afterKind = split.afterKind;
  if (afterKind) {
    const cleanedAfter = afterKind.replace(
      /^(?:directed\s+by|dirigida\s+por|dirigido\s+por|by|from|with|con|starring|de|por)\s+/iu,
      "",
    );
    const bareYear = cleanedAfter.match(/^[\(\[]?((?:18|19|20)\d{2})[\)\]]?$/);
    if (bareYear) {
      titleText = `${titleText} ${bareYear[1]}`;
    } else if (cleanedAfter) {
      const after = parseFilmQuery(cleanedAfter);
      if (after.director) titleText = `${titleText} directed by ${after.director}`;
      else if (after.base) {
        const words = after.base.split(/\s+/).filter(Boolean);
        if (words.length <= 4 && words.some((word) => /^\p{Lu}/u.test(word)))
          titleText = `${titleText} directed by ${after.base}`;
      }
      if (after.platform) titleText = `${titleText} on ${after.platform}`;
      if (after.year !== undefined) titleText = `${titleText} ${after.year}`;
    }
  }
  titleText = stripTarget(stripEdges(titleText));
  if (!titleText) return;
  const context = parseContext(titleText);
  const title = stripEdges(context.title);
  if (!title || title.length > 120) return;
  const query = [
    title,
    ...(context.year !== undefined ? [String(context.year)] : []),
    ...(context.platform ? [`on ${context.platform}`] : []),
    ...(context.director ? [`directed by ${context.director}`] : []),
  ].join(" ");
  return {
    raw,
    title,
    query,
    local: `${query} movie`,
    ...(context.year !== undefined ? { year: context.year } : {}),
    ...(context.director ? { director: context.director } : {}),
    ...(context.platform ? { platform: context.platform } : {}),
    ...(scope.subtitleLanguage ? { subtitleLanguage: scope.subtitleLanguage } : {}),
    ...(scope.subtitleLanguage
      ? {
          subtitles: `${scope.subtitleLanguage} subtitles requested; movie imports first, subtitles sought later`,
        }
      : {}),
    ...(scope.audio
      ? {
          audio: scope.audio,
          audioNote: `${
            scope.audio === "original" ? "Original audio" : `${scope.audio} audio`
          } requested; not yet verified or guaranteed`,
        }
      : {}),
  };
}

// Legacy Requests flow only accepts English "download ... movie [with subs]".
// Ordering keeps year adjacent to the title and context in explicit cue form.
export function movieCommand(intent: MovieIntent): string {
  let command = `download the ${intent.title}${intent.year !== undefined ? ` ${intent.year}` : ""} movie`;
  if (intent.director) command += ` directed by ${intent.director}`;
  if (intent.platform) command += ` on ${intent.platform}`;
  if (intent.subtitleLanguage) command += ` with ${intent.subtitleLanguage} subtitles`;
  return command;
}
