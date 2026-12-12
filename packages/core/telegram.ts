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
export async function consume(state: State, bot: Messenger, ids: Set<string>) {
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
      await bot.send(msg.actor, reply.text + (reply.request ? "\nRequest " + reply.request : ""));
    }
    await state.pool.query(
      "insert into offsets values('telegram',$1) on conflict(channel) do update set pointer=greatest(offsets.pointer,excluded.pointer)",
      [update.update_id + 1],
    );
  }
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
