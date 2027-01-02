import { log } from "./log";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { catalog, isPlaceholderTitle, normalize, parse, resolve, type Kind, type Title } from "./catalog";
import { syncAllVerifiedEditions, syncVerifiedEditions } from "./verified-editions";
import { Queue } from "bullmq";
export const digest = (b: Buffer | string) => {
  const hash = createHash("sha256");
  if (typeof b === "string") {
    hash.update(b);
  } else {
    const chunk = 64 * 1024 ** 2;
    for (let offset = 0; offset < b.length; offset += chunk)
      hash.update(b.subarray(offset, Math.min(offset + chunk, b.length)));
  }
  return hash.digest("hex");
};
const migrationAliases: Record<string, { name: string; table: string; columns: string[] }> = {
  "0108_movie_preferences.sql": {
    name: "0107_movie_preferences.sql",
    table: "requests",
    columns: ["audio_preference", "subtitle_preference"],
  },
};
export const connection = () => ({
  host: "127.0.0.1",
  port: 16379,
  password: process.env.REDIS_PASSWORD,
  connectTimeout: 3000,
  maxRetriesPerRequest: 1,
});
export const queueName = "media-manager-v1";
export const searchQueueName = queueName + "-search";
export function openQueue(name: typeof queueName | typeof searchQueueName = queueName) {
  const q = new Queue(name, { connection: connection() });
  q.on("error", () => log("QUEUE_ERROR", undefined, "redis")); // observed by health probe and dispatcher
  return q;
}
export class State {
  readonly pool: Pool;
  constructor(schema?: string, port = 15432) {
    if (schema && !/^test_[a-f0-9]{32}$/.test(schema)) throw Error("INVALID_TEST_SCHEMA");
    this.pool = new Pool({
      options: schema ? "-c search_path=" + schema + ",public" : undefined,
      host: "127.0.0.1",
      port,
      user: "manager",
      database: "postgres",
      max: 8,
      connectionTimeoutMillis: 3000,
      statement_timeout: 15000,
      idle_in_transaction_session_timeout: 60000,
    });
    this.pool.on("error", () => log("DB_ERROR", undefined, "postgres"));
  }
  async tx<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query("begin");
      const result = await fn(db);
      await db.query("commit");
      return result;
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }
  async migrate() {
    await this.tx(async (db) => {
      await db.query("select pg_advisory_xact_lock(772015)");
      await db.query("create table if not exists migrations(name text primary key, hash text not null)");
      for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) {
        const sql = await readFile("migrations/" + file, "utf8");
        const hash = digest(sql.replaceAll("\r\n", "\n"));
        const old = (await db.query("select hash from migrations where name=$1", [file])).rows[0];
        if (old) {
          if (old.hash !== hash) throw Error("MIGRATION_DRIFT");
          continue;
        }
        const alias = migrationAliases[file];
        if (alias) {
          const prior = (await db.query("select hash from migrations where name=$1", [alias.name]))
            .rows[0];
          if (prior) {
            if (prior.hash !== hash) throw Error("MIGRATION_DRIFT");
            const found = await db.query(
              "select column_name from information_schema.columns where table_schema=current_schema() and table_name=$1 and column_name=any($2::text[])",
              [alias.table, alias.columns],
            );
            const present = new Set(found.rows.map((row: { column_name: string }) => row.column_name));
            if (!alias.columns.every((column) => present.has(column))) throw Error("MIGRATION_DRIFT");
            continue;
          }
        }
        await db.query(sql);
        await db.query("insert into migrations values($1,$2)", [file, hash]);
      }
      for (const t of catalog) {
        const found = await db.query("select id from titles where id=$1", [t.id]);
        if (!found.rowCount)
          await this.put(db, isPlaceholderTitle(t) ? { ...t, retired: true } : t);
      }
      await syncAllVerifiedEditions(db);
    });
  }
  async put(db: PoolClient, t: Title) {
    await db.query("insert into titles values($1,$2) on conflict(id) do update set data=EXCLUDED.data", [
      t.id,
      t,
    ]);
    for (const a of [t.name, ...t.aliases])
      await db.query("insert into aliases values($1,$2) on conflict do nothing", [t.id, normalize(a)]);
    await syncVerifiedEditions(db, t);
  }
  async search(
    db: PoolClient,
    text: string,
    options?: { kind?: Kind | null; query?: string },
  ) {
    const q = normalize(options?.query ?? parse(text).query);
    if (!q || q.length > 120) return [];
    const candidates = await db.query<{ data: Title }>(
      "select data from titles join (select title,max(similarity(name,$1)) score from aliases where name % $1 or name=$1 group by title order by score desc,title limit 50) a on a.title=titles.id where data->>'retired' is null",
      [q],
    );
    return resolve(
      text,
      candidates.rows.map((x) => x.data),
      options,
    );
  }
  async event(code: string, trace?: string, provider?: string, ms?: number) {
    log(code, trace, provider, ms);
    await this.pool.query("insert into events(code,trace,provider,duration) values($1,$2,$3,$4)", [
      code,
      trace,
      provider,
      ms,
    ]);
  }
  async close() {
    await this.pool.end();
  }
}
