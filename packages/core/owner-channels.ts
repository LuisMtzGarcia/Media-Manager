import type { Pool, PoolClient } from "pg";

export type Queryable = Pick<Pool | PoolClient, "query">;
export type OwnerChannel = {
  actor: string;
  channel: "telegram" | "web";
  verified: boolean;
  approval_rights: boolean;
  revoked_at: Date | string | null;
  show_titles: boolean;
};

export const WEB_OWNER_ACTOR = "web:owner";

export async function hasApprovalRights(db: Queryable, actor: string): Promise<boolean> {
  if (!actor || actor === "local") return false;
  const result = await db.query(
    "select 1 from owner_channels where actor=$1 and verified and approval_rights and revoked_at is null limit 1",
    [actor],
  );
  return Boolean(result.rowCount);
}

export async function ensureTelegramOwner(db: Queryable, actor: string): Promise<void> {
  if (!/^telegram:[0-9]+$/.test(actor)) return;
  await db.query(
    `insert into owner_channels(actor,channel,verified,approval_rights,verified_at)
     values($1,'telegram',true,true,now())
     on conflict(actor) do update set verified=true,approval_rights=true,revoked_at=null,
       verified_at=coalesce(owner_channels.verified_at,now())`,
    [actor],
  );
}

export async function ensureWebOwner(db: Queryable, actor = WEB_OWNER_ACTOR): Promise<void> {
  await db.query(
    `insert into owner_channels(actor,channel,verified,approval_rights,verified_at)
     values($1,'web',true,true,now())
     on conflict(actor) do update set verified=true,approval_rights=true,
       verified_at=coalesce(owner_channels.verified_at,now())`,
    [actor],
  );
}

export async function ownerChannel(db: Queryable, actor: string): Promise<OwnerChannel | undefined> {
  const result = await db.query(
    "select actor,channel,verified,approval_rights,revoked_at,show_titles from owner_channels where actor=$1",
    [actor],
  );
  return result.rows[0] as OwnerChannel | undefined;
}

export async function setShowTitles(db: Queryable, actor: string, show: boolean): Promise<void> {
  await db.query("update owner_channels set show_titles=$2 where actor=$1", [actor, show]);
}

export async function revokeOwnerChannel(db: Queryable, actor: string): Promise<boolean> {
  const result = await db.query(
    "update owner_channels set revoked_at=now() where actor=$1 and revoked_at is null",
    [actor],
  );
  return Boolean(result.rowCount);
}
