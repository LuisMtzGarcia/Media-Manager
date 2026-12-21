import { normalize, type Title } from "./catalog";
import { component } from "./storage";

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
        if (!bare) return undefined;
        unit = Number(bare[1]);
      }
      if (!Number.isSafeInteger(unit) || unit < 1 || unit > 100000) return undefined;
      const tail = tokens.slice(end);
      if (
        tail.some(
          (token) =>
            /^(?:part|pt)\.?$/i.test(token) ||
            /^(?:part|pt)\.?\d+/i.test(token) ||
            /^(?:bonus|extra|extras|special|variant|omnibus)$/i.test(token),
        )
      )
        return undefined;
      return unit;
    }
  }
  return undefined;
}

export type PackChapterMap = Map<number, string[]>;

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
