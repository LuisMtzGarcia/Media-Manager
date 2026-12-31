import type { Barrier } from "../motion/core";

export type Point = { x: number; z: number };
export type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };
export type Grid = {
  cell: number;
  clearance: number;
  margin: number;
  minX: number;
  minZ: number;
  cols: number;
  rows: number;
  blocked: Uint8Array;
};

const defaultBounds: Bounds = { minX: -4, maxX: 12, minZ: -6, maxZ: 6 };

function insideBarrier(barriers: readonly Barrier[], x: number, z: number, pad: number) {
  if (pad < 0) return false;
  for (const b of barriers) {
    if (x > b.left - pad && x < b.right + pad && z > b.near - pad && z < b.far + pad)
      return true;
  }
  return false;
}

/** True when the rig's centre is inside a barrier's clearance envelope. */
export function penetrates(
  barriers: readonly Barrier[],
  x: number,
  z: number,
  clearance: number,
  tolerance = 0.03,
) {
  return insideBarrier(barriers, x, z, clearance - tolerance);
}

export function buildGrid(
  barriers: readonly Barrier[],
  options: {
    clearance?: number;
    margin?: number;
    cell?: number;
    bounds?: Partial<Bounds>;
  } = {},
): Grid {
  const clearance = options.clearance ?? 0.26;
  const margin = options.margin ?? 0.025;
  const cell = options.cell ?? 0.25;
  const bounds = { ...defaultBounds, ...options.bounds };
  const cols = Math.round((bounds.maxX - bounds.minX) / cell);
  const rows = Math.round((bounds.maxZ - bounds.minZ) / cell);
  const blocked = new Uint8Array(cols * rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x = bounds.minX + (col + 0.5) * cell;
      const z = bounds.minZ + (row + 0.5) * cell;
      if (insideBarrier(barriers, x, z, clearance + margin)) blocked[row * cols + col] = 1;
    }
  }
  return { cell, clearance, margin, minX: bounds.minX, minZ: bounds.minZ, cols, rows, blocked };
}

export function cellIndex(grid: Grid, x: number, z: number) {
  const col = Math.floor((x - grid.minX) / grid.cell);
  const row = Math.floor((z - grid.minZ) / grid.cell);
  if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return -1;
  return row * grid.cols + col;
}

export function cellPoint(grid: Grid, index: number): Point {
  const col = index % grid.cols;
  const row = Math.floor(index / grid.cols);
  return { x: grid.minX + (col + 0.5) * grid.cell, z: grid.minZ + (row + 0.5) * grid.cell };
}

export function freeCell(grid: Grid, index: number) {
  return index >= 0 && index < grid.blocked.length && grid.blocked[index] === 0;
}

export function nearestFree(grid: Grid, point: Point, limit = 12) {
  const direct = cellIndex(grid, point.x, point.z);
  if (freeCell(grid, direct)) return direct;
  const col = Math.max(0, Math.min(grid.cols - 1, Math.floor((point.x - grid.minX) / grid.cell)));
  const row = Math.max(0, Math.min(grid.rows - 1, Math.floor((point.z - grid.minZ) / grid.cell)));
  let best = -1;
  let bestD = Infinity;
  for (let radius = 1; radius <= limit; radius++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        const c = col + dx;
        const r = row + dz;
        if (c < 0 || r < 0 || c >= grid.cols || r >= grid.rows) continue;
        const index = r * grid.cols + c;
        if (!freeCell(grid, index)) continue;
        const p = cellPoint(grid, index);
        const d = (p.x - point.x) ** 2 + (p.z - point.z) ** 2;
        if (d < bestD) {
          bestD = d;
          best = index;
        }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

export function bfs(grid: Grid, start: number, goal: number): number[] {
  if (!freeCell(grid, start) || !freeCell(grid, goal)) return [];
  const parent = new Int32Array(grid.blocked.length).fill(-2);
  const queue = new Int32Array(grid.blocked.length);
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  parent[start] = -1;
  const cols = grid.cols;
  while (head < tail) {
    const current = queue[head++];
    if (current === goal) break;
    const col = current % cols;
    const row = Math.floor(current / cols);
    for (const next of [
      col > 0 ? current - 1 : -1,
      col + 1 < cols ? current + 1 : -1,
      row > 0 ? current - cols : -1,
      row + 1 < grid.rows ? current + cols : -1,
    ]) {
      if (next < 0 || parent[next] !== -2 || !freeCell(grid, next)) continue;
      parent[next] = current;
      queue[tail++] = next;
    }
  }
  if (parent[goal] === -2) return [];
  const path: number[] = [];
  for (let at = goal; at !== -1; at = parent[at]) path.push(at);
  return path.reverse();
}

export function reachable(grid: Grid, start: number) {
  const seen = new Uint8Array(grid.blocked.length);
  if (!freeCell(grid, start)) return seen;
  const queue = new Int32Array(grid.blocked.length);
  let head = 0;
  let tail = 0;
  queue[tail++] = start;
  seen[start] = 1;
  const cols = grid.cols;
  while (head < tail) {
    const current = queue[head++];
    const col = current % cols;
    const row = Math.floor(current / cols);
    for (const next of [
      col > 0 ? current - 1 : -1,
      col + 1 < cols ? current + 1 : -1,
      row > 0 ? current - cols : -1,
      row + 1 < grid.rows ? current + cols : -1,
    ]) {
      if (next < 0 || seen[next] || !freeCell(grid, next)) continue;
      seen[next] = 1;
      queue[tail++] = next;
    }
  }
  return seen;
}

export function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pathBetween(grid: Grid, from: Point, to: Point): Point[] {
  const start = nearestFree(grid, from);
  const goal = nearestFree(grid, to);
  if (start < 0 || goal < 0) return [];
  const cells = bfs(grid, start, goal);
  if (!cells.length) return [];
  return cells.map((index) => cellPoint(grid, index));
}

function subsample(points: Point[], stride: number) {
  if (stride <= 1 || points.length <= 2) return points;
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += stride) out.push(points[i]);
  const last = points[points.length - 1];
  const tail = out[out.length - 1];
  if (tail.x !== last.x || tail.z !== last.z) out.push(last);
  return out;
}

/**
 * Deterministic tour: pick well-separated reachable cells with a seeded PRNG,
 * connect them with BFS grid paths, then return to the start.
 */
export function planTour(
  grid: Grid,
  from: Point,
  seed: number,
  stops = 3,
  stride = 2,
): { from: Point; stops: Point[]; points: Point[] } {
  const startCell = nearestFree(grid, from);
  if (startCell < 0) return { from, stops: [], points: [] };
  const seen = reachable(grid, startCell);
  const candidates: number[] = [];
  for (let i = 0; i < seen.length; i++) if (seen[i]) candidates.push(i);
  const rand = seededRandom(seed);
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const minDistance = 12;
  const chosen: number[] = [];
  for (const candidate of candidates) {
    if (chosen.length >= stops) break;
    const p = cellPoint(grid, candidate);
    if (Math.hypot(p.x - from.x, p.z - from.z) < 2.5) continue;
    if (
      chosen.some((c) => {
        const q = cellPoint(grid, c);
        return Math.hypot(p.x - q.x, p.z - q.z) < minDistance * grid.cell;
      })
    )
      continue;
    chosen.push(candidate);
  }
  const stopsOut: Point[] = [];
  let current = startCell;
  const points: Point[] = [];
  for (const next of [...chosen, startCell]) {
    const cells = bfs(grid, current, next);
    if (!cells.length) continue;
    const leg = subsample(
      cells.map((index) => cellPoint(grid, index)),
      stride,
    );
    points.push(...leg);
    if (next !== startCell) stopsOut.push(cellPoint(grid, next));
    current = next;
  }
  // Collapse duplicates and the leading point if it equals the start cell.
  const deduped: Point[] = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (!last || Math.hypot(last.x - p.x, last.z - p.z) > 0.01) deduped.push(p);
  }
  return { from, stops: stopsOut, points: deduped };
}

/** Mark every grid cell touched by a walked segment; returns newly visited count. */
export function markSegment(
  grid: Grid,
  visited: Uint8Array,
  from: Point,
  to: Point,
  steps = 4,
) {
  let added = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const index = cellIndex(grid, from.x + (to.x - from.x) * t, from.z + (to.z - from.z) * t);
    if (!freeCell(grid, index) || visited[index]) continue;
    visited[index] = 1;
    added++;
  }
  return added;
}

export function coverage(grid: Grid, visited: Uint8Array) {
  let free = 0;
  let seen = 0;
  for (let i = 0; i < grid.blocked.length; i++) {
    if (grid.blocked[i]) continue;
    free++;
    if (visited[i]) seen++;
  }
  return { seen, free, ratio: free ? seen / free : 0 };
}

export function yawTo(from: Point, to: Point) {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}
