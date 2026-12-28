import type { State } from "./state";
import { Requests, type Reply } from "./requests";
import { storage } from "./diagnostics";
import { log } from "./log";
import { pushPayload, sendWebPush, type VapidKeys } from "./web-push";

export type WebMessage = {
  id: string;
  actor: string;
  mid: string;
  direction: "in" | "out";
  body: string;
  request: string | null;
  state: "pending" | "sent" | "failed";
  created: Date | string;
  sent_at: Date | string | null;
};

export const WEB_MID = /^[A-Za-z0-9_-]{8,64}$/;

export async function queueWebOutbound(
  db: { query: State["pool"]["query"] },
  actor: string,
  mid: string,
  body: string,
  request?: string | null,
) {
  const result = await db.query(
    `insert into web_outbox(actor,mid,direction,body,request,state,next_attempt)
     values($1,$2,'out',$3,$4,'pending',date_trunc('milliseconds',now()))
     on conflict(actor,mid,direction) do nothing
     returning id,actor,mid,direction,body,request,state,created,sent_at`,
    [actor, mid, body, request ?? null],
  );
  return result.rows[0] as WebMessage | undefined;
}

export async function handleWebMessage(
  state: State,
  actor: string,
  mid: string,
  raw: string,
): Promise<WebMessage | undefined> {
  if (!actor.startsWith("web:") || !WEB_MID.test(mid)) throw Error("INVALID_MESSAGE");
  const text = raw.trim();
  if (!text || text.length > 500) throw Error("INVALID_MESSAGE");
  await state.pool.query(
    `insert into web_outbox(actor,mid,direction,body,state,sent_at)
     values($1,$2,'in',$3,'sent',now()) on conflict(actor,mid,direction) do nothing`,
    [actor, mid, text],
  );
  const existing = (
    await state.pool.query(
      "select id,actor,mid,direction,body,request,state,created,sent_at from web_outbox where actor=$1 and mid=$2 and direction='out'",
      [actor, mid],
    )
  ).rows[0] as WebMessage | undefined;
  if (existing) return existing;
  const disk = /storage/i.test(text)
    ? await storage
        .verify()
        .then((x) => `${Math.floor(x.free / 2 ** 30)} GiB free`)
        .catch(() => undefined)
    : undefined;
  let reply: Reply;
  try {
    reply = await new Requests(state).handle(actor, mid, text, disk);
  } catch (error) {
    log("MESSAGE_FAILED", undefined, "web-chat");
    throw error;
  }
  const body = reply.text + (reply.request ? `\nRequest ${reply.request}` : "");
  const inserted = await queueWebOutbound(state.pool, actor, mid, body, reply.request);
  if (inserted) return inserted;
  return (
    await state.pool.query(
      "select id,actor,mid,direction,body,request,state,created,sent_at from web_outbox where actor=$1 and mid=$2 and direction='out'",
      [actor, mid],
    )
  ).rows[0] as WebMessage | undefined;
}

export async function listWebHistory(state: State, actor: string, after = 0, limit = 100) {
  const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
  const result = await state.pool.query(
    `select id,actor,mid,direction,body,request,state,created,sent_at
     from web_outbox where actor=$1 and id>$2 order by id limit $3`,
    [actor, after, bounded],
  );
  return result.rows as WebMessage[];
}

export async function deliverWebAlerts(state: State) {
  const rows = await state.pool.query(
    `select a.id from search_alerts a join requests r on r.id=a.request
     where r.actor like 'web:%' and a.sent is null and a.due<=now() order by a.id limit 10`,
  );
  for (const { id } of rows.rows as Array<{ id: string }>) {
    await state.tx(async (db) => {
      const row = (
        await db.query(
          `select a.id,a.request,a.body,r.actor from search_alerts a join requests r on r.id=a.request
           where a.id=$1 and a.sent is null and a.due<=now() for update of a skip locked`,
          [id],
        )
      ).rows[0] as { id: string; request: string; body: string; actor: string } | undefined;
      if (!row) return;
      await db.query(
        `insert into web_outbox(actor,mid,direction,body,request,state,next_attempt)
         values($1,$2,'out',$3,$4,'pending',date_trunc('milliseconds',now()))
         on conflict(actor,mid,direction) do nothing`,
        [row.actor, `alert:${row.id}`, row.body, row.request],
      );
      await db.query("update search_alerts set sent=now() where id=$1", [row.id]);
    });
  }
}

export async function webOutboxStats(state: State) {
  const row = (
    await state.pool.query(
      `select
        count(*) filter (where direction='out' and state='pending')::int pending,
        count(*) filter (where direction='out' and state='failed')::int failed,
        count(*) filter (where direction='out' and state='pending' and pushed_at is null)::int unpushed
       from web_outbox`,
    )
  ).rows[0] as { pending: number; failed: number; unpushed: number };
  return row;
}

export type LiveConnection = { write: (chunk: string) => boolean };

export async function deliverWebLive(
  state: State,
  connections: Map<string, Set<LiveConnection>>,
  options: { now?: () => Date; limit?: number } = {},
) {
  const clock = options.now;
  const now = async () => {
    if (clock) return clock();
    const row = (await state.pool.query("select now() as now")).rows[0];
    return new Date(row.now);
  };
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const actors = [...connections.keys()];
  if (!actors.length) return;
  let processed = 0;
  while (processed < limit) {
    const at = await now();
    const due = await state.pool.query(
      `select o.id from web_outbox o
       where o.direction='out' and o.state='pending' and o.next_attempt<=$1
         and o.actor = any($3::text[])
         and (o.lease_until is null or o.lease_until<=$1)
         and not exists (select 1 from web_outbox p where p.actor=o.actor and p.direction='out' and p.state='pending' and (p.created,p.id)<(o.created,o.id))
       order by o.created,o.id limit $2`,
      [at, limit - processed, actors],
    );
    if (!due.rowCount) break;
    let progress = false;
    for (const { id } of due.rows as Array<{ id: string }>) {
      let claimed:
        | { id: string; actor: string; mid: string; body: string; request: string | null; lease: string }
        | undefined;
      try {
        claimed = await state.tx(async (db) => {
          const row = (
            await db.query(
              `update web_outbox o set lease_until=$2::timestamptz+interval '2 minutes'
               where o.id=$1 and o.direction='out' and o.state='pending' and o.next_attempt<=$2
                 and (o.lease_until is null or o.lease_until<=$2)
                 and not exists (select 1 from web_outbox p where p.actor=o.actor and p.direction='out' and p.state='pending' and (p.created,p.id)<(o.created,o.id))
               returning o.id,o.actor,o.mid,o.body,o.request,o.lease_until::text as lease`,
              [id, at],
            )
          ).rows[0];
          return row;
        });
      } catch {
        log("DELIVERY_FAILED", undefined, "web-chat");
        continue;
      }
      if (!claimed) continue;
      processed++;
      progress = true;
      const targets = connections.get(claimed.actor);
      if (!targets || targets.size === 0) {
        await state.pool
          .query("update web_outbox set lease_until=null where id=$1 and lease_until=$2::timestamptz", [
            id,
            claimed.lease,
          ])
          .catch(() => {});
        break;
      }
      const payload = JSON.stringify({
        id: String(claimed.id),
        mid: claimed.mid,
        direction: "out",
        body: claimed.body,
        request: claimed.request,
        created: at.toISOString(),
      });
      let delivered = false;
      for (const connection of [...targets]) {
        try {
          connection.write(`event: message\ndata: ${payload}\n\n`);
          delivered = true;
        } catch {
          targets.delete(connection);
        }
      }
      try {
        if (delivered)
          await state.pool.query(
            `update web_outbox set state='sent',attempts=attempts+1,last_error=null,sent_at=$2,
               lease_until=null,pushed_at=coalesce(pushed_at,$2)
             where id=$1 and state='pending' and lease_until=$3::timestamptz`,
            [id, at, claimed.lease],
          );
        else
          await state.pool.query(
            `update web_outbox set attempts=attempts+1,last_error='DELIVERY_FAILED',next_attempt=$2,lease_until=null
             where id=$1 and state='pending' and lease_until=$3::timestamptz`,
            [id, new Date(at.getTime() + 5000), claimed.lease],
          );
      } catch {
        log("DELIVERY_FAILED", undefined, "web-chat");
      }
    }
    if (!progress) break;
  }
}

export async function deliverWebPush(
  state: State,
  options: { vapid: VapidKeys; http?: typeof fetch; now?: () => Date; limit?: number },
) {
  const clock = options.now;
  const now = async () => {
    if (clock) return clock();
    const row = (await state.pool.query("select now() as now")).rows[0];
    return new Date(row.now);
  };
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const at = await now();
  const rows = (
    await state.pool.query(
      `select o.id,o.actor,o.body from web_outbox o
       where o.direction='out' and o.state='pending' and o.pushed_at is null and o.push_next_attempt<=$1
         and not exists (select 1 from web_outbox p where p.actor=o.actor and p.direction='out' and p.state='pending' and p.pushed_at is null and (p.created,p.id)<(o.created,o.id))
       order by o.created,o.id limit $2`,
      [at, limit],
    )
  ).rows as Array<{ id: string; actor: string; body: string }>;
  for (const row of rows) {
    const owner = (
      await state.pool.query("select show_titles from owner_channels where actor=$1", [row.actor])
    ).rows[0] as { show_titles: boolean } | undefined;
    const subscriptions = (
      await state.pool.query(
        "select id,endpoint,p256dh,auth from web_push_subscriptions where actor=$1 order by id",
        [row.actor],
      )
    ).rows as Array<{ id: string; endpoint: string; p256dh: string; auth: string }>;
    if (!subscriptions.length) {
      await state.pool.query("update web_outbox set pushed_at=$2 where id=$1", [row.id, at]);
      continue;
    }
    const payload = pushPayload(Boolean(owner?.show_titles), row.body);
    let success = false;
    let transient = false;
    for (const subscription of subscriptions) {
      try {
        const result = await sendWebPush(
          { endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth },
          payload,
          options.vapid,
          { http: options.http, nowSeconds: Math.floor(at.getTime() / 1000) },
        );
        if (result.expired) {
          await state.pool.query("delete from web_push_subscriptions where id=$1", [subscription.id]);
        } else if (result.ok) {
          success = true;
          await state.pool.query(
            "update web_push_subscriptions set last_success_at=$2,failure_count=0,updated_at=$2 where id=$1",
            [subscription.id, at],
          );
        } else {
          transient = true;
          await state.pool.query(
            "update web_push_subscriptions set failure_count=failure_count+1,updated_at=$2 where id=$1",
            [subscription.id, at],
          );
        }
      } catch {
        transient = true;
        await state.pool.query(
          "update web_push_subscriptions set failure_count=failure_count+1,updated_at=$2 where id=$1",
          [subscription.id, at],
        );
      }
    }
    if (success) {
      await state.pool.query("update web_outbox set pushed_at=$2 where id=$1", [row.id, at]);
    } else if (transient) {
      const attempts = (
        await state.pool.query(
          "update web_outbox set push_attempts=push_attempts+1,push_next_attempt=$2 where id=$1 returning push_attempts",
          [row.id, new Date(at.getTime() + 60_000)],
        )
      ).rows[0] as { push_attempts: number };
      if (Number(attempts.push_attempts) >= 8)
        await state.pool.query("update web_outbox set pushed_at=$2 where id=$1", [row.id, at]);
    } else {
      await state.pool.query("update web_outbox set pushed_at=$2 where id=$1", [row.id, at]);
    }
  }
}
