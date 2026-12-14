import type { Object3D } from "three";
import type { Rig } from "../motion/core";
import { ui } from "../motion/drive";
export function spinner(world: Object3D, rig: Rig, click: () => void) {
  const axle = world.getObjectByName("ComicRotor");
  if (!axle?.children.some((o) => o.name === "Pockets_Covers")) throw Error("Missing spinner");
  const controls = ui("rack"),
    motion = matchMedia("(prefers-reduced-motion: reduce)");
  const active = () => !document.hidden && !document.querySelector("dialog[open]");
  controls.dataset.column = "0";
  let from = 0,
    goal = 0,
    elapsed = 1;
  const turn = (dir: number) => {
    if (controls.hidden || !active()) return;
    // A single detent is one of the eight columns. Limit queued impulses to two.
    const step = Math.PI / 4;
    const next = goal - dir * step;
    if (Math.abs(next - axle.rotation.y) > 2 * step + 0.001) return;
    from = axle.rotation.y;
    goal = next;
    elapsed = 0;
    click();
    controls.setAttribute("aria-busy", "true");
  };
  // Some touch browsers omit synthesized clicks during a two-thumb gesture.
  function button(id: string, dir: number) {
    const b = ui<HTMLButtonElement>(id);
    let pointer: number | undefined;
    let lastTap = -Infinity;
    b.onpointerdown = (e) => {
      if (e.pointerType === "mouse" || pointer !== undefined) return;
      pointer = e.pointerId;
      b.setPointerCapture(pointer);
    };
    b.onlostpointercapture = (e) => {
      if (e.pointerId === pointer) pointer = undefined;
    };
    b.onpointerup = (e) => {
      if (e.pointerId !== pointer) return;
      pointer = undefined;
      lastTap = performance.now();
      if (document.elementFromPoint(e.clientX, e.clientY) === b) turn(dir);
    };
    b.onclick = (e) => {
      if (e.detail === 0 || performance.now() - lastTap > 700) turn(dir);
    };
  }
  button("earlier", -1);
  button("later", 1);
  window.addEventListener("keydown", (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === "KeyQ") turn(-1);
    if (e.code === "KeyF") turn(1);
  });
  let last = -Infinity;
  ui("view").addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || controls.hidden || !active() || !e.deltaY) return;
      e.preventDefault();
      if (e.timeStamp - last < 210) return;
      last = e.timeStamp;
      turn(Math.sign(e.deltaY));
    },
    { passive: false },
  );
  return (seconds: number) => {
    const dx = axle.position.x - rig.x,
      dz = axle.position.z - rig.z;
    const d = Math.hypot(dx, dz);
    const visible =
      d < 2.48 &&
      -(dx * Math.sin(rig.yaw) + dz * Math.cos(rig.yaw)) > 0.79 * d &&
      Math.abs(rig.pitch) < 1.2;
    if (controls.hidden === visible) controls.hidden = !visible;
    if (elapsed >= 1) return false;
    elapsed = motion.matches ? 1 : Math.min(1, elapsed + Math.min(0.08, seconds) / 0.38);
    axle.rotation.y = from + (goal - from) * elapsed * elapsed * (3 - 2 * elapsed);
    if (elapsed === 1) {
      goal %= Math.PI * 2;
      axle.rotation.y = goal;
      controls.dataset.column = String((Math.round((-goal * 4) / Math.PI) + 8) % 8);
      controls.setAttribute("aria-busy", "false");
    }
    return true;
  };
}
