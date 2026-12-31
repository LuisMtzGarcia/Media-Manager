import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRgba, snapshotFailed } from "./snapshot";

function image(width: number, height: number, fill = 80) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill;
    data[i * 4 + 1] = fill;
    data[i * 4 + 2] = fill;
    data[i * 4 + 3] = 255;
  }
  return data;
}
function paint(data: Uint8Array, width: number, x: number, y: number, delta: number) {
  const p = (y * width + x) * 4;
  data[p] = Math.max(0, Math.min(255, data[p] + delta));
}

test("identical images pass and changed pixels are bounded by threshold", () => {
  const a = image(4, 3);
  const b = image(4, 3);
  const same = compareRgba(a, b, 4, 3, { threshold: 0.1 });
  assert.equal(same.diffPixels, 0);
  assert.equal(same.maxDelta, 0);
  assert.equal(snapshotFailed(same, 0), false);
  paint(b, 4, 1, 1, 20);
  const small = compareRgba(a, b, 4, 3, { threshold: 0.1 });
  assert.equal(small.diffPixels, 0, "0.078 delta should sit below the 0.1 threshold");
  paint(b, 4, 2, 1, 40);
  const changed = compareRgba(a, b, 4, 3, { threshold: 0.1 });
  assert.equal(changed.diffPixels, 1);
  assert.ok(changed.maxDelta > 0.15);
  assert.equal(snapshotFailed(changed, 0), true);
  assert.equal(snapshotFailed(changed, 1), false);
});

test("masks exclude volatile HUD regions and clip at image bounds", () => {
  const a = image(6, 4);
  const b = image(6, 4);
  for (const [x, y] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ])
    paint(b, 6, x, y, 120);
  const masked = compareRgba(a, b, 6, 4, {
    threshold: 0.05,
    masks: [{ x: -2, y: -2, width: 4, height: 4 }],
  });
  assert.equal(masked.diffPixels, 0);
  assert.equal(masked.maskedPixels, 4);
  assert.equal(masked.comparedPixels, 24 - 4);
  const overlap = compareRgba(a, b, 6, 4, {
    masks: [
      { x: 0, y: 0, width: 4, height: 4 },
      { x: 1, y: 1, width: 4, height: 4 },
    ],
  });
  assert.equal(overlap.maskedPixels, 19, "overlapping masks count once");
});

test("dimension and tolerance validation rejects bad input", () => {
  assert.throws(() => compareRgba(new Uint8Array(8), new Uint8Array(8), 2, 2));
  assert.throws(() => compareRgba(new Uint8Array(16), new Uint8Array(16), 0, 4));
  assert.throws(() =>
    compareRgba(image(2, 2), image(2, 2), 2, 2, { threshold: 1.5 }),
  );
  assert.throws(() =>
    compareRgba(image(2, 2), image(2, 2), 2, 2, { maxDiffPixels: -1 }),
  );
});
