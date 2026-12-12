import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import type { Storage } from "./storage";
import { cues, language } from "./subtitles";
import { digest } from "./state";
import { bounded } from "./providers";
import { z } from "zod";
export async function align(storage: Storage, reference: string, original: string, runtime: number) {
  if (!Number.isFinite(runtime) || runtime <= 0 || runtime > 86400) throw Error("BAD_DURATION");
  const read = async (name: string) => {
    const file = await storage.intake(name);
    if (!name.endsWith(".srt") || file.bytes > 1024 ** 2) throw Error("BAD_SUBTITLE");
    const bytes = await readFile(file.path);
    return { path: file.path, times: cues(bytes.toString(), runtime + 90), hash: digest(bytes) };
  };
  const ref = await read(reference),
    track = await read(original);
  const temp = await storage.dir(["Processing"]);
  const output = join(temp, crypto.randomUUID() + ".srt");
  const tool = resolve(".tools/alass/alass-windows64");
  await promisify(execFile)(
    join(tool, "bin", "alass-cli.exe"),
    ["--disable-fps-guessing", ref.path, track.path, output],
    {
      windowsHide: true,
      cwd: temp,
      timeout: 60000,
      maxBuffer: 1024 ** 2,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: temp,
        TMP: temp,
        PATH: join(tool, "ffmpeg", "bin") + ";" + process.env.SystemRoot + "\\System32",
      },
    },
  );
  await storage.verify();
  const data = await readFile(output);
  const after = cues(data.toString().replace(/^\uFEFF/, ""), runtime);
  if (after.length !== track.times.length) throw Error("SUBTITLE_REVIEW");
  const errors = after
    .map((v, i) => Math.abs(v.start - (ref.times[i]?.start ?? -1000)) * 1000)
    .sort((a, b) => a - b);
  const p95 = Math.round(errors[Math.floor(errors.length * 0.95)]);
  const hash = digest(data);
  const path = await storage.publish(["Downloads", "Complete"], "aligned-" + hash + ".srt", data);
  return {
    path,
    hash,
    originalHash: track.hash,
    referenceHash: ref.hash,
    cues: after.length,
    p95StartDeltaMs: p95,
    review:
      ref.times.length !== after.length || p95 > 500
        ? "timing unreliable"
        : "check language and full dialogue coverage before binding",
  };
}
export class OpenSubtitles {
  constructor(
    private key = process.env.OPENSUBTITLES_KEY,
    private token = process.env.OPENSUBTITLES_TOKEN,
    private http: typeof fetch = fetch,
  ) {}
  private async call(path: string, payload?: object) {
    if (!this.key) throw Error("SUBTITLE_CONFIG");
    const headers: Record<string, string> = {
      "Api-Key": this.key,
      "User-Agent": "MediaManager v1.0",
      "Content-Type": "application/json",
    };
    if (this.token) headers.Authorization = "Bearer " + this.token;
    const res = await this.http("https://api.opensubtitles.com/api/v1/" + path, {
      headers,
      redirect: "error",
      method: payload ? "POST" : "GET",
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    return JSON.parse((await bounded(res, 2 ** 21)).toString());
  }
  async search(tmdb: string, release: string) {
    if (!/^\d+$/.test(tmdb) || !release) throw Error("BAD_QUERY");
    const data = await this.call(
      "subtitles?tmdb_id=" + tmdb + "&languages=en,es,es-419&foreign_parts_only=exclude",
    );
    const rows = z
      .array(
        z.object({
          attributes: z.object({
            language: z.string(),
            release: z.string().nullish(),
            foreign_parts_only: z.boolean().optional(),
            files: z.array(z.object({ file_id: z.number(), file_name: z.string() })),
          }),
        }),
      )
      .parse(data.data);
    return rows
      .flatMap(({ attributes: a }) =>
        a.foreign_parts_only
          ? []
          : a.files
              .filter((f) => !/forced|signs.only/i.test(f.file_name))
              .map((f) => ({
                id: f.file_id,
                language: language(a.language),
                release: a.release,
                exact: a.release?.toLowerCase() === release.toLowerCase(),
              })),
      )
      .filter((x) => x.language !== "unknown")
      .sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) ||
          Number(b.language === "es-419") - Number(a.language === "es-419"),
      )
      .slice(0, 15);
  }
  async get(storage: Storage, id: number, duration: number) {
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(duration) || duration <= 0)
      throw Error("BAD_QUERY");
    const { link } = await this.call("download", { file_id: id, sub_format: "srt" });
    const url = new URL(link);
    if (
      url.protocol !== "https:" ||
      !/^([a-z0-9-]+\.)*opensubtitles\.(com|org)$/.test(url.hostname) ||
      url.port ||
      url.username ||
      url.password
    )
      throw Error("UNSAFE_LINK");
    const bytes = await bounded(
      await this.http(url, { redirect: "error", signal: AbortSignal.timeout(15000) }),
      2 ** 20,
    );
    const times = cues(new TextDecoder("utf-8", { fatal: true }).decode(bytes), duration + 90);
    const hash = digest(bytes);
    const path = await storage.publish(
      ["Downloads", "Complete"],
      "opensubtitles-" + id + "-" + hash + ".srt",
      bytes,
    );
    return { path, hash, cues: times.length, status: "review" };
  }
}
