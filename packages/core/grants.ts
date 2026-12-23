import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { component } from "./storage";
import { digest } from "./state";
import type { Hit, Target } from "./selection";
import { megaPath } from "./mega";
import { bookArchiveLimit } from "./books";
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const leaf = label.refine((s) => {
  try {
    return component(s) === s;
  } catch {
    return false;
  }
});
const volumeSidecar = /^volume-[A-Za-z0-9._-]{1,90}$/;
const positive = z.number().int().positive().safe();
const transport = z.discriminatedUnion("type", [
  z.object({ type: z.literal("local"), file: leaf }).strict(),
  z
    .object({
      type: z.literal("pixeldrain"),
      ids: z
        .array(z.string().regex(/^[a-z0-9_-]{4,32}$/i))
        .min(1)
        .max(3),
    })
    .strict(),
  z.object({ type: z.literal("mega"), path: z.string().max(400) }).strict(),
  z
    .object({
      type: z.literal("torrent"),
      hash: z.string().regex(/^[a-f0-9]{40}$/),
      file: leaf.optional(),
      index: z.number().int().nonnegative(),
      path: z.string().max(480),
    })
    .strict(),
]);
const rule = z
  .object({
    title: label,
    year: positive,
    kind: z.enum(["comic", "manga", "movie", "tv", "anime", "animeMovie"]),
    season: positive,
    unit: positive,
    issuer: label.optional(),
    authorized: z.literal(true),
    name: label,
    bytes: positive,
    sha256: hex,
    via: transport,
    sidecar: leaf.optional(),
    quality: z.number().int().min(0).max(1000).optional(),
    archive: z
      .object({
        member: label.optional(),
        format: z.enum(["zip", "rar", "cbr"]),
        sha256: hex.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((r, c) => {
    const problem = () => c.addIssue({ code: "custom", message: "BAD_MANIFEST" });
    const book = ["comic", "manga"].includes(r.kind);
    const mangaVolume = r.kind === "manga" && !!r.sidecar?.startsWith("volume-");
    const comicCollection = r.kind === "comic" && !!r.sidecar && volumeSidecar.test(r.sidecar);
    const volumeBacked = r.sidecar !== undefined && volumeSidecar.test(r.sidecar);
    if (book && r.bytes > bookArchiveLimit(mangaVolume || comicCollection)) problem();
    if (
      !book &&
      (r.archive ||
        (r.kind !== "movie" && !r.sidecar) ||
        (r.sidecar !== undefined && !r.sidecar.endsWith(".json")) ||
        r.via.type === "mega" ||
        r.via.type === "pixeldrain")
    )
      problem();
    if (book && r.sidecar && !volumeBacked) problem();
    if (r.archive?.member && !r.archive.sha256) problem();
    if (r.via.type === "mega")
      try {
        megaPath(r.via.path);
        if (r.archive) problem();
      } catch {
        problem();
      }
    if (r.via.type === "torrent") {
      if (r.via.file && !r.via.file.toLowerCase().endsWith(".torrent")) problem();
      try {
        for (const name of r.via.path.split(/[\\/]/)) component(name);
      } catch {
        problem();
      }
    }
  });
export type Grant = z.infer<typeof rule>;
export function manifest(value: unknown) {
  return z.array(rule).max(2000).parse(value);
}
export async function grants() {
  try {
    const file = ".runtime/sources.json";
    if ((await stat(file)).size > 2 * 1024 ** 2) throw Error("SIZE_LIMIT");
    return manifest(JSON.parse(await readFile(file, "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw Error("BAD_MANIFEST");
  }
}
export function authorizedHits(target: Target, entries: Grant[], hits: Hit[] = []): Hit[] {
  return entries
    .filter(
      (g) =>
        g.title === target.data.id &&
        g.year === target.data.year &&
        g.kind === target.data.kind &&
        g.season === target.season &&
        (target.units.includes(g.unit) ||
          ((g.kind === "manga" || g.kind === "comic") &&
            !!g.sidecar?.startsWith("volume-"))),
    )
    .flatMap((g): Hit[] => {
      const volume =
        (g.kind === "manga" || g.kind === "comic") && g.sidecar?.startsWith("volume-")
          ? target.volumes?.get(g.sidecar.slice(7))
          : undefined;
      if (
        ((g.kind === "manga" || g.kind === "comic") && g.sidecar && !volume) ||
        (g.kind === "manga" && target.data.volumesOnly && !volume)
      )
        return [];
      if (volume && (g.unit < volume.first || g.unit > volume.last)) return [];
      const chapters = volume
        ? Array.from({ length: volume.last - volume.first + 1 }, (_, i) => volume.first + i)
        : [g.unit];
      const coverage = chapters.filter((n) => target.units.includes(n));
      if (!coverage.length) return [];
      const requested = target.requested ?? target.units;
      const via = g.via;
      const source = hits.find((h) =>
        via.type === "torrent"
          ? h.infoHash === via.hash
          : via.type === "pixeldrain" && via.ids.some((i) => h.mirrors?.includes("pixeldrain:" + i)),
      );
      const grant = digest(JSON.stringify(g));
      return [
        {
          provider: via.type,
          ref: source?.ref ?? grant.slice(0, 16),
          origin: source?.provider,
          name: g.name,
          issuer: g.issuer,
          infoHash: via.type === "torrent" ? via.hash : undefined,
          seeds: source?.seeds,
          grant,
          volume,
          coverage,
          bytes: g.bytes,
          sha256: g.sha256,
          extra: !!g.archive?.member || chapters.some((n) => !requested.includes(n)),
          quality: g.quality,
        },
      ];
    });
}
