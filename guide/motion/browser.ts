import * as T from "three";
import { Rig, Contacts, defaults, tuning, eyeHeight, obstacles } from "./core";

function ui<E extends HTMLElement = HTMLElement>(id: string) {
  const element = document.getElementById(id);
  if (!element) throw Error(id);
  return element as E;
}
const store = "afterhours.motion.1";
const rig = new Rig();
try {
  rig.config = tuning(JSON.parse(localStorage.getItem(store) ?? "{}"));
} catch {}
const contacts = new Contacts(rig);
const canvas = ui<HTMLCanvasElement>("view"),
  base = ui("base"),
  stick = ui("stick"),
  panel = ui<HTMLDialogElement>("panel"),
  focusPanel = ui<HTMLDialogElement>("focus");
const touchCapable = navigator.maxTouchPoints > 0;
const paused = () => panel.open || focusPanel.open || document.hidden;
const locked = () => document.pointerLockElement === canvas;
const tip = ui("tip"),
  readout = ui("readout");
let fallback = false,
  busy = false,
  mode = "drag",
  clock = performance.now(),
  redraw = true;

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
  function resize() {
    clear();
    const aspect = canvas.clientWidth / canvas.clientHeight;
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.6));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    camera.aspect = aspect;
    projection();
  }
  function projection() {
    camera.fov =
      (2 * Math.atan(Math.tan((rig.config.horizontalFov * Math.PI) / 360) / camera.aspect) * 180) /
      Math.PI;
    camera.updateProjectionMatrix();
    redraw = true;
  }
  function clear() {
    contacts.clear();
    base.hidden = true;
    clock = performance.now();
    document.body.classList.remove("ready");
  }
  function release() {
    clear();
    if (locked()) document.exitPointerLock();
  }
  function target() {
    for (const z of [-5.16, 6.89]) {
      const d = (z - rig.z) / -Math.cos(rig.yaw);
      if (d > 0 && d < 12 && Math.hypot(rig.x - Math.sin(rig.yaw) * d, Math.tan(rig.pitch) * d) < 0.32)
        return true;
    }
    return false;
  }
  function interact() {
    if (!target() || paused()) return;
    release();
    focusPanel.showModal();
  }
  function joystick() {
    const contact = contacts.move;
    base.hidden = !contact;
    if (contact) {
      const radius = rig.config.radius;
      base.style.cssText =
        "left:" +
        contact.originX +
        "px;top:" +
        contact.originY +
        "px;width:" +
        2 * radius +
        "px;height:" +
        2 * radius +
        "px";
      stick.style.left = 50 + rig.stick.x * 34 + "%";
      stick.style.top = 50 + rig.stick.y * 34 + "%";
    }
  }
  function save() {
    rig.config = tuning(rig.config);
    try {
      localStorage.setItem(store, JSON.stringify(rig.config));
      ui("saved").textContent = "Saved in this browser";
    } catch {
      ui("saved").textContent = "This visit only";
    }
    projection();
  }
  const fields = [
    ["mouse", "Mouse sensitivity", 0.02, 0.4, 0.01, "° / count"],
    ["touch", "Touch sensitivity", 0.04, 0.6, 0.01, "° / px"],
    ["halfLife", "Look smoothing", 0, 80, 1, " ms half-life"],
    ["horizontalFov", "Horizontal view", 55, 110, 1, "°"],
    ["radius", "Stick radius", 38, 90, 1, " px"],
  ] as const;
  function controls() {
    ui("sliders").replaceChildren();
    for (const [key, title, min, max, step, unit] of fields) {
      const input = document.createElement("input"),
        label = document.createElement("label"),
        output = document.createElement("output");
      input.type = "range";
      input.id = key;
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(rig.config[key]);
      output.value = input.value + unit;
      label.append(title, output, input);
      ui("sliders").append(label);
      input.oninput = () => {
        output.value = input.value + unit;
        rig.config[key] = Number(input.value);
        save();
      };
    }
    for (const key of ["inverted", "leftHand"] as const) {
      const input = ui<HTMLInputElement>(key);
      input.checked = rig.config[key];
      input.onchange = () => {
        rig.config[key] = input.checked;
        save();
      };
    }
  }
  controls();
  ui("defaults").onclick = () => {
    rig.config = { ...defaults };
    save();
    controls();
  };
  ui("how").textContent = touchCapable
    ? "Slide one thumb to move and use the opposite side to look. Tap a ring on the look side."
    : "Click for mouse look. Press Escape to unlock. Drag to look if capture is unavailable. Press E on a ring to test inspection.";
  function setup() {
    release();
    panel.showModal();
  }
  function reset() {
    clear();
    rig.reset();
  }
  ui("setup").onclick = setup;
  ui("reset").onclick = reset;
  panel.onclose = clear;
  focusPanel.onclose = clear;
  const movement = ["KeyA", "KeyW", "KeyS", "KeyD", "ShiftLeft", "ShiftRight"];
  window.addEventListener("keydown", (e) => {
    if (paused() || e.metaKey || e.altKey || e.ctrlKey) return;
    if (movement.includes(e.code)) {
      rig.keys.add(e.code);
      e.preventDefault();
      return;
    }
    if (e.repeat) return;
    if (e.code === "KeyE") interact();
    if (e.code === "KeyR") reset();
    if (e.code === "KeyC") setup();
    if (e.code === "Escape") release();
  });
  window.addEventListener("keyup", (e) => rig.keys.delete(e.code));
  window.addEventListener("blur", release);
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", release);
  document.addEventListener("pointerlockchange", () => {
    clear();
    busy = false;
    if (locked()) mode = "mouse";
    else mode = "drag";
  });
  async function capture() {
    if (busy) return;
    busy = true;
    try {
      try {
        await canvas.requestPointerLock({ unadjustedMovement: true });
      } catch {
        await canvas.requestPointerLock();
      }
      if (paused() && locked()) release();
    } catch {
      fallback = true;
      mode = "drag";
    } finally {
      busy = false;
    }
  }
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || paused()) return;
    canvas.focus({ preventScroll: true });
    if (locked()) {
      interact();
      return;
    }
    const touch = e.pointerType !== "mouse";
    if (!touch && !fallback && typeof canvas.requestPointerLock === "function") {
      void capture();
      return;
    }
    mode = touch ? "touch" : "drag";
    if (contacts.start(e.pointerId, e.clientX, e.clientY, touch, canvas.clientWidth)) {
      canvas.setPointerCapture(e.pointerId);
      joystick();
    }
  });
  document.addEventListener("mousemove", (e) => {
    if (locked() && !paused()) rig.look(e.movementX, e.movementY);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (locked() || paused()) return;
    contacts.update(e.pointerId, e.clientX, e.clientY);
    joystick();
  });
  const cancel = (e: PointerEvent) => {
    contacts.end(e.pointerId, true);
    joystick();
  };
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("lostpointercapture", cancel);
  canvas.addEventListener("pointerup", (e) => {
    if (locked()) return;
    contacts.update(e.pointerId, e.clientX, e.clientY);
    const tap = contacts.end(e.pointerId);
    joystick();
    if (tap) interact();
  });
  function render(now: number) {
    if (!paused()) rig.step((now - clock) / 1000);
    clock = now;
    if (
      !document.hidden &&
      (redraw ||
        camera.position.x !== rig.x ||
        camera.position.z !== rig.z ||
        camera.rotation.x !== rig.pitch ||
        camera.rotation.y !== rig.yaw)
    ) {
      camera.position.set(rig.x, eyeHeight, rig.z);
      camera.rotation.set(rig.pitch, rig.yaw, 0, "YXZ");
      renderer.render(scene, camera);
      redraw = false;
    }
    const ready = target();
    document.body.classList.toggle("ready", ready && !paused());
    if (!document.hidden) {
      const position =
        "X " +
        rig.x.toFixed(2) +
        "  Z " +
        rig.z.toFixed(2) +
        "  " +
        ((-rig.yaw * 180) / Math.PI).toFixed(1) +
        "°";
      if (readout.textContent !== position) readout.textContent = position;
      const hint =
        touchCapable || mode === "touch"
          ? (rig.config.leftHand ? "Right thumb moves · Left looks" : "Left thumb moves · Right looks") +
            (ready ? " · Tap to inspect" : "")
          : locked()
            ? "WASD move · C controls · Esc release" + (ready ? " · E inspect" : "")
            : "WASD move · " +
              (fallback || typeof canvas.requestPointerLock !== "function"
                ? "Drag to look"
                : "Click for mouse look") +
              " · R reset";
      if (tip.textContent !== hint) tip.textContent = hint;
    }
    requestAnimationFrame(render);
  }
  canvas.addEventListener("webglcontextrestored", () => {
    redraw = true;
  });
  resize();
  requestAnimationFrame(render);
}
try {
  init();
} catch (e) {
  tip.textContent = "WebGL 2 is required for the motion course.";
  console.error(e);
}
