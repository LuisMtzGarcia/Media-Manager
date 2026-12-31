import { chromium, type Page } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Storage, fileHash } from "../../packages/core/storage";
import sharp from "sharp";
import { base } from "./stage";
import type { Barrier } from "../motion/core";
import {
  buildGrid,
  coverage,
  markSegment,
  penetrates,
  planTour,
  type Point,
} from "./bot";
import { compareRgba, snapshotFailed } from "./snapshot";

type AfterHoursApi = {
  barriers: Barrier[];
  pose(): Point & { yaw: number; pitch: number };
  info(): {
    toneMapping: number;
    exposure: number;
    drawCalls: number;
    triangles: number;
    geometries: number;
    textures: number;
    baked: boolean;
    ao: boolean;
    frames: number;
    frameMs: number;
    renderCpuMs: number;
    renderSamples: number;
  };
  bot: {
    drive(keys: string[], yaw: number): void;
    place(x: number, z: number, yaw: number): void;
    stop(): void;
  };
};
const storage = new Storage();
const hash = process.argv[2];
const proof = hash + "-" + Date.now();
async function read(page: Page) {
  const text = await page.locator("#readout").textContent();
  return text?.match(/-?[0-9.]+/g)?.map(Number) ?? [];
}
async function walk(page: Page, key: string, axis: number, to: number) {
  const dir = (await read(page))[axis] > to ? -1 : 1;
  await page.keyboard.down(key);
  try {
    await page.waitForFunction(
      ([index, goal, sign]) => {
        const pos = document
          .getElementById("readout")
          ?.textContent?.match(/-?[0-9.]+/g)
          ?.map(Number);
        return !!pos && (pos[index] - goal) * sign >= 0;
      },
      [axis, to, dir],
      { timeout: 30000 },
    );
  } finally {
    await page.keyboard.up(key);
  }
  await page.waitForTimeout(520);
  console.log("walk", key, await read(page));
}
async function shot(page: Page, name: string, force = false) {
  if (process.argv[3] !== "proof" && !force) return;
  const b = await sharp(await page.screenshot())
    .resize(980)
    .jpeg({ quality: 92 })
    .toBuffer();
  await storage.publish([...base, "Aisles", proof], name + ".jpg", b);
}
async function examine(page: Page, kind: string, expected?: string) {
  const panel = page.locator("#focus[data-shown]");
  await panel.waitFor();
  assert.ok((await page.locator("#tag").textContent())?.includes(kind));
  const title = await page.locator("#item").textContent();
  if (expected) assert.equal(title, expected);
  console.log("picked", kind, title);
  await page.waitForFunction(() => document.pointerLockElement?.id === "view");
  const entry = await read(page);
  await shot(page, kind);
  const original = await page.locator("#hand").screenshot();
  // Pointer-locked movement without a button must turn the item, not the
  // store. Dispatch a deterministic relative delta; absolute page.mouse.move
  // coordinates can return to the previous rotation between inspections.
  await relativeLook(page, 88, 35);
  await page.waitForTimeout(220);
  const rotated = await page.locator("#hand").screenshot();
  assert.ok(!original.equals(rotated), "Inspect without dragging");
  assert.deepEqual(await read(page), entry);
  await page.keyboard.press("f");
  await page.waitForTimeout(550);
  assert.ok(!rotated.equals(await page.locator("#hand").screenshot()));
  await shot(page, kind + " back");
  await page.keyboard.press("q");
  await page.waitForTimeout(500);
  await page.keyboard.press("z");
  assert.equal(await page.locator("#enlarge").textContent(), "Fit");
  await page.keyboard.press("w");
  await page.keyboard.down("e");
  await page.keyboard.down("e");
  await page.keyboard.up("e");
  await panel.waitFor({ state: "hidden" });
  await page.waitForTimeout(260);
  assert.equal(await page.locator("#focus[open], body.zoom").count(), 0);
  assert.equal(await page.evaluate(() => document.pointerLockElement?.id), "view");
  assert.deepEqual(await read(page), entry);
  console.log("E returned", kind);
}
type PrintGate = {
  held: boolean;
  release: () => Promise<void>;
  restore: () => void;
};
async function holdPrint(page: Page) {
  await page.evaluate(() => {
    const proto = HTMLImageElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "src");
    if (!descriptor?.get || !descriptor.set) throw Error("Image src is unavailable");
    const set = descriptor.set;
    let restored = false;
    let pending: { image: HTMLImageElement; src: string } | undefined;
    const restore = () => {
      if (restored) return;
      Object.defineProperty(proto, "src", descriptor);
      restored = true;
    };
    const gate: PrintGate = {
      held: false,
      restore,
      release: () => {
        const item = pending;
        if (!item) return Promise.reject(Error("No pending print"));
        pending = undefined;
        gate.held = false;
        return new Promise<void>((resolve, reject) => {
          item.image.addEventListener("load", () => resolve(), { once: true });
          item.image.addEventListener("error", () => reject(Error("Pending print failed")), {
            once: true,
          });
          set.call(item.image, item.src);
        });
      },
    };
    let installed = false;
    try {
      Object.defineProperty(proto, "src", {
        ...descriptor,
        set(this: HTMLImageElement, value: string) {
          if (typeof value === "string" && value.startsWith("data:image/webp")) {
            restore();
            gate.held = true;
            pending = { image: this, src: value };
            return;
          }
          set.call(this, value);
        },
      });
      (window as Window & { printGate?: PrintGate }).printGate = gate;
      installed = true;
    } finally {
      if (!installed) restore();
    }
  });
}
async function relativeLook(page: Page, dx: number, dy: number) {
  await page.evaluate(
    ([movementX, movementY]) => {
      if (!document.pointerLockElement) throw Error("Mouse capture lost");
      document.dispatchEvent(new MouseEvent("mousemove", { movementX, movementY }));
    },
    [dx, dy],
  );
}
async function caseRow(page: Page) {
  // Look along the top shelf from both sides. The endcap alone does not test a DVD.
  await page.waitForFunction(() => document.getElementById("readout")?.textContent?.includes("Z 5.00"));
  await walk(page, "w", 1, 0.29);
  await walk(page, "d", 0, 0.97);
  const [x, z] = await read(page);
  assert.ok(Math.abs(x - 0.97245) < 0.005);
  const sleeveX = 1.2901;
  if (!(await page.evaluate(() => !!document.pointerLockElement))) await page.mouse.click(430, 315);
  await page.waitForFunction(() => !!document.pointerLockElement);
  let previousPitch = 0.085;
  for (const [depth, view] of [
    [0.562, "DVD spines"],
    [-0.08, "DVD shelf"],
  ] as const) {
    const yaw = Math.atan2(sleeveX - x, z - depth);
    const pitch = Math.atan2(0.304, Math.hypot(sleeveX - x, z - depth));
    // A locked cursor can be recentered by the OS between frames.
    const [, , angle] = await read(page);
    await relativeLook(
      page,
      Math.round(((yaw * 180) / Math.PI - angle) / 0.12),
      Math.round(((pitch - previousPitch) * 180) / Math.PI / 0.12),
    );
    previousPitch = pitch;
    await page.waitForTimeout(1050);
    assert.ok(Math.abs((await read(page))[2] - (yaw * 180) / Math.PI) < 0.3);
    await shot(page, view);
  }
  await page.waitForFunction(() => document.body.classList.contains("ready"));
  await page.keyboard.down("e");
  await page.keyboard.down("e");
  await page.keyboard.up("e");
  await page.locator("#focus[data-shown]").waitFor();
  assert.equal((await page.locator("#item").textContent())?.toUpperCase(), "HOOK");
  await page.keyboard.press("e");
  await page.locator("#focus").waitFor({ state: "hidden" });
  await page.keyboard.press("r");
  await page.waitForFunction(() => document.getElementById("readout")?.textContent?.includes("Z 5.00"));
  console.log("DVD shelf collision and Hook pickup passed");
}
async function desktop(page: Page) {
  await shot(page, "Entry");
  await page.mouse.click(390, 230);
  await page.waitForFunction(() => !!document.pointerLockElement);
  await walk(page, "w", 1, 3.55);
  const [, z] = await read(page);
  const heading = Math.atan2(1.45, z - 2.606);
  const pitch = Math.atan2(0.84, Math.hypot(1.45, z - 2.606));
  await relativeLook(
    page,
    Math.round((heading * 180) / Math.PI / 0.12),
    Math.round(((pitch - 0.085) * 180) / Math.PI / 0.12),
  );
  await page.waitForFunction(
    (expected) => {
      const raw = document.getElementById("readout")?.textContent?.match(/-?[0-9.]+/g);
      return (
        document.body.classList.contains("ready") && raw && Math.abs(Number(raw[2]) - expected) < 0.2
      );
    },
    (heading * 180) / Math.PI,
  );
  // The first desktop inspection is also the first use of the DVD model and
  // its print. Hold that print load, return with E while it is pending, then
  // release the load and confirm it cannot reopen the closed inspection.
  // Let the pointer-look smoothing settle before recording the entry pose.
  await page.waitForTimeout(260);
  const pendingEntry = await read(page);
  await holdPrint(page);
  let printReleased = false;
  try {
    await page.keyboard.press("e");
    await page.locator("#focus[open]").waitFor();
    await page.waitForFunction(
      () => (window as Window & { printGate?: PrintGate }).printGate?.held === true,
    );
    assert.equal(await page.locator("#item").textContent(), "THE MASK OF ZORRO");
    assert.equal(await page.locator("#focus").getAttribute("data-shown"), null);
    assert.equal(
      await page.locator("#hand").evaluate((canvas) => (canvas as HTMLElement).style.visibility),
      "hidden",
    );
    await page.keyboard.press("e");
    await page.locator("#focus").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#focus[open], #focus[data-shown]").count(), 0);
    assert.equal(await page.evaluate(() => document.pointerLockElement?.id), "view");
    await page.evaluate(async () => {
      const gate = (window as Window & { printGate?: PrintGate }).printGate;
      if (!gate) throw Error("Missing print gate");
      await gate.release();
    });
    printReleased = true;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.equal(await page.locator("#focus[open], #focus[data-shown], body.zoom").count(), 0);
    assert.equal(
      await page.locator("#hand").evaluate((canvas) => (canvas as HTMLElement).style.visibility),
      "hidden",
    );
    assert.deepEqual(await read(page), pendingEntry);
    console.log("Pending E inspection closed without stale reopening");
  } finally {
    await page.evaluate(async (released) => {
      const target = window as Window & { printGate?: PrintGate };
      const gate = target.printGate;
      if (!gate) return;
      try {
        if (!released) await gate.release().catch(() => {});
      } finally {
        gate.restore();
        delete target.printGate;
      }
    }, printReleased);
  }
  await page.locator("body.ready").waitFor({ state: "attached" });
  await page.mouse.click(390, 230);
  await examine(page, "DVD", "THE MASK OF ZORRO");
  await page.keyboard.press("r");
  await page.waitForFunction(() => document.getElementById("readout")?.textContent?.includes("Z 5.00"));
  await walk(page, "w", 1, 3.53);
  await walk(page, "d", 0, 7.94);
  await shot(page, "Paper");
  await walk(page, "w", 1, -3.94);
  // Aim at a specific slot on the comics wall using its measured world coordinates.
  async function look(x: number, height: number, z: number, unlock = false) {
    const [px, pz, yaw] = await read(page);
    const desired = (Math.atan2(x - px, pz - z) * 180) / Math.PI;
    const down = (Math.atan2(1.65 - height, Math.hypot(x - px, pz - z)) * 180) / Math.PI;
    await page.waitForFunction(() => !!document.pointerLockElement);
    const dx = Math.round((desired - yaw) / 0.12);
    const dy = Math.round((down - (yaw === 0 ? (0.085 * 180) / Math.PI : prior)) / 0.12);
    prior = down;
    await relativeLook(page, dx, dy);
    await page.waitForTimeout(850);
    console.log("aim", await read(page));
    await page.waitForFunction(() => document.body.classList.contains("ready"));
    if (unlock) {
      // Also check keyboard pickup before entering mouse look.
      await page.evaluate(() => document.exitPointerLock());
      await page.waitForFunction(() => !document.pointerLockElement);
    }
    await page.keyboard.press("e");
  }
  let prior = 0;
  await look(8.93, 1.591, -5.648, true);
  await examine(page, "Comic");
  await walk(page, "d", 0, 9.89);
  await look(11.665, 1.521, -3.976);
  await examine(page, "Manga");
  await page.keyboard.press("r");
  await page.waitForFunction(() => document.getElementById("readout")?.textContent?.includes("Z 5.00"));
  await walk(page, "w", 1, 3.53);
  await walk(page, "d", 0, 9.6);
  await walk(page, "w", 1, 0.6);
  const [, depth] = await read(page);
  const dip = Math.atan2(1.65 - 1.366, depth + 0.878);
  await page.waitForFunction(() => !!document.pointerLockElement);
  await relativeLook(page, 0, Math.round(((dip - 0.085) * 180) / Math.PI / 0.12));
  await page.locator("#rack").waitFor();
  await page.waitForTimeout(750);
  await shot(page, "Spinner");
  const pick = async (title: string) => {
    await page.keyboard.press("e");
    await page.locator("#focus[data-shown]").waitFor();
    assert.equal(await page.locator("#item").textContent(), title);
    await page.keyboard.press("Escape");
    await page.locator("#focus").waitFor({ state: "hidden" });
    await page.waitForTimeout(160);
    console.log("Staff Picks", title);
  };
  await pick("Savage Dragon #1");
  await page.keyboard.press("f");
  await page.locator('#rack[data-column="1"][aria-busy="false"]').waitFor();
  await shot(page, "Turned");
  await pick("Savage Dragon #2");
  await page.keyboard.press("q");
  await page.locator('#rack[data-column="0"][aria-busy="false"]').waitFor();
  await pick("Savage Dragon #1");
  await page.keyboard.press("r");
  await page.locator("#rack").waitFor({ state: "hidden" });
}
async function touch(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const point = (id: number, x: number, y: number) => ({ id, x, y, force: 1, radiusX: 3, radiusY: 3 });
  const event = (
    type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
    ...touchPoints: ReturnType<typeof point>[]
  ) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const left = point(1, 166, 495),
    right = point(2, 701, 315);
  await event("touchStart", left);
  await event("touchStart", left, right);
  await event("touchMove", point(1, 166, 405), point(2, 782, 324));
  // Let the rig travel far enough to register the turn at two-decimal precision.
  await page.waitForFunction(() => {
    const z = document.querySelector("#readout")?.textContent?.match(/-?[0-9.]+/g)?.[1];
    return Number(z) <= 4.8;
  });
  await event("touchCancel");
  await page.waitForTimeout(520);
  const [x, z, yaw] = await read(page);
  assert.ok(x > 0 && z < 5 && yaw > 10);
  assert.ok(await page.locator("#base").isHidden());
  await page.locator("#reset").tap();
  await page.waitForTimeout(460);
  assert.deepEqual(await read(page), [0, 5, 0]);
  await page.locator("#setup").tap();
  await page.locator("#panel button[type=submit]").tap();
  assert.ok(await page.locator("#panel").isHidden());
  await page.waitForTimeout(200);
  await event("touchStart", left);
  await event("touchMove", point(1, 166, 405));
  await page.waitForFunction(
    () =>
      Number(document.querySelector("#readout")?.textContent?.split("  Z ")[1]?.split(" ")[0]) <= 3.53,
  );
  await event("touchEnd");
  await page.waitForTimeout(560);
  const [, distance] = await read(page);
  const angle = Math.atan2(1.45, distance - 2.606);
  const elevation = Math.atan2(0.84, Math.hypot(1.45, distance - 2.606));
  await event("touchStart", right);
  await event(
    "touchMove",
    point(2, 701 + (angle * 180) / Math.PI / 0.17, 315 + ((elevation - 0.085) * 180) / Math.PI / 0.17),
  );
  await event("touchEnd");
  await page.waitForTimeout(900);
  await page.touchscreen.tap(581, 378);
  await page.locator("#focus[data-shown]").waitFor();
  assert.ok(!(await page.evaluate(() => !!document.pointerLockElement)));
  assert.equal(await page.locator("#item").textContent(), "THE MASK OF ZORRO");
  await page.setViewportSize({ width: 756, height: 1158 });
  await page.waitForTimeout(300);
  await shot(page, "Portrait pickup");
  await page.locator("#spin").tap();
  await page.waitForTimeout(500);
  await page.locator("#focus form button").tap();
  await page.locator("#focus").waitFor({ state: "hidden" });
  await page.locator("#reset").tap();
  await page.waitForFunction(() => document.getElementById("readout")?.textContent?.includes("Z 5.00"));
  await walk(page, "w", 1, 3.53);
  await walk(page, "d", 0, 9.6);
  await walk(page, "w", 1, 0.6);
  await page.locator("#rack").waitFor();
  const [xt, zt] = await read(page);
  const dz = zt + 0.878;
  const shift = (Math.atan2(9.72 - xt, dz) * 180) / Math.PI / 0.17;
  const down = ((Math.atan2(1.65 - 1.366, dz) - 0.085) * 180) / Math.PI / 0.17;
  await event("touchStart", point(2, 506, 480));
  await event("touchMove", point(2, 506 + shift, 480 + down));
  await event("touchEnd");
  await page.waitForTimeout(720);
  await page.locator("#later").tap();
  await page.locator('#rack[data-column="1"][aria-busy="false"]').waitFor();
  await shot(page, "Portrait rack");
  await page.touchscreen.tap(380, 579);
  await page.locator("#focus[data-shown]").waitFor();
  assert.equal(await page.locator("#item").textContent(), "Savage Dragon #2");
  await page.locator("#focus form button").tap();
  console.log("Touch walk, look, cancel, controls, pickup, resize and portrait rack passed");
}
async function atmosphere(page: Page) {
  // Observe only this document's generated graph. Do not access OS audio or input devices.
  await page.evaluate(() => {
    const make = AudioContext.prototype.createDynamicsCompressor;
    AudioContext.prototype.createDynamicsCompressor = function () {
      const c = make.call(this);
      const meter = this.createAnalyser();
      meter.fftSize = 8192;
      c.connect(meter);
      Object.defineProperty(window, "meter", { value: meter });
      return c;
    };
  });
  const rms = () =>
    page.evaluate(() => {
      const meter = (window as Window & { meter?: AnalyserNode }).meter;
      if (!meter) return -1;
      const samples = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((a, x) => a + x * x, 0) / samples.length);
    });
  assert.equal(await rms(), -1);
  await walk(page, "w", 1, 3.4);
  await page.keyboard.press("v");
  await page.waitForFunction(() => document.querySelector("#readout")?.textContent?.includes("180.0°"));
  await page.waitForTimeout(500);
  const wet = await rms();
  console.log("Window RMS", wet);
  assert.ok(wet > 0.0003 && wet < 0.24);
  await shot(page, "Windows");
  await page.keyboard.press("m");
  await page.waitForTimeout(850);
  const muted = await rms();
  console.log("Muted RMS", muted);
  assert.ok(muted >= 0 && muted < 0.00005);
  await page.locator("#sound").click();
  await page.waitForTimeout(400);
  assert.ok((await rms()) > 0.0003);
  // Simulate a background tab in the single-page headless browser.
  for (const hidden of [true, false]) {
    await page.evaluate((hide) => {
      if (hide) Object.defineProperty(document, "hidden", { configurable: true, value: true });
      else Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await page.waitForFunction(
      (state) => (window as Window & { meter?: AnalyserNode }).meter?.context.state === state,
      hidden ? "suspended" : "running",
    );
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(550);
  const still = await page.screenshot();
  await page.waitForTimeout(400);
  assert.ok(still.equals(await page.screenshot()), "Street motion should pause");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForTimeout(450);
  assert.ok(!still.equals(await page.screenshot()), "Rain should resume");
  await page.locator("#setup").click();
  await page.locator("#music").uncheck();
  await page.locator("#level").focus();
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#amount").textContent(), "57%");
  await page.locator("#streetView").click();
  await walk(page, "a", 0, 2.27);
  await shot(page, "Counter");
  await page.keyboard.press("r");
  await page.waitForFunction(() => document.querySelector("#readout")?.textContent?.includes("Z 5.00"));
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.loaded === "yes");
  await page.locator("#setup").click();
  assert.equal(await page.locator("#music").isChecked(), false);
  assert.equal(await page.locator("#level").inputValue(), "57");
  await page.locator("#panel button[type=submit]").click();
  await page.waitForTimeout(420);
  console.log("Sound settings and street view passed");
}
// Track the same patch of New Arrivals during a one-pixel-per-step pan.
// Exclude the reticle and stay near screen center to minimize perspective drift.
async function pan(page: Page) {
  await page.mouse.click(390, 230);
  await page.waitForFunction(() => !!document.pointerLockElement);
  await page.waitForTimeout(450);
  await page.keyboard.press("r");
  await page.waitForTimeout(300);
  assert.equal((await read(page))[2], 0);
  let previous: Buffer | undefined;
  let sum = 0,
    count = 0,
    jumps = 0,
    brightness = 0;
  for (let step = 0; step <= 10; step++) {
    if (step) {
      await relativeLook(page, 1, 0);
      await page.waitForFunction((n) => {
        const degrees = Number(
          document.getElementById("readout")?.textContent?.match(/-?[0-9.]+/g)?.[2],
        );
        return Math.abs(degrees - n * 0.099) < 0.056;
      }, step);
    }
    const frame = await sharp(
      await page.screenshot({ clip: { x: 440 - step, y: 262, width: 180, height: 92 } }),
    )
      .greyscale()
      .raw()
      .toBuffer();
    for (let i = 0; i < frame.length; i++) {
      if (Math.abs((i % 180) - 95) < 20) continue;
      if (previous) {
        const delta = Math.abs(frame[i] - previous[i]);
        sum += delta;
        brightness += frame[i];
        if (delta > 32) jumps++;
        count++;
      }
    }
    previous = frame;
  }
  console.log("Pan", {
    meanChange: sum / count,
    largeChangeFraction: jumps / count,
    meanLight: brightness / count,
  });
  // Allow for perspective and subpixel edge coverage. The old build produced
  // 7.46% large changes per step on this route, compared with 0.49% after the fix.
  assert.ok(brightness / count > 50 && brightness / count < 160, "Expected a visible shelf");
  assert.ok(jumps / count < 0.015 && sum / count < 2, "Distant print shimmer");
}
async function playtest(page: Page) {
  const scene = await page.evaluate(() => {
    const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
    if (!api) throw Error("Missing diagnostics hook");
    return { barriers: api.barriers, pose: api.pose(), info: api.info() };
  });
  const grid = buildGrid(scene.barriers, { cell: 0.25 });
  const tour = planTour(grid, scene.pose, 1998, 2, 2);
  assert.ok(tour.points.length > 8, "Expected a seeded tour");
  const visited = new Uint8Array(grid.blocked.length);
  let previous = scene.pose;
  let waypoint = 0,
    polls = 0,
    stale = 0,
    best = Infinity;
  const started = Date.now();
  try {
    while (waypoint < tour.points.length && Date.now() - started < 90000) {
      const target = tour.points[waypoint];
      await page.evaluate(
        ({ x, z }) => {
          const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
          if (!api) throw Error("Missing diagnostics hook");
          const p = api.pose();
          api.bot.drive(["KeyW", "ShiftLeft"], Math.atan2(-(x - p.x), -(z - p.z)));
        },
        target,
      );
      await page.waitForTimeout(45);
      const pose = await page.evaluate(() => {
        const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
        if (!api) throw Error("Missing diagnostics hook");
        return api.pose();
      });
      polls++;
      const d = Math.hypot(target.x - pose.x, target.z - pose.z);
      if (penetrates(scene.barriers, pose.x, pose.z, grid.clearance, 0.05)) {
        try {
          await shot(page, "Bot penetration", true);
        } catch {}
        assert.fail(
          `Bot entered barrier clearance at ${pose.x.toFixed(2)}, ${pose.z.toFixed(2)}`,
        );
      }
      markSegment(grid, visited, previous, pose, 4);
      previous = pose;
      if (d < 0.28) {
        waypoint++;
        stale = 0;
        best = Infinity;
        continue;
      }
      if (d < best - 0.03) {
        best = d;
        stale = 0;
      } else if (++stale > 80) {
        try {
          await shot(page, "Bot stuck", true);
        } catch {}
        assert.fail(
          `Bot stuck ${d.toFixed(2)} m from waypoint ${waypoint} at ${pose.x.toFixed(2)}, ${pose.z.toFixed(2)}`,
        );
      }
    }
    if (waypoint < tour.points.length) {
      try {
        await shot(page, "Bot timeout", true);
      } catch {}
      assert.fail(`Bot timed out after ${polls} polls at waypoint ${waypoint}/${tour.points.length}`);
    }
  } finally {
    await page
      .evaluate(() => {
        const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
        api?.bot.stop();
      })
      .catch(() => {});
  }
  const stats = coverage(grid, visited);
  assert.ok(stats.seen > 20, `Expected route coverage, saw ${stats.seen} cells`);
  const info = await page.evaluate(() => {
    const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
    if (!api) throw Error("Missing diagnostics hook");
    return api.info();
  });
  assert.equal(info.toneMapping, 4, "Expected ACESFilmicToneMapping");
  assert.ok(info.exposure > 0.5 && info.exposure < 2, "Unexpected exposure");
  assert.ok(info.baked, "Expected the baked lighting atlas");
  assert.ok(info.drawCalls > 0 && info.drawCalls < 600, `Unexpected draw calls ${info.drawCalls}`);
  assert.ok(info.triangles > 1000, `Unexpected triangle count ${info.triangles}`);
  assert.ok(info.geometries > 0 && info.textures > 0, "Expected GPU resource counts");
  assert.ok(info.frames > 5 && info.frameMs > 0, "Expected frame telemetry");
  assert.ok(Number.isFinite(info.renderCpuMs) && info.renderSamples > 0, "Expected render samples");
  console.log("Bot", {
    waypoints: tour.points.length,
    polls,
    coverage: +((stats.ratio * 100).toFixed(1)),
    cells: stats.seen,
  });
  console.log("Telemetry", info);
}

const snapshotPoses = [
  { name: "entrance", x: 0, z: 5, yaw: 0 },
  { name: "video", x: 0, z: 3.4, yaw: 0 },
  { name: "windows", x: 0, z: 3.4, yaw: Math.PI },
  { name: "comics", x: 8, z: 3.4, yaw: 0 },
  { name: "comics-back", x: 8, z: -1.5, yaw: 0 },
];

async function snapshots(page: Page) {
  const snapMode = process.argv[3] === "snap";
  await page.emulateMedia({ reducedMotion: "reduce" });
  const dir = await storage.dir([...base, "Aisles", "Snapshots"], true);
  const size = page.viewportSize();
  if (!size) throw Error("Missing viewport size");
  const clip = { x: 0, y: 64, width: size.width, height: size.height - 128 };
  // Mask the centre reticle: it turns into a gold ring when a cover is in reach.
  const masks = [{ x: size.width / 2 - 14, y: clip.height / 2 - 14, width: 28, height: 28 }];
  for (const pose of snapshotPoses) {
    await page.evaluate(({ x, z, yaw }) => {
      const api = (window as unknown as { __afterHours?: AfterHoursApi }).__afterHours;
      if (!api) throw Error("Missing diagnostics hook");
      api.bot.place(x, z, yaw);
    }, pose);
    await page.waitForTimeout(380);
    const png = await page.screenshot({ clip });
    const file = pose.name + ".png";
    let baseline: Buffer | undefined;
    try {
      baseline = await readFile(join(dir, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!baseline) {
      if (snapMode) {
        await storage.publish([...base, "Aisles", "Snapshots"], file, png);
        console.log("Snapshot baseline written", pose.name);
      } else console.log("Snapshot skipped (no baseline)", pose.name);
      continue;
    }
    const current = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const reference = await sharp(baseline).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(current.info.width, reference.info.width, pose.name + " snapshot width");
    assert.equal(current.info.height, reference.info.height, pose.name + " snapshot height");
    const diff = compareRgba(reference.data, current.data, reference.info.width, reference.info.height, {
      threshold: 0.12,
      masks,
    });
    console.log("Snapshot", pose.name, {
      diffPixels: diff.diffPixels,
      maxDelta: +diff.maxDelta.toFixed(3),
      compared: diff.comparedPixels,
    });
    if (snapshotFailed(diff, 450))
      assert.fail(
        `Snapshot ${pose.name} differs in ${diff.diffPixels} pixels (max delta ${diff.maxDelta.toFixed(3)})`,
      );
  }
}

async function main() {
  console.log("Run", proof);
  assert.match(hash, /^[a-f0-9]{8}$/);
  const path = join(await storage.dir(base), "After Hours - Aisles " + hash + ".html");
  assert.equal((await fileHash(path)).slice(0, 8), hash);
  if (process.argv[3] === "proof") await storage.dir([...base, "Aisles", proof], true);
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-swiftshader", "--disk-cache-size=1", "--disable-gpu-shader-disk-cache"],
  });
  try {
    const panning = process.argv[3] === "pan";
    for (const hasTouch of panning ? [false] : [false, true]) {
      const page = await browser.newPage({
        hasTouch,
        viewport: hasTouch ? { width: 1158, height: 756 } : { width: 1060, height: 670 },
        offline: true,
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text().slice(0, 230));
      });
      page.on("request", (r) => {
        if (/^https?:/.test(r.url())) errors.push("External request");
      });
      page.setDefaultTimeout(14000);
      try {
        // Keep real pointer capture, clicks and drag gestures. Supply exact
        // relative deltas while locked so host cursor motion cannot alter aim.
        if (!hasTouch)
          await page.addInitScript(() => {
            window.addEventListener(
              "mousemove",
              (event) => {
                if (
                  document.pointerLockElement &&
                  event.isTrusted &&
                  !document.querySelector("#focus[open]")
                )
                  event.stopImmediatePropagation();
              },
              true,
            );
          });
        if (panning)
          await page.addInitScript(() => {
            const mouse = (Math.atan(Math.tan((85 * Math.PI) / 360) / 530) * 180) / Math.PI;
            localStorage.setItem("afterhours.motion.1", JSON.stringify({ halfLife: 0, mouse }));
          });
        await page.goto(pathToFileURL(path).href + "#diag");
        await page.waitForFunction(
          () =>
            document.body.dataset.loaded === "yes" &&
            document.querySelector("#readout")?.textContent?.includes("Z 5.00"),
        );
        await page.waitForTimeout(520);
        if (panning) await pan(page);
        else if (hasTouch) await touch(page);
        else {
          await atmosphere(page);
          await desktop(page);
          await caseRow(page);
          await playtest(page);
          await snapshots(page);
        }
        assert.deepEqual(errors, []);
      } catch (e) {
        console.error(
          await read(page),
          errors,
          await page.locator("#rack").getAttribute("data-column"),
          await page.locator("#rack").getAttribute("aria-busy"),
        );
        throw e;
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
