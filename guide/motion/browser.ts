import * as T from "three";
import { Rig, eyeHeight, obstacles } from "./core";
import { drive,ui } from "./drive";
const canvas = ui<HTMLCanvasElement>("view");
const tip = ui("tip");
const rig = new Rig();
function init() {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power" });
  const camera = new T.PerspectiveCamera(60, 1, 0.04, 60),
    scene = new T.Scene();
  scene.background = new T.Color(0x24304a);
  scene.fog = new T.Fog(0x273653, 8, 24);
  const light = new T.DirectionalLight(0xfff6da, 2);
  light.position.set(3, 7, 4);
  scene.add(new T.HemisphereLight(0xfff9e7, 0xabc4ff, 1.4), light);
  const box = (x: number, y: number, z: number, w: number, h: number, d: number, color: number) => {
    const q = new T.Mesh(
      new T.BoxGeometry(w, h, d),
      new T.MeshStandardMaterial({ color, roughness: 0.76 }),
    );
    q.position.set(x, y, z);
    scene.add(q);
  };
  box(0, -0.051, 0, 8, 0.1, 14, 0x384862);
  const grid = new T.GridHelper(14, 14, 0xffd252, 0x96a5b7);
  scene.add(grid);
  for (const [i, r] of obstacles.entries()) {
    const x = (r.left + r.right) / 2,
      z = (r.near + r.far) / 2,
      w = r.right - r.left,
      d = r.far - r.near;
    const height = i < 4 ? 3.4 : i === 6 ? 2.1 : 1.28;
    box(x, height / 2, z, w, height, d, i === 6 ? 0xa64226 : i < 4 ? 0x24334f : 0x224e93);
    box(x, height - 0.062, z, w + 0.002, 0.065, d + 0.002, 0xf5bc3a);
    box(x, 0.08, z, w + 0.002, 0.12, d + 0.002, 0x152139);
  }
  // Two optical targets sit on the closest face of the test barriers.
  for (const [x, z] of [
    [0, -5.16],
    [0, 6.89],
  ]) {
    const ring = new T.Mesh(
      new T.RingGeometry(0.247, 0.294, 72),
      new T.MeshBasicMaterial({ color: 0xfff9eb, side: T.DoubleSide }),
    );
    ring.position.set(x, eyeHeight, z);
    scene.add(ring);
  }
  for (let i = 0; i < 7; i++) box(0, 3.25, 6 - 2 * i, 1.5, 0.027, 0.098, 0xfaf4e4);
  function target() {
    for (const z of [-5.16, 6.89]) {
      const d = (z - rig.z) / -Math.cos(rig.yaw);
      if (d > 0 && d < 12 && Math.hypot(rig.x - Math.sin(rig.yaw) * d, Math.tan(rig.pitch) * d) < 0.32)
        return true;
    }
    return false;
  }
  drive(renderer, camera, scene, rig, target);
}
try {
  init();
} catch (e) {
  tip.textContent = "WebGL 2 is required for the motion course.";
  console.error(e);
}
