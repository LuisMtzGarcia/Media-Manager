import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Storage, fileHash } from "../../packages/core/storage";
import { base } from "./stage";

// Reproduce the same camera path across two offline builds. No profiling hooks ship in the store.
async function profile(hash: string) {
  assert.match(hash, /^[a-f0-9]{8}$/);
  const path = join(await new Storage().dir(base), "After Hours - Aisles " + hash + ".html");
  assert.equal((await fileHash(path)).slice(0, 8), hash);
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-swiftshader", "--disk-cache-size=1", "--disable-gpu-shader-disk-cache"],
  });
  try {
    const aisle = process.argv[3] === "aisle";
    const viewport = aisle ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
    const page = await browser.newPage({ offline: true, viewport });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      // Ignore host mouse drift and pointer recentering during the scripted sweep.
      window.addEventListener(
        "mousemove",
        (e) => {
          if (e.isTrusted) e.stopImmediatePropagation();
        },
        true,
      );
      localStorage.setItem("afterhours.motion.1", JSON.stringify({ halfLife: 0, mouse: 0.1 }));
      const proto = WebGL2RenderingContext.prototype;
      const draw = proto.drawElements;
      const raf = requestAnimationFrame.bind(window);
      const stats = { calls: 0, triangles: 0, drawEnd: 0, tail: 0, cpu: 0 };
      Object.assign(window, { stats });
      proto.drawElements = function (mode, count, type, offset) {
        draw.call(this, mode, count, type, offset);
        stats.calls++;
        stats.triangles += count / 3;
        stats.drawEnd = performance.now();
      };
      window.requestAnimationFrame = (fn) =>
        raf((t) => {
          const start = performance.now();
          fn(t);
          if (stats.drawEnd >= start) {
            const end = performance.now();
            stats.tail = end - stats.drawEnd;
            stats.cpu = end - start;
          }
        });
    });
    await page.goto(pathToFileURL(path).href);
    await page.waitForFunction(() => document.body.dataset.loaded === "yes");
    await page.waitForFunction(() =>
      document.querySelector("#readout")?.textContent?.includes("Z 5.00"),
    );
    const ready = await page.evaluate(() => Math.round(performance.now()));
    await page.mouse.click(360, 250);
    await page.waitForFunction(() => !!document.pointerLockElement);
    await page.waitForTimeout(500);
    await page.keyboard.press("r");
    if (aisle) {
      await page.keyboard.down("w");
      await page.waitForFunction(() => {
        const z = document.querySelector("#readout")?.textContent?.match(/-?[0-9.]+/g)?.[1];
        return Number(z) <= 0.06;
      });
      await page.keyboard.up("w");
      await page.waitForTimeout(300);
    }
    const startPose = await page.locator("#readout").textContent();
    const result = await page.evaluate(async () => {
      const gl = document.querySelector<HTMLCanvasElement>("#view")?.getContext("webgl2");
      if (!gl) throw Error("Store WebGL context missing");
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      const hardware = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : "unspecified";
      const stats = (
        window as unknown as { stats: { calls: number; triangles: number; cpu: number; tail: number } }
      ).stats;
      const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
      const rows = [];
      let t = await frame();
      for (let i = 0; i < 144; i++) {
        stats.calls = stats.triangles = stats.tail = stats.cpu = 0;
        document.dispatchEvent(new MouseEvent("mousemove", { movementX: 75 }));
        const next = await frame();
        const angle = Number(document.querySelector("#readout")?.textContent?.match(/-?[0-9.]+/g)?.[2]);
        if (Math.abs(angle - (i + 1) * 7.5) > 0.2 || stats.calls === 0)
          throw Error("Unexpected turn " + angle + " at " + i);
        rows.push({ dt: next - t, ...stats, angle });
        t = next;
      }
      return { hardware, rows };
    });
    assert.deepEqual(errors, []);
    console.log(hash, result.hardware, viewport, startPose, "ready ms", ready);
    const steady = result.rows.slice(48);
    for (const [name, rows] of [
      ["cold", result.rows.slice(0, 48)],
      ["warm", steady],
      ["aisles", steady.filter((r) => Math.cos((r.angle * Math.PI) / 180) > 0.76)],
      ["street", steady.filter((r) => Math.cos((r.angle * Math.PI) / 180) < -0.76)],
    ] as const) {
      const p = (key: keyof (typeof rows)[number], q: number) =>
        +rows
          .map((r) => r[key])
          .sort((a, b) => a - b)
          [Math.ceil(rows.length * q) - 1].toFixed(2);
      console.log(
        name,
        JSON.stringify({
          frames: rows.length,
          ms50: p("dt", 0.5),
          ms95: p("dt", 0.95),
          max: p("dt", 1),
          cpu95: p("cpu", 0.95),
          afterDraw95: p("tail", 0.95),
          calls50: p("calls", 0.5),
          tris50: p("triangles", 0.5),
        }),
      );
    }
  } finally {
    await browser.close();
  }
}
profile(process.argv[2]).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
