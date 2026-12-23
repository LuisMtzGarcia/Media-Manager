import type { State } from "./state";

export const PIXELDRAIN_BUDGET_BYTES = 6_000_000_000;
export const PIXELDRAIN_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PIXELDRAIN_BUDGET_ERROR = "PIXELDRAIN_BUDGET";

type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

function envInteger(
  env: NodeJS.ProcessEnv,
  names: string[],
): number | undefined {
  for (const name of names) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") continue;
    if (!/^\d{1,15}$/.test(raw.trim())) throw Error("PIXELDRAIN_BUDGET_CONFIG");
    const value = Number(raw.trim());
    if (!Number.isSafeInteger(value)) throw Error("PIXELDRAIN_BUDGET_CONFIG");
    return value;
  }
  return undefined;
}

export function pixelDrainBudgetConfig(env: NodeJS.ProcessEnv = process.env) {
  const requested = envInteger(env, [
    "PIXELDRAIN_BUDGET_BYTES",
    "PIXELDRAIN_BUDGET_LIMIT_BYTES",
    "PIXELDRAIN_ROLLING_LIMIT_BYTES",
    "PIXELDRAIN_DAILY_LIMIT_BYTES",
  ]);
  const headroom = envInteger(env, [
    "PIXELDRAIN_BUDGET_HEADROOM_BYTES",
    "PIXELDRAIN_BUDGET_HEADROOM",
  ]);
  const ceilingBytes = Math.min(requested ?? PIXELDRAIN_BUDGET_BYTES, PIXELDRAIN_BUDGET_BYTES);
  const headroomBytes = headroom ?? 0;
  return {
    ceilingBytes,
    headroomBytes,
    limitBytes: Math.max(0, ceilingBytes - headroomBytes),
    windowMs: PIXELDRAIN_BUDGET_WINDOW_MS,
  };
}

function timestamp(value: Date | undefined) {
  const date = value ?? new Date();
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw Error("BAD_TIMESTAMP");
  return date;
}

function budgetKey(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(value))
    throw Error("BAD_BUDGET_KEY");
  return value;
}

export type PixelDrainBudgetReservation = {
  key: string;
  bytes: number;
  added: number;
  activeBytes: number;
  limitBytes: number;
  expiresAt: Date;
};

export async function reservePixelDrainBudget(
  state: Pick<State, "tx">,
  input: {
    key: string;
    bytes: number;
    now?: Date;
    env?: NodeJS.ProcessEnv;
    limitBytes?: number;
  },
): Promise<PixelDrainBudgetReservation> {
  const key = budgetKey(input.key);
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 1 || input.bytes > PIXELDRAIN_BUDGET_BYTES)
    throw Error("BAD_BUDGET_SIZE");
  const now = timestamp(input.now);
  const config = pixelDrainBudgetConfig(input.env ?? process.env);
  const limitBytes =
    input.limitBytes === undefined
      ? config.limitBytes
      : Math.max(0, Math.min(input.limitBytes, config.ceilingBytes - config.headroomBytes));
  return state.tx(async (db: Queryable) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended('pixeldrain-budget', 61))");
    await db.query("delete from pixeldrain_budget where expires_at <= $1", [now]);
    const existing = (
      await db.query("select bytes,expires_at from pixeldrain_budget where key=$1 for update", [key])
    ).rows[0];
    const current = existing ? Number(existing.bytes) : 0;
    const active = Number(
      (
        await db.query(
          "select coalesce(sum(bytes),0)::bigint as total from pixeldrain_budget",
          [],
        )
      ).rows[0]?.total ?? 0,
    );
    if (current >= input.bytes) {
      const expiresAt = new Date(
        Math.max(new Date(existing.expires_at).getTime(), now.getTime() + PIXELDRAIN_BUDGET_WINDOW_MS),
      );
      await db.query("update pixeldrain_budget set expires_at=$2,updated_at=$3 where key=$1", [
        key,
        expiresAt,
        now,
      ]);
      return {
        key,
        bytes: current,
        added: 0,
        activeBytes: active,
        limitBytes,
        expiresAt,
      };
    }
    const added = input.bytes - current;
    if (active + added > limitBytes) throw Error(PIXELDRAIN_BUDGET_ERROR);
    const expiresAt = new Date(now.getTime() + PIXELDRAIN_BUDGET_WINDOW_MS);
    if (existing) {
      await db.query(
        "update pixeldrain_budget set bytes=$2,expires_at=greatest(expires_at,$3),updated_at=$4 where key=$1",
        [key, input.bytes, expiresAt, now],
      );
    } else {
      await db.query(
        "insert into pixeldrain_budget(key,bytes,expires_at,created_at,updated_at) values($1,$2,$3,$4,$4)",
        [key, input.bytes, expiresAt, now],
      );
    }
    return {
      key,
      bytes: input.bytes,
      added,
      activeBytes: active + added,
      limitBytes,
      expiresAt,
    };
  });
}

export async function finalizePixelDrainBudget(
  state: Pick<State, "tx">,
  input: { key: string; usedBytes: number; now?: Date },
): Promise<{ key: string; bytes: number; released: number }> {
  const key = budgetKey(input.key);
  if (
    !Number.isSafeInteger(input.usedBytes) ||
    input.usedBytes < 0 ||
    input.usedBytes > PIXELDRAIN_BUDGET_BYTES
  )
    throw Error("BAD_BUDGET_SIZE");
  const now = timestamp(input.now);
  return state.tx(async (db: Queryable) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended('pixeldrain-budget', 61))");
    const existing = (
      await db.query("select bytes from pixeldrain_budget where key=$1 for update", [key])
    ).rows[0];
    if (!existing) return { key, bytes: 0, released: 0 };
    const current = Number(existing.bytes);
    const keep = Math.max(0, Math.min(current, input.usedBytes));
    if (keep === 0) await db.query("delete from pixeldrain_budget where key=$1", [key]);
    else if (keep < current)
      await db.query("update pixeldrain_budget set bytes=$2,updated_at=$3 where key=$1", [
        key,
        keep,
        now,
      ]);
    return { key, bytes: keep, released: current - keep };
  });
}
