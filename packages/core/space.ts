import type { State } from "./state";
import { capacity, lowSpace, safetyReserve, type Storage } from "./storage";

// Unknown-size downloads are capped at the free space above the safety reserve,
// and never above this hard ceiling. Unknown totals for other active/queued
// downloads reserve this same ceiling so a new start fails closed.
export const UNKNOWN_DOWNLOAD_BYTES = 128 * 2 ** 30;

export async function otherDownloadBytes(state: State | undefined, excludeAsset?: string) {
  if (!state?.pool?.query) return 0;
  try {
    const result = await state.pool.query(
      `select a.asset,a.progress,coalesce((d.release->>'bytes')::bigint,0) as total
       from acquisition_steps a
       join discoveries d on d.request=a.request and d.key=a.key
       where a.state in ('planned','downloading','checking','staging','preparing','predownloading','prestop')
         and ($1::uuid is null or a.asset<>$1)`,
      [excludeAsset ?? null],
    );
    let sum = 0;
    for (const row of result.rows as { progress?: unknown; total?: unknown }[]) {
      const total = Number(row.total ?? 0);
      const progress = Number(row.progress ?? 0);
      if (Number.isSafeInteger(total) && total > 0)
        sum += Math.max(0, total - (Number.isFinite(progress) ? progress : 0));
      else sum += UNKNOWN_DOWNLOAD_BYTES;
    }
    return sum;
  } catch {
    return 0;
  }
}

export async function ensureDownloadSpace(
  storage: Storage,
  state: State | undefined,
  needed: number,
  options?: { excludeAsset?: string; reserved?: number },
) {
  const free = (await storage.verify()).free;
  const others = await otherDownloadBytes(state, options?.excludeAsset);
  capacity(free, needed, others + (options?.reserved ?? 0));
  return { free, others };
}

export async function unknownDownloadLimit(
  storage: Storage,
  state: State | undefined,
  options?: { excludeAsset?: string },
) {
  const free = (await storage.verify()).free;
  const others = await otherDownloadBytes(state, options?.excludeAsset);
  const reserve = safetyReserve();
  const available = free - others - reserve;
  if (!Number.isSafeInteger(available) || available < 1)
    throw lowSpace(UNKNOWN_DOWNLOAD_BYTES + others + reserve, free);
  return Math.min(UNKNOWN_DOWNLOAD_BYTES, available);
}
