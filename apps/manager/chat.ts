import { createInterface } from "node:readline";
import type { State } from "../../packages/core/state";
import { instructions } from "../../packages/core/controls";
import { Requests, type Reply } from "../../packages/core/requests";
import { storage } from "../../packages/core/diagnostics";
import { downloadBunny } from "../../packages/core/bunny";
export const help = `Media Manager
  chat                          Interactive local requests
  say "Download Superior Spider-Man 2013 issue 1"  Request a title, then say yes or a number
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
export const chatIntro =
  "Media Manager • Local chat\nTry “Download Superior Spider-Man 2013 issue 1” or “What is downloading?” Enter /exit to leave.";
export const ALERT_LIMIT = 20;
export type LocalAlert = { kind: "search" | "notice"; id: string; body: string; at: string };
export async function unseenAlerts(state: State, limit = ALERT_LIMIT): Promise<LocalAlert[]> {
  const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
  return (
    await state.pool.query(
      `select kind,id,body,event_time::text as at from (
         select 'search' as kind,search_alerts.id::text as id,body,due as event_time from search_alerts join requests on request=requests.id where actor='local' and sent is null
         union all
         select 'notice' as kind,id::text as id,body,created as event_time from actor_notices where actor='local' and delivered is null
       ) alerts order by event_time,kind,id limit $1`,
      [bounded],
    )
  ).rows as LocalAlert[];
}
export async function markAlertsSeen(state: State, alerts: LocalAlert[]) {
  const searchIds = alerts.filter((alert) => alert.kind === "search").map((alert) => alert.id);
  const noticeIds = alerts.filter((alert) => alert.kind === "notice").map((alert) => alert.id);
  if (searchIds.length)
    await state.pool.query(
      "update search_alerts set sent=now() where id=any($1::bigint[]) and sent is null",
      [searchIds],
    );
  if (noticeIds.length)
    await state.pool.query(
      "update actor_notices set delivered=now() where id=any($1::bigint[]) and delivered is null",
      [noticeIds],
    );
}
export type SayResult = Reply & { pending?: LocalAlert[] };
export async function say(
  state: State,
  raw: string,
  options?: { deferMark?: boolean },
): Promise<SayResult> {
  const disk = /storage/i.test(raw)
    ? await storage
        .verify()
        .then((x) => Math.floor(x.free / 2 ** 30) + " GiB free")
        .catch(() => undefined)
    : undefined;
  const result = await new Requests(state).handle("local", crypto.randomUUID(), raw, disk);
  const pending = await state.tx(async (db) => {
    const rows = (
      await db.query(
        "select id,body,created::text as at from actor_notices where actor='local' and delivered is null order by id limit 20 for update skip locked",
      )
    ).rows as Array<{ id: string; body: string; at: string }>;
    if (rows.length && !options?.deferMark)
      await db.query("update actor_notices set delivered=now() where id=any($1::bigint[])", [
        rows.map((row) => row.id),
      ]);
    return rows;
  });
  if (pending.length)
    result.text = result.text + "\n" + pending.map((row) => row.body).join("\n");
  return options?.deferMark
    ? {
        ...result,
        pending: pending.map((row) => ({
          kind: "notice" as const,
          id: row.id,
          body: row.body,
          at: row.at,
        })),
      }
    : result;
}
export async function sayAndDisplay(
  state: State,
  raw: string,
  print: (text: string) => void = (text) => console.log(text),
) {
  const result = await say(state, raw, { deferMark: true });
  print(result.text);
  if (result.pending?.length) await markAlertsSeen(state, result.pending);
  return result;
}
export async function chat(state: State) {
  let since = (await state.pool.query("select clock_timestamp()::text as started")).rows[0].started;
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "You > " });
  console.log(chatIntro);
  const opening = await unseenAlerts(state);
  for (const alert of opening) console.log("\n" + alert.body);
  if (opening.length) await markAlertsSeen(state, opening);
  let busy = false;
  const tick = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const events = (
        await state.pool.query(
          "select body,event_time::text as cursor,notice_id,alert_id from (select body,sent as event_time,null::bigint as notice_id,null::bigint as alert_id from notices join requests on request=requests.id where actor='local' union all select body,due as event_time,null::bigint as notice_id,search_alerts.id as alert_id from search_alerts join requests on request=requests.id where actor='local' and sent is null union all select body,created as event_time,id as notice_id,null::bigint as alert_id from actor_notices where actor='local' and delivered is null) alerts where event_time>$1 order by event_time limit 100",
          [since],
        )
      ).rows as Array<{
        body: string;
        cursor: string;
        notice_id: string | null;
        alert_id: string | null;
      }>;
      for (const e of events) {
        console.log("\n" + e.body);
        since = e.cursor;
      }
      const noticeIds = events.flatMap((e) => (e.notice_id ? [e.notice_id] : []));
      const alertIds = events.flatMap((e) => (e.alert_id ? [e.alert_id] : []));
      if (noticeIds.length)
        await state.pool.query(
          "update actor_notices set delivered=now() where id=any($1::bigint[])",
          [noticeIds],
        );
      if (alertIds.length)
        await state.pool.query(
          "update search_alerts set sent=now() where id=any($1::bigint[]) and sent is null",
          [alertIds],
        );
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
          const result = await say(state, line, { deferMark: true });
          console.log(result.text);
          if (result.pending?.length) await markAlertsSeen(state, result.pending);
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
