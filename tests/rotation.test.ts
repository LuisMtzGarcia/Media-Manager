import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { rotating } from "../packages/core/log";
import { OpenSubtitles } from "../packages/core/sync";
import type { Storage } from "../packages/core/storage";
test("rotation enforces retention in an isolated log directory", async () => {
  const path = join(".runtime", "rotation", crypto.randomUUID());
  const log = rotating(path, "1K", 2);
  for (let i = 0; i < 5; i++) {
    const ready = once(log, "rotated");
    log.write(String(i).repeat(1200) + "\\n");
    await ready;
  }
  const done = once(log, "finish");
  log.end();
  await done;
  const names = (await readdir(path)).filter((x) => x.endsWith(".log") && x !== "manager.log");
  assert.equal(names.length, 2);
  const kept = await Promise.all(names.map((x) => readFile(join(path, x), "utf8")));
  assert.deepEqual(kept.map((x) => x[0]).sort(), ["3", "4"]);
});
test("subtitle download rejects untrusted links with UNSAFE_LINK", async () => {
  const bad = new OpenSubtitles("test", "fake", async () =>
    Response.json({ link: "https://other.invalid/credential" }),
  );
  await assert.rejects(bad.get({} as Storage, 1, 300), /UNSAFE_LINK/);
});
