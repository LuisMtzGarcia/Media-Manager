import sharp from "sharp";

import { signs } from "./stock";

type Save = (file: string, data: Buffer) => Promise<string>;
let seed = 199812;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
const svg = (width: number, height: number, body: string) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`,
  );
function label(
  t: string,
  x: number,
  y: number,
  size: number,
  fill: string,
  font = "Impact",
  anchor = "middle",
) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${font}" font-size="${size}px" font-weight="bold" fill="${fill}">${t}</text>`;
}
function pixels(f: (x: number, y: number) => number[]) {
  const n = 512,
    b = Buffer.alloc(n * n * 3);
  for (let i = 0; i < n * n; i++) {
    const value = f(i % n, Math.floor(i / n));
    for (let c = 0; c < 3; c++) b[3 * i + c] = Math.min(255, Math.max(0, value[c]));
  }
  return sharp(b, { raw: { width: n, height: n, channels: 3 } });
}
function grain(rgb: number[], delta: number) {
  return rgb.map((c) => c + delta);
}
// Two print strips per title. The shelf ticket and the thin spine share one atlas.
export async function videoLabels(save: Save, titles: string[]) {
  const inks = [
    "283b54",
    "8b3022",
    "4b2836",
    "862c15",
    "184f51",
    "653222",
    "782021",
    "234770",
    "61202e",
    "223956",
    "474c31",
    "26283f",
  ];
  const rows = titles.map((name, i) => {
    const t = name.toUpperCase().replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    const size = Math.min(42, 575 / name.length);
    const code = String(101 + i);
    const bars = Array.from(
      { length: 25 },
      (_, j) =>
        `<rect x="${411 + j * 3.5}" y="12" width="${1 + ((i + j * j) % 3)}" height="30" fill="#202433"/>`,
    ).join("");
    return `<g transform="translate(0 ${128 * i})">
      <rect width="1024" height="64" fill="#${inks[i]}"/>
      <rect x="20" width="64" height="64" fill="#f1b92b"/>
      ${label("AH", 52, 49, 42, "#152149")}
      ${label(t, 508, 52, Math.min(54, 1210 / name.length), "#fff8e3")}
      ${label("DVD", 953, 47, 38, "#fff8e3")}
      <g transform="translate(0 64)">
        <rect width="512" height="64" fill="#fff3d6"/>
        <rect width="70" height="64" fill="#192956"/>
        ${label("DVD", 35, 42, 27, "#fff7dc")}
        ${label(t, 235, 34 + size * 0.32, size, "#16182a")}
        ${bars}${label(code, 454, 57, 15, "#202433")}
      </g>
    </g>`;
  });
  await save(
    "VideoLabels.png",
    await sharp(svg(1024, 1536, rows.join("")))
      .png()
      .toBuffer(),
  );
}

export async function textures(save: Save) {
  seed = 199812;
  const p = (2 * Math.PI) / 512;
  const pile = pixels((x, y) =>
    grain([31, 48, 101], random() * 41 - 20 + Math.sin(x * p * 89) * 4 + 5 * Math.sin(y * p * 38)),
  );
  let pattern = "";
  for (let j = 0; j < 7; j++)
    for (let i = 0; i < 7; i++) {
      const color = ["#cf7b52", "#85a5bf", "#d1a85d", "#99608b", "#61809c"][Math.floor(random() * 5)];
      pattern +=
        '<g transform="translate(' +
        Math.floor(32 + i * 73 + random() * 12) +
        " " +
        Math.floor(32 + j * 73 + random() * 12) +
        ") rotate(" +
        Math.floor(random() * 360) +
        ')" fill="none" opacity=".73" stroke-width="3" stroke="' +
        color +
        '"><path d="' +
        [
          "M-16 0L0 -14L10 7Z",
          "M-17 7l9 -16 9 15 9 -16",
          "M-12 6q7 -21 17 -7t12 3",
          "M-13 5l14 -13m-6 15l14 -13",
        ][Math.floor(random() * 4)] +
        '"/><circle cx="16" cy="14" r="1.6"/></g>';
    }
  await save(
    "Pile.jpg",
    await pile
      .composite([{ input: svg(512, 512, pattern) }])
      .jpeg({ quality: 94 })
      .toBuffer(),
  );
  for (const [name, img] of [
    [
      "Oak",
      pixels((x, y) => {
        const w = x + 3 * Math.sin(y * p * 2 + x * p * 2) + 1.4 * Math.sin(y * p * 5);
        return grain(
          [164, 100, 52],
          Math.sin(p * w * 16) * 7 +
            Math.sin(p * w * 68) * 6 +
            random() * 21 -
            14 +
            Math.sin(p * w * 5) * 12,
        );
      }),
    ],
    [
      "Tile",
      pixels((x, y) => {
        const joint = Math.min(x % 128, y % 128);
        const streak = Math.sin(p * x * 7 + Math.sin(p * y * 5) + Math.sin(p * x * 14)) * 3;
        return grain(
          [205, 191, 169],
          joint === 0
            ? -69
            : joint === 1
              ? 8
              : streak +
                Math.sin(5 * Math.floor(x / 128) + Math.floor(y / 128)) * 7 +
                random() * 22 -
                13 -
                (random() < 0.018 ? 32 : 0),
        );
      }),
    ],
    [
      "Acoustic",
      pixels((x, y) =>
        grain(
          [205, 200, 189],
          Math.min(x % 256, y % 256) < 3 ? -65 : random() * 15 - 10 - (random() < 0.04 ? 58 : 0),
        ),
      ),
    ],
    ["Board", pixels(() => grain([221, 207, 179], random() * 23 - 14 - (random() < 0.04 ? 28 : 0)))],
    ["Jacket", pixels((x) => grain([238, 226, 198], Math.sin(p * x * 195) * 15 + random() * 11 - 7))],
  ] as const)
    await save(name + ".jpg", await img.jpeg({ quality: 94 }).toBuffer());
  const lettering = [
    ["OPEN   LATE", "#ff6148"],
    ["AFTER HOURS", "#7efffe"],
    ["MOONLIGHT  DINER", "#ffcb7d"],
    ["STEREO   CITY", "#97faff"],
    ["STAR   LANES", "#fc99b0"],
    ["PARAMOUNT   6", "#ffd577"],
    ["ACE   PHOTO", "#9af4ff"],
    ["JAZZ   RECORDS", "#ffb392"],
    ["P U L L", "#ffdf96"],
    ["NEXT   RETURN", "#fffdd6"],
  ];
  const ink = lettering
    .map(
      ([title, c], i) =>
        '<g transform="translate(' +
        (i % 2) * 768 +
        " " +
        Math.floor(i / 2) * 192 +
        ')"><rect width="768" height="192" fill="#111522"/><rect x="13" y="12" width="742" height="168" rx="27" stroke="' +
        c +
        '" stroke-width="5" fill="none"/>' +
        label(title, 384, 128, Math.min(118, 1110 / title.length), c) +
        "</g>",
    )
    .join("");
  await save(
    "Street.png",
    await sharp(svg(1536, 960, ink))
      .png()
      .toBuffer(),
  );
  let sheet = "";
  for (const [i, t] of signs.entries()) {
    const red = [7, 9, 10, 11, 22].includes(i),
      blue = [0, 3, 5, 6, 17, 23].includes(i),
      night = i === 16;
    const bg = red
      ? "#ac251a"
      : blue
        ? "#152d73"
        : night
          ? "#160e1c"
          : i >= 12 && i <= 15
            ? "#f4dfbc"
            : "#ffbd21";
    const fg = red ? "#ffebc2" : blue ? "#ffcd35" : night ? "#ff6d46" : "#121d48";
    const size = Math.min(108, 750 / t.length);
    const line =
      i === 0 || i === 3 || i === 9 || i === 8
        ? ""
        : '<rect x="9" y="9" width="494" height="110" rx="3" fill="none" stroke="' +
          fg +
          '" stroke-width="3"/>';
    sheet +=
      '<g transform="translate(' +
      (i % 3) * 512 +
      " " +
      Math.floor(i / 3) * 128 +
      ')"><rect width="512" height="128" fill="' +
      bg +
      '"/>' +
      line +
      '<g transform="translate(10 0) skewX(-9)">' +
      label(t, 256, 64 + size * 0.395, size, fg) +
      "</g></g>";
  }
  await save(
    "Signs.png",
    await sharp(svg(1536, 1024, sheet))
      .png()
      .toBuffer(),
  );
}
