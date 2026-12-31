import { readFileSync } from "node:fs";
import { z } from "zod";
import { normalize, type Title } from "./catalog";
import { normalizeListing, stripLeadingTags, wrongLanguage } from "./book-feed-match";

// Reusable ingestion for sourced, versioned verified edition mappings. The
// catalog file is generic data: no title-specific conditionals live in code.
export const VERIFIED_EDITIONS_PATH = "data/verified-editions.json";

function validDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function today() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
}

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(validDay, "INVALID_DATE");
const positive = z.number().int().positive().max(100000);
const sourceSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,80}$/),
    role: z.enum(["publisher", "chapter-list", "collected-edition"]),
    publisher: z.string().trim().min(1).max(120),
    url: z.string().url().max(400),
    checked: date,
    note: z.string().trim().max(300).optional(),
  })
  .strict();
const editionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,90}$/),
    format: z.enum(["issue", "chapter", "volume", "variant", "annual", "collection"]),
    language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
    quality: z.number().int().min(0).max(100),
    start: positive,
    end: positive,
    released: date,
    volume: positive.optional(),
    collection: z.enum(["tpb", "omnibus", "compendium", "hardcover", "collection"]).optional(),
  })
  .strict()
  .refine(
    (edition) =>
      (edition.format !== "volume" || edition.volume !== undefined) &&
      edition.end >= edition.start &&
      edition.end - edition.start <= 500 &&
      (edition.format === "volume" ||
        edition.format === "collection" ||
        edition.start === edition.end),
  );
const seriesSchema = z
  .object({
    title: z.string().min(1).max(120),
    name: z.string().trim().min(1).max(200),
    year: z.number().int().min(1800).max(2100),
    kind: z.enum(["manga", "comic"]),
    provenance: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{1,80}$/)).min(2).max(20),
    checked: date,
    editions: z.array(editionSchema).min(1).max(1000),
  })
  .strict();
const catalogSchema = z
  .object({
    version: z.literal(1),
    updated: date,
    sources: z.array(sourceSchema).min(1).max(50),
    series: z.array(seriesSchema).min(1).max(500),
  })
  .strict();

export type VerifiedEditionCatalog = z.infer<typeof catalogSchema>;
export type VerifiedEditionSeries = z.infer<typeof seriesSchema>;
export type VerifiedEditionSource = z.infer<typeof sourceSchema>;
export type VerifiedEditionInput = z.infer<typeof editionSchema>;
export type ComicCollectionKind = NonNullable<VerifiedEditionInput["collection"]>;
export type ParsedComicCollectionRelease = {
  kind?: ComicCollectionKind;
  volume?: number;
  issues?: number[];
};

export function validateVerifiedEditionCatalog(
  input: unknown,
  options: { day?: string } = {},
): VerifiedEditionCatalog {
  const day = options.day && validDay(options.day) ? options.day : today();
  const catalog = catalogSchema.parse(input);
  if (catalog.updated > day) throw Error("CATALOG_DATE");
  const sources = new Map<string, VerifiedEditionSource>();
  for (const source of catalog.sources) {
    if (sources.has(source.id)) throw Error("SOURCE_DUPLICATE");
    if (source.checked > day) throw Error("SOURCE_DATE");
    let url: URL;
    try {
      url = new URL(source.url);
    } catch {
      throw Error("SOURCE_PROVENANCE");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !url.hostname ||
      url.hash
    )
      throw Error("SOURCE_PROVENANCE");
    sources.set(source.id, source);
  }
  const seriesIds = new Set<string>();
  for (const series of catalog.series) {
    if (seriesIds.has(series.title)) throw Error("SERIES_DUPLICATE");
    seriesIds.add(series.title);
    if (series.checked > day) throw Error("SERIES_DATE");
    if (new Set(series.provenance).size !== series.provenance.length)
      throw Error("SOURCE_PROVENANCE");
    const origin = new Set<string>();
    for (const id of series.provenance) {
      const source = sources.get(id);
      if (!source) throw Error("SOURCE_PROVENANCE");
      origin.add(source.role);
    }
    if (
      !origin.has("publisher") ||
      (!origin.has("chapter-list") && !origin.has("collected-edition"))
    )
      throw Error("SOURCE_PROVENANCE");
    const ids = new Set<string>();
    const volumes = new Set<number>();
    const ranges: [number, number][] = [];
    for (const edition of series.editions) {
      if (ids.has(edition.id)) throw Error("EDITION_DUPLICATE");
      ids.add(edition.id);
      if (edition.released > day) throw Error("EDITION_DATE");
      if (series.name.length > 200 || !series.name.trim()) throw Error("EDITION_IDENTITY");
      if (series.kind === "comic" && edition.format === "collection" && !edition.collection)
        throw Error("EDITION_IDENTITY");
      if (edition.format === "volume") {
        const volume = edition.volume as number;
        if (volumes.has(volume)) throw Error("EDITION_CONFLICT");
        volumes.add(volume);
      }
      // Comic collection editions may overlap issue or other collected
      // editions; their exact contents still come from their own start/end.
      if (!(series.kind === "comic" && edition.format === "collection")) {
        for (const [start, end] of ranges) {
          if (edition.start <= end && start <= edition.end) throw Error("EDITION_CONFLICT");
        }
        ranges.push([edition.start, edition.end]);
      }
    }
  }
  return catalog;
}

let cached: VerifiedEditionCatalog | undefined;

export function loadVerifiedEditionCatalogSync(
  path = VERIFIED_EDITIONS_PATH,
): VerifiedEditionCatalog {
  if (path === VERIFIED_EDITIONS_PATH && cached) return cached;
  const text = readFileSync(path, "utf8");
  if (text.length > 2 ** 20) throw Error("CATALOG_TOO_LARGE");
  const catalog = validateVerifiedEditionCatalog(JSON.parse(text.replace(/^\uFEFF/, "")));
  if (path === VERIFIED_EDITIONS_PATH) cached = catalog;
  return catalog;
}

export async function loadVerifiedEditionCatalog(
  path = VERIFIED_EDITIONS_PATH,
): Promise<VerifiedEditionCatalog> {
  return loadVerifiedEditionCatalogSync(path);
}

export function verifiedCatalogIdentity(
  series: VerifiedEditionSeries,
  title: Pick<Title, "id" | "name" | "year" | "kind">,
) {
  return (
    title.id === series.title &&
    title.kind === series.kind &&
    title.year === series.year &&
    normalize(title.name) === normalize(series.name)
  );
}

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export async function syncVerifiedEditions(
  db: Db,
  title: Title,
  input?: unknown,
  options: { day?: string } = {},
) {
  if (title.kind !== "manga" && title.kind !== "comic")
    return { series: 0, editions: 0, provenance: 0 };
  const catalog = input
    ? validateVerifiedEditionCatalog(input, options)
    : await loadVerifiedEditionCatalog();
  const sources = new Map(catalog.sources.map((source) => [source.id, source]));
  let seriesCount = 0;
  let editionCount = 0;
  let provenanceCount = 0;
  for (const series of catalog.series) {
    if (series.title !== title.id) continue;
    if (!verifiedCatalogIdentity(series, title)) throw Error("EDITION_IDENTITY");
    seriesCount++;
    for (const edition of series.editions) {
      const existing = (
        await db.query(
          "select format,language,first_unit,last_unit,volume_number from editions where title=$1 and id=$2",
          [title.id, edition.id],
        )
      ).rows[0];
      if (existing) {
        if (
          existing.format !== edition.format ||
          existing.language !== edition.language ||
          Number(existing.first_unit) !== edition.start ||
          Number(existing.last_unit) !== edition.end ||
          Number(existing.volume_number ?? 0) !== Number(edition.volume ?? 0)
        )
          throw Error("EDITION_CONFLICT");
        await db.query(
          "update editions set quality=$3,released=$4 where title=$1 and id=$2",
          [title.id, edition.id, edition.quality, edition.released],
        );
      } else {
        await db.query(
          "insert into editions(title,id,format,language,quality,first_unit,last_unit,released,volume_number) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            title.id,
            edition.id,
            edition.format,
            edition.language,
            edition.quality,
            edition.start,
            edition.end,
            edition.released,
            edition.volume ?? null,
          ],
        );
      }
      editionCount++;
      for (const sourceId of series.provenance) {
        const source = sources.get(sourceId);
        if (!source) throw Error("SOURCE_PROVENANCE");
        await db.query(
          "insert into verified_edition_provenance(title,edition_id,source_id,role,publisher,url,checked,catalog_version) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(title,edition_id,source_id) do update set role=excluded.role,publisher=excluded.publisher,url=excluded.url,checked=excluded.checked,catalog_version=excluded.catalog_version,imported_at=now()",
          [
            title.id,
            edition.id,
            source.id,
            source.role,
            source.publisher,
            source.url,
            source.checked,
            catalog.version,
          ],
        );
        provenanceCount++;
      }
    }
  }
  return { series: seriesCount, editions: editionCount, provenance: provenanceCount };
}

export async function syncAllVerifiedEditions(db: Db, options: { day?: string } = {}) {
  const catalog = await loadVerifiedEditionCatalog();
  let titles = 0;
  let editions = 0;
  let provenance = 0;
  for (const series of catalog.series) {
    const title = (
      await db.query("select data from titles where id=$1", [series.title])
    ).rows[0]?.data as Title | undefined;
    if (!title) continue;
    const result = await syncVerifiedEditions(db, title, catalog, options);
    titles += result.series;
    editions += result.editions;
    provenance += result.provenance;
  }
  return { titles, editions, provenance };
}

const COLLECTION_MARKERS: readonly [ComicCollectionKind, RegExp][] = [
  ["omnibus", /\b(?:the\s+)?omnibus(?:es)?\b/i],
  ["compendium", /\b(?:the\s+)?compendiums?\b/i],
  ["tpb", /\b(?:the\s+)?(?:tpb|trade\s+paperback|trade\s+edition)\b/i],
  ["hardcover", /\b(?:the\s+)?(?:hardcover|hard\s*cover|deluxe(?:\s+edition)?|library\s+edition)\b/i],
  [
    "collection",
    /\b(?:the\s+)?(?:collected\s+(?:edition|volume|editions)|complete\s+collection|collection|graphic\s+novels?|gn)\b/i,
  ],
];
const COLLECTION_REJECT =
  /\b(?:variants?|virgin|incentive|retailer|foil|sketch|facsimile|reprints?|second\s+printing|2nd\s+printing|3rd\s+printing|4th\s+printing|colored|coloured|recolored|annuals?|specials?|one[-\s]?shots?|samples?|preview|prologues?|epilogues?|bonus|extras?|packs?|bundles?|lot)\b/i;
const VOLUME_PATTERNS: readonly RegExp[] = [
  /\b(?:vol(?:ume)?|v|book|bk|tome|part|pt)\.?\s*#?0*(\d{1,4})\s*[-~]\s*(?:vol(?:ume)?|v)?\.?\s*#?0*(\d{1,4})(?!\d)/i,
  /\b(?:vol(?:ume)?|v|book|bk|tome|part|pt)\.?\s*#?0*(\d{1,4})(?!\d)/i,
  /\btpb\s*#?0*(\d{1,4})(?!\d)/i,
];

const MAX_LISTED_ISSUES = 500;
const ISSUE_CLAUSE =
  /\bcollect(?:s|ing)?\s+(?:issues?\s*)?((?:#\s*)?\d{1,4}(?:\s*[-~]\s*(?:#\s*)?\d{1,4})?(?:\s*(?:,|&|\+|\band\b)\s*(?:#\s*)?\d{1,4}(?:\s*[-~]\s*(?:#\s*)?\d{1,4})?)*)/gi;
const ISSUE_RANGE = /#\s*0*(\d{1,4})\s*[-~]\s*#?\s*0*(\d{1,4})(?!\d)/g;

function addIssueRange(units: Set<number>, rawFirst: string, rawLast?: string) {
  const first = Number(rawFirst);
  const last = rawLast === undefined ? first : Number(rawLast);
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 0 ||
    last < first ||
    last > 99999 ||
    last - first > MAX_LISTED_ISSUES
  )
    return false;
  for (let unit = first; unit <= last; unit++) {
    units.add(unit);
    if (units.size > MAX_LISTED_ISSUES) return false;
  }
  return true;
}

// Parse issue numbers explicitly stated by a GetComics listing: "collects #1-5",
// "collects issues #1, #3-5", or a standalone range like "#1-5". Returns
// undefined when no explicit list is present or the list is unsafe.
function listedIssues(rest: string): number[] | undefined {
  const units = new Set<number>();
  let invalid = false;
  for (const match of rest.matchAll(new RegExp(ISSUE_CLAUSE.source, "gi"))) {
    const segment = match[1] ?? "";
    for (const token of segment.matchAll(/(?:#\s*)?0*(\d{1,4})(?:\s*[-~]\s*(?:#\s*)?0*(\d{1,4}))?/g)) {
      if (!addIssueRange(units, token[1] as string, token[2])) invalid = true;
    }
  }
  for (const match of rest.matchAll(new RegExp(ISSUE_RANGE.source, "g"))) {
    if (!addIssueRange(units, match[1] as string, match[2])) invalid = true;
  }
  if (invalid || !units.size) return undefined;
  return [...units].sort((a, b) => a - b);
}

function stripListedIssues(text: string) {
  return text
    .replace(new RegExp(ISSUE_CLAUSE.source, "gi"), " ")
    .replace(new RegExp(ISSUE_RANGE.source, "g"), " ");
}

// Remove only tokens that are explicitly part of a collection release identity
// (marker, volume, year, neutral media tag). Anything else is an unverified
// edition/run claim and must not be silently accepted.
function collectionResidual(text: string) {
  let value = stripListedIssues(text);
  for (const pattern of VOLUME_PATTERNS) {
    value = value.replace(new RegExp(pattern.source, "gi"), " ");
  }
  for (const [, pattern] of COLLECTION_MARKERS) {
    value = value.replace(new RegExp(pattern.source, "gi"), " ");
  }
  value = value
    .replace(/\bfan[-\s]?made\b/gi, " ")
    .replace(/\(\s*\)/g, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ")
    .replace(/\b(?:digital|scan|scanned|cbz|cbr|zip|rar|7z)\b/gi, " ")
    .replace(/(?:\s*\([^()\s]+\))+\s*$/g, " ");
  return value.replace(/[^\p{L}\p{N}]+/gu, "");
}

function collectionBoundary(rest: string) {
  let index = rest.length;
  for (const [, pattern] of COLLECTION_MARKERS) {
    const match = new RegExp(pattern.source, "i").exec(rest);
    if (match?.index !== undefined) index = Math.min(index, match.index);
  }
  for (const pattern of VOLUME_PATTERNS) {
    const match = new RegExp(pattern.source, "i").exec(rest);
    if (match?.index !== undefined) index = Math.min(index, match.index);
  }
  return index;
}

// A collected edition is only a candidate when its exact series identity is
// explicit and any edition marker is unambiguous. Issue numbers explicitly
// listed by GetComics ("collects #1-5", "#0-4") are returned as `issues` and
// trusted as that listing's contents when they cover the requested run. A
// TPB/GN/unique collected release may omit the volume marker only when the
// verified catalog resolves it uniquely (see verifiedComicCollection).
export function parseComicCollectionRelease(
  title: Pick<Title, "name" | "year" | "kind" | "aliases">,
  raw: string,
): ParsedComicCollectionRelease | undefined {
  if (title.kind !== "comic" || typeof raw !== "string") return;
  const cleaned = stripLeadingTags(raw)
    .replace(/\.(?:cbz|cbr|zip|rar|7z)$/i, "")
    .trim();
  if (!cleaned || cleaned.length > 600 || wrongLanguage(cleaned, title)) return;
  const tokens = normalizeListing(cleaned)
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return;
  const aliases = [title.name, ...(Array.isArray(title.aliases) ? title.aliases : [])]
    .filter((value): value is string => typeof value === "string")
    .map((value) => normalize(value))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  let restTokens: string[] | undefined;
  let matchedAlias = "";
  for (const alias of aliases) {
    let joined = "";
    for (let index = 0; index < tokens.length; index++) {
      joined += normalize(tokens[index]);
      if (joined.length > alias.length) break;
      if (joined === alias) {
        restTokens = tokens.slice(index + 1);
        matchedAlias = alias;
        break;
      }
    }
    if (restTokens) break;
  }
  if (!restTokens) return;
  if (!restTokens.length) {
    // An alias can itself end with the title's release year (for example
    // "Superman by Grant Morrison Omnibus (2021)"). When a listing is exactly
    // that alias, the year was consumed as part of the identity; keep it as the
    // explicit listing year so the markerless single-work checks still apply.
    const years = [...matchedAlias.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].map((match) =>
      Number(match[1]),
    );
    if (years.length !== 1 || years[0] !== title.year) return;
    restTokens = [String(years[0])];
  }
  // A single trailing "Comics" heading is accepted only when the listing
  // states an explicit issue range and the series year, matching the strict
  // rule used for individual issue headings.
  if (/^comics$/i.test(restTokens[0] ?? "")) {
    const remainder = restTokens.slice(1).join(" ");
    const years = [...remainder.matchAll(/\b((?:19|20)\d{2})\b/g)].map((match) =>
      Number(match[1]),
    );
    const range = /#\s*0*(\d{1,4})\s*[-~]\s*#?\s*0*(\d{1,4})(?!\d)/.test(remainder);
    if (range && years.includes(title.year)) restTokens = restTokens.slice(1);
  }
  // "Deluxe #1-193" is a different series heading, not a hardcover marker.
  if (/^deluxe$/i.test(restTokens[0] ?? "") && /^#?\d/.test(restTokens[1] ?? "")) return;
  const rest = restTokens.join(" ");
  // A one-shot graphic novel is a single collected work; "one-shot" alone
  // remains rejected so an individual one-shot issue cannot pose as a collection.
  const graphicNovel = /\b(?:gn|graphic\s+novels?)\b/i.test(rest);
  const scan = graphicNovel ? rest.replace(/\bone[-\s]?shots?\b/gi, " ") : rest;
  if (COLLECTION_REJECT.test(scan)) return;
  const kinds: ComicCollectionKind[] = [];
  for (const [kind, pattern] of COLLECTION_MARKERS) if (pattern.test(scan)) kinds.push(kind);
  if (kinds.length > 1) return;
  const volumes = new Set<number>();
  for (let index = 0; index < VOLUME_PATTERNS.length; index++) {
    const pattern = VOLUME_PATTERNS[index] as RegExp;
    for (const match of scan.matchAll(new RegExp(pattern.source, "gi"))) {
      if (index === 0) {
        volumes.add(Number(match[1]));
        volumes.add(Number(match[2]));
      } else {
        const value = Number(match[1]);
        if (!Number.isSafeInteger(value) || value < 1 || value > 100000) return;
        volumes.add(value);
      }
    }
  }
  if (volumes.size > 1) return;
  const issues = listedIssues(scan);
  const issueTextPresent = stripListedIssues(scan) !== scan;
  if (issueTextPresent && !issues) return;
  // A single bare "#1" stays an individual issue listing, not a collection.
  if (issues && issues.length === 1 && !/\bcollect(?:s|ing)?\b/i.test(scan)) {
    const hasRange =
      new RegExp(ISSUE_RANGE.source, "g").test(scan) &&
      [...scan.matchAll(new RegExp(ISSUE_RANGE.source, "g"))].length > 0;
    if (!hasRange) return;
  }
  const kind = kinds[0];
  const volume = volumes.size === 1 ? [...volumes][0] : undefined;
  const boundary = collectionBoundary(scan);
  if (kind === undefined && volume === undefined) {
    // Markerless listing: explicit issue numbers or an explicit year with no
    // extra edition/run words. The catalog must resolve a missing volume.
    if (!issues?.length && !/\b(?:19|20)\d{2}\b/.test(scan)) return;
    if (collectionResidual(scan) !== "") return;
  } else {
    if (collectionResidual(scan.slice(0, boundary)) !== "") return;
    if (volume === undefined && collectionResidual(scan) !== "") return;
  }
  return {
    ...(kind ? { kind } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(issues?.length ? { issues } : {}),
  };
}

export type VerifiedComicCollection = {
  series: VerifiedEditionSeries;
  edition: VerifiedEditionInput;
  units: number[];
};

// Exact verified collection contents for a comic series. Multiple matching
// verified editions are ambiguous and never guessed. A missing volume marker
// is resolved only when the catalog has exactly one matching verified edition
// (or, for a markerless listing, exactly one collection edition for the series).
export function verifiedComicCollection(
  catalog: VerifiedEditionCatalog,
  title: Pick<Title, "id" | "name" | "year" | "kind">,
  parsed: ParsedComicCollectionRelease,
  day = today(),
): VerifiedComicCollection | undefined {
  if (title.kind !== "comic") return;
  const matches: { series: VerifiedEditionSeries; edition: VerifiedEditionInput }[] = [];
  for (const series of catalog.series) {
    if (series.kind !== "comic" || !verifiedCatalogIdentity(series, title)) continue;
    const usable = series.editions.filter((edition) => {
      if (edition.format !== "collection" || !edition.collection) return false;
      if (!/^en(?:-|$)/i.test(edition.language)) return false;
      if (edition.released > day) return false;
      if (
        !Number.isSafeInteger(edition.quality) ||
        edition.quality < 0 ||
        edition.quality > 100 ||
        !Number.isSafeInteger(edition.start) ||
        !Number.isSafeInteger(edition.end) ||
        edition.start < 1 ||
        edition.end < edition.start ||
        edition.end - edition.start > 500
      )
        return false;
      return true;
    });
    if (parsed.kind !== undefined) {
      const kindMatches = usable.filter((edition) => edition.collection === parsed.kind);
      if (parsed.volume !== undefined) {
        for (const edition of kindMatches) {
          if (edition.volume === parsed.volume) matches.push({ series, edition });
        }
      } else if (kindMatches.length === 1) {
        matches.push({ series, edition: kindMatches[0] as VerifiedEditionInput });
      }
    } else if (parsed.volume !== undefined) {
      const volumeMatches = usable.filter((edition) => edition.volume === parsed.volume);
      if (volumeMatches.length === 1)
        matches.push({ series, edition: volumeMatches[0] as VerifiedEditionInput });
    } else if (usable.length === 1) {
      matches.push({ series, edition: usable[0] as VerifiedEditionInput });
    }
  }
  if (matches.length !== 1) return;
  const { series, edition } = matches[0] as {
    series: VerifiedEditionSeries;
    edition: VerifiedEditionInput;
  };
  if (!Number.isSafeInteger(edition.volume) || (edition.volume as number) < 1) return;
  const units = Array.from(
    { length: edition.end - edition.start + 1 },
    (_, index) => edition.start + index,
  );
  return { series, edition, units };
}
