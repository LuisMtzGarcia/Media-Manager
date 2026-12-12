import assert from "node:assert/strict";
import test from "node:test";
import { resolve, sample, isXkcd } from "../packages/core/catalog";
import { downloadXkcd } from "../packages/core/xkcd";
test("xkcd allows only four pinned issues, defaults to three and rejects changed content", async () => {
  const [series] = resolve("download xkcd");
  assert.ok(isXkcd(series));
  assert.ok(!isXkcd({ ...series, id: "another" }));
  assert.deepEqual(sample(series), [1, 2, 3]);
  assert.deepEqual(sample(series, 1, true), [1, 2, 3, 4]);
  let calls = 0;
  const fake: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(new URL(String(url)).host, "imgs.xkcd.com");
    assert.equal(init?.redirect, "error");
    return new Response("unexpected");
  };
  for (const n of [0, 5, 1.5, NaN]) await assert.rejects(downloadXkcd(n, fake), /NEEDS_SOURCE/);
  assert.equal(calls, 0);
  for (let n = 1; n <= 4; n++) await assert.rejects(downloadXkcd(n, fake), /CHECKSUM/);
  assert.equal(calls, 4);
});
