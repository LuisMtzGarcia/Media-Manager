export const films = [
  [
    "Signal Harbor",
    "Mystery",
    "2026",
    "A night watchman hears a call sign from a ship that vanished thirty winters ago.",
  ],
  [
    "Under Glass",
    "Drama",
    "2025",
    "Two sisters inherit an abandoned conservatory on the last day of summer.",
  ],
  [
    "Sun Circuit",
    "Adventure",
    "2024",
    "An amateur driver follows an impossible route across the salt flats.",
  ],
  ["Night Shift", "Thriller", "2026", "A courier has until sunrise to cross the sleeping capital."],
  [
    "Low Orbit",
    "Sci-fi",
    "2023",
    "A weather satellite picks up a lullaby from the dark side of the moon.",
  ],
  ["Alpine Club", "Documentary", "2025", "Four strangers retrace a lost expedition in the mountains."],
  ["Paper Comet", "Animation", "2024", "A paper bird carries a wish across a city of rooftops."],
  ["The Crossing", "Western", "2023", "A desert guide takes one last job before the rains come."],
];
export const palette = [
  ["#082c43", "#6298a3", "#ffe8ac", "#ff542e"],
  ["#0e392e", "#9ac1a1", "#ece5bb", "#fd6670"],
  ["#961724", "#ff7730", "#fff2b6", "#251635"],
  ["#1d123b", "#9b4879", "#ffc18f", "#ff396e"],
  ["#101b50", "#5393ba", "#fff2db", "#f54429"],
  ["#30415b", "#aca9b0", "#fff4ce", "#bc2f21"],
  ["#142e52", "#d65c5a", "#faffcf", "#fff4ab"],
  ["#6e261d", "#dd6e36", "#ffe19b", "#332245"],
];
const cache = new Map<string, string>();
export function art(i: number, comic = false) {
  const key = i + "-" + comic;
  const found = cache.get(key);
  if (found) return found;
  const card = document.createElement("canvas");
  card.width = 720;
  card.height = 1080;
  const c = card.getContext("2d") as CanvasRenderingContext2D;
  const [ink, base, light, accent] = palette[i];
  let seed = (i + 1) * 521;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  function rect(color: string, x: number, y: number, w: number, h: number) {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  }
  function circle(color: string, x: number, y: number, r: number) {
    c.fillStyle = color;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }
  function poly(color: string, points: number[][]) {
    c.beginPath();
    for (const [x, y] of points) c.lineTo(x, y);
    c.closePath();
    c.fillStyle = color;
    c.fill();
  }
  const gradient = c.createLinearGradient(0, 0, 0, 970);
  gradient.addColorStop(0, ink);
  gradient.addColorStop(0.48, base);
  gradient.addColorStop(0.7, light);
  gradient.addColorStop(1, ink);
  c.fillStyle = gradient;
  c.fillRect(0, 0, 720, 1080);
  for (let j = 0; j < 200; j++) circle("#ffffef88", random() * 720, random() * 550, random() * 1.8);
  const sx = [480, 370, 360, 260, 420, 220, 230, 460][i];
  circle(light, sx, 505, i === 4 ? 251 : 160);
  if (i === 4) {
    circle(ink, sx - 48, 454, 235);
    for (let j = 0; j < 3; j++) {
      c.beginPath();
      c.ellipse(360, 520, 455, 61 + j * 18, -0.45, 0, Math.PI * 2);
      c.strokeStyle = light;
      c.lineWidth = 1.5;
      c.stroke();
    }
  }
  if (i === 1) {
    for (let j = 0; j < 38; j++) {
      c.save();
      c.translate(random() * 720, random() * 500 + 500);
      c.rotate(random() * 6);
      c.beginPath();
      c.ellipse(0, 0, 40, 150, 0, 0, Math.PI * 2);
      c.fillStyle = j % 3 ? ink : base;
      c.fill();
      c.restore();
    }
    for (let j = 0; j < 12; j++) circle(accent, random() * 720, random() * 220 + 550, random() * 22);
  } else {
    for (let j = 0; j < 4; j++) {
      const pts = [[0, 1100]];
      for (let x = -5; x <= 740; x += 11)
        pts.push([
          x,
          600 +
            j * 65 +
            Math.sin(x / 96 + j * 4) * 80 +
            random() * 26 -
            (i === 5 ? Math.abs(x - 370) * 0.43 + 60 : 0),
        ]);
      pts.push([740, 1100]);
      c.globalAlpha = 0.22 + j * 0.23;
      poly(ink, pts);
    }
    c.globalAlpha = 1;
  }
  if (i === 0) {
    rect(ink, 0, 740, 720, 340);
    for (let j = 0; j < 340; j++)
      rect(
        j % 3 ? base : light,
        random() * 790 - 60,
        740 + random() * 214,
        random() * 90,
        random() * 2.8,
      );
    poly("#101c29", [
      [0, 760],
      [170, 656],
      [246, 671],
      [314, 736],
      [520, 810],
      [0, 845],
    ]);
    poly(light, [
      [170, 684],
      [196, 398],
      [234, 398],
      [251, 684],
    ]);
    for (let j = 0; j < 3; j++) rect(accent, 190 - j * 6, 430 + j * 83, 48 + j * 10, 39);
    rect("#12192b", 183, 385, 65, 15);
    rect(ink, 191, 340, 49, 45);
    rect(light, 198, 348, 35, 28);
    poly(accent, [
      [174, 341],
      [215, 299],
      [258, 341],
    ]);
    poly("#fff6ba55", [
      [218, 351],
      [720, 238],
      [720, 476],
      [218, 369],
    ]);
  }
  if (i === 2 || i === 7) {
    poly("#231524", [
      [334, 644],
      [387, 644],
      [740, 1080],
      [-30, 1080],
    ]);
    for (let j = 0; j < 6; j++) rect(light, 357 - j, 645 + 12 * j * j, 3 + j * 2, 4 + j * 4);
  }
  if (i === 3 || i === 6) {
    for (let j = 0; j < 22; j++) {
      const x = j * 38,
        h = random() * 250 + 225;
      rect(ink, x, 935 - h, 40, h + 155);
      for (let y = 980 - h; y < 900; y += 22)
        if (random() > 0.4) rect(j % 2 ? accent : light, x + 5, y, 14, 7);
    }
    if (i === 6)
      poly(light, [
        [73, 453],
        [590, 318],
        [432, 537],
        [322, 406],
        [237, 458],
        [258, 389],
      ]);
  }
  rect("#0c101d99", 0, 946, 720, 134);
  function type(str: string, y: number, size: number, color = light) {
    c.fillStyle = color;
    c.textAlign = "center";
    c.font = "900 " + size + "px Arial";
    c.fillText(str, 360, y, 648);
  }
  type("A F T E R   H O U R S     /     0" + (i + 1), 68, 18);
  type(films[i][0].toUpperCase(), 184, 96);
  type("A   M O T I O N    P I C T U R E     •     " + films[i][2], 1018, 19);
  if (comic) {
    c.globalAlpha = 0.26;
    for (let y = 0; y < 1080; y += 8)
      for (let x = 0; x < 720; x += 8) circle("#040714", x + (y % 16 ? 4 : 0), y, 1.6);
    c.globalAlpha = 1;
    rect("#ffe233", 18, 14, 106, 87);
    c.textAlign = "left";
    c.fillStyle = "#151112";
    c.font = "900 31px Arial";
    c.fillText("#00" + (i + 1), 29, 53);
    c.font = "bold 22px Arial";
    c.fillText("$1.95", 30, 82);
    rect("#f8eed5", 545, 896, 135, 110);
    for (let k = 0; k < 112; k += 3) rect(ink, 556 + k, 906, random() * 3, 84);
  }
  const pix = c.getImageData(0, 0, 720, 1080);
  for (let k = 0; k < pix.data.length; k += 4) {
    const n = (random() - 0.5) * 26;
    for (let j = 0; j < 3; j++) pix.data[k + j] += n;
  }
  c.putImageData(pix, 0, 0);
  const url = card.toDataURL("image/jpeg", 0.91);
  cache.set(key, url);
  return url;
}
