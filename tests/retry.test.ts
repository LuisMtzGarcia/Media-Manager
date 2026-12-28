import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import type { State } from "../packages/core/state";
import { Pipeline } from "../packages/core/worker";
import * as worker from "../packages/core/worker";

const title: Title = {
  id: "movie:retry-test",
  name: "Retry Test",
  year: 2026,
  kind: "movie",
  aliases: [],
};

function processState(captured: unknown[][]) {
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("select pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (sql.startsWith("select a.*,t.data")) {
        return {
          rows: [
            {
              id: "asset-1",
              title: title.id,
              season: 1,
              unit: 1,
              state: "queued",
              data: title,
              filename: null,
              hash: null,
              report: null,
            },
          ],
        };
      }
      if (
        sql.startsWith(
          "select hash,source_name,size_bytes,evidence,volume_number,moved_to from sources",
        )
      ) {
        return {
          rows: [
            {
              hash: "a".repeat(64),
              source_name: "movie.mkv",
              size_bytes: "10",
              evidence: null,
              volume_number: null,
            },
          ],
        };
      }
      if (sql.startsWith("update assets set last_error=$3")) {
        captured.push(params);
        return { rows: [], rowCount: 1 };
      }
      throw Error("unexpected sql: " + sql);
    },
    release: () => undefined,
  };
  return {
    pool: { connect: async () => db },
    event: async () => undefined,
  } as unknown as State;
}

test("worker preserves operational filesystem error codes for retry", async () => {
  for (const code of ["ENOSPC", "EACCES", "EPERM", "EBUSY", "ENOENT"]) {
    const captured: unknown[][] = [];
    const state = processState(captured);
    const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
      state,
      storage: {
        verify: async () => {
          throw Object.assign(Error(code + ": synthetic filesystem failure"), { code });
        },
      },
      library: { verify: async () => "remote" },
    });
    await assert.rejects(pipeline.process("asset-1"), new RegExp(code));
    assert.equal(captured.length, 1);
    assert.equal(captured[0][2], code);
    assert.equal(captured[0][1], false, code + " is not an immediate hold");
  }
  for (const code of ["CROSS_VOLUME", "MOVE_BOTH_EXIST", "MOVE_MISSING", "MOVE_TARGET_MISMATCH"]) {
    const captured: unknown[][] = [];
    const state = processState(captured);
    const pipeline = Object.assign(Object.create(Pipeline.prototype) as Pipeline, {
      state,
      storage: {
        verify: async () => {
          throw Error(code);
        },
      },
      library: { verify: async () => "remote" },
    });
    await assert.rejects(pipeline.process("asset-1"), new RegExp(code));
    assert.equal(captured.length, 1);
    assert.equal(captured[0][2], code);
    assert.equal(captured[0][1], true, code + " needs the user and holds immediately");
  }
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
  for (const code of [...operational, ...refused]) {
    const asset = { id: "asset-1", state: "held", last_error: code };
    const state = {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.startsWith("update assets set state='queued'")) {
            const allowed = params[1] as string[];
            if (
              asset.state === "held" &&
              asset.id === params[0] &&
              allowed.includes(asset.last_error)
            ) {
              asset.state = "queued";
              return { rows: [], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith("select state,last_error from assets where id=$1")) {
            return asset.id === params[0]
              ? { rows: [{ state: asset.state, last_error: asset.last_error }] }
              : { rows: [] };
          }
          throw Error("unexpected sql: " + sql);
        },
      },
    } as unknown as State;
    const result = await retryAsset!(state, "asset-1");
    if (operational.includes(code)) {
      assert.equal(result.queued, 1, code);
      assert.equal(asset.state, "queued", code);
    } else {
      assert.equal(result.queued, 0, code);
      assert.equal(asset.state, "held", code);
      assert.match(result.message ?? "", new RegExp(code), code);
    }
  }
});
