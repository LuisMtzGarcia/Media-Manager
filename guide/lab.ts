import * as T from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

const get = <E extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw Error(id);
  return el as E;
};
const proof = get("cycles"),
  surface = get<HTMLCanvasElement>("surface");
const buttons = [get<HTMLButtonElement>("showCycles"), get<HTMLButtonElement>("showLive")];
const light = get<HTMLInputElement>("light"),
  summary = get("measure");
let render: (() => void) | undefined;
function switchTo(live: boolean) {
  proof.hidden = live;
  surface.hidden = !live;
  get("liveControls").hidden = !live;
  buttons.forEach((b, i) => {
    b.setAttribute("aria-pressed", String(i === Number(live)));
  });
  if (live) render?.();
}
function fallback() {
  switchTo(false);
  buttons[1].disabled = true;
  get("labStatus").textContent =
    "Live view unavailable on this device. The Cycles proof shows all ten finishes.";
}
async function prepare() {
  const bytes = Uint8Array.from(atob(get("binary").textContent ?? ""), (ch) => ch.charCodeAt(0));
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer, "");
  const scene = new T.Scene();
  const objects = gltf.scene.children.slice().sort((a, b) => a.name.localeCompare(b.name));
  scene.add(gltf.scene);
  const renderer = new T.WebGLRenderer({
    canvas: surface,
    antialias: true,
    alpha: false,
    powerPreference: "low-power",
  });
  renderer.setSize(1440, 810, false);
  renderer.toneMapping = T.AgXToneMapping;
  renderer.toneMappingExposure = 1.1;
  renderer.shadowMap.enabled = true;
  const eye = new T.OrthographicCamera(-0.54, 0.54, 0.30375, -0.30375, 0.1, 4);
  eye.position.set(0, 1.48, 0.26);
  eye.lookAt(0, 0, 0);
  const room = new RoomEnvironment(),
    pmrem = new T.PMREMGenerator(renderer);
  const studio = pmrem.fromScene(room, 0.03);
  scene.environment = studio.texture;
  scene.environmentIntensity = 0.62;
  room.dispose();
  pmrem.dispose();
  const key = new T.DirectionalLight(0xffeacf, 2.2);
  key.castShadow = true;
  Object.assign(key.shadow.camera, {
    left: -0.78,
    right: 0.78,
    top: 0.78,
    bottom: -0.78,
    near: 0.05,
    far: 3,
  });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.normalBias = 0.0008;
  const base = new T.Mesh(
    new T.PlaneGeometry(3, 3),
    new T.MeshStandardMaterial({ color: 0x29292a, roughness: 0.75 }),
  );
  base.rotation.x = -Math.PI / 2;
  base.receiveShadow = true;
  scene.add(base, key);
  const ring = new T.Mesh(
    new T.RingGeometry(0.068, 0.07, 80),
    new T.MeshBasicMaterial({ color: 0xffca39 }),
  );
  ring.rotation.x = -Math.PI / 2;
  scene.add(ring);
  const labeled = (object: T.Object3D) => {
    if (!(object instanceof T.Mesh) || !(object.material instanceof T.MeshStandardMaterial))
      throw Error("Invalid swatch");
    const m = object.material;
    summary.textContent =
      m.name +
      " · #" +
      m.color.getHexString().toUpperCase() +
      " · Roughness " +
      m.roughness.toFixed(2) +
      " · Metalness " +
      m.metalness.toFixed(2);
    ring.position.set(object.position.x, 0.0006, object.position.z);
    get<HTMLSelectElement>("swatch").value = object.name;
    render?.();
  };
  for (const obj of objects) {
    if (!(obj instanceof T.Mesh)) throw Error("Unexpected mesh");
    obj.castShadow = true;
    get("swatch").append(new Option(obj.material.name, obj.name));
  }
  const ray = new T.Raycaster();
  surface.onclick = (e) => {
    const r = surface.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2((2 * (e.clientX - r.x)) / r.width - 1, 1 - (2 * (e.clientY - r.y)) / r.height),
      eye,
    );
    const pick = ray.intersectObjects(objects, false)[0];
    if (pick) labeled(pick.object);
  };
  get("swatch").onchange = () => {
    const item = objects.find((obj) => obj.name === get<HTMLSelectElement>("swatch").value);
    if (item) labeled(item);
  };
  render = () => {
    const a = (Number(light.value) * Math.PI) / 180;
    key.position.set(Math.cos(a) * 0.85, 0.72, Math.sin(a) * 0.85);
    scene.environmentRotation.y = a;
    renderer.render(scene, eye);
  };
  light.oninput = render;
  surface.addEventListener("webglcontextlost", fallback, { once: true });
  labeled(objects[7]);
}
buttons[0].onclick = () => switchTo(false);
buttons[1].onclick = async () => {
  if (!render) {
    buttons[1].disabled = true;
    get("labStatus").textContent = "Preparing the material samples…";
    try {
      await prepare();
    } catch {
      fallback();
      return;
    }
    buttons[1].disabled = false;
    get("labStatus").textContent = "";
  }
  switchTo(true);
};
