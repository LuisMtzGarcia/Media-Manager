import { setTimeout as wait } from "node:timers/promises";
import type { State } from "./state";
import { Requests } from "./requests";
import { storage } from "./diagnostics";
import { Pipeline } from "./worker";
import { log } from "./log";
export type Update = {
  update_id: number;
  message?: {
    text?: string;
    from?: { id: number; is_bot?: boolean };
    chat: { type: string; id: number };
  };
};
export interface Messenger {
  send(actor: string, body: string): Promise<void>;
  poll(offset: number): Promise<Update[]>;
}
export class Telegram implements Messenger {
  readonly allowed = new Set(
    (process.env.TELEGRAM_USERS ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => /^\d+$/.test(x)),
  );
  constructor(
    private token = process.env.TELEGRAM_TOKEN,
    private http: typeof fetch = fetch,
  ) {}
  private async api<T>(
    method: "sendMessage" | "getUpdates" | "getMe" | "getWebhookInfo",
    data: object,
  ): Promise<T> {
    if (!this.token) throw Error("TELEGRAM_CONFIG");
    const res = await this.http("https://api.telegram.org/bot" + this.token + "/" + method, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(method === "sendMessage" ? 10000 : 35000),
    });
    const reply = (await res.json()) as {
      ok: boolean;
      result: T;
      parameters?: { retry_after?: number };
    };
    if (!res.ok || !reply.ok) {
      if (res.status === 429) await wait(Math.min(60, reply.parameters?.retry_after ?? 5) * 1000);
      throw Error("TELEGRAM_HTTP");
    }
    return reply.result;
  }
  async identify() {
    const me = await this.api<{ is_bot: boolean; username: string }>("getMe", {});
    if (!me.is_bot || !/^[a-z0-9_]{5,32}$/i.test(me.username)) throw Error("TELEGRAM_CONFIG");
    const hook = await this.api<{ url: string }>("getWebhookInfo", {});
    if (hook.url !== "") throw Error("WEBHOOK_ACTIVE");
    return me.username;
  }
  poll(offset: number, timeout = 25) {
    return this.api<Update[]>("getUpdates", {
      offset,
      limit: 25,
      timeout,
      allowed_updates: ["message"],
    });
  }
  async send(actor: string, text: string) {
    const id = actor.match(/^telegram:(\d+)$/)?.[1];
    if (!id || !this.allowed.has(id)) throw Error("DENIED");
    await this.api("sendMessage", { chat_id: id, text: text.slice(0, 4000) });
  }
}
export function authorizedUpdate(update: Update, ids: Set<string>) {
  const m = update.message;
  if (
    !m?.from ||
    m.from.is_bot ||
    !m.text ||
    m.chat.type !== "private" ||
    m.chat.id !== m.from.id ||
    !ids.has(String(m.from.id))
  )
    return null;
  return { actor: "telegram:" + m.from.id, mid: String(update.update_id), text: m.text };
}
const OUTBOX_LOCK = 772088;
const MAX_REPLY_ATTEMPTS = 5;
const ready = new WeakSet<State>();
export type DeliveryOptions = {
  limit?: number;
  maxAttempts?: number;
  now?: () => Date;
};
const retrySeconds = (attempts: number) => Math.min(3600, 5 * 2 ** Math.max(0, attempts - 1));
async function ensureOutbox(state: State) {
  if (ready.has(state)) return;
  await state.tx(async (db) => {
    await db.query("select pg_advisory_xact_lock($1)", [OUTBOX_LOCK]);
    // The reservation covers only telegram.ts/tests, so the durable outbox is created
    // idempotently here rather than by a new migration.
    await db.query(
      "create table if not exists telegram_outbox(id bigserial primary key,actor text not null,mid text not null,update_id bigint not null,body text not null,state text not null default 'pending' check(state in ('pending','sent','failed')),attempts int not null default 0,next_attempt timestamptz not null default date_trunc('milliseconds',now()),last_error text,created timestamptz not null default now(),sent_at timestamptz,unique(actor,mid))",
    );
    await db.query(
      "create index if not exists telegram_outbox_pending on telegram_outbox(state,next_attempt,id)",
    );
  });
  ready.add(state);
}
export async function deliverReplies(
  state: State,
  bot: Messenger,
  options: DeliveryOptions = {},
) {
  await ensureOutbox(state);
  let clock = options.now;
  if (!clock) {
    const row = (await state.pool.query("select now() as now")).rows[0];
    const at = new Date(row.now);
    clock = () => at;
  }
  const now = clock;
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_REPLY_ATTEMPTS);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const due = await state.pool.query(
    "select id from telegram_outbox where state='pending' and next_attempt<=$1 order by created,id limit $2",
    [now(), limit],
  );
  for (const { id } of due.rows) {
    try {
      await state.tx(async (db) => {
        const row = (
          await db.query(
            "select id,actor,body,attempts from telegram_outbox where id=$1 and state='pending' and next_attempt<=$2 for update skip locked",
            [id, now()],
          )
        ).rows[0];
        if (!row) return;
        const attempts = Number(row.attempts) + 1;
        try {
          // Delivery is at-least-once: a crash after send but before this commit can resend.
          await bot.send(row.actor, row.body);
          await db.query(
            "update telegram_outbox set state='sent',attempts=$2,last_error=null,sent_at=$3 where id=$1",
            [id, attempts, now()],
          );
        } catch (error) {
          const terminal = attempts >= maxAttempts;
          const code =
            error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)
              ? error.message
              : "DELIVERY_FAILED";
          const next = new Date(now().getTime() + retrySeconds(attempts) * 1000);
          await db.query(
            "update telegram_outbox set attempts=$2,state=$3,last_error=$4,next_attempt=$5 where id=$1",
            [id, attempts, terminal ? "failed" : "pending", code, next],
          );
          log(terminal ? "NOTIFICATION_FAILED" : "DELIVERY_FAILED", undefined, "messaging");
        }
      });
    } catch {
      log("DELIVERY_FAILED", undefined, "messaging");
    }
  }
}
export async function consume(state: State, bot: Messenger, ids: Set<string>) {
  await ensureOutbox(state);
  const last = Math.max(
    Number(process.env.TELEGRAM_PAIRED_AFTER ?? 0),
    Number(
      (await state.pool.query("select pointer from offsets where channel='telegram'")).rows[0]
        ?.pointer ?? 0,
    ),
  );
  const requests = new Requests(state);
  for (const update of await bot.poll(last)) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < last) continue;
    const msg = authorizedUpdate(update, ids);
    if (msg) {
      const disk = /storage/i.test(msg.text)
        ? await storage
            .verify()
            .then((d) => Math.floor(d.free / 2 ** 30) + " GiB free")
            .catch(() => undefined)
        : undefined;
      const reply =
        msg.text.length <= 500
          ? await requests.handle(msg.actor, msg.mid, msg.text, disk)
          : { text: "Please use 500 characters or fewer." };
      const body = reply.text + (reply.request ? "\nRequest " + reply.request : "");
      // Persist the pending reply and acknowledge the offset in one transaction.
      // The action and its cached reply already committed in Requests.handle, so a
      // crash before this commit leaves the offset unchanged and replay is idempotent.
      await state.tx(async (db) => {
        await db.query(
          "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,$3,$4,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
          [msg.actor, msg.mid, update.update_id, body],
        );
        await db.query(
          "insert into offsets values('telegram',$1) on conflict(channel) do update set pointer=greatest(offsets.pointer,excluded.pointer)",
          [update.update_id + 1],
        );
      });
    } else
      await state.pool.query(
        "insert into offsets values('telegram',$1) on conflict(channel) do update set pointer=greatest(offsets.pointer,excluded.pointer)",
        [update.update_id + 1],
      );
  }
  // Failures are isolated per actor and retried durably; one chat never blocks another.
  await deliverReplies(state, bot);
}
export async function listen(state: State, bot = new Telegram()) {
  if (!process.env.TELEGRAM_TOKEN || !bot.allowed.size) throw Error("TELEGRAM_CONFIG");
  const client = await state.pool.connect();
  try {
    if (!(await client.query("select pg_try_advisory_lock(772087) ok")).rows[0].ok)
      throw Error("BOT_ACTIVE");
    const username = await bot.identify();
    console.log(
      "Connected to @" + username + ". Send /help in your private chat. Keep this window open.",
    );
    let done = false;
    process.once("SIGINT", () => {
      done = true;
    });
    process.once("SIGTERM", () => {
      done = true;
    });
    // A previously started worker may have no access to the bot token.
    // Claim only Telegram notices here. Row locks also protect manual deployments.
    const pipeline = new Pipeline(state, undefined, (actor, body) => bot.send(actor, body));
    const delivery = (async () => {
      while (!done) {
        try {
          await pipeline.deliver("telegram");
        } catch {
          log("DELIVERY_FAILED", undefined, "messaging");
        }
        try {
          await deliverReplies(state, bot);
        } catch {
          log("DELIVERY_FAILED", undefined, "messaging");
        }
        await wait(3000);
      }
    })();
    try {
      while (!done) {
        try {
          await consume(state, bot, bot.allowed);
        } catch {
          log("POLL_FAILED", undefined, "messaging");
          await wait(5000);
        }
      }
    } finally {
      done = true;
      await delivery;
      await pipeline.close();
    }
  } finally {
    client.release(true);
  }
}
