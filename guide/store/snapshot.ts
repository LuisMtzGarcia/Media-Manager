export type SnapshotMask = { x: number; y: number; width: number; height: number };
export type SnapshotOptions = {
  /** Maximum per-channel delta (0..1) still treated as equal. */
  threshold?: number;
  /** Maximum number of differing pixels allowed. */
  maxDiffPixels?: number;
  masks?: readonly SnapshotMask[];
};
export type SnapshotResult = {
  width: number;
  height: number;
  comparedPixels: number;
  maskedPixels: number;
  diffPixels: number;
  maxDelta: number;
};

/**
 * Deterministic RGBA screenshot comparison with masks and tolerances. Both
 * buffers must be top-down RGBA with the same dimensions.
 */
export function compareRgba(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  options: SnapshotOptions = {},
): SnapshotResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    throw Error("Invalid snapshot dimensions");
  const expected = width * height * 4;
  if (a.length !== expected || b.length !== expected)
    throw Error("Snapshot buffers do not match dimensions");
  const threshold = options.threshold ?? 0.12;
  const maxDiffPixels = options.maxDiffPixels ?? 0;
  if (!(threshold >= 0 && threshold <= 1) || !(maxDiffPixels >= 0))
    throw Error("Invalid snapshot tolerances");
  const masks = options.masks ?? [];
  const tallies = new Uint8Array(width * height);
  let masked = 0;
  for (const mask of masks) {
    const x0 = Math.max(0, Math.floor(mask.x));
    const y0 = Math.max(0, Math.floor(mask.y));
    const x1 = Math.min(width, Math.ceil(mask.x + mask.width));
    const y1 = Math.min(height, Math.ceil(mask.y + mask.height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * width + x;
        if (!tallies[i]) {
          tallies[i] = 1;
          masked++;
        }
      }
    }
  }
  let diffPixels = 0;
  let maxDelta = 0;
  for (let i = 0; i < width * height; i++) {
    if (tallies[i]) continue;
    const p = i * 4;
    const dr = Math.abs(a[p] - b[p]);
    const dg = Math.abs(a[p + 1] - b[p + 1]);
    const db = Math.abs(a[p + 2] - b[p + 2]);
    const da = Math.abs(a[p + 3] - b[p + 3]);
    const delta = Math.max(dr, dg, db, da) / 255;
    if (delta > maxDelta) maxDelta = delta;
    if (delta > threshold) diffPixels++;
  }
  return {
    width,
    height,
    comparedPixels: width * height - masked,
    maskedPixels: masked,
    diffPixels,
    maxDelta,
  };
}

export function snapshotFailed(result: SnapshotResult, maxDiffPixels = 0) {
  return result.diffPixels > maxDiffPixels;
}
