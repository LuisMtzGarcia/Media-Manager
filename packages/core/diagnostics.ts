import { timingSafeEqual } from "node:crypto";
import { freemem, totalmem, uptime } from "node:os";
import { z } from "zod";
import { Storage } from "./storage";
import { openQueue, queueName, searchQueueName, type State } from "./state";
export const query = z
  .object({
    view: z
      .enum([
        "health",
        "failures",
        "trace",
        "stalled",
        "compatibility",
        "repeated",
        "jobs",
        "summary",
        "providers",
        "searches",
        "transfers",
        "telegram",
      ])
      .default("summary"),
    trace: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(15),
    offset: z.coerce.number().int().min(0).max(10000).default(0),
  })
  .strict();
export function authorized(header?: string, token = process.env.DASHBOARD_TOKEN) {
  if (!token || token.length < 32 || !header) return false;
  const expected = Buffer.from("Bearer " + token),
    actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}
export const storage = new Storage();
async function probe(url: string) {
  try {
    return (await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1800) })).ok
      ? "up"
      : "degraded";
  } catch {
    return "offline";
  }
}
async function queueHealth(name: typeof queueName | typeof searchQueueName) {
  const queue = openQueue(name);
  try {
    return await Promise.race([
      queue.getJobCounts("waiting", "active", "delayed", "failed"),
      new Promise<null>((r) => setTimeout(() => r(null), 2500).unref()),
    ]);
  } catch {
    return null;
  } finally {
    await queue.disconnect().catch(() => {});
  }
}
const failures = "code not in ('CONFIRMED','PROCESSING','AVAILABLE','NOTIFIED')";
function telegramConfigured() {
  const token = (process.env.TELEGRAM_TOKEN ?? "").trim();
  const users = (process.env.TELEGRAM_USERS ?? "").split(",").map((x) => x.trim());
  const after = (process.env.TELEGRAM_PAIRED_AFTER ?? "").trim();
  return (
    /^[1-9]\d{4,19}:[A-Za-z0-9_-]{25,100}$/.test(token) &&
    users.length > 0 &&
    users.every((x) => /^\d+$/.test(x)) &&
    (after === "" || (/^\d+$/.test(after) && Number.isSafeInteger(Number(after))))
  );
}
async function telegramTokenRejected(state: State) {
  try {
    const row = (
      await state.pool.query("select token_rejected from telegram_state where id=1")
    ).rows[0] as { token_rejected?: boolean } | undefined;
    return row?.token_rejected === true;
  } catch {
    return false;
  }
}
function telegramStatus(configured: boolean, rejected: boolean) {
  if (rejected) return "not working: check TELEGRAM_TOKEN";
  return configured ? "configured" : "not configured";
}
export class Diagnostics {
  constructor(private state: State) {}
  async report(input: unknown) {
    const q = query.parse(input);
    const sql = async (stmt: string, values: unknown[] = []) =>
      (await this.state.pool.query(stmt, values)).rows;
    const page = [q.limit, q.offset];
    const history = "select id,trace,code,provider,duration,happened from events where ";
    const jobs = "select id,state,attempts,changed,bytes,season,unit from assets ";
    const providers =
      "select provider,last_success,last_error,failures,paused_until from discovery_health order by provider limit $1 offset $2";
    const searches =
      "select request,phase,attempt,enabled,due,expires,changed from searches where ($3::uuid is null or request=$3) order by changed desc,request limit $1 offset $2";
    const transfers = `select request,asset,state,progress,failures,error,changed,progress_at,
        (state in ('planned','downloading','checking','staging') and progress_at<=now()-interval '30 minutes') as stalled
        from acquisition_steps where ($3::uuid is null or request=$3 or asset=$3) order by changed desc,asset limit $1 offset $2`;
    switch (q.view) {
      case "providers":
        return sql(providers, page);
      case "searches":
        return sql(searches, [...page, q.trace ?? null]);
      case "transfers":
        return sql(transfers, [...page, q.trace ?? null]);
      case "telegram": {
        const rows = await sql(
          "select count(*) filter (where state='pending')::int pending,count(*) filter (where state='failed')::int failed from telegram_outbox",
        );
        const configured = telegramConfigured();
        const rejected = await telegramTokenRejected(this.state);
        return {
          status: telegramStatus(configured, rejected),
          configured,
          pending: Number(rows[0]?.pending ?? 0),
          failed: Number(rows[0]?.failed ?? 0),
        };
      }
      case "trace":
        if (!q.trace) throw Error("TRACE_REQUIRED");
        return sql(
          `select id,trace,code,provider,duration,happened,'event' as source from events where trace=$3 or trace in
           (select a.id from requests r join assets a on a.title=r.title and a.season=r.season and a.unit=any(r.units) where r.id=$3)
           union all select id,request,code,'discovery',null,happened,'search' from search_log where request=$3
           order by happened desc,source desc,id desc limit $1 offset $2`,
          [...page, q.trace],
        );
      case "failures":
        return sql(history + failures + " order by id desc limit $1 offset $2", page);
      case "repeated":
        return sql(
          "select code,provider,count(*) occurrences,max(happened) latest from events where " +
            failures +
            " group by code,provider having count(*)>1 order by latest desc limit $1 offset $2",
          page,
        );
      case "compatibility":
        return sql(
          "select id,hash,report from assets where report is not null order by changed desc limit $1 offset $2",
          page,
        );
      case "stalled":
        return sql(
          jobs +
            "where state in ('running','published','queued','retry') and changed<now()-interval '5 minutes' order by changed limit $1 offset $2",
          page,
        );
      case "jobs":
        return sql(jobs + "order by changed desc limit $1 offset $2", page);
      default: {
        const [db, queue, searchQueue, disk, komga, jellyfin, ai, outbox, rejected] =
          await Promise.all([
            sql("select 1")
              .then(() => true)
              .catch(() => false),
            queueHealth(queueName),
            queueHealth(searchQueueName),
            storage.verify().catch(() => null),
            probe("http://127.0.0.1:25601/api/v1/claim"),
            probe("http://127.0.0.1:18096/health"),
            probe("http://127.0.0.1:8080/v1/models"),
            sql(
              "select count(*) filter (where state='pending')::int pending,count(*) filter (where state='failed')::int failed from telegram_outbox",
            )
              .then((rows) => rows[0])
              .catch(() => ({ pending: 0, failed: 0 })),
            telegramTokenRejected(this.state),
          ]);
        const configured = telegramConfigured();
        const telegram = {
          status: telegramStatus(configured, rejected),
          configured,
          pending: Number(outbox?.pending ?? 0),
          failed: Number(outbox?.failed ?? 0),
        };
        const health = {
          db,
          queue,
          searchQueue,
          disk,
          komga,
          jellyfin,
          ai,
          telegram,
          uptime: uptime(),
          freeMemory: freemem(),
          memory: totalmem(),
          rss: process.memoryUsage().rss,
        };
        if (!db || q.view === "health") return health;
        return {
          health,
          telegram,
          providers: await sql(providers, page),
          searches: await sql(searches, [...page, q.trace ?? null]),
          transfers: await sql(transfers, [...page, q.trace ?? null]),
          distribution: await sql(
            "select data->>'kind' kind,state,count(*) count,sum(bytes) bytes from assets join titles on title=titles.id group by 1,2 limit 50",
          ),
          recent: await sql(history + failures + " order by id desc limit $1 offset $2", page),
          active: await sql(
            jobs + "where state<>'available' order by changed desc limit $1 offset $2",
            page,
          ),
          performance: await sql(
            "select provider,round(avg(duration)) avg_ms,count(*) samples from events where duration is not null group by provider limit 30",
          ),
        };
      }
    }
  }
}
