import { setTimeout as wait } from "node:timers/promises";
import type { State } from "./state";
import { Requests, type Reply } from "./requests";
import { storage } from "./diagnostics";
import { Pipeline } from "./worker";
import { log } from "./log";
import { ensureTelegramOwner } from "./owner-channels";
export type Update = {
  update_id: number;
  message?: {
    text?: string;
    from?: { id: number; is_bot?: boolean };
    chat: { type: string; id: number };
    forward_origin?: unknown;
    forward_from?: unknown;
    forward_from_chat?: unknown;
    forward_from_message_id?: number;
    forward_signature?: string;
    forward_sender_name?: string;
    forward_date?: number;
    is_automatic_forward?: boolean;
  };
};
export interface Sender {
  send(actor: string, body: string, request?: string): Promise<void>;
}
export interface Messenger extends Sender {
  poll(offset: number): Promise<Update[]>;
}
export class TelegramConfigError extends Error {
  constructor(
    readonly setting: string,
    readonly problem: string,
  ) {
    super("TELEGRAM_CONFIG");
    this.name = "TelegramConfigError";
  }
  get plain() {
    return "Telegram is not configured: " + this.setting + " " + this.problem + ".";
  }
}
export type TelegramSettings = { token: string; users: Set<string>; pairedAfter: number };
export function telegramSettings(env: NodeJS.ProcessEnv = process.env): TelegramSettings {
  const token = (env.TELEGRAM_TOKEN ?? "").trim();
  if (!token) throw new TelegramConfigError("TELEGRAM_TOKEN", "is missing");
  if (!/^[1-9]\d{4,19}:[A-Za-z0-9_-]{25,100}$/.test(token))
    throw new TelegramConfigError("TELEGRAM_TOKEN", "is not a valid bot token");
  const rawUsers = (env.TELEGRAM_USERS ?? "").trim();
  if (!rawUsers) throw new TelegramConfigError("TELEGRAM_USERS", "is missing");
  const users = rawUsers.split(",").map((x) => x.trim());
  if (users.some((x) => !/^\d+$/.test(x)))
    throw new TelegramConfigError("TELEGRAM_USERS", "must be comma-separated numeric user ids");
  return { token, users: new Set(users), pairedAfter: pairedAfter(env) };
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
    if (!this.token) throw new TelegramConfigError("TELEGRAM_TOKEN", "is missing");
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
      if (res.status === 401)
        throw new TelegramConfigError("TELEGRAM_TOKEN", "was rejected by Telegram");
      const error = Error("TELEGRAM_HTTP") as Error & { retryAfter?: number; permanent?: boolean };
      if (res.status === 429) error.retryAfter = Math.max(0, Number(reply.parameters?.retry_after ?? 5));
      else if (res.status >= 400 && res.status < 500 && res.status !== 408) error.permanent = true;
      throw error;
    }
    return reply.result;
  }
  async identify() {
    const me = await this.api<{ is_bot: boolean; username: string }>("getMe", {});
    if (!me.is_bot || !/^[a-z0-9_]{5,32}$/i.test(me.username))
      throw new TelegramConfigError("TELEGRAM_TOKEN", "is not a valid bot account");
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
    for (const chunk of splitReply(text))
      await this.api("sendMessage", { chat_id: id, text: chunk });
  }
}
export function splitReply(text: string, limit = 4000): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const newline = rest.lastIndexOf("\n", limit - 1);
    let cut: number;
    if (newline > 0) cut = newline + 1;
    else {
      const space = rest.lastIndexOf(" ", limit - 1);
      cut = space > 0 ? space + 1 : limit;
    }
    if (cut > limit) cut = limit;
    const request = rest.lastIndexOf("\nRequest ");
    if (request > 0 && cut > request && request <= limit) cut = request;
    if (cut > 0 && cut < rest.length) {
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    if (cut <= 0) cut = 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length) chunks.push(rest);
  return chunks;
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
  const forwarded = Boolean(
    m.forward_origin ||
      m.forward_from ||
      m.forward_from_chat ||
      m.forward_from_message_id !== undefined ||
      m.forward_signature ||
      m.forward_sender_name ||
      m.forward_date !== undefined ||
      m.is_automatic_forward,
  );
  return {
    actor: "telegram:" + m.from.id,
    mid: String(update.update_id),
    text: m.text,
    forwarded,
  };
}
export type DeliveryOptions = {
  limit?: number;
  now?: () => Date;
};
const retrySeconds = (attempts: number) => Math.min(3600, 5 * 2 ** Math.max(0, attempts - 1));
function tokenRejected(error: unknown) {
  if (error instanceof TelegramConfigError)
    return error.setting === "TELEGRAM_TOKEN" && /rejected/i.test(error.problem);
  return error instanceof Error && error.message === "TELEGRAM_CONFIG";
}
async function setTokenRejected(state: State, rejected: boolean) {
  try {
    const changed = await state.pool.query(
      `insert into telegram_state(id,token_rejected,changed) values(1,$1,now())
       on conflict(id) do update set token_rejected=excluded.token_rejected,changed=now()
       where telegram_state.token_rejected<>excluded.token_rejected returning id`,
      [rejected],
    );
    if (changed.rowCount)
      await state.event(
        rejected ? "TELEGRAM_TOKEN_REJECTED" : "TELEGRAM_TOKEN_ACCEPTED",
        undefined,
        "messaging",
      );
  } catch {
    log("DELIVERY_FAILED", undefined, "messaging");
  }
}
export async function deliverReplies(
  state: State,
  bot: Sender,
  options: DeliveryOptions = {},
) {
  const clock = options.now;
  const now = async () => {
    if (clock) return clock();
    const row = (await state.pool.query("select now() as now")).rows[0];
    return new Date(row.now);
  };
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  let processed = 0;
  while (processed < limit) {
    const at = await now();
    const due = await state.pool.query(
      `select o.id from telegram_outbox o
       where o.state='pending' and o.next_attempt<=$1 and (o.lease_until is null or o.lease_until<=$1)
         and not exists (select 1 from telegram_outbox p where p.actor=o.actor and p.state='pending' and (p.created,p.id)<(o.created,o.id))
       order by o.created,o.id limit $2`,
      [at, limit - processed],
    );
    if (!due.rowCount) break;
    let progress = false;
    for (const { id } of due.rows) {
      let claimed:
        | {
            id: string;
            actor: string;
            body: string;
            attempts: number;
            request?: string | null;
            lease: string;
          }
        | undefined;
      try {
        claimed = await state.tx(async (db) => {
          const row = (
            await db.query(
              `update telegram_outbox o set lease_until=$2::timestamptz+interval '2 minutes'
               where o.id=$1 and o.state='pending' and o.next_attempt<=$2 and (o.lease_until is null or o.lease_until<=$2)
                 and not exists (select 1 from telegram_outbox p where p.actor=o.actor and p.state='pending' and (p.created,p.id)<(o.created,o.id))
               returning o.id,o.actor,o.body,o.attempts,o.request,o.lease_until::text as lease`,
              [id, at],
            )
          ).rows[0];
          return row;
        });
      } catch {
        log("DELIVERY_FAILED", undefined, "messaging");
        continue;
      }
      if (!claimed) continue;
      processed++;
      progress = true;
      const attempts = Number(claimed.attempts) + 1;
      try {
        // Delivery is at-least-once: a crash after send but before the record commit can resend once.
        await bot.send(claimed.actor, claimed.body, claimed.request ?? undefined);
      } catch (error) {
        const rejected = tokenRejected(error);
        const permanent =
          !rejected &&
          error instanceof Error &&
          ((error as { permanent?: boolean }).permanent === true ||
            error.message === "DENIED" ||
            error.message === "TELEGRAM_CONFIG");
        const code =
          error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message)
            ? error.message
            : "DELIVERY_FAILED";
        const retryAfter = (error as { retryAfter?: unknown } | null)?.retryAfter;
        const delay =
          typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
            ? retryAfter
            : retrySeconds(attempts);
        const current = await now();
        const next = permanent ? current : new Date(current.getTime() + delay * 1000);
        try {
          await state.tx(async (db) => {
            await db.query(
              "update telegram_outbox set attempts=$2,state=$3,last_error=$4,next_attempt=$5,lease_until=null where id=$1 and state='pending' and lease_until=$6::timestamptz",
              [id, attempts, permanent ? "failed" : "pending", code, next, claimed.lease],
            );
          });
        } catch {
          log("DELIVERY_FAILED", undefined, "messaging");
        }
        if (rejected) await setTokenRejected(state, true);
        log(permanent ? "NOTIFICATION_FAILED" : "DELIVERY_FAILED", undefined, "messaging");
        continue;
      }
      try {
        await state.tx(async (db) => {
          await db.query(
            "update telegram_outbox set state='sent',attempts=$2,last_error=null,sent_at=$3,lease_until=null where id=$1 and state='pending' and lease_until=$4::timestamptz",
            [id, attempts, await now(), claimed.lease],
          );
        });
        await setTokenRejected(state, false);
      } catch {
        log("DELIVERY_FAILED", undefined, "messaging");
      }
    }
    if (!progress) break;
  }
}
export function pairedAfter(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TELEGRAM_PAIRED_AFTER;
  if (raw === undefined || raw.trim() === "") return 0;
  const value = raw.trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new TelegramConfigError("TELEGRAM_PAIRED_AFTER", "must be a non-negative integer");
  return Number(value);
}
const HANDLER_ATTEMPTS = 3;
function isDatabaseOutage(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    if (/^(08|40|53|57|58)/.test(code)) return true;
    if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "EAI_AGAIN"].includes(code))
      return true;
  }
  return /connection terminated|connection refused|timeout expired|terminating connection|database system is|server closed the connection/i.test(
    error.message,
  );
}
async function persistReply(
  state: State,
  msg: { actor: string; mid: string },
  updateId: number,
  body: string,
  mid = msg.mid,
  failed = false,
) {
  // Persist the pending reply and acknowledge the offset in one transaction.
  // The action and its cached reply already committed in Requests.handle, so a
  // crash before this commit leaves the offset unchanged and replay is idempotent.
  await state.tx(async (db) => {
    if (failed) await db.query("insert into events(code,provider) values('MESSAGE_FAILED','messaging')");
    await db.query(
      "insert into telegram_outbox(actor,mid,update_id,body,next_attempt) values($1,$2,$3,$4,date_trunc('milliseconds',now())) on conflict(actor,mid) do nothing",
      [msg.actor, mid, updateId, body],
    );
    await db.query(
      "insert into offsets values('telegram',$1) on conflict(channel) do update set pointer=greatest(offsets.pointer,excluded.pointer)",
      [updateId + 1],
    );
  });
  if (failed) log("MESSAGE_FAILED", undefined, "messaging");
}
export async function consume(state: State, bot: Messenger, ids: Set<string>) {
  const last = Math.max(
    pairedAfter(),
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
      await ensureTelegramOwner(state.pool, msg.actor);
      if (msg.forwarded) {
        await persistReply(
          state,
          msg,
          update.update_id,
          "Forwarded messages are ignored. Send commands directly to this bot.",
        );
        continue;
      }
      let reply: Reply | undefined;
      for (let attempt = 1; attempt <= HANDLER_ATTEMPTS; attempt++) {
        try {
          const disk = /storage/i.test(msg.text)
            ? await storage
                .verify()
                .then((d) => Math.floor(d.free / 2 ** 30) + " GiB free")
                .catch(() => undefined)
            : undefined;
          reply =
            msg.text.length <= 500
              ? await requests.handle(msg.actor, msg.mid, msg.text, disk)
              : { text: "Please use 500 characters or fewer." };
          break;
        } catch (error) {
          if (isDatabaseOutage(error)) throw error;
          if (attempt === HANDLER_ATTEMPTS) {
            await persistReply(
              state,
              msg,
              update.update_id,
              "Something went wrong handling that message. Please try again.",
              msg.mid + ":error",
              true,
            );
            reply = undefined;
            break;
          }
        }
      }
      if (!reply) continue;
      const body = reply.text + (reply.request ? "\nRequest " + reply.request : "");
      await persistReply(state, msg, update.update_id, body);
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
  try {
    telegramSettings();
  } catch (error) {
    if (error instanceof TelegramConfigError) console.error(error.plain);
    throw error;
  }
  if (!bot.allowed.size) {
    const error = new TelegramConfigError("TELEGRAM_USERS", "is missing");
    console.error(error.plain);
    throw error;
  }
  const client = await state.pool.connect();
  try {
    if (!(await client.query("select pg_try_advisory_lock(772087) ok")).rows[0].ok)
      throw Error("BOT_ACTIVE");
    let username: string;
    try {
      username = await bot.identify();
    } catch (error) {
      if (tokenRejected(error)) await setTokenRejected(state, true);
      if (error instanceof TelegramConfigError) console.error(error.plain);
      throw error;
    }
    await setTokenRejected(state, false);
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
        } catch (error) {
          if (tokenRejected(error)) await setTokenRejected(state, true);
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
