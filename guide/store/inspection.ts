import * as T from "three";
import type { Item } from "./stock";
const el = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;
const binder = (item: Item) =>
  item.kind === "comic"
    ? "Image Comics"
    : item.kind === "manga"
      ? "VIZ  /  Simon & Schuster"
      : "Sony Pictures";
const kind = (item: Item) =>
  item.kind === "comic" ? "Comic single" : item.kind === "manga" ? "Manga" : "DVD case";
function textMap(item: Item, spine: boolean) {
  const c = document.createElement("canvas");
  c.width = spine ? 144 : 960;
  c.height = 1440;
  const g = c.getContext("2d");
  if (!g) throw Error("Canvas unavailable");
  const video = item.kind === "video",
    comic = item.kind === "comic";
  const ink = video ? "#102461" : comic ? "#8c2219" : "#261f1c",
    accent = video ? "#ffca39" : "#ffe6ad";
  g.fillStyle = ink;
  g.fillRect(0, 0, c.width, c.height);
  g.textAlign = "center";
  const print = (
    s: string,
    x: number,
    y: number,
    size: number,
    col: string,
    max: number,
    face = "Anton",
  ) => {
    g.fillStyle = col;
    g.font = size + "px " + face + ", sans-serif";
    g.fillText(s, x, y, max);
  };
  if (spine) {
    g.translate(72, 720);
    g.rotate(Math.PI / 2);
    print(item.title.toUpperCase(), 0, 34, 89, "#fff9e7", 1060);
  } else {
    g.fillStyle = "#fff5d9";
    g.fillRect(31, 31, 898, 1378);
    print("A F T E R   H O U R S     /     " + kind(item).toUpperCase(), 480, 139, 44, ink, 808, "DM");
    g.fillStyle = ink;
    g.fillRect(68, 206, 824, 345);
    print(item.title.toUpperCase(), 480, 378, 114, "#fff8ed", 753);
    print(
      comic ? "COLLECTOR FILE" : video ? "VIDEO COLLECTION" : "MANGA COLLECTION",
      480,
      484,
      44,
      accent,
      696,
      "DM",
    );
    const fields = [
      [
        comic ? "ISSUE" : video ? "PRESENTATION" : "ISBN",
        comic
          ? (item.title.split("#").at(-1) ?? "")
          : video
            ? "Poster edition"
            : (item.page.split("/").at(-1) ?? ""),
      ],
      ["ARTWORK SOURCE", binder(item)],
      item.details
        ? [video ? "FILM" : comic ? "PUBLICATION" : "CREATOR", item.details]
        : ["ORIGINAL ART SIZE", item.w + " × " + item.h + " px"],
      ["SHELF", video ? "Video  /  Features" : comic ? "Comics  /  Singles" : "Comics  /  Manga"],
    ];
    for (const [i, [name, value]] of fields.entries()) {
      const y = 653 + i * 140;
      g.fillStyle = ink;
      g.fillRect(77, y - 46, 810, 2);
      g.textAlign = "left";
      print(name, 81, y + 6, 27, ink, 670, "DM");
      print(value, 81, y + 73, 50, ink, 773);
    }
    g.fillStyle = ink;
    g.fillRect(68, 1210, 824, 150);
    g.textAlign = "center";
    print("DISPLAY COPY", 480, 1288, 56, accent, 700);
    print("PRIVATE AISLE SAMPLE", 480, 1332, 25, "#fff7e4", 734, "DM");
  }
  const texture = new T.CanvasTexture(c);
  texture.flipY = false;
  texture.colorSpace = T.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}
export function inspection(items: Item[], prints: string[], loaders: (() => Promise<T.Group>)[]) {
  const canvas = el<HTMLCanvasElement>("hand"),
    dialog = el<HTMLDialogElement>("focus");
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(29, 1, 0.01, 3);
  const light = new T.DirectionalLight(0xfff2de, 1.25);
  light.position.set(-3, 4, 3);
  const rim = new T.DirectionalLight(0xc4dcff, 1.7);
  rim.position.set(4, 1, -2);
  scene.add(light, rim, new T.HemisphereLight(0xffffff, 0xe7d2b6, 1.94));
  let renderer: T.WebGLRenderer | undefined, current: T.Group | undefined;
  const cache = new Map<number, T.Group>();
  let angle = 0,
    tilt = 0,
    goal = 0,
    zoom = false,
    frame = 0,
    revision = 0,
    height = 0.19;
  let hold: number | undefined,
    px = 0,
    py = 0;
  const textures: T.Texture[] = [];
  function draw() {
    if (!dialog.open || !renderer || !current) return;
    current.rotation.set(tilt, angle, 0, "YXZ");
    const scale = Math.min(0.78, camera.aspect * 1.13) * (zoom ? 1.36 : 1);
    camera.position.z = height / (2 * Math.tan((camera.fov * Math.PI) / 360) * scale);
    renderer.render(scene, camera);
  }
  function resize() {
    if (!dialog.open || !renderer) return;
    renderer.setPixelRatio(Math.min(2, devicePixelRatio));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    camera.aspect = canvas.clientWidth / canvas.clientHeight;
    camera.updateProjectionMatrix();
    draw();
  }
  window.addEventListener("resize", resize);
  function moveTo(yaw: number) {
    cancelAnimationFrame(frame);
    goal = yaw;
    const from = angle,
      start = performance.now(),
      pitch = tilt;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    function animate() {
      const t = reduce ? 1 : Math.min(1, (performance.now() - start) / 360),
        ease = t * t * (3 - 2 * t);
      angle = from + (yaw - from) * ease;
      tilt = pitch * (1 - ease);
      draw();
      if (t < 1) frame = requestAnimationFrame(animate);
    }
    animate();
  }
  el("spin").onclick = () => moveTo((Math.round(goal / Math.PI) + 1) * Math.PI);
  el("edge").onclick = () =>
    moveTo(Math.round(goal / (2 * Math.PI)) * 2 * Math.PI + (height === 0.1905 ? -1 : 1) * 1.3);
  el("enlarge").onclick = () => {
    zoom = !zoom;
    document.body.classList.toggle("zoom", zoom);
    el("enlarge").textContent = zoom ? "Fit" : "Zoom";
    draw();
  };
  const captured = () => document.pointerLockElement === el("view");
  const updateHints = () => dialog.classList.toggle("captured", captured());
  document.addEventListener("pointerlockchange", updateHints);
  function rotate(dx: number, dy: number) {
    if (!current || (!dx && !dy)) return;
    cancelAnimationFrame(frame);
    goal = angle += dx * 0.012;
    tilt = T.MathUtils.clamp(tilt + dy * 0.008, -1.32, 1.32);
    frame = requestAnimationFrame(draw);
  }
  document.addEventListener("mousemove", (event) => {
    if (dialog.open && captured()) rotate(event.movementX * 0.5, event.movementY * 0.5);
  });
  window.addEventListener("keydown", (event) => {
    if (!dialog.open || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === "KeyF") el("spin").click();
    if (event.code === "KeyQ") el("edge").click();
    if (event.code === "KeyZ") el("enlarge").click();
  });
  canvas.onpointerdown = (e) => {
    if (captured() || hold !== undefined) return;
    cancelAnimationFrame(frame);
    hold = e.pointerId;
    px = e.clientX;
    py = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    if (e.pointerId !== hold) return;
    rotate(e.clientX - px, e.clientY - py);
    px = e.clientX;
    py = e.clientY;
  };
  canvas.onlostpointercapture = (e) => {
    if (e.pointerId === hold) hold = undefined;
  };
  function close() {
    ++revision;
    cancelAnimationFrame(frame);
    hold = undefined;
    if (current) scene.remove(current);
    current = undefined;
    for (const t of textures) t.dispose();
    textures.length = 0;
    document.body.classList.remove("zoom");
    delete dialog.dataset.shown;
  }
  async function open(i: number) {
    updateHints();
    const id = ++revision,
      item = items[i];
    const model = item.kind === "comic" ? 1 : item.kind === "manga" ? 2 : 0;
    el("item").textContent = item.title;
    el("tag").textContent = kind(item) + "  /  Display copy";
    el("by").textContent = binder(item);
    el("enlarge").textContent = "Zoom";
    zoom = false;
    canvas.style.visibility = "hidden";
    renderer ??= new T.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    const [group, front] = await Promise.all([
      cache.get(model) ?? loaders[model](),
      new T.TextureLoader().loadAsync("data:image/webp;base64," + prints[i]),
      document.fonts.ready,
    ]);
    if (id !== revision || !dialog.open) {
      front.dispose();
      return;
    }
    cache.set(model, group);
    current = group;
    scene.add(group);
    height = [0.19, 0.2604, 0.1905][model];
    const reverse = textMap(item, false),
      binding = textMap(item, true);
    front.flipY = false;
    front.colorSpace = T.SRGBColorSpace;
    front.anisotropy = 8;
    textures.push(front, reverse, binding);
    group.traverse((o) => {
      if (!(o instanceof T.Mesh)) return;
      const m = o.material as T.MeshStandardMaterial;
      const tex =
        m.name === "Print"
          ? front
          : m.name === "Reverse"
            ? reverse
            : m.name === "Binding"
              ? binding
              : null;
      if (tex) {
        m.map = tex;
        m.color.set(0xffffff);
        m.roughness = 0.56;
        m.needsUpdate = true;
      }
    });
    angle = goal = model === 2 ? -0.19 : 0.19;
    tilt = -0.04;
    resize();
    canvas.style.visibility = "visible";
    dialog.dataset.shown = String(i);
  }
  return {
    open: (i: number) =>
      open(i).catch((e) => {
        el("by").textContent = "Unable to load the print. Return to the shelf and try again.";
        console.error(e);
      }),
    close,
  };
}
