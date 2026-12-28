import type { State } from "./state";
import { Requests, type Reply } from "./requests";
import { storage } from "./diagnostics";
import { log } from "./log";
import { pushPayload, sendWebPush, type VapidKeys } from "./web-push";
import { sessionActive } from "./web-auth";
import { holdReason } from "./releases";
import type { Title } from "./catalog";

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
export const MAX_DELIVERY_ATTEMPTS = 8;
export const MAX_PUSH_ATTEMPTS = 8;
const MESSAGE_COLUMNS = "id,actor,mid,direction,body,request,state,created,sent_at";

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
     returning ${MESSAGE_COLUMNS}`,
    [actor, mid, body, request ?? null],
  );
  return result.rows[0] as WebMessage | undefined;
}

export async function handleWebMessage(
  state: State,
  actor: string,
  mid: string,
  raw: string,
): Promise<{ inbound: WebMessage; outbound: WebMessage } | undefined> {
  if (!actor.startsWith("web:") || !WEB_MID.test(mid)) throw Error("INVALID_MESSAGE");
  const text = raw.trim();
  if (!text || text.length > 500) throw Error("INVALID_MESSAGE");
  await state.pool.query(
    `insert into web_outbox(actor,mid,direction,body,state,sent_at)
     values($1,$2,'in',$3,'sent',now()) on conflict(actor,mid,direction) do nothing`,
    [actor, mid, text],
  );
  const inbound = (
    await state.pool.query(
      `select ${MESSAGE_COLUMNS} from web_outbox where actor=$1 and mid=$2 and direction='in'`,
      [actor, mid],
    )
  ).rows[0] as WebMessage | undefined;
  if (!inbound) throw Error("INVALID_MESSAGE");
  const existing = (
    await state.pool.query(
      `select ${MESSAGE_COLUMNS} from web_outbox where actor=$1 and mid=$2 and direction='out'`,
      [actor, mid],
    )
  ).rows[0] as WebMessage | undefined;
  if (existing) return { inbound, outbound: existing };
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
  const outbound =
    inserted ??
    ((
      await state.pool.query(
        `select ${MESSAGE_COLUMNS} from web_outbox where actor=$1 and mid=$2 and direction='out'`,
        [actor, mid],
      )
    ).rows[0] as WebMessage | undefined);
  if (!outbound) throw Error("MESSAGE_NOT_QUEUED");
  return { inbound, outbound };
}

export async function listWebHistory(state: State, actor: string, after = 0, limit = 100) {
  const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
  const result = await state.pool.query(
    `select ${MESSAGE_COLUMNS} from web_outbox where actor=$1 and id>$2 order by id limit $3`,
    [actor, after, bounded],
  );
  return result.rows as WebMessage[];
}

export async function deliverWebAlerts(state: State) {
  // Nothing is owed before the first pairing or while no device is active:
  // discard pending web alerts for actors without an active session.
  await state.pool.query(
    `delete from search_alerts a using requests r
     where a.request=r.id and r.actor like 'web:%' and a.sent is null
       and not exists (
         select 1 from web_sessions s join owner_channels oc on oc.actor=s.actor
         where s.actor=r.actor and s.revoked_at is null and s.expires_at>now()
           and oc.verified and oc.revoked_at is null
       )`,
  );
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
      const inserted = await db.query(
        `insert into web_outbox(actor,mid,direction,body,request,state,next_attempt)
         values($1,$2,'out',$3,$4,'pending',date_trunc('milliseconds',now()))
         on conflict(actor,mid,direction) do nothing returning id`,
        [row.actor, `alert:${row.id}`, row.body, row.request],
      );
      if (inserted.rowCount) await db.query("update search_alerts set sent=now() where id=$1", [row.id]);
    });
  }
}

export async function webOutboxStats(state: State) {
  const row = (
    await state.pool.query(
      `select
        count(*) filter (where direction='out' and state='pending')::int pending,
        count(*) filter (where direction='out' and state='failed')::int failed
       from web_outbox`,
    )
  ).rows[0] as { pending: number; failed: number };
  return row;
}

export async function notifyWebItems(state: State) {
  const rows = (
    await state.pool.query(
      `select a.id as asset,a.unit,a.last_error as reason,a.state,t.data,r.id as request,r.actor
       from assets a
       join titles t on t.id=a.title
       join requests r on r.title=a.title and r.season=a.season and a.unit=any(r.units)
       where r.actor like 'web:%' and r.actor<>''
         and not exists (select 1 from searches s where s.request=r.id and s.phase in ('cancelled','expired'))
         and (a.state='held' or (a.state='retry' and a.attempts>=4 and a.last_error in ('SCAN_PENDING','KOMGA_HTTP','JELLY_HTTP')))
       order by a.changed,a.id,r.id limit 200`,
    )
  ).rows as Array<{
    asset: string;
    unit: number;
    reason: string | null;
    state: "held" | "retry";
    data: Title;
    request: string;
    actor: string;
  }>;
  for (const row of rows) {
    const reason = row.reason ?? "UNKNOWN";
    const mid = `${row.state}:${row.asset}:${reason}`;
    const body =
      row.state === "held"
        ? `${row.data.name} (${row.data.year}) #${row.unit} is on hold: ${holdReason(row.reason)}. Use /retry or /results ${row.request.slice(0, 8)}.`
        : `${row.data.name} (${row.data.year}) #${row.unit} is still waiting: ${holdReason(row.reason)}. It will keep retrying automatically.`;
    await state.tx(async (db) => {
      const queued = await queueWebOutbound(db, row.actor, mid, body, row.request);
      if (!queued) {
        const existing = await db.query(
          "select 1 from web_outbox where actor=$1 and mid=$2 and direction='out'",
          [row.actor, mid],
        );
        if (!existing.rowCount) return;
      }
      await db.query(
        "insert into item_notices(asset,kind,reason,actor) values($1,$2,$3,$4) on conflict do nothing",
        [row.asset, row.state, reason, row.actor],
      );
    });
  }
}

export type LiveConnection = {
  sessionId: string;
  actor: string;
  write: (chunk: string) => boolean;
  close?: () => void;
};
export type LiveConnections = Map<string, Set<LiveConnection>>;

export async function deliverWebLive(
  state: State,
  connections: LiveConnections,
  options: { now?: () => Date; limit?: number } = {},
) {
  const clock = options.now;
  const now = async () => {
    if (clock) return clock();
    const row = (await state.pool.query("select now() as now")).rows[0];
    return new Date(row.now);
  };
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const actors = [
    ...new Set([...connections.values()].flatMap((set) => [...set].map((connection) => connection.actor))),
  ];
  if (!actors.length) return;
  await state.pool.query(
    `update web_outbox set state='failed',last_error='DELIVERY_FAILED',lease_until=null
     where direction='out' and state='pending' and attempts>=$1
       and (lease_until is null or lease_until<=now())`,
    [MAX_DELIVERY_ATTEMPTS],
  );
  let processed = 0;
  while (processed < limit) {
    const at = await now();
    const due = await state.pool.query(
      `select o.id from web_outbox o
       where o.direction='out' and o.state='pending' and o.next_attempt<=$1
         and o.actor = any($3::text[]) and o.attempts<$4
         and (o.lease_until is null or o.lease_until<=$1)
         and not exists (select 1 from web_outbox p where p.actor=o.actor and p.direction='out' and p.state='pending' and (p.created,p.id)<(o.created,o.id))
       order by o.created,o.id limit $2`,
      [at, limit - processed, actors, MAX_DELIVERY_ATTEMPTS],
    );
    if (!due.rowCount) break;
    let progress = false;
    for (const { id } of due.rows as Array<{ id: string }>) {
      let claimed:
        | {
            id: string;
            actor: string;
            mid: string;
            body: string;
            request: string | null;
            attempts: number;
            lease: string;
          }
        | undefined;
      try {
        claimed = await state.tx(async (db) => {
          const row = (
            await db.query(
              `update web_outbox o set lease_until=$2::timestamptz+interval '2 minutes',attempts=attempts+1
               where o.id=$1 and o.direction='out' and o.state='pending' and o.next_attempt<=$2
                 and o.attempts<$3 and (o.lease_until is null or o.lease_until<=$2)
                 and not exists (select 1 from web_outbox p where p.actor=o.actor and p.direction='out' and p.state='pending' and (p.created,p.id)<(o.created,o.id))
               returning o.id,o.actor,o.mid,o.body,o.request,o.attempts,o.lease_until::text as lease`,
              [id, at, MAX_DELIVERY_ATTEMPTS],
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
      const payload = JSON.stringify({
        id: String(claimed.id),
        mid: claimed.mid,
        direction: "out",
        body: claimed.body,
        request: claimed.request,
        created: at.toISOString(),
      });
      let delivered = false;
      const sessionIds = [...connections.keys()].filter((sessionId) => {
        const set = connections.get(sessionId);
        return set && [...set].some((connection) => connection.actor === claimed.actor);
      });
      for (const sessionId of sessionIds) {
        const set = connections.get(sessionId);
        if (!set || !set.size) {
          connections.delete(sessionId);
          continue;
        }
        let active = false;
        try {
          active = await sessionActive(state, sessionId);
        } catch {
          active = false;
        }
        if (!active) {
          for (const connection of [...set]) {
            try {
              connection.close?.();
            } catch {
              // already closed
            }
          }
          connections.delete(sessionId);
          continue;
        }
        let sessionDelivered = false;
        for (const connection of [...set]) {
          try {
            connection.write(`event: message\ndata: ${payload}\n\n`);
            sessionDelivered = true;
            delivered = true;
          } catch {
            set.delete(connection);
            try {
              connection.close?.();
            } catch {
              // already closed
            }
          }
        }
        if (!set.size) connections.delete(sessionId);
        if (sessionDelivered) {
          try {
            await state.pool.query(
              `insert into web_deliveries(outbox_id,session_id,live_delivered_at,push_state)
               values($1,$2,$3,'skipped')
               on conflict(outbox_id,session_id) do update set
                 live_delivered_at=coalesce(web_deliveries.live_delivered_at,excluded.live_delivered_at),
                 push_state=case when web_deliveries.push_state='sent' then 'sent' else 'skipped' end`,
              [claimed.id, sessionId, at],
            );
          } catch {
            log("DELIVERY_FAILED", undefined, "web-chat");
          }
        }
      }
      try {
        if (delivered)
          await state.pool.query(
            `update web_outbox set state='sent',last_error=null,sent_at=$2,lease_until=null
             where id=$1 and state='pending' and lease_until=$3::timestamptz`,
            [id, at, claimed.lease],
          );
        else if (Number(claimed.attempts) >= MAX_DELIVERY_ATTEMPTS)
          await state.pool.query(
            `update web_outbox set state='failed',last_error='DELIVERY_FAILED',lease_until=null
             where id=$1 and state='pending' and lease_until=$2::timestamptz`,
            [id, claimed.lease],
          );
        else
          await state.pool.query(
            `update web_outbox set last_error='DELIVERY_FAILED',next_attempt=$2,lease_until=null
             where id=$1 and state='pending' and lease_until=$3::timestamptz`,
            [id, new Date(at.getTime() + 5000), claimed.lease],
          );
      } catch {
        log("DELIVERY_FAILED", undefined, "web-chat");
      }
      if (!delivered) break;
    }
    if (!progress) break;
  }
}

async function pushFailure(
  state: State,
  outboxId: string,
  sessionId: string,
  attempts: number,
  at: Date,
) {
  if (attempts >= MAX_PUSH_ATTEMPTS)
    await state.pool.query(
      `update web_deliveries set push_state='failed',push_lease_until=null
       where outbox_id=$1 and session_id=$2`,
      [outboxId, sessionId],
    );
  else
    await state.pool.query(
      `update web_deliveries set push_state='pending',push_next_attempt=$3,push_lease_until=null
       where outbox_id=$1 and session_id=$2`,
      [outboxId, sessionId, new Date(at.getTime() + 60_000)],
    );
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
  await state.pool.query(
    `update web_deliveries set push_state='failed',push_lease_until=null
     where push_state in ('pending','sending') and push_attempts>=$1
       and (push_lease_until is null or push_lease_until<=$2)`,
    [MAX_PUSH_ATTEMPTS, at],
  );
  const rows = (
    await state.pool.query(
      `select o.id,o.actor,o.body from web_outbox o
       where o.direction='out' and o.created > $1::timestamptz - interval '7 days'
         and exists (
           select 1 from web_sessions s join owner_channels oc on oc.actor=s.actor
           join web_push_subscriptions sub on sub.session_id=s.id
           where s.actor=o.actor and s.revoked_at is null and s.expires_at>now()
             and oc.verified and oc.revoked_at is null
             and not exists (
               select 1 from web_deliveries d where d.outbox_id=o.id and d.session_id=s.id
                 and (d.live_delivered_at is not null or d.push_state in ('sent','skipped','failed'))
             )
         )
       order by o.id limit $2`,
      [at, limit],
    )
  ).rows as Array<{ id: string; actor: string; body: string }>;
  for (const row of rows) {
    const owner = (
      await state.pool.query("select show_titles from owner_channels where actor=$1", [row.actor])
    ).rows[0] as { show_titles: boolean } | undefined;
    const subscriptions = (
      await state.pool.query(
        `select sub.id,sub.session_id,sub.endpoint,sub.p256dh,sub.auth
         from web_push_subscriptions sub
         join web_sessions s on s.id=sub.session_id
         join owner_channels oc on oc.actor=s.actor
         where s.actor=$1 and s.revoked_at is null and s.expires_at>now()
           and oc.verified and oc.revoked_at is null
         order by sub.id`,
        [row.actor],
      )
    ).rows as Array<{
      id: string;
      session_id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>;
    const payload = pushPayload(Boolean(owner?.show_titles), row.body);
    for (const subscription of subscriptions) {
      const claimed = (
        await state.pool.query(
          `insert into web_deliveries(outbox_id,session_id,push_state,push_lease_until,push_attempts)
           select $1,$2,'sending',$3::timestamptz+interval '2 minutes',1
           from web_sessions s join owner_channels oc on oc.actor=s.actor
           where s.id=$2 and s.revoked_at is null and s.expires_at>now()
             and oc.verified and oc.revoked_at is null
           on conflict(outbox_id,session_id) do update set
             push_state='sending',push_lease_until=excluded.push_lease_until,
             push_attempts=web_deliveries.push_attempts+1
           where web_deliveries.live_delivered_at is null
             and (web_deliveries.push_state='pending'
               or (web_deliveries.push_state='sending' and web_deliveries.push_lease_until<=$3))
             and web_deliveries.push_next_attempt<=$3
             and web_deliveries.push_attempts<$4
           returning session_id,push_attempts`,
          [row.id, subscription.session_id, at, MAX_PUSH_ATTEMPTS],
        )
      ).rows[0] as { session_id: string; push_attempts: number } | undefined;
      if (!claimed) continue;
      const attempts = Number(claimed.push_attempts);
      const stillActive = await sessionActive(state, subscription.session_id).catch(() => false);
      const stillSubscribed = (
        await state.pool.query(
          "select 1 from web_push_subscriptions where id=$1 and session_id=$2",
          [subscription.id, subscription.session_id],
        )
      ).rowCount;
      if (!stillActive || !stillSubscribed) {
        await state.pool.query(
          "update web_deliveries set push_state='skipped',push_lease_until=null where outbox_id=$1 and session_id=$2",
          [row.id, subscription.session_id],
        );
        continue;
      }
      try {
        const result = await sendWebPush(
          { endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth },
          payload,
          options.vapid,
          { http: options.http, nowSeconds: Math.floor(at.getTime() / 1000) },
        );
        if (result.expired) {
          await state.pool.query("delete from web_push_subscriptions where id=$1", [subscription.id]);
          await state.pool.query(
            "update web_deliveries set push_state='skipped',push_lease_until=null where outbox_id=$1 and session_id=$2",
            [row.id, subscription.session_id],
          );
        } else if (result.ok) {
          await state.pool.query(
            "update web_push_subscriptions set last_success_at=$2,failure_count=0,updated_at=$2 where id=$1",
            [subscription.id, at],
          );
          await state.pool.query(
            "update web_deliveries set push_state='sent',push_sent_at=$3,push_lease_until=null where outbox_id=$1 and session_id=$2",
            [row.id, subscription.session_id, at],
          );
        } else {
          await state.pool.query(
            "update web_push_subscriptions set failure_count=failure_count+1,updated_at=$2 where id=$1",
            [subscription.id, at],
          );
          await pushFailure(state, row.id, subscription.session_id, attempts, at);
        }
      } catch (error) {
        const permanent = error instanceof Error && error.message === "BAD_SUBSCRIPTION";
        if (permanent) {
          await state.pool.query("delete from web_push_subscriptions where id=$1", [subscription.id]);
          await state.pool.query(
            "update web_deliveries set push_state='skipped',push_lease_until=null where outbox_id=$1 and session_id=$2",
            [row.id, subscription.session_id],
          );
        } else {
          await state.pool.query(
            "update web_push_subscriptions set failure_count=failure_count+1,updated_at=$2 where id=$1",
            [subscription.id, at],
          );
          await pushFailure(state, row.id, subscription.session_id, attempts, at);
        }
      }
    }
  }
}
