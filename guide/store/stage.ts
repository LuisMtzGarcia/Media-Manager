import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import assert from "node:assert/strict";

import { Storage, capacity } from "../../packages/core/storage";
import sharp from "sharp";
import { keys, type Item } from "./stock";
import { digest } from "../../packages/core/state";
import { textures, videoLabels } from "./surfaces";

const storage = new Storage();
export const base = ["Design", "After Hours"];
const run = promisify(execFile);
export async function stage(id: string) {
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  const parts = [...base, "Aisles", id];
  const path = await storage.dir(parts);
  return { parts, path, save: (file: string, data: Buffer) => storage.publish(parts, file, data) };
}
async function prepare() {
  const id = randomUUID();

  capacity((await storage.verify()).free, 500 * 1024 * 1024);
  await storage.dir([...base, "Aisles", id], true);
  const { save } = await stage(id);
  console.log("Stage", id);
  await textures(save);
  const press = await storage.dir([...base, "Press"]);
  const pages: Item[] = [],
    batch: sharp.OverlayOptions[] = [];
  for (const [index, key] of keys.entries()) {
    const item: Item = JSON.parse(await readFile(join(press, key + ".json"), "utf8"));
    assert.ok([key + ".jpg", key + ".png", key + ".jpeg", key + ".webp"].includes(item.file));
    assert.equal(item.kind, key.split("-")[0]);
    const host = {
      comic: "imagecomics.com",
      video: "www.sonypictures.com",
      manga: "www.simonandschuster.com",
    }[item.kind];
    assert.equal(new URL(item.page).origin, "https://" + host);
    assert.equal(
      new URL(item.src).origin,
      "https://" + (item.kind === "manga" ? "d28hgpri8am2if.cloudfront.net" : host),
    );
    const raw = await readFile(join(press, item.file));
    const meta = await sharp(raw).metadata();
    assert.equal(meta.width, item.w);
    assert.equal(meta.height, item.h);
    assert.ok(item.w >= 460 && item.h >= 700);
    item.hash = digest(raw);
    item.title = item.title.split(" | ")[0].replace("™", "");
    pages.push(item);
    batch.push({
      input: await sharp(raw)
        .resize(320, 480, { fit: "contain", background: "#12111b" })
        .jpeg({ quality: 95 })
        .toBuffer(),
      left: (index % 6) * 320,
      top: Math.floor(index / 6) * 480,
    });
  }
  assert.equal(new Set(pages.map((p) => p.hash)).size, 36);
  await videoLabels(
    save,
    pages.slice(0, 12).map((item) => item.title),
  );
  await save("Prints.json", Buffer.from(JSON.stringify(pages, null, 2)));
  const atlas = await sharp({ create: { width: 1920, height: 2880, channels: 3, background: "black" } })
    .composite(batch)
    .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
    .toBuffer();
  await save("Covers.jpg", atlas);
  await save("Ink.jpg", await sharp(atlas).resize(840).jpeg({ quality: 94 }).toBuffer());
  return id;
}
async function model(id: string, source?: string) {
  const { path, parts } = await stage(id);
  const tmp = await storage.dir([...parts, "Temp"], true);
  const env = { ...process.env, AH_STAGE: path, TEMP: tmp, TMP: tmp };
  const { stdout } = await run(
    resolve(".tools/blender-5.2.5-windows-x64/blender.exe"),
    [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      ...(source ? [join(source, "AfterHours.blend")] : []),
      "--python-exit-code",
      "2",
      "--python",
      join(__dirname, "../../../guide/store", source ? "bake-store.py" : "build.py"),
    ],
    { windowsHide: true, env, timeout: source ? 45 * 60 * 1000 : 360000, maxBuffer: 8 * 1024 ** 2 },
  );
  console.log(
    stdout
      .split("\n")
      .filter((s) => s.startsWith("AH "))
      .join("\n"),
  );
  if (!source) await inspect(id);
}

// stage.js bake-store <original stage>, then package.js <original stage> <lighting stage>.
async function bakeStore(sourceId: string) {
  const source = await stage(sourceId);
  capacity((await storage.verify()).free, 500 * 1024 ** 2);
  const id = randomUUID();
  await storage.dir([...base, "Aisles", id], true);
  console.log("Lighting stage", id);
  await model(id, source.path);
  const { path } = await stage(id);
  const validator = require("gltf-validator");
  const result = await validator.validateBytes(await readFile(join(path, "Shop.glb")));
  assert.equal(result.issues.numErrors + result.issues.numWarnings, 0);
  assert.equal((await stat(join(path, "Diffuse.rgb"))).size, 2304 * 2304 * 3 * 4);
  assert.equal((await stat(join(path, "Raw.rgb"))).size, 2304 * 2304 * 3 * 4);
  const ao = await stat(join(path, "AO.rgb")).catch(() => undefined);
  if (ao) assert.equal(ao.size, 2304 * 2304 * 3 * 4);
}
async function inspect(id: string) {
  const { path } = await stage(id);
  const validator = require("gltf-validator");
  for (const file of ["Shop", "DVD", "Single", "Volume"]) {
    const glb = await readFile(join(path, file + ".glb"));
    const info = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
    const report = await validator.validateBytes(glb);
    const { numErrors, numWarnings, messages } = report.issues;
    console.log(
      file,
      glb.length,
      "bytes",
      info.nodes.length,
      "nodes",
      numErrors,
      "errors",
      numWarnings,
      "warnings",
    );
    assert.equal(numErrors + numWarnings, 0, JSON.stringify(messages.slice(0, 4)));
    assert.ok(info.buffers.every((b: { uri?: string }) => !b.uri));
    if (file === "Shop") {
      assert.ok(info.images?.length >= 6);
      if (info.materials.some((m: { name: string }) => m.name === "Sleeve")) {
        for (const [bay, count] of Object.entries({ Gondolas: 720, Sidewall: 480, Arrivals: 320 })) {
          for (const [part, quads] of [
            ["Sleeve", 1],
            ["VideoLabels", 2],
          ] as const) {
            const name = bay + "_" + part;
            const node = info.nodes.find((n: { name: string }) => n.name === name);
            assert.ok(node, name);
            const primitive = info.meshes[node.mesh].primitives[0];
            assert.equal(info.accessors[primitive.indices].count, count * quads * 6, name);
          }
        }
      }
      const rotor = info.nodes.find((n: { name: string }) => n.name === "ComicRotor");
      if (rotor) {
        const names = rotor.children.map((i: number) => info.nodes[i].name).sort();
        assert.deepEqual(names, [
          "Pockets_Covers",
          "Pockets_Graphite",
          "Pockets_Ivory",
          "Pockets_Porcelain",
        ]);
        const print = info.nodes.find((n: { name: string }) => n.name === "Pockets_Covers");
        const quads = info.meshes[print.mesh].primitives[0].indices;
        assert.equal(info.accessors[quads].count, 4 * 8 * 6);
      }
      for (const key of ["Pile", "Tile"]) {
        const light = await sharp(join(path, key + "Light.png")).metadata();
        assert.equal(light.width, 384);
        assert.equal(light.height, 576);
      }
      const rooms = ["Comics", "Video"];
      // Older review stages predate the street and remain inspectable.
      if (info.nodes.some((n: { name: string }) => n.name.startsWith("Passing_"))) {
        rooms.push("Street");
        for (const name of ["Window", "RainRoad", "StreetInk"])
          assert.ok(
            info.materials.some((m: { name: string }) => m.name === name),
            name,
          );
      }
      for (const room of rooms) {
        const render = await sharp(join(path, room + ".png")).metadata();
        assert.equal(render.width, 1280);
        assert.equal(render.height, 720);
      }
    } else {
      // All points use the object origin, Y up in the exported model.
      const samples: number[][] = [];
      for (const node of info.nodes) {
        assert.ok(!node.matrix && !node.scale && !node.rotation && !node.translation);
        for (const prim of info.meshes[node.mesh].primitives) {
          const a = info.accessors[prim.attributes.POSITION];
          samples.push(a.min, a.max);
        }
      }
      const dims =
        file === "DVD" ? [135, 190, 14] : file === "Volume" ? [127, 190.5, 18] : [168.3, 260.4, 2];
      const mm = dims.map((expected, index) => {
        const axis = samples.map((pos) => pos[index]);
        const actual = (Math.max(...axis) - Math.min(...axis)) * 1000;
        assert.ok(Math.abs(actual - expected) < 0.6, file + " " + index + " " + actual);
        return actual.toFixed(2);
      });
      console.log(file, "mm", mm);
      for (const surface of ["Print", "Reverse"])
        assert.ok(info.materials.some((m: { name: string }) => m.name === surface));
    }
    assert.ok((info.images ?? []).every((i: { uri?: string }) => !i.uri));
  }
  assert.ok((await stat(join(path, "AfterHours.blend"))).size > 100000);
}
async function main() {
  const [action, id] = process.argv.slice(2);
  if (action === "ink") await prepare();
  else if (action === "inspect") await inspect(id);
  else if (action === "model") await model(id ?? (await prepare()));
  else if (action === "bake-store") await bakeStore(id);
  else throw Error("Choose ink, model, bake-store or inspect");
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message, e.stdout?.slice(-1500), e.stderr?.slice(-500));
    process.exitCode = 1;
  });
