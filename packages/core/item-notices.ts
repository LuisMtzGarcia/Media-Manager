import type { PoolClient } from "pg";
import type { Title } from "./catalog";
import { holdReason } from "./releases";
import type { State } from "./state";
import { queueWebOutbound } from "./web-outbox";

type Channel = "telegram" | "local" | "all";
type Queryable = Pick<PoolClient, "query">;

async function queueItemNotice(
  db: Queryable,
  actor: string,
  mid: string,
  body: string,
  request: string,
) {
  if (actor === "local") {
    await db.query(
      "insert into actor_notices(actor,mid,body) values($1,$2,$3) on conflict(actor,mid) do nothing",
      [actor, mid, body],
    );
  } else if (actor.startsWith("telegram:")) {
    await db.query(
      "insert into telegram_outbox(actor,mid,update_id,body,request,next_attempt) values($1,$2,0,$3,$4,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
      [actor, mid, body, request],
    );
  }
}

export async function queueHeldNotice(
  db: Queryable,
  row: {
    asset: string;
    unit: number;
    reason: string | null;
    data: Title;
    request: string;
    actor: string;
  },
) {
  const web = row.actor.startsWith("web:");
  if (!row.actor || (row.actor !== "local" && !row.actor.startsWith("telegram:") && !web))
    return false;
  const reason = row.reason ?? "UNKNOWN";
  const mid = `held:${row.asset}:${reason}`;
  const body = `${row.data.name} (${row.data.year}) #${row.unit} is on hold: ${holdReason(row.reason)}. Use /retry or /results ${row.request.slice(0, 8)}.`;
  if (web) {
    const queued = await queueWebOutbound(db, row.actor, mid, body, row.request);
    if (!queued) {
      const existing = await db.query(
        "select 1 from web_outbox where actor=$1 and mid=$2 and direction='out'",
        [row.actor, mid],
      );
      if (!existing.rowCount) return false;
    }
    const inserted = await db.query(
      "insert into item_notices(asset,kind,reason,actor) values($1,'held',$2,$3) on conflict do nothing returning asset",
      [row.asset, reason, row.actor],
    );
    return !!inserted.rowCount;
  }
  const inserted = await db.query(
    "insert into item_notices(asset,kind,reason,actor) values($1,'held',$2,$3) on conflict do nothing returning asset",
    [row.asset, reason, row.actor],
  );
  if (!inserted.rowCount) return false;
  await queueItemNotice(db, row.actor, mid, body, row.request);
  return true;
}

export async function notifyRetryItems(state: State, channel: Channel = "all") {
  const rows = (
    await state.pool.query(
      `select a.id as asset,a.unit,a.last_error as reason,a.attempts,t.data,r.id as request,r.actor
       from assets a
       join titles t on t.id=a.title
       join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units)
       where a.state='retry' and a.attempts>=4
         and a.last_error in ('SCAN_PENDING','KOMGA_HTTP','JELLY_HTTP')
         and r.actor is not null and r.actor<>''
         and ($1='all' or ($1='local' and r.actor='local') or ($1='telegram' and r.actor like 'telegram:%'))
         and not exists (select 1 from searches s where s.request=r.id and s.phase in ('cancelled','expired'))
       order by a.changed,a.id,r.id limit 200`,
      [channel],
    )
  ).rows as Array<{
    asset: string;
    unit: number;
    reason: string;
    attempts: number;
    data: Title;
    request: string;
    actor: string;
  }>;
  for (const row of rows) {
    const inserted = await state.pool.query(
      "insert into item_notices(asset,kind,reason,actor) values($1,'retry',$2,$3) on conflict do nothing returning asset",
      [row.asset, row.reason, row.actor],
    );
    if (!inserted.rowCount) continue;
    const body = `${row.data.name} (${row.data.year}) #${row.unit} is still waiting: ${holdReason(row.reason)}. It will keep retrying automatically.`;
    await queueItemNotice(state.pool, row.actor, `retry:${row.asset}:${row.reason}`, body, row.request);
  }
}

export async function notifyHeldItems(state: State, channel: Channel = "all") {
  const rows = (
    await state.pool.query(
      `select a.id as asset,a.unit,a.last_error as reason,t.data,r.id as request,r.actor
       from assets a
       join titles t on t.id=a.title
       join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units)
       where a.state='held'
         and r.actor is not null and r.actor<>''
         and ($1='all' or ($1='local' and r.actor='local') or ($1='telegram' and r.actor like 'telegram:%'))
         and not exists (select 1 from searches s where s.request=r.id and s.phase in ('cancelled','expired'))
       order by a.changed,a.id,r.id limit 200`,
      [channel],
    )
  ).rows as Array<{
    asset: string;
    unit: number;
    reason: string | null;
    data: Title;
    request: string;
    actor: string;
  }>;
  for (const row of rows)
    await state.tx(async (db) => {
      await queueHeldNotice(db, row);
    });
}
