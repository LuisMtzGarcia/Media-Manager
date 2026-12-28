import type { PoolClient } from "pg";
import { win32 } from "node:path";
import type { State } from "./state";
import type { MoveIntent, MoveJournal, Storage } from "./storage";

export class DbMoveJournal implements MoveJournal {
  constructor(private readonly state: State) {}
  async begin(intent: MoveIntent) {
    const result = await this.state.pool.query(
      `insert into import_moves(asset,source,target,size_bytes,sha256,state,updated)
       values($1,$2,$3,$4,$5,'intent',now())
       on conflict(source,target) do update set
         asset=coalesce(excluded.asset,import_moves.asset),
         size_bytes=excluded.size_bytes,
         sha256=excluded.sha256,
         state='intent',
         error=null,
         updated=now()
       returning id,state`,
      [intent.asset ?? null, intent.source, intent.target, intent.bytes, intent.hash],
    );
    return result.rows[0] as { id: string; state: string };
  }
  async finish(id: string, target: string, leftoverSource?: string) {
    await this.state.tx(async (db) => {
      const row = (
        await db.query(
          "update import_moves set state='done',error=null,leftover_source=$2::text,updated=now() where id=$1 returning asset,source,target",
          [id, leftoverSource ?? null],
        )
      ).rows[0] as { asset: string | null; source: string; target: string } | undefined;
      if (!row) return;
      if (row.asset) {
        await db.query("update sources set moved_to=$2,moved_at=now() where asset=$1", [
          row.asset,
          target,
        ]);
        await db.query("update post_transfers set moved_to=$2 where asset=$1", [
          row.asset,
          target,
        ]);
        await db.query("update acquisition_steps set moved_to=$2 where asset=$1", [
          row.asset,
          target,
        ]);
      }
    });
  }
  async hold(id: string, code: string) {
    await this.state.pool.query(
      "update import_moves set state='held',error=$2,updated=now() where id=$1 and state<>'done'",
      [id, code],
    );
  }
  async discardSource(source: string, asset: string | undefined, _hash: string, moveId: string) {
    try {
      const leaf = win32.basename(source);
      const match = source.match(/[\\/]Downloads[\\/]Incomplete[\\/](.+)$/i);
      const relative = match ? match[1].replaceAll("\\", "/") : null;
      const row = (
        await this.state.pool.query(
          `select
             exists(select 1 from sources where source_name=$1 and ($2::uuid is null or asset<>$2)) as source_ref,
             exists(select 1 from post_transfers where ($2::uuid is null or asset<>$2)
               and state in ('pending','working','held') and $3::text is not null and path=$3) as post_ref,
             exists(select 1 from import_moves where source=$4 and state='intent' and id<>$5) as move_ref`,
          [leaf, asset ?? null, relative, source, moveId],
        )
      ).rows[0] as
        | { source_ref?: boolean; post_ref?: boolean; move_ref?: boolean }
        | undefined;
      return !!row && !row.source_ref && !row.post_ref && !row.move_ref;
    } catch {
      return false;
    }
  }
}

export async function reconcileImportMoves(state: State, storage: Storage) {
  let rows: { id: string; asset: string | null; source: string; target: string; size_bytes: string | number; sha256: string }[];
  try {
    rows = (
      await state.pool.query(
        "select id,asset,source,target,size_bytes,sha256 from import_moves where state='intent' or (state='held' and error='VOLUME_OFFLINE') order by updated limit 100",
      )
    ).rows as typeof rows;
  } catch {
    return 0;
  }
  const journal = new DbMoveJournal(state);
  for (const row of rows) {
    let client: PoolClient | undefined;
    try {
      client = await state.pool.connect();
      const locked = (
        await client.query("select pg_try_advisory_lock(hashtextextended($1,59)) ok", [row.id])
      ).rows[0]?.ok;
      if (!locked) continue;
      try {
        await storage.moveVerified(row.source, row.target, Number(row.size_bytes), row.sha256, {
          journal,
          ...(row.asset ? { asset: row.asset } : {}),
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "VOLUME_OFFLINE") {
          await state.pool
            .query(
              "update import_moves set state='intent',error=null,updated=now() where id=$1 and state<>'done'",
              [row.id],
            )
            .catch(() => undefined);
        } else if (
          ["MOVE_BOTH_EXIST", "MOVE_MISSING", "MOVE_TARGET_MISMATCH", "CHECKSUM", "CROSS_VOLUME"].includes(
            code,
          )
        )
          await journal.hold(row.id, code);
      } finally {
        await client
          .query("select pg_advisory_unlock(hashtextextended($1,59))", [row.id])
          .catch(() => undefined);
      }
    } catch {
      // A missing table or test double must not stop reconciliation of other work.
    } finally {
      client?.release(true);
    }
  }
  return rows.length;
}
