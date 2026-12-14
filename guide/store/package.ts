import { stage, base } from "./stage";
import { Storage } from "../../packages/core/storage";
import { digest } from "../../packages/core/state";
import type { Item } from "./stock";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import assert from "node:assert/strict";
async function pack() {
  const id = process.argv[2],
    { path } = await stage(id);
  const drive = new Storage(),
    root = await drive.dir(base);
  const press = await drive.dir([...base, "Press"]);
  const text = (f: string) => readFile(join("guide", f), "utf8");
  const { build } = await import("vite");
  const result = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      minify: "esbuild",
      lib: { entry: "guide/store/shop.ts", formats: ["iife"], name: "Shop" },
    },
  });
  const file = Array.isArray(result) ? result[0] : result;
  if (!("output" in file)) throw Error("No bundle");
  const local = (name: string) => readFile(join(path, name));
  const items: Item[] = JSON.parse((await local("Prints.json")).toString());
  const facts: Record<string, string> = JSON.parse(await readFile(join(press, "Facts02.json"), "utf8"));
  const prints: string[] = [];
  for (const item of items) {
    assert.match(item.file, /^[a-z0-9-]+\.(?:jpe?g|webp|png)$/);
    const bytes = await readFile(join(press, item.file));
    assert.equal(digest(bytes), item.hash);
    item.details = facts[item.hash];
    prints.push(
      (
        await sharp(bytes)
          .resize({ height: 1440, withoutEnlargement: true })
          .webp({ quality: 91 })
          .toBuffer()
      ).toString("base64"),
    );
  }
  const shop = await local("Shop.glb");
  const models: string[] = [];
  for (const f of ["DVD", "Single", "Volume"]) models.push((await local(f + ".glb")).toString("base64"));
  const light = [];
  for (const f of ["Pile", "Tile"])
    light.push(
      (
        await sharp(await local(f + "Light.png"))
          .blur(3.4)
          .png()
          .toBuffer()
      ).toString("base64"),
    );
  const data = JSON.stringify({
    shop: shop.toString("base64"),
    items,
    prints,
    models,
    light,
    walls: JSON.parse((await local("Barriers.json")).toString()),
  }).replaceAll("<", "\\u003c");
  let style = (await text("motion/course.css")) + "\n" + (await text("store/shop.css"));
  let license = await readFile("node_modules/three/LICENSE", "utf8");
  for (const [k, font] of [
    ["anton", "Anton"],
    ["dmsans", "DM"],
  ]) {
    style +=
      "@font-face{font-family:" +
      font +
      ";src:url(data:font/ttf;base64," +
      (await readFile(join(root, k + ".ttf"))).toString("base64") +
      ")}";
    license += "\n" + (await readFile(join(root, k + "-OFL.txt"), "utf8"));
  }
  const panel = (await text("motion/course.html")).split('<dialog id="panel"')[1].split("<details>")[0];
  const page = (await text("store/shop.html"))
    .replace("/*STYLE*/", () => style)
    .replace("<!--CONTROL-->", () => panel.slice(panel.indexOf('<p id="how">')))
    .replace("LICENSE", () => license.replaceAll("&", "&amp;").replaceAll("<", "&lt;"))
    .replace('"PAYLOAD"', () => data)
    .replace("/*APP*/", () => file.output[0].code.replace(/<\\?\/script/gi, "<\\/script"));
  const bytes = Buffer.from(page);
  console.log(
    await drive.publish(base, "After Hours - Aisles " + digest(bytes).slice(0, 8) + ".html", bytes),
    digest(bytes),
    bytes.length,
  );
}
pack().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
