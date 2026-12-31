import { normalize, type Title } from "./catalog";
import { component } from "./storage";

const WRONG_LANGUAGE =
  /\b(?:spanish|espanol|español|castellano|portuguese|português|portugues|french|français|francais|german|deutsch|italian|italiano|japanese|japonais|non[-\s]?english|multi(?:language)?|chinese|korean|russian|polish|turkish|indonesian|vietnamese)\b/i;
const LANGUAGE_CODES = new Set([
  "es",
  "pt",
  "pt-br",
  "fr",
  "de",
  "it",
  "jp",
  "jpn",
  "ja",
  "kr",
  "ko",
  "cn",
  "zh",
  "ru",
]);
const METADATA_WORD = new Set([
  "chapter",
  "chapters",
  "ch",
  "vol",
  "volume",
  "digital",
  "scan",
  "scanlation",
  "raw",
  "raws",
  "web",
  "rip",
  "cbz",
  "cbr",
  "zip",
  "rar",
  "quality",
]);
const EDITION_WORD = new Set([
  "full",
  "complete",
  "completed",
  "edition",
  "master",
  "deluxe",
  "official",
  "release",
  "omnibus",
  "collection",
]);
const VOLUME_OR_CHAPTER = /^(?:v|vol|volume|ch|chapter|c)\.?\d+/i;
const STRONG_DELIMITER = /[\/\\!#+&|*=<>{}\[\]【】]/;
const PUNCTUATION_DELIMITER = /[^A-Za-z0-9\s]/;
function pathPrefixTag(segment: string) {
  const match = segment.trim().match(/^([A-Za-z]+)(?:$|[\s_\-])/);
  if (!match) return false;
  const token = match[1];
  const lower = token.toLowerCase();
  if (!languageMetadataToken(lower)) return false;
  const titleCase = token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  if (lower === "raw" || lower === "raws") return token !== titleCase;
  if (token !== titleCase) return true;
  const rest = segment.trim().slice(match[0].length).trim();
  return !/^(?:\d|v\d|vol|volume|ch|chapter)\b/i.test(rest);
}
const TAG_REGION = /\b(?:JP|JPN|JA|KR|KO|CN|ZH|RU|ES|PT(?:-BR)?|FR|DE|IT)\s*[-_\s]\s*[A-Z]{2,5}\b/;
type LanguageToken = {
  raw: string;
  lower: string;
  start: number;
  end: number;
  insideTag: boolean;
};
function languageMetadataToken(value: string) {
  const lower = value.toLowerCase();
  return LANGUAGE_CODES.has(lower) || /^raws?$/.test(lower);
}
function languageTokens(value: string) {
  const tags: [number, number][] = [];
  for (const match of value.matchAll(/[\[(【]([^)\]】]*)[\])】]/g)) {
    const start = match.index ?? 0;
    tags.push([start, start + match[0].length]);
  }
  const tokens: LanguageToken[] = [];
  for (const match of value.matchAll(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    tokens.push({
      raw: match[0],
      lower: match[0].toLowerCase(),
      start,
      end,
      insideTag: tags.some(([from, to]) => start >= from && end <= to),
    });
  }
  return tokens;
}
function tagHasWrongLanguage(value: string) {
  for (const match of value.matchAll(/[\[(【]([^)\]】]*)[\])】]/g)) {
    const content = match[1] ?? "";
    if (!content.trim()) continue;
    if (WRONG_LANGUAGE.test(content)) return true;
    if (TAG_REGION.test(content)) return true;
    const rawWords = content.match(/[A-Za-z0-9]+/g) ?? [];
    const words = rawWords.map((word) => word.toLowerCase());
    if (!words.some((word) => languageMetadataToken(word) || /^raws?$/.test(word))) continue;
    const meaningful = words.filter(
      (word) =>
        !METADATA_WORD.has(word) &&
        !EDITION_WORD.has(word) &&
        !/^\d+$/.test(word) &&
        !/^\d{3,4}[pi]$/i.test(word),
    );
    if (!meaningful.length) return true;
    if (meaningful.every((word) => languageMetadataToken(word) || /^raws?$/.test(word)))
      return true;
    const codeIndices: number[] = [];
    for (let index = 0; index < rawWords.length; index++)
      if (LANGUAGE_CODES.has(rawWords[index].toLowerCase())) codeIndices.push(index);
    if (codeIndices.length > 1) return true;
    if (codeIndices.length === 1) {
      const index = codeIndices[0];
      const priorTitleWords = rawWords
        .slice(0, index)
        .filter(
          (word) =>
            !METADATA_WORD.has(word.toLowerCase()) &&
            !EDITION_WORD.has(word.toLowerCase()) &&
            !/^\d+$/.test(word) &&
            !/^\d{3,4}[pi]$/i.test(word),
        );
      const afterCode = rawWords.slice(index + 1).every(
        (word) =>
          METADATA_WORD.has(word.toLowerCase()) ||
          EDITION_WORD.has(word.toLowerCase()) ||
          /^\d+$/.test(word) ||
          /^\d{3,4}[pi]$/i.test(word),
      );
      if (!(afterCode && priorTitleWords.length >= 2)) return true;
    }
    const rawWordIndex = rawWords.findIndex((word) => /^raws?$/i.test(word));
    if (rawWordIndex >= 0) {
      const otherWords = rawWords.filter((_, index) => index !== rawWordIndex);
      const titleWords = otherWords.filter(
        (word) =>
          /^[A-Za-z]+$/.test(word) &&
          !METADATA_WORD.has(word.toLowerCase()) &&
          !EDITION_WORD.has(word.toLowerCase()),
      );
      const allUpperTitle =
        titleWords.length > 0 && titleWords.every((word) => word === word.toUpperCase());
      const nextTitleWord = rawWords
        .slice(rawWordIndex + 1)
        .find((word) => /^[A-Za-z]+$/.test(word));
      const rawHeroShape = !!nextTitleWord && nextTitleWord.toLowerCase() === "hero";
      if (!allUpperTitle && !rawHeroShape) return true;
    }
  }
  return false;
}
function outsideNeighbors(tokens: LanguageToken[], index: number) {
  let previousIndex = index - 1;
  while (previousIndex >= 0 && tokens[previousIndex].insideTag) previousIndex--;
  let nextIndex = index + 1;
  while (nextIndex < tokens.length && tokens[nextIndex].insideTag) nextIndex++;
  return {
    previous: previousIndex >= 0 ? tokens[previousIndex] : undefined,
    next: nextIndex < tokens.length ? tokens[nextIndex] : undefined,
    nextIndex,
  };
}
function languageTokenRejected(
  value: string,
  tokens: LanguageToken[],
  index: number,
): boolean {
  const current = tokens[index];
  const { previous, next } = outsideNeighbors(tokens, index);
  const previousSeparator = previous
    ? value.slice(previous.end, current.start)
    : value.slice(0, current.start);
  const nextSeparator = next ? value.slice(current.end, next.start) : value.slice(current.end);
  if (
    current.lower === "pt" &&
    current.raw !== "PT" &&
    /^pt$/i.test(current.raw) &&
    !!next &&
    /^\d{1,4}$/.test(next.lower) &&
    !STRONG_DELIMITER.test(nextSeparator)
  )
    return false;
  let titleWordRun = 0;
  let walkIndex = index - 1;
  let rightBoundary = current.start;
  while (walkIndex >= 0) {
    if (tokens[walkIndex].insideTag) {
      walkIndex--;
      continue;
    }
    const token = tokens[walkIndex];
    const separator = value.slice(token.end, rightBoundary);
    if (
      PUNCTUATION_DELIMITER.test(separator.replace(/_/g, "")) ||
      /^\d/.test(token.lower) ||
      VOLUME_OR_CHAPTER.test(token.lower) ||
      METADATA_WORD.has(token.lower) ||
      EDITION_WORD.has(token.lower) ||
      languageMetadataToken(token.lower)
    )
      break;
    titleWordRun++;
    rightBoundary = token.start;
    walkIndex--;
  }
  const afterCurrent = value.slice(current.end);
  const issueOrYearAfter =
    /(?:v|vol(?:ume)?|ch(?:apter)?|c)\.?\s*\d+|\d{1,4}/i.test(afterCurrent);
  if (titleWordRun >= 2 && issueOrYearAfter) return false;
  if (!next) return true;
  const nextVolumeOrChapter =
    VOLUME_OR_CHAPTER.test(next.lower) ||
    ["vol", "volume", "chapter", "ch"].includes(next.lower);
  const regionSuffix =
    /^[A-Z]{2,5}$/.test(next.raw) &&
    /^[A-Z]{2,3}$/.test(current.raw) &&
    !STRONG_DELIMITER.test(nextSeparator);
  if (regionSuffix) return true;
  if (!previous) {
    if (/^[A-Z]{2,3}$/.test(current.raw) && !nextVolumeOrChapter) return true;
    if (/^\d/.test(next.lower)) return true;
    if (STRONG_DELIMITER.test(nextSeparator)) return true;
    if (!nextVolumeOrChapter && METADATA_WORD.has(next.lower)) return true;
    return false;
  }
  const previousMeta =
    /^\d/.test(previous.lower) ||
    VOLUME_OR_CHAPTER.test(previous.lower) ||
    METADATA_WORD.has(previous.lower) ||
    EDITION_WORD.has(previous.lower) ||
    languageMetadataToken(previous.lower) ||
    PUNCTUATION_DELIMITER.test(previousSeparator);
  if (previousMeta) return true;
  if (/^\d/.test(next.lower)) return true;
  if (languageMetadataToken(next.lower)) return true;
  if (STRONG_DELIMITER.test(nextSeparator)) return true;
  if (PUNCTUATION_DELIMITER.test(nextSeparator) && !nextVolumeOrChapter) return true;
  if (!nextVolumeOrChapter && METADATA_WORD.has(next.lower)) return true;
  return false;
}
function rawTokenRejected(value: string, tokens: LanguageToken[], index: number): boolean {
  const current = tokens[index];
  const { previous, next, nextIndex } = outsideNeighbors(tokens, index);
  const previousSeparator = previous
    ? value.slice(previous.end, current.start)
    : value.slice(0, current.start);
  const titleStart =
    !previous ||
    (["the", "a", "an"].includes(previous.lower) &&
      !PUNCTUATION_DELIMITER.test(previousSeparator.replace(/_/g, "")));
  if (!titleStart) return true;
  if (!next) return true;
  const nextSeparator = value.slice(current.end, next.start);
  if (STRONG_DELIMITER.test(nextSeparator)) return true;
  if (/^\d/.test(next.lower)) return true;
  if (/^v\d+$/i.test(next.lower)) return true;
  if (METADATA_WORD.has(next.lower)) return true;
  if (languageMetadataToken(next.lower)) return true;
  if (previous && ["the", "a", "an"].includes(previous.lower)) return false;
  const later = value.slice(next.end);
  if (/(?:v|vol|volume|ch|chapter|c)\.?\s*\d+|\d{1,4}/i.test(later)) return false;
  const remaining = tokens.slice(nextIndex + 1);
  if (
    remaining.length > 0 &&
    remaining.every(
      (token) =>
        token.insideTag ||
        EDITION_WORD.has(token.lower) ||
        /^\d{1,4}$/.test(token.lower) ||
        VOLUME_OR_CHAPTER.test(token.lower),
    )
  )
    return false;
  const words = tokens.slice(index).filter((token) => /^[A-Za-z]+$/.test(token.raw));
  if (words.length >= 2 && words.every((token) => token.raw === token.raw.toUpperCase()))
    return false;
  if (next.lower === "hero") return false;
  return true;
}
export function normalizeListing(value: string) {
  return value
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[–—−]/g, "-")
    .replace(/[‘’`]/g, "'")
    .replace(/\u00d7/g, "x")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripLeadingTags(value: string) {
  return normalizeListing(value)
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .replace(/^(?:\s*【[^】]{0,100}】\s*)+/, "")
    .trim();
}

export function untagTitleName(title: Title, value: string) {
  const match = value.match(
    /^\s*(?:\[([^\]]{1,100})\]|【([^】]{1,100})】)\s*/,
  );
  if (!match) return;
  const content = (match[1] ?? match[2] ?? "").trim();
  if (!content) return;
  const aliases = [title.name, ...(title.aliases ?? [])].map(normalize).filter(Boolean);
  if (!aliases.includes(normalize(content))) return;
  const rest = value.slice(match[0].length).trimStart();
  return rest ? content + " " + rest : content;
}

function wrongLanguageSegment(value: string) {
  if (WRONG_LANGUAGE.test(value)) return true;
  const stripped = value.replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "");
  if (tagHasWrongLanguage(stripped)) return true;
  const tokens = languageTokens(stripped);
  for (let index = 0; index < tokens.length; index++) {
    const current = tokens[index];
    if (current.insideTag) continue;
    if (current.lower === "raw" || current.lower === "raws") {
      if (rawTokenRejected(stripped, tokens, index)) return true;
      continue;
    }
    if (LANGUAGE_CODES.has(current.lower) && languageTokenRejected(stripped, tokens, index))
      return true;
  }
  return false;
}

export function wrongLanguage(value: string) {
  const segments = value.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length <= 1) return wrongLanguageSegment(value);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (index < segments.length - 1 && pathPrefixTag(segment)) return true;
    if (wrongLanguageSegment(segment)) return true;
  }
  return false;
}

export function isMangaNonComic(value: string) {
  return (
    /\b(?:audiobook|audio\s+book|light\s+novel|novels?|ebook|e-book)\b/i.test(value) ||
    /\[(?:audiobook|novel|novels|light\s+novel)\]/i.test(value)
  );
}

export function isMangaNonComicForTitle(t: Title, raw: string) {
  const aliases = [...new Set([t.name, ...(t.aliases ?? [])].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const tokens = stripLeadingTags(raw)
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  for (const alias of aliases) {
    let joined = "";
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index].replace(/^[()[\]]+|[()[\]]+$/g, "");
      if (!token || /^[-:;,]+$/.test(token)) continue;
      joined = normalize(joined + " " + token);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      return isMangaNonComic(tokens.slice(index + 1).join(" "));
    }
  }
  return isMangaNonComic(raw);
}

function titleKeys(title: Title) {
  const keys = new Set<string>();
  for (const value of [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]) {
    if (typeof value !== "string") continue;
    const text = normalizeListing(value);
    if (!text) continue;
    const key = normalize(text);
    if (key) keys.add(key);
    const year = text.match(/^(.*?)[\s([-]*((?:19|20)\d{2})[\s)\] ]*$/);
    if (year && Number(year[2]) === title.year) {
      const stripped = normalize(year[1]);
      if (stripped) keys.add(stripped);
    }
  }
  return keys;
}

export function matchSeriesPrefix(prefix: string, title: Title) {
  let value = normalizeListing(prefix)
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .replace(/^(?:\s*【[^】]{0,100}】\s*)+/, "")
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, "")
    .trim();
  if (!value) return;
  let year: number | undefined;
  const match = value.match(/(?:^|[\s([-])((?:19|20)\d{2})[\s)\]]*$/);
  if (match?.index !== undefined) {
    year = Number(match[1]);
    value = value
      .slice(0, match.index)
      .replace(/[\s,;:([-]+$/g, "")
      .trim();
  }
  const key = normalize(value);
  if (!key || !titleKeys(title).has(key)) return;
  return { year };
}

export function isMultiUnitTail(rest: string, allowedYear?: number) {
  const text = normalizeListing(rest);
  if (allowedYear !== undefined) {
    const yearTail = text.match(/^\s*-\s*((?:19|20)\d{2})(?=$|[\s,;)])/);
    if (yearTail && Number(yearTail[1]) === allowedYear) {
      const remainder = text.slice(yearTail[0].length);
      if (
        !/^\s*(?:[-~+&/,]\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d|\b(?:and|to|through)\b\s*\d)/i.test(
          remainder,
        )
      )
        return false;
    }
  }
  return /^\s*(?:[-~+&/,]\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d|\b(?:and|to|through)\b\s*(?:(?:chapters?|chaps?|ch|c|issue|no)\.?\s*)?#?\s*\d)/i.test(
    text,
  );
}

export function explicitYears(value: string) {
  const years: number[] = [];
  for (const match of normalizeListing(value).matchAll(/\b((?:19|20)\d{2})\b/g)) {
    years.push(Number(match[1]));
  }
  return years;
}

export function validUnit(value: string) {
  if (!/^\d{1,12}$/.test(value)) return;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= 99999 ? number : undefined;
}

const FILE_SIZE_SUFFIX =
  /(?:\s*\(\s*\d+(?:\.\d+)?\s*[KMGT]?i?B\s*\)|\s+\d+(?:\.\d+)?\s*[KMGT]?i?B)\s*$/i;

// Nyaa detail rows append a human-readable size after the file name. Keep the
// remaining path characters intact so metadata paths can be compared exactly.
export function canonicalBookFile(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 600) return "";
  const text = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\\/g, "/")
    .trim();
  return text.replace(FILE_SIZE_SUFFIX, "").trim();
}

export function bookFileParts(value: unknown) {
  const canonical = canonicalBookFile(value);
  if (!canonical || canonical.length > 480) return;
  const parts = canonical.split("/");
  if (!parts.length || parts.some((part) => !part)) return;
  try {
    for (const part of parts) component(part);
  } catch {
    return;
  }
  if (!parts.at(-1)?.toLowerCase().endsWith(".cbz")) return;
  return parts;
}

// Extract only an exact standalone chapter file for this series. Ranges,
// volumes, parts, variants, unrelated series and ambiguous names return
// undefined rather than being inferred or guessed.
export function fileChapter(t: Title, file: string) {
  const canonical = canonicalBookFile(file);
  if (!canonical) return;
  const aliasList = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const leaf = canonical.split("/").at(-1) ?? "";
  const cleaned = leaf
    .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return;
  const tokens = cleaned.split(" ");
  for (const alias of aliasList) {
    let joined = "";
    for (let i = 0; i < tokens.length; i++) {
      joined = normalize(joined + " " + tokens[i]);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      const next = tokens[i + 1];
      if (!next || /^v(?:ol(?:ume)?)?\.?\s*\d/i.test(next)) return undefined;
      if (/^v(?:ol(?:ume)?)?\.?$/i.test(next)) return undefined;
      let unit: number | undefined;
      let end = i + 2;
      const marker = next.match(/^(?:c|ch|chapter)\.?\s*(\d+)$/i);
      if (marker) {
        unit = Number(marker[1]);
      } else if (/^(?:c|ch|chapter)\.?$/i.test(next) && /^\d{1,5}$/.test(tokens[i + 2] ?? "")) {
        unit = Number(tokens[i + 2]);
        end = i + 3;
      } else {
        const bare = next.match(/^#?(\d{1,5})$/);
        if (!bare || /^(?:19|20)\d{2}$/.test(bare[1])) return undefined;
        unit = Number(bare[1]);
      }
      if (!Number.isSafeInteger(unit) || unit < 1 || unit > 100000) return undefined;
      const tail = tokens.slice(end);
      if (
        tail.some(
          (token) =>
            /^(?:part|pt)\.?$/i.test(token) ||
            /^(?:part|pt)\.?\d+/i.test(token) ||
            /^(?:bonus|extra|extras|special|variant|omnibus)$/i.test(token) ||
            (/^#?\d{1,6}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token)),
        )
      )
        return undefined;
      return unit;
    }
  }
  return undefined;
}

export type PackChapterMap = Map<number, string[]>;

export type ParsedMangaFile =
  | { kind: "volume"; number: number; canonical: string }
  | { kind: "chapter"; number: number; canonical: string }
  | { kind: "bonus"; target: "volume" | "chapter"; whole: number; decimal: string; canonical: string }
  | { kind: "range"; target: "volume" | "chapter"; canonical: string };

function mangaFileLabel(t: Title, value: string, canonical: string): ParsedMangaFile | undefined {
  const aliasList = [...new Set([t.name, ...t.aliases].map(normalize).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const tokens = (untagTitleName(t, value) ?? value)
    .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!tokens.length) return;
  for (const alias of aliasList) {
    let joined = "";
    for (let i = 0; i < tokens.length; i++) {
      joined = normalize(joined + " " + tokens[i]);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined !== alias) continue;
      let index = i + 1;
      if (index >= tokens.length) return;
      if (isMangaNonComic(tokens.slice(index).join(" "))) return;
      // Skip separators and unambiguous edition descriptors between the series
      // label and its volume/chapter marker (for example "Master Edition v01"
      // or "Blame - (v01)").
      while (index < tokens.length) {
        const bare = tokens[index].replace(/^[()[\]]+|[()[\]]+$/g, "").replace(/[.,;:]+$/g, "");
        if (!bare || /^[-\u2013\u2014:]+$/.test(bare)) {
          index++;
          continue;
        }
        if (/^(?:master|deluxe|omnibus|complete|full|edition|official|ver|version|by|digital|scan|scanlation)$/i.test(bare)) {
          index++;
          continue;
        }
        break;
      }
      if (index >= tokens.length) return;
      // Optional exact publication year token between series and marker.
      const year = tokens[index].match(/^\(?(\d{4})\)?$/);
      if (year) {
        if (Number(year[1]) !== t.year) return;
        index++;
      }
      const rawFirst = tokens[index]?.replace(/^[(\[]+|[)\]]+$/g, "");
      if (!rawFirst) return;
      const first = rawFirst.replace(/[,;:)\]]+$/g, "").replace(/\.+$/g, "");
      if (!first) return;
      let marker: "volume" | "chapter";
      let numberToken: string;
      let tailStart: number;
      const range = first.match(/^(v|vol|volume|c|ch|chap|chapter)\.?(\d+)(?:\.\d+)?[-~]\d+$/i);
      if (range) {
        marker = range[1].toLowerCase().startsWith("v") ? "volume" : "chapter";
        return { kind: "range", target: marker, canonical };
      }
      const combined = first.match(/^(v|vol|volume|c|ch|chap|chapter)\.?(\d+)(\.\d+)?$/i);
      if (combined) {
        marker = combined[1].toLowerCase().startsWith("v") ? "volume" : "chapter";
        numberToken = combined[2] + (combined[3] ?? "");
        tailStart = index + 1;
      } else if (/^(v|vol|volume|c|ch|chap|chapter)\.?$/i.test(first)) {
        marker = /^v/i.test(first) ? "volume" : "chapter";
        const following = tokens[index + 1];
        if (!following) return;
        numberToken = following.replace(/[,;:)\]]+$/g, "").replace(/\.+$/g, "");
        tailStart = index + 2;
      } else if (/^#?\d+(?:\.\d+)?(?:[-~]\d+)?$/.test(first)) {
        if (/^#?(?:19|20)\d{2}$/.test(first)) return;
        marker = "chapter";
        numberToken = first;
        tailStart = index + 1;
      } else return;
      const numeric = numberToken.match(/^#?(\d+)(\.\d+)?([-~]\d+)?$/);
      if (!numeric) return;
      if (numeric[3]) return { kind: "range", target: marker, canonical };
      const whole = Number(numeric[1]);
      if (!Number.isSafeInteger(whole) || whole < 1 || whole > 100000) return;
      if (numeric[2])
        return {
          kind: "bonus",
          target: marker,
          whole,
          decimal: numeric[2].slice(1),
          canonical,
        };
      if (tokens.slice(tailStart).some(isUnsupportedTail)) return;
      if (
        tokens
          .slice(tailStart)
          .some(
            (token) =>
              /^#?\d{1,6}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token),
          )
      )
        return;
      return { kind: marker, number: whole, canonical };
    }
  }
  return undefined;
}

function isUnsupportedTail(token: string) {
  return (
    /^(?:part|pt)\.?$/i.test(token) ||
    /^(?:part|pt)\.?\d+/i.test(token) ||
    /^(?:bonus|extra|extras|special|variant|omnibus)$/i.test(token)
  );
}

// Parse an exact individual manga archive path. Only one exact series label,
// optional exact year, one exact integer volume/chapter marker and .cbz path
// are accepted. Decimal bonuses and ranges are reported separately and are
// never folded into integer chapter or volume coverage.
export function parseMangaFile(t: Title, file: unknown): ParsedMangaFile | undefined {
  const canonical = canonicalBookFile(file);
  if (!canonical || !bookFileParts(canonical)) return;
  const leaf = canonical.split("/").at(-1) ?? "";
  return mangaFileLabel(t, leaf, canonical);
}

// Parse an exact standalone release title (not a range/inferred pack title).
export function parseMangaRelease(t: Title, raw: string): ParsedMangaFile | undefined {
  const normalized = normalizeListing(raw);
  const name = untagTitleName(t, normalized) ?? stripLeadingTags(raw);
  if (!name) return;
  return mangaFileLabel(t, name, name);
}

export function packChapters(t: Title, files: readonly unknown[]): PackChapterMap {
  const byUnit: PackChapterMap = new Map();
  for (const raw of files) {
    const canonical = canonicalBookFile(raw);
    if (!canonical || !bookFileParts(canonical)) continue;
    const unit = fileChapter(t, canonical);
    if (unit === undefined) continue;
    const list = byUnit.get(unit) ?? [];
    if (!list.includes(canonical)) list.push(canonical);
    byUnit.set(unit, list);
  }
  return byUnit;
}

// A mixed volume/chapter pack title is only a hint to inspect its detail page.
// Chapter units always come from the individual listed files, never this title.
export function nyaaMixedPack(raw: string, title: Title) {
  const full = normalizeListing(raw);
  if (!full || wrongLanguage(full)) return false;
  const name = stripLeadingTags(raw);
  const volume = /\bv(?:ol(?:ume)?)?\.?\s*\d{1,4}(?:\s*-\s*v?\d{1,4})?(?![a-z0-9])/i.exec(name);
  if (!volume || volume.index === undefined) return false;
  const prefix = name
    .slice(0, volume.index)
    .replace(/[\s,;:([-]+$/g, "")
    .trim();
  if (!prefix) return false;
  const series = matchSeriesPrefix(prefix, title);
  if (!series) return false;
  if (series.year !== undefined && series.year !== title.year) return false;
  const rest = name
    .slice(volume.index + volume[0].length)
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  if (/^\s*(?:,|\+|&)\s*(?:(?:c|ch|chapter)s?\.?\s*)?#?\d{1,5}(?=$|\s|[-,])/i.test(rest))
    return true;
  if (
    /\b(?:c|ch|chapter)s?\.?\s*\d{1,5}(?:\s*-\s*(?:(?:c|ch|chapter)s?\.?\s*)?\d{1,5})?/i.test(
      rest,
    )
  )
    return true;
  return false;
}
