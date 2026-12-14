// Plan-view coordinates are in metres. Forward at rest points toward -Z.
export type Barrier = { left: number; right: number; near: number; far: number };
export type Tuning = {
  mouse: number;
  touch: number;
  halfLife: number;
  horizontalFov: number;
  radius: number;
  inverted: boolean;
  leftHand: boolean;
};
export const defaults: Tuning = {
  mouse: 0.12,
  touch: 0.17,
  halfLife: 20,
  horizontalFov: 85,
  radius: 56,
  inverted: false,
  leftHand: false,
};
const rad = Math.PI / 180;
const clamp = (n: number, a: number, b: number) => Math.min(Math.max(a, n), b);
export function tuning(value: unknown): Tuning {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const num = (k: keyof Tuning, a: number, b: number) =>
    typeof raw[k] === "number" && Number.isFinite(raw[k]) ? clamp(raw[k], a, b) : Number(defaults[k]);
  return {
    mouse: num("mouse", 0.02, 0.4),
    touch: num("touch", 0.04, 0.6),
    halfLife: num("halfLife", 0, 80),
    horizontalFov: num("horizontalFov", 55, 110),
    radius: num("radius", 38, 90),
    inverted: raw.inverted === true,
    leftHand: raw.leftHand === true,
  };
}
export const eyeHeight = 1.65;
export const clearance = 0.26;
export const obstacles: Barrier[] = [
  { left: -4, right: -3.9, near: -7, far: 7 },
  { left: 3.9, right: 4, near: -7, far: 7 },
  { left: -4, right: 4, near: -7, far: -6.9 },
  { left: -4, right: 4, near: 6.9, far: 7 },
  { left: -2.7, right: -0.75, near: -2, far: 2 },
  { left: 0.75, right: 2.7, near: -2, far: 2 },
  { left: -1.4, right: 1.4, near: -5.4, far: -5.17 },
];
export class Rig {
  x = 0;
  z = 5;
  yaw = 0;
  pitch = 0;
  targetYaw = 0;
  targetPitch = 0;
  private vx = 0;
  private vz = 0;
  readonly keys = new Set<string>();
  stick = { x: 0, y: 0 };
  constructor(
    public config: Tuning = { ...defaults },
    readonly barriers: readonly Barrier[] = obstacles,
  ) {}
  look(dx: number, dy: number, touch = false) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const gain = (touch ? this.config.touch : this.config.mouse) * rad;
    this.targetYaw -= dx * gain;
    this.targetPitch = clamp(
      this.targetPitch + dy * gain * (this.config.inverted ? 1 : -1),
      -85 * rad,
      85 * rad,
    );
    if (!this.config.halfLife) {
      this.yaw = this.targetYaw;
      this.pitch = this.targetPitch;
    }
  }
  release() {
    this.keys.clear();
    this.vx = this.vz = this.stick.x = this.stick.y = 0;
    this.targetYaw = this.yaw;
    this.targetPitch = this.pitch;
  }
  reset() {
    this.x = this.yaw = this.pitch = 0;
    this.z = 5;
    this.release();
  }
  step(seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    // Skip background catch-up and bound each movement increment to < 3.4 cm.
    const dt = Math.min(seconds, 0.08),
      steps = Math.ceil(dt * 120);
    for (let part = 0; part < steps; part++) this.advance(dt / steps);
  }
  private advance(dt: number) {
    const blend = this.config.halfLife === 0 ? 1 : 1 - 2 ** ((-1000 * dt) / this.config.halfLife);
    this.yaw += (this.targetYaw - this.yaw) * blend;
    this.pitch += (this.targetPitch - this.pitch) * blend;
    const held = (k: string) => Number(this.keys.has(k));
    const forward = held("KeyW") - held("KeyS") - this.stick.y;
    const side = held("KeyD") - held("KeyA") + this.stick.x;
    const speed =
      (held("ShiftLeft") || held("ShiftRight") ? 4 : 2.2) / Math.max(1, Math.hypot(side, forward));
    const c = Math.cos(this.yaw),
      s = Math.sin(this.yaw);
    const tx = (side * c - forward * s) * speed,
      tz = (-forward * c - side * s) * speed;
    // Exact exponential velocity integration keeps distance independent of the render rate.
    const tau = 0.052,
      k = -Math.expm1(-dt / tau);
    const dx = tx * dt + (this.vx - tx) * tau * k,
      dz = tz * dt + (this.vz - tz) * tau * k;
    this.vx += (tx - this.vx) * k;
    this.vz += (tz - this.vz) * k;
    const nextX = this.slide(this.x, this.z, dx, false);
    if (nextX !== this.x + dx) this.vx = 0;
    this.x = nextX;
    const nextZ = this.slide(this.z, this.x, dz, true);
    if (nextZ !== this.z + dz) this.vz = 0;
    this.z = nextZ;
  }
  private slide(axis: number, other: number, delta: number, z: boolean) {
    let next = axis + delta;
    for (const b of this.barriers) {
      const start = (z ? b.left : b.near) - clearance,
        end = (z ? b.right : b.far) + clearance;
      if (other <= start || other >= end) continue;
      const min = (z ? b.near : b.left) - clearance,
        max = (z ? b.far : b.right) + clearance;
      if (delta > 0 && axis <= min && next > min) next = min;
      if (delta < 0 && axis >= max && next < max) next = max;
    }
    return next;
  }
}
type Contact = {
  id: number;
  originX: number;
  originY: number;
  x: number;
  y: number;
  distance: number;
  touch: boolean;
};
export class Contacts {
  move?: Contact;
  aim?: Contact;
  constructor(readonly rig: Rig) {}
  start(id: number, x: number, y: number, touch: boolean, width: number) {
    if (this.move?.id === id || this.aim?.id === id) return false;
    const slot = touch && x < width / 2 !== this.rig.config.leftHand ? "move" : "aim";
    if (this[slot]) return false;
    this[slot] = { id, originX: x, originY: y, x, y, distance: 0, touch };
    return true;
  }
  update(id: number, x: number, y: number) {
    const pointer = this.move?.id === id ? this.move : this.aim?.id === id ? this.aim : undefined;
    if (!pointer) return;
    const dx = x - pointer.x,
      dy = y - pointer.y;
    pointer.distance += Math.hypot(dx, dy);
    pointer.x = x;
    pointer.y = y;
    if (pointer === this.move) {
      const a = x - pointer.originX,
        b = y - pointer.originY,
        d = Math.hypot(a, b);
      const scale = clamp((d / this.rig.config.radius - 0.11) / 0.89, 0, 1) / Math.max(d, 0.0001);
      this.rig.stick = { x: a * scale, y: b * scale };
    } else if (pointer.distance > 5) {
      if (pointer.distance - Math.hypot(dx, dy) <= 5)
        this.rig.look(x - pointer.originX, y - pointer.originY, pointer.touch);
      else this.rig.look(dx, dy, pointer.touch);
    }
  }
  end(id: number, cancelled = false) {
    if (this.move?.id === id) {
      this.move = undefined;
      this.rig.stick = { x: 0, y: 0 };
      return false;
    }
    if (this.aim?.id !== id) return false;
    const tap = this.aim.distance <= 5 && !cancelled;
    this.aim = undefined;
    return tap;
  }
  clear() {
    this.move = undefined;
    this.aim = undefined;
    this.rig.release();
  }
}
