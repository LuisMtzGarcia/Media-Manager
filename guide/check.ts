import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Storage, fileHash } from "../packages/core/storage";

async function main() {
  const key = process.argv[2];
  assert.match(key, /^[0-9a-f]{8}$/);
  const base = await new Storage().dir(["Design", "After Hours"]);
  const f = join(base, "After Hours - Field Guide " + key + ".html");
  assert.equal((await fileHash(f)).slice(0, 8), key);
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-swiftshader", "--disk-cache-size=1", "--disable-gpu-shader-disk-cache"],
  });
  try {
    for (const [width, height, touch] of [
      [1440, 900, false],
      [1158, 756, true],
      [756, 1158, true],
      [390, 844, true],
    ] as const) {
      const page = await browser.newPage({
        viewport: { width, height },
        hasTouch: touch,
        offline: true,
        reducedMotion: width < 800 ? "reduce" : "no-preference",
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text().slice(0, 120));
      });
      page.on("request", (r) => {
        if (/^https?:/.test(r.url())) errors.push("External request");
      });
      page.setDefaultTimeout(5000);
      await page.goto(pathToFileURL(f).href);
      const use = async (selector: string) => {
        const x = page.locator(selector);
        if (touch) await x.tap();
        else await x.click();
      };
      const check = async (scope: string) => {
        const result = await page.evaluate(() => {
          const bad = document.documentElement.scrollWidth > innerWidth + 1;
          const borders = Array.from(
            document.querySelectorAll<HTMLElement>(
              ".front strong,.front span,.front b,.back,.spine,.steps b,.foil,.sign,.rail,.colors div",
            ),
          ).filter((x) => {
            // Include glyph ink and skew but ignore artwork outside the trim.
            const face = x.closest(".front");
            if (!face) return x.scrollWidth > x.clientWidth + 3 || x.scrollHeight > x.clientHeight + 3;
            const range = new Range();
            range.selectNodeContents(x);
            const r = face.getBoundingClientRect(),
              t = range.getBoundingClientRect();
            return t.top < r.top || t.bottom > r.bottom || t.left < r.left || t.right > r.right;
          });
          return { bad, clipped: borders.map((x) => x.className || x.textContent?.slice(0, 12)) };
        });
        assert.deepEqual(
          result,
          { bad: false, clipped: [] },
          scope + " / " + width + " " + JSON.stringify(result),
        );
      };
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(
          Array.from(document.images)
            .filter((x) => x.src)
            .map((x) => x.decode()),
        );
      });
      assert.equal(
        await page.evaluate(() => document.fonts.check("30px Anton") && document.fonts.check("17px DM")),
        true,
      );
      assert.ok((await page.locator("#plates button").count()) === 6);
      await check("initial");
      await use("#next");
      assert.ok(await page.locator("#comics").isVisible());
      await use("#expand");
      await use("#later");
      assert.match(await page.locator("#caption").innerText(), /green screen/);
      await page.keyboard.press("Escape");
      await use("#previous");
      for (const id of ["rooms", "archive", "materials", "objects", "floor", "review"]) {
        await use('nav a[href="#' + id + '"]');
        await check(id);
        if (id === "rooms")
          for (const i of [2, 3, 1]) {
            await use("#scenes button:nth-child(" + i + ")");
            await use("#roomShot");
            await use("#close");
          }
        if (id === "archive") {
          const unique = await page.evaluate(async () => {
            const rows = JSON.parse(document.querySelector("#data")?.textContent ?? "[]") as {
              src: string;
              source: string;
              note: string;
              link: string;
            }[];
            for (const row of rows) {
              if (!row.source || !row.note || !row.link.startsWith("https://"))
                throw Error("missing citation");
              const photo = new Image();
              photo.src = row.src;
              await photo.decode();
              if (photo.naturalWidth < 180) throw Error("too small");
            }
            return new Set(rows.map((x) => x.src)).size;
          });
          assert.equal(unique, 48);
          await use("#filters button:last-child");
          await use("#pageNext");
          await use("#plates button:first-child");
          assert.match(await page.locator("#plateID").innerText(), /^C07/);
          await page.keyboard.press("ArrowRight");
          assert.match(await page.locator("#plateID").innerText(), /^C08/);
          await use("#close");
          await use("#pageBack");
        }
        if (id === "materials") {
          await use("#showLive");
          await page.locator("#surface").waitFor({ state: "visible", timeout: 18000 });
          assert.equal(await page.locator("#swatch option").count(), 10);
          await page.locator("#swatch").selectOption({ label: "Laminate" });
          assert.match(await page.locator("#measure").innerText(), /Laminate .*0.36/);
          const start = await page.locator("#surface").screenshot();
          await page.locator("#light").focus();
          await page.keyboard.press("End");
          assert.equal(await page.locator("#light").inputValue(), "180");
          assert.ok(!start.equals(await page.locator("#surface").screenshot()));
          await check("Live proof");
          await use("#showCycles");
          await use("#seal");
          assert.ok(await page.locator("#seal").getAttribute("style"));
        }
        if (id === "objects")
          for (const i of [2, 3, 1]) {
            await use("#formats button:nth-child(" + i + ")");
            await check("Package " + i);
          }
        if (id === "review") {
          const notes = page.locator("#notes");
          const feedback = page.locator("#feedback");
          // Never use the system clipboard during QA.
          await page.evaluate(() => {
            Object.defineProperty(navigator, "clipboard", {
              value: {
                writeText: async (value: string) => {
                  const state = document.body.dataset;
                  state.copied = value;
                  if (state.deny) throw Error("Denied");
                  if (state.hold)
                    await new Promise<void>((resolve) =>
                      window.addEventListener("finishCopy", () => resolve(), { once: true }),
                    );
                },
              },
            });
          });
          await use("#copy");
          assert.ok(await notes.evaluate((n) => n === document.activeElement));
          assert.equal(await page.getAttribute("body", "data-copied"), null);
          const draft = "Video – warm light\nComics – deeper shelves";
          await notes.fill(draft);
          await use("#copy");
          assert.equal(await page.getAttribute("body", "data-copied"), draft);
          assert.equal(await feedback.textContent(), "Copied");
          await notes.fill("Second draft");
          assert.equal(await feedback.textContent(), "");
          await page.evaluate(() => {
            document.body.dataset.hold = "yes";
          });
          await use("#copy");
          await notes.fill("Final revision");
          await page.evaluate(() => {
            window.dispatchEvent(new Event("finishCopy"));
            document.body.dataset.deny = "yes";
          });
          await page.waitForFunction(
            () => !document.querySelector<HTMLButtonElement>("#copy")?.disabled,
          );
          assert.equal(await feedback.textContent(), "");
          await use("#copy");
          assert.equal(await feedback.textContent(), "Text selected. Use Copy.");
          assert.equal(
            await notes.evaluate((e: HTMLTextAreaElement) =>
              e.value.slice(e.selectionStart, e.selectionEnd),
            ),
            "Final revision",
          );
          await notes.fill("");
        }
        if (id === "floor") {
          for (const i of [1, 2, 3, 4]) {
            await use("#routes button:nth-child(" + i + ")");
            assert.equal(await page.locator("#wing").isVisible(), i === 4);
          }
          assert.equal(await page.locator("#boards svg").count(), 12);
        }
      }
      assert.deepEqual(errors, []);
      console.log(
        "Pass",
        width,
        height,
        touch ? "touch" : "mouse",
        "48 plates and 12 storyboard frames",
      );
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
