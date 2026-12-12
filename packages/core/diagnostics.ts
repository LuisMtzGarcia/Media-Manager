import { timingSafeEqual } from "node:crypto";
import { freemem, totalmem, uptime } from "node:os";
import { z } from "zod";
import { Storage } from "./storage";
import { openQueue, type State } from "./state";
export const query = z
  .object({
    view: z
      .enum(["health", "failures", "trace", "stalled", "compatibility", "repeated", "jobs", "summary"])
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
async function queueHealth() {
  const queue = openQueue();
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
export class Diagnostics {
  constructor(private state: State) {}
  async report(input: unknown) {
    const q = query.parse(input);
    const sql = async (stmt: string, values: unknown[] = []) =>
      (await this.state.pool.query(stmt, values)).rows;
    const page = [q.limit, q.offset];
    const history = "select id,trace,code,provider,duration,happened from events where ";
    const jobs = "select id,state,attempts,changed,bytes,season,unit from assets ";
    switch (q.view) {
      case "trace":
        if (!q.trace) throw Error("TRACE_REQUIRED");
        return sql(
          history +
            "trace=$3 or trace in (select a.id from requests r join assets a on a.title=r.title and a.season=r.season and a.unit=any(r.units) where r.id=$3) order by id desc limit $1 offset $2",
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
        const [db, queue, disk, komga, jellyfin, ai] = await Promise.all([
          sql("select 1")
            .then(() => true)
            .catch(() => false),
          queueHealth(),
          storage.verify().catch(() => null),
          probe("http://127.0.0.1:25601/api/v1/claim"),
          probe("http://127.0.0.1:18096/health"),
          probe("http://127.0.0.1:8080/v1/models"),
        ]);
        const health = {
          db,
          queue,
          disk,
          komga,
          jellyfin,
          ai,
          uptime: uptime(),
          freeMemory: freemem(),
          memory: totalmem(),
          rss: process.memoryUsage().rss,
        };
        if (!db || q.view === "health") return health;
        return {
          health,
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
