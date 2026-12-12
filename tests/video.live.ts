import assert from "node:assert/strict";
import test from "node:test";
import { inspectVideo } from "../packages/core/video";
import { Storage } from "../packages/core/storage";
import { join } from "node:path";
import { State } from "../packages/core/state";
test("ffprobe, MediaInfo and MKVToolNix agree on generated file, absent sync evidence holds", async (t) => {
  const state = new State();
  try {
    const row = (
      await state.pool.query(
        "select filename from assets where title='demo-tv' and state='available' limit 1",
      )
    ).rows[0];
    if (!row) return t.skip("First run Harbor Lights workflow");
    const dir = await new Storage().dir(["Library", "TV Shows"]);
    assert.ok(row.filename.startsWith(join(dir, "Harbor Lights (2026)")));
    const report = await inspectVideo(row.filename, []);
    assert.equal(report.mkvTracks, 4);
    assert.equal(report.embedded.length, 2);
    assert.equal(report.ready, false);
  } finally {
    await state.close();
  }
});
