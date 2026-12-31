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
// Baked occlusion: non-print receivers sample the optional AO atlas through
// the same packed bake UVs as the irradiance atlas.
function storeLighting(material: string, ao: boolean) {
  const print = ["Sleeve", "Covers", "Signs"].includes(material);
  // Retain some fill on small details and the ceiling above the light panels.
  const weight = print ? ".68" : material === "Acoustic" ? ".72" : ".92";
  return `
 vec3 incident = texture2D(storeAtlas, atlasUv).rgb * 4.0;
 float level = dot(incident, vec3(.2126, .7152, .0722));
 // Compress the brightest pools and keep the lower shelves readable.
 vec3 response = ${print ? "incident * 1.35 / (.75 + level)" : "incident * .74 / (1. + .27 * level)"};
 ${ao ? "response *= mix(1., texture2D(storeAO, atlasUv).r, .82);" : ""}
 vec3 lit = diffuseColor.rgb * response + totalSpecular;
 // Unused back faces have zero U. Each packed island has a four-pixel gutter.
 float mask = step(.001, atlasUv.x);
 outgoingLight = mix(outgoingLight, lit, bakeMix * mask * ${weight});
 `;
}

// Surface aging works in world space so merged batches keep continuous wear.
// Prints keep their clean cover art; fixtures, floor and trim get rougher
// patches, lower grime and scuffed edges without adding textures.
type Finish = { rough: number; grime: number; edge: number; scale: number };
const aged: Record<string, Finish> = {
  Cobalt: { rough: 0.15, grime: 0.11, edge: 0.34, scale: 2.2 },
  Ruby: { rough: 0.15, grime: 0.1, edge: 0.32, scale: 2.4 },
  Honey: { rough: 0.13, grime: 0.08, edge: 0.3, scale: 2.6 },
  Ink: { rough: 0.08, grime: 0.12, edge: 0.18, scale: 2.8 },
  Lip: { rough: 0.12, grime: 0.1, edge: 0.26, scale: 2.4 },
  Graphite: { rough: 0.12, grime: 0.08, edge: 0.16, scale: 2.5 },
  Plaster: { rough: 0.11, grime: 0.22, edge: 0, scale: 1.6 },
  Pile: { rough: 0.12, grime: 0.1, edge: 0, scale: 0.9 },
  Tile: { rough: 0.14, grime: 0.14, edge: 0, scale: 1.3 },
  Oak: { rough: 0.11, grime: 0.12, edge: 0.22, scale: 1.8 },
  Board: { rough: 0.1, grime: 0.13, edge: 0.16, scale: 2 },
  Jacket: { rough: 0.09, grime: 0.1, edge: 0, scale: 2.5 },
  Acoustic: { rough: 0.08, grime: 0.14, edge: 0, scale: 1.7 },
  Bone: { rough: 0.09, grime: 0.1, edge: 0.14, scale: 2 },
  Ivory: { rough: 0.07, grime: 0.07, edge: 0, scale: 2.2 },
  Porcelain: { rough: 0.06, grime: 0.05, edge: 0, scale: 2.4 },
};
const ageFunctions = `
float ahHash(vec3 p){ p=fract(p*vec3(.1031,.1030,.0973)); p+=dot(p,p.yzx+33.33); return fract((p.x+p.y)*p.z); }
float ahNoise(vec3 p){ vec3 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(mix(ahHash(i),ahHash(i+vec3(1.,0.,0.)),f.x),mix(ahHash(i+vec3(0.,1.,0.)),ahHash(i+vec3(1.,1.,0.)),f.x),f.y),
    mix(mix(ahHash(i+vec3(0.,0.,1.)),ahHash(i+vec3(1.,0.,1.)),f.x),mix(ahHash(i+vec3(0.,1.,1.)),ahHash(i+vec3(1.,1.,1.)),f.x),f.y),f.z); }
float ahFbm(vec3 p){ return ahNoise(p)*.58+ahNoise(p*2.07+vec3(7.1,3.3,1.7))*.27+ahNoise(p*4.11+vec3(1.3,9.2,4.4))*.15; }
`;
function surfaceAge(material: string) {
  const f = aged[material];
  if (!f) return { color: "", rough: "", edge: "", fns: "" };
  const seed = ((material.charCodeAt(0) * 1.37 + material.length * 3.11) % 9).toFixed(2);
  return {
    fns: ageFunctions,
    color: `
{
 float ahDirt=ahFbm(aisle*vec3(${(f.scale * 0.9).toFixed(2)},${(f.scale * 2.4).toFixed(2)},${(f.scale * 0.9).toFixed(2)})+vec3(${seed},4.2,1.3));
 float ahLow=1.-smoothstep(.03,.62,aisle.y);
 float ahGrime=smoothstep(.46,.72,ahDirt*.72+ahLow*.24)*${f.grime.toFixed(2)};
 diffuseColor.rgb=mix(diffuseColor.rgb,diffuseColor.rgb*vec3(.64,.60,.54)+vec3(.025,.019,.012),ahGrime);
}
`,
    rough: `
{
 float ahRough=ahFbm(aisle*${f.scale.toFixed(2)}+vec3(${seed},1.7,5.4));
 roughnessFactor=clamp(roughnessFactor+${f.rough.toFixed(2)}*(ahRough-.5),.06,1.);
}
`,
    edge: f.edge
      ? `
{
 float ahEdge=smoothstep(.018,.12,length(fwidth(normal)));
 float ahWear=ahEdge*${f.edge.toFixed(2)};
 diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.68,.62,.52),ahWear*.32);
 roughnessFactor=clamp(roughnessFactor+ahWear*.42,.06,1.);
}
`
      : "",
  };
}

function data() {
  const script = ui("data");
  const obj = JSON.parse(script.textContent ?? "") as {
    items: Item[];
    shop: string;
    models: string[];
    prints: string[];
    light: string[];
    storeLight?: string;
    storeAO?: string;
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
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  // Test-only diagnostics stay behind #diag so normal launches pay nothing.
  const diag = location.hash === "#diag";
  if (diag) renderer.info.autoReset = false;
  const rawRender = renderer.render.bind(renderer);
  let diagFrames = 0,
    diagInterval = 0,
    diagRenders = 0,
    diagRenderMs = 0;
  if (diag)
    renderer.render = ((scene: T.Object3D, camera: T.Camera) => {
      const start = performance.now();
      rawRender(scene, camera);
      diagRenderMs += performance.now() - start;
      diagRenders++;
    }) as T.WebGLRenderer["render"];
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
      const light = await new T.TextureLoader().loadAsync("data:image/png;base64," + img); // legacy floor maps stay PNG
      light.colorSpace = T.SRGBColorSpace;
      light.channel = 1;
      return light;
    }),
  );
  const meshes: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>[] = [];
  const atlas = payload.storeLight
    ? await new T.TextureLoader().loadAsync("data:image/webp;base64," + payload.storeLight)
    : undefined;
  const baked = { value: 1 };
  if (atlas) {
    atlas.colorSpace = T.SRGBColorSpace;
    atlas.flipY = false; // UVs exported by glTF already use a top-left origin.
    atlas.generateMipmaps = false;
    atlas.minFilter = T.LinearFilter;
    payload.storeLight = undefined;
  }
  const aoTex = payload.storeAO
    ? await new T.TextureLoader().loadAsync("data:image/webp;base64," + payload.storeAO)
    : undefined;
  if (aoTex) {
    aoTex.colorSpace = T.NoColorSpace;
    aoTex.flipY = false;
    aoTex.generateMipmaps = false;
    aoTex.minFilter = T.LinearFilter;
    payload.storeAO = undefined;
  }
  world.traverse((o) => {
    if (!(o instanceof T.Mesh)) return;
    if (!/^(Arcade|Curb|Row|Parked|Passing|Towers[012])_/.test(o.name)) meshes.push(o);
    const receiver = atlas && o.geometry.getAttribute("uv1");
    if (receiver) {
      // Keep the original UVs for print/picking and the floor AO comparison.
      o.geometry.setAttribute("bakeUv", receiver);
      o.material = o.material.clone();
    }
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
      const ao = Boolean(receiver && aoTex);
      const age = receiver
        ? surfaceAge(mat.name)
        : { color: "", rough: "", edge: "", fns: "" };
      const lighting = receiver ? storeLighting(mat.name, ao) : "";
      mat.customProgramCacheKey = () =>
        finish + lighting + age.color + age.rough + age.edge + (ao ? "ao" : "");
      mat.onBeforeCompile = (s) => {
        if (receiver) {
          s.uniforms.storeAtlas = { value: atlas };
          s.uniforms.bakeMix = baked;
          if (aoTex) s.uniforms.storeAO = { value: aoTex };
          s.vertexShader =
            "attribute vec2 bakeUv; varying vec2 atlasUv;\n" +
            s.vertexShader.replace(
              "#include <begin_vertex>",
              "#include <begin_vertex>\n atlasUv=bakeUv;",
            );
          s.fragmentShader =
            "uniform sampler2D storeAtlas; uniform float bakeMix; varying vec2 atlasUv;\n" +
            (aoTex ? "uniform sampler2D storeAO;\n" : "") +
            s.fragmentShader;
        }
        s.vertexShader =
          "varying vec3 aisle;\n" +
          s.vertexShader.replace(
            "#include <worldpos_vertex>",
            "#include <worldpos_vertex>\n aisle=(modelMatrix*vec4(transformed,1.)).xyz;",
          );
        let fragment = "varying vec3 aisle;\n" + (age.fns || "") + s.fragmentShader;
        if (age.color) {
          fragment = fragment.replace(
            "#include <color_fragment>",
            "#include <color_fragment>\n" + age.color,
          );
          fragment = fragment.replace(
            "#include <roughnessmap_fragment>",
            "#include <roughnessmap_fragment>\n" + age.rough,
          );
          if (age.edge)
            fragment = fragment.replace(
              "#include <normal_fragment_begin>",
              "#include <normal_fragment_begin>\n" + age.edge,
            );
        }
        s.fragmentShader = fragment.replace(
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
 float lamp=exp(-2.*abs(aisle.z-5.32)-.76*abs(aisle.y-1.85));
 vec3 neon=mix(vec3(1.,.08,.025),vec3(.03,.61,1.),books);
 float wash=lamp*exp(-.62*abs(abs(aisle.x-4.)-2.5));
 float nearShelf=exp(-3.9*abs(abs(aisle.x)-1.256))*(1.-smoothstep(2.44,2.75,abs(aisle.z)));
 interior+=outgoingLight*nearShelf*vec3(.28,.205,.106);
 outgoingLight=interior*mix(vec3(1.),vec3(.57,.78,1.08),dusk)+vec3(.015,.039,.106)*dusk+neon*wash*.195;
 ${lighting}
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
  let lightingChanged = false;
  if (atlas) {
    const label = document.querySelector<HTMLElement>(".title span");
    if (!label) throw Error("Missing lighting preview label");
    const button = document.createElement("button");
    button.type = "button";
    const describe = () => {
      label.textContent = baked.value ? "Baked · L to compare" : "Original · L to compare";
      button.textContent = baked.value ? "Use original lighting" : "Use baked lighting";
    };
    const toggle = () => {
      baked.value = 1 - baked.value;
      night.invalidateReflection();
      lightingChanged = true;
      describe();
    };
    describe();
    button.onclick = toggle;
    ui("streetView").after(button);
    window.addEventListener("keydown", (e) => {
      if (
        e.code === "KeyL" &&
        !e.repeat &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !document.querySelector("dialog[open]")
      )
        toggle();
    });
  }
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
      if (diag) {
        if (diagFrames > 0) diagInterval += Math.min(dt, 0.25);
        diagFrames++;
      }
      const turned = advance(dt);
      if (turned) cached = "";
      const active = night.advance(dt);
      audio.step();
      const redraw = active || turned || lightingChanged;
      lightingChanged = false;
      return redraw;
    },
    () => {
      if (diag) renderer.info.reset();
      night.capture();
    },
  );
  if (diag) {
    const api = {
      barriers: payload.walls,
      pose: () => ({ x: rig.x, z: rig.z, yaw: rig.yaw, pitch: rig.pitch }),
      info: () => ({
        toneMapping: renderer.toneMapping,
        exposure: renderer.toneMappingExposure,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        baked: Boolean(atlas),
        ao: Boolean(aoTex),
        frames: diagFrames,
        frameMs: diagFrames > 1 ? (diagInterval / (diagFrames - 1)) * 1000 : 0,
        renderCpuMs: diagRenders ? diagRenderMs / diagRenders : 0,
        renderSamples: diagRenders,
      }),
      bot: {
        drive(keys: string[], yaw: number) {
          rig.release();
          rig.yaw = rig.targetYaw = yaw;
          for (const key of keys) rig.keys.add(key);
        },
        place(x: number, z: number, yaw: number) {
          rig.release();
          rig.x = x;
          rig.z = z;
          rig.yaw = rig.targetYaw = yaw;
          rig.pitch = rig.targetPitch = 0;
        },
        stop() {
          rig.release();
        },
      },
    };
    (window as unknown as { __afterHours?: typeof api }).__afterHours = api;
  }
  document.body.dataset.loaded = "yes";
}
shop().catch((e) => {
  ui("tip").textContent =
    "Could not open the store. Try a WebGL 2 browser with hardware acceleration enabled.";
  console.error(e);
});
