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
test("subtitle provider prioritizes release and excludes forced-only results", async () => {
  const entry = (id: number, lang: string, forced = false) => ({
    attributes: {
      language: lang,
      release: "group",
      foreign_parts_only: forced,
      files: [{ file_id: id, file_name: "file.srt" }],
    },
  });
  const adapter = new OpenSubtitles("test", "fake", async () =>
    Response.json({ data: [entry(1, "es"), entry(2, "es-419"), entry(3, "en", true)] }),
  );
  assert.deepEqual(
    (await adapter.search("11", "group")).map((x) => x.id),
    [2, 1],
  );
  const bad = new OpenSubtitles("test", "fake", async () =>
    Response.json({ link: "https://other.invalid/credential" }),
  );
  await assert.rejects(bad.get({} as Storage, 1, 300), /UNSAFE_LINK/);
});
