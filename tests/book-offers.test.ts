import test from "node:test";
import assert from "node:assert/strict";
import type { Title } from "../packages/core/catalog";
import { verifiedVolume } from "../packages/core/local-offers";
import type { State } from "../packages/core/state";

const manga: Title = {
  id: "mangabaka:owned-volume",
  name: "Reef Garden",
  year: 2000,
  kind: "manga",
  aliases: [],
};
const row = { volume_number: 1, first_unit: 1, last_unit: 8 };

test("volume offers require a verified English edition covering the requested unit", async () => {
  const calls: unknown[][] = [];
  const state = {
    pool: {
      query: async (...args: unknown[]) => {
        calls.push(args);
        return { rows: [row] };
      },
    },
  } as unknown as State;
  const volume = await verifiedVolume(state, manga, 2, "volume-viz-en-v01");
  assert.deepEqual(volume, { ...row, edition: "viz-en-v01" });
  assert.match(String(calls[0]?.[0]), /format='volume'/);
  assert.deepEqual(calls[0]?.[1], [manga.id, "viz-en-v01", 2]);
  assert.equal(await verifiedVolume(state, manga, 1), undefined);
  assert.equal(await verifiedVolume(state, manga, 1, "proof.json"), undefined);
  await assert.rejects(verifiedVolume(state, manga, 1, "volume-../bad"), /BAD_MANIFEST/);
  const empty = { pool: { query: async () => ({ rows: [] }) } } as unknown as State;
  await assert.rejects(verifiedVolume(empty, manga, 9, "volume-viz-en-v01"), /VOLUME_REQUIRED/);
  const comic = { ...manga, kind: "comic" as const };
  const before = calls.length;
  assert.deepEqual(await verifiedVolume(state, comic, 2, "volume-viz-en-v01"), {
    ...row,
    edition: "viz-en-v01",
  });
  assert.equal(calls.length, before + 1);
  assert.match(String(calls[before]?.[0]), /format='collection'/);
  assert.deepEqual(calls[before]?.[1], [comic.id, "viz-en-v01", 2]);
  const other = { ...manga, kind: "movie" as const };
  await assert.rejects(verifiedVolume(state, other, 1, "volume-viz-en-v01"), /BAD_MANIFEST/);
});
