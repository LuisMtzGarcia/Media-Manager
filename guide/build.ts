import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import ts from "typescript";
import { Storage } from "../packages/core/storage";
import { digest } from "../packages/core/state";
import { video, comics, sources } from "./source";

async function assemble() {
  const storage = new Storage(),
    dir = ["Design", "After Hours"];
  const root = await storage.dir(dir);
  const path = await storage.dir([...dir, "References"]);
  const txt = (f: string) => readFile(join("guide", f), "utf8");
  const embed = async (name: string, type = "image/webp") =>
    "data:" + type + ";base64," + (await readFile(name)).toString("base64");
  const scene = async (name: string) =>
    "data:image/webp;base64," +
    (
      await sharp(join(root, name + ".png"))
        .webp({ quality: 91 })
        .toBuffer()
    ).toString("base64");
  const plates = await Promise.all(
    [...video, ...comics].map(async ([book, page, title, note], i) => {
      const shop = book === "rocket";
      const index = shop ? i - video.length : i;
      const file = join(path, shop ? "rocket-" + page + ".webp" : "video-" + (index + 1) + ".webp");
      const [source, link] = sources[book];
      return {
        title,
        note,
        src: await embed(file),
        shop,
        key: (shop ? "C" : "V") + String(index + 1).padStart(2, "0"),
        source: source + (shop ? " · Photo " + page : " · PDF p. " + page),
        link: link + (shop ? "" : "#page=" + page),
        group: shop
          ? "Shop archive"
          : book === "bill"
            ? "1991 tour"
            : book === "report"
              ? "1999 print"
              : "2000–01 comparison",
      };
    }),
  );
  const client = ts.transpileModule(await txt("client.ts"), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const values: Record<string, string> = {
    css: await txt("style.css"),
    client,
    plates: JSON.stringify(plates).replaceAll("<", "\\u003c"),
  };
  const calibration = await storage.dir([
    ...dir,
    "Calibration",
    process.argv[2] ?? "b9c528b1-ef55-4e85-a9dd-1eec90075391",
  ]);
  values.binary = (await readFile(join(calibration, "Calibration.glb"))).toString("base64");
  values.proof = await scene(
    join("Calibration", process.argv[2] ?? "b9c528b1-ef55-4e85-a9dd-1eec90075391", "Proof"),
  );
  values.threelicense = (await readFile("node_modules/three/LICENSE", "utf8"))
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;");
  const { build } = await import("vite");
  const bundle = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      minify: "esbuild",
      lib: { entry: "guide/lab.ts", formats: ["iife"], name: "AfterHoursLab" },
    },
  });
  const generated = Array.isArray(bundle) ? bundle[0] : bundle;
  if (!("output" in generated)) throw Error("Expected one offline JS bundle");
  const script = generated.output[0].code;
  values.viewer = script.replace(/<\/script/gi, "<\\/script");
  for (const key of ["video", "comics", "staff"]) values[key] = await scene(key);
  for (const k of ["anton", "dmsans"]) {
    values[k] = await embed(join(root, k + ".ttf"), "font/ttf");
    values[k + "license"] = (await readFile(join(root, k + "-OFL.txt"), "utf8"))
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;");
  }
  values.css =
    "@font-face{font-family:Anton;src:url(" +
    values.anton +
    ")}@font-face{font-family:DM;src:url(" +
    values.dmsans +
    ");font-weight:100 1000}" +
    values.css;
  const html = (await txt("index.html"))
    .replace('"@@plates@@"', () => values.plates)
    .replace(/(?:\/\*)?@@(\w+)@@(?:\*\/)?/g, (_, k) => {
      if (!values[k]) throw Error(k);
      return values[k];
    });
  const data = Buffer.from(html);
  const file = "After Hours - Field Guide " + digest(data).slice(0, 8) + ".html";
  console.log(await storage.publish(dir, file, data), data.length, "bytes");
}
assemble().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
