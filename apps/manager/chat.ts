import { createInterface } from "node:readline";
import type { Pool, PoolClient } from "pg";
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
export type LocalAlert = {
  kind: "search" | "notice" | "completion";
  id: string;
  body: string;
  at: string;
};
const unseenAlertSql = `select kind,id,body,event_time::text as at,count(*) over()::int as total from (
  select 'search' as kind,search_alerts.id::text as id,body,due as event_time from search_alerts join requests on request=requests.id where actor='local' and sent is null
  union all
  select 'notice' as kind,id::text as id,body,created as event_time from actor_notices where actor='local' and delivered is null
  union all
  select 'completion' as kind,n.request::text as id,n.body,n.sent as event_time
  from notices n join requests r on r.id=n.request
  left join actor_display d on d.actor='local'
  where r.actor='local' and d.displayed_through is not null and (
    n.sent>d.displayed_through or
    (n.sent=d.displayed_through and (d.last_request is null or n.request>d.last_request))
  )
) alerts order by event_time,kind,id limit $1`;
export async function unseenAlertsPage(
  state: State,
  limit = ALERT_LIMIT,
): Promise<{ alerts: LocalAlert[]; remaining: number }> {
  const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
  const rows = (
    await state.pool.query(unseenAlertSql, [bounded])
  ).rows as Array<LocalAlert & { total: number }>;
  const alerts = rows.map(({ total: _total, ...alert }) => alert);
  const remaining = rows.length ? Math.max(0, Number(rows[0].total) - rows.length) : 0;
  return { alerts, remaining };
}
export async function unseenAlerts(state: State, limit = ALERT_LIMIT): Promise<LocalAlert[]> {
  return (await unseenAlertsPage(state, limit)).alerts;
}
async function markCompletionSeen(db: Pool | PoolClient, ids: string[]) {
  if (!ids.length) return;
  const client = db as PoolClient;
  const latest = (
    await client.query(
      "select request,sent from notices where request=any($1::uuid[]) order by sent desc,request desc limit 1",
      [ids],
    )
  ).rows[0] as { request: string; sent: Date | string } | undefined;
  if (!latest) return;
  await client.query(
    `insert into actor_display(actor,displayed_through,last_request) values('local',$1::timestamptz,$2::uuid)
     on conflict(actor) do update set displayed_through=excluded.displayed_through,last_request=excluded.last_request
     where actor_display.displayed_through<excluded.displayed_through
        or (actor_display.displayed_through=excluded.displayed_through and (actor_display.last_request is null or actor_display.last_request<excluded.last_request))`,
    [latest.sent, latest.request],
  );
}
async function markAlertsWith(db: Pool | PoolClient, alerts: LocalAlert[]) {
  const client = db as PoolClient;
  const searchIds = alerts.filter((alert) => alert.kind === "search").map((alert) => alert.id);
  const noticeIds = alerts.filter((alert) => alert.kind === "notice").map((alert) => alert.id);
  const completionIds = alerts
    .filter((alert) => alert.kind === "completion")
    .map((alert) => alert.id);
  if (searchIds.length)
    await client.query(
      "update search_alerts set sent=now() where id=any($1::bigint[]) and sent is null",
      [searchIds],
    );
  if (noticeIds.length)
    await client.query(
      "update actor_notices set delivered=now() where id=any($1::bigint[]) and delivered is null",
      [noticeIds],
    );
  await markCompletionSeen(client, completionIds);
}
export async function markAlertsSeen(state: State, alerts: LocalAlert[]) {
  await markAlertsWith(state.pool, alerts);
}
export async function displayAlerts(
  state: State,
  print: (body: string) => void | Promise<void>,
  limit = ALERT_LIMIT,
): Promise<{ alerts: LocalAlert[]; remaining: number }> {
  const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
  return state.tx(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended('local-chat-display',59))");
    const rows = (await db.query(unseenAlertSql, [bounded])).rows as Array<
      LocalAlert & { total: number }
    >;
    const alerts = rows.map(({ total: _total, ...alert }) => alert);
    const remaining = rows.length ? Math.max(0, Number(rows[0].total) - rows.length) : 0;
    for (const alert of alerts) await print(alert.body);
    await markAlertsWith(db, alerts);
    return { alerts, remaining };
  });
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
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "You > " });
  console.log(chatIntro);
  const opening = await displayAlerts(state, (body) => console.log("\n" + body));
  if (opening.remaining > 0) console.log(`\n${opening.remaining} more remain.`);
  let busy = false;
  const tick = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const events = await displayAlerts(state, (body) => console.log("\n" + body), 100);
      if (events.alerts.length) rl.prompt(true);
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
