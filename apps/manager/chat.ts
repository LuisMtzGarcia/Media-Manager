import { createInterface } from "node:readline";
import type { State } from "../../packages/core/state";
import { instructions } from "../../packages/core/controls";
import { Requests } from "../../packages/core/requests";
import { storage } from "../../packages/core/diagnostics";
import { downloadBunny } from "../../packages/core/bunny";
export const help = `Media Manager
  chat                          Interactive local requests
  say "Download Signal Harbor"  Request a title, then say yes or a number
  say status | library          Check requests or installed media
  pending | retry <asset UUID>  Review work or retry a transient failure
  worker | drain                Process continuously or drain due jobs
  diag health | diag summary    Check services or recent failures
  diag providers | searches     Check discovery health and pending review
  diag transfers [request UUID]  Inspect progress and stalls
  diag trace <request UUID>     Follow request and job history
  suggest <title> | explain     Ask local AI for a suggestion
  lookup <provider> <query>     Cache metadata before a request
  samples                       Stage local sample releases for manga, anime and movies
  offer <request ID> <unit> <file> [proof.json]  Validate an owned file for review
  intake <filename>             Inspect a file in Downloads/Complete
  bind <asset UUID> <filename> <sha256> [subtitle evidence or volume-ID]
  download-bunny               Stage the official Big Buck Bunny sample (CC BY 3.0)
${instructions}
See README.md and docs/OPERATIONS.md for providers, private access and studies.`;
export async function say(state: State, raw: string) {
  const disk = /storage/i.test(raw)
    ? await storage
        .verify()
        .then((x) => Math.floor(x.free / 2 ** 30) + " GiB free")
        .catch(() => undefined)
    : undefined;
  return new Requests(state).handle("local", crypto.randomUUID(), raw, disk);
}
export async function chat(state: State) {
  let since = (await state.pool.query("select clock_timestamp()::text as started")).rows[0].started;
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "You > " });
  console.log(
    "Media Manager • Local chat\nTry “Download Paper Comet” or “What is downloading?” Enter /exit to leave.",
  );
  let busy = false;
  const tick = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const events = (
        await state.pool.query(
          "select body,event_time::text as cursor from (select body,sent as event_time from notices join requests on request=requests.id where actor='local' union all select body,due as event_time from search_alerts join requests on request=requests.id where actor='local' and sent is null) alerts where event_time>$1 order by event_time limit 100",
          [since],
        )
      ).rows;
      for (const e of events) {
        console.log("\n" + e.body);
        since = e.cursor;
      }
      if (events.length) rl.prompt(true);
    } catch {
      clearInterval(tick);
      console.error("Live notices unavailable. Use status.");
    } finally {
      busy = false;
    }
  }, 3000);
  try {
    if (process.stdin.isTTY) rl.prompt();
    for await (const line of rl) {
      if (/^\/?(exit|quit)$/i.test(line.trim())) break;
      if (/^\/?download-bunny\s*$/i.test(line.trim())) {
        try {
          const result = await downloadBunny(storage, fetch);
          console.log(`Staged ${result.path} (${result.bytes} bytes).`);
          console.log(result.attribution);
        } catch (error) {
          console.log(`download-bunny failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (line.trim() === "/help") console.log(help);
      else if (line.trim()) {
        if (line.length > 500) console.log("Use 500 characters or fewer.");
        else {
          const result = await say(state, line);
          console.log(result.text);
          if (result.request) console.log("Request", result.request);
        }
      }
      if (process.stdin.isTTY) rl.prompt();
    }
  } finally {
    clearInterval(tick);
    rl.close();
  }
  return "Chat closed.";
}
