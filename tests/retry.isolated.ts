import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { digest, type State } from "../packages/core/state";
import { Pipeline } from "../packages/core/worker";
import * as worker from "../packages/core/worker";
import { withSchema } from "./helpers/pg";

const title: Title = {
  id: "movie:retry-test",
  name: "Retry Test",
  year: 2026,
  kind: "movie",
  aliases: [],
};

async function seedProcessAsset(state: State, unit: number) {
  const assetId = crypto.randomUUID();
  await state.tx(async (db) => {
    await state.put(db, title);
  });
  await state.pool.query(
    "insert into assets(id,title,season,unit,state) values($1,$2,1,$3,'queued')",
    [assetId, title.id, unit],
  );
  await state.pool.query(
    "insert into sources(asset,hash,source_name,size_bytes,evidence) values($1,$2,$3,$4,$5::jsonb)",
    [assetId, digest(assetId), "movie.mkv", 10, "{}"],
  );
  return assetId;
}

test("worker preserves operational filesystem error codes for retry", async () => {
  await withSchema(async (state) => {
    let unit = 1;
    for (const code of ["ENOSPC", "EACCES", "EPERM", "EBUSY", "ENOENT"]) {
      const assetId = await seedProcessAsset(state, unit++);
      const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
        state,
        storage: {
          verify: async () => {
            throw Object.assign(Error(code + ": synthetic filesystem failure"), { code });
          },
        },
        library: { verify: async () => "remote" },
      });
      await assert.rejects(pipeline.process(assetId), new RegExp(code));
      const asset = (
        await state.pool.query("select state,last_error,attempts from assets where id=$1", [
          assetId,
        ])
      ).rows[0] as { state: string; last_error: string; attempts: number };
      assert.equal(asset.last_error, code);
      assert.equal(asset.state, "retry", code + " is not an immediate hold");
      assert.equal(asset.attempts, 1);
    }
    for (const code of ["CROSS_VOLUME", "MOVE_BOTH_EXIST", "MOVE_MISSING", "MOVE_TARGET_MISMATCH"]) {
      const assetId = await seedProcessAsset(state, unit++);
      const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
        state,
        storage: {
          verify: async () => {
            throw Error(code);
          },
        },
        library: { verify: async () => "remote" },
      });
      await assert.rejects(pipeline.process(assetId), new RegExp(code));
      const asset = (
        await state.pool.query("select state,last_error,attempts from assets where id=$1", [
          assetId,
        ])
      ).rows[0] as { state: string; last_error: string; attempts: number };
      assert.equal(asset.last_error, code);
      assert.equal(asset.state, "held", code + " needs the user and holds immediately");
      assert.equal(asset.attempts, 1);
    }
  });
});

test("retry command requeues operational codes and refuses identity, checksum or unsafe failures with a reason", async () => {
  const retryAsset = (worker as unknown as {
    retryAsset?: (state: State, id: string) => Promise<{ queued: number; message?: string }>;
  }).retryAsset;
  assert.equal(typeof retryAsset, "function");
  const operational = [
    "SCAN_PENDING",
    "VOLUME_OFFLINE",
    "KOMGA_HTTP",
    "JELLY_HTTP",
    "LOW_SPACE",
    "TORRENT_SEEDING",
    "TORRENT_PACK_PENDING",
    "PROCESS_FAILED",
    "ENOSPC",
    "EACCES",
    "EPERM",
    "EBUSY",
    "ENOENT",
  ];
  const refused = ["CHECKSUM", "BAD_METADATA", "UNSAFE_FILE", "UNSAFE_PATH", "IDENTITY_REVIEW"];
  await withSchema(async (state) => {
    for (const code of [...operational, ...refused]) {
      const assetId = crypto.randomUUID();
      await state.pool.query(
        "insert into assets(id,title,season,unit,state,last_error) values($1,null,1,1,'held',$2)",
        [assetId, code],
      );
      const result = await retryAsset!(state, assetId);
      const asset = (
        await state.pool.query("select state,last_error,attempts from assets where id=$1", [
          assetId,
        ])
      ).rows[0] as { state: string; last_error: string; attempts: number };
      if (operational.includes(code)) {
        assert.equal(result.queued, 1, code);
        assert.equal(asset.state, "queued", code);
        assert.equal(asset.attempts, 0, code);
      } else {
        assert.equal(result.queued, 0, code);
        assert.equal(asset.state, "held", code);
        assert.match(result.message ?? "", new RegExp(code), code);
      }
    }
  });
});
