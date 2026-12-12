import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { State } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { bounded } from "../packages/core/providers";
test("actual Komga page and Jellyfin direct byte range are readable on loopback", async (t) => {
  const state = new State();
  try {
    const assets = (
      await state.pool.query(
        "select title,report->>'remote' as id from assets where state='available' and unit=1 and title in ('demo','demo-tv')",
      )
    ).rows;
    const book = assets.find((a) => a.title === "demo"),
      video = assets.find((a) => a.title === "demo-tv");
    if (!book || !video) return t.skip("Run fixture workflows first");
    await new Storage().verify();
    const key = Buffer.from("manager@localhost.invalid:" + process.env.KOMGA_PASSWORD).toString(
      "base64",
    );
    const pic = await bounded(
      await fetch("http://127.0.0.1:25601/api/v1/books/" + book.id + "/pages/1", {
        headers: { Authorization: "Basic " + key },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      }),
      2 ** 20,
    );
    assert.equal((await sharp(pic).metadata()).width, 1200);
    const stream = await fetch("http://127.0.0.1:18096/Videos/" + video.id + "/stream?static=true", {
      headers: {
        Authorization: 'MediaBrowser Token="' + process.env.JELLY_KEY + '"',
        Range: "bytes=0-63",
      },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(stream.status, 206);
    const bytes = await bounded(stream, 64);
    assert.equal(bytes.readUInt32BE(), 0x1a45dfa3);
  } finally {
    await state.close();
  }
});
