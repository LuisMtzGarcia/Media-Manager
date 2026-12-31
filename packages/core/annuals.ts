import type { PoolClient } from "pg";
import { normalize, type Title, titleBookStatus } from "./catalog";
import type { State } from "./state";

// Annuals are linked records, never renumbered main issues. Placement is only
// derived from explicit anchors (after_issue / before_issue); a release date is
// stored as a suggestion but never used to infer reading order.

export type AnnualState = "active" | "cancelled" | "stopped";
export type AnnualRecord = {
  id: string;
  parentTitle: string;
  annualNumber: number;
  year: number;
  afterIssue: number | null;
  beforeIssue: number | null;
  required: boolean;
  orderRank: number | null;
  sortKey: number | null;
  state: AnnualState;
  releaseDate: string | null;
  editionId: string | null;
  fileHash: string | null;
  fileName: string | null;
  komgaBookId: string | null;
  komgaNumberSortLocked: boolean;
  source: string;
  provenance: Record<string, unknown>;
};

export type AnnualAnchor = {
  afterIssue?: number | null;
  beforeIssue?: number | null;
};

export type CreateAnnualInput = AnnualAnchor & {
  id: string;
  parentTitle: string;
  annualNumber: number;
  year: number;
  // Optional caller claim (for example a candidate file's series label).
  // Mismatches are rejected instead of attaching an annual to the wrong run.
  seriesName?: string;
  required?: boolean;
  orderRank?: number | null;
  state?: AnnualState;
  releaseDate?: string | null;
  editionId?: string | null;
  fileHash?: string | null;
  fileName?: string | null;
  source: string;
  provenance?: Record<string, unknown>;
};

export type ResolvedSlot = {
  kind: "issue" | "annual";
  id: string;
  unit: number | null;
  annualNumber?: number;
  year?: number;
  required?: boolean;
  sortKey: number;
  afterIssue?: number | null;
  beforeIssue?: number | null;
  orderRank?: number | null;
};

export type SeriesOrderInput = {
  parentTitle?: string;
  seriesName?: string;
  seriesYear?: number;
  issues: Array<number | { unit: number }>;
  annuals: AnnualRecord[];
};

export type ResolvedSeriesOrder = {
  slots: ResolvedSlot[];
  issues: ResolvedSlot[];
  annuals: ResolvedSlot[];
  unplaced: AnnualRecord[];
  hidden: AnnualRecord[];
  excluded: AnnualRecord[];
};

export type AnnualRequestScope = "complete" | "range" | "single" | "annuals" | "display";

export type AnnualRequestPlan = {
  parentTitle: string;
  stopped: boolean;
  complete: boolean;
  issueUnits: number[];
  annuals: AnnualRecord[];
  optional: AnnualRecord[];
  omitted: AnnualRecord[];
  unplaced: AnnualRecord[];
  hidden: AnnualRecord[];
  excluded: AnnualRecord[];
};

export type AnnualKomgaMetadataPatch = {
  title?: string;
  numberSort?: number;
  numberSortLock?: boolean;
};

export type AnnualKomgaReadList = {
  id: string;
  name: string;
  ordered?: boolean;
  bookIds?: string[];
};

export type AnnualKomgaSyncClient = {
  libraryId(collection: string): Promise<string>;
  resolveBookIds(collection: string, filenames: string[]): Promise<Map<string, string>>;
  updateBookMetadata(bookId: string, patch: AnnualKomgaMetadataPatch): Promise<void>;
  listReadLists(libraryId: string): Promise<AnnualKomgaReadList[]>;
  createReadList(input: {
    name: string;
    ordered: boolean;
    bookIds: string[];
  }): Promise<{ id: string }>;
  updateReadList(
    id: string,
    input: { ordered: boolean; bookIds: string[] },
  ): Promise<void>;
};

export type AnnualSyncResult = {
  skipped: boolean;
  collection?: string;
  metadataPatched: string[];
  metadataSkipped: string[];
  readList?: {
    id: string;
    name: string;
    bookIds: string[];
    action: "created" | "updated" | "unchanged" | "conflict";
  };
};

type Db = Pick<PoolClient, "query">;
type Row = Record<string, unknown>;

const ANNUAL_ID = /^[A-Za-z0-9._-]{1,120}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HASH = /^[a-f0-9]{64}$/;
const STATES = new Set<AnnualState>(["active", "cancelled", "stopped"]);
const MIN_YEAR = 1800;
const MAX_YEAR = 2100;
const MAX_ANNUAL = 100000;
const MAX_SORT = 1_000_000;
const ADVISORY_NAMESPACE = "book_annuals:";

function positiveInt(value: unknown, max = MAX_ANNUAL): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function validDay(value: string) {
  if (!DAY.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function roundSort(value: number) {
  return Math.round(value * 1e6) / 1e6;
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim();
  return cleaned && cleaned.length <= max ? cleaned : undefined;
}

function fileNameKey(value: string) {
  return value.trim().toLowerCase();
}

function anchorGap(afterIssue: number | null, beforeIssue: number | null): number | null {
  if (afterIssue === null && beforeIssue === null) return null;
  if (afterIssue !== null) {
    if (!positiveInt(afterIssue)) throw Error("ANNUAL_ANCHOR_INVALID");
    if (beforeIssue !== null) {
      if (!positiveInt(beforeIssue) || beforeIssue !== afterIssue + 1)
        throw Error("ANNUAL_ANCHOR_CONFLICT");
    }
    return afterIssue;
  }
  if (!positiveInt(beforeIssue)) throw Error("ANNUAL_ANCHOR_INVALID");
  return (beforeIssue as number) - 1;
}

export function normalizeAnnualAnchor(anchor: AnnualAnchor): {
  afterIssue: number | null;
  beforeIssue: number | null;
  gap: number | null;
} {
  const afterIssue = anchor.afterIssue ?? null;
  const beforeIssue = anchor.beforeIssue ?? null;
  if (afterIssue === null && beforeIssue === null) {
    return { afterIssue: null, beforeIssue: null, gap: null };
  }
  const gap = anchorGap(afterIssue, beforeIssue);
  return { afterIssue, beforeIssue, gap };
}

export function validateAnnualAnchor(anchor: AnnualAnchor) {
  if ((anchor.afterIssue ?? null) === null && (anchor.beforeIssue ?? null) === null)
    throw Error("ANNUAL_ANCHOR_REQUIRED");
  return normalizeAnnualAnchor(anchor);
}

// Validates a candidate's identity against the linked parent series before it
// can create an annual record. A date never substitutes for an anchor.
export function validateAnnualCandidate(
  parent: Pick<Title, "name" | "year"> & { aliases?: string[] },
  candidate: { series?: string; year?: number; annualNumber?: number },
) {
  if (
    candidate.series !== undefined &&
    normalize(candidate.series) !== normalize(parent.name) &&
    !(parent.aliases ?? []).some((alias) => normalize(alias) === normalize(candidate.series as string))
  )
    throw Error("ANNUAL_WRONG_SERIES");
  if (
    candidate.annualNumber !== undefined &&
    (!positiveInt(candidate.annualNumber) || candidate.annualNumber > MAX_ANNUAL)
  )
    throw Error("ANNUAL_WRONG_ANNUAL");
  if (candidate.year !== undefined) {
    if (
      !Number.isSafeInteger(candidate.year) ||
      candidate.year < MIN_YEAR ||
      candidate.year > MAX_YEAR ||
      candidate.year < parent.year
    )
      throw Error("ANNUAL_WRONG_YEAR");
  }
}

function mapRow(row: Row): AnnualRecord {
  const provenance =
    row.provenance && typeof row.provenance === "object" && !Array.isArray(row.provenance)
      ? (row.provenance as Record<string, unknown>)
      : {};
  return {
    id: String(row.annual_id),
    parentTitle: String(row.parent_title),
    annualNumber: Number(row.annual_number),
    year: Number(row.year),
    afterIssue:
      row.after_issue === null || row.after_issue === undefined ? null : Number(row.after_issue),
    beforeIssue:
      row.before_issue === null || row.before_issue === undefined ? null : Number(row.before_issue),
    required: row.required === true,
    orderRank:
      row.order_rank === null || row.order_rank === undefined ? null : Number(row.order_rank),
    sortKey: row.sort_key === null || row.sort_key === undefined ? null : Number(row.sort_key),
    state: String(row.state) as AnnualState,
    releaseDate:
      row.release_date === null || row.release_date === undefined
        ? null
        : String(row.release_date).slice(0, 10),
    editionId: row.edition_id === null || row.edition_id === undefined ? null : String(row.edition_id),
    fileHash: row.hash === null || row.hash === undefined ? null : String(row.hash),
    fileName: row.filename === null || row.filename === undefined ? null : String(row.filename),
    komgaBookId:
      row.komga_book_id === null || row.komga_book_id === undefined
        ? null
        : String(row.komga_book_id),
    komgaNumberSortLocked: row.komga_number_sort_locked === true,
    source: String(row.source),
    provenance,
  };
}

const SELECT_ANNUAL =
  "select annual_id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,sort_key::float8 as sort_key,state,to_char(release_date,'YYYY-MM-DD') as release_date,edition_id,hash,filename,komga_book_id,komga_number_sort_locked,source,provenance from book_annuals";

async function readAnnual(db: Db, id: string): Promise<AnnualRecord | undefined> {
  const row = (await db.query(SELECT_ANNUAL + " where annual_id=$1", [id])).rows[0] as
    | Row
    | undefined;
  return row ? mapRow(row) : undefined;
}

async function seriesAnnuals(db: Db, parentTitle: string, lock = false): Promise<AnnualRecord[]> {
  const rows = (
    await db.query(
      SELECT_ANNUAL + " where parent_title=$1 order by annual_id" + (lock ? " for update" : ""),
      [parentTitle],
    )
  ).rows as Row[];
  return rows.map(mapRow).sort(
    (left, right) =>
      (left.sortKey ?? Number.POSITIVE_INFINITY) -
        (right.sortKey ?? Number.POSITIVE_INFINITY) ||
      left.annualNumber - right.annualNumber ||
      left.id.localeCompare(right.id),
  );
}

// Allocates missing sort keys without ever changing an existing sibling key.
// Existing keys are validated against their explicit anchor gap; new entries
// are inserted at the midpoint between their explicit-rank neighbours.
function computeSortKeys(annuals: AnnualRecord[]) {
  const active = annuals.filter((annual) => annual.state === "active");
  const placed = active.filter((annual) => annual.afterIssue !== null || annual.beforeIssue !== null);
  const gaps = new Map<number, AnnualRecord[]>();
  for (const annual of placed) {
    const { gap } = normalizeAnnualAnchor({
      afterIssue: annual.afterIssue,
      beforeIssue: annual.beforeIssue,
    });
    if (gap === null) throw Error("ANNUAL_ANCHOR_REQUIRED");
    const group = gaps.get(gap) ?? [];
    group.push(annual);
    gaps.set(gap, group);
  }
  const keys = new Map<string, number>();
  const usedKeys = new Set<string>();
  for (const [gap, group] of [...gaps.entries()].sort((a, b) => a[0] - b[0])) {
    const assigned = new Map<string, number>();
    for (const annual of group) {
      if (annual.sortKey === null || annual.sortKey === undefined) continue;
      if (
        !Number.isFinite(annual.sortKey) ||
        annual.sortKey <= gap ||
        annual.sortKey >= gap + 1 ||
        annual.sortKey <= 0 ||
        annual.sortKey > MAX_SORT
      )
        throw Error("ANNUAL_DUPLICATE_PLACEMENT");
      const key = roundSort(annual.sortKey);
      const keyText = key.toFixed(6);
      if (usedKeys.has(keyText)) throw Error("ANNUAL_DUPLICATE_PLACEMENT");
      usedKeys.add(keyText);
      assigned.set(annual.id, key);
    }
    const missing = group.filter((annual) => !assigned.has(annual.id));
    if (group.length > 1) {
      const ranks = group.map((annual) => annual.orderRank);
      if (
        ranks.some((rank) => rank === null || !positiveInt(rank)) ||
        new Set(ranks).size !== ranks.length
      )
        throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
    }
    const orderedMissing = [...missing].sort(
      (left, right) =>
        (left.orderRank ?? 0) - (right.orderRank ?? 0) || left.id.localeCompare(right.id),
    );
    for (const annual of orderedMissing) {
      if (group.length === 1) {
        const key = roundSort(gap + 0.5);
        if (key <= 0 || key > MAX_SORT || usedKeys.has(key.toFixed(6)))
          throw Error("ANNUAL_DUPLICATE_PLACEMENT");
        assigned.set(annual.id, key);
        usedKeys.add(key.toFixed(6));
        continue;
      }
      const rank = annual.orderRank as number;
      let lower = gap;
      let upper = gap + 1;
      for (const other of group) {
        if (other.id === annual.id) continue;
        const otherKey = assigned.get(other.id);
        if (otherKey === undefined) continue;
        const otherRank = other.orderRank as number;
        if (otherRank < rank) lower = Math.max(lower, otherKey);
        else upper = Math.min(upper, otherKey);
      }
      const key = roundSort((lower + upper) / 2);
      if (
        !Number.isFinite(key) ||
        key <= lower ||
        key >= upper ||
        key <= 0 ||
        key > MAX_SORT ||
        usedKeys.has(key.toFixed(6))
      )
        throw Error("ANNUAL_ANCHOR_FULL");
      assigned.set(annual.id, key);
      usedKeys.add(key.toFixed(6));
    }
    for (const [id, key] of assigned) keys.set(id, key);
  }
  return keys;
}

async function allocateTargetKey(db: Db, parentTitle: string, targetId: string) {
  const annuals = await seriesAnnuals(db, parentTitle, true);
  const keys = computeSortKeys(annuals);
  const target = annuals.find((annual) => annual.id === targetId);
  if (!target) throw Error("ANNUAL_NOT_FOUND");
  const next = keys.get(target.id) ?? null;
  if (target.sortKey !== next)
    await db.query("update book_annuals set sort_key=$2,updated_at=now() where annual_id=$1", [
      target.id,
      next,
    ]);
}

function anchorIssuePresent(annual: AnnualRecord, issues: Set<number>) {
  if (annual.afterIssue === null && annual.beforeIssue === null) return false;
  if (annual.afterIssue !== null && !issues.has(annual.afterIssue)) return false;
  if (annual.beforeIssue !== null && !issues.has(annual.beforeIssue)) return false;
  return true;
}

export async function createAnnual(state: State, input: CreateAnnualInput): Promise<AnnualRecord> {
  const id = cleanText(input.id, 120);
  if (!id || !ANNUAL_ID.test(id)) throw Error("ANNUAL_INVALID");
  const parentTitle = cleanText(input.parentTitle, 200);
  if (!parentTitle) throw Error("ANNUAL_WRONG_SERIES");
  if (!positiveInt(input.annualNumber) || input.annualNumber > MAX_ANNUAL)
    throw Error("ANNUAL_WRONG_ANNUAL");
  if (
    typeof input.year !== "number" ||
    !Number.isSafeInteger(input.year) ||
    input.year < MIN_YEAR ||
    input.year > MAX_YEAR
  )
    throw Error("ANNUAL_WRONG_YEAR");
  const source = cleanText(input.source, 240);
  if (!source) throw Error("ANNUAL_INVALID");
  const stateName: AnnualState = input.state ?? "active";
  if (!STATES.has(stateName)) throw Error("ANNUAL_INVALID");
  if (input.required !== undefined && typeof input.required !== "boolean")
    throw Error("ANNUAL_INVALID");
  if (input.orderRank !== undefined && input.orderRank !== null && !positiveInt(input.orderRank))
    throw Error("ANNUAL_INVALID");
  if (
    input.releaseDate !== undefined &&
    input.releaseDate !== null &&
    (typeof input.releaseDate !== "string" || !validDay(input.releaseDate))
  )
    throw Error("ANNUAL_INVALID");
  if (input.fileHash !== undefined && input.fileHash !== null && !HASH.test(input.fileHash))
    throw Error("ANNUAL_INVALID");
  const editionId = cleanText(input.editionId, 120) ?? null;
  const fileName = cleanText(input.fileName, 260) ?? null;
  if (fileName && fileNameKey(fileName).length === 0) throw Error("ANNUAL_INVALID");
  let provenance: Record<string, unknown> = {};
  if (input.provenance !== undefined) {
    if (
      !input.provenance ||
      typeof input.provenance !== "object" ||
      Array.isArray(input.provenance)
    )
      throw Error("ANNUAL_INVALID");
    provenance = input.provenance;
    if (JSON.stringify(provenance).length > 8192) throw Error("ANNUAL_INVALID");
  }
  const anchor = normalizeAnnualAnchor(input);
  return state.tx(async (db) => {
    const title = (await db.query("select data from titles where id=$1", [parentTitle])).rows[0]
      ?.data as Title | undefined;
    if (!title || title.retired || !["comic", "manga"].includes(title.kind))
      throw Error("ANNUAL_WRONG_SERIES");
    validateAnnualCandidate(title, {
      ...(input.seriesName !== undefined ? { series: input.seriesName } : {}),
      year: input.year,
      annualNumber: input.annualNumber,
    });
    if (editionId) {
      const owned = await db.query("select 1 from editions where title=$1 and id=$2", [
        parentTitle,
        editionId,
      ]);
      if (!owned.rowCount) throw Error("ANNUAL_EDITION_INVALID");
    }
    // Always acquire the series advisory lock before any row lock.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      ADVISORY_NAMESPACE + parentTitle,
    ]);
    const idTaken = await db.query("select 1 from book_annuals where annual_id=$1", [id]);
    if (idTaken.rowCount) throw Error("ANNUAL_DUPLICATE");
    const existing = await seriesAnnuals(db, parentTitle, true);
    if (existing.some((annual) => annual.year === input.year && annual.annualNumber === input.annualNumber))
      throw Error("ANNUAL_DUPLICATE");
    if (input.fileHash) {
      const hashUsed = await db.query(
        "select 1 from book_annuals where hash=$1 and annual_id<>$2 union all select 1 from assets where hash=$1 limit 1",
        [input.fileHash, id],
      );
      if (hashUsed.rowCount) throw Error("ANNUAL_DUPLICATE_FILE");
    }
    if (editionId && existing.some((annual) => annual.editionId === editionId))
      throw Error("ANNUAL_DUPLICATE_FILE");
    if (fileName && existing.some((annual) => annual.fileName && fileNameKey(annual.fileName) === fileNameKey(fileName)))
      throw Error("ANNUAL_DUPLICATE_FILE");
    try {
      await db.query(
        "insert into book_annuals(annual_id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,state,release_date,edition_id,hash,filename,source,provenance) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)",
        [
          id,
          parentTitle,
          input.annualNumber,
          input.year,
          anchor.afterIssue,
          anchor.beforeIssue,
          input.required === true,
          input.orderRank ?? null,
          stateName,
          input.releaseDate ?? null,
          editionId,
          input.fileHash ?? null,
          fileName,
          source,
          JSON.stringify(provenance),
        ],
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      const constraint = (error as { constraint?: string }).constraint ?? "";
      if (code === "23505")
        throw Error(
          constraint.includes("hash") ||
            constraint.includes("filename") ||
            constraint.includes("edition")
            ? "ANNUAL_DUPLICATE_FILE"
            : "ANNUAL_DUPLICATE",
        );
      if (code === "23503") throw Error("ANNUAL_EDITION_INVALID");
      throw error;
    }
    await allocateTargetKey(db, parentTitle, id);
    const created = await readAnnual(db, id);
    if (!created) throw Error("ANNUAL_NOT_FOUND");
    return created;
  });
}

export async function placeAnnual(
  state: State,
  id: string,
  anchor: AnnualAnchor,
  options: { orderRank?: number | null } = {},
): Promise<AnnualRecord> {
  const normalized = validateAnnualAnchor(anchor);
  if (
    options.orderRank !== undefined &&
    options.orderRank !== null &&
    !positiveInt(options.orderRank)
  )
    throw Error("ANNUAL_INVALID");
  return state.tx(async (db) => {
    const found = (await db.query("select parent_title from book_annuals where annual_id=$1", [id]))
      .rows[0] as { parent_title: string } | undefined;
    if (!found) throw Error("ANNUAL_NOT_FOUND");
    // Advisory lock first, then the row lock; every writer uses this order.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      ADVISORY_NAMESPACE + found.parent_title,
    ]);
    const current = (
      await db.query(SELECT_ANNUAL + " where annual_id=$1 for update", [id])
    ).rows[0] as Row | undefined;
    if (!current) throw Error("ANNUAL_NOT_FOUND");
    const record = mapRow(current);
    const nextRank = options.orderRank === undefined ? record.orderRank : options.orderRank;
    const currentGap = normalizeAnnualAnchor({
      afterIssue: record.afterIssue,
      beforeIssue: record.beforeIssue,
    }).gap;
    const unchanged = currentGap === normalized.gap && record.orderRank === nextRank;
    if (unchanged) return record;
    if (record.fileHash !== null || record.fileName !== null || record.komgaBookId !== null)
      throw Error("ANNUAL_PLACEMENT_IMMUTABLE");
    await seriesAnnuals(db, found.parent_title, true);
    await db.query(
      "update book_annuals set after_issue=$2,before_issue=$3,order_rank=$4,sort_key=null,updated_at=now() where annual_id=$1",
      [id, normalized.afterIssue, normalized.beforeIssue, nextRank],
    );
    await allocateTargetKey(db, found.parent_title, id);
    const placed = await readAnnual(db, id);
    if (!placed) throw Error("ANNUAL_NOT_FOUND");
    return placed;
  });
}

export async function setAnnualState(
  state: State,
  id: string,
  next: AnnualState,
): Promise<AnnualRecord> {
  if (!STATES.has(next)) throw Error("ANNUAL_INVALID");
  return state.tx(async (db) => {
    const found = (await db.query("select parent_title from book_annuals where annual_id=$1", [id]))
      .rows[0] as { parent_title: string } | undefined;
    if (!found) throw Error("ANNUAL_NOT_FOUND");
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      ADVISORY_NAMESPACE + found.parent_title,
    ]);
    const current = (
      await db.query(SELECT_ANNUAL + " where annual_id=$1 for update", [id])
    ).rows[0] as Row | undefined;
    if (!current) throw Error("ANNUAL_NOT_FOUND");
    const record = mapRow(current);
    if (record.state === next) return record;
    await seriesAnnuals(db, found.parent_title, true);
    if (next === "active") {
      await db.query(
        "update book_annuals set state='active',sort_key=null,updated_at=now() where annual_id=$1",
        [id],
      );
      await allocateTargetKey(db, found.parent_title, id);
    } else {
      await db.query(
        "update book_annuals set state=$2,sort_key=null,updated_at=now() where annual_id=$1",
        [id, next],
      );
    }
    const updated = await readAnnual(db, id);
    if (!updated) throw Error("ANNUAL_NOT_FOUND");
    return updated;
  });
}

export async function setAnnualRequired(
  state: State,
  id: string,
  required: boolean,
): Promise<AnnualRecord> {
  if (typeof required !== "boolean") throw Error("ANNUAL_INVALID");
  return state.tx(async (db) => {
    const found = (await db.query("select parent_title from book_annuals where annual_id=$1", [id]))
      .rows[0] as { parent_title: string } | undefined;
    if (!found) throw Error("ANNUAL_NOT_FOUND");
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      ADVISORY_NAMESPACE + found.parent_title,
    ]);
    await db.query(
      "update book_annuals set required=$2,updated_at=now() where annual_id=$1",
      [id, required],
    );
    const updated = await readAnnual(db, id);
    if (!updated) throw Error("ANNUAL_NOT_FOUND");
    return updated;
  });
}

export async function getAnnual(state: State, id: string): Promise<AnnualRecord | undefined> {
  return readAnnual(state.pool, id);
}

export async function listAnnuals(state: State, parentTitle: string): Promise<AnnualRecord[]> {
  return seriesAnnuals(state.pool, parentTitle);
}

export function resolveSeriesReadingOrder(input: SeriesOrderInput): ResolvedSeriesOrder {
  const issueUnits = new Set<number>();
  const issues: ResolvedSlot[] = [];
  for (const raw of input.issues) {
    const unit = typeof raw === "number" ? raw : raw?.unit;
    if (!positiveInt(unit)) throw Error("INVALID_ISSUE_UNIT");
    if (issueUnits.has(unit)) throw Error("DUPLICATE_ISSUE_UNIT");
    issueUnits.add(unit);
    issues.push({ kind: "issue", id: "issue:" + unit, unit, sortKey: unit });
  }
  issues.sort((left, right) => (left.unit as number) - (right.unit as number));
  const expectedParent =
    input.parentTitle ?? (input.annuals.find((annual) => annual && typeof annual === "object")?.parentTitle);
  if (expectedParent !== undefined && !cleanText(expectedParent, 200))
    throw Error("ANNUAL_WRONG_SERIES");

  const idSeen = new Set<string>();
  const identitySeen = new Set<string>();
  const fileSeen = new Set<string>();
  const nameSeen = new Set<string>();
  const editionSeen = new Set<string>();
  const excluded: AnnualRecord[] = [];
  const unplaced: AnnualRecord[] = [];
  const hidden: AnnualRecord[] = [];
  const active: AnnualRecord[] = [];
  for (const annual of input.annuals) {
    if (!annual || typeof annual !== "object") throw Error("ANNUAL_INVALID");
    if (!annual.id || idSeen.has(annual.id)) throw Error("ANNUAL_DUPLICATE");
    idSeen.add(annual.id);
    if (!annual.parentTitle || (expectedParent !== undefined && annual.parentTitle !== expectedParent))
      throw Error("ANNUAL_WRONG_SERIES");
    if (!positiveInt(annual.annualNumber)) throw Error("ANNUAL_WRONG_ANNUAL");
    if (!Number.isSafeInteger(annual.year) || annual.year < MIN_YEAR || annual.year > MAX_YEAR)
      throw Error("ANNUAL_WRONG_YEAR");
    if (input.seriesYear !== undefined && annual.year < input.seriesYear) throw Error("ANNUAL_WRONG_YEAR");
    if (typeof annual.required !== "boolean") throw Error("ANNUAL_INVALID");
    if (annual.orderRank !== null && annual.orderRank !== undefined && !positiveInt(annual.orderRank))
      throw Error("ANNUAL_INVALID");
    if (annual.sortKey !== null && annual.sortKey !== undefined) {
      if (!Number.isFinite(annual.sortKey) || annual.sortKey <= 0 || annual.sortKey > MAX_SORT)
        throw Error("ANNUAL_INVALID");
    }
    const identity = `${annual.year}:${annual.annualNumber}`;
    if (identitySeen.has(identity)) throw Error("ANNUAL_DUPLICATE");
    identitySeen.add(identity);
    if (annual.fileHash) {
      if (!HASH.test(annual.fileHash)) throw Error("ANNUAL_INVALID");
      if (fileSeen.has(annual.fileHash)) throw Error("ANNUAL_DUPLICATE_FILE");
      fileSeen.add(annual.fileHash);
    }
    if (annual.fileName !== null && annual.fileName !== undefined) {
      const cleaned = cleanText(annual.fileName, 260);
      if (!cleaned) throw Error("ANNUAL_INVALID");
      const key = fileNameKey(cleaned);
      if (nameSeen.has(key)) throw Error("ANNUAL_DUPLICATE_FILE");
      nameSeen.add(key);
    }
    if (annual.editionId) {
      if (editionSeen.has(annual.editionId)) throw Error("ANNUAL_DUPLICATE_FILE");
      editionSeen.add(annual.editionId);
    }
    if (!STATES.has(annual.state)) throw Error("ANNUAL_INVALID");
    if (annual.state !== "active") {
      excluded.push(annual);
      continue;
    }
    const gap = anchorGap(annual.afterIssue ?? null, annual.beforeIssue ?? null);
    if (gap === null) {
      unplaced.push(annual);
      continue;
    }
    if (!anchorIssuePresent(annual, issueUnits)) {
      hidden.push(annual);
      continue;
    }
    active.push(annual);
  }
  const keys = computeSortKeys(active);
  const annuals: ResolvedSlot[] = active
    .map((annual): ResolvedSlot => {
      const sortKey = keys.get(annual.id);
      if (sortKey === undefined) throw Error("ANNUAL_ANCHOR_REQUIRED");
      return {
        kind: "annual",
        id: annual.id,
        unit: null,
        annualNumber: annual.annualNumber,
        year: annual.year,
        required: annual.required,
        sortKey,
        afterIssue: annual.afterIssue,
        beforeIssue: annual.beforeIssue,
        orderRank: annual.orderRank,
      };
    })
    .sort((left, right) => left.sortKey - right.sortKey || left.id.localeCompare(right.id));
  const slots = [...issues, ...annuals].sort(
    (left, right) =>
      left.sortKey - right.sortKey ||
      Number(left.kind === "annual") - Number(right.kind === "annual") ||
      left.id.localeCompare(right.id),
  );
  for (let index = 1; index < slots.length; index++) {
    if (slots[index]?.sortKey === slots[index - 1]?.sortKey)
      throw Error("ANNUAL_DUPLICATE_PLACEMENT");
  }
  return { slots, issues, annuals, unplaced, hidden, excluded };
}

export type ResolvedSeriesState = ResolvedSeriesOrder & { records: AnnualRecord[] };

export async function resolveSeriesOrder(
  state: State,
  parentTitle: string,
): Promise<ResolvedSeriesState> {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle]))
    .rows[0]?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const orderRows = (
    await state.pool.query("select unit from reading_order where title=$1 order by unit", [parentTitle])
  ).rows as { unit: number }[];
  const units = orderRows.length ? orderRows.map((row) => Number(row.unit)) : (title.units ?? []);
  const annuals = await listAnnuals(state, parentTitle);
  const resolved = resolveSeriesReadingOrder({
    parentTitle,
    seriesName: title.name,
    seriesYear: title.year,
    issues: units,
    annuals,
  });
  return { ...resolved, records: annuals };
}

export function planAnnualRequests(input: {
  parentTitle?: string;
  titleStatus?: string;
  stopped?: boolean;
  complete?: boolean;
  scope?: AnnualRequestScope;
  issues?: number[];
  annuals: AnnualRecord[];
  selectedAnnualIds?: string[];
  seriesName?: string;
  seriesYear?: number;
}): AnnualRequestPlan {
  const parentTitle = input.parentTitle ?? input.annuals[0]?.parentTitle ?? "";
  const issueUnits = [...new Set(input.issues ?? [])]
    .filter((unit) => positiveInt(unit))
    .sort((a, b) => a - b);
  const cancelled =
    typeof input.titleStatus === "string" &&
    titleBookStatus({ status: input.titleStatus }) === "cancelled";
  if (input.stopped === true || cancelled) {
    return {
      parentTitle,
      stopped: true,
      complete: false,
      issueUnits: [],
      annuals: [],
      optional: [],
      omitted: [],
      unplaced: [],
      hidden: [],
      excluded: [...input.annuals],
    };
  }
  const scope = input.scope;
  const complete = input.complete === true || scope === "complete";
  const resolved = resolveSeriesReadingOrder({
    parentTitle,
    seriesName: input.seriesName,
    seriesYear: input.seriesYear,
    issues: issueUnits,
    annuals: input.annuals,
  });
  const selected = new Set(input.selectedAnnualIds ?? []);
  const recordById = new Map(input.annuals.map((annual) => [annual.id, annual]));
  const placed = resolved.annuals
    .map((slot) => ({
      record: recordById.get(slot.id) as AnnualRecord,
      sortKey: slot.sortKey,
    }))
    .sort((left, right) => left.sortKey - right.sortKey || left.record.id.localeCompare(right.record.id));
  const included: AnnualRecord[] = [];
  const optional: AnnualRecord[] = [];
  const omitted: AnnualRecord[] = [];
  const completeRun = complete && issueUnits.length > 0;
  for (const { record } of placed) {
    const explicit = selected.has(record.id);
    if (explicit || (completeRun && record.required)) included.push(record);
    else if (!record.required) optional.push(record);
    else omitted.push(record);
  }
  return {
    parentTitle,
    stopped: false,
    complete: completeRun,
    issueUnits: resolved.issues.map((slot) => slot.unit as number),
    annuals: included,
    optional,
    omitted,
    unplaced: resolved.unplaced,
    hidden: resolved.hidden,
    excluded: resolved.excluded,
  };
}

export async function annualRequestPlan(
  state: State,
  parentTitle: string,
  options: {
    selectedAnnualIds?: string[];
    stopped?: boolean;
    complete?: boolean;
    scope?: AnnualRequestScope;
  } = {},
): Promise<AnnualRequestPlan> {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle]))
    .rows[0]?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const orderRows = (
    await state.pool.query("select unit from reading_order where title=$1 order by unit", [parentTitle])
  ).rows as { unit: number }[];
  const units = orderRows.length ? orderRows.map((row) => Number(row.unit)) : (title.units ?? []);
  const annuals = await listAnnuals(state, parentTitle);
  return planAnnualRequests({
    parentTitle,
    titleStatus: titleBookStatus(title),
    stopped: options.stopped === true,
    complete: options.complete === true,
    ...(options.scope ? { scope: options.scope } : {}),
    issues: units,
    annuals,
    ...(options.selectedAnnualIds ? { selectedAnnualIds: options.selectedAnnualIds } : {}),
    seriesName: title.name,
    seriesYear: title.year,
  });
}

export async function annualsOverview(
  state: State,
  parentTitle: string,
  options: {
    selectedAnnualIds?: string[];
    stopped?: boolean;
    complete?: boolean;
    scope?: AnnualRequestScope;
  } = {},
) {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle]))
    .rows[0]?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const annuals = await listAnnuals(state, parentTitle);
  const resolved = await resolveSeriesOrder(state, parentTitle);
  const plan = await annualRequestPlan(state, parentTitle, options);
  return {
    parent: { id: title.id, name: title.name, year: title.year, kind: title.kind },
    annuals,
    reading: resolved.slots,
    unplaced: resolved.unplaced,
    hidden: resolved.hidden,
    excluded: resolved.excluded,
    requestPlan: plan,
  };
}

function sameIds(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// Reconciles fractional numberSort metadata and one ordered read list for a
// parent series. Every write is idempotent; titles without annuals skip.
export async function syncAnnualReadingState(
  state: State,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  options: { collection?: string } = {},
): Promise<AnnualSyncResult> {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle]))
    .rows[0]?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const records = await listAnnuals(state, parentTitle);
  if (!records.length) return { skipped: true, metadataPatched: [], metadataSkipped: [] };
  const collection = options.collection ?? (title.kind === "manga" ? "Manga" : "Comics");
  const resolved = await resolveSeriesOrder(state, parentTitle);
  const recordById = new Map(records.map((annual) => [annual.id, annual]));
  const issueRows = (
    await state.pool.query(
      "select a.unit,a.filename from reading_order ro join assets a on a.title=ro.title and a.season=1 and a.unit=ro.unit and a.state='available' where ro.title=$1 and a.filename is not null order by a.unit",
      [parentTitle],
    )
  ).rows as { unit: number; filename: string }[];
  const expected: string[] = [];
  for (const row of issueRows) expected.push(String(row.filename));
  const availableAnnuals = new Map<string, AnnualRecord>();
  for (const slot of resolved.annuals) {
    const record = recordById.get(slot.id);
    if (!record) continue;
    if (record.fileName === null && record.komgaBookId === null) continue;
    availableAnnuals.set(record.id, record);
    if (record.fileName !== null && record.komgaBookId === null) expected.push(record.fileName);
  }
  if (availableAnnuals.size === 0)
    return { skipped: false, collection, metadataPatched: [], metadataSkipped: [] };
  const bookIds = await komga.resolveBookIds(collection, [...new Set(expected)]);
  if (expected.some((filename) => !bookIds.has(filename))) throw Error("SCAN_PENDING");
  const metadataPatched: string[] = [];
  const metadataSkipped: string[] = [];
  for (const slot of resolved.annuals) {
    const record = recordById.get(slot.id);
    if (!record || !availableAnnuals.has(record.id)) continue;
    const bookId =
      record.komgaBookId ?? (record.fileName ? bookIds.get(record.fileName) : undefined);
    if (!bookId) throw Error("SCAN_PENDING");
    if (record.komgaBookId === bookId && record.komgaNumberSortLocked) {
      metadataSkipped.push(record.id);
      continue;
    }
    const label = "Annual #" + (slot.annualNumber ?? record.annualNumber);
    await komga.updateBookMetadata(bookId, {
      title: label,
      numberSort: slot.sortKey,
      numberSortLock: true,
    });
    await state.pool.query(
      "update book_annuals set komga_book_id=$2,komga_number_sort_locked=true,last_error=null,updated_at=now() where annual_id=$1",
      [record.id, bookId],
    );
    metadataPatched.push(record.id);
  }
  const issueBookIds = new Map<number, string>();
  for (const row of issueRows) {
    const id = bookIds.get(String(row.filename));
    if (id) issueBookIds.set(Number(row.unit), id);
  }
  const orderedBookIds: string[] = [];
  let hasAnnualBook = false;
  for (const slot of resolved.slots) {
    if (slot.kind === "issue") {
      const id = issueBookIds.get(slot.unit as number);
      if (id) orderedBookIds.push(id);
      continue;
    }
    const record = recordById.get(slot.id);
    if (!record || !availableAnnuals.has(record.id)) continue;
    const id = record.komgaBookId ?? (record.fileName ? bookIds.get(record.fileName) : undefined);
    if (id) {
      orderedBookIds.push(id);
      hasAnnualBook = true;
    }
  }
  if (!hasAnnualBook) return { skipped: false, collection, metadataPatched, metadataSkipped };
  const libraryId = await komga.libraryId(collection);
  const lists = await komga.listReadLists(libraryId);
  const name = title.name + " (" + title.year + ") \u2014 Reading Order";
  const tracked = (
    await state.pool.query(
      "select komga_id,book_ids from komga_readlists where title=$1 and season=1 and name=$2",
      [parentTitle, name],
    )
  ).rows[0] as { komga_id: string | null; book_ids: unknown } | undefined;
  const remote = lists.find((list) => list.name === name);
  if (remote) {
    if (!tracked || !tracked.komga_id || tracked.komga_id !== remote.id) {
      return {
        skipped: false,
        collection,
        metadataPatched,
        metadataSkipped,
        readList: {
          id: remote.id,
          name,
          bookIds: orderedBookIds,
          action: "conflict",
        },
      };
    }
    const remoteIds = (remote.bookIds ?? []).map(String);
    if (remote.ordered === true && sameIds(remoteIds, orderedBookIds)) {
      return {
        skipped: false,
        collection,
        metadataPatched,
        metadataSkipped,
        readList: { id: remote.id, name, bookIds: orderedBookIds, action: "unchanged" },
      };
    }
    await komga.updateReadList(remote.id, { ordered: true, bookIds: orderedBookIds });
    await state.pool.query(
      "insert into komga_readlists(title,season,name,komga_id,book_ids,synced_at) values($1,1,$2,$3,$4::jsonb,now()) on conflict(title,season,name) do update set komga_id=excluded.komga_id,book_ids=excluded.book_ids,synced_at=now()",
      [parentTitle, name, remote.id, JSON.stringify(orderedBookIds)],
    );
    return {
      skipped: false,
      collection,
      metadataPatched,
      metadataSkipped,
      readList: { id: remote.id, name, bookIds: orderedBookIds, action: "updated" },
    };
  }
  const created = await komga.createReadList({ name, ordered: true, bookIds: orderedBookIds });
  await state.pool.query(
    "insert into komga_readlists(title,season,name,komga_id,book_ids,synced_at) values($1,1,$2,$3,$4::jsonb,now()) on conflict(title,season,name) do update set komga_id=excluded.komga_id,book_ids=excluded.book_ids,synced_at=now()",
    [parentTitle, name, created.id, JSON.stringify(orderedBookIds)],
  );
  void tracked;
  return {
    skipped: false,
    collection,
    metadataPatched,
    metadataSkipped,
    readList: { id: created.id, name, bookIds: orderedBookIds, action: "created" },
  };
}
