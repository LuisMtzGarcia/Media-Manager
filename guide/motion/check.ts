import { chromium, type Page } from "@playwright/test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Storage, fileHash } from "../../packages/core/storage";
const read = async (page: Page) =>
  (await page.locator("#readout").textContent())?.match(/-?[0-9.]+/g)?.map(Number) ?? [];
async function run() {
  const key = process.argv[2];
  assert.match(key, /^[0-9a-f]{8}$/);
  const path = join(
    await new Storage().dir(["Design", "After Hours"]),
    "After Hours - Motion " + key + ".html",
  );
  assert.equal((await fileHash(path)).slice(0, 8), key);
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-swiftshader", "--disk-cache-size=1", "--disable-gpu-shader-disk-cache"],
  });
  try {
    for (const [width, height, touch] of [
      [1280, 800, false],
      [1158, 756, true],
      [756, 1158, true],
    ] as const) {
      const page = await browser.newPage({
        hasTouch: touch,
        viewport: { width, height },
        offline: true,
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("request", (r) => {
        if (/^https?:/.test(r.url())) errors.push("External request");
      });
      page.setDefaultTimeout(6500);
      await page.goto(pathToFileURL(path).href);
      await page.waitForSelector("body.ready", { state: "attached" });
      assert.deepEqual(await read(page), [0, 5, 0]);
      if (!touch) {
        await page.mouse.click(450, 420);
        await page.waitForFunction(() => document.pointerLockElement !== null);
        await page.mouse.move(570, 420);
        await page.waitForFunction(() =>
          document.querySelector("#readout")?.textContent?.endsWith("14.4°"),
        );
        await page.keyboard.press("r");
        await page.waitForSelector("body.ready", { state: "attached" });
        await page.keyboard.down("w");
        await page.waitForFunction(
          () => !document.querySelector("#readout")?.textContent?.includes("Z 5.00"),
        );
        await page.keyboard.press("e");
        await page.waitForSelector("#focus[open]");
        await page.keyboard.up("w");
        await page.waitForFunction(() => !document.pointerLockElement);
        await page.locator("#focus button").click();
        await page.waitForTimeout(200);
        const pose = await read(page);
        await page.waitForTimeout(220);
        assert.deepEqual(await read(page), pose);
        await page.keyboard.press("c");
        await page.locator("#halfLife").focus();
        await page.keyboard.press("Home");
        assert.equal(await page.locator("#halfLife").inputValue(), "0");
        await page.locator("#panel button[type=submit]").click();
        await page.reload();
        await page.locator("#setup").click();
        assert.equal(await page.locator("#halfLife").inputValue(), "0");
        await page.locator("#defaults").click();
        assert.equal(await page.locator("#halfLife").inputValue(), "20");
        await page.locator("#panel button[type=submit]").click();
        await page.evaluate(() =>
          Object.defineProperty(document.querySelector("#view"), "requestPointerLock", {
            value: undefined,
          }),
        );
        await page.mouse.move(460, 400);
        await page.mouse.down();
        await page.mouse.move(560, 400);
        await page.mouse.up();
        await page.waitForFunction(() =>
          document.querySelector("#readout")?.textContent?.endsWith("12.0°"),
        );
      } else {
        const session = await page.context().newCDPSession(page);
        const hand = (id: number, x: number, y: number) => ({
          id,
          x,
          y,
          radiusX: 4,
          radiusY: 4,
          force: 1,
        });
        const points = (
          type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
          ...touchPoints: ReturnType<typeof hand>[]
        ) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
        const left = hand(1, 130, 460),
          right = hand(2, width - 230, 440);
        await points("touchStart", left);
        await points("touchStart", left, right);
        await points("touchMove", hand(1, 130, 366), hand(2, width - 165, 441));
        await page.waitForFunction(() => {
          const t = document.querySelector("#readout")?.textContent ?? "";
          return !t.includes("Z 5.00") && !t.endsWith("  0.0°");
        });
        assert.ok(await page.locator("#base").isVisible());
        assert.equal(await page.evaluate(() => document.pointerLockElement), null);
        await points("touchCancel");
        await page.waitForSelector("#base", { state: "hidden" });
        await page.locator("#reset").tap();
        await page.waitForSelector("body.ready", { state: "attached" });
        await page.touchscreen.tap(width - 120, 315);
        await page.waitForSelector("#focus[open]");
        await page.locator("#focus button").tap();
        await page.locator("#setup").tap();
        await page.locator("#leftHand").tap();
        await page.locator("#panel button[type=submit]").tap();
        await points("touchStart", right);
        assert.ok(await page.locator("#base").isVisible());
        await points("touchEnd");
        await page.waitForSelector("#base", { state: "hidden" });
        assert.deepEqual(await read(page), [0, 5, 0]);
      }
      assert.deepEqual(errors, []);
      console.log(
        "PASS",
        width,
        height,
        touch
          ? "two simultaneous touches, cancellation, handedness and inspection"
          : "mouse lock, sensitivity, release, saved settings, drag fallback and inspection",
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
run().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
