import test from "node:test";
import assert from "node:assert/strict";
import { State, digest } from "../packages/core/state";
import { Storage } from "../packages/core/storage";
import { authorizedBook } from "../packages/core/transfer";
import { generateBook } from "../packages/core/books";
import { catalog } from "../packages/core/catalog";
import { readFile } from "node:fs/promises";
test("real external staging, provider fallback, checksum, quarantine and duplicate publication", async () => {
  const s = new State(),
    storage = new Storage();
  const fixture = await generateBook(catalog[0], 4);
  async function download(data: Buffer) {
    const inspect = async () => ({ name: "authorized.cbz", bytes: data.length });
    const failed = { inspect, range: async () => new Response("failure", { status: 503 }) };
    const source = { inspect, range: async () => new Response(new Uint8Array(data)) };
    return authorizedBook(
      s,
      storage,
      [failed, source],
      digest(data),
      data.length,
      new AbortController().signal,
      () => {},
    );
  }
  try {
    const file = await download(fixture);
    assert.deepEqual(await readFile(file), fixture);
    assert.equal(await download(fixture), file);
    await assert.rejects(download(Buffer.from("invalid archive test fixture")), /QUARANTINED/);
  } finally {
    await s.close();
  }
});
