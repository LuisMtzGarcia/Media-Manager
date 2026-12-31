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
  excluded: AnnualRecord[];
};

export type AnnualRequestPlan = {
  parentTitle: string;
  stopped: boolean;
  issueUnits: number[];
  annuals: AnnualRecord[];
  optional: AnnualRecord[];
  unplaced: AnnualRecord[];
  excluded: AnnualRecord[];
};

type Db = Pick<PoolClient, "query">;
type Row = Record<string, unknown>;

const ANNUAL_ID = /^[A-Za-z0-9._-]{1,120}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HASH = /^[a-f0-9]{64}$/;
const STATES = new Set<AnnualState>(["active", "cancelled", "stopped"]);

function positiveInt(value: unknown, max = 100000): value is number {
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
    (!positiveInt(candidate.annualNumber) || candidate.annualNumber > 100000)
  )
    throw Error("ANNUAL_WRONG_ANNUAL");
  if (candidate.year !== undefined) {
    if (
      !Number.isSafeInteger(candidate.year) ||
      candidate.year < 1800 ||
      candidate.year > 2200 ||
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
    id: String(row.id),
    parentTitle: String(row.parent_title),
    annualNumber: Number(row.annual_number),
    year: Number(row.year),
    afterIssue:
      row.after_issue === null || row.after_issue === undefined ? null : Number(row.after_issue),
    beforeIssue:
      row.before_issue === null || row.before_issue === undefined ? null : Number(row.before_issue),
    required: row.required === true,
    orderRank: row.order_rank === null || row.order_rank === undefined ? null : Number(row.order_rank),
    sortKey: row.sort_key === null || row.sort_key === undefined ? null : Number(row.sort_key),
    state: String(row.state) as AnnualState,
    releaseDate:
      row.release_date === null || row.release_date === undefined
        ? null
        : String(row.release_date).slice(0, 10),
    editionId: row.edition_id === null || row.edition_id === undefined ? null : String(row.edition_id),
    fileHash: row.file_hash === null || row.file_hash === undefined ? null : String(row.file_hash),
    fileName: row.file_name === null || row.file_name === undefined ? null : String(row.file_name),
    source: String(row.source),
    provenance,
  };
}

const SELECT_ANNUAL =
  "select id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,sort_key::float8 as sort_key,state,to_char(release_date,'YYYY-MM-DD') as release_date,edition_id,file_hash,file_name,source,provenance from annual_records";

async function readAnnual(db: Db, id: string): Promise<AnnualRecord | undefined> {
  const row = (await db.query(SELECT_ANNUAL + " where id=$1", [id])).rows[0] as Row | undefined;
  return row ? mapRow(row) : undefined;
}

async function seriesAnnuals(db: Db, parentTitle: string, lock = false): Promise<AnnualRecord[]> {
  const rows = (
    await db.query(
      SELECT_ANNUAL +
        " where parent_title=$1 order by sort_key nulls last,annual_number,id" +
        (lock ? " for update" : ""),
      [parentTitle],
    )
  ).rows as Row[];
  return rows.map(mapRow);
}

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
  const seen = new Set<string>();
  const all: Array<{ annual: AnnualRecord; gap: number; sortKey: number }> = [];
  for (const [gap, group] of [...gaps.entries()].sort((a, b) => a[0] - b[0])) {
    if (group.length === 1) {
      const annual = group[0] as AnnualRecord;
      const sortKey = roundSort(gap + 0.5);
      keys.set(annual.id, sortKey);
      all.push({ annual, gap, sortKey });
      continue;
    }
    const ranks = group.map((annual) => annual.orderRank);
    if (
      ranks.some((rank) => rank === null || !positiveInt(rank)) ||
      new Set(ranks).size !== ranks.length
    )
      throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
    const ordered = [...group].sort(
      (left, right) =>
        (left.orderRank as number) - (right.orderRank as number) || left.id.localeCompare(right.id),
    );
    for (let index = 0; index < ordered.length; index++) {
      const annual = ordered[index] as AnnualRecord;
      const sortKey = roundSort(gap + (index + 1) / (ordered.length + 1));
      keys.set(annual.id, sortKey);
      all.push({ annual, gap, sortKey });
    }
  }
  for (const { annual, gap, sortKey } of all) {
    const key = `${gap}:${sortKey}`;
    if (seen.has(key)) throw Error("ANNUAL_DUPLICATE_PLACEMENT");
    seen.add(key);
    if (!Number.isFinite(sortKey) || sortKey < 0 || sortKey > 1e6)
      throw Error("ANNUAL_DUPLICATE_PLACEMENT");
    void annual;
  }
  return keys;
}

async function recomputePlacement(db: Db, parentTitle: string) {
  const annuals = await seriesAnnuals(db, parentTitle, true);
  const keys = computeSortKeys(annuals);
  for (const annual of annuals) {
    const next = keys.get(annual.id) ?? null;
    if (annual.sortKey !== next)
      await db.query("update annual_records set sort_key=$2,updated=now() where id=$1", [
        annual.id,
        next,
      ]);
  }
}

export async function createAnnual(state: State, input: CreateAnnualInput): Promise<AnnualRecord> {
  const id = cleanText(input.id, 120);
  if (!id || !ANNUAL_ID.test(id)) throw Error("ANNUAL_INVALID");
  const parentTitle = cleanText(input.parentTitle, 200);
  if (!parentTitle) throw Error("ANNUAL_WRONG_SERIES");
  if (!positiveInt(input.annualNumber) || input.annualNumber > 100000)
    throw Error("ANNUAL_WRONG_ANNUAL");
  if (
    typeof input.year !== "number" ||
    !Number.isSafeInteger(input.year) ||
    input.year < 1800 ||
    input.year > 2200
  )
    throw Error("ANNUAL_WRONG_YEAR");
  const source = cleanText(input.source, 240);
  if (!source) throw Error("ANNUAL_INVALID");
  const stateName: AnnualState = input.state ?? "active";
  if (!STATES.has(stateName)) throw Error("ANNUAL_INVALID");
  if (input.required !== undefined && typeof input.required !== "boolean") throw Error("ANNUAL_INVALID");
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
  let provenance: Record<string, unknown> = {};
  if (input.provenance !== undefined) {
    if (!input.provenance || typeof input.provenance !== "object" || Array.isArray(input.provenance))
      throw Error("ANNUAL_INVALID");
    provenance = input.provenance;
    if (JSON.stringify(provenance).length > 8192) throw Error("ANNUAL_INVALID");
  }
  const anchor = normalizeAnnualAnchor(input);
  return state.tx(async (db) => {
    const title = (await db.query("select data from titles where id=$1", [parentTitle])).rows[0]?.data as
      | Title
      | undefined;
    if (!title || title.retired || !["comic", "manga"].includes(title.kind))
      throw Error("ANNUAL_WRONG_SERIES");
    validateAnnualCandidate(title, {
      ...(input.seriesName !== undefined ? { series: input.seriesName } : {}),
      year: input.year,
      annualNumber: input.annualNumber,
    });
    // Serialize placements for this series.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      "annual_records:" + parentTitle,
    ]);
    const existing = await seriesAnnuals(db, parentTitle, true);
    if (existing.some((annual) => annual.id === id)) throw Error("ANNUAL_DUPLICATE");
    const duplicateIdentity = existing.some(
      (annual) => annual.year === input.year && annual.annualNumber === input.annualNumber,
    );
    if (duplicateIdentity) throw Error("ANNUAL_DUPLICATE");
    if (input.fileHash) {
      const hashUsed = await db.query(
        "select 1 from annual_records where file_hash=$1 and id<>$2 limit 1",
        [input.fileHash, id],
      );
      if (hashUsed.rowCount) throw Error("ANNUAL_DUPLICATE_FILE");
    }
    if (editionId && existing.some((annual) => annual.editionId === editionId))
      throw Error("ANNUAL_DUPLICATE_FILE");
    if (fileName && existing.some((annual) => annual.fileName === fileName))
      throw Error("ANNUAL_DUPLICATE_FILE");
    try {
      await db.query(
        "insert into annual_records(id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,state,release_date,edition_id,file_hash,file_name,source,provenance) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)",
        [
          id,
          parentTitle,
          input.annualNumber,
          input.year,
          anchor.afterIssue,
          anchor.beforeIssue,
          input.required ?? true,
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
          constraint.includes("file") || constraint.includes("edition")
            ? "ANNUAL_DUPLICATE_FILE"
            : "ANNUAL_DUPLICATE",
        );
      throw error;
    }
    await recomputePlacement(db, parentTitle);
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
  if (options.orderRank !== undefined && options.orderRank !== null && !positiveInt(options.orderRank))
    throw Error("ANNUAL_INVALID");
  return state.tx(async (db) => {
    const current = (
      await db.query("select parent_title from annual_records where id=$1 for update", [id])
    ).rows[0] as { parent_title: string } | undefined;
    if (!current) throw Error("ANNUAL_NOT_FOUND");
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      "annual_records:" + current.parent_title,
    ]);
    const nextRank = options.orderRank === undefined ? undefined : options.orderRank;
    if (nextRank === undefined) {
      await db.query(
        "update annual_records set after_issue=$2,before_issue=$3,updated=now() where id=$1",
        [id, normalized.afterIssue, normalized.beforeIssue],
      );
    } else {
      await db.query(
        "update annual_records set after_issue=$2,before_issue=$3,order_rank=$4,updated=now() where id=$1",
        [id, normalized.afterIssue, normalized.beforeIssue, nextRank],
      );
    }
    await recomputePlacement(db, current.parent_title);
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
    const current = (
      await db.query("select parent_title from annual_records where id=$1 for update", [id])
    ).rows[0] as { parent_title: string } | undefined;
    if (!current) throw Error("ANNUAL_NOT_FOUND");
    await db.query("update annual_records set state=$2,updated=now() where id=$1", [id, next]);
    await recomputePlacement(db, current.parent_title);
    const updated = await readAnnual(db, id);
    if (!updated) throw Error("ANNUAL_NOT_FOUND");
    return updated;
  });
}

export async function listAnnuals(state: State, parentTitle: string): Promise<AnnualRecord[]> {
  return seriesAnnuals(state.pool, parentTitle);
}

export function resolveSeriesReadingOrder(input: SeriesOrderInput): ResolvedSeriesOrder {
  const issuesSeen = new Set<number>();
  const issues: ResolvedSlot[] = [];
  for (const raw of input.issues) {
    const unit = typeof raw === "number" ? raw : raw?.unit;
    if (!positiveInt(unit)) throw Error("INVALID_ISSUE_UNIT");
    if (issuesSeen.has(unit)) throw Error("DUPLICATE_ISSUE_UNIT");
    issuesSeen.add(unit);
    issues.push({
      kind: "issue",
      id: "issue:" + unit,
      unit,
      sortKey: unit,
    });
  }
  issues.sort((left, right) => (left.unit as number) - (right.unit as number));

  const idSeen = new Set<string>();
  const identitySeen = new Set<string>();
  const fileSeen = new Set<string>();
  const editionSeen = new Set<string>();
  const excluded: AnnualRecord[] = [];
  const unplaced: AnnualRecord[] = [];
  const active: AnnualRecord[] = [];
  for (const annual of input.annuals) {
    if (!annual || typeof annual !== "object") throw Error("ANNUAL_INVALID");
    if (!annual.id || idSeen.has(annual.id)) throw Error("ANNUAL_DUPLICATE");
    idSeen.add(annual.id);
    if (input.parentTitle && annual.parentTitle !== input.parentTitle)
      throw Error("ANNUAL_WRONG_SERIES");
    if (
      input.seriesName &&
      annual.parentTitle &&
      input.parentTitle &&
      annual.parentTitle !== input.parentTitle
    )
      throw Error("ANNUAL_WRONG_SERIES");
    if (!positiveInt(annual.annualNumber)) throw Error("ANNUAL_WRONG_ANNUAL");
    if (!Number.isSafeInteger(annual.year) || annual.year < 1800 || annual.year > 2200)
      throw Error("ANNUAL_WRONG_YEAR");
    if (input.seriesYear !== undefined && annual.year < input.seriesYear)
      throw Error("ANNUAL_WRONG_YEAR");
    const identity = `${annual.year}:${annual.annualNumber}`;
    if (identitySeen.has(identity)) throw Error("ANNUAL_DUPLICATE");
    identitySeen.add(identity);
    if (annual.fileHash) {
      if (!HASH.test(annual.fileHash)) throw Error("ANNUAL_INVALID");
      if (fileSeen.has(annual.fileHash)) throw Error("ANNUAL_DUPLICATE_FILE");
      fileSeen.add(annual.fileHash);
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
    active.push({ ...annual, sortKey: null });
  }
  const keys = computeSortKeys(active);
  const annuals: ResolvedSlot[] = active
    .map((annual) => {
      const sortKey = keys.get(annual.id);
      if (sortKey === undefined) throw Error("ANNUAL_ANCHOR_REQUIRED");
      const candidate: ResolvedSlot = {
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
      issueCollisionCheck(issues, candidate);
      return candidate;
    })
    .sort((left, right) => left.sortKey - right.sortKey || left.id.localeCompare(right.id));
  const slots = [...issues, ...annuals].sort(
    (left, right) =>
      left.sortKey - right.sortKey ||
      Number(left.kind === "annual") - Number(right.kind === "annual") ||
      left.id.localeCompare(right.id),
  );
  return { slots, issues, annuals, unplaced, excluded };
}

function issueCollisionCheck(issues: ResolvedSlot[], annual: ResolvedSlot) {
  const collision = issues.some((issue) => issue.sortKey === annual.sortKey);
  if (collision) throw Error("ANNUAL_DUPLICATE_PLACEMENT");
}

export type ResolvedSeriesState = ResolvedSeriesOrder & { records: AnnualRecord[] };

export async function resolveSeriesOrder(
  state: State,
  parentTitle: string,
): Promise<ResolvedSeriesState> {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle])).rows[0]
    ?.data as Title | undefined;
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
  const stopped =
    input.stopped === true ||
    (typeof input.titleStatus === "string" &&
      titleBookStatus({ status: input.titleStatus }) === "cancelled");
  if (stopped) {
    return {
      parentTitle,
      stopped: true,
      issueUnits: [],
      annuals: [],
      optional: [],
      unplaced: [],
      excluded: [...input.annuals],
    };
  }
  const resolved = resolveSeriesReadingOrder({
    parentTitle: input.parentTitle,
    seriesName: input.seriesName,
    seriesYear: input.seriesYear,
    issues: issueUnits,
    annuals: input.annuals,
  });
  const byId = new Map(resolved.annuals.map((slot) => [slot.id, slot]));
  const selected = new Set(input.selectedAnnualIds ?? []);
  const required: AnnualRecord[] = [];
  const optional: AnnualRecord[] = [];
  const active = [...resolved.annuals]
    .map((slot) => input.annuals.find((annual) => annual.id === slot.id) as AnnualRecord)
    .sort((left, right) => {
      const leftKey = byId.get(left.id)?.sortKey ?? 0;
      const rightKey = byId.get(right.id)?.sortKey ?? 0;
      return leftKey - rightKey || left.id.localeCompare(right.id);
    });
  for (const annual of active) {
    if (annual.required || selected.has(annual.id)) required.push(annual);
    else optional.push(annual);
  }
  return {
    parentTitle,
    stopped: false,
    issueUnits: resolved.issues.map((slot) => slot.unit as number),
    annuals: required,
    optional,
    unplaced: resolved.unplaced,
    excluded: resolved.excluded,
  };
}

export async function annualRequestPlan(
  state: State,
  parentTitle: string,
  options: { selectedAnnualIds?: string[]; stopped?: boolean } = {},
): Promise<AnnualRequestPlan> {
  const title = (await state.pool.query("select data from titles where id=$1", [parentTitle])).rows[0]
    ?.data as Title | undefined;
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
    issues: units,
    annuals,
    ...(options.selectedAnnualIds ? { selectedAnnualIds: options.selectedAnnualIds } : {}),
    seriesName: title.name,
    seriesYear: title.year,
  });
}
