import { createHash, randomBytes } from "node:crypto";
import type { State } from "./state";
import { ensureWebOwner, WEB_OWNER_ACTOR, type Queryable } from "./owner-channels";

export const SESSION_COOKIE = "mm_session";
export const PAIRING_TTL_MINUTES = 10;
export const PAIRING_MAX_ATTEMPTS = 5;
export const SESSION_TTL_DAYS = 30;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const hashToken = (value: string) => createHash("sha256").update(value).digest("hex");

export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatPairingCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

export function generatePairingCode(): string {
  const bytes = randomBytes(16);
  let code = "";
  for (let i = 0; i < 16; i++) code += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length];
  return code;
}

export function cleanLabel(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim().replace(/[\p{Cc}\p{Cf}]/gu, "") : "";
  return (value || "Phone").slice(0, 40);
}

export async function createPairingCode(
  state: State,
  options: { ttlMinutes?: number; maxAttempts?: number; now?: Date } = {},
) {
  const ttl = Math.min(60, Math.max(1, options.ttlMinutes ?? PAIRING_TTL_MINUTES));
  const maxAttempts = Math.min(20, Math.max(1, options.maxAttempts ?? PAIRING_MAX_ATTEMPTS));
  const now = options.now ?? new Date();
  const expiresAt = new Date(now.getTime() + ttl * 60_000);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generatePairingCode();
    const inserted = await state.pool.query(
      `insert into web_pairing_codes(code_hash,expires_at,max_attempts,created_at)
       values($1,$2,$3,$4) on conflict(code_hash) do nothing returning id`,
      [hashToken(code), expiresAt, maxAttempts, now],
    );
    if (inserted.rowCount) return { code: formatPairingCode(code), expiresAt, ttlMinutes: ttl };
  }
  throw Error("PAIRING_CODE_FAILED");
}

export async function redeemPairingCode(
  state: State,
  rawCode: string,
  label: unknown,
  options: { now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const normalized = normalizePairingCode(rawCode);
  if (!/^[A-Z2-9]{16}$/.test(normalized)) return undefined;
  const codeHash = hashToken(normalized);
  return state.tx(async (db) => {
    const row = (
      await db.query(
        "select id,attempts,max_attempts,expires_at,used_at from web_pairing_codes where code_hash=$1 for update",
        [codeHash],
      )
    ).rows[0] as
      | { id: string; attempts: number; max_attempts: number; expires_at: Date | string; used_at: Date | string | null }
      | undefined;
    if (!row) return undefined;
    const expired = new Date(row.expires_at).getTime() <= now.getTime();
    if (row.used_at || expired || Number(row.attempts) >= Number(row.max_attempts)) {
      await db.query("update web_pairing_codes set attempts=attempts+1 where id=$1", [row.id]);
      return undefined;
    }
    await db.query("update web_pairing_codes set used_at=$2 where id=$1", [row.id, now]);
    await ensureWebOwner(db, WEB_OWNER_ACTOR);
    const session = await createSessionIn(db, WEB_OWNER_ACTOR, cleanLabel(label), now);
    return session;
  });
}

async function createSessionIn(db: Queryable, actor: string, label: string, now: Date) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_DAYS * 86_400_000);
  const row = (
    await db.query(
      `insert into web_sessions(actor,token_hash,label,created_at,last_seen_at,expires_at)
       values($1,$2,$3,$4,$4,$5) returning id`,
      [actor, hashToken(token), label, now, expiresAt],
    )
  ).rows[0] as { id: string };
  return { token, sessionId: row.id, actor, label, expiresAt };
}

export async function createSession(state: State, actor: string, label: unknown, now = new Date()) {
  await ensureWebOwner(state.pool, actor);
  return createSessionIn(state.pool, actor, cleanLabel(label), now);
}

export type WebSession = {
  id: string;
  actor: string;
  label: string;
  expiresAt: Date;
  showTitles: boolean;
};

export async function authenticateSession(
  state: State,
  token: string,
  now = new Date(),
): Promise<WebSession | undefined> {
  if (!token || token.length < 20 || token.length > 200) return undefined;
  const result = await state.pool.query(
    `select s.id,s.actor,s.label,s.expires_at,s.revoked_at,oc.verified,oc.revoked_at as channel_revoked,oc.show_titles
     from web_sessions s join owner_channels oc on oc.actor=s.actor
     where s.token_hash=$1`,
    [hashToken(token)],
  );
  const row = result.rows[0] as
    | {
        id: string;
        actor: string;
        label: string;
        expires_at: Date | string;
        revoked_at: Date | string | null;
        verified: boolean;
        channel_revoked: Date | string | null;
        show_titles: boolean;
      }
    | undefined;
  if (!row || row.revoked_at || row.channel_revoked || !row.verified) {
    if (row) await state.pool.query("delete from web_push_subscriptions where session_id=$1", [row.id]);
    return undefined;
  }
  if (new Date(row.expires_at).getTime() <= now.getTime()) {
    await state.pool.query("delete from web_push_subscriptions where session_id=$1", [row.id]);
    return undefined;
  }
  await state.pool.query("update web_sessions set last_seen_at=$2 where id=$1", [row.id, now]);
  return {
    id: row.id,
    actor: row.actor,
    label: row.label,
    expiresAt: new Date(row.expires_at),
    showTitles: Boolean(row.show_titles),
  };
}

export function sessionCookie(token: string, maxAgeSeconds = SESSION_TTL_DAYS * 86_400) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

export async function revokeSession(state: State, id: string): Promise<boolean> {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return false;
  return state.tx(async (db) => {
    const result = await db.query(
      "update web_sessions set revoked_at=now() where id=$1 and revoked_at is null returning id",
      [id],
    );
    if (!result.rowCount) return false;
    await db.query("delete from web_push_subscriptions where session_id=$1", [id]);
    await db.query("select pg_notify('web_session_revoked',$1)", [id]);
    return true;
  });
}

export async function revokeAllSessions(state: State, actor = WEB_OWNER_ACTOR): Promise<number> {
  return state.tx(async (db) => {
    const result = await db.query(
      "update web_sessions set revoked_at=now() where actor=$1 and revoked_at is null returning id",
      [actor],
    );
    await db.query(
      "delete from web_push_subscriptions where session_id in (select id from web_sessions where actor=$1)",
      [actor],
    );
    await db.query("select pg_notify('web_sessions_revoked',$1)", [actor]);
    return result.rowCount ?? 0;
  });
}

export async function sessionActive(state: State, sessionId: string): Promise<boolean> {
  const result = await state.pool.query(
    `select 1 from web_sessions s join owner_channels oc on oc.actor=s.actor
     where s.id=$1 and s.revoked_at is null and s.expires_at>now()
       and oc.verified and oc.revoked_at is null limit 1`,
    [sessionId],
  );
  return Boolean(result.rowCount);
}

const protectedWebRow = `not (
  (o.mid = (select c.context->>'choicesMid' from conversations c where c.actor=o.actor)
    and exists (
      select 1 from conversations c where c.actor=o.actor
        and jsonb_typeof(c.context->'choices')='array'
        and jsonb_array_length(c.context->'choices')>0
    ))
  or exists (
    select 1 from comic_intake_questions q
    where q.actor=o.actor and q.mid=o.mid and q.asked_at is not null
  )
  or (o.direction='out' and exists (
    select 1 from conversations c
    where c.actor=o.actor and c.context->'pendingMediaChoice'->>'mid'=o.mid
  ))
  or (o.request is not null and exists (
    select 1 from requests r left join searches s on s.request=r.id
    where r.id=o.request and (not r.notified or s.phase in ('searching','waiting','review','transferring'))
  ))
)`;

const fullyDeliveredOutbound = `o.direction='out' and (
  o.state='sent' or (
    exists (select 1 from web_sessions s where s.actor=o.actor and s.revoked_at is null and s.expires_at>now())
    and not exists (
      select 1 from web_sessions s
      where s.actor=o.actor and s.revoked_at is null and s.expires_at>now()
        and not exists (
          select 1 from web_deliveries d
          where d.outbox_id=o.id and d.session_id=s.id
            and (d.live_delivered_at is not null or d.push_state in ('sent','skipped'))
        )
    )
  )
)`;

export async function pruneWebState(state: State): Promise<void> {
  await state.pool.query(
    "delete from web_push_subscriptions where session_id in (select id from web_sessions where revoked_at is not null or expires_at<=now())",
  );
  await state.pool.query(
    "delete from web_deliveries where session_id in (select id from web_sessions where revoked_at is not null or expires_at<=now())",
  );
  await state.pool.query(
    `delete from web_outbox o
     where o.id in (
       select id from (
         select id, row_number() over (partition by actor order by id desc) rn from web_outbox
       ) ranked where rn > 200
     )
     and ${fullyDeliveredOutbound}
     and ${protectedWebRow}`,
  );
  await state.pool.query(
    `delete from web_outbox o
     where o.created < now() - interval '30 days' and ${protectedWebRow}`,
  );
  await state.pool.query(
    `delete from web_sessions
     where (revoked_at is not null and revoked_at < now() - interval '1 day')
        or expires_at < now() - interval '1 day'`,
  );
  await state.pool.query(
    "delete from web_pairing_codes where expires_at < now() - interval '1 day'",
  );
}

export async function listSessions(state: State, actor = WEB_OWNER_ACTOR) {
  const result = await state.pool.query(
    `select id,actor,label,created_at,last_seen_at,expires_at,revoked_at
     from web_sessions where actor=$1 order by created_at desc limit 100`,
    [actor],
  );
  return result.rows as Array<{
    id: string;
    actor: string;
    label: string;
    created_at: Date | string;
    last_seen_at: Date | string | null;
    expires_at: Date | string;
    revoked_at: Date | string | null;
  }>;
}
