import type * as T from "three";
import { type Rig, Contacts, defaults, tuning, eyeHeight } from "./core";
export function ui<E extends HTMLElement = HTMLElement>(id: string) {
  const element = document.getElementById(id);
  if (!element) throw Error(id);
  return element as E;
}
export function drive(
  renderer: T.WebGLRenderer,
  camera: T.PerspectiveCamera,
  scene: T.Scene,
  rig: Rig,
  target: (x?: number, y?: number) => boolean,
  onInspect?: () => void,
  onReturn?: () => void,
  update?: (seconds: number) => boolean,
  beforeDraw?: () => void,
) {
  const store = "afterhours.motion.1";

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
  function interact(x?: number, y?: number) {
    if (paused() || (!target(x, y) && (x === undefined || !target()))) return;
    if (onInspect) {
      clear();
      // E can also open a cover before mouse look has been captured. Touch
      // and drag taps have coordinates and keep their existing input mode.
      if (x === undefined && !locked() && typeof canvas.requestPointerLock === "function")
        void capture();
    } else release();
    focusPanel.showModal();
    onInspect?.();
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
  ui("how").textContent = onInspect
    ? "Click to look around. Aim and click a cover or press E. Move the mouse to rotate, F to flip, Q for the spine, Z to zoom and E to return. On touch screens, tap a cover and drag to rotate it."
    : touchCapable
      ? "Slide one thumb to move and use the opposite side to look. Tap a ring on the look side."
      : "Click for mouse look. Press Escape to unlock. Drag to look if capture is unavailable. Press E on a ring to test inspection.";
  function setup() {
    release();
    panel.showModal();
  }
  function reset() {
    clear();
    rig.reset();
    if (onInspect) rig.targetPitch = rig.pitch = -0.085;
  }
  ui("setup").onclick = setup;
  ui("reset").onclick = reset;
  panel.onclose = clear;
  focusPanel.onclose = () => {
    clear();
    onReturn?.();
  };
  const movement = ["KeyA", "KeyW", "KeyS", "KeyD", "ShiftLeft", "ShiftRight"];
  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.altKey || e.ctrlKey) return;
    if (onInspect && focusPanel.open && e.code === "KeyE") {
      e.preventDefault();
      if (!e.repeat) focusPanel.close();
      return;
    }
    if (paused()) return;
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
      if (locked() && (document.hidden || panel.open || (focusPanel.open && !onInspect))) release();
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
    if (tap) interact(e.clientX, e.clientY);
  });
  function render(now: number) {
    if (!paused()) {
      const seconds = Math.max(0, (now - clock) / 1000);
      rig.step(seconds);
      if (update?.(seconds)) redraw = true;
    }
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
      beforeDraw?.();
      renderer.render(scene, camera);
      redraw = false;
    }
    const ready = !paused() && target();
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
              (tip.dataset.shortcut ?? "") +
              " · R reset";
      if (tip.textContent !== hint) tip.textContent = hint;
    }
    requestAnimationFrame(render);
  }
  canvas.addEventListener("webglcontextrestored", () => {
    redraw = true;
  });
  if (onInspect) {
    rig.targetPitch = rig.pitch = -0.085;
  }
  resize();
  requestAnimationFrame(render);
}
