import * as T from "three";
import { art, films } from "./art";
export function room(host: HTMLElement, mode: number, open: (i: number) => void) {
  host.innerHTML =
    '<canvas aria-label="Media store"></canvas><div class="tip label">' +
    [
      "WASD to walk · Drag to look · Tap a cover",
      "Choose a scene · Tap a cover to inspect",
      "Drag to turn the collectible · Tap to inspect",
    ][mode] +
    '</div><div class="pad"></div>';
  const view = host.querySelector("canvas") as HTMLCanvasElement;
  const pad = host.querySelector(".pad") as HTMLElement;
  let renderer: T.WebGLRenderer;
  try {
    renderer = new T.WebGLRenderer({ canvas: view, antialias: true });
  } catch {
    host.innerHTML = "<p>WebGL 2 is unavailable. Choose a 2D study from the menu.</p>";
    return () => {};
  }
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(52, 1, 0.04, 50);
  scene.background = new T.Color(0x171724);
  scene.fog = new T.Fog(0x171724, 7, 21);
  const items: T.Mesh[] = [],
    textures: T.Texture[] = [];
  const mesh = (geo: T.BufferGeometry, color: number, x: number, y: number, z: number, lit = false) => {
    const mat = lit
      ? new T.MeshBasicMaterial({ color })
      : new T.MeshStandardMaterial({ color, roughness: 0.58 });
    const obj = new T.Mesh(geo, mat);
    obj.position.set(x, y, z);
    scene.add(obj);
    return obj;
  };
  const cube = (
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    col: number,
    lit = false,
  ) => mesh(new T.BoxGeometry(w, h, d), col, x, y, z, lit);
  scene.add(new T.HemisphereLight(0xfff1db, 0x6889b8, 1.35));
  const soft = new T.DirectionalLight(0xffd7ae, 2.1);
  soft.position.set(2, 6, 3);
  scene.add(soft);
  function lamp(x: number, y: number, z: number, col: number) {
    const light = new T.PointLight(col, 14, 8);
    light.position.set(x, y, z);
    scene.add(light);
  }
  lamp(-2, 2, 1, 0x4fe4f3);
  lamp(2, 2.5, -2, 0xff875d);
  const covers = films.map((_, i) => {
    const t = new T.TextureLoader().load(art(i, true));
    t.colorSpace = T.SRGBColorSpace;
    textures.push(t);
    return t;
  });
  function book(x: number, y: number, z: number, i: number, scale: number, angle = 0) {
    const cover = mesh(new T.BoxGeometry(scale * 0.66, scale, 0.06 * scale), 0xffffff, x, y, z);
    cover.material.map = covers[i];
    cover.rotation.y = angle;
    cover.userData.i = i;
    items.push(cover);
    return cover;
  }
  for (let i = 0; i < 42; i++) cube(0, -0.045, i * 0.3 - 6, 9, 0.08, 0.294, i % 3 ? 0x694336 : 0x764e3b);
  cube(0, 2.25, -4, 9, 4.5, 0.12, 0x174245);
  cube(0, 4.5, 0, 9, 0.1, 12, 0x363642);
  for (const side of [-1, 1]) {
    cube(side * 4.4, 2.25, 1, 0.2, 4.5, 11, 0x473746);
    for (let j = 0; j < 3; j++) {
      cube(side * 2.3, 4.3, j * 3 - 2, 0.24, 0.08, 2.25, 0xffefbc, true);
      cube(side * 4.1, 1.35, j * 2.65 - 1.8, 0.38, 2.7, 2.6, 0x412c29);
      for (let r = 0; r < 3; r++) {
        cube(side * 3.89, 0.25 + r * 0.83, j * 2.65 - 1.8, 0.4, 0.07, 2.56, 0xbb7641);
        for (let k = 0; k < 5; k++)
          book(
            side * 3.79,
            0.65 + r * 0.83,
            j * 2.65 - 2.8 + k * 0.5,
            (k + j + r) % 8,
            0.67,
            (-side * Math.PI) / 2,
          );
      }
    }
  }
  cube(0, 1.45, -3.74, 7.85, 2.88, 0.34, 0x311d20);
  for (let j = 0; j < 2; j++) {
    cube(0, 0.25 + j * 1.26, -3.47, 7.8, 0.1, 0.4, 0xc66c40);
    for (let i = 0; i < 8; i++) book(-3.25 + i * 0.93, 0.86 + j * 1.26, -3.42, (i + j * 4) % 8, 1.12);
  }
  const sign = document.createElement("canvas");
  sign.width = 1024;
  sign.height = 140;
  const c = sign.getContext("2d") as CanvasRenderingContext2D;
  c.fillStyle = "#15232d";
  c.fillRect(0, 0, 1024, 140);
  c.textAlign = "center";
  c.fillStyle = "#ff935f";
  c.shadowColor = "#ff5522";
  c.shadowBlur = 18;
  c.font = "900 100px Arial";
  c.fillText("A F T E R   H O U R S", 512, 107, 960);
  const tex = new T.CanvasTexture(sign);
  tex.colorSpace = T.SRGBColorSpace;
  textures.push(tex);
  mesh(new T.PlaneGeometry(5.8, 0.81), 0xffffff, 0, 3.55, -3.82, true).material.map = tex;
  for (const x of [-2.35, 2.35]) {
    cube(x, 0.55, 1, 1.36, 1.1, 3, 0x664134);
    cube(x, 1.1, 1, 1.5, 0.09, 3.1, 0xd59451);
    for (let j = 0; j < 3; j++) {
      cube(x, 1.26, j, 0.98, 0.32, 0.9, 0xe6cfa3);
      for (let i = 0; i < 7; i++)
        book(x, 1.38, j - 0.32 + i * 0.092, (i + j) % 8, 0.64).rotation.x = -0.16;
      cube(x, 1.29, j + 0.46, 0.3, 0.07, 0.02, 0x272330);
    }
  }
  const point = new T.Vector3(0, 1.8, -3.55),
    target = new T.Vector3(0, 1.8, 4.6);
  camera.position.copy(target);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let angle = 0,
    tilt = 0,
    current = 0;
  const object = book(0, 1.68, 2.98, 0, 1.28);
  object.visible = mode === 2;
  if (mode === 2) {
    cube(0, 0.5, 2.98, 1.45, 1, 0.85, 0x341e22);
    cube(0, 1, 2.98, 1.55, 0.08, 0.9, 0xf99560);
    const ring = mesh(new T.TorusGeometry(0.19, 0.045, 12, 36), 0xffaa34, 0.72, 1.33, 2.99);
    ring.userData.i = 0;
    items.push(ring);
    point.set(0, 1.63, 2.98);
    lamp(0, 2.8, 4.6, 0xffedbe);
  }
  const resize = () => {
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.8));
    renderer.setSize(view.clientWidth, view.clientHeight, false);
    camera.aspect = view.clientWidth / view.clientHeight;
    camera.updateProjectionMatrix();
  };
  resize();
  window.addEventListener("resize", resize);
  const keys = new Set<string>();
  const down = (e: KeyboardEvent) => {
    if (!document.querySelector("dialog[open]")) keys.add(e.key.toLowerCase());
  };
  const up = (e: KeyboardEvent) => keys.delete(e.key.toLowerCase());
  const reset = () => keys.clear();
  window.addEventListener("keydown", down);
  window.addEventListener("keyup", up);
  window.addEventListener("blur", reset);
  function button(label: string, fn: () => void) {
    const b = document.createElement("button");
    b.textContent = label;
    pad.append(b);
    b.onclick = fn;
    if (label.length > 2) b.className = "pill";
    return b;
  }
  if (mode === 0) {
    for (const [key, arrow] of [
      ["a", "←"],
      ["w", "↑"],
      ["s", "↓"],
      ["d", "→"],
    ]) {
      const b = button(arrow, () => {});
      b.setAttribute("aria-label", "Move " + key);
      b.style.touchAction = "none";
      b.onpointerdown = (e) => {
        keys.add(key);
        b.setPointerCapture(e.pointerId);
      };
      b.onlostpointercapture = () => keys.delete(key);
    }
    button("Reset", () => {
      target.set(0, 1.8, 4.6);
      angle = 0;
      tilt = 0;
    });
  } else if (mode === 1) {
    button("New arrivals", () => {
      target.set(0, 1.8, 0.3);
      point.set(0, 1.6, -3.7);
    });
    button("Long boxes", () => {
      target.set(0.6, 2.8, 3.7);
      point.set(2.4, 1.35, 0.9);
    });
    button("Wall", () => {
      target.set(0, 1.95, -1.5);
      point.set(-3.9, 1.6, -1.5);
    });
  } else {
    const change = (n: number) => {
      current = (current + n + 8) % 8;
      object.material.map = covers[current];
      object.userData.i = current;
      angle = 0;
      tilt = 0;
      name.textContent = films[current][0];
    };
    button("←", () => change(-1));
    const name = button(films[0][0], () => open(current));
    button("→", () => change(1));
  }
  let x = 0,
    y = 0,
    drag = 0;
  view.onpointerdown = (e) => {
    x = e.clientX;
    y = e.clientY;
    drag = 0;
    view.setPointerCapture(e.pointerId);
  };
  view.onpointermove = (e) => {
    if (!view.hasPointerCapture(e.pointerId)) return;
    drag += Math.abs(e.clientX - x) + Math.abs(e.clientY - y);
    angle += (e.clientX - x) * 0.007;
    tilt = T.MathUtils.clamp(tilt + (e.clientY - y) * 0.006, -0.68, 0.68);
    x = e.clientX;
    y = e.clientY;
  };
  view.onpointerup = (e) => {
    if (drag > 8 || document.querySelector("dialog[open]")) return;
    const rect = view.getBoundingClientRect();
    const ray = new T.Raycaster();
    ray.setFromCamera(
      new T.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((e.clientY - rect.top) / rect.height) * 2,
      ),
      camera,
    );
    const hit = ray.intersectObjects(
      items.filter((t) => t.visible),
      false,
    )[0];
    if (hit) open(hit.object.userData.i);
  };
  let prev = performance.now(),
    frame = 0;
  function draw(now: number) {
    const dt = Math.min((now - prev) / 1000, 0.08);
    prev = now;
    if (mode === 0) {
      const v = (Number(keys.has("w")) - Number(keys.has("s"))) * dt * 2.7;
      const side = (Number(keys.has("d")) - Number(keys.has("a"))) * dt * 2.7;
      const nx = T.MathUtils.clamp(target.x + v * Math.sin(angle) + side * Math.cos(angle), -3.36, 3.36);
      const nz = T.MathUtils.clamp(target.z - v * Math.cos(angle) + side * Math.sin(angle), -3, 4.9);
      const blocked = (a: number, b: number) =>
        Math.abs(a) > 1.34 && Math.abs(a) < 3.31 && b > -0.82 && b < 2.85;
      if (!blocked(nx, target.z)) target.x = nx;
      if (!blocked(target.x, nz)) target.z = nz;
      camera.position.copy(target);
      camera.rotation.set(-tilt, -angle, 0, "YXZ");
    } else {
      camera.position.lerp(target, reduced ? 1 : 1 - Math.exp(-6 * dt));
      camera.lookAt(point);
      if (mode === 2) object.rotation.set(tilt, angle, 0);
    }
    renderer.render(scene, camera);
    frame = requestAnimationFrame(draw);
  }
  draw(prev);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", resize);
    window.removeEventListener("keydown", down);
    window.removeEventListener("keyup", up);
    window.removeEventListener("blur", reset);
    scene.traverse((o) => {
      if (o instanceof T.Mesh) {
        o.geometry.dispose();
        o.material.dispose();
      }
    });
    for (const t of textures) t.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  };
}
