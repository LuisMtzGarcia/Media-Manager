import type { Rig } from "../motion/core";
import { ui } from "../motion/drive";
const key = "afterhours.room.1";
const limit = (x: number) => Math.min(1, Math.max(0, x));
function settings() {
  const initial = { muted: false, volume: 0.58, music: true };
  try {
    const p = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      typeof p?.volume === "number" &&
      typeof p?.muted === "boolean" &&
      typeof p?.music === "boolean"
    ) {
      return { volume: limit(p.volume), muted: p.muted, music: p.music };
    }
  } catch {}
  return initial;
}

// An original, quiet electric piano phrase from the counter's radio.
const changes = [
  [41, 53, 57, 60, 64, 72],
  [40, 52, 55, 59, 62, 67],
  [38, 50, 53, 57, 60, 64],
  [43, 53, 57, 60, 62, 69],
  [36, 52, 55, 59, 62, 67],
  [45, 52, 55, 60, 64, 72],
  [38, 53, 57, 60, 64, 69],
  [43, 53, 56, 59, 62, 67],
];

const smooth = (a: number, b: number, x: number) => {
  const t = limit((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
function setListener(ctx: BaseAudioContext, x: number, z: number, yaw: number) {
  const listener = ctx.listener;
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  if (listener.positionX) {
    listener.positionX.value = x;
    listener.positionY.value = 1.65;
    listener.positionZ.value = z;
    listener.forwardX.value = fx;
    listener.forwardY.value = 0;
    listener.forwardZ.value = fz;
    listener.upX.value = 0;
    listener.upY.value = 1;
    listener.upZ.value = 0;
  } else {
    listener.setPosition(x, 1.65, z);
    listener.setOrientation(fx, 0, fz, 0, 1, 0);
  }
}
function setPanner(panner: PannerNode, x: number, y: number, z: number) {
  if (panner.positionX) {
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = z;
  } else panner.setPosition(x, y, z);
}
function spatialPanner(ctx: BaseAudioContext) {
  const panner = ctx.createPanner();
  panner.panningModel = "HRTF";
  panner.distanceModel = "inverse";
  panner.refDistance = 1;
  panner.rolloffFactor = 0;
  panner.maxDistance = 10000;
  return panner;
}
// Deterministic decaying-noise impulse responses at the live context sample rate.
function impulse(ctx: BaseAudioContext, seconds: number, decay: number, seed: number) {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    let state = (seed + channel * 7919) >>> 0;
    for (let i = 0; i < length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const white = state / 2147483648 - 1;
      const t = i / length;
      data[i] = white * Math.exp(-decay * t) * (1 - t) ** 2;
    }
  }
  return buffer;
}

export function roomTone(ctx: BaseAudioContext) {
  const master = ctx.createGain();
  master.gain.value = 0;
  const safe = ctx.createDynamicsCompressor();
  safe.threshold.value = -15;
  safe.knee.value = 12;
  safe.ratio.value = 5;
  master.connect(safe).connect(ctx.destination);
  function bus(parent: AudioNode = master) {
    const gain = ctx.createGain(),
      pan = ctx.createStereoPanner();
    gain.gain.value = 0;
    gain.connect(pan).connect(parent);
    return { gain: gain.gain, pan: pan.pan, node: gain };
  }
  const rain = bus(),
    vent = bus();
  // Two short zones: carpeted Video and tiled Comics. Event sounds feed one
  // shared send; each convolver's wet gain fades with the player's zone.
  const reverbSend = ctx.createGain();
  reverbSend.gain.value = 0.62;
  const tileVerb = ctx.createConvolver();
  tileVerb.buffer = impulse(ctx, 0.62, 5.2, 19981);
  const carpetVerb = ctx.createConvolver();
  carpetVerb.buffer = impulse(ctx, 0.3, 8.4, 14437);
  const tileWet = ctx.createGain();
  tileWet.gain.value = 0;
  const carpetWet = ctx.createGain();
  carpetWet.gain.value = 0;
  reverbSend.connect(tileVerb).connect(tileWet).connect(master);
  reverbSend.connect(carpetVerb).connect(carpetWet).connect(master);
  const events = ctx.createGain();
  events.gain.value = 1;
  events.connect(master);
  events.connect(reverbSend);

  // Radio: HRTF spatialisation, two-stage low-pass occlusion and a short echo.
  const radioNode = ctx.createGain();
  radioNode.gain.value = 0;
  const radioLow = ctx.createBiquadFilter();
  radioLow.type = "lowpass";
  radioLow.frequency.value = 7000;
  radioLow.Q.value = 0.5;
  const radioLow2 = ctx.createBiquadFilter();
  radioLow2.type = "lowpass";
  radioLow2.frequency.value = 10000;
  radioLow2.Q.value = 0.5;
  const radioPanner = spatialPanner(ctx);
  radioNode.connect(radioLow).connect(radioLow2).connect(radioPanner).connect(master);
  const radioWet = ctx.createGain();
  radioWet.gain.value = 0.18;
  radioLow2.connect(radioWet).connect(reverbSend);
  const radio = { gain: radioNode.gain, node: radioNode };

  // Passing car: HRTF spatialisation plus window/distance occlusion filtering.
  const carNode = ctx.createGain();
  carNode.gain.value = 0;
  const carLow = ctx.createBiquadFilter();
  carLow.type = "lowpass";
  carLow.frequency.value = 4200;
  carLow.Q.value = 0.5;
  const carLow2 = ctx.createBiquadFilter();
  carLow2.type = "lowpass";
  carLow2.frequency.value = 4200;
  carLow2.Q.value = 0.5;
  const carPanner = spatialPanner(ctx);
  carNode.connect(carLow).connect(carLow2).connect(carPanner).connect(master);

  // Two independent channels, each filtered differently for steady air and outdoor spray.
  const noise = ctx.createBuffer(2, ctx.sampleRate * 6, ctx.sampleRate);
  let state = 7712;
  for (let ch = 0; ch < 2; ch++) {
    const data = noise.getChannelData(ch);
    for (let j = 0; j < data.length; j++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[j] = state / 2147483648 - 1;
    }
  }
  function air(
    dest: AudioNode,
    f: number,
    mode: BiquadFilterType,
    q: number,
    level: number,
    start = 0,
    dur = 0,
  ) {
    const src = ctx.createBufferSource(),
      filter = ctx.createBiquadFilter(),
      gain = ctx.createGain();
    src.buffer = noise;
    src.loop = !dur;
    filter.type = mode;
    filter.frequency.value = f;
    filter.Q.value = q;
    gain.gain.value = level;
    src.connect(filter).connect(gain).connect(dest);
    if (dur) {
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(level, start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.00001, start + dur);
      src.start(start, Math.random() * 4, dur + 0.01);
    } else src.start(0, Math.random() * 4);
    return filter;
  }
  air(vent.node, 335, "lowpass", 0.4, 1);
  air(rain.node, 1750, "bandpass", 0.59, 0.52);
  air(rain.node, 455, "lowpass", 0.25, 0.86);
  const motor = air(carNode, 390, "bandpass", 0.94, 1);
  const tone = (
    dest: AudioNode,
    hz: number,
    level: number,
    at: number,
    duration: number,
    fall = 1,
    attack = 0.012,
  ) => {
    const osc = ctx.createOscillator(),
      gain = ctx.createGain();
    osc.frequency.setValueAtTime(hz, at);
    osc.frequency.exponentialRampToValueAtTime(hz * fall, at + duration);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level, at + attack);
    gain.gain.exponentialRampToValueAtTime(0.00001, at + duration);
    osc.connect(gain).connect(dest);
    osc.start(at);
    osc.stop(at + duration + 0.03);
  };
  for (const hz of [119.7, 120.12, 239.94]) {
    const osc = ctx.createOscillator(),
      level = ctx.createGain();
    osc.frequency.value = hz;
    level.gain.value = hz < 200 ? 0.017 : 0.008;
    osc.connect(level).connect(vent.node);
    osc.start();
  }
  const echo = ctx.createDelay(0.5),
    trail = ctx.createGain();
  echo.delayTime.value = 0.226;
  trail.gain.value = 0.12;
  radioLow2.connect(echo).connect(trail).connect(radioPanner);
  function phrase(index: number, at: number) {
    const notes = changes[index % changes.length];
    for (const [n, step] of notes.entries()) {
      const when = at + [0, 0.073, 0.1, 0.127, 0.158, index % 2 ? 2.11 : 1.47][n];
      const f = 440 * Math.pow(2, (step - 69) / 12),
        v = n === 0 ? 0.071 : n === 5 ? 0.035 : 0.03;
      tone(radio.node, f, v, when, 4.1, 0.999, 0.034);
      tone(radio.node, f * 2.006, v * 0.32, when, 1.76, 0.998);
      tone(radio.node, f * 3.987, v * 0.09, when, 0.57);
    }
  }
  function step(tile: boolean) {
    const at = ctx.currentTime,
      scale = 0.91 + Math.random() * 0.15;
    air(events, tile ? 1440 : 704, "bandpass", 0.78, tile ? 0.116 : 0.069, at, 0.127);
    air(events, tile ? 680 : 410, "lowpass", 0.32, 0.228, at + 0.071, 0.155);
    tone(events, (tile ? 147 : 108) * scale, 0.101, at, 0.129, 0.47);
    if (tile) tone(events, 488 * scale, 0.018, at + 0.006, 0.092, 0.82);
  }
  function handle(hard: boolean) {
    const at = ctx.currentTime;
    air(events, hard ? 1680 : 2530, "bandpass", 0.53, 0.081, at, 0.227);
    air(events, 901, "bandpass", 0.67, 0.074, at + 0.061, 0.235);
    if (hard) tone(events, 615, 0.053, at + 0.017, 0.065, 0.63);
  }
  function click() {
    for (const offset of [0, 0.23, 0.32]) {
      tone(events, 797, 0.044, ctx.currentTime + offset, 0.125, 0.88);
      air(events, 2420, "bandpass", 0.74, 0.056, ctx.currentTime + offset, 0.054);
    }
  }
  const targets = new WeakMap<AudioParam, number>();
  function ease(param: AudioParam, value: number, tau = 0.11) {
    const last = targets.get(param);
    if (last === value || (value !== 0 && last !== undefined && Math.abs(last - value) < 0.00009))
      return;
    targets.set(param, value);
    param.setTargetAtTime(value, ctx.currentTime, tau);
  }
  let bar = 0,
    next = 0;
  function mix(
    x: number,
    z: number,
    yaw: number,
    car: number,
    volume: number,
    music: boolean,
    focus: boolean,
  ) {
    const nearby = limit((z + 4) / 9.6);
    const dx = car - x,
      dz = 11.92 - z;
    const dist = Math.hypot(dx, dz);
    const pan = (a: number, b: number) =>
      (a * Math.cos(yaw) - b * Math.sin(yaw)) / Math.max(1, Math.hypot(a, b));
    setListener(ctx, x, z, yaw);
    setPanner(radioPanner, 2.7, 1.15, 4.84);
    setPanner(carPanner, car, 0.55, 11.92);
    ease(master.gain, volume * (focus ? 0.59 : 1), 0.045);
    ease(vent.gain, 0.129 + 0.035 * Math.cos(x * 0.77));
    ease(rain.gain, 0.019 + nearby * nearby * 0.105);
    ease(rain.pan, pan(x < 4 ? -x : 8 - x, 6 - z) * 0.55);
    ease(carNode.gain, 0.35 * limit(7 / dist) ** 2 * limit((32 - dist) / 11));
    ease(motor.frequency, 237 + 245 * limit(7 / dist));
    // Wall occlusion for the counter radio in the Comics bay; glass and
    // distance damping for the car outside the front windows.
    const comics = smooth(3.55, 4.45, x);
    ease(radioLow.frequency, 7200 - 4700 * comics, 0.18);
    ease(radioLow2.frequency, 10000 - 5600 * comics, 0.18);
    const carCut = 5200 - 3400 * limit((6.1 - z) / 5.5);
    ease(carLow.frequency, carCut, 0.16);
    ease(carLow2.frequency, carCut, 0.16);
    const tileZone = smooth(3.45, 4.55, x);
    ease(tileWet.gain, 0.34 * tileZone, 0.22);
    ease(carpetWet.gain, 0.28 * (1 - tileZone), 0.22);
    ease(
      radioNode.gain,
      music ? 0.074 + 0.39 / (1 + 0.175 * Math.hypot(x - 2.7, z - 4.84)) : 0,
    );
  }
  function schedule() {
    if (ctx.currentTime + 0.24 >= next) {
      next = Math.max(ctx.currentTime + 0.03, next);
      phrase(bar++, next);
      next += 3.6;
    }
  }
  return { mix, step, handle, click, schedule };
}

export function ambience(rig: Rig, car: () => number) {
  const prefs = settings();
  const toggle = ui<HTMLButtonElement>("sound"),
    volume = ui<HTMLInputElement>("level"),
    radio = ui<HTMLInputElement>("music");
  let ctx: AudioContext | undefined, mix: ReturnType<typeof roomTone> | undefined;
  let x = rig.x,
    z = rig.z,
    stride = 0,
    focus = false;
  function update() {
    if (!ctx || !mix || ctx.state !== "running") return;
    mix.mix(rig.x, rig.z, rig.yaw, car(), prefs.muted ? 0 : prefs.volume, prefs.music, focus);
  }
  // Inspection and controls pause the walking loop. Keep the radio on the audio clock.
  function radioTick() {
    if (ctx?.state === "running" && !document.hidden && !prefs.muted && prefs.music) mix?.schedule();
  }
  function reflect() {
    const on = !prefs.muted && prefs.volume > 0;
    const label = on ? "Mute sound (M)" : "Enable sound (M)";
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    toggle.setAttribute("aria-pressed", String(on));
    volume.value = String(Math.round(prefs.volume * 100));
    ui("amount").textContent = volume.value + "%";
    radio.checked = prefs.music;
    try {
      localStorage.setItem(key, JSON.stringify(prefs));
    } catch {}
  }
  function start() {
    if (prefs.muted || prefs.volume === 0 || document.hidden) return;
    try {
      if (!ctx) {
        ctx = new AudioContext();
        mix = roomTone(ctx);
        window.setInterval(radioTick, 100);
        ctx.onstatechange = update;
      }
      if (ctx.state !== "running")
        void ctx
          .resume()
          .then(update)
          .catch(() => {});
      update();
    } catch {
      prefs.muted = true;
      reflect();
      toggle.title = "Audio unavailable";
    }
  }
  function mute() {
    prefs.muted = !prefs.muted && prefs.volume > 0;
    if (!prefs.muted && !prefs.volume) prefs.volume = 0.58;
    reflect();
    start();
    update();
  }
  toggle.onclick = mute;
  volume.oninput = () => {
    prefs.volume = Number(volume.value) / 100;
    prefs.muted = !prefs.volume;
    reflect();
    start();
    update();
  };
  radio.onchange = () => {
    prefs.music = radio.checked;
    reflect();
    update();
  };
  window.addEventListener("keydown", (e) => {
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.code === "KeyM") {
      mute();
      return;
    }
    if (e.target !== toggle) start();
  });
  const unlock = (e: Event) => {
    if (e.target instanceof Element && !toggle.contains(e.target) && ctx?.state !== "running") start();
  };
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("click", unlock);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (ctx) void ctx.suspend().catch(() => {});
    } else if (ctx) start();
  });
  reflect();
  return {
    step() {
      update();
      const d = Math.hypot(rig.x - x, rig.z - z);
      x = rig.x;
      z = rig.z;
      if (d > 0.35) {
        stride = 0;
        return;
      }
      stride += d;
      if (stride > 0.85) {
        stride = 0;
        if (!prefs.muted && ctx?.state === "running") mix?.step(x >= 4);
      }
    },
    handle(hard: boolean, open: boolean) {
      focus = open;
      update();
      if (!prefs.muted) mix?.handle(hard);
    },
    rack() {
      if (!prefs.muted) mix?.click();
    },
  };
}
