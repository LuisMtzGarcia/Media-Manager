import { normalize, type Title } from "./catalog";

const WRONG_LANGUAGE =
  /\b(?:spanish|espanol|español|castellano|portuguese|português|portugues|french|français|francais|german|deutsch|italian|italiano|japanese|japonais|raw|raws|non[-\s]?english|multi(?:language)?|chinese|korean|russian|polish|turkish|indonesian|vietnamese)\b|\[(?:es|pt(?:-br)?|fr|de|it|jp|kr|cn|ru|raw)\]/i;

export function normalizeListing(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[–—−]/g, "-")
    .replace(/[‘’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripLeadingTags(value: string) {
  return normalizeListing(value)
    .replace(/^(?:\s*\[[^\]]{0,100}\]\s*)+/, "")
    .replace(/^(?:\s*【[^】]{0,100}】\s*)+/, "")
    .trim();
}

export function wrongLanguage(value: string) {
  return WRONG_LANGUAGE.test(value);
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
