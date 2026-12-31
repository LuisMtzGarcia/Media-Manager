import { stage, base } from "./stage";
import { Storage } from "../../packages/core/storage";
import { digest } from "../../packages/core/state";
import type { Item } from "./stock";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import assert from "node:assert/strict";

// The approved 256-sample filtered bake plus the accepted AO pass belongs to
// this scene's geometry and UVs. Other scenes need their own bake. Pass a
// lighting stage ID or --original to override; the pre-AO filtered stage was
// 4a40376d-f3c9-4c4d-84cf-0f9cc694553c.
const approvedScene = "ee2565fe-eeae-4b10-b46c-088ba65ffe9e";
const filteredLighting = "760f4504-5d17-4bda-8894-153ba14f8688";

function manifest(glb: Buffer) {
  return JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString()) as {
    nodes: { name?: string; mesh?: number; children?: number[]; translation?: number[] }[];
    meshes: { primitives: { attributes: Record<string, number> }[] }[];
    materials: { name?: string }[];
    buffers?: unknown[];
  };
}

// Stable comparison for glTF JSON: key order differs after packing and float32
// re-encoding moves transforms by a few ULPs.
function canonical(value: unknown): string {
  if (typeof value === "number") return String(Math.round(value * 1e4) / 1e4);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

// gltfpack -kn -km -kv -vpf -vtf keeps named nodes, materials, every source
// attribute (including TEXCOORD_1 for the bake UVs), float positions and float
// UVs. Quantized UVs add KHR_texture_transform, which changes raw hit.uv
// picking indices; quantized positions move node transforms and break
// positioning/picking assumptions in the store.
async function packShop(glb: Buffer) {
  const { pack } = require("gltfpack") as {
    pack(
      args: string[],
      fs: { read(path: string): Uint8Array; write(path: string, data: Uint8Array): void },
    ): Promise<string>;
  };
  let output: Buffer | undefined;
  const log = await pack(
    ["-i", "shop.glb", "-o", "packed.glb", "-kn", "-km", "-kv", "-vpf", "-vtf"],
    {
    read(path) {
      if (path === "shop.glb") return glb;
      throw Error("Unexpected gltfpack input " + path);
    },
    write(path, data) {
      if (path === "packed.glb") output = Buffer.from(data);
      else throw Error("Unexpected gltfpack output " + path);
    },
  });
  if (!output) throw Error("gltfpack produced no output");
  if (log.trim()) console.log("AH gltfpack", log.trim());
  const before = manifest(glb);
  const after = manifest(output);
  assert.equal(canonical(after.nodes), canonical(before.nodes), "Packed shop layout changed");
  assert.deepEqual(
    after.materials.map((material) => material.name),
    before.materials.map((material) => material.name),
    "Packed shop materials changed",
  );
  const attributes = (json: ReturnType<typeof manifest>) =>
    [...new Set(json.meshes.flatMap((mesh) => mesh.primitives.flatMap((p) => Object.keys(p.attributes))))].sort();
  assert.deepEqual(attributes(after), attributes(before), "Packed shop attributes changed");
  assert.equal(after.buffers?.every((buffer) => !(buffer as { uri?: string }).uri), true);
  return output;
}

async function bakedStore(id: string, original: Buffer) {
  const { path } = await stage(id);
  const shop = await readFile(join(path, "Shop.glb"));
  assert.equal(canonical(manifest(shop).nodes), canonical(manifest(original).nodes), "Different shop layout");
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
  // Smooth irradiance survives lossy WebP well: measured q92 is ~11% of the
  // PNG size with ~1.2 code-value mean error on the approved bake.
  const atlas = await sharp(rgb, { raw: { width: size, height: size, channels: 3 } })
    .blur(1.15)
    .webp({ quality: 92, effort: 6 })
    .toBuffer();
  // Optional linear AO atlas from the newer bake: one scalar per texel,
  // stored as lossy WebP (decoded to 8-bit by the browser). Older lighting
  // stages stay usable because the file is optional.
  let ao: string | undefined;
  let aoBytes = 0;
  try {
    const pixelsAO = await readFile(join(path, "AO.rgb"));
    assert.equal(pixelsAO.length, size * size * 3 * 4, "Unexpected AO stage size");
    const gray = Buffer.alloc(size * size);
    for (let i = 0; i < gray.length; i++) {
      const value = pixelsAO.readFloatLE(i * 12);
      if (!Number.isFinite(value)) throw Error("Invalid baked occlusion");
      gray[i] = Math.round(255 * Math.min(1, Math.max(0, value)));
    }
    const aoBuffer = await sharp(gray, { raw: { width: size, height: size, channels: 1 } })
      .blur(0.6)
      .webp({ quality: 92 })
      .toBuffer();
    aoBytes = aoBuffer.length;
    ao = aoBuffer.toString("base64");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { shop, atlas: atlas.toString("base64"), atlasBytes: atlas.length, ao, aoBytes };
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
  const shopRaw = lighting?.shop ?? shop;
  const shopPacked = await packShop(shopRaw);
  assert.equal(canonical(manifest(shopPacked).nodes), canonical(manifest(shop).nodes), "Packed shop layout changed");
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
  const shopBase64 = shopPacked.toString("base64");
  const data = JSON.stringify({
    shop: shopBase64,
    storeLight: lighting?.atlas,
    storeAO: lighting?.ao,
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
  const sum = (values: string[]) => values.reduce((total, value) => total + value.length, 0);
  console.log(
    "AH size",
    JSON.stringify({
      html: bytes.length,
      shopGlb: shopRaw.length,
      shopPacked: shopPacked.length,
      shopB64: shopBase64.length,
      storeLightWebp: lighting?.atlasBytes ?? 0,
      storeLightB64: lighting?.atlas?.length ?? 0,
      storeAOWebp: lighting?.aoBytes ?? 0,
      storeAOB64: lighting?.ao?.length ?? 0,
      printsB64: sum(prints),
      modelsB64: sum(models),
      lightMapsB64: sum(light),
      bundleJs: file.output[0].code.length,
      style: style.length,
    }),
  );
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
