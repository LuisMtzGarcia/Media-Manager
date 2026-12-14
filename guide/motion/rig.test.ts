import test from "node:test";
import assert from "node:assert/strict";
import { Rig, defaults, tuning, Contacts, clearance } from "./core";
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-7, a + " != " + b);
test("camera half-life consumes each delta once at 30 through 144 FPS", () => {
  for (const fps of [30, 60, 90, 120, 144]) {
    const r = new Rig();
    r.look(100, -50);
    for (let n = 0; n < fps; n++) r.step(1 / fps);
    close(r.yaw, -Math.PI / 15);
    close(r.pitch, Math.PI / 30);
  }
  const r = new Rig();
  r.look(100, 0);
  r.step(0.02);
  close(r.yaw, r.targetYaw / 2);
  r.config.halfLife = 0;
  r.look(4000, 9999);
  close(r.yaw, r.targetYaw);
  close(r.pitch, (-85 * Math.PI) / 180);
  r.config.inverted = true;
  r.look(0, 9999);
  close(r.pitch, (85 * Math.PI) / 180);
});
test("walk is frame-rate independent and diagonals, opposite keys and a stall stay bounded", () => {
  for (const fps of [30, 60, 90, 120, 144]) {
    for (const diagonal of [true, false]) {
      const r = new Rig({ ...defaults }, []);
      r.keys.add("KeyW");
      if (diagonal) r.keys.add("KeyD");
      for (let i = 0; i < fps; i++) r.step(1 / fps);
      close(Math.hypot(r.x, 5 - r.z), 2.2 * (1 - 0.052 * (1 - Math.exp(-1 / 0.052))));
      r.keys.clear();
      for (let i = 0; i < fps; i++) r.step(1 / fps);
      close(Math.hypot(r.x, 5 - r.z), 2.2);
    }
  }
  const r = new Rig();
  r.keys.add("KeyW");
  r.keys.add("KeyS");
  r.step(0.04);
  close(r.z, 5);
  r.keys.delete("KeyS");
  r.step(12);
  assert.ok(5 - r.z < 0.08 * 2.2);
});
test("wall contact slides, thin end stop cannot be tunneled, reset and release cancel residual motion", () => {
  const r = new Rig();
  r.z = 1;
  r.keys.add("KeyW");
  r.keys.add("KeyD");
  for (let i = 0; i < 25; i++) r.step(1 / 30);
  close(r.x, 0.75 - clearance);
  assert.ok(r.z < 0);
  r.reset();
  r.keys.add("ShiftRight");
  r.keys.add("KeyW");
  for (let i = 0; i < 70; i++) r.step(0.08);
  close(r.z, -5.17 + clearance);
  r.look(500, 0);
  r.release();
  r.step(0.05);
  close(r.yaw, 0);
  r.reset();
  r.step(0.08);
  close(r.z, 5);
  close(r.x, 0);
});
test("thumb ownership survives crossings and independent releases, including swapped hands", () => {
  for (const leftHand of [true, false]) {
    const r = new Rig({ ...defaults, leftHand }),
      p = new Contacts(r);
    const x = leftHand ? 700 : 120,
      y = leftHand ? 120 : 700;
    assert.ok(p.start(7, x, 400, true, 820));
    assert.ok(p.start(8, y, 400, true, 820));
    assert.ok(!p.start(9, x, 400, true, 820));
    p.update(7, x, 398);
    close(r.stick.y, 0);
    p.update(7, x, 260);
    close(r.stick.y, -1);
    p.update(8, x, 390);
    assert.notEqual(r.targetYaw, 0);
    assert.equal(p.end(8), false);
    close(r.stick.y, -1);
    p.start(8, y, 300, true, 820);
    p.end(7, true);
    close(r.stick.y, 0);
    assert.equal(p.end(8), true);
    p.start(8, y, 300, true, 820);
    p.update(8, y + 3, 300);
    p.update(8, y, 300);
    assert.equal(p.end(8), false);
    p.start(8, y, 300, true, 820);
    assert.equal(p.end(8, true), false);
    assert.equal(p.end(8), false);
  }
});
test("malformed preferences fall back and outliers stay in calibration range", () => {
  assert.deepEqual(tuning(null), defaults);
  const c = tuning({ mouse: Infinity, touch: 1, halfLife: -4, leftHand: "false", horizontalFov: 220 });
  assert.equal(c.mouse, defaults.mouse);
  assert.equal(c.touch, 0.6);
  assert.equal(c.halfLife, 0);
  assert.equal(c.leftHand, false);
  assert.equal(c.horizontalFov, 110);
});
