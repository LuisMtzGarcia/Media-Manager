// Operator-only reference extraction. Use only the credited archival sources in source.ts.
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import sharp from "sharp";
import { Storage } from "../packages/core/storage";
import { comics, sources, video } from "./source";

async function main() {
  const storage = new Storage(),
    dir = ["Design", "After Hours"];
  const root = await storage.dir(dir, true);
  const output = [...dir, "References"];
  const print = async (file: string, image: sharp.Sharp) => {
    const data = await image
      .resize({ width: 640, height: 520, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 79 })
      .toBuffer();
    await storage.publish(output, file + ".webp", data);
  };
  const link = sources.rocket[1];
  const response = await fetch(link, { signal: AbortSignal.timeout(20000), redirect: "error" });
  if (!response.ok) throw Error("Archive " + response.status);
  const html = await response.text();
  for (const [, num] of comics) {
    const path = html.match(
      new RegExp("/_astro/rocket_comics_" + num + "[.][a-zA-Z0-9_-]+[.]webp"),
    )?.[0];
    if (!path) throw Error("Archive format changed at " + num);
    const r = await fetch(new URL(path, link), {
      redirect: "error",
      signal: AbortSignal.timeout(22000),
    });
    if (!r.ok) throw Error("Plate " + num + " HTTP " + r.status);
    await print(
      "rocket-" + num,
      sharp(Buffer.from(await r.arrayBuffer()), { limitInputPixels: 24000000 }),
    );
    await wait(350);
  }
  console.log(comics.length + " shop plates");
  const pages = new Map<string, Buffer>();
  for (const [i, [key, num, , , rect]] of video.entries()) {
    const path = join(root, key + ".pdf");
    const cached = key + num;
    if (!pages.has(cached)) {
      const data = await readFile(path);
      if (data.subarray(0, 4).toString() !== "%PDF")
        throw Error("Missing research copy of " + sources[key][1]);
      const buf = execFileSync(
        "pdftoppm.exe",
        ["-f", String(num), "-l", String(num), "-scale-to", "2100", "-singlefile", "-png", path],
        { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 24 * 1024 * 1024, windowsHide: true },
      );
      pages.set(cached, buf);
    }
    const bytes = pages.get(cached);
    if (!bytes) throw Error("PDF page missing");
    const image = sharp(bytes);
    const { width: w, height: h } = await image.metadata();
    if (!rect) throw Error("Missing reference coordinates");
    const [x, y, a, b] = rect;
    await print(
      "video-" + (i + 1),
      image.extract({
        left: Math.floor(x * w),
        top: Math.floor(y * h),
        width: Math.floor(a * w),
        height: Math.floor(b * h),
      }),
    );
  }
  console.log(video.length + " video plates");
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
