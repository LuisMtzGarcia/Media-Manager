import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three";
import { picker } from "./picking";

test("batched picking agrees with full raycasts across turns, occluders and reach limits", () => {
  const rack = new T.Mesh(new T.BoxGeometry(2, 0.8, 0.14, 27, 16, 4));
  const occluder = new T.Mesh(new T.BoxGeometry(0.07, 0.9, 0.1));
  occluder.position.set(0.05, 0, 0.5);
  occluder.updateMatrixWorld();
  const meshes = [rack, occluder];
  const pick = picker(meshes);
  const ray = new T.Raycaster();
  ray.far = 2.45;
  const seen = new Set();
  for (const yaw of [0, Math.PI / 4, Math.PI / 2]) {
    rack.rotation.y = yaw;
    rack.scale.set(0.9, 1, 1.2);
    rack.updateMatrixWorld();
    for (const z of [1.2, 2.45, 3.5]) {
      for (let i = -12; i <= 12; i++) {
        ray.set(new T.Vector3(0, 0.1, z), new T.Vector3(i * 0.04, -0.06, -1).normalize());
        const reference = ray.intersectObjects(meshes, false)[0];
        const hit = pick(ray);
        seen.add(hit?.object);
        assert.equal(hit?.object, reference?.object);
        assert.equal(hit?.faceIndex, reference?.faceIndex);
        assert.deepEqual(hit?.uv, reference?.uv);
        assert.deepEqual(rack.geometry.drawRange, { start: 0, count: Infinity });
      }
    }
  }
  assert.ok(seen.has(rack) && seen.has(occluder) && seen.has(undefined));
});
