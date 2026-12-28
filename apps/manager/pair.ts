import { writeFile } from "node:fs/promises";
import { pair } from "../../packages/core/pairing";
import { TelegramConfigError } from "../../packages/core/telegram";
async function main() {
  let token = "";
  for await (const bytes of process.stdin) {
    token += bytes.toString();
    if (token.length > 150) throw Error("INVALID_TOKEN");
  }
  token = token.trim();
  const { id, offset } = await pair(token, console.log);
  await writeFile(
    ".runtime/telegram.env",
    "TELEGRAM_TOKEN=" + token + "\nTELEGRAM_USERS=" + id + "\nTELEGRAM_PAIRED_AFTER=" + offset + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log("Paired your private account. Starting Telegram.");
}
main().catch((e: unknown) => {
  const code = e instanceof Error ? e.message : "";
  if (e instanceof TelegramConfigError) console.error(e.plain);
  else if (code === "WEBHOOK_ACTIVE") console.error("This bot already has a webhook. Use a new bot.");
  else if (code === "PAIR_EXPIRED")
    console.error("Pairing expired. Reopen the launcher for a fresh code.");
  else if (code === "INVALID_TOKEN")
    console.error("TELEGRAM_TOKEN is missing or invalid. Paste the token from @BotFather.");
  else
    console.error(
      "Pairing failed. Check the token, connection and whether another listener is running.",
    );
  process.exitCode = 1;
});
