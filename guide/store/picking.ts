import * as T from "three";

// Blender batches a whole department by finish, but adjacent triangles still
// belong to nearby cases. Bound short runs of indices once at load time.
function ranges(geometry: T.BufferGeometry) {
  const index = geometry.index;
  const { start, count } = geometry.drawRange;
  const size = 3 * 144;
  if (!index || index.count <= 2 * size || start !== 0 || count !== Infinity) return [];
  const position = geometry.getAttribute("position");
  const point = new T.Vector3();
  const blocks = [];
  for (let first = 0; first < index.count; first += size) {
    const end = Math.min(first + size, index.count);
    const box = new T.Box3();
    for (let i = first; i < end; i++) {
      point.fromBufferAttribute(position, index.getX(i));
      box.expandByPoint(point);
    }
    blocks.push({ box, first, length: end - first });
  }
  return blocks;
}

export function picker(meshes: T.Mesh[]) {
  const batches = meshes.map((mesh) => ({ mesh, blocks: ranges(mesh.geometry) }));
  const local = new T.Ray(),
    inverse = new T.Matrix4(),
    hit = new T.Vector3();
  const hits: T.Intersection[] = [];
  const reachable = (box: T.Box3, farSq: number) =>
    box.containsPoint(local.origin) ||
    (local.intersectBox(box, hit) !== null && local.origin.distanceToSquared(hit) <= farSq);
  return (ray: T.Raycaster) => {
    hits.length = 0;
    for (const { mesh, blocks } of batches) {
      if (!ray.layers.test(mesh.layers)) continue;
      if (!blocks.length) {
        mesh.raycast(ray, hits);
        continue;
      }
      const geometry = mesh.geometry;
      inverse.copy(mesh.matrixWorld).invert();
      local.copy(ray.ray).applyMatrix4(inverse);
      const farSq = ray.far ** 2 * inverse.getMaxScaleOnAxis() ** 2;
      if (geometry.boundingBox && !reachable(geometry.boundingBox, farSq)) continue;
      // The renderer is synchronous. Restore the shared draw range before
      // returning, even when a ray starts inside a rotating spinner pocket.
      const { start, count } = geometry.drawRange;
      try {
        for (const { box, first, length } of blocks) {
          if (!reachable(box, farSq)) continue;
          geometry.setDrawRange(first, length);
          mesh.raycast(ray, hits);
        }
      } finally {
        geometry.setDrawRange(start, count);
      }
    }
    let nearest: T.Intersection | undefined;
    for (const result of hits) if (!nearest || result.distance < nearest.distance) nearest = result;
    return nearest;
  };
}
