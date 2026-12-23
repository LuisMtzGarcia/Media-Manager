import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import timersPromises = require("node:timers/promises");
import { command, control, instructions } from "../packages/core/controls";
import { QBittorrent } from "../packages/core/transfer";
import type { Storage } from "../packages/core/storage";
import { megaPath } from "../packages/core/mega";

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
  };
}

test("owner-scoped acquisition disable command is documented and rejects malformed requests without database access", async () => {
  assert.equal(command.test("/unacquire 12345678 7"), true);
  assert.match(instructions, /\/unacquire ID REVISION/);
  const db = {
    query: async () => {
      throw Error("DB_ACCESSED");
    },
  } as unknown as PoolClient;
  assert.match(await control(db, "local", "/unacquire bad 7"), /No changes made/);
  assert.match(await control(db, "local", "/unacquire 12345678"), /No changes made/);
});

test("MEGAcmd only accepts a specific owner account path, no keys or patterns", () => {
  assert.equal(megaPath("/Books/My sample.cbz"), "My sample.cbz");
  for (const input of ["https://mega.nz/file/a#key", "/../foo.cbz", "/books/*.cbz", "--help", "/books"])
    assert.throws(() => megaPath(input));
});
test("torrent start requires managed stopped state and re-read priorities, stop never deletes", async (t) => {
  const hash = "a".repeat(40);
  const old = process.env.QBIT_SID;
  process.env.QBIT_SID = "test";
  const waits: number[] = [];
  const restoreWait = replaceProperty(timersPromises, "setTimeout", (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  });
  t.after(restoreWait);
  const storage = {
    dir: async () => "managed",
    verify: async () => ({ free: 2 ** 40 }),
  } as unknown as Storage;
  let priorities = [0, 1],
    folder = "managed";
  const actions: string[] = [];
  const qb = new QBittorrent(async (url, opt) => {
    const route = new URL(String(url)).pathname.split("/").at(-1) ?? "";
    if (route === "info")
      return Response.json([{ hash, state: "stoppedDL", tags: "media-manager", save_path: folder }]);
    if (route === "files")
      return Response.json(
        priorities.map((priority, index) => ({ index, name: index + ".mkv", size: 1024, priority })),
      );
    assert.equal(opt?.method, "POST");
    actions.push(route);
    return new Response("");
  });
  try {
    await assert.rejects(qb.start(storage, hash, [0]), /SELECTION_NOT_CONFIRMED/);
    assert.deepEqual(waits, Array(20).fill(250));
    assert.ok(!actions.includes("start"));
    priorities = [1, 0];
    await qb.start(storage, hash, [0]);
    await qb.stop(storage, hash);
    assert.deepEqual(actions.slice(-2), ["start", "stop"]);
    folder = "external";
    await assert.rejects(qb.stop(storage, hash), /UNMANAGED_TORRENT/);
  } finally {
    restoreWait();
    if (old) process.env.QBIT_SID = old;
    else delete process.env.QBIT_SID;
  }
});
