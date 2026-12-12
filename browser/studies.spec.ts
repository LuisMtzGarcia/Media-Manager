import { test, expect } from "@playwright/test";
test("navigate every study and inspect titles", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  const click = async (s: string) =>
    info.project.name !== "desktop" ? page.locator(s).first().tap() : page.locator(s).first().click();
  const screenshot = async (s: string) =>
    page.screenshot({
      path: ".runtime/" + info.project.name + "-" + s + ".png",
      animations: "disabled",
    });
  await expect(page.locator("h1")).toHaveText("Signal Harbor");
  await screenshot("cinema");
  await page.mouse.move(500, 344);
  await page.mouse.down();
  await page.mouse.move(280, 344, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator("h1")).toHaveText("Under Glass");
  await click(".info .pill");
  await click("[data-save]");
  await expect(page.locator("#saved")).toContainText("1");
  await click(".close");
  for (const id of ["edit", "rack", "box", "walk", "scene", "objects", "systems"]) {
    await click("#menu");
    await click('a[href="#' + id + '"]');
    await expect(page.locator("main")).toHaveClass(id);
    if (["walk", "scene", "objects"].includes(id)) {
      await expect(page.locator("canvas")).toBeVisible();
      await expect(page.locator(".pad button").first()).toBeVisible();
      if (id === "scene") await click(".pad button:nth-child(2)");
      if (id === "walk") {
        await page.keyboard.down("w");
        await page.waitForTimeout(320);
        await page.keyboard.up("w");
      }
      if (id === "objects") {
        await page.mouse.move(340, 480);
        await page.mouse.down();
        await page.mouse.move(424, 515, { steps: 3 });
        await page.mouse.up();
        await click(".pad button:nth-child(3)");
        await expect(page.locator(".pad .pill")).toHaveText("Under Glass");
      }
      await page.waitForTimeout(600);
    } else if (id === "systems") {
      await click('[data-unit="1"]');
      await expect(page.locator("#metric")).toContainText("Redis");
    } else if (id === "rack") {
      await click('[data-detail="3"]');
      await expect(page.locator("h2")).toHaveText("Night Shift");
      await click(".close");
    } else {
      await click("[aria-label=Next]");
    }
    await screenshot(id);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
