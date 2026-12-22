import { readFileSync } from "node:fs";
import { z } from "zod";
import { normalize, type Title } from "./catalog";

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
    role: z.enum(["publisher", "chapter-list"]),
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
    kind: z.literal("manga"),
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
    if (!origin.has("publisher") || !origin.has("chapter-list"))
      throw Error("SOURCE_PROVENANCE");
    const ids = new Set<string>();
    const volumes = new Set<number>();
    const ranges: [number, number][] = [];
    for (const edition of series.editions) {
      if (ids.has(edition.id)) throw Error("EDITION_DUPLICATE");
      ids.add(edition.id);
      if (edition.released > day) throw Error("EDITION_DATE");
      if (series.name.length > 200 || !series.name.trim()) throw Error("EDITION_IDENTITY");
      if (edition.format === "volume") {
        const volume = edition.volume as number;
        if (volumes.has(volume)) throw Error("EDITION_CONFLICT");
        volumes.add(volume);
      }
      for (const [start, end] of ranges) {
        if (edition.start <= end && start <= edition.end) throw Error("EDITION_CONFLICT");
      }
      ranges.push([edition.start, edition.end]);
    }
  }
  return catalog;
}

let cached: VerifiedEditionCatalog | undefined;

export async function loadVerifiedEditionCatalog(
  path = VERIFIED_EDITIONS_PATH,
): Promise<VerifiedEditionCatalog> {
  if (path === VERIFIED_EDITIONS_PATH && cached) return cached;
  const text = readFileSync(path, "utf8");
  if (text.length > 2 ** 20) throw Error("CATALOG_TOO_LARGE");
  const catalog = validateVerifiedEditionCatalog(JSON.parse(text.replace(/^\uFEFF/, "")));
  if (path === VERIFIED_EDITIONS_PATH) cached = catalog;
  return catalog;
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
  if (title.kind !== "manga") return { series: 0, editions: 0, provenance: 0 };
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
