"""Per-rectangle filtering for the packed After Hours store lightmap."""
import math

import numpy as np

STEPS = (1, 2, 4)
RADIUS = 2
THRESHOLD = .003
EDGE_PAD = 3
BATCH_PIXELS = 262144


def luminance(rgb):
    """Rec709 luminance over the last axis, in linear float RGB."""
    return rgb[..., 0] * .2126 + rgb[..., 1] * .7152 + rgb[..., 2] * .0722


def assert_disjoint(rects, size):
    """Validate bounds and reject any overlap between packed rectangles."""
    grid = np.zeros((size + 1, size + 1), dtype=np.int32)
    for rect in rects:
        x, y, w, h = (int(v) for v in rect[:4])
        if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > size or y + h > size:
            raise ValueError("Packed rectangle out of bounds: %r" % (rect,))
        grid[y, x] += 1
        grid[y + h, x] -= 1
        grid[y, x + w] -= 1
        grid[y + h, x + w] += 1
    np.cumsum(grid, axis=0, out=grid)
    np.cumsum(grid, axis=1, out=grid)
    if int(grid.max()) > 1:
        raise ValueError("Packed rectangles overlap")


def _filter_batch(work, steps, radius, threshold):
    """Filter independent charts stacked as (count, height, width, 3)."""
    work = np.asarray(work, dtype=np.float64)
    if work.ndim != 4 or work.shape[-1] != 3:
        raise ValueError("Expected batch shaped (count, height, width, 3)")
    if not np.isfinite(work).all():
        raise ValueError("Baked illumination is not finite")
    count, rows, cols, _ = work.shape
    for step in steps:
        v = luminance(work)
        alive = v >= threshold
        sigma = (.07 + .48 * np.minimum(1.5, v)) / math.sqrt(step)
        acc = np.zeros_like(work)
        total = np.zeros((count, rows, cols), dtype=np.float64)
        for dy in range(-radius, radius + 1):
            oy = dy * step
            y0 = max(0, -oy)
            y1 = min(rows, rows - oy)
            if y0 >= y1:
                continue
            for dx in range(-radius, radius + 1):
                ox = dx * step
                x0 = max(0, -ox)
                x1 = min(cols, cols - ox)
                if x0 >= x1:
                    continue
                vc = v[:, y0:y1, x0:x1]
                nc = work[:, y0 + oy:y1 + oy, x0 + ox:x1 + ox]
                tc = v[:, y0 + oy:y1 + oy, x0 + ox:x1 + ox]
                valid = alive[:, y0:y1, x0:x1] & (tc >= threshold)
                diff = (vc - tc) / sigma[:, y0:y1, x0:x1]
                weight = np.exp(-.5 * (dx * dx + dy * dy + diff * diff))
                weight = np.where(valid, weight, 0.0)
                acc[:, y0:y1, x0:x1] += weight[..., None] * nc
                total[:, y0:y1, x0:x1] += weight
        out = np.zeros_like(work)
        # The center tap is valid for every live pixel, so its weight is 1.
        if not np.all(total[alive] > 0):
            raise AssertionError("Center tap missing from filter")
        mask = np.broadcast_to(alive[..., None], out.shape)
        np.divide(acc, total[..., None], out=out, where=mask)
        work = out
        if not np.isfinite(work).all():
            raise ValueError("Filtered illumination is not finite")
    return work


def filter_atlas(rgb, charts, steps=STEPS, radius=RADIUS, threshold=THRESHOLD,
                 pad=EDGE_PAD, batch_pixels=BATCH_PIXELS):
    """Filter each packed rectangle independently and extend its own padding.

    rgb is (size, size, 3) linear float data in Blender pixel order. Each chart
    is (x, y, w, h, ...) with x, y the lower-left pixel of the island itself.
    Returns a new array; islands and their edge padding never share texels.
    """
    rgb = np.asarray(rgb)
    if rgb.ndim != 3 or rgb.shape[0] != rgb.shape[1] or rgb.shape[2] != 3:
        raise ValueError("Expected a square RGB atlas")
    size = rgb.shape[0]
    if not np.isfinite(rgb).all():
        raise ValueError("Baked illumination is not finite")
    assert_disjoint([(c[0] - pad, c[1] - pad, c[2] + 2 * pad, c[3] + 2 * pad)
                     for c in charts], size)
    out = np.zeros_like(rgb)
    groups = {}
    for chart in charts:
        x, y, w, h = (int(v) for v in chart[:4])
        if w < 3 or h < 3:
            raise ValueError("Chart is too small: %r" % (chart,))
        groups.setdefault((h, w), []).append((x, y, w, h))
    for (h, w), group in sorted(groups.items()):
        limit = max(1, batch_pixels // max(1, h * w))
        for start in range(0, len(group), limit):
            batch = group[start:start + limit]
            work = np.empty((len(batch), h, w, 3), dtype=np.float64)
            for i, (x, y, _, _) in enumerate(batch):
                work[i] = rgb[y:y + h, x:x + w]
            filtered = _filter_batch(work, steps, radius, threshold)
            filtered = filtered.astype(rgb.dtype, copy=False)
            for i, (x, y, _, _) in enumerate(batch):
                patch = np.pad(filtered[i], ((pad, pad), (pad, pad), (0, 0)), mode="edge")
                out[y - pad:y + h + pad, x - pad:x + w + pad] = patch
    return out
