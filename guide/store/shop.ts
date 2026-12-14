import { ambience } from "./sound";
import { street } from "./outside";
import * as T from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { Rig, type Barrier, eyeHeight } from "../motion/core";
import { picker } from "./picking";
import { drive, ui } from "../motion/drive";
import type { Item } from "./stock";
import { spinner } from "./spinner";
import { inspection } from "./inspection";
// Catch the overhead tubes in the clear sleeve, using the actual aisle spacing.
// The narrow weld around the insert should disappear at a distance.
const vinyl = `
 vec2 paper=clamp((fract(vMapUv*6.)-.012)/.976,0.,1.);
 vec2 edge=min(paper,1.-paper)*vec2(.131,.180);
 float border=min(edge.x,edge.y);
 vec3 worldN=inverseTransformDirection(normal,viewMatrix);
 vec3 sight=normalize(cameraPosition-aisle);
 float grazing=pow(1.-max(dot(sight,worldN),0.),3.);
 vec3 reflected=reflect(-sight,worldN);
 vec2 ceilHit=aisle.xz+reflected.xz*(3.07-aisle.y)/max(.12,reflected.y);
 vec2 tube=abs(fract((ceilHit-vec2(0.,1.55))/spacing+.5)-.5)*spacing;
 float blurred=length(max(tube-vec2(.52,.115),0.));
 float gloss=exp(-4.2*blurred)*smoothstep(.18,.65,reflected.y);
 float seam=(1.-smoothstep(.0002,.00086,border))*(1.-smoothstep(.001,.004,fwidth(border)));
 outgoingLight*=.71+.29*smoothstep(0.,.019,edge.y);
 outgoingLight+=vec3(.91,.94,1.)*(.006+.067*grazing+.061*gloss+.093*seam);
`;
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
    // The walking rig keeps 26 cm clearance. Spend more of the depth buffer
    // on the far shelves without changing the handheld inspection camera.
    camera = new T.PerspectiveCamera(60, 1, 0.1, 171);
  scene.background = new T.Color(0x393554);
  scene.fog = new T.FogExp2(0x433959, 0.013);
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
    if (!/^(Arcade|Curb|Row|Parked|Passing|Towers[012])_/.test(o.name)) meshes.push(o);
    const mat = o.material as T.MeshStandardMaterial;
    if (["Sleeve", "VideoLabels", "Covers"].includes(mat.name)) {
      // The printed inserts sit as little as 0.07 mm above their backing.
      // Bias only the print, keeping the frame and foreground depth-tested.
      mat.polygonOffset = true;
      mat.polygonOffsetUnits = -2;
    }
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
      const finish =
        mat.name === "Sleeve"
          ? vinyl
          : mat.name === "DVDshell"
            ? "outgoingLight += vec3(.064,.071,.086)*pow(1.-abs(dot(normal,normalize(vViewPosition))),2.);"
            : "";
      mat.customProgramCacheKey = () => finish;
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
 float zone=mix(.52,1.09,pow(pool,.77))*mix(.54,1.,foot)*mix(.68,1.,smoothstep(.0,.85,wall));
 zone+=.25*exp(-3.*abs(aisle.z+5.578))*(1.-books);
 if(aisle.y>3.07) {
   vec2 distanceFromStrip=max(abs(delta)-vec2(.57,.19),vec2(0.));
   zone=.43+.48*pool;
   outgoingLight+=vec3(.58,.35,.15)*exp(-length(distanceFromStrip)*6.);
 }
 float shelves=1.-smoothstep(2.54,2.74,abs(aisle.z));
 float contact=exp(-5.4*max(0.,abs(abs(aisle.x)-1.45)-.218));
 zone*=1.-.62*(1.-smoothstep(.02,.19,aisle.y))*shelves*contact;
 float lip=abs(fract((aisle.y-.16)/.219)-.5);
 float band=smoothstep(.41,.5,lip)*shelves*(1.-smoothstep(1.36,1.52,aisle.y))*contact;
 zone*=1.-.25*band;
 vec3 interior=outgoingLight*zone*mix(vec3(.98,.98,1.12),vec3(1.23,.87,.62),books);
 float dusk=smoothstep(2.1,6.,aisle.z);
 float slats=pow(.5+.5*cos((aisle.x-4.)*4.18879),.24);
 float lamp=exp(-2.*abs(aisle.z-5.32)-.76*abs(aisle.y-1.85));
 vec3 neon=mix(vec3(1.,.08,.025),vec3(.03,.61,1.),books);
 float wash=lamp*exp(-.62*abs(abs(aisle.x-4.)-2.5));
 float nearShelf=exp(-3.9*abs(abs(aisle.x)-1.256))*(1.-smoothstep(2.44,2.75,abs(aisle.z)));
 interior+=outgoingLight*nearShelf*vec3(.28,.205,.106);
 outgoingLight=interior*mix(vec3(1.),vec3(.57,.78,1.08),dusk)+vec3(.015,.039,.106)*dusk*slats+neon*wash*.195;
 ${finish}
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
  const faceWindows = () => {
    rig.release();
    rig.yaw = rig.targetYaw = -Math.PI;
    rig.pitch = rig.targetPitch = 0.025;
  };
  ui("streetView").onclick = () => {
    ui<HTMLDialogElement>("panel").close();
    faceWindows();
  };
  window.addEventListener("keydown", (e) => {
    if (
      e.code === "KeyV" &&
      !e.repeat &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !document.querySelector("dialog[open]")
    )
      faceWindows();
  });
  const ray = new T.Raycaster();
  const pick = picker(meshes);
  const pointer = new T.Vector2();
  ray.far = 2.45;
  let selected = -1;
  let cached = "";
  let ready = false;
  const target = (x?: number, y?: number) => {
    const pose = [rig.x, rig.z, rig.pitch, rig.yaw].join("/");
    if (x === undefined && cached === pose) return ready;
    cached = x === undefined ? pose : "";
    ray.setFromCamera(
      pointer.set(
        x === undefined ? 0 : (2 * x) / canvas.clientWidth - 1,
        y === undefined ? 0 : 1 - (2 * y) / canvas.clientHeight,
      ),
      camera,
    );
    const hit = pick(ray);
    ready = false;
    const surface = (hit?.object as T.Mesh<T.BufferGeometry, T.MeshStandardMaterial> | undefined)
      ?.material.name;
    if (hit?.uv && (surface === "Covers" || surface === "Sleeve" || surface === "VideoLabels")) {
      if (surface === "VideoLabels") {
        selected = Math.min(11, Math.floor(hit.uv.y * 12));
        ready = true;
        return true;
      }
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
  const night = street(scene, world, camera, renderer, rig);
  // Exercise the two offscreen passes and glass shaders before accepting
  // movement. drive() sizes the canvas and restores the entrance view.
  faceWindows();
  camera.position.set(rig.x, eyeHeight, rig.z);
  camera.rotation.set(rig.pitch, rig.yaw, 0, "YXZ");
  night.capture();
  renderer.render(scene, camera);
  rig.reset();
  const audio = ambience(rig, () => night.car);
  const advance = spinner(world, rig, audio.rack);
  drive(
    renderer,
    camera,
    scene,
    rig,
    target,
    () => {
      audio.handle(selected < 12, true);
      hand.open(selected);
    },
    () => {
      audio.handle(selected < 12, false);
      hand.close();
    },
    (dt) => {
      const turned = advance(dt);
      if (turned) cached = "";
      const active = night.advance(dt);
      audio.step();
      return active || turned;
    },
    night.capture,
  );
  document.body.dataset.loaded = "yes";
}
shop().catch((e) => {
  ui("tip").textContent =
    "Could not open the store. Try a WebGL 2 browser with hardware acceleration enabled.";
  console.error(e);
});
