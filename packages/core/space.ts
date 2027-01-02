import type { State } from "./state";
import { lowSpace, safetyReserve, type Storage } from "./storage";

export const UNKNOWN_DOWNLOAD_BYTES = 128 * 2 ** 30;
export const DEFAULT_COMIC_ESTIMATE_BYTES = 64 * 2 ** 20;
export const DEFAULT_VIDEO_ESTIMATE_BYTES = 8 * 2 ** 30;
const ACTIVE_STATES =
  "('planned','downloading','checking','staging','preparing','predownloading')";
const INACTIVE_ERRORS = "('OWNER_PAUSED','APP_STOPPED','CANCELLED','REVOKED','REJECTED')";

function positiveEnv(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function nonNegativeEnv(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}
export function estimateBytes(kind?: string) {
  return kind === "comic" || kind === "manga"
    ? positiveEnv("MM_ESTIMATE_COMIC_BYTES", DEFAULT_COMIC_ESTIMATE_BYTES)
    : positiveEnv("MM_ESTIMATE_VIDEO_BYTES", DEFAULT_VIDEO_ESTIMATE_BYTES);
}
function abandonMinutes() {
  return positiveEnv("MM_ADMISSION_ABANDON_MINUTES", 60);
}
function maxBypasses() {
  return nonNegativeEnv("MM_ADMISSION_MAX_BYPASSES", 3);
}
function remainingOf(row: { progress?: unknown; reserved_bytes?: unknown; kind?: unknown }) {
  const progress = Number(row.progress ?? 0);
  const reserved = Number(row.reserved_bytes ?? 0);
  const total =
    Number.isSafeInteger(reserved) && reserved > 0 ? reserved : estimateBytes(String(row.kind ?? ""));
  return Math.max(0, total - (Number.isFinite(progress) ? progress : 0));
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes >= 2 ** 30) return (bytes / 2 ** 30).toFixed(1) + " GB";
  if (bytes >= 2 ** 20) return (bytes / 2 ** 20).toFixed(1) + " MB";
  if (bytes >= 2 ** 10) return (bytes / 2 ** 10).toFixed(1) + " KB";
  return bytes + " bytes";
}
export type OlderTransferWait = Error & {
  code: "TRANSFER_BUSY";
  reason: "WAITING_FOR_OLDER";
  older: string;
  olderRequest?: string;
  olderBytes: number;
  needed: number;
  free: number;
};
export function waitingForOlder(
  older: { asset: string; request?: string },
  olderBytes: number,
  needed: number,
  free: number,
): OlderTransferWait {
  const label = (older.request || older.asset).slice(0, 8);
  const error = Error(
    "Waiting for older queued transfer " +
      label +
      " (" +
      formatBytes(olderBytes) +
      " remaining) to be admitted first; free space " +
      formatBytes(free) +
      ", this transfer requires " +
      formatBytes(needed) +
      ".",
  ) as OlderTransferWait;
  error.code = "TRANSFER_BUSY";
  error.reason = "WAITING_FOR_OLDER";
  error.older = older.asset;
  if (older.request) error.olderRequest = older.request;
  error.olderBytes = olderBytes;
  error.needed = needed;
  error.free = free;
  return error;
}

export type AdmitOptions = {
  asset?: string;
  kind?: string;
  bytes?: number;
  progress?: number;
};

export async function admitDownload(
  storage: Storage,
  state: State | undefined,
  options: AdmitOptions,
) {
  const free = (await storage.verify()).free;
  const reserve = safetyReserve();
  const needed =
    options.bytes !== undefined && Number.isSafeInteger(options.bytes) && options.bytes >= 0
      ? Math.max(0, options.bytes - Math.max(0, options.progress ?? 0))
      : estimateBytes(options.kind);
  if (!state?.pool?.query || !state.tx) {
    if (!Number.isSafeInteger(free) || free - needed < reserve)
      throw lowSpace(needed + reserve, free);
    return {
      free,
      reserved: 0,
      needed,
      ...(options.bytes === undefined
        ? { limit: Math.min(UNKNOWN_DOWNLOAD_BYTES, free - reserve) }
        : {}),
    };
  }
  try {
    const result = await state.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(887711)");
      const abandon = abandonMinutes();
      await db.query(
        `update acquisition_steps a set admitted_at=null,reserved_bytes=null
         where a.admitted_at is not null and (
           a.state not in ${ACTIVE_STATES}
           or coalesce(a.error,'') in ${INACTIVE_ERRORS}
           or a.changed < now() - ($1::int * interval '1 minute')
         )`,
        [abandon],
      );
      const active = await db.query(
        `select a.asset,a.progress,a.reserved_bytes,t.data->>'kind' as kind
         from acquisition_steps a
         join requests r on r.id=a.request
         join titles t on t.id=r.title
         where a.admitted_at is not null and ($1::uuid is null or a.asset<>$1)
           and a.state in ${ACTIVE_STATES}
           and coalesce(a.error,'') not in ${INACTIVE_ERRORS}
           and a.changed >= now() - ($2::int * interval '1 minute')`,
        [options.asset ?? null, abandon],
      );
      let reserved = 0;
      for (const row of active.rows as { progress?: unknown; reserved_bytes?: unknown; kind?: unknown }[])
        reserved += remainingOf(row);
      const current = options.asset
        ? (
            await db.query(
              "select admitted_at,changed,progress,reserved_bytes from acquisition_steps where asset=$1",
              [options.asset],
            )
          ).rows[0] as
            | { admitted_at?: unknown; changed?: unknown; progress?: unknown; reserved_bytes?: unknown }
            | undefined
        : undefined;
      const alreadyAdmitted = current?.admitted_at !== null && current?.admitted_at !== undefined;
      if (!alreadyAdmitted && current?.changed !== undefined) {
        const older = await db.query(
          `select a.asset,a.request,a.changed,a.progress,a.admission_bypasses,
                  coalesce((d.release->>'bytes')::bigint,0) as total,
                  t.data->>'kind' as kind
           from acquisition_steps a
           join requests r on r.id=a.request
           join titles t on t.id=r.title
           join searches s on s.request=a.request
           left join discoveries d on d.request=a.request and d.key=a.key
           where a.asset<>$1 and a.admitted_at is null
             and a.state in ('planned','preparing','predownloading','downloading','checking','staging')
             and coalesce(a.error,'') not in ${INACTIVE_ERRORS}
             and a.changed >= now() - ($2::int * interval '1 minute')
             and s.phase='transferring' and s.enabled and s.expires>now()
             and not exists (
               select 1 from search_log l
               where l.request=s.request and l.code='ACQUISITION_DISABLED'
             )
             and (a.changed < $3 or (a.changed = $3 and a.asset < $1))
           order by a.changed asc, a.asset asc limit 100`,
          [options.asset, abandon, current.changed],
        );
        const bypassLimit = maxBypasses();
        const bypassed: string[] = [];
        for (const row of older.rows as {
          asset: string;
          request?: string;
          progress?: unknown;
          admission_bypasses?: unknown;
          total?: unknown;
          kind?: unknown;
        }[]) {
          const total = Number(row.total ?? 0);
          const progress = Number(row.progress ?? 0);
          const remaining =
            Number.isSafeInteger(total) && total > 0
              ? Math.max(0, total - (Number.isFinite(progress) ? progress : 0))
              : estimateBytes(String(row.kind ?? ""));
          const fits = free - reserved - remaining >= reserve;
          if (fits || Number(row.admission_bypasses ?? 0) >= bypassLimit)
            return {
              denied: true as const,
              reason: "WAITING_FOR_OLDER" as const,
              older: { asset: row.asset, ...(row.request ? { request: row.request } : {}) },
              olderBytes: remaining,
              needed,
              reserved,
              free,
            };
          bypassed.push(row.asset);
        }
        if (!Number.isSafeInteger(free) || free - reserved - needed < reserve)
          return { denied: true as const, reason: "LOW_SPACE" as const, needed, reserved, free };
        if (options.asset) {
          await db.query(
            "update acquisition_steps set admitted_at=now(),reserved_bytes=$2,admission_bypasses=0,changed=now() where asset=$1",
            [options.asset, options.bytes ?? needed],
          );
          if (bypassed.length)
            await db.query(
              "update acquisition_steps set admission_bypasses=admission_bypasses+1 where asset=any($1::uuid[])",
              [bypassed],
            );
        }
      } else {
        if (!Number.isSafeInteger(free) || free - reserved - needed < reserve) {
          if (options.asset)
            await db.query(
              "update acquisition_steps set admitted_at=null,reserved_bytes=null where asset=$1",
              [options.asset],
            );
          return { denied: true as const, reason: "LOW_SPACE" as const, needed, reserved, free };
        }
        if (options.asset)
          await db.query(
            "update acquisition_steps set admitted_at=now(),reserved_bytes=$2,changed=now() where asset=$1",
            [options.asset, options.bytes ?? needed],
          );
      }
      return {
        free,
        reserved,
        needed,
        ...(options.bytes === undefined
          ? { limit: Math.min(UNKNOWN_DOWNLOAD_BYTES, free - reserved - reserve) }
          : {}),
      };
    });
    if ("denied" in result) {
      if (result.reason === "WAITING_FOR_OLDER")
        throw waitingForOlder(result.older, result.olderBytes, result.needed, result.free);
      throw lowSpace(result.needed + result.reserved + reserve, result.free);
    }
    return result;
  } catch (error) {
    if (error instanceof Error) {
      const code = error as { code?: string; reason?: string };
      if (code.code === "LOW_SPACE" || code.reason === "WAITING_FOR_OLDER") throw error;
    }
    throw lowSpace(needed + reserve, free);
  }
}

export async function correctDownloadSize(
  storage: Storage,
  state: State | undefined,
  asset: string | undefined,
  bytes: number,
  options?: { progress?: number; kind?: string },
) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error("BAD_MANIFEST");
  const free = (await storage.verify()).free;
  const reserve = safetyReserve();
  const remaining = Math.max(0, bytes - Math.max(0, options?.progress ?? 0));
  if (!state?.pool?.query || !state.tx) {
    if (!Number.isSafeInteger(free) || free - remaining < reserve)
      throw lowSpace(remaining + reserve, free);
    return { free, reserved: 0, needed: remaining };
  }
  try {
    const result = await state.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(887711)");
      const abandon = abandonMinutes();
      await db.query(
        `update acquisition_steps a set admitted_at=null,reserved_bytes=null
         where a.admitted_at is not null and (
           a.state not in ${ACTIVE_STATES}
           or coalesce(a.error,'') in ${INACTIVE_ERRORS}
           or a.changed < now() - ($1::int * interval '1 minute')
         )`,
        [abandon],
      );
      const active = await db.query(
        `select a.asset,a.progress,a.reserved_bytes,t.data->>'kind' as kind
         from acquisition_steps a
         join requests r on r.id=a.request
         join titles t on t.id=r.title
         where a.admitted_at is not null and ($1::uuid is null or a.asset<>$1)
           and a.state in ${ACTIVE_STATES}
           and coalesce(a.error,'') not in ${INACTIVE_ERRORS}
           and a.changed >= now() - ($2::int * interval '1 minute')`,
        [asset ?? null, abandon],
      );
      let reserved = 0;
      for (const row of active.rows as { progress?: unknown; reserved_bytes?: unknown; kind?: unknown }[])
        reserved += remainingOf(row);
      if (!Number.isSafeInteger(free) || free - reserved - remaining < reserve) {
        if (asset)
          await db.query(
            "update acquisition_steps set admitted_at=null,reserved_bytes=null where asset=$1",
            [asset],
          );
        return { denied: true as const, free, reserved, needed: remaining };
      }
      if (asset)
        await db.query(
          "update acquisition_steps set admitted_at=coalesce(admitted_at,now()),reserved_bytes=$2,changed=now() where asset=$1",
          [asset, bytes],
        );
      return { free, reserved, needed: remaining };
    });
    if ("denied" in result) throw lowSpace(result.needed + result.reserved + reserve, result.free);
    return result;
  } catch (error) {
    if (error instanceof Error && (error as { code?: string }).code === "LOW_SPACE") throw error;
    throw lowSpace(remaining + reserve, free);
  }
}

export async function releaseAdmission(state: State | undefined, asset: string | undefined) {
  if (!state?.pool?.query || !asset) return;
  await state.pool
    .query("update acquisition_steps set admitted_at=null,reserved_bytes=null where asset=$1", [asset])
    .catch(() => undefined);
}
