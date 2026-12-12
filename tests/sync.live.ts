import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Storage } from "../packages/core/storage";
import { align } from "../packages/core/sync";
import { shiftSrt } from "../packages/core/subtitles";
test("ALASS corrects 2 s synthetic offset and preserves both input files", async () => {
  const storage = new Storage();
  const clock = (s: number) => new Date(s * 1000).toISOString().slice(11, 23).replace(".", ",");
  const reference = Array.from({ length: 42 }, (_, i) => {
    const start = i * 6 + 1 + (i % 3);
    return i + 1 + "\n" + clock(start) + " --> " + clock(start + 1 + (i % 2)) + "\nSample " + i + "\n\n";
  }).join("");
  const shifted = shiftSrt(reference, 2000, 260);
  const paths = ["Downloads", "Complete"];
  const ref = await storage.publish(paths, "test-reference.srt", Buffer.from(reference));
  const bad = await storage.publish(paths, "test-shifted.srt", Buffer.from(shifted));
  const result = await align(storage, "test-reference.srt", "test-shifted.srt", 260);
  assert.ok(result.p95StartDeltaMs < 100);
  assert.equal(await readFile(ref, "utf8"), reference);
  assert.equal(await readFile(bad, "utf8"), shifted);
});
