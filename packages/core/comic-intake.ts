import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { catalog, legacyNormalize, normalize, parse, titleLookupKey, type Title } from "./catalog";
import { curatedComicTitles } from "./book-catalog";
import { cleanComicTitle, comicSignals, extractCreator } from "./comic-requests";
import { wrongLanguage } from "./book-feed-match";
import { Discovery, getcomicsQueries, searchUrl } from "./discovery";
import { rss } from "./listings";
import { assetSummary, nextStep, scheduleUnits } from "./releases";
import type { Hit } from "./selection";
import type { State } from "./state";
import { digest } from "./state";
import { questionBody } from "./request-messages";

export type IntakeHit = Hit & { year?: number };
export type IntakeSearch = (intakeId: number, query: string) => Promise<IntakeHit[]>;
const COMIC_UNSUPPORTED_FORMAT =
  /(?:\.(?:pdf|epub|mobi|azw3?|txt|docx?|rtf|mp3|mp4|mkv|avi|mov|wav|flac|exe|iso)\b|[([【]\s*(?:pdf|epub|mobi|azw3?|docx?|txt)\s*[)\]】]|\b(?:pdf|epub|mobi|azw3?)\b)/i;
// Comic releases are English archive-based single issues or collections. A
// creator-suffixed title ("Title by Creator") is a title match, not metadata;
// ignore its creator tail for the language check only when the prefix before
// "by" matches the requested title, so legitimate creator names that collide
// with language/country codes (Dan, Al, ...) are not rejected.
export function comicListingRejected(
  name: string,
  title?: { name: string; aliases?: string[] },
): string | undefined {
  if (typeof name !== "string" || !name.trim()) return undefined;
  let languageName = name;
  if (title) {
    const by = name.match(/^(.*?)\s+by\s+.+?(?=\s*[(\[]|$)/i);
    const prefix = by?.[1] ?? "";
    const titles = [title.name, ...(title.aliases ?? [])].filter(
      (value): value is string => typeof value === "string" && !!value.trim(),
    );
    if (by && prefix && titles.some((candidate) => titleMatchKind(prefix, candidate) !== "none"))
      languageName = name.slice(0, by.index ?? 0) + name.slice((by.index ?? 0) + by[0].length);
  }
  if (
    wrongLanguage(
      languageName,
      title ? { name: title.name, aliases: title.aliases ?? [] } : undefined,
    )
  )
    return "wrong language";
  if (COMIC_UNSUPPORTED_FORMAT.test(name)) return "unsupported format";
  return undefined;
}

const cleanText = (v: unknown, max = 120) =>
  typeof v === "string"
    ? v
        .normalize("NFKC")
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
    : "";
const fold = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "");
function titleCaseName(value: string) {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toLocaleUpperCase() + word.slice(1).toLocaleLowerCase())
    .join(" ");
}
function textWords(value: string) {
  return [...value.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map((match) => fold(match[0]));
}

export type IntakeKey = { comicIntake: number };
export function intakeKeyObject(id: number): IntakeKey {
  return { comicIntake: id };
}
export function parseComicRequest(text: string): { title: string; scope: Record<string, unknown> } {
  const p = parse(text);
  // A range token whose endpoint is fractional (#2-4.5) or suffixed (#2-4A,
  // ISSUE 2-4.5) is malformed: never degrade it to a single issue (#2) or a
  // valid range. Separators are dashes or the word "to", never single t/o.
  // A suffixed single (#2A) is likewise malformed.
  const malformedRange =
    /(?:\b(?:issues?|no\.?)\s*#?\s*\d+|#\s*\d+)\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(text);
  const malformedSingle =
    /(?:\b(?:issues?|no\.?)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]|#\s*\d+(?:\.\d+)?[A-Za-z])/.test(text) &&
    !/(?:[-–—]|\bto\b)\s*#?\s*\d+/.test(text);
  const range = malformedRange
    ? undefined
    : (text.match(
        /\b(?:issues?|#|no\.?)\s*#?\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i,
      ) ?? text.match(/#\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i));
  const singleToken =
    range || malformedRange || malformedSingle
      ? undefined
      : (text.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+(?:\.\d+)?)(?!\d|\.\d|[A-Za-z])/i) ??
        text.match(/#\s*(\d+(?:\.\d+)?)(?!\d|\.\d|[A-Za-z])/));
  const single = singleToken?.[1];
  const season = text.match(/\bseason\s+(\d+)\b/i)?.[1];
  const title = cleanComicTitle(
    (p.query || "")
      .replace(/#\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]*)?/gi, "")
      .replace(/\b(?:issues?|season)\s*#?\s*\d+(?:\.\d+)?(?:\s*(?:[-–—]|to)\s*#?\s*\d+)?/gi, "")
      .replace(/\s+((?:18|19|20)\d{2})\s*$/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  // One title with one issue or range. Anything left after that token (#2, #3,
  // #2-4 and #7, #1-5 plus Annual 2001) would be dropped silently, so ask instead.
  const token = range ?? singleToken;
  const rest = token
    ? text
        .slice((token.index ?? 0) + token[0].length)
        .replace(/\b(?:comic(?: ?book)?s?|please|season\s+\d+)\b/gi, " ")
        .replace(/[([]?\b(?:18|19|20)\d{2}\b[)\]]?/, " ")
    : "";
  const reversed = !!range && Number(range[1]) > Number(range[2]);
  const bareRange = !token && /\s\d+\s*(?:[-–—]|to)\s*\d+$/i.test(title);
  const invalid =
    malformedRange || reversed || bareRange
      ? "range"
      : malformedSingle
        ? "issue"
        : /[\p{L}\p{N}#]/u.test(rest)
          ? "extra"
          : undefined;
  const creator = extractCreator(text);
  const raw = cleanText(text);
  const firstAppearance = /\bthe\s+first\s+appearance\s+of\b/i.test(raw);
  const commaEra = raw.match(
    /,\s*the\s+(old|original|first|best|new|latest|classic)\b[^,]*$/i,
  );
  const oneEra = raw.match(
    /\s+the\s+(old|original|first|best|new|latest|classic)\b[^,]*\bone\s*$/i,
  );
  const era = firstAppearance
    ? "first appearance"
    : commaEra
      ? commaEra[1]!.toLowerCase()
      : oneEra
        ? oneEra[1]!.toLowerCase()
        : undefined;
  const languageMatch = raw.match(
    /\bthe\s+(japanese|english|spanish|french|german|italian|original|uncensored|colored|coloured)\b(?:\s+(?:manga|comic|edition))?\s*$/i,
  );
  const language = languageMatch ? languageMatch[1]!.toLowerCase() : undefined;
  const signals = comicSignals(text);
  return {
    title,
    scope: {
      kind: "comic",
      ...(p.year !== undefined ? { year: p.year } : {}),
      ...(creator ? { creator } : {}),
      ...(era ? { era } : {}),
      ...(language ? { language } : {}),
      ...(signals.publisher ? { publisher: signals.publisher } : {}),
      ...(invalid ? { invalid } : {}),
      ...(range && !invalid ? { issueFrom: Number(range[1]), issueTo: Number(range[2]) } : {}),
      ...(single && !invalid ? { issue: Number(single) } : {}),
      ...(season ? { season: Number(season) } : {}),
    },
  };
}
export function intakeScope(text: string): Record<string, unknown> {
  return parseComicRequest(text).scope;
}

export function intakeKey(titleText: string, scope: Record<string, unknown>): string {
  const keys = Object.keys(scope).sort();
  return digest(
    normalize(titleText) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
  ).slice(0, 32);
}
function legacyIntakeKey(titleText: string, scope: Record<string, unknown>): string {
  const keys = Object.keys(scope).sort();
  return digest(
    legacyNormalize(titleText) + "|" + keys.map((k) => k + "=" + JSON.stringify(scope[k])).join("|"),
  ).slice(0, 32);
}

export async function recordComicIntake(
  db: PoolClient,
  actor: string,
  titleText: string,
  scope: Record<string, unknown>,
): Promise<boolean> {
  const title = cleanText(titleText);
  if (!title || !normalize(title)) return false;
  const normalized = normalize(title);
  const scopeHash = intakeKey(title, scope);
  const scopeJson = JSON.stringify(scope);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,58))", [
    `comic-intake:${actor}:${normalized}:${scopeHash}`,
  ]);
  const current = await db.query(
    "select id,state,expires<=now() expired from comic_intakes where actor=$1 and normalized=$2 and scope_hash=$3 for update",
    [actor, normalized, scopeHash],
  );
  if (current.rowCount) {
    const row = current.rows[0] as { id: number | string; state?: string; expired?: boolean };
    if (row.state === "failed" || row.expired === true) {
      await db.query(
        "update comic_intakes set title_text=$2,scope=$3::jsonb,state='pending',classification=null,request=null,attempts=0,next_attempt=now(),last_error=null,lease_token=null,lease_until=null,expires=now()+interval '30 days',created=now(),updated=now() where id=$1",
        [row.id, title, scopeJson],
      );
      await db.query("delete from comic_intake_questions where intake_id=$1", [row.id]);
      return true;
    }
    return false;
  }
  const legacy = await db.query(
    "select id from comic_intakes where actor=$1 and normalized=$2 and scope_hash=$3 and scope=$4::jsonb for update",
    [actor, legacyNormalize(title), legacyIntakeKey(title, scope), scopeJson],
  );
  if (legacy.rowCount) {
    await db.query(
      "update comic_intakes set normalized=$2,scope_hash=$3,updated=now() where id=$1",
      [legacy.rows[0].id, normalized, scopeHash],
    );
    return false;
  }
  const r = await db.query(
    `insert into comic_intakes(actor,title_text,normalized,scope,scope_hash) values($1,$2,$3,$4::jsonb,$5)
     on conflict(actor,normalized,scope_hash) do nothing returning id`,
    [actor, title, normalized, scopeJson, scopeHash],
  );
  return r.rowCount === 1;
}

import { COMIC_INTAKE_LOOKUP_LIMIT, discoveryDailyBudget } from "./discovery";
import { html } from "./listings";

function hitYear(name: string): number | undefined {
  const m =
    name.match(/\(\s*((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*\)\s*$/i) ??
    name.match(/\[\s*((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*\]\s*$/i) ??
    name.match(/\(\s*((?:19|20)\d{2})\s*\)\s*$/) ??
    name.match(/\b((?:18|19|20)\d{2})\s*(?:[-–—]|to)\s*(?:18|19|20)\d{2}\s*$/) ??
    name.match(/\b((?:19|20)\d{2})\s*$/) ??
    name.match(/,\s*((?:19|20)\d{2})\s*$/);
  return m ? Number(m[1]) : undefined;
}
function sanitizeRef(ref: string): string {
  const ok = (p: string) => /^\/[^\s?#\\]{1,200}$/.test(p) && !p.split("/").includes("..");
  try {
    const u = new URL(ref, "https://getcomics.org");
    return ok(u.pathname) ? u.pathname : "";
  } catch {
    return ok(ref) ? ref : "";
  }
}
export type ParsedListing = {
  provider: string;
  name: string;
  ref: string;
  series: string;
  year?: number;
  yearStated: boolean;
  kind: "range" | "single" | "edition" | "invalid";
  issue?: number;
  issueFrom?: number;
  issueTo?: number;
  publisherStripped: boolean;
  format?: string;
  collected?: boolean;
  extras?: boolean;
  volume?: number;
  volumeFrom?: number;
  volumeTo?: number;
  seriesVolume?: number;
  listings?: ParsedListing[];
  titlePartial?: boolean;
  creatorMatched?: boolean;
  bytes?: number;
};
function stripTrailingYear(name: string) {
  const range = "(?:18|19|20)\\d{2}(?:\\s*[-\\u2013\\u2014]\\s*(?:18|19|20)\\d{2})?";
  const year = "(?:18|19|20)\\d{2}";
  return name
    .replace(new RegExp("\\s*[([,]\\s*" + range + "\\s*[)\\]]\\s*$"), "")
    .replace(new RegExp("\\s+" + range + "\\s*$"), "")
    .replace(new RegExp(",\\s*" + year + "\\s*$"), "")
    .trim();
}
function stripPublisherPossessive(value: string) {
  return value.replace(/^[^'’]{1,40}['’]s\s+/u, "").trim();
}
const EDITION_RE =
  /\b(?:modern era epic collection|epic collection|complete collection|complete story arc|story arc|facsimile edition|fan[- ]made tpb|trade paperback|tpbs?|omnibus|compendium|deluxe edition|deluxe|hardcover|hc|collection|variant|digital edition|extras?)\b/gi;
const EDITION_LABELS: Array<[RegExp, string]> = [
  [/^modern era epic collection$/i, "Modern Era Epic Collection"],
  [/^epic collection$/i, "Epic Collection"],
  [/^complete collection$/i, "Complete Collection"],
  [/^complete story arc$/i, "Complete Story Arc"],
  [/^story arc$/i, "Story Arc"],
  [/^extras?$/i, "Extras"],
  [/^facsimile edition$/i, "Facsimile Edition"],
  [/^fan[- ]made tpb$/i, "Fan-Made TPB"],
  [/^trade paperback$/i, "TPB"],
  [/^tpbs?$/i, "TPB"],
  [/^omnibus$/i, "Omnibus"],
  [/^compendium$/i, "Compendium"],
  [/^deluxe edition$/i, "Deluxe Edition"],
  [/^deluxe$/i, "Deluxe Edition"],
  [/^hardcover$/i, "Hardcover"],
  [/^hc$/i, "Hardcover"],
  [/^collection$/i, "Collection"],
  [/^variant$/i, "Variant"],
  [/^digital edition$/i, "Digital Edition"],
];
function editionLabel(raw: string) {
  for (const [re, label] of EDITION_LABELS) if (re.test(raw)) return label;
  return raw;
}
function editionLabels(text: string) {
  const found: Array<{ index: number; label: string }> = [];
  for (const match of text.matchAll(EDITION_RE)) {
    const label = editionLabel(match[0]);
    if (!found.some((entry) => entry.label === label)) found.push({ index: match.index ?? 0, label });
  }
  return found.sort((a, b) => a.index - b.index).map((entry) => entry.label);
}
function removeEditionMarkers(text: string) {
  let out = text.replace(
    /\s*[([][^)\]]*\b(?:modern era epic collection|epic collection|complete collection|complete story arc|story arc|facsimile edition|fan[- ]made tpb|trade paperback|tpbs?|omnibus|compendium|deluxe edition|deluxe|hardcover|hc|collection|variant|digital edition|extras?)\b[^)\]]*[)\]]/gi,
    " ",
  );
  out = out.replace(EDITION_RE, " ");
  return out.replace(/\s+/g, " ").trim();
}
function requestDetails(titleText: string, scope: Record<string, unknown>) {
  const raw = cleanText(titleText);
  const rawFormat = editionLabels(raw);
  let work = raw;
  // Titles such as "Series Name (TPB)" or "Series Vol. 1 - 11 (TPB)".
  const extraSplit = work.split(/\s+\+\s+/);
  const main = extraSplit.shift() ?? work;
  const extrasText = extraSplit.join(" + ");
  const mainLabels = editionLabels(main);
  const extrasLabels = editionLabels(extrasText);
  if (/\bextras?\b/i.test(extrasText) && !extrasLabels.some((l) => /extras/i.test(l)))
    extrasLabels.push("Extras");
  work = removeEditionMarkers(main);
  const volumeMatch = work.match(/\bvol(?:ume)?\.?\s*(\d+)(?:\s*(?:[-–—]|to)\s*(\d+))?/i);
  if (volumeMatch) {
    work = work.slice(0, volumeMatch.index).trim();
  } else {
    work = work
      .replace(/\s*[-–—:]\s*book\s*\d+\b.*$/i, " ")
      .replace(/\bbook\s*\d+\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  const scopeFormat =
    typeof scope.format === "string"
      ? scope.format
      : typeof scope.edition === "string"
        ? scope.edition
        : "";
  const requestedLabels = scopeFormat ? editionLabels(scopeFormat) : [];
  const allRequested = [...new Set([...(scopeFormat ? requestedLabels : []), ...rawFormat])];
  return {
    title: work.replace(/[\s,;:–—-]+$/g, "").trim(),
    format: allRequested.length ? allRequested.join(" + ") : undefined,
    extras: !!extrasText,
    mainLabels,
    extrasLabels,
    volumeMatch,
  };
}
export function parseListingName(hit: IntakeHit): ParsedListing | undefined {
  const name = cleanText(hit.name);
  if (!name) return;
  const year =
    typeof hit.year === "number" && Number.isSafeInteger(hit.year) && hit.year >= 1800 && hit.year <= 2100
      ? hit.year
      : hitYear(name);
  const stripped = stripTrailingYear(name);
  if (!stripped) return;
  const malformed =
    /#\s*\d+(?:\.\d+)?[A-Za-z]/.test(stripped) ||
    /\b(?:issues?|no\.?)\s*#?\s*\d+(?:\.\d+)?[A-Za-z]/i.test(stripped) ||
    /#\s*\d+\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(stripped) ||
    /\b(?:issues?|no\.?)\s*#?\s*\d+\s*(?:[-–—]|to)\s*#?\s*\d+(?:\.\d+|[A-Za-z])/i.test(stripped);
  const base = {
    provider: hit.provider,
    name,
    ref: sanitizeRef(hit.ref),
    ...(year !== undefined ? { year } : {}),
    yearStated: year !== undefined,
    ...(typeof hit.bytes === "number" && Number.isSafeInteger(hit.bytes) && hit.bytes > 0
      ? { bytes: hit.bytes }
      : {}),
  };
  if (malformed)
    return { ...base, series: stripped, kind: "invalid", publisherStripped: false };
  const parts = stripped.split(/\s+\+\s+/);
  const mainRaw = parts.shift() ?? stripped;
  const extrasText = parts.join(" + ");
  const parentheticalExtras = /\s*\([^)]*\bextras?\b[^)]*\)/i.test(stripped);
  const mainLabels = editionLabels(mainRaw);
  const extrasLabels = editionLabels(extrasText);
  if (/\bextras?\b/i.test(extrasText) && !extrasLabels.some((l) => /extras/i.test(l)))
    extrasLabels.push("Extras");
  const extras = !!extrasText || parentheticalExtras;
  let main = removeEditionMarkers(mainRaw);
  const volumeMatch = main.match(/\bvol(?:ume)?\.?\s*(\d+)(?:\s*(?:[-–—]|to)\s*(\d+))?/i);
  const bookMatch = main.match(/\bbook\s*(\d+)\b/i);
  const issueProbe = /#\s*\d+|\b(?:issues?|no\.?)\s*#?\s*\d+/i.test(main);
  let seriesVolume: number | undefined;
  if (volumeMatch && (mainLabels.length > 0 || !issueProbe)) {
    main = main.slice(0, volumeMatch.index).trim();
  } else if (volumeMatch && issueProbe) {
    // "Series Vol. 4 #1 - 12" names the series volume, not a collection of
    // TPB volumes: keep the run title without "Vol. 4".
    seriesVolume = Number(volumeMatch[1]);
    const volumeIndex = volumeMatch.index ?? 0;
    main = (
      main.slice(0, volumeIndex) +
      " " +
      main.slice(volumeIndex + volumeMatch[0].length)
    )
      .replace(/\s+/g, " ")
      .trim();
  } else if (bookMatch && (mainLabels.length > 0 || !issueProbe)) {
    main = main
      .replace(/\s*[-–—:]\s*book\s*\d+\b.*$/i, " ")
      .replace(/\bbook\s*\d+\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  const range =
    main.match(/#\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
    main.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)\s*(?:[-–—]|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i);
  const single = range
    ? undefined
    : (main.match(/#\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
      main.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i));
  const token = range ?? single;
  const series = (token ? main.slice(0, token.index) : main)
    .replace(/\s+(?:the|a|an)$/i, "")
    .replace(/[\s,;:–—-]+$/g, "")
    .trim();
  if (!series) return;
  const volumeFrom =
    volumeMatch && seriesVolume === undefined ? Number(volumeMatch[1]) : undefined;
  const volumeTo =
    volumeMatch && seriesVolume === undefined && volumeMatch[2]
      ? Number(volumeMatch[2])
      : undefined;
  const volume = volumeFrom ?? (bookMatch ? Number(bookMatch[1]) : undefined);
  const hasIssue = !!token;
  const collected =
    mainLabels.length > 0 ||
    (!hasIssue && (extras || !!volumeMatch || !!bookMatch));
  let format: string;
  if (hasIssue && mainLabels.length === 0) {
    const extra = extrasLabels.length ? " + " + extrasLabels.join(" + ") : "";
    format = (seriesVolume !== undefined ? `Vol. ${seriesVolume} ` : "") + "issues" + extra;
  } else if (mainLabels.length > 0) {
    const all = [...new Set([...mainLabels, ...extrasLabels])];
    format = all.join(" + ");
  } else if (extrasLabels.length > 0) {
    format = extrasLabels.join(" + ");
  } else if (volumeFrom !== undefined) {
    format = volumeTo !== undefined ? `Vol. ${volumeFrom}–${volumeTo}` : `Vol. ${volumeFrom}`;
  } else if (volume !== undefined) {
    format = `Book ${volume}`;
  } else {
    format = "single book";
  }
  const common = {
    ...base,
    series,
    format,
    collected,
    extras,
    ...(volume !== undefined ? { volume } : {}),
    ...(volumeFrom !== undefined ? { volumeFrom } : {}),
    ...(volumeTo !== undefined ? { volumeTo } : {}),
    ...(seriesVolume !== undefined ? { seriesVolume } : {}),
    publisherStripped: false,
  };
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from)
      return { ...common, kind: "invalid" };
    return { ...common, kind: "range", issueFrom: from, issueTo: to };
  }
  if (single) {
    const issue = Number(single[1]);
    if (!Number.isSafeInteger(issue) || issue < 1) return { ...common, kind: "invalid" };
    return { ...common, kind: "single", issue };
  }
  return { ...common, kind: "edition" };
}
export function listingUnits(p: ParsedListing): number[] {
  if (p.listings?.length) {
    const units = new Set<number>();
    for (const listing of p.listings) for (const unit of listingUnits(listing)) units.add(unit);
    return [...units].sort((a, b) => a - b);
  }
  if (p.kind === "range" && p.issueFrom !== undefined && p.issueTo !== undefined)
    return Array.from({ length: p.issueTo - p.issueFrom + 1 }, (_, i) => p.issueFrom! + i);
  if (p.kind === "single" && p.issue !== undefined) return [p.issue];
  if (p.kind === "edition") return [1];
  return [];
}

const COMIC_EDITION_WORD =
  /\b(?:modern era epic collection|epic collection|complete collection|complete story arc|story arc|facsimile edition|fan[\s-]?made(?:\s+tpb)?|trade paperback|tpbs?|omnibus|compendium|deluxe edition|deluxe|hardcover|hc|collection|collects?|complete|extras?|bonus|edition|gn|graphic novels?|one-shot)\b/i;
const COMIC_WHOLE_WORK_WORD =
  /\b(?:omnibus|compendium|complete collection|complete|collection|deluxe edition|hardcover|hc|gn|graphic novels?|one-shot)\b/i;
const COMIC_VOLUME_LESS_WHOLE_WORD =
  /\b(?:tpb|trade paperback|hardcover|hc|collection)\b/i;
function multipleComicRuns(title: Title) {
  const names = new Set([title.name, ...title.aliases].map(normalize).filter(Boolean));
  return catalog.some(
    (other) =>
      other.kind === title.kind &&
      other.year !== title.year &&
      [other.name, ...other.aliases].some((name) => names.has(normalize(name))),
  );
}
function ongoingComicTitle(title: Title, year: number) {
  if (title.kind !== "comic" || title.retired || year <= title.year || multipleComicRuns(title)) return false;
  const meta = title as Title & { finished?: boolean; ongoing?: boolean; status?: string };
  if (typeof meta.finished === "boolean") return meta.finished === false;
  if (meta.ongoing !== undefined) return meta.ongoing === true;
  if (typeof meta.status === "string")
    return /^(?:ongoing|continuing|running|present)$/i.test(meta.status.trim());
  return (
    year - title.year <= 2 &&
    catalog.some((other) => other.id === title.id && other.year === title.year && other.kind === title.kind)
  );
}
function canonicalComicSeries(raw: string, keepEdition = false) {
  let s = raw
    .normalize("NFKC")
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .trim()
    .replace(/\.(?:cbz|cbr|zip|rar|7z)$/i, "")
    .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "");
  s = (s.split(/\s+\+\s+/)[0] ?? s).replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const issueIndex = s.search(/#\s*\d|\b(?:issues?|no\.?)\s*#?\s*\d/i);
  if (issueIndex >= 0) s = s.slice(0, issueIndex);
  if (!keepEdition)
    s = s
      .replace(/\b(?:book|vol(?:ume)?)\.?\s*#?\d+(?:\s*(?:-|~|to)\s*(?:book|vol(?:ume)?)?\.?\s*#?\d+)?\b/gi, " ")
      .replace(
        /\b(?:modern era epic collection|epic collection|complete collection|complete story arc|story arc|facsimile edition|fan[\s-]?made(?:\s+tpb)?|trade paperback|tpbs?|omnibus|compendium|deluxe edition|hardcover|hc|collection|collects?|complete|extras?|bonus|edition|digital|scan|scanned|cbz|cbr|zip|rar|repack|master edition|webrip)\b/gi,
        " ",
      );
  s = s
    .replace(/\b(?:18|19|20)\d{2}\b/g, " ")
    .replace(/\b(?:cbz|cbr|zip|rar|7z)\b/gi, " ")
    .replace(/[\s,;:–—-]+$/g, " ")
    .trim()
    .replace(/\s+(?:the|a|an)$/i, "");
  return normalize(s);
}
export type ComicListingFitContext = {
  otherListings?: ReadonlyArray<string | { name: string }>;
  otherRunYears?: readonly number[];
  creator?: string;
};
function comicWorkNames(title: Pick<Title, "name" | "aliases">): string[] {
  return [
    ...new Set(
      [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]
        .filter((value): value is string => typeof value === "string" && !!value.trim())
        .map(normalize)
        .filter(Boolean),
    ),
  ];
}
function comicTitleShowsSeries(value: {
  finished?: unknown;
  ongoing?: unknown;
  status?: unknown;
  released?: unknown;
}): boolean {
  if (value.finished === false || value.ongoing === true) return true;
  if (
    typeof value.status === "string" &&
    /^(?:ongoing|continuing|running|present|hiatus|cancelled|canceled)$/i.test(value.status.trim())
  )
    return true;
  const released =
    typeof value.released === "number"
      ? value.released
      : typeof value.released === "string" && /^\d+$/.test(value.released.trim())
        ? Number(value.released)
        : undefined;
  return released !== undefined && Number.isSafeInteger(released) && released > 1;
}
function markerlessTitleSeriesEvidence(
  title: Title,
  context?: ComicListingFitContext,
): boolean {
  const names = comicWorkNames(title);
  if (comicTitleShowsSeries(title as Title & { finished?: unknown; ongoing?: unknown; status?: unknown; released?: unknown }))
    return true;
  const builtIns: Array<Pick<Title, "name" | "aliases" | "kind"> & { finished?: unknown; ongoing?: unknown; status?: unknown; released?: unknown }> = [
    ...catalog.filter((entry) => entry.kind === "comic"),
    ...curatedComicTitles().filter((entry) => entry.kind === "comic"),
  ];
  for (const entry of builtIns) {
    if (!comicWorkNames(entry).some((name) => names.includes(name))) continue;
    if (comicTitleShowsSeries(entry)) return true;
  }
  if ((context?.otherRunYears?.length ?? 0) > 0) return true;
  return false;
}
function markerlessListingSeriesEvidence(
  title: Title,
  releaseName: string,
  context?: ComicListingFitContext,
): boolean {
  const names = comicWorkNames(title);
  const raw = cleanText(releaseName);
  for (const entry of context?.otherListings ?? []) {
    const otherName = typeof entry === "string" ? entry : entry?.name;
    if (typeof otherName !== "string" || !otherName.trim() || otherName === raw) continue;
    const parsed = parseListingName({ provider: "getcomics", ref: "/", name: otherName });
    if (!parsed) continue;
    const normalized = cleanText(otherName)
      .replace(/\u00e2\u20ac\u201c/g, "\u2013")
      .replace(/[\u2013\u2014\u2212]/g, "-")
      .replace(/[._]/g, " ")
      .trim();
    const main = normalized.split(/\s+\+\s+/)[0] ?? normalized;
    const hasIssueOrVolume =
      parsed.kind === "range" ||
      parsed.kind === "single" ||
      parsed.volume !== undefined ||
      parsed.seriesVolume !== undefined ||
      /\b(?:book|vol(?:ume)?)\.?\s*#?\d/i.test(main) ||
      /#\s*\d+/.test(main);
    if (!hasIssueOrVolume) continue;
    const candidates = [
      canonicalComicSeries(normalized, true),
      canonicalComicSeries(normalized),
      canonicalComicSeries(parsed.series ?? "", true),
      canonicalComicSeries(parsed.series ?? ""),
    ].filter(Boolean);
    if (candidates.some((candidate) => names.includes(candidate))) return true;
    const noParens = normalized.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").trim();
    const bare = noParens.match(/^(.*?)\s+#?0*([1-9]\d{0,3})\s*$/);
    if (bare && !/^(?:18|19|20)\d{2}$/.test(bare[2] ?? "")) {
      const prefix = canonicalComicSeries(bare[1] ?? "");
      if (prefix && names.includes(prefix)) return true;
    }
  }
  return false;
}
export function markerlessSingleBookWork(
  title: Title,
  releaseName: string,
  requestedUnits: number[],
  context?: ComicListingFitContext,
): boolean {
  if (title.kind !== "comic") return false;
  const parsed = parseListingName({ provider: "getcomics", ref: "/", name: releaseName });
  if (!parsed || parsed.kind !== "edition" || parsed.collected || parsed.extras) return false;
  if (parsed.volume !== undefined || parsed.seriesVolume !== undefined) return false;
  if (parsed.format !== "single book" || parsed.year !== title.year) return false;
  const names = comicWorkNames(title);
  const raw = cleanText(releaseName);
  const rawKey = canonicalComicSeries(raw, true);
  const fullKey = canonicalComicSeries(raw);
  if (!names.includes(rawKey) && !names.includes(fullKey)) return false;
  const requested = [...new Set(requestedUnits)]
    .map(Number)
    .filter((unit) => Number.isSafeInteger(unit) && unit > 0)
    .sort((a, b) => a - b);
  if (requested.length !== 1 || requested[0] !== 1) return false;
  const meta = title as Title & { finished?: boolean; ongoing?: boolean; status?: string };
  if (meta.finished === false || meta.ongoing === true) return false;
  if (meta.released !== undefined && meta.released !== 1) return false;
  if (
    typeof meta.status === "string" &&
    /^(?:ongoing|continuing|running|present|hiatus|cancelled|canceled)$/i.test(meta.status.trim())
  )
    return false;
  if (markerlessTitleSeriesEvidence(title, context)) return false;
  if (markerlessListingSeriesEvidence(title, releaseName, context)) return false;
  return true;
}
export type ComicListingFit = {
  parsed: ParsedListing;
  seriesKey: string;
  workMatch: boolean;
  year?: number;
  yearOk: boolean;
  verifyYear: boolean;
  collected: boolean;
  editionLike: boolean;
  whole: boolean;
  bookSet?: { first: number; last: number; kind: string };
  singleVolume: boolean;
  range?: [number, number];
  single?: number;
  covered: number[];
  full: boolean;
  volumeLessEdition: boolean;
  ambiguousRun: boolean;
  datedRightRun: boolean;
  markerless: boolean;
  titlePartial?: boolean;
  rejected?: string;
  autoSafe: boolean;
};
// ONE answer for a comic listing: is it this work, is its year this run, and
// what requested issues does it cover? Used by selection, offers, workConflict
// and automatic approval so they never disagree.
export function comicListingFit(
  title: Title,
  hit: IntakeHit,
  requestedUnits: number[],
  context?: ComicListingFitContext,
): ComicListingFit {
  const parsed = parseListingName(hit);
  const raw = cleanText(hit.name);
  let rejected = comicListingRejected(raw, title);
  const normalized = raw
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .trim();
  const main = normalized.split(/\s+\+\s+/)[0] ?? normalized;
  const mainNoParens = main
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(?:cbz|cbr|zip|rar|7z)\b\s*$/i, "")
    .trim();
  const aliases = [
    ...[title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])].map(normalize),
    canonicalComicSeries(title.name, true),
    canonicalComicSeries(title.name),
  ].filter((alias, index, all) => !!alias && all.indexOf(alias) === index);
  const yearMatch = normalized.match(/\b((?:18|19|20)\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : undefined;
  const rangeMatch =
    main.match(/#\s*(\d+)\s*(?:-|~|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
    main.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)\s*(?:-|~|to)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i);
  const singleMatch = rangeMatch
    ? undefined
    : (main.match(/#\s*(\d+)(?!\d|\.\d|[A-Za-z])/i) ??
      main.match(/\b(?:issues?|no\.?)\s*#?\s*(\d+)(?!\d|\.\d|[A-Za-z])/i));
  const volumeRange = main.match(
    /\b(book|vol(?:ume)?)\.?\s*#?0*(\d+)\s*(?:-|~|to)\s*(?:book|vol(?:ume)?)?\.?\s*#?0*(\d+)\b/i,
  );
  const volumeMarker = /\b(?:book|vol(?:ume)?)\.?\s*#?\d/i.test(main) || !!volumeRange;
  const editionWord = COMIC_EDITION_WORD.test(normalized) || !!parsed?.collected;
  const rawSeriesKey = canonicalComicSeries(raw, true);
  const fullSeriesKey = aliases.includes(rawSeriesKey)
    ? rawSeriesKey
    : canonicalComicSeries(raw);
  let seriesKey = fullSeriesKey;
  let titlePartial = false;
  let byCreatorMatched = false;
  const byMatch = mainNoParens.match(/^(.+?)\s+by\s+(.+)$/i);
  const byPrefix = byMatch?.[1];
  const byCreator = byMatch?.[2];
  if (byPrefix) {
    const prefixKey =
      canonicalComicSeries(byPrefix, true) || canonicalComicSeries(byPrefix);
    if (prefixKey && aliases.includes(prefixKey)) {
      seriesKey = prefixKey;
      titlePartial = true;
      if (context?.creator && byCreator) {
        if (creatorMatches(byCreator, context.creator)) byCreatorMatched = true;
        else rejected ??= "wrong creator";
      }
    }
  }
  let single: number | undefined;
  let range: [number, number] | undefined;
  if (rangeMatch) {
    const first = Number(rangeMatch[1]);
    const last = Number(rangeMatch[2]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first)
      range = [first, last];
  }
  if (!range && singleMatch) {
    const issue = Number(singleMatch[1]);
    if (Number.isSafeInteger(issue) && issue >= 1) single = issue;
  }
  let bareNumber: number | undefined;
  if (!range && single === undefined && !editionWord && !volumeMarker) {
    const bare = mainNoParens.match(/^(.*?)\s+0*([1-9]\d{0,4})\s*$/);
    if (bare) {
      const prefixKey = canonicalComicSeries(bare[1] ?? "");
      const issue = Number(bare[2]);
      if (
        Number.isSafeInteger(issue) &&
        issue > 0 &&
        !(String(bare[2]).length === 4 && /^(?:18|19|20)\d{2}$/.test(String(bare[2]))) &&
        !aliases.includes(fullSeriesKey) &&
        aliases.includes(prefixKey)
      ) {
        bareNumber = issue;
        seriesKey = prefixKey;
        single = issue;
      }
    }
  }
  if (editionWord && !volumeMarker && !range && single === undefined && !bareNumber) {
    // A stray issue-like number after an edition marker (e.g. "Omnibus 1") is
    // not a whole-work edition or a known single issue.
    if (/\s\d{1,4}\s*$/.test(mainNoParens)) seriesKey = "";
  }
  const requested = [...new Set(requestedUnits)]
    .map(Number)
    .filter((unit) => Number.isSafeInteger(unit) && unit > 0)
    .sort((a, b) => a - b);
  const comicsHeading =
    !!range &&
    aliases.some((alias) => seriesKey === alias + "comics") &&
    year === title.year &&
    requested.length > 0 &&
    requested.every((unit) => unit >= range![0] && unit <= range![1]);
  if (
    !range &&
    single === undefined &&
    !editionWord &&
    !volumeMarker &&
    /\b(?:18|19|20)\d{2}\s*$/.test(mainNoParens)
  )
    seriesKey = "";
  const workMatch = aliases.includes(seriesKey) || comicsHeading;
  const collected = editionWord || volumeMarker || !!range && /\b(?:collection|complete|extras?|tpbs?|omnibus|compendium)\b/i.test(main);
  const editionLike =
    collected ||
    /\b(?:book|vol(?:ume)?)\.?\s*#?\d/i.test(main) ||
    COMIC_EDITION_WORD.test(main);
  let yearOk = true;
  if (year !== undefined && year !== title.year) {
    const mainEditionWord = COMIC_EDITION_WORD.test(main);
    const issueListing = !!range || single !== undefined;
    if (issueListing) {
      yearOk =
        ongoingComicTitle(title, year) ||
        (year >= title.year &&
          !multipleComicRuns(title) &&
          mainEditionWord) ||
        (year === title.year + 1 &&
          !multipleComicRuns(title) &&
          editionWord &&
          parsed?.seriesVolume === undefined);
    } else {
      const hasEditionYear =
        editionWord || volumeMarker || COMIC_WHOLE_WORK_WORD.test(normalized);
      yearOk = hasEditionYear
        ? year < title.year
          ? false
          : multipleComicRuns(title)
            ? year === title.year
            : true
        : ongoingComicTitle(title, year);
    }
  }
  const verifyYear = year === undefined;
  let covered: number[] = [];
  let full = false;
  let whole = false;
  let bookSet: ComicListingFit["bookSet"];
  let singleVolume = false;
  let markerless = false;
  const volumeLessEdition =
    !range &&
    single === undefined &&
    !volumeRange &&
    !volumeMarker &&
    COMIC_VOLUME_LESS_WHOLE_WORD.test(normalized);
  const titleMeta = title as Title & {
    finished?: unknown;
    ongoing?: unknown;
    status?: unknown;
    released?: unknown;
  };
  const knownWholeVolumeLess =
    titleMeta.finished === true &&
    Number.isSafeInteger(titleMeta.released) &&
    (titleMeta.released as number) > 1;
  // Generated intake titles carry no run length/status. A single unnumbered
  // TPB is still the whole work when exact-title evidence shows no competing
  // series; it stays out of auto-approval because its metadata is incomplete.
  const unknownWholeVolumeLess =
    !knownWholeVolumeLess &&
    titleMeta.released === undefined &&
    titleMeta.finished === undefined &&
    titleMeta.ongoing === undefined &&
    titleMeta.status === undefined &&
    !markerlessTitleSeriesEvidence(title, context);
  const relaxedWhole =
    COMIC_VOLUME_LESS_WHOLE_WORD.test(normalized) &&
    !COMIC_WHOLE_WORK_WORD.test(normalized) &&
    unknownWholeVolumeLess &&
    (!titlePartial || byCreatorMatched);
  if (range) {
    covered = requested.filter((unit) => unit >= range![0] && unit <= range![1]);
    full = requested.length > 0 && requested.every((unit) => unit >= range![0] && unit <= range![1]);
    // A listing-only single collected volume cannot claim a longer run.
    if (volumeMarker && !full) covered = [];
  } else if (single !== undefined) {
    covered = requested.filter((unit) => unit === single);
    full = requested.length === 1 && requested[0] === single;
  } else if (volumeRange) {
    const first = Number(volumeRange[2]);
    const last = Number(volumeRange[3]);
    const kind = normalize(volumeRange[1] ?? "edition");
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first === 1 && last >= 2 && last <= 500) {
      bookSet = { first: 1, last, kind };
      const expected =
        Number.isSafeInteger(title.released) && (title.released as number) >= 12
          ? Math.ceil((title.released as number) / 12)
          : 2;
      const fullSet = title.finished !== false && last >= Math.max(2, expected);
      if (fullSet) {
        whole = true;
        full = true;
        covered = requested.slice();
      }
    }
  } else if (volumeMarker) {
    singleVolume = true;
  } else if (
    COMIC_VOLUME_LESS_WHOLE_WORD.test(normalized) &&
    (knownWholeVolumeLess || (relaxedWhole && workMatch)) &&
    !context?.otherListings?.some((entry) => {
      const otherName = typeof entry === "string" ? entry : entry?.name;
      if (typeof otherName !== "string" || !otherName.trim() || otherName === raw) return false;
      const otherKey = canonicalComicSeries(otherName);
      if (otherKey !== seriesKey) return false;
      return /\b(?:book|vol(?:ume)?)\.?\s*#?\d/i.test(otherName);
    })
  ) {
    whole = true;
    full = requested.length > 0;
    covered = requested.slice();
  } else if (
    COMIC_WHOLE_WORK_WORD.test(normalized) ||
    (title.finished === true && title.released === 1)
  ) {
    whole = true;
    const oneShot =
      /\b(?:gn|graphic novels?|one-shot)\b/i.test(normalized) ||
      (title.finished === true && title.released === 1);
    if (oneShot) {
      covered = requested.filter((unit) => unit === 1);
      full = requested.length > 0 && requested.every((unit) => unit === 1);
    } else {
      full = requested.length > 0;
      covered = requested.slice();
    }
  } else if (markerlessSingleBookWork(title, raw, requested, context)) {
    whole = true;
    markerless = true;
    full = requested.length > 0;
    covered = requested.slice();
  }
  let ambiguousRun = multipleComicRuns(title);
  if (!ambiguousRun && context?.otherRunYears?.some((otherYear) => otherYear !== title.year))
    ambiguousRun = true;
  if (!ambiguousRun && context?.otherListings?.length) {
    for (const entry of context.otherListings) {
      const otherName = typeof entry === "string" ? entry : entry?.name;
      if (typeof otherName !== "string" || !otherName.trim() || otherName === raw) continue;
      const otherFit = comicListingFit(
        title,
        { provider: hit.provider, ref: hit.ref, name: otherName },
        requested,
      );
      if (
        otherFit.workMatch &&
        otherFit.seriesKey === seriesKey &&
        (otherFit.range || otherFit.single !== undefined) &&
        otherFit.year !== undefined &&
        otherFit.year !== title.year &&
        !otherFit.yearOk
      ) {
        ambiguousRun = true;
        break;
      }
    }
  }
  const datedRightRun =
    year !== undefined && (year === title.year || ongoingComicTitle(title, year));
  const autoSafe =
    !rejected &&
    !titlePartial &&
    !relaxedWhole &&
    workMatch &&
    yearOk &&
    full &&
    (!ambiguousRun || (datedRightRun && !(editionLike && year !== title.year)));
  const parsedResult = parsed ?? {
    provider: hit.provider,
    name: raw,
    ref: sanitizeRef(hit.ref),
    series: raw,
    yearStated: year !== undefined,
    kind: "invalid",
    publisherStripped: false,
  };
  if (titlePartial) parsedResult.titlePartial = true;
  return {
    parsed: parsedResult,
    seriesKey,
    workMatch: rejected ? false : workMatch,
    year,
    yearOk,
    verifyYear,
    collected,
    editionLike,
    whole,
    ...(bookSet ? { bookSet } : {}),
    singleVolume,
    ...(range ? { range } : {}),
    ...(single !== undefined ? { single } : {}),
    covered,
    full,
    volumeLessEdition,
    ambiguousRun,
    datedRightRun,
    markerless,
    ...(titlePartial ? { titlePartial: true } : {}),
    ...(rejected ? { rejected } : {}),
    autoSafe,
  };
}
export function formatIssues(units: number[]) {
  if (!units.length) return "";
  if (units.length === 1) return String(units[0]);
  const contiguous = units.every((unit, i) => i === 0 || unit === units[i - 1]! + 1);
  return contiguous ? `${units[0]}–${units[units.length - 1]}` : units.join(", ");
}
export type IntakeClassification =
  | { kind: "exact"; listing: ParsedListing; units: number[]; chosen?: boolean }
  | { kind: "unsure"; choices: ParsedListing[]; reason: string }
  | { kind: "none" };
function issueRelevant(p: ParsedListing, scope: Record<string, unknown>) {
  const hasRange = typeof scope.issueFrom === "number" && typeof scope.issueTo === "number";
  const hasIssue = typeof scope.issue === "number";
  if (hasRange) {
    if (p.kind === "range") return p.issueFrom! <= (scope.issueTo as number) && p.issueTo! >= (scope.issueFrom as number);
    if (p.kind === "single") return p.issue! >= (scope.issueFrom as number) && p.issue! <= (scope.issueTo as number);
    return p.kind === "edition";
  }
  if (hasIssue) {
    if (p.kind === "single") return p.issue === scope.issue;
    if (p.kind === "range") return p.issueFrom! <= (scope.issue as number) && p.issueTo! >= (scope.issue as number);
    return p.kind === "edition";
  }
  return true;
}
function issuesExact(p: ParsedListing, scope: Record<string, unknown>) {
  const hasRange = typeof scope.issueFrom === "number" && typeof scope.issueTo === "number";
  const hasIssue = typeof scope.issue === "number";
  if (hasRange)
    return p.kind === "range" && p.issueFrom === scope.issueFrom && p.issueTo === scope.issueTo;
  if (hasIssue) return p.kind === "single" && p.issue === scope.issue;
  return p.kind === "range" || (p.kind === "edition" && !p.listings);
}
function coverageKey(p: ParsedListing) {
  if (p.kind === "range") return `${p.issueFrom}-${p.issueTo}`;
  if (p.kind === "single") return `${p.issue}`;
  return "edition";
}
function formatCompatible(p: ParsedListing, requested?: string) {
  if (!requested) return !p.collected;
  const wanted = requested
    .split(" + ")
    .map((label) => label.trim().toLowerCase())
    .filter(Boolean);
  const actual = (p.format ?? "issues")
    .split(" + ")
    .map((label) => label.trim().toLowerCase())
    .filter(Boolean);
  return wanted.every((label) => actual.some((value) => value.includes(label) || label.includes(value)));
}
const publisherNames: string[][] = [
  ["marvel", "comics"],
  ["marvel"],
  ["dc", "comics"],
  ["dc"],
  ["image", "comics"],
  ["image"],
  ["idw", "publishing"],
  ["idw"],
  ["dark", "horse", "comics"],
  ["dark", "horse"],
  ["dynamite", "entertainment"],
  ["dynamite"],
  ["boom", "studios"],
  ["boom"],
  ["oni", "press"],
  ["oni"],
  ["valiant", "comics"],
  ["valiant"],
  ["avatar", "press"],
  ["avatar"],
  ["titan", "comics"],
  ["titan"],
  ["archie", "comics"],
  ["archie"],
  ["fantagraphics"],
  ["humanoids"],
  ["vertigo"],
  ["rebellion"],
].sort((a, b) => b.length - a.length);
function wordKey(value: string) {
  return fold(value).replace(/[^\p{L}\p{N}]/gu, "");
}
function splitPublisherWords(value: string) {
  const words = cleanText(value).split(/\s+/).filter(Boolean);
  for (const name of publisherNames) {
    if (words.length <= name.length) continue;
    if (!name.every((part, index) => wordKey(words[index]!) === part)) continue;
    return { rest: words.slice(name.length).join(" "), publisher: name.join(" ") };
  }
  return undefined;
}
type TitleMatchKind = "direct" | "publisher" | "none";
function titleMatchKind(listingTitle: string, requestTitle: string): TitleMatchKind {
  const listingKey = titleLookupKey(listingTitle);
  const requestKey = titleLookupKey(requestTitle);
  if (!listingKey || !requestKey) return "none";
  if (listingKey === requestKey) return "direct";
  const listingPublisher = splitPublisherWords(listingTitle);
  const requestPublisher = splitPublisherWords(requestTitle);
  if (requestPublisher && titleLookupKey(requestPublisher.rest) === listingKey) return "publisher";
  if (listingPublisher && titleLookupKey(listingPublisher.rest) === requestKey) return "publisher";
  if (
    requestPublisher &&
    listingPublisher &&
    titleLookupKey(requestPublisher.rest) === titleLookupKey(listingPublisher.rest)
  )
    return "publisher";
  return "none";
}
function distanceWithin(left: string, right: string, max: number) {
  if (Math.abs(left.length - right.length) > max) return false;
  let row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    let best = i;
    for (let j = 1; j <= right.length; j++) {
      const value = Math.min(
        next[j - 1]! + 1,
        row[j]! + 1,
        row[j - 1]! + Number(left[i - 1] !== right[j - 1]),
      );
      next[j] = value;
      if (value < best) best = value;
    }
    if (best > max) return false;
    row = next;
  }
  return row[right.length]! <= max;
}
function nearTitle(left: string, right: string) {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b || a === b) return false;
  const shortest = Math.min(a.length, b.length);
  if (shortest < 4 || a[0] !== b[0]) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  if ((a.match(/\d+/g) ?? []).join("|") !== (b.match(/\d+/g) ?? []).join("|")) return false;
  return distanceWithin(a, b, 1);
}
function creatorMatches(text: string, creator?: string) {
  if (!creator) return false;
  const tokens = creator
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2);
  if (!tokens.length) return false;
  const words = textWords(text);
  return tokens.every((token) =>
    words.some(
      (word) =>
        word === token ||
        (token.length >= 5 && Math.abs(word.length - token.length) <= 2 && distanceWithin(word, token, 2)),
    ),
  );
}
function listingWords(p: ParsedListing) {
  return new Set(textWords(`${p.name} ${p.series}`));
}
function listingConfirmsPhrase(p: ParsedListing, phrase: string) {
  const parts = phrase
    .split(/\s+/)
    .map(wordKey)
    .filter((word) => word.length >= 2);
  if (!parts.length) return true;
  const words = listingWords(p);
  return parts.every((word) => words.has(word));
}
function unconfirmedHints(p: ParsedListing, scope: Record<string, unknown>) {
  const hints: string[] = [];
  const creator = typeof scope.creator === "string" ? scope.creator : undefined;
  if (creator && !creatorMatches(`${p.name} ${p.series}`, creator)) hints.push("creator");
  const era = typeof scope.era === "string" ? scope.era : undefined;
  if (era && !listingConfirmsPhrase(p, era)) hints.push("era");
  const language = typeof scope.language === "string" ? scope.language : undefined;
  if (language && !listingConfirmsPhrase(p, language)) hints.push("language");
  const publisher = typeof scope.publisher === "string" ? scope.publisher : undefined;
  if (publisher) {
    const parts = publisher
      .split(/\s+/)
      .map(wordKey)
      .filter(
        (word) =>
          word.length >= 2 &&
          !["comics", "publishing", "entertainment", "studios", "press"].includes(word),
      );
    const words = listingWords(p);
    if (parts.length && !parts.some((word) => words.has(word))) hints.push("publisher");
  }
  return hints;
}
function unnumberedWholeEdition(p: ParsedListing) {
  if (p.kind !== "edition" || p.extras) return false;
  if (
    p.volume !== undefined ||
    p.volumeFrom !== undefined ||
    p.volumeTo !== undefined ||
    p.seriesVolume !== undefined ||
    p.listings?.length
  )
    return false;
  // Edition-marker removal strips whole parentheticals, which can hide a
  // volume or issue number inside them such as "(Vol. 1 TPB)", "(TPB #1)",
  // "(Book One TPB)" or "(Volumes 1-3 TPB)".
  if (
    /\b(?:vol(?:ume)?s?\.?|books?)\s*#?\s*(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third)\b/i.test(
      p.name,
    ) ||
    /#\s*\d+/.test(p.name)
  )
    return false;
  return true;
}
function singleTpbEdition(p: ParsedListing) {
  if (!p.collected) return false;
  const labels = (p.format ?? "")
    .split(" + ")
    .map((label) => label.trim())
    .filter(Boolean);
  return labels.length === 1 && labels[0] === "TPB";
}
function buildChoices(relevant: ParsedListing[], scope: Record<string, unknown>) {
  const singles: ParsedListing[] = [];
  const seen = new Set<string>();
  for (const p of relevant) {
    const key = [
      normalize(p.series),
      p.year ?? "",
      p.seriesVolume ?? "",
      p.format ?? "issues",
      coverageKey(p),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    singles.push(p);
  }
  // Requested-year matches come first. Within a year group, plain issue runs
  // come first (newest run first), then complete issue runs that bundle
  // extras, so phone-sized choice lists include the current run instead of
  // being filled by old editions.
  const requestedYear = typeof scope.year === "number" ? scope.year : undefined;
  const rank = (p: ParsedListing) =>
    p.kind === "range" && !p.collected && !p.extras
      ? 0
      : p.kind === "range" && !p.collected
        ? 1
        : p.creatorMatched
          ? 2
          : p.kind === "single"
            ? 3
            : 4;
  const yearGroup = (p: ParsedListing) =>
    requestedYear !== undefined && p.year !== requestedYear ? 1 : 0;
  const ordered = singles
    .map((p, index) => ({ p, index }))
    .sort((a, b) => {
      const yearDifference = yearGroup(a.p) - yearGroup(b.p);
      if (yearDifference) return yearDifference;
      const difference = rank(a.p) - rank(b.p);
      if (difference) return difference;
      if (rank(a.p) <= 1) {
        const year = (b.p.year ?? 0) - (a.p.year ?? 0);
        if (year) return year;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.p);
  const combos: ParsedListing[] = [];
  const hasRange = typeof scope.issueFrom === "number" && typeof scope.issueTo === "number";
  if (hasRange) {
    const from = scope.issueFrom as number;
    const to = scope.issueTo as number;
    const requested = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const groups = new Map<string, ParsedListing[]>();
    for (const p of relevant) {
      if (p.kind !== "range" && p.kind !== "single") continue;
      if (p.collected || p.format !== "issues" || !p.yearStated || p.year === undefined) continue;
      const units = listingUnits(p);
      if (!units.length || !units.every((unit) => requested.includes(unit))) continue;
      const key = normalize(p.series) + "|" + p.year;
      const list = groups.get(key) ?? [];
      if (!list.some((other) => other.ref === p.ref && other.name === p.name)) list.push(p);
      groups.set(key, list);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort(
        (a, b) =>
          (a.issueFrom ?? a.issue ?? 0) - (b.issueFrom ?? b.issue ?? 0) ||
          (b.issueTo ?? b.issue ?? 0) - (a.issueTo ?? a.issue ?? 0),
      );
      const picked: ParsedListing[] = [];
      const covered = new Set<number>();
      let next = from;
      while (next <= to) {
        const candidate = sorted.find((p) => {
          const units = listingUnits(p);
          return units.includes(next) && units.every((unit) => !covered.has(unit));
        });
        if (!candidate) break;
        picked.push(candidate);
        for (const unit of listingUnits(candidate)) covered.add(unit);
        while (covered.has(next)) next++;
      }
      if (picked.length < 2 || next <= to || !requested.every((unit) => covered.has(unit))) continue;
      const allUnits = [...covered].sort((a, b) => a - b);
      const contiguous = allUnits.every((unit, i) => i === 0 || unit === allUnits[i - 1]! + 1);
      const first = picked[0]!;
      const key = normalize(first.series) + "|" + (first.year ?? "") + "|" + allUnits.join(",");
      if (combos.some((c) => normalize(c.series) + "|" + (c.year ?? "") + "|" + listingUnits(c).join(",") === key))
        continue;
      combos.push({
        provider: first.provider,
        name: picked.map((p) => p.name).join(" + "),
        ref: first.ref,
        series: first.series,
        ...(first.year !== undefined ? { year: first.year } : {}),
        yearStated: true,
        kind: contiguous ? "range" : "edition",
        ...(contiguous ? { issueFrom: allUnits[0], issueTo: allUnits[allUnits.length - 1] } : {}),
        format: "issues",
        collected: false,
        listings: picked,
        publisherStripped: picked.some((p) => p.publisherStripped),
      });
    }
  }
  const out = ordered.slice(0, combos.length ? 4 : 5);
  for (const combo of combos) {
    if (out.length >= 5) break;
    out.push(combo);
  }
  return out;
}
function effectiveRequestTitle(titleText: string, scope: Record<string, unknown>) {
  return typeof scope.searchTitle === "string" && scope.searchTitle.trim()
    ? scope.searchTitle
    : titleText;
}
export function classifyIntake(
  hits: IntakeHit[],
  titleText: string,
  scope: Record<string, unknown>,
  options: { complete?: boolean } = {},
): IntakeClassification {
  const req = requestDetails(effectiveRequestTitle(titleText, scope), scope);
  const reqNorm = normalize(req.title);
  if (!reqNorm) return { kind: "none" };
  const creator = typeof scope.creator === "string" ? scope.creator : undefined;
  const parsed = hits
    .map(parseListingName)
    .filter(
      (p): p is ParsedListing =>
        !!p &&
        p.provider === "getcomics" &&
        p.kind !== "invalid" &&
        !comicListingRejected(p.name, { name: req.title, aliases: [] }),
    );
  const exactMatches: ParsedListing[] = [];
  const nearMatches: ParsedListing[] = [];
  for (const p of parsed) {
    const direct = titleMatchKind(p.series, req.title);
    if (direct === "direct") {
      exactMatches.push(p);
      continue;
    }
    if (direct === "publisher") {
      p.publisherStripped = true;
      exactMatches.push(p);
      continue;
    }
    const possessiveListing = titleMatchKind(stripPublisherPossessive(p.series), req.title);
    if (possessiveListing !== "none") {
      p.publisherStripped = true;
      exactMatches.push(p);
      continue;
    }
    const possessiveRequest = titleMatchKind(p.series, stripPublisherPossessive(req.title));
    if (possessiveRequest !== "none") {
      p.publisherStripped = true;
      exactMatches.push(p);
      continue;
    }
    const by = p.series.match(/^(.+?)\s+by\s+(.+)$/i);
    if (by && titleMatchKind(by[1]!, req.title) !== "none") {
      if (!creator) {
        p.titlePartial = true;
        exactMatches.push(p);
      } else if (creatorMatches(by[2]!, creator)) {
        p.titlePartial = true;
        p.creatorMatched = true;
        exactMatches.push(p);
      }
      continue;
    }
    const tail = p.series.match(/^.+?(?::|\s+[-\u2013\u2014]\s+)\s*(.+)$/);
    if (tail && titleMatchKind(tail[1]!, req.title) !== "none") {
      p.titlePartial = true;
      exactMatches.push(p);
      continue;
    }
    if (nearTitle(p.series, req.title)) nearMatches.push(p);
  }
  const titleMatches = exactMatches.length
    ? exactMatches
    : nearMatches.map((p) => {
        p.titlePartial = true;
        return p;
      });
  if (!titleMatches.length) return { kind: "none" };
  const reqYear = typeof scope.year === "number" ? scope.year : undefined;
  const relevant = titleMatches.filter((p) => issueRelevant(p, scope));
  if (!relevant.length) return { kind: "none" };
  const statedYears = new Set(
    relevant.filter((p) => p.yearStated && p.year !== undefined).map((p) => p.year as number),
  );
  const yearUniqueOk = reqYear !== undefined || statedYears.size <= 1;
  const hintsByListing = new Map<ParsedListing, string[]>();
  const unconfirmed = new Set<string>();
  for (const p of relevant) {
    const hints = unconfirmedHints(p, scope);
    hintsByListing.set(p, hints);
    for (const hint of hints) unconfirmed.add(hint);
  }
  const completeOk = reqYear !== undefined || options.complete !== false;
  const exactCandidates = relevant.filter(
    (p) =>
      !p.publisherStripped &&
      !p.titlePartial &&
      !p.extras &&
      p.yearStated &&
      (reqYear === undefined || p.year === reqYear) &&
      formatCompatible(p, req.format) &&
      issuesExact(p, scope) &&
      (hintsByListing.get(p)?.length ?? 0) === 0,
  );
  const titleOnly =
    typeof scope.issueFrom !== "number" && typeof scope.issue !== "number";
  const runKey = (p: ParsedListing) =>
    [coverageKey(p), p.seriesVolume ?? "", p.format ?? "issues"].join("|");
  const exactRuns = new Set(exactCandidates.map(runKey));
  if (
    yearUniqueOk &&
    completeOk &&
    exactCandidates.length &&
    exactRuns.size === 1 &&
    (!titleOnly || exactRuns.size === 1)
  ) {
    const exact = exactCandidates[0]!;
    return { kind: "exact", listing: exact, units: listingUnits(exact) };
  }
  // A run request with a stated year and only collected editions can still
  // have one obvious primary: a single unnumbered whole-work TPB printed in
  // or after the run year. Numbered/multi-volume sets, competing plain
  // editions, other whole-work edition formats (e.g. Omnibus), issue runs,
  // extras, publisher/tail title matches, unconfirmed hints and earlier
  // editions all stay questions.
  if (
    typeof scope.issueFrom === "number" &&
    typeof scope.issueTo === "number" &&
    scope.issueFrom < scope.issueTo &&
    reqYear !== undefined &&
    completeOk &&
    options.complete !== false &&
    unconfirmed.size === 0 &&
    !titleMatches.some(
      (p) =>
        p.extras ||
        p.kind === "range" ||
        p.kind === "single" ||
        p.publisherStripped ||
        p.titlePartial,
    )
  ) {
    const editions = titleMatches.filter(
      (p) => unnumberedWholeEdition(p) && (hintsByListing.get(p)?.length ?? 0) === 0,
    );
    if (editions.length === 1) {
      const primary = editions[0]!;
      if (
        primary.yearStated &&
        primary.year !== undefined &&
        primary.year >= reqYear &&
        (!req.format || formatCompatible(primary, req.format)) &&
        singleTpbEdition(primary)
      )
        return { kind: "exact", listing: primary, units: listingUnits(primary), chosen: true };
    }
  }
  const reasons: string[] = [];
  if (relevant.some((p) => p.publisherStripped)) reasons.push("publisher");
  if (relevant.some((p) => p.titlePartial)) reasons.push("title");
  if (relevant.some((p) => p.extras)) reasons.push("extras");
  if (relevant.some((p) => !p.yearStated)) reasons.push("year-missing");
  if (reqYear === undefined && statedYears.size > 1) reasons.push("years");
  else if (reqYear !== undefined && relevant.some((p) => p.yearStated && p.year !== reqYear))
    reasons.push("year");
  if (relevant.some((p) => !issuesExact(p, scope))) reasons.push("coverage");
  if (relevant.some((p) => !formatCompatible(p, req.format))) reasons.push("format");
  if (relevant.some((p) => p.collected)) reasons.push("edition");
  if (exactRuns.size > 1) reasons.push("ranges");
  for (const hint of unconfirmed) reasons.push("unconfirmed-" + hint);
  if (!completeOk) reasons.push("incomplete");
  if (!reasons.length) reasons.push("match");
  const choices = buildChoices(relevant, scope);
  if (!choices.length) return { kind: "none" };
  return { kind: "unsure", choices, reason: [...new Set(reasons)].join(",") };
}
export type IntakeListing = {
  provider: string;
  name: string;
  series: string;
  year: number;
  ref: string;
  kind: "range" | "single" | "edition";
  issue?: number;
  issueFrom?: number;
  issueTo?: number;
  format?: string;
};
export async function queueIntakeMessage(db: PoolClient, actor: string, mid: string, body: string) {
  if (/^telegram:\d+$/.test(actor)) {
    await db.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,0,$3,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
      [actor, mid, body],
    );
    return;
  }
  if (actor === "local") {
    await db.query(
      "insert into actor_notices(actor,mid,body) values($1,$2,$3) on conflict(actor,mid) do nothing",
      [actor, mid, body],
    );
    return;
  }
  if (actor.startsWith("web:")) {
    await db.query(
      "insert into web_outbox(actor,mid,direction,body,state,next_attempt) values($1,$2,'out',$3,'pending',date_trunc('milliseconds',now())) on conflict(actor,mid,direction) do nothing",
      [actor, mid, body],
    );
  }
}
type IntakeChoiceRow = {
  idx: number;
  provider: string;
  name: string;
  series: string;
  year: number | null;
  ref: string;
  kind: string;
  issue: number | null;
  issue_from: number | null;
  issue_to: number | null;
  format?: string | null;
  size_bytes?: number | string | null;
  listings?: unknown;
};
function choiceIssues(row: IntakeChoiceRow) {
  const fmt = row.format ?? (row.kind === "edition" ? "collected edition" : "issues");
  if (row.kind === "combo") {
    const listings = Array.isArray(row.listings)
      ? (row.listings as Array<{ kind?: string; issue?: number; issue_from?: number; issue_to?: number }>)
      : [];
    const parts = listings.map((p) =>
      p.kind === "range" ? `#${p.issue_from}–${p.issue_to}` : `#${p.issue}`,
    );
    const range =
      row.issue_from !== null && row.issue_to !== null
        ? `#${row.issue_from}–${row.issue_to} `
        : "";
    return `${range}(issues, combined from ${listings.length || "several"} listings${parts.length ? ": " + parts.join(" + ") : ""})`;
  }
  if (row.kind === "range") return `#${row.issue_from}–${row.issue_to} (${fmt})`;
  if (row.kind === "single") return `#${row.issue} (${fmt})`;
  return `(${fmt}, issues not listed)`;
}
export async function promoteIntakeQuestion(
  db: PoolClient,
  actor: string,
  catalogOpen?: boolean,
): Promise<boolean> {
  const any = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 limit 1",
    [actor],
  );
  if (!any.rowCount) return false;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  if (catalogOpen === undefined) {
    const conv = (await db.query("select context from conversations where actor=$1", [actor]))
      .rows[0] as { context?: { choices?: unknown[] } } | undefined;
    catalogOpen = Array.isArray(conv?.context?.choices) && conv.context.choices.length > 0;
  }
  if (catalogOpen) return false;
  const active = await db.query(
    "select 1 from comic_intake_questions where actor=$1 and asked_at is not null limit 1",
    [actor],
  );
  if (active.rowCount) return false;
  const next = (
    await db.query(
      `select q.intake_id,q.ask_count,i.title_text,i.scope,i.last_error from comic_intake_questions q
       join comic_intakes i on i.id=q.intake_id
       where q.actor=$1 and q.asked_at is null and i.state='ambiguous' and i.expires>now()
       order by q.created,q.intake_id limit 1 for update of q`,
      [actor],
    )
  ).rows[0] as
    | {
        intake_id: number | string;
        ask_count: number;
        title_text: string;
        scope?: Record<string, unknown>;
        last_error?: string | null;
      }
    | undefined;
  if (!next) return false;
  const intakeId = Number(next.intake_id);
  const choices = (
    await db.query("select * from comic_intake_choices where intake_id=$1 order by idx", [intakeId])
  ).rows as IntakeChoiceRow[];
  if (!choices.length) return false;
  const askCount = Number(next.ask_count) + 1;
  const mid = askCount === 1 ? `intake:${intakeId}:choices` : `intake:${intakeId}:choices:${askCount}`;
  const sizeText = (bytes: unknown) => {
    const value = Number(bytes);
    if (!Number.isSafeInteger(value) || value < 1) return "";
    if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1).replace(/\.0$/, "") + " GB";
    return Math.max(1, Math.round(value / 1024 ** 2)) + " MB";
  };
  const labels = choices.map((p) => {
    const size = sizeText(p.size_bytes);
    const extra =
      p.format && /extra/i.test(p.format)
        ? " · extra: " + p.format.replace(/^issues? \+ /i, "")
        : "";
    return `${p.series} (${p.year ?? "year unknown"}) ${choiceIssues(p)}${size ? " · " + size : ""}${extra}`;
  });
  const scope = next.scope && typeof next.scope === "object" ? next.scope : {};
  const reason = String(next.last_error ?? "");
  const notes: string[] = [];
  if (reason.includes("incomplete"))
    notes.push("The search results were incomplete within the lookup budget, so please choose.");
  if (reason.includes("unconfirmed-creator") && typeof scope.creator === "string")
    notes.push(`I could not confirm the creator (${scope.creator}) from the listings.`);
  if (reason.includes("unconfirmed-era") && typeof scope.era === "string")
    notes.push(`I could not confirm the era (${scope.era}) from the listings.`);
  if (reason.includes("unconfirmed-language") && typeof scope.language === "string")
    notes.push(`I could not confirm the language (${scope.language}) from the listings.`);
  if (reason.includes("unconfirmed-publisher") && typeof scope.publisher === "string")
    notes.push(`I could not confirm the publisher (${scope.publisher}) from the listings.`);
  const body = questionBody({
    title: next.title_text,
    choices: labels.map((label, i) => ({ label, best: choices.length > 1 && i === 0 })),
    notes,
  });
  await db.query(
    "update comic_intake_questions set asked_at=now(),ask_count=$2,mid=$3 where intake_id=$1",
    [intakeId, askCount, mid],
  );
  await queueIntakeMessage(db, actor, mid, body);
  return true;
}
export async function holdIntakeQuestions(db: PoolClient, actor: string): Promise<void> {
  const active = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 and asked_at is not null limit 1",
    [actor],
  );
  if (!active.rowCount) return;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const rows = (
    await db.query(
      "select intake_id,mid from comic_intake_questions where actor=$1 and asked_at is not null for update",
      [actor],
    )
  ).rows as Array<{ intake_id: number | string; mid: string | null }>;
  for (const row of rows) {
    if (row.mid) {
      await db.query(
        "delete from telegram_outbox where actor=$1 and mid=$2 and state='pending'",
        [actor, row.mid],
      );
      await db.query(
        "delete from actor_notices where actor=$1 and mid=$2 and delivered is null",
        [actor, row.mid],
      );
      await db.query(
        "delete from web_outbox where actor=$1 and mid=$2 and direction='out' and state='pending'",
        [actor, row.mid],
      );
    }
    await db.query("update comic_intake_questions set asked_at=null where intake_id=$1", [
      row.intake_id,
    ]);
  }
}
export type DeliveredIntakeQuestion = {
  intakeId: number;
  actor: string;
  titleText: string;
  mid: string;
  deliveredAt: Date;
};
export async function lastDeliveredIntakeQuestion(
  db: PoolClient,
  actor: string,
): Promise<DeliveredIntakeQuestion | undefined> {
  const any = await db.query(
    "select intake_id from comic_intake_questions where actor=$1 limit 1",
    [actor],
  );
  if (!any.rowCount) return;
  const local = actor === "local";
  const web = actor.startsWith("web:");
  const delivery = local
    ? "(select n.delivered from actor_notices n where n.actor=q.actor and n.mid=q.mid and n.delivered is not null)"
    : web
      ? "(select o.sent_at from web_outbox o where o.actor=q.actor and o.mid=q.mid and o.direction='out' and o.state='sent')"
      : "(select o.sent_at from telegram_outbox o where o.actor=q.actor and o.mid=q.mid and o.state='sent')";
  const rows = (
    await db.query(
      `select q.intake_id,q.actor,q.mid,i.title_text,${delivery} as delivered_at
       from comic_intake_questions q join comic_intakes i on i.id=q.intake_id
       where q.actor=$1 and q.mid is not null`,
      [actor],
    )
  ).rows as Array<{
    intake_id: number | string;
    actor: string;
    mid: string;
    title_text: string;
    delivered_at: Date | string | null;
  }>;
  const delivered = rows
    .filter((row) => row.delivered_at !== null && row.delivered_at !== undefined)
    .sort(
      (a, b) =>
        new Date(b.delivered_at as Date | string).getTime() -
          new Date(a.delivered_at as Date | string).getTime() ||
        Number(b.intake_id) - Number(a.intake_id),
    );
  const top = delivered[0];
  if (!top) return;
  return {
    intakeId: Number(top.intake_id),
    actor: top.actor,
    titleText: top.title_text,
    mid: top.mid,
    deliveredAt: new Date(top.delivered_at as Date | string),
  };
}
export async function cancelIntakeQuestion(
  db: PoolClient,
  actor: string,
  intakeId: number,
): Promise<string> {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const row = (
    await db.query("select title_text from comic_intakes where id=$1 and actor=$2 for update", [
      intakeId,
      actor,
    ])
  ).rows[0] as { title_text: string } | undefined;
  if (!row) return "Nothing to cancel.";
  await db.query(
    "update comic_intakes set state='failed',classification='cancelled',last_error='CANCELLED',lease_token=null,lease_until=null,updated=now() where id=$1",
    [intakeId],
  );
  await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
  await promoteIntakeQuestion(db, actor);
  return `Cancelled the comic request for "${row.title_text}". Nothing was downloaded.`;
}
async function activeSearchRequest(
  db: PoolClient,
  actor: string,
  titleId: string,
  season: number,
  units: number[],
): Promise<string | undefined> {
  const row = (
    await db.query(
      `select r.id from requests r join searches s on s.request=r.id
       where r.actor=$1 and r.title=$2 and r.season=$3
         and array(select distinct unnest(r.units) order by 1)
           = array(select distinct unnest($4::int[]) order by 1)
         and s.enabled and s.phase='searching' and s.expires>now()
       order by r.created desc,r.id desc limit 1`,
      [actor, titleId, season, units],
    )
  ).rows[0] as { id: string } | undefined;
  return row?.id;
}
async function getcomicsLimitReset(db: PoolClient): Promise<string | undefined> {
  const daily = discoveryDailyBudget("getcomics");
  const used = Number(
    (
      await db.query(
        "select used from discovery_shared_budget where provider='getcomics' and day=current_date",
      )
    ).rows[0]?.used ?? 0,
  );
  if (used < daily) return undefined;
  const at = (
    await db.query(
      "select to_char(date_trunc('day', now()) + interval '1 day', 'YYYY-MM-DD HH24:MI TZ') as at",
    )
  ).rows[0] as { at?: string } | undefined;
  return at?.at ?? "00:00";
}
export async function completeExactIntake(
  db: PoolClient,
  intake: { id: number; actor: string; title_text: string },
  listing: IntakeListing,
  units: number[],
  options: { queueMessage: boolean; leaseToken?: string; listings?: IntakeListing[]; chosen?: boolean },
): Promise<{ message: string; request?: string; title: Title; installed: boolean }> {
  const existing = (
    await db.query(
      "select id,data from titles where data->>'kind'='comic' and data->>'retired' is null and data->>'year'=$1::text",
      [String(listing.year)],
    )
  ).rows.find((row: { data: Title }) => normalize(row.data.name) === normalize(listing.series));
  let title: Title;
  if (existing) {
    title = existing.data as Title;
  } else {
    const id = `getcomics:${normalize(listing.series)}:${listing.year}`;
    const data: Title = {
      id,
      name: listing.series,
      year: listing.year,
      kind: "comic",
      aliases: [],
    };
    const inserted = await db.query(
      "insert into titles(id,data) values($1,$2) on conflict(id) do nothing",
      [id, data],
    );
    if (inserted.rowCount === 1)
      await db.query("insert into aliases(title,name) values($1,$2) on conflict do nothing", [
        id,
        normalize(listing.series),
      ]);
    title = (await db.query("select data from titles where id=$1", [id])).rows[0].data as Title;
  }
  const available = (
    await db.query(
      "select unit from assets where title=$1 and season=1 and unit=any($2::int[]) and state='available'",
      [title.id, units],
    )
  ).rows.map((row: { unit: number }) => Number(row.unit));
  const allAvailable = units.length > 0 && units.every((unit) => available.includes(unit));
  let request: string | undefined;
  let message: string;
  if (allAvailable) {
    message = `${title.name} (${title.year}) #${formatIssues(units)} is already in your library. Nothing to download.`;
  } else {
    const scheduled = await scheduleUnits(db, title, intake.actor, 1, units, false, true);
    request = scheduled.request;
    const summary = assetSummary(scheduled.assets);
    const allSearching =
      units.length > 0 &&
      scheduled.assets?.length === units.length &&
      scheduled.assets.every((asset) => asset.state === "needs_source");
    let searchActive = scheduled.discover;
    if (!searchActive && request)
      searchActive =
        (
          await db.query(
            "select 1 from searches where request=$1 and phase in ('searching','transferring','review','waiting') and expires>now()",
            [request],
          )
        ).rowCount === 1;
    if (!searchActive && !scheduled.units.length) {
      const existing = await activeSearchRequest(db, intake.actor, title.id, 1, units);
      if (existing) {
        request = existing;
        searchActive = true;
      }
    }
    if (searchActive) {
      if (request)
        await db.query(
          "update requests set auto_approve=true,auto_approve_basis='comic_exact',comic_intake=coalesce(comic_intake,$2) where id=$1",
          [request, intake.id],
        );
      if (allSearching || !summary) {
        const resetAt = await getcomicsLimitReset(db);
        message = resetAt
          ? `${title.name} (${title.year}) #${formatIssues(units)} matched, but the daily GetComics request limit is reached. I'll try again at ${resetAt} when the limit resets.`
          : `Starting download: ${title.name} (${title.year}) #${formatIssues(units)}. Searching for sources now.`;
      } else {
        message = `${title.name} (${title.year}) #${formatIssues(units)} · ${summary}. ${nextStep(summary)}`;
      }
    } else if (summary) {
      message = `${title.name} (${title.year}) #${formatIssues(units)} · ${summary}. ${nextStep(summary)}`;
    } else {
      message = scheduled.installed
        ? `${title.name} (${title.year}) #${formatIssues(units)} is already in your library. Nothing to download.`
        : `${title.name} (${title.year}) #${formatIssues(units)} is already requested.`;
    }
  }
  const updated = options.leaseToken
    ? await db.query(
        "update comic_intakes set state='ready',classification='exact',request=$2,lease_token=null,lease_until=null,last_error=null,updated=now() where id=$1 and state='running' and lease_token=$3",
        [intake.id, request ?? null, options.leaseToken],
      )
    : await db.query(
        "update comic_intakes set state='ready',classification='exact',request=$2,lease_token=null,lease_until=null,last_error=null,updated=now() where id=$1",
        [intake.id, request ?? null],
      );
  if (!updated.rowCount) throw Error("INTAKE_LEASE_LOST");
  await db.query(
    "insert into comic_intake_discoveries(intake_id,provider,name,year,ref,query) values($1,$2,$3,$4,$5,$6) on conflict(intake_id) do nothing",
    [intake.id, listing.provider, listing.name, listing.year, listing.ref, intake.title_text],
  );
  await db.query("delete from comic_intake_listings where intake_id=$1", [intake.id]);
  const allListings = [listing, ...(options.listings ?? [])];
  const seenListings = new Set<string>();
  let listingIndex = 1;
  for (const item of allListings) {
    const key = [item.provider, item.ref, item.name].join("|");
    if (seenListings.has(key)) continue;
    seenListings.add(key);
    await db.query(
      "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,issue,issue_from,issue_to,chosen) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
      [
        intake.id,
        listingIndex++,
        item.provider,
        item.name,
        item.series,
        item.year,
        item.ref,
        item.kind,
        item.format ?? null,
        item.issue ?? null,
        item.issueFrom ?? null,
        item.issueTo ?? null,
        options.chosen === true,
      ],
    );
  }
  if (options.queueMessage) await queueIntakeMessage(db, intake.actor, `intake:${intake.id}:exact`, message);
  return { message, ...(request ? { request } : {}), title, installed: allAvailable };
}
export async function askSearchListingChoice(
  db: PoolClient,
  params: { actor: string; request: string; titleText: string; title: Title; hit: IntakeHit },
): Promise<boolean> {
  const parsed = parseListingName(params.hit);
  if (
    !parsed ||
    parsed.kind !== "range" ||
    !parsed.issueFrom ||
    !parsed.issueTo ||
    parsed.issueTo < parsed.issueFrom
  )
    return false;
  const scope = {
    kind: "comic",
    year: params.title.year,
    requestChoice: params.request,
    issueFrom: parsed.issueFrom,
    issueTo: parsed.issueTo,
  };
  const normalized = normalize(params.title.name);
  const scopeHash = intakeKey(params.title.name, scope);
  const inserted = await db.query(
    `insert into comic_intakes(actor,title_text,normalized,scope,scope_hash,state,classification,last_error,request,attempts,next_attempt)
     values($1,$2,$3,$4::jsonb,$5,'ambiguous','unsure','choice',$6,2,now())
     on conflict(actor,normalized,scope_hash) do update set state='ambiguous',classification='unsure',last_error='choice',request=excluded.request,updated=now(),expires=now()+interval '30 days'
     returning id`,
    [
      params.actor,
      params.titleText.slice(0, 120),
      normalized,
      JSON.stringify(scope),
      scopeHash,
      params.request,
    ],
  );
  const id = Number(inserted.rows[0].id);
  await db.query("delete from comic_intake_choices where intake_id=$1", [id]);
  await db.query(
    "insert into comic_intake_choices(intake_id,idx,provider,name,series,year,ref,kind,issue,issue_from,issue_to,format,listings,size_bytes) values($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
    [
      id,
      parsed.provider,
      parsed.name,
      parsed.series,
      parsed.year ?? params.title.year,
      parsed.ref,
      parsed.kind,
      parsed.issue ?? null,
      parsed.issueFrom ?? null,
      parsed.issueTo ?? null,
      parsed.format ?? null,
      null,
      parsed.bytes ?? null,
    ],
  );
  await db.query(
    "insert into comic_intake_questions(intake_id,actor,created,asked_at,ask_count,mid) values($1,$2,now(),null,0,null) on conflict(intake_id) do update set actor=excluded.actor,created=now(),asked_at=null,ask_count=0,mid=null",
    [id, params.actor],
  );
  await promoteIntakeQuestion(db, params.actor, false);
  return true;
}
export async function answerIntakeQuestion(
  db: PoolClient,
  actor: string,
  pick: string | undefined,
  yearReply?: number,
): Promise<{ text: string; request?: string } | undefined> {
  const delivered = await lastDeliveredIntakeQuestion(db, actor);
  if (!delivered) return;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,57))", [
    "intake-question:" + actor,
  ]);
  const question = (
    await db.query(
      "select intake_id from comic_intake_questions where intake_id=$1 and actor=$2 for update",
      [delivered.intakeId, actor],
    )
  ).rows[0] as { intake_id: number | string } | undefined;
  if (!question) return;
  const intakeId = Number(question.intake_id);
  const choices = (
    await db.query("select * from comic_intake_choices where intake_id=$1 order by idx", [intakeId])
  ).rows as IntakeChoiceRow[];
  const index = pick === undefined ? (choices.length === 1 ? 1 : 0) : Number(pick);
  if (!Number.isInteger(index) || index < 1 || index > choices.length)
    return { text: "Choose a listed number or start a new search." };
  const choice = choices[index - 1]!;
  const intake = (
    await db.query(
      "select id,actor,title_text,scope,state,request,expires<=now() expired from comic_intakes where id=$1 for update",
      [intakeId],
    )
  ).rows[0] as
    | {
        id: number | string;
        actor: string;
        title_text: string;
        scope: Record<string, unknown>;
        state: string;
        request?: string | null;
        expired: boolean;
      }
    | undefined;
  if (!intake || intake.actor !== actor) return;
  if (intake.expired) {
    await db.query(
      "update comic_intakes set state='failed',classification='none',last_error='EXPIRED',lease_token=null,lease_until=null,updated=now() where id=$1",
      [intakeId],
    );
    await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
    await promoteIntakeQuestion(db, actor);
    return { text: "That comic request expired. Start a new search." };
  }
  if (intake.state !== "ambiguous") {
    await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
    await promoteIntakeQuestion(db, actor);
    return { text: "That choice is no longer available." };
  }
  const year =
    choice.year ??
    (typeof intake.scope.year === "number" ? intake.scope.year : yearReply);
  if (year === undefined)
    return {
      text: `That listing for "${intake.title_text}" does not state a year, so I won't guess one. ${
        choices.length > 1
          ? "Reply with the number and year (for example 1 2026)"
          : "Reply with the year (for example 2026)"
      } or start a new search with the year.`,
    };
  const rawListings = Array.isArray(choice.listings)
    ? (choice.listings as Array<Record<string, unknown>>)
    : [];
  const selectedListings: IntakeListing[] = rawListings
    .map((item): IntakeListing => {
      const kind: IntakeListing["kind"] =
        item.kind === "range" || item.kind === "single" ? item.kind : "edition";
      return {
        provider: String(item.provider ?? choice.provider),
        name: String(item.name ?? ""),
        series: String(item.series ?? choice.series),
        year: Number(item.year ?? year),
        ref: String(item.ref ?? ""),
        kind,
        ...(typeof item.format === "string" ? { format: item.format } : {}),
        ...(typeof item.issue === "number" ? { issue: item.issue } : {}),
        ...(typeof item.issueFrom === "number" ? { issueFrom: item.issueFrom } : {}),
        ...(typeof item.issueTo === "number" ? { issueTo: item.issueTo } : {}),
      };
    })
    .filter((item) => item.name && Number.isSafeInteger(item.year));
  const listing: IntakeListing = selectedListings[0] ?? {
    provider: choice.provider,
    name: choice.name,
    series: choice.series,
    year,
    ref: choice.ref,
    kind: choice.kind === "range" || choice.kind === "single" ? choice.kind : "edition",
    ...(choice.format ? { format: choice.format } : {}),
    ...(choice.issue !== null ? { issue: Number(choice.issue) } : {}),
    ...(choice.issue_from !== null ? { issueFrom: Number(choice.issue_from) } : {}),
    ...(choice.issue_to !== null ? { issueTo: Number(choice.issue_to) } : {}),
  };
  const parsedListings = (selectedListings.length ? selectedListings : [listing]).map((item) => ({
    provider: item.provider,
    name: item.name,
    ref: item.ref,
    series: item.series,
    year: item.year,
    yearStated: true,
    kind: item.kind,
    ...(item.issue !== undefined ? { issue: item.issue } : {}),
    ...(item.issueFrom !== undefined ? { issueFrom: item.issueFrom } : {}),
    ...(item.issueTo !== undefined ? { issueTo: item.issueTo } : {}),
    publisherStripped: false,
    ...(item.format ? { format: item.format } : {}),
  }));
  const unitSet = new Set<number>();
  for (const item of parsedListings)
    for (const unit of listingUnits(item)) unitSet.add(unit);
  const units = [...unitSet].sort((a, b) => a - b);
  await db.query("delete from comic_intake_questions where intake_id=$1", [intakeId]);
  if (intake.request) {
    const existingRequest = intake.request;
    const openSearch = (
      await db.query("select phase from searches where request=$1 for update", [existingRequest])
    ).rows[0] as { phase?: string } | undefined;
    if (!openSearch || ["cancelled", "expired", "complete", "processing"].includes(String(openSearch.phase))) {
      await promoteIntakeQuestion(db, actor);
      return {
        text: "That request is no longer open, so this answer changed nothing. Start a new search if you still want it.",
        request: existingRequest,
      };
    }
    const chosenListings = selectedListings.length ? selectedListings : [listing];
    await db.query("delete from comic_intake_listings where intake_id=$1", [intakeId]);
    let listingIndex = 1;
    const seenListings = new Set<string>();
    for (const item of chosenListings) {
      const key = [item.provider, item.ref, item.name].join("|");
      if (seenListings.has(key)) continue;
      seenListings.add(key);
      await db.query(
        "insert into comic_intake_listings(intake_id,idx,provider,name,series,year,ref,kind,format,issue,issue_from,issue_to,chosen) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)",
        [
          intakeId,
          listingIndex++,
          item.provider,
          item.name,
          item.series,
          item.year,
          item.ref,
          item.kind,
          item.format ?? null,
          item.issue ?? null,
          item.issueFrom ?? null,
          item.issueTo ?? null,
        ],
      );
    }
    await db.query(
      "update comic_intakes set state='ready',classification='exact',request=$2,lease_token=null,lease_until=null,last_error=null,updated=now() where id=$1",
      [intakeId, existingRequest],
    );
    await db.query(
      "update requests set auto_approve=true,auto_approve_basis='comic_choice',comic_intake=coalesce(comic_intake,$2) where id=$1",
      [existingRequest, intakeId],
    );
    await db.query(
      "update searches set enabled=true,phase='searching',due=now(),changed=now(),revision=revision+1,summary=$2,expires=case when expires<=now() then now()+interval '30 days' else expires end where request=$1",
      [existingRequest, "Chosen listing: " + listing.name.slice(0, 100)],
    );
    await db.query(
      "delete from content_rejections where request=$1 or (title_id=(select title from requests where id=$1) and season=(select season from requests where id=$1))",
      [existingRequest],
    );
    await promoteIntakeQuestion(db, actor);
    return {
      text: `Using ${listing.name} for "${intake.title_text}". Downloading that release now; verification and import still required.`,
      request: existingRequest,
    };
  }
  const done = await completeExactIntake(
    db,
    { id: intakeId, actor: intake.actor, title_text: intake.title_text },
    listing,
    units,
    {
      queueMessage: false,
      chosen: true,
      ...(selectedListings.length > 1 ? { listings: selectedListings } : {}),
    },
  );
  await promoteIntakeQuestion(db, actor);
  return { text: done.message, ...(done.request ? { request: done.request } : {}) };
}
function retryDelay(attempts: number) {
  if (attempts <= 1) return 60;
  if (attempts === 2) return 300;
  if (attempts === 3) return 900;
  return 86400;
}
const publisherSearchWords = new Set([
  "marvel",
  "dc",
  "image",
  "idw",
  "dark",
  "dynamite",
  "boom",
  "oni",
  "valiant",
  "avatar",
  "titan",
  "archie",
  "fantagraphics",
  "humanoids",
]);
function publisherStrippedWords(value: string) {
  const words = cleanText(value).split(/\s+/).filter(Boolean);
  if (words.length >= 2 && publisherSearchWords.has(fold(words[0]!))) {
    let rest = words.slice(1);
    if (
      rest.length >= 2 &&
      ["comics", "publishing", "entertainment", "studios", "press"].includes(fold(rest[0]!))
    )
      rest = rest.slice(1);
    return rest.join(" ");
  }
  return "";
}
function searchTitleText(value: string) {
  const rest = publisherStrippedWords(value);
  return rest && rest.split(/\s+/).length >= 2 ? titleCaseName(rest) : cleanText(value);
}
async function lookupComicHits(
  state: State,
  intakeId: number,
  titleText: string,
  scope: Record<string, unknown>,
  observer?: { discovery?: Discovery },
): Promise<{ hits: IntakeHit[]; complete: boolean; budget?: string }> {
  const disc = new Discovery(state);
  if (observer) observer.discovery = disc;
  const req = requestDetails(effectiveRequestTitle(titleText, scope), scope);
  const year = typeof scope.year === "number" ? scope.year : 0;
  const title = cleanText(req.title || cleanText(titleText));
  const primary = searchTitleText(title);
  const base = getcomicsQueries({ name: primary, year, aliases: [] }, 6);
  const variants: string[] = [];
  const seenQueries = new Set<string>();
  const addQuery = (value: string) => {
    const q = cleanText(value);
    if (!q) return;
    const key = q.toLowerCase();
    if (seenQueries.has(key)) return;
    seenQueries.add(key);
    variants.push(q);
  };
  addQuery(primary);
  if (year) addQuery(primary + " " + year);
  const articleStripped = primary.replace(/^(?:the|a|an)\s+/i, "");
  for (const q of base) {
    if (variants.length >= 4) break;
    if (
      /^(?:the|a|an)\s+/i.test(primary) &&
      fold(q) === fold(articleStripped)
    )
      continue;
    addQuery(q);
  }
  const primaryWords = primary.split(/\s+/).filter(Boolean);
  if (primaryWords.length >= 3) {
    const withoutInternalThe = primaryWords
      .filter((word, index) => index === 0 || fold(word) !== "the")
      .join(" ");
    if (withoutInternalThe !== primary && variants.length < 4) addQuery(withoutInternalThe);
  }
  const hits: IntakeHit[] = [];
  const seenHits = new Set<string>();
  let used = 0;
  const pushRows = (rows: IntakeHit[]) => {
    for (const row of rows) {
      const key = [row.provider, row.ref, row.name].join("|");
      if (seenHits.has(key)) continue;
      seenHits.add(key);
      hits.push(row);
    }
  };
  const fetchRows = async (q: string, feed: boolean, page: number) => {
    if (used >= COMIC_INTAKE_LOOKUP_LIMIT) return undefined;
    used++;
    const method = "getcomics-" + (feed ? "rss" : "html");
    let rows: Awaited<ReturnType<Discovery["fetchPage"]>>;
    try {
      rows = await disc.fetchPage(
        intakeKeyObject(intakeId),
        method,
        searchUrl("getcomics", q, "1_2", feed, page),
        (body) => (feed ? rss("getcomics", body, "1_2") : html("getcomics", body)),
      );
    } catch (e) {
      if (e instanceof Error && e.message === "NOT_FOUND") return [];
      if (e instanceof Error && (e.message === "BUDGET" || e.message === "BUDGET_SHARE")) {
        budgetCode = e.message;
        return undefined;
      }
      throw e;
    }
    pushRows(rows as IntakeHit[]);
    return rows as IntakeHit[];
  };
  const states = new Map<string, { feed: "rss" | "html" | "none"; full: boolean }>();
  const settledExact = () => {
    if (!year) return false;
    const result = classifyIntake(hits, titleText, scope);
    if (result.kind !== "exact") return false;
    if (result.chosen !== true) return true;
    return states.size > 0 && [...states.values()].every((entry) => !entry.full);
  };
  let primaryRows = 0;
  let budgetCut = false;
  let budgetCode: string | undefined;
  const budgetResult = () =>
    budgetCode ? { hits, complete: false, budget: budgetCode } : undefined;
  for (const q of variants) {
    if (used >= COMIC_INTAKE_LOOKUP_LIMIT) {
      budgetCut = true;
      break;
    }
    const rows = await fetchRows(q, true, 1);
    if (!rows) {
      budgetCut = true;
      break;
    }
    if (q === primary) primaryRows = rows.length;
    if (!rows.length) {
      if (used >= COMIC_INTAKE_LOOKUP_LIMIT) {
        budgetCut = true;
        states.set(q, { feed: "none", full: false });
        break;
      }
      const htmlRows = await fetchRows(q, false, 1);
      if (!htmlRows) {
        budgetCut = true;
        break;
      }
      states.set(q, { feed: htmlRows.length ? "html" : "none", full: htmlRows.length >= 12 });
    } else {
      states.set(q, { feed: "rss", full: rows.length >= 10 });
    }
  }
  const budgetAfterVariants = budgetResult();
  if (budgetAfterVariants) return budgetAfterVariants;
  if (settledExact()) return { hits, complete: true };
  // A singular/plural miss can hide the listing: only retry the other form
  // when the first query returned nothing at all.
  if (primaryRows === 0 && /^[a-z]{4,}$/i.test(title) && variants.length < 4) {
    const otherForm = /s$/i.test(title) ? title.slice(0, -1) : title + "s";
    if (otherForm.length >= 4 && !seenQueries.has(otherForm.toLowerCase())) {
      addQuery(otherForm);
      if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
      else {
        const rows = await fetchRows(otherForm, true, 1);
        if (!rows) budgetCut = true;
        if (rows)
          states.set(otherForm, { feed: rows.length ? "rss" : "none", full: rows.length >= 10 });
        if (rows && !rows.length) {
          if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
          else {
            const htmlRows = await fetchRows(otherForm, false, 1);
            if (!htmlRows) budgetCut = true;
            if (htmlRows)
              states.set(otherForm, {
                feed: htmlRows.length ? "html" : "none",
                full: htmlRows.length >= 12,
              });
          }
        }
        if (settledExact())
          return { hits, complete: true };
      }
    }
  }
  const budgetAfterForms = budgetResult();
  if (budgetAfterForms) return budgetAfterForms;
  // A leading publisher word can hide a short title: only retry without it
  // when the first query returned nothing at all.
  const shortStripped = publisherStrippedWords(title);
  if (
    primaryRows === 0 &&
    shortStripped &&
    shortStripped.split(/\s+/).length === 1
  ) {
    const strippedTitle = titleCaseName(shortStripped);
    addQuery(strippedTitle);
    if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
    else {
      const rows = await fetchRows(strippedTitle, true, 1);
      if (!rows) budgetCut = true;
      if (rows)
        states.set(strippedTitle, {
          feed: rows.length ? "rss" : "none",
          full: rows.length >= 10,
        });
      if (rows && !rows.length) {
        if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
        else {
          const htmlRows = await fetchRows(strippedTitle, false, 1);
          if (!htmlRows) budgetCut = true;
          if (htmlRows)
            states.set(strippedTitle, {
              feed: htmlRows.length ? "html" : "none",
              full: htmlRows.length >= 12,
            });
        }
      }
      if (settledExact())
        return { hits, complete: true };
    }
  }
  const budgetAfterPublisher = budgetResult();
  if (budgetAfterPublisher) return budgetAfterPublisher;
  // WordPress phrase search narrows noisy multi-word titles.
  if (
    !year &&
    primaryRows >= 10 &&
    classifyIntake(hits, titleText, scope, { complete: false }).kind === "none" &&
    primary.split(/\s+/).length >= 2 &&
    !primary.startsWith('"')
  ) {
    const quoted = `"${primary}"`;
    if (!seenQueries.has(quoted.toLowerCase())) {
      addQuery(quoted);
      if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
      else {
        const rows = await fetchRows(quoted, true, 1);
        if (!rows) budgetCut = true;
        if (rows && rows.length) {
          states.set(quoted, { feed: "rss", full: rows.length >= 10 });
        } else if (rows) {
          if (used >= COMIC_INTAKE_LOOKUP_LIMIT) budgetCut = true;
          else {
            const htmlRows = await fetchRows(quoted, false, 1);
            if (!htmlRows) budgetCut = true;
            if (htmlRows)
              states.set(quoted, {
                feed: htmlRows.length ? "html" : "none",
                full: htmlRows.length >= 12,
              });
          }
        }
        const afterQuote = classifyIntake(hits, titleText, scope, { complete: false });
        if (afterQuote.kind !== "none") {
          for (const [key, entry] of states) if (key !== quoted) entry.full = false;
        }
      }
    }
  }
  const budgetAfterQuote = budgetResult();
  if (budgetAfterQuote) return budgetAfterQuote;
  // Spend the remaining budget paging the title query instead of trying more
  // noisy variants; older runs sit on later pages.
  for (let page = 2; page <= 8 && !budgetCut && !budgetCode; page++) {
    let progressed = false;
    for (const q of variants) {
      if (used >= COMIC_INTAKE_LOOKUP_LIMIT) {
        budgetCut = true;
        break;
      }
      const entry = states.get(q);
      if (!entry || entry.feed === "none" || !entry.full) continue;
      progressed = true;
      const rows = await fetchRows(q, entry.feed === "rss", page);
      if (!rows) {
        budgetCut = true;
        break;
      }
      if (!rows.length) {
        entry.full = false;
        continue;
      }
      if (settledExact())
        return { hits, complete: true };
      if (rows.length < (entry.feed === "rss" ? 10 : 12)) entry.full = false;
    }
    if (!progressed) break;
  }
  const budgetAfterPages = budgetResult();
  if (budgetAfterPages) return budgetAfterPages;
  if ([...states.values()].some((entry) => entry.full)) budgetCut = true;
  return { hits, complete: !budgetCut };
}
export class ComicIntakeWorker {
  constructor(private state: State) {}
  async runDue(search?: IntakeSearch): Promise<number> {
    const due = await this.state.pool.query(
      "select id from comic_intakes where (next_attempt<=now() or expires<=now()) and (state='pending' or (state='running' and lease_until<now()) or (state='ambiguous' and expires<=now())) order by id limit 5",
    );
    // Sequential claims: leases begin only when ready and a rejected claim
    // propagates before the next row starts, holding no detached promises.
    const process = async ({ id }: { id: number }): Promise<number> => {
      const token = randomUUID();
      const claimed = (
        await this.state.pool.query(
          `update comic_intakes set state='running',lease_token=$2,lease_until=now()+interval '30 seconds',attempts=attempts+1,updated=now()
         where id=$1 and (next_attempt<=now() or expires<=now()) and (state='pending' or (state='running' and lease_until<now()) or (state='ambiguous' and expires<=now()))
         returning id,actor,title_text,scope,attempts,classification,expires<=now() expired`,
          [id, token],
        )
      ).rows[0] as
        | { id: number; actor: string; title_text: string; scope: Record<string, unknown>; attempts: number; classification: string | null; expired: boolean }
        | undefined;
      if (!claimed) return 0;
      // All writes fenced by token + unexpired lease; ready writes evidence and
      // terminal state in one transaction under a row lock.
      const fenced = async (db: PoolClient) => {
        const row = (
          await db.query(
            "select id from comic_intakes where id=$1 and state='running' and lease_token=$2 and lease_until>now() for update",
            [id, token],
          )
        ).rows[0];
        return Boolean(row);
      };
      const expiredBody =
        claimed.classification === "unsure"
          ? `The comic request for "${claimed.title_text}" expired after 30 days without a choice. Nothing was downloaded.`
          : `No exact match for "${claimed.title_text}" was found after 30 days. Discovery stopped.`;
      const finishExpired = async () =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await db.query(
            "update comic_intakes set state='failed',classification='none',lease_token=null,lease_until=null,last_error='EXPIRED',updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token],
          );
          await queueIntakeMessage(db, claimed.actor, `intake:${id}:expired`, expiredBody);
          await db.query("delete from comic_intake_questions where intake_id=$1", [id]);
          await promoteIntakeQuestion(db, claimed.actor);
          return true;
        });
      const finishBudget = async (code: "BUDGET" | "BUDGET_SHARE") =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return;
          if (code === "BUDGET_SHARE") {
            await db.query(
              "update comic_intakes set state='pending',lease_token=null,lease_until=null,last_error='BUDGET_SHARE',attempts=case when $3::boolean then attempts else greatest(0,attempts-1) end,next_attempt=now()+interval '60 seconds',updated=now() where id=$1 and state='running' and lease_token=$2",
              [id, token, realRequest],
            );
            await queueIntakeMessage(
              db,
              claimed.actor,
              `intake:${id}:budget-share`,
              `The GetComics search budget is reserved for other work for "${claimed.title_text}". I'll try again shortly.`,
            );
            return;
          }
          const at = (
            await db.query(
              "select to_char(date_trunc('day', now()) + interval '1 day', 'YYYY-MM-DD HH24:MI TZ') as at",
            )
          ).rows[0] as { at?: string } | undefined;
          await db.query(
            "update comic_intakes set state='pending',lease_token=null,lease_until=null,last_error='BUDGET',attempts=case when $3::boolean then attempts else greatest(0,attempts-1) end,next_attempt=date_trunc('day', now()) + interval '1 day',updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token, realRequest],
          );
          await queueIntakeMessage(
            db,
            claimed.actor,
            `intake:${id}:budget`,
            `The daily GetComics request limit is reached for "${claimed.title_text}". I'll try again at ${at?.at ?? "00:00"} when the limit resets.`,
          );
        });
      const finishNone = async () =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          const expired = (
            await db.query("select expires<=now() expired from comic_intakes where id=$1", [id])
          ).rows[0]?.expired;
          if (expired) {
            await db.query(
              "update comic_intakes set state='failed',classification='none',lease_token=null,lease_until=null,last_error='EXPIRED',updated=now() where id=$1 and state='running' and lease_token=$2",
              [id, token],
            );
            await queueIntakeMessage(db, claimed.actor, `intake:${id}:expired`, expiredBody);
            await db.query("delete from comic_intake_questions where intake_id=$1", [id]);
            await promoteIntakeQuestion(db, claimed.actor);
            return true;
          }
          const effectiveAttempts = realRequest ? claimed.attempts : Math.max(0, claimed.attempts - 1);
          const backoff = retryDelay(effectiveAttempts);
          await db.query(
            `update comic_intakes set state='pending',classification='none',lease_token=null,lease_until=null,last_error='NO_MATCH',attempts=case when $3::boolean then attempts else greatest(0,attempts-1) end,next_attempt=now()+interval '${backoff} seconds',updated=now() where id=$1 and state='running' and lease_token=$2`,
            [id, token, realRequest],
          );
          await queueIntakeMessage(
            db,
            claimed.actor,
            `intake:${id}:searching`,
            `No match found yet for "${claimed.title_text}" on GetComics. Still looking for a match; I'll check again later and tell you if an exact one is found.`,
          );
          return true;
        });
      const finishUnsure = async (choices: ParsedListing[], reason: string) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await db.query("delete from comic_intake_choices where intake_id=$1", [id]);
          for (let i = 0; i < choices.length; i++) {
            const p = choices[i]!;
            const combo = p.listings && p.listings.length > 1;
            await db.query(
              "insert into comic_intake_choices(intake_id,idx,provider,name,series,year,ref,kind,issue,issue_from,issue_to,format,listings,size_bytes) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
              [
                id,
                i + 1,
                p.provider,
                p.name,
                p.series,
                p.year ?? null,
                p.ref,
                combo ? "combo" : p.kind,
                p.issue ?? null,
                p.issueFrom ?? null,
                p.issueTo ?? null,
                p.format ?? null,
                combo ? JSON.stringify(p.listings) : null,
                p.bytes ?? null,
              ],
            );
          }
          await db.query(
            "insert into comic_intake_questions(intake_id,actor,created,asked_at,ask_count,mid) values($1,$2,now(),null,0,null) on conflict(intake_id) do update set actor=excluded.actor,created=now(),asked_at=null,ask_count=0,mid=null",
            [id, claimed.actor],
          );
          await db.query(
            "update comic_intakes set state='ambiguous',classification='unsure',lease_token=null,lease_until=null,last_error=$3,attempts=case when $4::boolean then attempts else greatest(0,attempts-1) end,updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token, reason.slice(0, 120), realRequest],
          );
          await promoteIntakeQuestion(db, claimed.actor);
          return true;
        });
      const finishExact = async (listing: ParsedListing, units: number[], chosen = false) =>
        this.state.tx(async (db) => {
          if (!(await fenced(db))) return false;
          await completeExactIntake(
            db,
            { id, actor: claimed.actor, title_text: claimed.title_text },
            {
              provider: listing.provider,
              name: listing.name,
              series: listing.series,
              year: listing.year!,
              ref: listing.ref,
              kind: listing.kind as "range" | "single" | "edition",
              ...(listing.format ? { format: listing.format } : {}),
              ...(listing.issue !== undefined ? { issue: listing.issue } : {}),
              ...(listing.issueFrom !== undefined ? { issueFrom: listing.issueFrom } : {}),
              ...(listing.issueTo !== undefined ? { issueTo: listing.issueTo } : {}),
            },
            units,
            { queueMessage: true, leaseToken: token, ...(chosen ? { chosen: true } : {}) },
          );
          return true;
        });
      let observer: { discovery?: Discovery } = {};
      const providerRequested = () =>
        !!search ||
        (observer.discovery?.providerRequestCount({ comicIntake: claimed.id }) ?? 0) > 0;
      let realRequest = !!search;
      try {
        if (claimed.expired) {
          await finishExpired();
          return 1;
        }
        observer = {};
        const lookedUp: { hits: IntakeHit[]; complete: boolean; budget?: string } = search
          ? { hits: await search(claimed.id, claimed.title_text), complete: true }
          : await lookupComicHits(
              this.state,
              claimed.id,
              claimed.title_text,
              claimed.scope,
              observer,
            );
        realRequest = providerRequested();
        const result = classifyIntake(lookedUp.hits, claimed.title_text, claimed.scope, {
          complete: lookedUp.complete,
        });
        const budgetCode =
          lookedUp.budget === "BUDGET" || lookedUp.budget === "BUDGET_SHARE"
            ? lookedUp.budget
            : undefined;
        if (result.kind === "exact") {
          await finishExact(result.listing, result.units, result.chosen === true);
          return 1;
        }
        if (result.kind === "unsure") {
          const requestedYear =
            typeof claimed.scope.year === "number" ? claimed.scope.year : undefined;
          if (
            budgetCode &&
            requestedYear !== undefined &&
            !result.choices.some((choice) => choice.year === requestedYear)
          ) {
            await finishBudget(budgetCode);
            return 1;
          }
          await finishUnsure(result.choices, result.reason);
          return 1;
        }
        if (budgetCode) {
          await finishBudget(budgetCode);
          return 1;
        }
        await finishNone();
        return 1;
      } catch (e) {
        if (claimed.expired) {
          await finishExpired();
          return 1;
        }
        realRequest = providerRequested();
        const code =
          e instanceof Error && /^[A-Z_]{3,40}$/.test(e.message) ? e.message : "PROVIDER_HTTP";
        if (code === "BUDGET" || code === "BUDGET_SHARE") {
          await finishBudget(code);
          return 1;
        }
        const effectiveAttempts = realRequest ? claimed.attempts : Math.max(0, claimed.attempts - 1);
        const backoff = retryDelay(effectiveAttempts);
        await this.state.tx(async (db) => {
          if (!(await fenced(db))) return;
          await db.query(
            "update comic_intakes set state='pending',lease_token=null,lease_until=null,last_error=$3,attempts=case when $4::boolean then attempts else greatest(0,attempts-1) end,next_attempt=now()+$5*interval '1 second',updated=now() where id=$1 and state='running' and lease_token=$2",
            [id, token, code, realRequest, backoff],
          );
        });
        return 1;
      }
    };
    let n = 0;
    for (const row of due.rows.slice(0, 5)) {
      if (await process(row)) n++;
    }
    return n;
  }
}
