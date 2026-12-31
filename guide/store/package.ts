import { stage, base } from "./stage";
import { Storage } from "../../packages/core/storage";
import { digest } from "../../packages/core/state";
import type { Item } from "./stock";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import assert from "node:assert/strict";

// The approved 256-sample filtered bake belongs to this scene's geometry and UVs.
// Other scenes need their own bake. Pass a lighting stage ID or --original to override.
const approvedScene = "ee2565fe-eeae-4b10-b46c-088ba65ffe9e";
const filteredLighting = "4a40376d-f3c9-4c4d-84cf-0f9cc694553c";

async function bakedStore(id: string, original: Buffer) {
  const { path } = await stage(id);
  const shop = await readFile(join(path, "Shop.glb"));
  const manifest = (glb: Buffer) => JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
  assert.deepEqual(manifest(shop).nodes, manifest(original).nodes, "Different shop layout");
  const pixels = await readFile(join(path, "Diffuse.rgb"));
  const size = Math.sqrt(pixels.length / (3 * 4));
  assert.ok(size === 1024 || size === 2304, "Unexpected lighting stage size");
  assert.equal(pixels.length, size * size * 3 * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (!Number.isFinite(pixels.readFloatLE(offset))) throw Error("Invalid baked illumination");
  }
  // Encode [0,4] linear irradiance with sRGB precision in the shadows.
  // Blur less than the three-texel dilation around each chart.
  const rgb = Buffer.alloc(pixels.length / 4);
  for (let i = 0; i < rgb.length; i++) {
    const value = Math.min(1, Math.max(0, pixels.readFloatLE(i * 4) / 4));
    rgb[i] = Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  }
  const atlas = await sharp(rgb, { raw: { width: size, height: size, channels: 3 } })
    .blur(1.15)
    .png()
    .toBuffer();
  return { shop, atlas: atlas.toString("base64") };
}

async function pack() {
  const id = process.argv[2],
    { path } = await stage(id);
  const drive = new Storage(),
    root = await drive.dir(base);
  const press = await drive.dir([...base, "Press"]);
  const source = join(__dirname, "../../..");
  const text = (f: string) => readFile(join(source, "guide", f), "utf8");
  const { build } = await import("vite");
  const result = await build({
    root: source,
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      minify: "esbuild",
      lib: { entry: join(source, "guide/store/shop.ts"), formats: ["iife"], name: "Shop" },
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
  const lightingId = process.argv[3] ?? (id === approvedScene ? filteredLighting : undefined);
  const lighting = lightingId && lightingId !== "--original" ? await bakedStore(lightingId, shop) : undefined;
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
    shop: (lighting?.shop ?? shop).toString("base64"),
    storeLight: lighting?.atlas,
    items,
    prints,
    models,
    light,
    walls: JSON.parse((await local("Barriers.json")).toString()),
  }).replaceAll("<", "\\u003c");
  let style = (await text("motion/course.css")) + "\n" + (await text("store/shop.css"));
  let license = await readFile(join(source, "node_modules/three/LICENSE"), "utf8");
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
