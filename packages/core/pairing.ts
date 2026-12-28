import { randomBytes } from "node:crypto";
import { authorizedUpdate, Telegram } from "./telegram";

export async function pair(
  token: string,
  print: (s: string) => void,
  http: typeof fetch = fetch,
  now = Date.now,
) {
  if (!/^[1-9]\d{4,19}:[A-Za-z0-9_-]{25,100}$/.test(token)) throw Error("INVALID_TOKEN");
  const bot = new Telegram(token, http);
  const username = await bot.identify();
  const code = randomBytes(12).toString("hex");
  const deadline = now() + 300000;
  print(
    "Open @" +
      username +
      " in Telegram, tap Start and send the following text privately within five minutes.",
  );
  print("/pair " + code);
  let offset = 0;
  while (now() < deadline) {
    const batch = await bot.poll(offset, 10);
    for (const u of batch) {
      if (now() >= deadline) throw Error("PAIR_EXPIRED");
      if (!Number.isSafeInteger(u.update_id) || u.update_id < offset) continue;
      offset = u.update_id + 1;
      const id = u.message?.from?.id;
      if (!id || id <= 0 || !Number.isSafeInteger(id) || u.message?.from?.is_bot !== false) continue;
      const msg = authorizedUpdate(u, new Set([String(id)]));
      if (!msg || msg.forwarded || msg.text.trim() !== "/pair " + code) continue;
      return { id, offset };
    }
  }
  throw Error("PAIR_EXPIRED");
}
