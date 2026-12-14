import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Storage } from "../../packages/core/storage";
import { digest } from "../../packages/core/state";
async function main() {
  const { build } = await import("vite");
  const output = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      minify: "esbuild",
      lib: { entry: "guide/motion/browser.ts", formats: ["iife"], name: "RigTest" },
    },
  });
  const file = Array.isArray(output) ? output[0] : output;
  if (!("output" in file)) throw Error("No browser bundle");
  const dir = ["Design", "After Hours"];
  const storage = new Storage(),
    path = await storage.dir(dir);
  const src = (file: string) => readFile(join("guide/motion", file), "utf8");
  let styles = await src("course.css");
  let license = await readFile("node_modules/three/LICENSE", "utf8");
  for (const [name, font] of [
    ["anton", "Anton"],
    ["dmsans", "DM"],
  ]) {
    const data = await readFile(join(path, name + ".ttf"));
    styles +=
      "@font-face{font-family:" +
      font +
      ";src:url(data:font/ttf;base64," +
      data.toString("base64") +
      ")}";
    license += "\n" + (await readFile(join(path, name + "-OFL.txt"), "utf8"));
  }
  const page = (await src("course.html"))
    .replace("/*STYLE*/", () => styles)
    .replace("/*APP*/", () => file.output[0].code.replace(/<\/script/gi, "<\\/script"))
    .replace("LICENSE", () => license.replaceAll("&", "&amp;").replaceAll("<", "&lt;"));
  const key = digest(page).slice(0, 8);
  console.log(
    await storage.publish(dir, "After Hours - Motion " + key + ".html", Buffer.from(page)),
    digest(page),
  );
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
