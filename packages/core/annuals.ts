import { randomUUID } from "node:crypto";
import { link, lstat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client, type PoolClient } from "pg";
import { annualBookPath, repackAnnualBook } from "./books";
import { normalize, type Title, titleBookStatus } from "./catalog";
import { Komga, komgaAnnualMapping, komgaSeriesReadList } from "./komga";
import { digest, type State } from "./state";
import { readBoundedFile, type Storage } from "./storage";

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
  placementLocked?: boolean;
  placementKey?: number | null;
  label?: string | null;
  state: AnnualState;
  releaseDate: string | null;
  editionId: string | null;
  fileHash: string | null;
  fileName: string | null;
  komgaBookId: string | null;
  komgaNumberSort: number | null;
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
  label?: string | null;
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
  label?: string | null;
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
  deleteReadList(id: string): Promise<void>;
  verify?(filename: string, collection: string): Promise<string>;
};

export type AnnualKomgaPublishClient = AnnualKomgaSyncClient & {
  verify(filename: string, collection: string): Promise<string>;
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
    action: "created" | "updated" | "unchanged" | "deleted" | "conflict";
  };
};

export type AnnualSyncRetryState = {
  attempts: number;
  nextAt: string | null;
  error: string;
};

export type AnnualSyncReconcileResult = {
  examined: number;
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  exhausted: number;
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
const annualSeriesLocks = new Map<string, Promise<void>>();

// Serializes per-series annual operations in-process without holding a pooled
// database client during lock waits, remote Komga calls, or file I/O.
async function acquireAnnualSeriesSlot(parentTitle: string): Promise<() => void> {
  const previous = annualSeriesLocks.get(parentTitle) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.catch(() => undefined).then(() => gate);
  annualSeriesLocks.set(parentTitle, current);
  await previous.catch(() => undefined);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (annualSeriesLocks.get(parentTitle) === current) annualSeriesLocks.delete(parentTitle);
  };
}

function dedicatedClientConfig(state: State, applicationName?: string) {
  const options = (state.pool as unknown as { options?: Record<string, unknown> }).options ?? {};
  return {
    host: typeof options.host === "string" ? options.host : "127.0.0.1",
    port: typeof options.port === "number" ? options.port : 15432,
    user: typeof options.user === "string" ? options.user : "manager",
    database: typeof options.database === "string" ? options.database : "postgres",
    ...(typeof options.password === "string" ? { password: options.password } : {}),
    ...(typeof options.options === "string" ? { options: options.options } : {}),
    ...(applicationName ? { application_name: applicationName } : {}),
    connectionTimeoutMillis: 3000,
  };
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw Error("ANNUAL_LOCK_LOST");
}

function annualSyncKey(parentTitle: string) {
  return "book_annuals_sync:" + parentTitle;
}

// Runs a mutation in a transaction whose commit is guarded by a server-side
// liveness probe: acquiring the same advisory key means the lock owner died, so
// the transaction rolls back instead of committing post-loss state. The
// operation connection itself is destroyed on lock loss, which also aborts any
// blocked statement and rolls back the open transaction.
async function runGuardedMutation(
  db: Db,
  parentTitle: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<void>,
) {
  await db.query("begin");
  try {
    await fn();
    const guard = (
      await db.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as acquired", [
        annualSyncKey(parentTitle),
      ])
    ).rows[0] as { acquired: boolean } | undefined;
    if (guard?.acquired === true) throw Error("ANNUAL_LOCK_LOST");
    throwIfAborted(signal);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  }
}

// In-process queue plus a dedicated (non-pooled) PostgreSQL session advisory
// lock: cross-process safe without holding any pooled client during lock waits,
// remote Komga calls, or file I/O. Lock loss aborts the callback so stale
// background reconciliation stops before mutating local or remote state.
async function withAnnualOperationLock<T>(
  state: State,
  parentTitle: string,
  fn: (signal: AbortSignal, client: Client) => Promise<T>,
  options: { holdQueueOnLockLoss?: boolean } = {},
): Promise<T> {
  const holdQueue = options.holdQueueOnLockLoss !== false;
  const releaseSlot = await acquireAnnualSeriesSlot(parentTitle);
  const operationAppName = "mm-annual-op-" + randomUUID();
  const lockClient = new Client(
    dedicatedClientConfig(state, "mm-annual-lock-" + randomUUID()),
  );
  const operationClient = new Client(dedicatedClientConfig(state, operationAppName));
  operationClient.on("error", () => {
    // Pending query promises reject; the listener prevents unhandled events.
  });
  const key = annualSyncKey(parentTitle);
  const abort = new AbortController();
  let lockError: Error | undefined;
  let rejectLock: (error: Error) => void = () => {};
  const lockLost = new Promise<never>((_, reject) => {
    rejectLock = reject;
  });
  // Mark the rejection handled even if connect fails before the race starts.
  lockLost.catch(() => undefined);
  let operationIdentity:
    | { pid: number; backendStart: string; applicationName: string }
    | undefined;
  let operationAbortStarted = false;
  const abortOperationClient = () => {
    if (operationAbortStarted) return;
    operationAbortStarted = true;
    try {
      const stream = (
        operationClient as unknown as {
          connection?: { stream?: { destroy?: () => void } };
        }
      ).connection?.stream;
      stream?.destroy?.();
      if (operationIdentity) {
        const identity = operationIdentity;
        // Killer targets only the exact operation backend (pid + backend_start +
        // unique application_name), never a later backend reusing a Windows PID.
        const killer = new Client(
          dedicatedClientConfig(state, "mm-annual-killer-" + randomUUID()),
        );
        killer.on("error", () => {});
        void (async () => {
          try {
            await killer.connect();
            await killer.query(
              "select pg_terminate_backend(pid) from pg_stat_activity where pid=$1 and backend_start=$2::timestamptz and application_name=$3",
              [identity.pid, identity.backendStart, identity.applicationName],
            );
          } catch {
            // Best effort; guarded transaction still cannot commit after loss.
          } finally {
            await killer.end().catch(() => {});
          }
        })();
      }
    } catch {
      // Best-effort abort of pending mutations on lock loss.
    }
  };
  let lockLossHandled = false;
  let operationFinished = false;
  const handleLockLoss = (error: unknown) => {
    if (lockLossHandled || operationFinished) return;
    lockLossHandled = true;
    if (!lockError)
      lockError =
        error instanceof Error ? error : new Error(String(error ?? "ANNUAL_LOCK_LOST"));
    abort.abort();
    abortOperationClient();
    rejectLock(Error("ANNUAL_LOCK_LOST"));
  };
  lockClient.on("error", handleLockLoss);
  // A server-side terminate can close an idle lock session with only an end
  // event depending on timing; treat that as lock loss unless we finished.
  lockClient.on("end", () => handleLockLoss(Error("ANNUAL_LOCK_LOST")));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const bounded = async (promise: Promise<unknown>) => {
      await Promise.race([
        promise.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          timer.unref?.();
        }),
      ]);
    };
    try {
      if (!lockError && !abort.signal.aborted)
        await bounded(
          lockClient.query("select pg_advisory_unlock(hashtextextended($1,0))", [key]),
        );
    } finally {
      try {
        await bounded(lockClient.end());
      } finally {
        try {
          await bounded(operationClient.end());
        } finally {
          releaseSlot();
        }
      }
    }
  };
  try {
    await Promise.race([
      lockClient
        .connect()
        .then(() => lockClient.query("select pg_advisory_lock(hashtextextended($1,0))", [key])),
      lockLost,
    ]);
    await operationClient.connect();
    const identity = (
      await operationClient.query(
        `select pg_backend_pid()::int as pid, to_char(backend_start at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as backend_start, application_name from pg_stat_activity where pid=pg_backend_pid()`,
      )
    ).rows[0] as
      | { pid: number; backend_start: string; application_name: string }
      | undefined;
    if (identity)
      operationIdentity = {
        pid: Number(identity.pid),
        backendStart: String(identity.backend_start),
        applicationName: String(identity.application_name),
      };
  } catch {
    operationFinished = true;
    abort.abort();
    await cleanup();
    throw Error("ANNUAL_LOCK_LOST");
  }
  const settled = Promise.resolve()
    .then(() => fn(abort.signal, operationClient))
    .then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
  const result = await Promise.race([
    settled,
    lockLost.then(
      () => ({ lockLost: true as const }),
      () => ({ lockLost: true as const }),
    ),
  ]);
  operationFinished = true;
  if ("lockLost" in result) {
    abort.abort();
    abortOperationClient();
    if (holdQueue) {
      // Sync keeps the per-series queue until the stale callback exits so a
      // fresh sync cannot race an in-flight remote create.
      void settled
        .finally(async () => {
          await cleanup();
        })
        .catch(() => undefined);
    } else {
      await cleanup();
    }
    throw Error("ANNUAL_LOCK_LOST");
  }
  await cleanup();
  if (result.ok) return result.value;
  throw result.error;
}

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
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return undefined;
  const cleaned = value.trim();
  return cleaned && cleaned.length <= max ? cleaned : undefined;
}

function validateParentKey(value: unknown): string {
  const cleaned = cleanText(value, 200);
  if (!cleaned) throw Error("ANNUAL_WRONG_SERIES");
  return cleaned;
}

function validateAnnualId(value: unknown): string {
  const cleaned = cleanText(value, 120);
  if (!cleaned || !ANNUAL_ID.test(cleaned)) throw Error("ANNUAL_INVALID");
  return cleaned;
}

function validateSelectedIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw Error("ANNUAL_INVALID");
  const ids: string[] = [];
  for (const entry of value) ids.push(validateAnnualId(entry));
  return [...new Set(ids)];
}

export function parseAnnualPosition(position: string, issue: unknown): AnnualAnchor {
  if (position !== "before" && position !== "after") throw Error("ANNUAL_ANCHOR_INVALID");
  const value = typeof issue === "number" ? issue : Number(issue);
  return position === "before" ? { beforeIssue: value } : { afterIssue: value };
}

function fileNameKey(value: string) {
  return value.trim().toLowerCase();
}

function fileNameBaseKey(value: string) {
  return value.replace(/^.*[\\/]/, "").trim().toLowerCase();
}

function validateAnnualFileName(value: unknown, max = 260) {
  if (typeof value !== "string") throw Error("ANNUAL_INVALID");
  const name = value.trim();
  if (
    !name ||
    name !== value ||
    name.length > max ||
    /[\p{Cc}\p{Cf}]/u.test(name) ||
    /[\\/:*?"<>|]/.test(name) ||
    name === "." ||
    name === ".." ||
    name.endsWith(".") ||
    name.endsWith(" ") ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
    throw Error("ANNUAL_INVALID");
  return name;
}

function validateAnnualLabel(value: unknown, annualNumber: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw Error("ANNUAL_INVALID");
  const label = value.trim();
  if (
    !label ||
    label !== value ||
    label.length > 120 ||
    /[\p{Cc}\p{Cf}]/u.test(label) ||
    !new RegExp("\\bAnnual\\s*#\\s*" + annualNumber + "\\b", "i").test(label)
  )
    throw Error("ANNUAL_INVALID");
  return label;
}

function isPublishedAnnual(record: AnnualRecord) {
  return record.fileHash !== null || record.fileName !== null || record.komgaBookId !== null;
}

async function lockPlacementIfPublished(
  db: Db,
  id: string,
  published: boolean,
  sortKey: number | null,
) {
  if (!published || sortKey === null) return;
  await db.query(
    "update book_annuals set placement_locked=true,placement_key=$2,updated_at=now() where annual_id=$1",
    [id, sortKey],
  );
}

function validateEditionInput(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw Error("ANNUAL_INVALID");
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 120 || !/^[A-Za-z0-9._-]+$/.test(trimmed))
    throw Error("ANNUAL_INVALID");
  return trimmed;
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
  if (!positiveInt(beforeIssue) || beforeIssue <= 1) throw Error("ANNUAL_ANCHOR_INVALID");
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
    placementLocked: row.placement_locked === true,
    placementKey:
      row.placement_key === null || row.placement_key === undefined
        ? null
        : Number(row.placement_key),
    label: row.label === null || row.label === undefined ? null : String(row.label),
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
    komgaNumberSort:
      row.komga_number_sort === null || row.komga_number_sort === undefined
        ? null
        : Number(row.komga_number_sort),
    komgaNumberSortLocked: row.komga_number_sort_locked === true,
    source: String(row.source),
    provenance,
  };
}

const SELECT_ANNUAL =
  "select annual_id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,sort_key::float8 as sort_key,placement_locked,placement_key::float8 as placement_key,label,state,to_char(release_date,'YYYY-MM-DD') as release_date,edition_id,hash,filename,komga_book_id,komga_number_sort::float8 as komga_number_sort,komga_number_sort_locked,source,provenance from book_annuals";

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
  const reserved = annuals.filter(
    (annual) =>
      annual.state !== "active" &&
      annual.placementLocked === true &&
      annual.placementKey !== null &&
      annual.placementKey !== undefined &&
      (annual.afterIssue !== null || annual.beforeIssue !== null),
  );
  const placed = [
    ...active.filter((annual) => annual.afterIssue !== null || annual.beforeIssue !== null),
    ...reserved,
  ];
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
      const rawKey =
        annual.state === "active"
          ? annual.sortKey
          : annual.placementKey ?? null;
      if (rawKey === null || rawKey === undefined) continue;
      if (
        !Number.isFinite(rawKey) ||
        rawKey <= gap ||
        rawKey >= gap + 1 ||
        rawKey <= 0 ||
        rawKey > MAX_SORT
      )
        throw Error("ANNUAL_DUPLICATE_PLACEMENT");
      const key = roundSort(rawKey);
      const keyText = key.toFixed(6);
      if (usedKeys.has(keyText)) throw Error("ANNUAL_DUPLICATE_PLACEMENT");
      usedKeys.add(keyText);
      assigned.set(annual.id, key);
    }
    const missing = group.filter(
      (annual) => annual.state === "active" && !assigned.has(annual.id),
    );
    const effectiveRanks = new Map<string, number>();
    if (group.length > 1) {
      const explicit = group.filter(
        (annual) => annual.orderRank !== null && annual.orderRank !== undefined,
      );
      const explicitValues = new Set<number>();
      for (const annual of explicit) {
        const rank = annual.orderRank as number;
        if (!positiveInt(rank) || explicitValues.has(rank))
          throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
        explicitValues.add(rank);
        effectiveRanks.set(annual.id, rank);
      }
      const nullRanked = group.filter(
        (annual) => annual.orderRank === null || annual.orderRank === undefined,
      );
      if (nullRanked.length > 1) throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
      if (nullRanked.length === 1) {
        const implicit = nullRanked[0] as AnnualRecord;
        let candidate = 1;
        while (explicitValues.has(candidate)) candidate++;
        effectiveRanks.set(implicit.id, candidate);
      }
      const seenRanks = new Set<number>();
      for (const annual of group) {
        const rank = effectiveRanks.get(annual.id);
        if (rank === undefined || !positiveInt(rank) || seenRanks.has(rank))
          throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
        seenRanks.add(rank);
      }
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
      const rank = effectiveRanks.get(annual.id);
      if (rank === undefined || !positiveInt(rank)) throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
      let lower = gap;
      let upper = gap + 1;
      for (const other of group) {
        if (other.id === annual.id) continue;
        const otherKey = assigned.get(other.id);
        if (otherKey === undefined) continue;
        const otherRank = effectiveRanks.get(other.id) as number;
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

function validateRankKeyOrder(group: AnnualRecord[]) {
  if (group.length <= 1) return;
  const explicitValues = new Set<number>();
  const effectiveRanks = new Map<string, number>();
  for (const annual of group) {
    if (annual.orderRank === null || annual.orderRank === undefined) continue;
    if (!positiveInt(annual.orderRank) || explicitValues.has(annual.orderRank))
      throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
    explicitValues.add(annual.orderRank);
    effectiveRanks.set(annual.id, annual.orderRank);
  }
  const nullRanked = group.filter(
    (annual) => annual.orderRank === null || annual.orderRank === undefined,
  );
  if (nullRanked.length > 1) throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
  if (nullRanked.length === 1) {
    let candidate = 1;
    while (explicitValues.has(candidate)) candidate++;
    effectiveRanks.set((nullRanked[0] as AnnualRecord).id, candidate);
  }
  const ordered = [...group].sort(
    (left, right) =>
      (effectiveRanks.get(left.id) as number) - (effectiveRanks.get(right.id) as number) ||
      left.id.localeCompare(right.id),
  );
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1] as AnnualRecord;
    const current = ordered[index] as AnnualRecord;
    const previousKey = previous.sortKey ?? previous.placementKey ?? null;
    const currentKey = current.sortKey ?? current.placementKey ?? null;
    if (previousKey === null || currentKey === null || previousKey >= currentKey)
      throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
  }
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
  if (input.fileHash !== undefined && input.fileHash !== null) {
    if (typeof input.fileHash !== "string" || !HASH.test(input.fileHash))
      throw Error("ANNUAL_INVALID");
  }
  const editionId = validateEditionInput(input.editionId);
  let fileName: string | null = null;
  if (input.fileName !== undefined && input.fileName !== null)
    fileName = validateAnnualFileName(input.fileName, 260);
  const label = validateAnnualLabel(input.label, input.annualNumber);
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
    if (
      fileName &&
      existing.some(
        (annual) =>
          annual.fileName &&
          (fileNameKey(annual.fileName) === fileNameKey(fileName) ||
            fileNameBaseKey(annual.fileName) === fileNameBaseKey(fileName)),
      )
    )
      throw Error("ANNUAL_DUPLICATE_FILE");
    if (fileName) {
      const collision = await db.query(
        "select 1 from assets where title=$1 and filename is not null and (lower(btrim(filename))=lower($2) or lower(regexp_replace(filename,'^.*[\\\\/]',''))=lower($2)) limit 1",
        [parentTitle, fileName],
      );
      if (collision.rowCount) throw Error("ANNUAL_DUPLICATE_FILE");
    }
    try {
      await db.query(
        "insert into book_annuals(annual_id,parent_title,annual_number,year,after_issue,before_issue,required,order_rank,state,release_date,edition_id,hash,filename,label,source,provenance) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)",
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
          label,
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
    let created = await readAnnual(db, id);
    if (!created) throw Error("ANNUAL_NOT_FOUND");
    if (created.sortKey !== null && isPublishedAnnual(created)) {
      await lockPlacementIfPublished(db, id, true, created.sortKey);
      created = await readAnnual(db, id);
      if (!created) throw Error("ANNUAL_NOT_FOUND");
    }
    return created;
  });
}

export async function placeAnnual(
  state: State,
  rawId: string,
  anchor: AnnualAnchor,
  options: { orderRank?: number | null } = {},
): Promise<AnnualRecord> {
  const id = validateAnnualId(rawId);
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
    const published = isPublishedAnnual(record);
    const lockedPlacement = record.placementLocked === true || (published && record.sortKey !== null);
    if (lockedPlacement) {
      if (currentGap !== normalized.gap)
        throw Error("ANNUAL_PLACEMENT_IMMUTABLE");
      if (record.sortKey === null || nextRank === null || !positiveInt(nextRank))
        throw Error("ANNUAL_PLACEMENT_IMMUTABLE");
      const currentKey = record.sortKey;
      const all = await seriesAnnuals(db, found.parent_title, true);
      const siblings = all
        .map((annual) => {
          if (annual.id === id) return undefined;
          const gap = normalizeAnnualAnchor({
            afterIssue: annual.afterIssue,
            beforeIssue: annual.beforeIssue,
          }).gap;
          if (gap !== currentGap) return undefined;
          if (annual.state === "active" && annual.sortKey !== null)
            return { annual, key: annual.sortKey };
          if (
            annual.state !== "active" &&
            annual.placementLocked === true &&
            annual.placementKey !== null &&
            annual.placementKey !== undefined
          )
            return { annual, key: annual.placementKey };
          return undefined;
        })
        .filter((entry): entry is { annual: AnnualRecord; key: number } => !!entry);
      if (
        siblings.some(
          (entry) => entry.annual.orderRank === null || !positiveInt(entry.annual.orderRank),
        )
      )
        throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
      if (siblings.some((entry) => entry.annual.orderRank === nextRank))
        throw Error("ANNUAL_AMBIGUOUS_PLACEMENT");
      if (
        siblings.some(
          ({ annual, key }) =>
            ((annual.orderRank as number) < nextRank && key > currentKey) ||
            ((annual.orderRank as number) > nextRank && key < currentKey),
        )
      )
        throw Error("ANNUAL_PLACEMENT_IMMUTABLE");
      await db.query("update book_annuals set order_rank=$2,updated_at=now() where annual_id=$1", [
        id,
        nextRank,
      ]);
      await lockPlacementIfPublished(db, id, published, record.sortKey);
      const backfilled = await readAnnual(db, id);
      if (!backfilled) throw Error("ANNUAL_NOT_FOUND");
      return backfilled;
    }
    await seriesAnnuals(db, found.parent_title, true);
    await db.query(
      "update book_annuals set after_issue=$2,before_issue=$3,order_rank=$4,sort_key=null,updated_at=now() where annual_id=$1",
      [id, normalized.afterIssue, normalized.beforeIssue, nextRank],
    );
    await allocateTargetKey(db, found.parent_title, id);
    let placed = await readAnnual(db, id);
    if (!placed) throw Error("ANNUAL_NOT_FOUND");
    if (placed.sortKey !== null && isPublishedAnnual(placed)) {
      await lockPlacementIfPublished(db, id, true, placed.sortKey);
      placed = await readAnnual(db, id);
      if (!placed) throw Error("ANNUAL_NOT_FOUND");
    }
    return placed;
  });
}

export async function setAnnualState(
  state: State,
  rawId: string,
  next: AnnualState,
): Promise<AnnualRecord> {
  const id = validateAnnualId(rawId);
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
    const all = await seriesAnnuals(db, found.parent_title, true);
    if (next === "active") {
      if (record.placementLocked === true && record.placementKey !== null && record.placementKey !== undefined) {
        const gap = normalizeAnnualAnchor({
          afterIssue: record.afterIssue,
          beforeIssue: record.beforeIssue,
        }).gap;
        if (gap !== null) {
          const group = all
            .map((annual) =>
              annual.id === id
                ? { ...annual, state: "active" as const, sortKey: record.placementKey as number }
                : annual,
            )
            .filter((annual) => {
              if (annual.state !== "active" || annual.sortKey === null) return false;
              return (
                normalizeAnnualAnchor({
                  afterIssue: annual.afterIssue,
                  beforeIssue: annual.beforeIssue,
                }).gap === gap
              );
            });
          validateRankKeyOrder(group);
        }
        await db.query(
          "update book_annuals set state='active',sort_key=$2,updated_at=now() where annual_id=$1",
          [id, record.placementKey],
        );
      } else {
        await db.query(
          "update book_annuals set state='active',sort_key=null,updated_at=now() where annual_id=$1",
          [id],
        );
        await allocateTargetKey(db, found.parent_title, id);
        const placed = await readAnnual(db, id);
        if (placed && placed.sortKey !== null && isPublishedAnnual(placed)) {
          await lockPlacementIfPublished(db, id, true, placed.sortKey);
        }
      }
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
  rawId: string,
  required: boolean,
): Promise<AnnualRecord> {
  const id = validateAnnualId(rawId);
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
  return readAnnual(state.pool, validateAnnualId(id));
}

export async function listAnnuals(state: State, parentTitle: string): Promise<AnnualRecord[]> {
  return seriesAnnuals(state.pool, validateParentKey(parentTitle));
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
        label: annual.label ?? null,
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
  parentTitle = validateParentKey(parentTitle);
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
  const selectedList = validateSelectedIds(input.selectedAnnualIds) ?? [];
  const selected = new Set(selectedList);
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
  parentTitle = validateParentKey(parentTitle);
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
  parentTitle = validateParentKey(parentTitle);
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

// Request-scoped planner usable inside an existing transaction.
export async function annualPlanForDb(
  db: Db,
  parentTitle: string,
  options: {
    selectedAnnualIds?: string[];
    stopped?: boolean;
    complete?: boolean;
    scope?: AnnualRequestScope;
  } = {},
): Promise<AnnualRequestPlan> {
  parentTitle = validateParentKey(parentTitle);
  const title = (await db.query("select data from titles where id=$1", [parentTitle])).rows[0]
    ?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const orderRows = (
    await db.query("select unit from reading_order where title=$1 order by unit", [parentTitle])
  ).rows as { unit: number }[];
  const units = orderRows.length ? orderRows.map((row) => Number(row.unit)) : (title.units ?? []);
  const annuals = await seriesAnnuals(db, parentTitle, false);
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

export type AnnualStorage = {
  intake(name: string): Promise<{ path: string; bytes: number }>;
  publish(parts: string[], name: string, bytes: Buffer): Promise<string>;
};

// Komga is optional/offline-capable: remote publishing is only attempted when
// credentials are configured and the storage adapter supports directory access.
export function configuredKomga(storage: AnnualStorage): AnnualKomgaPublishClient | undefined {
  if (!process.env.KOMGA_PASSWORD) return undefined;
  if (typeof (storage as unknown as { dir?: unknown }).dir !== "function") return undefined;
  return new Komga(storage as Storage);
}

export type BindAnnualInput = {
  id: string;
  source: string;
  expectedHash?: string;
  language?: string;
  crossover?: { name: string; order?: number };
  label?: string;
};

type BindArtifactKind = "temp" | "final";
type BindCleanupEntry = {
  artifact: BindArtifactKind;
  path: string;
  identity: string;
  hash: string;
  token: string;
};
type FileInspection =
  | { status: "ok"; identity: string }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "error" };

const TEMP_UNLINK_WAIT_MS = 13000;

async function inspectFileIdentity(path: string): Promise<FileInspection> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) return { status: "invalid" };
    // Exclude ctime: NTFS updates it for metadata-only link/unlink operations,
    // so it cannot serve as a durable identity across temp cleanup.
    return {
      status: "ok",
      identity: `${String(info.dev)}:${String(info.ino)}:${String(info.birthtimeNs)}:${String(info.mtimeNs)}:${String(info.size)}`,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "error" };
  }
}

async function captureIdentity(path: string): Promise<string | null> {
  const inspected = await inspectFileIdentity(path);
  return inspected.status === "ok" ? inspected.identity : null;
}

function parseBindCleanup(value: unknown): BindCleanupEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: BindCleanupEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const artifact = raw.artifact;
    const path = raw.path;
    const identity = raw.identity;
    const hash = raw.hash;
    const token = raw.token;
    if (
      (artifact !== "temp" && artifact !== "final") ||
      typeof path !== "string" ||
      !path ||
      path.length > 1024 ||
      typeof identity !== "string" ||
      !identity ||
      typeof hash !== "string" ||
      !HASH.test(hash) ||
      typeof token !== "string" ||
      !token
    )
      continue;
    if (!entries.some((entry) => entry.path === path))
      entries.push({ artifact, path, identity, hash, token });
  }
  return entries.slice(0, 16);
}

function upsertBindCleanupEntry(entries: BindCleanupEntry[], entry: BindCleanupEntry) {
  const index = entries.findIndex((candidate) => candidate.path === entry.path);
  if (index >= 0) entries[index] = entry;
  else entries.push(entry);
  return entries;
}

function dropBindCleanupPath(entries: BindCleanupEntry[], path: string) {
  return entries.filter((entry) => entry.path !== path);
}

// Removes a file only while its on-disk identity and digest still match the
// unpublished artifact this bind created. Locked/unreadable files stay deferred
// so the caller can persist a retry record instead of dropping ownership.
async function removeOwnedArtifactFile(
  entry: Pick<BindCleanupEntry, "path" | "identity" | "hash">,
): Promise<"removed" | "absent" | "not-owned" | "deferred" | "mismatch"> {
  const initial = await inspectFileIdentity(entry.path);
  if (initial.status === "missing") return "absent";
  if (initial.status === "invalid") return "not-owned";
  if (initial.status === "error") return "deferred";
  if (initial.identity !== entry.identity) return "not-owned";
  let written: Buffer;
  try {
    written = await readBoundedFile(entry.path);
  } catch {
    return "deferred";
  }
  if (digest(written) !== entry.hash) return "mismatch";
  const again = await inspectFileIdentity(entry.path);
  if (again.status === "missing") return "absent";
  if (again.status === "invalid") return "not-owned";
  if (again.status === "error") return "deferred";
  if (again.identity !== entry.identity) return "not-owned";
  try {
    await unlink(entry.path);
    return "removed";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "deferred";
  }
}

// Reconciles persisted unpublished bind artifacts. For bind, a matching hash
// and unchanged identity at the final destination can be adopted directly, so
// retries succeed even while an external scanner temporarily locks the file.
// Sync uses the same helper only to clean artifacts it can prove are its own.
async function reconcileBindCleanup(
  db: Db,
  parentTitle: string,
  annualId: string,
  options: {
    signal?: AbortSignal;
    guarded?: boolean;
    adopt?: { hash: string; sortKey: number; label: string | null };
  } = {},
): Promise<{ adopted?: AnnualRecord; pending: boolean; mismatch?: boolean }> {
  await db.query("begin");
  try {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      ADVISORY_NAMESPACE + parentTitle,
    ]);
    const owner = (
      await db.query(
        "select state,hash,filename,komga_book_id,bind_token,bind_cleanup,sort_key::float8 as sort_key from book_annuals where annual_id=$1 for update",
        [annualId],
      )
    ).rows[0] as
      | {
          state: string;
          hash: string | null;
          filename: string | null;
          komga_book_id: string | null;
          bind_token: string | null;
          bind_cleanup: unknown;
          sort_key: number | null;
        }
      | undefined;
    if (!owner) throw Error("ANNUAL_NOT_FOUND");
    const entries = parseBindCleanup(owner.bind_cleanup);
    const remaining: BindCleanupEntry[] = [];
    let changed = false;
    let mismatch = false;
    for (const entry of entries.filter((candidate) => candidate.artifact === "temp")) {
      const result = await removeOwnedArtifactFile(entry);
      if (result === "deferred" || result === "mismatch") {
        if (result === "mismatch") mismatch = true;
        remaining.push(entry);
      } else changed = true;
    }
    let rowHash = owner.hash;
    let rowFilename = owner.filename;
    let rowToken = owner.bind_token;
    let adoptedEntry: BindCleanupEntry | undefined;
    for (const entry of entries.filter((candidate) => candidate.artifact === "final")) {
      if (rowHash !== null || rowFilename !== null || owner.komga_book_id !== null) {
        if (rowFilename === entry.path) {
          // The row already owns this exact final path; keep the file and drop
          // the stale unpublished cleanup record.
          changed = true;
        } else {
          const result = await removeOwnedArtifactFile(entry);
          if (result === "deferred" || result === "mismatch") {
            if (result === "mismatch") mismatch = true;
            remaining.push(entry);
          } else changed = true;
        }
        continue;
      }
      const inspected = await inspectFileIdentity(entry.path);
      if (inspected.status === "error") {
        remaining.push(entry);
        continue;
      }
      if (inspected.status !== "ok" || inspected.identity !== entry.identity) {
        if (rowToken === entry.token) rowToken = null;
        changed = true;
        continue;
      }
      if (
        options.adopt &&
        entry.hash === options.adopt.hash &&
        owner.state === "active" &&
        owner.sort_key !== null &&
        Number(owner.sort_key) === options.adopt.sortKey
      ) {
        // Identity alone is not enough (metadata-preserving in-place changes
        // can keep dev/ino/mtime/size). Verify the on-disk digest before
        // adopting an unpublished final into committed row facts.
        let written: Buffer;
        try {
          written = await readBoundedFile(entry.path);
        } catch {
          remaining.push(entry);
          continue;
        }
        if (digest(written) !== entry.hash) {
          mismatch = true;
          remaining.push(entry);
          continue;
        }
        const afterRead = await inspectFileIdentity(entry.path);
        if (afterRead.status === "error") {
          remaining.push(entry);
          continue;
        }
        if (afterRead.status !== "ok" || afterRead.identity !== entry.identity) {
          if (rowToken === entry.token) rowToken = null;
          changed = true;
          continue;
        }
        adoptedEntry = entry;
        rowHash = entry.hash;
        rowFilename = entry.path;
        rowToken = null;
        changed = true;
        continue;
      }
      const result = await removeOwnedArtifactFile(entry);
      if (result === "deferred" || result === "mismatch") {
        if (result === "mismatch") mismatch = true;
        remaining.push(entry);
      } else {
        if (rowToken === entry.token) rowToken = null;
        changed = true;
      }
    }
    let adopted: AnnualRecord | undefined;
    if (adoptedEntry && options.adopt) {
      await db.query(
        "update book_annuals set hash=$2,filename=$3,label=coalesce($4,label),placement_locked=true,placement_key=$5,bind_token=null,last_error=null,bind_cleanup=$6::jsonb,updated_at=now() where annual_id=$1",
        [
          annualId,
          adoptedEntry.hash,
          adoptedEntry.path,
          options.adopt.label,
          options.adopt.sortKey,
          JSON.stringify(remaining),
        ],
      );
      const updated = await readAnnual(db, annualId);
      if (!updated) throw Error("ANNUAL_NOT_FOUND");
      adopted = updated;
    } else if (changed) {
      if (rowHash === null && rowFilename === null && owner.komga_book_id === null) {
        await db.query(
          "update book_annuals set bind_token=$2, bind_cleanup=$3::jsonb where annual_id=$1",
          [annualId, rowToken, JSON.stringify(remaining)],
        );
      } else {
        await db.query("update book_annuals set bind_cleanup=$2::jsonb where annual_id=$1", [
          annualId,
          JSON.stringify(remaining),
        ]);
      }
    }
    if (options.guarded) {
      const guard = (
        await db.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as acquired", [
          annualSyncKey(parentTitle),
        ])
      ).rows[0] as { acquired: boolean } | undefined;
      if (guard?.acquired === true) throw Error("ANNUAL_LOCK_LOST");
      throwIfAborted(options.signal);
    }
    await db.query("commit");
    return {
      ...(adopted ? { adopted } : {}),
      pending: remaining.some((entry) => entry.artifact === "final"),
      ...(mismatch ? { mismatch } : {}),
    };
  } catch (error) {
    await db.query("rollback").catch(() => {});
    throw error;
  }
}

// Cleanup after a failed/aborted bind runs on the pool (the operation session
// may be gone). It removes only identity/hash-proven artifacts and persists a
// retry record + bind token whenever an artifact cannot be verified/removed.
async function cleanupFailedBindArtifacts(
  state: State,
  parentTitle: string,
  annualId: string,
  bindToken: string,
  hash: string,
  artifacts: { artifact: BindArtifactKind; path: string; identity: string }[],
) {
  try {
    await state.tx(async (cleanupDb) => {
      await cleanupDb.query("set local statement_timeout=0");
      await cleanupDb.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        ADVISORY_NAMESPACE + parentTitle,
      ]);
      const owner = (
        await cleanupDb.query(
          "select hash,filename,komga_book_id,bind_token,bind_cleanup from book_annuals where annual_id=$1 for update",
          [annualId],
        )
      ).rows[0] as
        | {
            hash: string | null;
            filename: string | null;
            komga_book_id: string | null;
            bind_token: string | null;
            bind_cleanup: unknown;
          }
        | undefined;
      if (!owner) return;
      let entries = parseBindCleanup(owner.bind_cleanup).filter(
        (entry) => entry.token !== bindToken,
      );
      const seen = new Set<string>();
      for (const artifact of artifacts) {
        if (seen.has(artifact.path)) continue;
        seen.add(artifact.path);
        const entry: BindCleanupEntry = { ...artifact, hash, token: bindToken };
        if (artifact.artifact === "final" && owner.filename === artifact.path) {
          entries = dropBindCleanupPath(entries, artifact.path);
          continue;
        }
        const result = await removeOwnedArtifactFile(entry);
        if (result === "deferred" || result === "mismatch")
          entries = upsertBindCleanupEntry(entries, entry);
        else entries = dropBindCleanupPath(entries, artifact.path);
      }
      let nextToken = owner.bind_token;
      if (owner.hash === null && owner.filename === null && owner.komga_book_id === null) {
        const pendingThisBind = entries.some((entry) => entry.token === bindToken);
        if (pendingThisBind) {
          if (owner.bind_token === null || owner.bind_token === bindToken)
            nextToken = bindToken;
        } else if (owner.bind_token === bindToken) {
          nextToken = null;
        }
      }
      await cleanupDb.query(
        "update book_annuals set bind_token=$2, bind_cleanup=$3::jsonb where annual_id=$1",
        [annualId, nextToken, JSON.stringify(entries)],
      );
    });
  } catch {
    // Keep the existing token/record when cleanup itself cannot reach the DB;
    // a later bind/sync reconciliation still has the persisted state.
  }
}

async function cleanupPendingBindArtifacts(
  db: Db,
  parentTitle: string,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const rows = (
    await db.query(
      "select annual_id from book_annuals where parent_title=$1 and bind_cleanup <> '[]'::jsonb order by annual_id",
      [parentTitle],
    )
  ).rows as { annual_id: string }[];
  for (const row of rows) {
    throwIfAborted(signal);
    await reconcileBindCleanup(db, parentTitle, row.annual_id, { signal, guarded: true });
  }
}

// Binds a managed annual from Downloads/Complete: validates the staged file,
// repacks pages with managed ComicInfo metadata, publishes once into the parent
// series folder, and records the installed filename/hash for worker Komga sync.
// File/remote work runs outside database transactions; retrying the same
// source after a verify/sync failure resumes verification idempotently.
export async function bindAnnual(
  state: State,
  storage: AnnualStorage,
  input: BindAnnualInput,
  options: { komga?: AnnualKomgaPublishClient; collection?: string } = {},
): Promise<AnnualRecord> {
  const id = cleanText(input.id, 120);
  if (!id || !ANNUAL_ID.test(id)) throw Error("ANNUAL_INVALID");
  const sourceName = cleanText(input.source, 260);
  if (!sourceName) throw Error("ANNUAL_INVALID");
  if (input.expectedHash !== undefined) {
    if (typeof input.expectedHash !== "string" || !HASH.test(input.expectedHash))
      throw Error("CHECKSUM");
  }
  const found = (
    await state.pool.query("select parent_title from book_annuals where annual_id=$1", [id])
  ).rows[0] as { parent_title: string } | undefined;
  if (!found) throw Error("ANNUAL_NOT_FOUND");
  return await withAnnualOperationLock(
    state,
    found.parent_title,
    async (signal, client) => {
      const db = client as unknown as Db;
      throwIfAborted(signal);
      const current = (await db.query(SELECT_ANNUAL + " where annual_id=$1", [id])).rows[0] as
        | Row
        | undefined;
      if (!current) throw Error("ANNUAL_NOT_FOUND");
      const record = mapRow(current);
      if (record.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
      if (record.sortKey === null) throw Error("ANNUAL_UNPLACED");
      const parent = (
        await db.query("select data from titles where id=$1", [found.parent_title])
      ).rows[0]?.data as Title | undefined;
      if (!parent) throw Error("ANNUAL_WRONG_SERIES");
      const inputLabel =
        input.label !== undefined ? validateAnnualLabel(input.label, record.annualNumber) : null;
      const effectiveLabel = inputLabel ?? record.label ?? undefined;
      const intake = await storage.intake(sourceName);
      const sourceBytes = await readBoundedFile(intake.path);
      if (!sourceBytes.length) throw Error("UNSAFE_FILE");
      const sourceHash = digest(sourceBytes);
      if (input.expectedHash !== undefined && input.expectedHash !== sourceHash)
        throw Error("CHECKSUM");
      const bookRecord = { ...record, sortKey: record.sortKey };
      const book = await repackAnnualBook(sourceBytes, parent, bookRecord, {
        ...(input.language ? { language: input.language } : {}),
        ...(input.crossover ? { crossover: input.crossover } : {}),
        ...(effectiveLabel ? { label: effectiveLabel } : {}),
      });
      const hash = digest(book);
      const alreadyBound =
        record.fileHash !== null || record.fileName !== null || record.komgaBookId !== null;
      let bound = record;
      if (alreadyBound && record.fileHash !== hash) throw Error("ANNUAL_DUPLICATE_FILE");
      let needsBind = !alreadyBound;
      const cleanupCheck = await reconcileBindCleanup(db, found.parent_title, id, {
        signal,
        guarded: true,
        ...(needsBind && record.sortKey !== null
          ? { adopt: { hash, sortKey: record.sortKey, label: inputLabel } }
          : {}),
      });
      if (cleanupCheck.adopted) {
        bound = cleanupCheck.adopted;
        needsBind = false;
      }
      if (needsBind && cleanupCheck.pending)
        throw Error(
          cleanupCheck.mismatch ? "ANNUAL_BIND_CLEANUP_MISMATCH" : "ANNUAL_BIND_CLEANUP_PENDING",
        );
      if (needsBind) {
        const duplicate = await db.query(
          "select 1 from assets where hash=$1 union all select 1 from book_annuals where hash=$1 and annual_id<>$2 limit 1",
          [hash, id],
        );
        if (duplicate.rowCount) throw Error("ANNUAL_DUPLICATE_FILE");
        const destination = annualBookPath(parent, bookRecord);
        const collision = await db.query(
          "select 1 from assets where title=$1 and filename is not null and lower(regexp_replace(filename,'^.*[\\\\/]',''))=lower($2) union all select 1 from book_annuals where parent_title=$1 and annual_id<>$3 and filename is not null and lower(regexp_replace(filename,'^.*[\\\\/]',''))=lower($2) limit 1",
          [found.parent_title, destination.name, id],
        );
        if (collision.rowCount) throw Error("ANNUAL_DUPLICATE_FILE");
        const stillActive = await db.query(
          "select state from book_annuals where annual_id=$1",
          [id],
        );
        if (stillActive.rows[0]?.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
        throwIfAborted(signal);
        const bindToken = randomUUID();
        await db.query("begin");
        try {
          await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
            ADVISORY_NAMESPACE + found.parent_title,
          ]);
          const claim = (
            await db.query("select state,hash,filename from book_annuals where annual_id=$1 for update", [
              id,
            ])
          ).rows[0] as { state: string; hash: string | null; filename: string | null } | undefined;
          if (!claim) throw Error("ANNUAL_NOT_FOUND");
          if (claim.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
          if (claim.hash !== null || claim.filename !== null)
            throw Error("ANNUAL_DUPLICATE_FILE");
          await db.query("update book_annuals set bind_token=$2 where annual_id=$1", [
            id,
            bindToken,
          ]);
          throwIfAborted(signal);
          const claimGuard = (
            await db.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as acquired", [
              annualSyncKey(found.parent_title),
            ])
          ).rows[0] as { acquired: boolean } | undefined;
          if (claimGuard?.acquired === true) throw Error("ANNUAL_LOCK_LOST");
          await db.query("commit");
        } catch (error) {
          await db.query("rollback").catch(() => {});
          throw error;
        }
        let tempPath: string | undefined;
        let publishedPath: string | undefined;
        let identity: string | null = null;
        let tempIdentity: string | null = null;
        try {
          throwIfAborted(signal);
          // Publish to a unique temporary name first so a stale bind can never
          // overwrite a newer commit at the final destination.
          tempPath = await storage.publish(
            destination.parts,
            "mm-annual-" + bindToken + ".tmp.cbz",
            book,
          );
          if (tempPath.length > 1024) throw Error("ANNUAL_INVALID");
          tempIdentity = await captureIdentity(tempPath);
          if (!tempIdentity) throw Error("ANNUAL_INVALID");
          throwIfAborted(signal);
          const stateAfterPublish = await db.query(
            "select state from book_annuals where annual_id=$1",
            [id],
          );
          if (stateAfterPublish.rows[0]?.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
          const finalPath = join(dirname(tempPath), destination.name);
          // Persist recovery intent before linking/publishing final facts. The
          // durable identity excludes ctime, so the pre-link temp identity also
          // matches the final hard link unless content/mtime/size changes.
          await runGuardedMutation(db, found.parent_title, signal, async () => {
            const intent = (
              await db.query(
                "select bind_token,bind_cleanup from book_annuals where annual_id=$1 for update",
                [id],
              )
            ).rows[0] as { bind_token: string | null; bind_cleanup: unknown } | undefined;
            if (!intent || intent.bind_token !== bindToken)
              throw Error("ANNUAL_DUPLICATE_FILE");
            let entries = parseBindCleanup(intent.bind_cleanup);
            entries = upsertBindCleanupEntry(entries, {
              artifact: "temp",
              path: tempPath!,
              identity: tempIdentity!,
              hash,
              token: bindToken,
            });
            entries = upsertBindCleanupEntry(entries, {
              artifact: "final",
              path: finalPath,
              identity: tempIdentity!,
              hash,
              token: bindToken,
            });
            await db.query(
              "update book_annuals set bind_cleanup=$2::jsonb where annual_id=$1",
              [id, JSON.stringify(entries)],
            );
          });
          throwIfAborted(signal);
          try {
            await link(tempPath, finalPath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "EEXIST")
              throw Error(signal?.aborted ? "ANNUAL_LOCK_LOST" : "ANNUAL_DUPLICATE_FILE");
            throw error;
          }
          publishedPath = finalPath;
          identity = (await captureIdentity(finalPath)) ?? tempIdentity;
          if (!identity) throw Error("ANNUAL_INVALID");
          // The hard link updates the shared inode metadata (ctime on NTFS);
          // recapture the post-link identity for any temp cleanup record.
          if (tempPath) tempIdentity = identity;
          throwIfAborted(signal);
          const tryRemoveTemp = async () => {
            if (!tempPath) return true;
            try {
              await unlink(tempPath);
              tempPath = undefined;
              return true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                tempPath = undefined;
                return true;
              }
              return false;
            }
          };
          if (!(await tryRemoveTemp())) {
            const deadline = Date.now() + TEMP_UNLINK_WAIT_MS;
            while (Date.now() < deadline) {
              throwIfAborted(signal);
              await new Promise((resolve) => setTimeout(resolve, 100));
              if (await tryRemoveTemp()) break;
            }
          }
          if (!tempPath) {
            // Unlinking the hard link updates the inode metadata again; refresh
            // the final identity after the link count drops.
            const refreshed = await captureIdentity(finalPath);
            if (refreshed) identity = refreshed;
          }
          throwIfAborted(signal);
          await db.query("begin");
          try {
            await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
              ADVISORY_NAMESPACE + found.parent_title,
            ]);
            const row = (
              await db.query(SELECT_ANNUAL + " where annual_id=$1 for update", [id])
            ).rows[0] as Row | undefined;
            if (!row) throw Error("ANNUAL_NOT_FOUND");
            const latest = mapRow(row);
            if (latest.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
            if (latest.sortKey === null) throw Error("ANNUAL_UNPLACED");
            if (latest.sortKey !== record.sortKey) throw Error("ANNUAL_PLACEMENT_CHANGED");
            const tokenRow = (
              await db.query(
                "select bind_token,bind_cleanup from book_annuals where annual_id=$1",
                [id],
              )
            ).rows[0] as { bind_token: string | null; bind_cleanup: unknown } | undefined;
            if (!tokenRow || tokenRow.bind_token !== bindToken)
              throw Error("ANNUAL_DUPLICATE_FILE");
            let nextCleanup = parseBindCleanup(tokenRow.bind_cleanup).filter(
              (entry) => entry.token !== bindToken,
            );
            if (tempPath && tempIdentity) {
              nextCleanup = upsertBindCleanupEntry(nextCleanup, {
                artifact: "temp",
                path: tempPath,
                identity: tempIdentity,
                hash,
                token: bindToken,
              });
            }
            if (
              latest.fileHash !== null ||
              latest.fileName !== null ||
              latest.komgaBookId !== null
            ) {
              if (latest.fileHash !== hash) throw Error("ANNUAL_DUPLICATE_FILE");
              bound = latest;
              await db.query("update book_annuals set bind_cleanup=$2::jsonb where annual_id=$1", [
                id,
                JSON.stringify(nextCleanup),
              ]);
            } else {
              await db.query(
                "update book_annuals set hash=$2,filename=$3,label=coalesce($4,label),placement_locked=true,placement_key=$5,bind_token=null,last_error=null,bind_cleanup=$6::jsonb,updated_at=now() where annual_id=$1",
                [
                  id,
                  hash,
                  publishedPath,
                  inputLabel,
                  latest.sortKey,
                  JSON.stringify(nextCleanup),
                ],
              );
              const updated = await readAnnual(db, id);
              if (!updated) throw Error("ANNUAL_NOT_FOUND");
              bound = updated;
            }
            throwIfAborted(signal);
            const bindGuard = (
              await db.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) as acquired", [
                annualSyncKey(found.parent_title),
              ])
            ).rows[0] as { acquired: boolean } | undefined;
            if (bindGuard?.acquired === true) throw Error("ANNUAL_LOCK_LOST");
            await db.query("commit");
          } catch (error) {
            await db.query("rollback").catch(() => {});
            throw error;
          }
        } catch (error) {
          const artifacts: {
            artifact: BindArtifactKind;
            path: string;
            identity: string;
          }[] = [];
          if (tempPath && tempIdentity)
            artifacts.push({ artifact: "temp", path: tempPath, identity: tempIdentity });
          if (publishedPath && identity)
            artifacts.push({ artifact: "final", path: publishedPath, identity });
          await cleanupFailedBindArtifacts(
            state,
            found.parent_title,
            id,
            bindToken,
            hash,
            artifacts,
          );
          throw error;
        }
      }
      throwIfAborted(signal);
      const fresh = await db.query("select state from book_annuals where annual_id=$1", [id]);
      if (fresh.rows[0]?.state !== "active") throw Error("ANNUAL_NOT_ACTIVE");
      const komga = options.komga ?? configuredKomga(storage);
      if (komga && bound.fileName) {
        const collection =
          options.collection ?? (parent.kind === "manga" ? "Manga" : "Comics");
        throwIfAborted(signal);
        await komga.verify(bound.fileName, collection);
        throwIfAborted(signal);
        await syncAnnualReadingStateLocked(
          db,
          komga,
          bound.parentTitle,
          { collection },
          signal,
          state.pool as unknown as Db,
        );
      }
      return bound;
    },
    { holdQueueOnLockLoss: false },
  );
}

function sameIds(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// Durable retry state lives in book_annuals.last_error (prefixed JSON) so
// transient Komga failures survive worker restarts without a schema change.
export const ANNUAL_SYNC_MAX_ATTEMPTS = 5;
export const ANNUAL_SYNC_RETRY_BASE_MS = 30_000;
export const ANNUAL_SYNC_RETRY_MAX_MS = 15 * 60_000;
const ANNUAL_SYNC_RETRY_PREFIX = "ANNUAL_SYNC_RETRY:";

export function annualSyncRetryDelayMs(attempt: number): number {
  const bounded = Math.min(Math.max(1, Math.trunc(attempt)), ANNUAL_SYNC_MAX_ATTEMPTS);
  return Math.min(
    ANNUAL_SYNC_RETRY_MAX_MS,
    ANNUAL_SYNC_RETRY_BASE_MS * 2 ** (bounded - 1),
  );
}

function annualSyncFailureCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && /^[A-Z_]{3,40}$/.test(code)) return code;
  return "ANNUAL_SYNC_FAILED";
}

function encodeAnnualSyncRetry(retry: AnnualSyncRetryState): string {
  return ANNUAL_SYNC_RETRY_PREFIX + JSON.stringify(retry);
}

function parseAnnualSyncRetry(value: unknown): AnnualSyncRetryState | undefined {
  if (typeof value !== "string" || !value.startsWith(ANNUAL_SYNC_RETRY_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(value.slice(ANNUAL_SYNC_RETRY_PREFIX.length)) as
      | Partial<AnnualSyncRetryState>
      | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    const attempts = parsed.attempts;
    if (
      typeof attempts !== "number" ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > 1000
    )
      return undefined;
    const error =
      typeof parsed.error === "string" && /^[A-Z_]{3,40}$/.test(parsed.error)
        ? parsed.error
        : "ANNUAL_SYNC_FAILED";
    let nextAt: string | null = null;
    if (parsed.nextAt !== null && parsed.nextAt !== undefined) {
      if (typeof parsed.nextAt !== "string" || Number.isNaN(Date.parse(parsed.nextAt)))
        return undefined;
      nextAt = new Date(parsed.nextAt).toISOString();
    }
    return { attempts, nextAt, error };
  } catch {
    return undefined;
  }
}

export async function annualSyncRetryState(
  state: State,
  rawParentTitle: string,
): Promise<AnnualSyncRetryState | undefined> {
  const parentTitle = validateParentKey(rawParentTitle);
  const result = await state.pool.query(
    "select last_error from book_annuals where parent_title=$1 and last_error like $2 order by annual_id limit 1",
    [parentTitle, ANNUAL_SYNC_RETRY_PREFIX + "%"],
  );
  return parseAnnualSyncRetry(result.rows[0]?.last_error);
}

async function recordAnnualSyncRetry(
  db: Db,
  parentTitle: string,
  attempt: number,
  error: unknown,
  now: Date,
  signal?: AbortSignal,
) {
  const attempts = Math.min(Math.max(1, Math.trunc(attempt)), ANNUAL_SYNC_MAX_ATTEMPTS);
  const exhausted = attempts >= ANNUAL_SYNC_MAX_ATTEMPTS;
  const marker = encodeAnnualSyncRetry({
    attempts,
    nextAt: exhausted
      ? null
      : new Date(now.getTime() + annualSyncRetryDelayMs(attempts)).toISOString(),
    error: annualSyncFailureCode(error),
  });
  await runGuardedMutation(db, parentTitle, signal, async () => {
    await db.query("update book_annuals set last_error=$2 where parent_title=$1", [
      parentTitle,
      marker,
    ]);
  });
}

async function clearAnnualSyncRetry(
  db: Db,
  parentTitle: string,
  signal?: AbortSignal,
) {
  await runGuardedMutation(db, parentTitle, signal, async () => {
    await db.query(
      "update book_annuals set last_error=null where parent_title=$1 and last_error like $2",
      [parentTitle, ANNUAL_SYNC_RETRY_PREFIX + "%"],
    );
  });
}

// True when a title has bound/installed annuals (including cancelled ones that
// still need Komga cleanup) or a tracked read list to reconcile.
export async function annualSyncNeeded(state: State, parentTitle: string): Promise<boolean> {
  parentTitle = validateParentKey(parentTitle);
  const result = await state.pool.query(
    "select 1 from book_annuals where parent_title=$1 and (filename is not null or komga_book_id is not null or bind_cleanup <> '[]'::jsonb) union all select 1 from komga_readlists where title=$1 and season=1 union all select 1 from komga_readlist_create where title=$1 and season=1 limit 1",
    [parentTitle],
  );
  return Boolean(result.rowCount);
}

export async function setAnnualStateAndSync(
  state: State,
  komga: AnnualKomgaSyncClient | undefined,
  rawId: string,
  next: AnnualState,
  options: { collection?: string } = {},
): Promise<AnnualRecord> {
  const id = validateAnnualId(rawId);
  const updated = await setAnnualState(state, id, next);
  if (komga) await syncAnnualReadingState(state, komga, updated.parentTitle, options);
  return updated;
}

async function recordReadListCleanup(
  poolDb: Db,
  parentTitle: string,
  name: string,
  komgaId: string,
) {
  try {
    await poolDb.query(
      "insert into komga_readlist_cleanup(title,season,name,komga_id) values($1,1,$2,$3) on conflict(komga_id) do nothing",
      [parentTitle, name, komgaId],
    );
  } catch {
    // Tombstone is best-effort if the database itself is unavailable.
  }
}

async function clearPendingReadListCreate(poolDb: Db, parentTitle: string, name: string) {
  try {
    await poolDb.query("delete from komga_readlist_create where title=$1 and season=1 and name=$2", [
      parentTitle,
      name,
    ]);
  } catch {
    // Recovery intent is best-effort cleared once the list is tracked/deleted.
  }
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    values.push(item);
  }
  return values;
}

function bookIdVersions(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  const versions: string[][] = [];
  for (const item of value) {
    const ids = stringArray(item);
    if (ids) versions.push(ids);
  }
  return versions;
}

function appendBookIdVersion(versions: string[][], ids: string[]): string[][] {
  if (versions.some((existing) => sameIds(existing, ids))) return versions;
  const next = [...versions, ids];
  return next.length > 32 ? next.slice(next.length - 32) : next;
}

async function compensateCreatedReadList(
  poolDb: Db,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  name: string,
  createdId: string,
) {
  let trackedId: string | null | undefined;
  try {
    const tracked = await poolDb.query(
      "select komga_id from komga_readlists where title=$1 and season=1 and name=$2",
      [parentTitle, name],
    );
    trackedId = tracked.rows[0]?.komga_id as string | null | undefined;
  } catch {
    trackedId = undefined;
  }
  if (trackedId !== createdId) {
    try {
      await komga.deleteReadList(createdId);
    } catch {
      await recordReadListCleanup(poolDb, parentTitle, name, createdId);
    }
  }
  await clearPendingReadListCreate(poolDb, parentTitle, name);
}

async function cleanupPendingReadLists(
  db: Db,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  collection: string,
  signal?: AbortSignal,
) {
  const rows = (
    await db.query(
      "select komga_id from komga_readlist_cleanup where title=$1 and season=1 order by created_at",
      [parentTitle],
    )
  ).rows as { komga_id: string }[];
  for (const row of rows) {
    throwIfAborted(signal);
    try {
      await komga.deleteReadList(row.komga_id);
    } catch (error) {
      // A 404/lost-response delete means the list may already be gone. Only
      // retain/propagate the error when the remote list still exists or the
      // listing itself failed.
      let alreadyGone = false;
      try {
        const libraryId = await komga.libraryId(collection);
        const lists = await komga.listReadLists(libraryId);
        alreadyGone = !lists.some((list) => list.id === row.komga_id);
      } catch {
        alreadyGone = false;
      }
      if (!alreadyGone) throw error;
    }
    throwIfAborted(signal);
    await runGuardedMutation(db, parentTitle, signal, async () => {
      await db.query("delete from komga_readlist_cleanup where komga_id=$1", [row.komga_id]);
    });
  }
}

async function resolveSeriesOrderDb(db: Db, parentTitle: string): Promise<ResolvedSeriesState> {
  const title = (await db.query("select data from titles where id=$1", [parentTitle])).rows[0]
    ?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const orderRows = (
    await db.query("select unit from reading_order where title=$1 order by unit", [parentTitle])
  ).rows as { unit: number }[];
  const units = orderRows.length ? orderRows.map((row) => Number(row.unit)) : (title.units ?? []);
  const annuals = await seriesAnnuals(db, parentTitle, false);
  const resolved = resolveSeriesReadingOrder({
    parentTitle,
    seriesName: title.name,
    seriesYear: title.year,
    issues: units,
    annuals,
  });
  return { ...resolved, records: annuals };
}

export type AnnualSyncOptions = {
  collection?: string;
  // Internal retry bookkeeping: scheduled retries advance the persisted attempt
  // counter and compute the next due time from the supplied clock.
  retryAttempt?: number;
  now?: Date;
};

// Serializes sync per parent series with an in-process queue and uses short
// pooled queries only; no pooled client is held across remote Komga calls.
export async function syncAnnualReadingState(
  state: State,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  options: AnnualSyncOptions = {},
): Promise<AnnualSyncResult> {
  return await withAnnualOperationLock(state, parentTitle, (signal, client) =>
    syncAnnualReadingStateLocked(
      client as unknown as Db,
      komga,
      parentTitle,
      options,
      signal,
      state.pool as unknown as Db,
    ),
  );
}

async function syncAnnualReadingStateLocked(
  db: Db,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  options: AnnualSyncOptions = {},
  signal?: AbortSignal,
  poolDb?: Db,
): Promise<AnnualSyncResult> {
  try {
    const result = await syncAnnualReadingStateCore(
      db,
      komga,
      parentTitle,
      options,
      signal,
      poolDb,
    );
    if (!signal?.aborted) await clearAnnualSyncRetry(db, parentTitle, signal);
    return result;
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (!signal?.aborted && code !== "ANNUAL_LOCK_LOST") {
      const attempt = Math.min(
        Math.max(1, Math.trunc(options.retryAttempt ?? 1)),
        ANNUAL_SYNC_MAX_ATTEMPTS,
      );
      await recordAnnualSyncRetry(
        db,
        parentTitle,
        attempt,
        error,
        options.now ?? new Date(),
        signal,
      ).catch(() => {});
    }
    throw error;
  }
}

// Reconciles due annual Komga sync retries with bounded exponential backoff.
// Callers (worker loop) run this off the main dispatch path; cross-process
// locking remains inside syncAnnualReadingState per title.
export async function reconcileAnnualSyncRetries(
  state: State,
  komga: AnnualKomgaSyncClient,
  options: { now?: Date; limit?: number; maxAttempts?: number } = {},
): Promise<AnnualSyncReconcileResult> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 25)), 100);
  const maxAttempts = Math.min(
    Math.max(1, Math.trunc(options.maxAttempts ?? ANNUAL_SYNC_MAX_ATTEMPTS)),
    ANNUAL_SYNC_MAX_ATTEMPTS,
  );
  const result: AnnualSyncReconcileResult = {
    examined: 0,
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    exhausted: 0,
  };
  const rows = (
    await state.pool.query(
      `select distinct on (parent_title) parent_title,last_error
       from book_annuals
       where last_error like $1
       order by parent_title,annual_id
       limit $2`,
      [ANNUAL_SYNC_RETRY_PREFIX + "%", limit],
    )
  ).rows as { parent_title: string; last_error: string }[];
  for (const row of rows) {
    result.examined++;
    const marker = parseAnnualSyncRetry(row.last_error);
    if (!marker) {
      result.skipped++;
      continue;
    }
    if (marker.attempts >= maxAttempts) {
      result.skipped++;
      result.exhausted++;
      continue;
    }
    if (marker.nextAt && Date.parse(marker.nextAt) > now.getTime()) {
      result.skipped++;
      continue;
    }
    result.attempted++;
    try {
      await syncAnnualReadingState(state, komga, row.parent_title, {
        retryAttempt: marker.attempts + 1,
        now,
      });
      result.succeeded++;
      await state.event("ANNUAL_SYNC_RECOVERED", undefined, "komga").catch(() => {});
    } catch (error) {
      result.failed++;
      const code = error instanceof Error ? error.message : "";
      const exhausted = code !== "ANNUAL_LOCK_LOST" && marker.attempts + 1 >= maxAttempts;
      if (exhausted) {
        result.exhausted++;
        await state.event("ANNUAL_SYNC_EXHAUSTED", undefined, "komga").catch(() => {});
      } else if (code !== "ANNUAL_LOCK_LOST") {
        await state.event("ANNUAL_SYNC_RETRY_FAILED", undefined, "komga").catch(() => {});
      }
    }
  }
  return result;
}

async function syncAnnualReadingStateCore(
  db: Db,
  komga: AnnualKomgaSyncClient,
  parentTitle: string,
  options: AnnualSyncOptions = {},
  signal?: AbortSignal,
  poolDb?: Db,
): Promise<AnnualSyncResult> {
  throwIfAborted(signal);
  const title = (await db.query("select data from titles where id=$1", [parentTitle])).rows[0]
    ?.data as Title | undefined;
  if (!title) throw Error("ANNUAL_WRONG_SERIES");
  const collection = options.collection ?? (title.kind === "manga" ? "Manga" : "Comics");
  await cleanupPendingBindArtifacts(db, parentTitle, signal);
  throwIfAborted(signal);
  await cleanupPendingReadLists(db, komga, parentTitle, collection, signal);
  throwIfAborted(signal);
  const resolved = await resolveSeriesOrderDb(db, parentTitle);
  throwIfAborted(signal);
  const records = resolved.records;
  if (!records.length) return { skipped: true, metadataPatched: [], metadataSkipped: [] };
  const recordById = new Map(records.map((annual) => [annual.id, annual]));
  const issueRows = (
    await db.query(
      "select a.unit,a.filename from reading_order ro join assets a on a.title=ro.title and a.season=1 and a.unit=ro.unit and a.state='available' where ro.title=$1 and a.filename is not null order by a.unit",
      [parentTitle],
    )
  ).rows as { unit: number; filename: string }[];
  throwIfAborted(signal);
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
  const expectedNames = [...new Set(expected)];
  throwIfAborted(signal);
  const bookIds = await komga.resolveBookIds(collection, expectedNames);
  throwIfAborted(signal);
  const missing = expectedNames.filter((filename) => !bookIds.has(filename));
  if (missing.length) {
    if (typeof komga.verify === "function") {
      for (const filename of missing) {
        throwIfAborted(signal);
        await komga.verify(filename, collection);
        throwIfAborted(signal);
      }
      const refreshed = await komga.resolveBookIds(collection, expectedNames);
      throwIfAborted(signal);
      for (const [filename, id] of refreshed) bookIds.set(filename, id);
    }
    if (expectedNames.some((filename) => !bookIds.has(filename))) throw Error("SCAN_PENDING");
  }
  throwIfAborted(signal);
  const issueBookIds = new Map<number, string>();
  const seenBookIds = new Map<string, string>();
  for (const row of issueRows) {
    const id = bookIds.get(String(row.filename));
    if (!id) continue;
    // Manga volume / whole-edition coverage can map several units to one file:
    // dedupe the repeated coverage to one Komga book and include it once.
    if (!seenBookIds.has(id)) seenBookIds.set(id, "issue:" + row.unit);
    issueBookIds.set(Number(row.unit), id);
  }
  const metadataPatched: string[] = [];
  const metadataSkipped: string[] = [];
  for (const slot of resolved.annuals) {
    const record = recordById.get(slot.id);
    if (!record || !availableAnnuals.has(record.id)) continue;
    const bookId =
      record.komgaBookId ?? (record.fileName ? bookIds.get(record.fileName) : undefined);
    if (!bookId) throw Error("SCAN_PENDING");
    if (seenBookIds.has(bookId)) throw Error("ANNUAL_DUPLICATE_FILE");
    seenBookIds.set(bookId, "annual:" + record.id);
    const mapping = komgaAnnualMapping(title, {
      id: record.id,
      annualNumber: record.annualNumber,
      year: record.year,
      sortKey: slot.sortKey,
      parentTitle: record.parentTitle,
      required: record.required,
      label: record.label ?? null,
    });
    const desiredTitle = mapping.book.title;
    const desiredSort = mapping.book.numberSort;
    if (
      record.komgaBookId === bookId &&
      record.komgaNumberSortLocked &&
      record.komgaNumberSort !== null &&
      Math.abs(record.komgaNumberSort - desiredSort) < 1e-9
    ) {
      metadataSkipped.push(record.id);
      continue;
    }
    throwIfAborted(signal);
    await komga.updateBookMetadata(bookId, {
      title: desiredTitle,
      numberSort: desiredSort,
      numberSortLock: true,
    });
    throwIfAborted(signal);
    await runGuardedMutation(db, parentTitle, signal, async () => {
      await db.query(
        "update book_annuals set komga_book_id=$2,komga_number_sort=$3,komga_number_sort_locked=true,updated_at=now() where annual_id=$1",
        [record.id, bookId, desiredSort],
      );
    });
    throwIfAborted(signal);
    metadataPatched.push(record.id);
  }
  const readListMapping = komgaSeriesReadList(title, resolved.slots);
  const name = readListMapping.name;
  const orderedBookIds: string[] = [];
  const orderedSeen = new Set<string>();
  let hasAnnualBook = false;
  for (const entry of readListMapping.entries) {
    if (entry.kind === "issue") {
      const unit = Number(entry.id.replace(/^issue:/, ""));
      const id = issueBookIds.get(unit);
      if (id && !orderedSeen.has(id)) {
        orderedSeen.add(id);
        orderedBookIds.push(id);
      }
      continue;
    }
    const record = recordById.get(entry.id);
    if (!record || !availableAnnuals.has(record.id)) continue;
    const id = record.komgaBookId ?? (record.fileName ? bookIds.get(record.fileName) : undefined);
    if (id && !orderedSeen.has(id)) {
      orderedSeen.add(id);
      orderedBookIds.push(id);
      hasAnnualBook = true;
    } else if (id) {
      hasAnnualBook = true;
    }
  }
  throwIfAborted(signal);
  const tracked = (
    await db.query(
      "select komga_id,book_ids from komga_readlists where title=$1 and season=1 and name=$2",
      [parentTitle, name],
    )
  ).rows[0] as { komga_id: string | null; book_ids: unknown } | undefined;
  const pendingCreate = (
    await db.query(
      "select book_ids,owned_book_ids from komga_readlist_create where title=$1 and season=1 and name=$2",
      [parentTitle, name],
    )
  ).rows[0] as { book_ids: unknown; owned_book_ids: unknown } | undefined;
  throwIfAborted(signal);
  if (!hasAnnualBook && !tracked && !pendingCreate)
    return { skipped: false, collection, metadataPatched, metadataSkipped };
  throwIfAborted(signal);
  const libraryId = await komga.libraryId(collection);
  throwIfAborted(signal);
  const lists = await komga.listReadLists(libraryId);
  throwIfAborted(signal);
  const remote = lists.find((list) => list.name === name);
  if (remote) {
    if (!tracked || !tracked.komga_id || tracked.komga_id !== remote.id) {
      const expected = pendingCreate ? stringArray(pendingCreate.book_ids) : undefined;
      const knownOwned = pendingCreate ? bookIdVersions(pendingCreate.owned_book_ids) : [];
      const remoteIds = (remote.bookIds ?? []).map(String);
      // Ownership requires an exact match to the current desired order, the
      // persisted pending order (legacy rows have empty owned history), or a
      // recorded manager-owned version. Never infer ownership from subsets.
      const remoteMatchesPending =
        pendingCreate &&
        expected &&
        remote.ordered === true &&
        (sameIds(remoteIds, expected) ||
          sameIds(remoteIds, orderedBookIds) ||
          knownOwned.some((version) => sameIds(remoteIds, version)));
      if (remoteMatchesPending) {
        // A prior sync crashed while this pending list intent existed before
        // tracking committed. Only proceed when remote content matches known
        // pending-owned content; otherwise preserve untracked/user list as a
        // conflict. Persist desired order + owned versions to pending BEFORE
        // mutating the remote list so every crash window remains recoverable.
        if (orderedBookIds.length === 0) {
          throwIfAborted(signal);
          await komga.deleteReadList(remote.id);
          throwIfAborted(signal);
          await runGuardedMutation(db, parentTitle, signal, async () => {
            await db.query(
              "delete from komga_readlist_create where title=$1 and season=1 and name=$2",
              [parentTitle, name],
            );
          });
          return {
            skipped: false,
            collection,
            metadataPatched,
            metadataSkipped,
            readList: { id: remote.id, name, bookIds: [], action: "deleted" },
          };
        }
        const needsRemoteUpdate = !sameIds(remoteIds, orderedBookIds);
        const needsPendingUpdate =
          !sameIds(expected, orderedBookIds) || needsRemoteUpdate || knownOwned.length === 0;
        if (needsPendingUpdate) {
          let nextOwned = knownOwned;
          nextOwned = appendBookIdVersion(nextOwned, expected!);
          nextOwned = appendBookIdVersion(nextOwned, remoteIds);
          nextOwned = appendBookIdVersion(nextOwned, orderedBookIds);
          throwIfAborted(signal);
          await runGuardedMutation(db, parentTitle, signal, async () => {
            await db.query(
              "update komga_readlist_create set book_ids=$3::jsonb, owned_book_ids=$4::jsonb, token=$5, created_at=now() where title=$1 and season=1 and name=$2",
              [
                parentTitle,
                name,
                JSON.stringify(orderedBookIds),
                JSON.stringify(nextOwned),
                randomUUID(),
              ],
            );
          });
          throwIfAborted(signal);
        }
        if (needsRemoteUpdate) {
          throwIfAborted(signal);
          await komga.updateReadList(remote.id, { ordered: true, bookIds: orderedBookIds });
          throwIfAborted(signal);
        }
        await runGuardedMutation(db, parentTitle, signal, async () => {
          await db.query(
            "insert into komga_readlists(title,season,name,komga_id,book_ids,synced_at) values($1,1,$2,$3,$4::jsonb,now()) on conflict(title,season,name) do update set komga_id=excluded.komga_id,book_ids=excluded.book_ids,synced_at=now()",
            [parentTitle, name, remote.id, JSON.stringify(orderedBookIds)],
          );
          await db.query(
            "delete from komga_readlist_create where title=$1 and season=1 and name=$2",
            [parentTitle, name],
          );
        });
        return {
          skipped: false,
          collection,
          metadataPatched,
          metadataSkipped,
          readList: { id: remote.id, name, bookIds: orderedBookIds, action: "created" },
        };
      }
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
    if (pendingCreate) {
      throwIfAborted(signal);
      await runGuardedMutation(db, parentTitle, signal, async () => {
        await db.query(
          "delete from komga_readlist_create where title=$1 and season=1 and name=$2",
          [parentTitle, name],
        );
      });
    }
    if (orderedBookIds.length === 0) {
      throwIfAborted(signal);
      await komga.deleteReadList(remote.id);
      throwIfAborted(signal);
      await runGuardedMutation(db, parentTitle, signal, async () => {
        await db.query("delete from komga_readlists where title=$1 and season=1 and name=$2", [
          parentTitle,
          name,
        ]);
      });
      return {
        skipped: false,
        collection,
        metadataPatched,
        metadataSkipped,
        readList: { id: remote.id, name, bookIds: [], action: "deleted" },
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
    throwIfAborted(signal);
    await komga.updateReadList(remote.id, { ordered: true, bookIds: orderedBookIds });
    throwIfAborted(signal);
    await runGuardedMutation(db, parentTitle, signal, async () => {
      await db.query(
        "insert into komga_readlists(title,season,name,komga_id,book_ids,synced_at) values($1,1,$2,$3,$4::jsonb,now()) on conflict(title,season,name) do update set komga_id=excluded.komga_id,book_ids=excluded.book_ids,synced_at=now()",
        [parentTitle, name, remote.id, JSON.stringify(orderedBookIds)],
      );
    });
    return {
      skipped: false,
      collection,
      metadataPatched,
      metadataSkipped,
      readList: { id: remote.id, name, bookIds: orderedBookIds, action: "updated" },
    };
  }
  if (pendingCreate) {
    throwIfAborted(signal);
    await runGuardedMutation(db, parentTitle, signal, async () => {
      await db.query(
        "delete from komga_readlist_create where title=$1 and season=1 and name=$2",
        [parentTitle, name],
      );
    });
  }
  if (orderedBookIds.length === 0) {
    if (tracked) {
      throwIfAborted(signal);
      await runGuardedMutation(db, parentTitle, signal, async () => {
        await db.query("delete from komga_readlists where title=$1 and season=1 and name=$2", [
          parentTitle,
          name,
        ]);
      });
      return {
        skipped: false,
        collection,
        metadataPatched,
        metadataSkipped,
        readList: { id: tracked.komga_id ?? "", name, bookIds: [], action: "deleted" },
      };
    }
    return { skipped: false, collection, metadataPatched, metadataSkipped };
  }
  throwIfAborted(signal);
  await runGuardedMutation(db, parentTitle, signal, async () => {
    await db.query(
      "insert into komga_readlist_create(title,season,name,book_ids,owned_book_ids,token) values($1,1,$2,$3::jsonb,$4::jsonb,$5) on conflict(title,season,name) do update set book_ids=excluded.book_ids,owned_book_ids=excluded.owned_book_ids,token=excluded.token,created_at=now()",
      [
        parentTitle,
        name,
        JSON.stringify(orderedBookIds),
        JSON.stringify([orderedBookIds]),
        randomUUID(),
      ],
    );
  });
  throwIfAborted(signal);
  const created = await komga.createReadList({ name, ordered: true, bookIds: orderedBookIds });
  const cleanupDb = poolDb ?? db;
  if (signal?.aborted) {
    // Lock was lost while createReadList was in flight. Compensate best-effort:
    // delete only the list this call just created if still untracked, then abort.
    await compensateCreatedReadList(cleanupDb, komga, parentTitle, name, created.id);
    throw Error("ANNUAL_LOCK_LOST");
  }
  try {
    throwIfAborted(signal);
    await runGuardedMutation(db, parentTitle, signal, async () => {
      await db.query(
        "insert into komga_readlists(title,season,name,komga_id,book_ids,synced_at) values($1,1,$2,$3,$4::jsonb,now()) on conflict(title,season,name) do update set komga_id=excluded.komga_id,book_ids=excluded.book_ids,synced_at=now()",
        [parentTitle, name, created.id, JSON.stringify(orderedBookIds)],
      );
      await db.query(
        "delete from komga_readlist_create where title=$1 and season=1 and name=$2",
        [parentTitle, name],
      );
    });
  } catch (error) {
    await compensateCreatedReadList(cleanupDb, komga, parentTitle, name, created.id);
    throw error;
  }
  return {
    skipped: false,
    collection,
    metadataPatched,
    metadataSkipped,
    readList: { id: created.id, name, bookIds: orderedBookIds, action: "created" },
  };
}
