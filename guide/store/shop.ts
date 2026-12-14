import * as T from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { Rig, type Barrier } from "../motion/core";
import { drive, ui } from "../motion/drive";
import type { Item } from "./stock";
import { spinner } from "./spinner";
import { inspection } from "./inspection";
function data() {
  const script = ui("data");
  const obj = JSON.parse(script.textContent ?? "") as {
    items: Item[];
    shop: string;
    models: string[];
    prints: string[];
    light: string[];
    walls: Barrier[];
  };
  script.remove();
  return obj;
}
async function model(b64: string) {
  const raw = atob(b64),
    bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return (await new GLTFLoader().parseAsync(bytes.buffer, "")).scene;
}

async function shop() {
  const payload = data();
  const canvas = ui<HTMLCanvasElement>("view");
  const renderer = new T.WebGLRenderer({ canvas, antialias: true });
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(60, 1, 0.025, 40);
  scene.background = new T.Color(0x131b32);
  scene.fog = new T.FogExp2(0x756054, 0.018);
  const world = await model(payload.shop);
  payload.shop = "";
  const maps = await Promise.all(
    payload.light.map(async (img) => {
      const light = await new T.TextureLoader().loadAsync("data:image/png;base64," + img);
      light.colorSpace = T.SRGBColorSpace;
      light.channel = 1;
      return light;
    }),
  );
  const meshes: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>[] = [];
  world.traverse((o) => {
    if (!(o instanceof T.Mesh)) return;
    meshes.push(o);
    const mat = o.material as T.MeshStandardMaterial;
    if (mat.map) mat.map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    if (mat.name === "Pile" || mat.name === "Tile") {
      const p = o.geometry.attributes.position;
      const uv = [];
      for (let i = 0; i < p.count; i++)
        uv.push((p.getX(i) + (mat.name === "Tile" ? -4 : 4)) / 8, 0.5 - p.getZ(i) / 12);
      o.geometry.setAttribute("uv1", new T.Float32BufferAttribute(uv, 2));
      mat.aoMap = maps[mat.name === "Tile" ? 1 : 0];
      mat.aoMapIntensity = 0.95;
    }
    // Soft falloff from the shop's ceiling strips and warm spill in the paper department.
    if (!mat.emissiveIntensity || mat.emissive.getHex() === 0) {
      mat.onBeforeCompile = (s) => {
        s.vertexShader =
          "varying vec3 aisle;\n" +
          s.vertexShader.replace(
            "#include <worldpos_vertex>",
            "#include <worldpos_vertex>\n aisle=(modelMatrix*vec4(transformed,1.)).xyz;",
          );
        s.fragmentShader =
          "varying vec3 aisle;\n" +
          s.fragmentShader.replace(
            "#include <opaque_fragment>",
            `
 float books=smoothstep(3.1,5.,aisle.x);
 vec2 spacing=vec2(2.82,3.1);
 vec2 at=vec2(aisle.x-books*8.,aisle.z-1.55);
 vec2 delta=(fract(at/spacing+.5)-.5)*spacing;
 float pool=exp(-dot(delta,delta)*.62);
 float wall=min(6.-abs(aisle.z),min(aisle.x+4.,12.-aisle.x));
 float foot=smoothstep(-.12,.62,aisle.y);
 float zone=mix(.74,1.14,pool)*mix(.72,1.,foot)*mix(.86,1.,smoothstep(.0,.6,wall));
 if(aisle.y>3.07) zone=.86+.19*pool;
 outgoingLight*=zone*mix(vec3(1.04,.99,.96),vec3(1.19,.93,.72),books);
 #include <opaque_fragment>`,
          );
      };
    }
  });
  scene.add(world);
  scene.add(new T.HemisphereLight(0xfff5e6, 0xf9e2de, 2.03));
  for (const [x, z] of [
    [3, 1],
    [-3, -1],
    [-1, 3],
    [1, -3],
  ]) {
    const lamp = new T.DirectionalLight(0xfff5ea, 0.71);
    lamp.position.set(x, 3, z);
    scene.add(lamp);
  }
  const rig = new Rig(undefined, payload.walls);
  const ray = new T.Raycaster();
  ray.far = 2.45;
  let selected = -1;
  let cached = "";
  let ready = false;
  const target = (x?: number, y?: number) => {
    const pose = [rig.x, rig.z, rig.pitch, rig.yaw].join("/");
    if (x === undefined && cached === pose) return ready;
    cached = x === undefined ? pose : "";
    ray.setFromCamera(
      new T.Vector2(
        x === undefined ? 0 : (2 * x) / canvas.clientWidth - 1,
        y === undefined ? 0 : 1 - (2 * y) / canvas.clientHeight,
      ),
      camera,
    );
    const hit = ray.intersectObjects(meshes, false)[0];
    ready = false;
    if (
      hit?.uv &&
      (hit.object as T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>).material.name === "Covers"
    ) {
      const i = Math.floor(hit.uv.x * 6) + 6 * Math.floor(hit.uv.y * 6);
      if (i >= 0 && i < 36) {
        selected = i;
        ready = true;
      }
    }
    return ready;
  };
  const hand = inspection(
    payload.items,
    payload.prints,
    payload.models.map((m) => () => model(m)),
  );
  const advance = spinner(world, rig);
  drive(
    renderer,
    camera,
    scene,
    rig,
    target,
    () => hand.open(selected),
    hand.close,
    (dt) => {
      if (!advance(dt)) return false;
      cached = "";
      return true;
    },
  );
  document.body.dataset.loaded = "yes";
}
shop().catch((e) => {
  ui("tip").textContent =
    "Could not open the store. Try a WebGL 2 browser with hardware acceleration enabled.";
  console.error(e);
});
