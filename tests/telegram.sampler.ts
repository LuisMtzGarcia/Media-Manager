// Explicit opt-in. Downloads one licensed image, publishes a CBZ on ExtHDD
// and scans the real Komga library. No Telegram messages leave this test.
import test from "node:test";
import assert from "node:assert/strict";
import { State, digest } from "../packages/core/state";
import { Pipeline } from "../packages/core/worker";
import { consume } from "../packages/core/telegram";

import { bounded } from "../packages/core/providers";
test("simulated private Telegram request downloads xkcd 4 and Komga serves its original page", async () => {
  const parent = new State();
  await parent.migrate();
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  await parent.pool.query("create schema " + schema);
  const s = new State(schema);
  const replies: string[] = [],
    notices: string[] = [];
  const p = new Pipeline(s, undefined, async (_, body) => {
    notices.push(body);
  });
  try {
    await s.migrate();
    const updates = ["Download xkcd issue 4", "yes"].map((text, i) => ({
      update_id: i + 1,
      message: { text, from: { id: 42 }, chat: { type: "private", id: 42 } },
    }));
    const bot = {
      poll: async (offset: number) => updates.filter((u) => u.update_id >= offset),
      send: async (_: string, text: string) => {
        replies.push(text);
      },
    };
    await consume(s, bot, new Set(["42"]));
    await consume(s, bot, new Set(["42"]));
    assert.equal(replies.length, 2);
    assert.match(replies[0], /xkcd.com download/);
    assert.match(replies[1], /queued/);
    const rows = await s.pool.query("select id from assets where title='xkcd:sample'");
    assert.equal(rows.rowCount, 1);
    await p.process(rows.rows[0].id);
    await p.deliver("local");
    assert.equal(notices.length, 0);
    await p.deliver("telegram");
    await p.deliver("telegram");
    assert.equal(notices.length, 1);
    assert.match(notices[0], /available/);
    const { remote } = (
      await s.pool.query("select report->>'remote' remote from assets where state='available'")
    ).rows[0];
    const key = Buffer.from("manager@localhost.invalid:" + process.env.KOMGA_PASSWORD).toString(
      "base64",
    );
    const pic = await bounded(
      await fetch("http://127.0.0.1:25601/api/v1/books/" + remote + "/pages/1", {
        headers: { Authorization: "Basic " + key },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      }),
      256 * 1024,
    );
    assert.equal(digest(pic), "60204bcdf32c763beec1913a8b635df6a35ffd8c5dcf042ffda8f0a1a32e6ce6");
  } finally {
    await p.close();
    await s.close();
    await parent.pool.query("drop schema " + schema + " cascade");
    await parent.close();
  }
});
