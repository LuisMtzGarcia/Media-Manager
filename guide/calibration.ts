import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import sharp from "sharp";
import { chromium } from "@playwright/test";
import { Storage, capacity, fileHash } from "../packages/core/storage";

const run = promisify(execFile);
const validator: {
  validateBytes(
    data: Uint8Array,
  ): Promise<{ issues: { numErrors: number; numWarnings: number; messages: unknown[] } }>;
} = require("gltf-validator");
const tests = [
  ["Carpet", "182D74", 0.9, 0],
  ["Laminate", "FFCA39", 0.36, 0],
  ["Poster", "C03827", 0.65, 0],
  ["VCT", "D6CDBB", 0.58, 0],
  ["Box board", "BC9772", 0.82, 0],
  ["Wire coat", "282D34", 0.38, 0],
  ["Alloy", "BAC2CE", 0.32, 1],
  ["Silver foil", "DFE6EE", 0.19, 1],
  ["Printed stock", "F7E6C5", 0.73, 0],
  ["CRT housing", "978D77", 0.47, 0],
] as const;
const ktx = resolve(".tools/ktx-4.4.2/bin/ktx.exe");
const blender = resolve(".tools/blender-5.2.5-windows-x64/blender.exe");
const root = ["Design", "After Hours", "Calibration"];
const storage = new Storage();

async function probe(path: string) {
  const glb = await readFile(join(path, "Calibration.glb"));
  const file = await readFile(join(path, "Chart.ktx2"));
  const report = await validator.validateBytes(glb);
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
  assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  assert.equal(glb.readUInt32LE(8), glb.length);
  const gltf = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
  assert.equal(gltf.buffers.length, 1);
  assert.equal(gltf.buffers[0].uri, undefined);
  assert.equal(gltf.nodes.length, tests.length);
  assert.equal(gltf.materials.length, tests.length);
  const proof = await sharp(join(path, "Proof.png")).metadata();
  assert.equal(proof.width, 1600);
  assert.equal(proof.height, 900);
  assert.ok((await stat(join(path, "Calibration.blend"))).size > 100000);
  await run(ktx, ["validate", join(path, "Chart.ktx2")], { windowsHide: true });
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-swiftshader", "--disk-cache-size=1", "--disable-gpu-shader-disk-cache"],
  });
  try {
    const page = await browser.newPage();
    const files = new Map<string, Buffer>();
    for (const f of [
      "build/three.module.js",
      "build/three.core.js",
      "examples/jsm/loaders/GLTFLoader.js",
      "examples/jsm/loaders/KTX2Loader.js",
      "examples/jsm/utils/WorkerPool.js",
      "examples/jsm/libs/ktx-parse.module.js",
      "examples/jsm/libs/zstddec.module.js",
      "examples/jsm/math/ColorSpaces.js",
      "examples/jsm/utils/BufferGeometryUtils.js",
      "examples/jsm/libs/basis/basis_transcoder.js",
      "examples/jsm/libs/basis/basis_transcoder.wasm",
    ]) {
      files.set("/" + f, await readFile(join("node_modules/three", f)));
    }
    files.set("/test.glb", glb);
    files.set("/chart.ktx2", file);
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://calibration.invalid") return route.abort();
      if (url.pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<script type="importmap">{"imports":{"three":"/build/three.module.js"}}</script>',
        });
      const body = files.get(url.pathname);
      if (!body) return route.abort();
      return route.fulfill({
        contentType: url.pathname.endsWith(".js")
          ? "text/javascript"
          : url.pathname.endsWith(".wasm")
            ? "application/wasm"
            : "application/octet-stream",
        body,
      });
    });
    page.on("pageerror", (e) => console.error(e.message));
    await page.goto("https://calibration.invalid/");
    // Native module imports run inside an intercepted page. No listener or network access.
    const results = (await page.evaluate(`(async()=>{
    const T=await import('three'),{GLTFLoader}=await import('/examples/jsm/loaders/GLTFLoader.js'),{KTX2Loader}=await import('/examples/jsm/loaders/KTX2Loader.js');
    const renderer=new T.WebGLRenderer({antialias:false});
    const loader=new KTX2Loader().setTranscoderPath('/examples/jsm/libs/basis/').detectSupport(renderer);
    const scene=(await new GLTFLoader().loadAsync('/test.glb')).scene;
    const texture=await loader.loadAsync('/chart.ktx2');
    const solids=scene.children.map(o=>{const b=new T.Box3().setFromObject(o),m=o.material;
      return [o.name,m.name,m.color.getHexString(),m.roughness,m.metalness,b.getCenter(new T.Vector3()).toArray(),b.getSize(new T.Vector3()).toArray(),!!o.geometry.attributes.uv,!!o.geometry.attributes.normal]
    });
    const info=[texture.image.width,texture.image.height,texture.mipmaps.length,texture.colorSpace];
    const chart=new T.Mesh(new T.PlaneGeometry(2,2),new T.MeshBasicMaterial({map:texture}));
    const view=new T.OrthographicCamera(-1,1,1,-1,.1,5);view.position.z=1;
    renderer.setSize(128,128);renderer.render(chart,view);
    const gl=renderer.getContext(),colors=[];
    for(const x of [16,48,80,112]){const p=new Uint8Array(4);gl.readPixels(x,64,1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);colors.push([...p])}
    const error=gl.getError();loader.dispose();texture.dispose();renderer.dispose();return {solids,info,colors,error};
  })()`)) as {
      solids: [string, string, string, number, number, number[], number[], boolean, boolean][];
      info: unknown[];
      colors: number[][];
      error: number;
    };
    assert.deepEqual(results.info, [128, 128, 8, "srgb"]);
    assert.equal(results.error, 0);
    assert.equal(results.solids.length, tests.length);
    for (const [i, [label, hex, roughness, metal]] of tests.entries()) {
      const row = results.solids.find((r) => r[0] === "Test_" + i);
      assert.ok(row, label);
      const [, mat, color, r, m, center, size, uv, normals] = row;
      assert.equal(mat, label);
      assert.equal(color.toUpperCase(), hex);
      assert.ok(Math.abs(r - roughness) < 0.001 && Math.abs(m - metal) < 0.001, label);
      assert.ok(uv && normals);
      const target = [((i % 5) - 2) * 0.198, 0.056, -0.135 + Math.floor(i / 5) * 0.232];
      for (let j = 0; j < 3; j++) {
        assert.ok(Math.abs(size[j] - 0.112) < 0.0001, label + " scale");
        assert.ok(Math.abs(center[j] - target[j]) < 0.0001, label + " orientation");
      }
    }
    for (const [i, rgb] of results.colors.entries()) {
      const expected = Buffer.from(tests[i][1], "hex");
      for (let j = 0; j < 3; j++)
        assert.ok(Math.abs(rgb[j] - expected[j]) <= 10, JSON.stringify(results.colors));
    }
    console.log(
      "GLB and KTX2 validated. Three.js verified ten metric meshes, UVs, normals, color, PBR, Y-up, eight mips and four sRGB samples.",
    );
  } finally {
    await browser.close();
  }
}
async function main() {
  const replay = process.argv[2];
  if (replay) assert.match(replay, /^[a-f0-9-]{36}$/);
  const id = replay ?? randomUUID();
  const path = await storage.dir([...root, id], !replay);
  console.log("Stage", path);
  if (!replay) {
    capacity((await storage.verify()).free, 150 * 1024 * 1024);
    const tmp = await storage.dir([...root, id, "Temp"], true);
    const env = { ...process.env, TEMP: tmp, TMP: tmp, AH_STAGE: path, AH_TESTS: JSON.stringify(tests) };
    const { stdout } = await run(
      blender,
      [
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "2",
        "--python",
        resolve("guide/calibration.py"),
      ],
      { windowsHide: true, env, timeout: 180000, maxBuffer: 4 * 1024 ** 2 },
    );
    console.log(
      stdout
        .split("\n")
        .filter((s) => s.includes("Saved:") || s.includes("Finished glTF"))
        .slice(-2),
    );
    await storage.dir([...root, id]);
    const pixels = Buffer.alloc(128 * 128 * 3);
    for (let i = 0; i < 128; i++) {
      const color = Buffer.from(tests[Math.floor(i / 32)][1], "hex");
      for (let j = 0; j < 128; j++) color.copy(pixels, (i + j * 128) * 3);
    }
    const chart = await storage.publish(
      [...root, id],
      "Chart.png",
      await sharp(pixels, { raw: { width: 128, height: 128, channels: 3 } })
        .png()
        .toBuffer(),
    );
    await run(
      ktx,
      [
        "create",
        "--format",
        "R8G8B8A8_SRGB",
        "--generate-mipmap",
        "--encode",
        "uastc",
        "--zstd",
        "8",
        chart,
        join(path, "Chart.ktx2"),
      ],
      { windowsHide: true, env, timeout: 30000 },
    );
  }
  await probe(path);
  console.log("Proof", await fileHash(join(path, "Proof.png")));
}
main().catch((e) => {
  console.error(e.message, e.stdout?.slice(-1300), e.stderr?.slice(-420));
  process.exitCode = 1;
});
