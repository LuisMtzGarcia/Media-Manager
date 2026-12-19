import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Title } from "./catalog";
import { bookPath, inspectBook } from "./books";
import { type State, digest } from "./state";
import { component, fileHash, type Storage } from "./storage";
import { inspectVideo } from "./video";
import { cues, language } from "./subtitles";
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const track = z
  .object({
    name: z
      .string()
      .max(120)
      .regex(/\.srt$/i),
    hash,
    language: z.string().max(12),
    full: z.literal(true),
    forced: z.literal(false),
    verifiedDriftMs: z.number().min(-500).max(500),
  })
  .strict();
export const evidence = z.object({ verifiedFor: hash, tracks: z.array(track).min(2).max(4) }).strict();
type Evidence = z.infer<typeof evidence>;
type Target = { id: string; data: Title; unit: number; season: number };
export type Authorized = {
  volume_number?: number;
  hash: string;
  source_name: string;
  size_bytes: string;
  evidence: Evidence | null;
};
export function videoPath(t: Title, season: number, unit: number) {
  const category = { tv: "TV Shows", movie: "Movies", anime: "Anime Shows", animeMovie: "Anime Movies" }[
    t.kind as "tv" | "movie" | "anime" | "animeMovie"
  ];
  if (!category) throw Error("WRONG_KIND");
  const slug = component(t.name.replace(/[?<>:"/\\|*]/g, " -").trim() + " (" + t.year + ")");
  const num = (n: number) => String(n).padStart(2, "0");
  const episodic = t.kind === "tv" || t.kind === "anime";
  return {
    parts: ["Library", category, slug, ...(episodic ? ["Season " + num(season)] : [])],
    stem: slug + (episodic ? " - S" + num(season) + "E" + num(unit) : ""),
  };
}
export async function preview(storage: Storage, name: string) {
  const { path, bytes } = await storage.intake(name);
  if (/\.cbz$/i.test(name) && bytes <= 128 * 2 ** 20) {
    const data = await readFile(path);
    const { info, pages } = await inspectBook(data);
    return {
      hash: digest(data),
      bytes,
      series: String(info.Series).slice(0, 100),
      number: info.Number,
      year: info.Year,
      pages,
    };
  }
  if (/\.mkv$/i.test(name))
    return { hash: await fileHash(path), bytes, report: await inspectVideo(path, []) };
  if (/\.srt$/i.test(name) && bytes <= 2 ** 20) return { hash: await fileHash(path), bytes };
  throw Error("UNSUPPORTED_FORMAT");
}
export function validateIdentity(
  t: Title,
  n: number,
  info: { Series: unknown; Number: unknown; Year: unknown; LanguageISO?: unknown },
) {
  if (
    info.Series !== t.name ||
    info.Number !== n ||
    info.Year !== t.year ||
    (t.kind === "manga" && info.LanguageISO !== "en")
  )
    throw Error("BAD_METADATA");
}
export async function verifiedTracks(
  storage: Storage,
  input: Evidence | null,
  release: string,
  duration: number,
) {
  const manifest = evidence.parse(input);
  if (manifest.verifiedFor !== release) throw Error("STALE_EVIDENCE");
  const result = [];
  const seen = new Set<string>();
  for (const item of manifest.tracks) {
    const tag = language(item.language);
    if (
      tag === "unknown" ||
      seen.has(tag) ||
      seen.has(item.hash) ||
      /forced|signs.only/i.test(item.name)
    )
      throw Error("SUBTITLE_REVIEW");
    seen.add(tag);
    seen.add(item.hash);
    const file = await storage.intake(item.name);
    if (file.bytes > 1024 ** 2) throw Error("SUBTITLE_REVIEW");
    const data = await readFile(file.path);
    if (digest(data) !== item.hash) throw Error("STALE_EVIDENCE");
    const times = cues(new TextDecoder("utf-8", { fatal: true }).decode(data), duration);
    if (
      times.length < Math.max(2, duration / 90) ||
      times[0].start > duration * 0.35 ||
      times[times.length - 1].end < duration * 0.65
    )
      throw Error("SUBTITLE_REVIEW");
    result.push({
      data,
      tag,
      track: {
        language: tag,
        full: item.full,
        forced: item.forced,
        driftMs: item.verifiedDriftMs,
        confidence: 1,
        release,
      },
    });
  }
  return result;
}
// A retry can outlive the staged files. Only the published pair and its original
// approval can establish that the captions still belong to this release.
export async function verifyPublishedTracks(
  storage: Storage,
  target: Target,
  filename: string,
  hash: string,
  source: Pick<Authorized, "hash" | "evidence">,
) {
  const parsed = evidence.safeParse(source.evidence);
  if (!parsed.success || parsed.data.verifiedFor !== hash || source.hash !== hash)
    throw Error("STALE_EVIDENCE");
  const { parts, stem } = videoPath(target.data, target.season, target.unit);
  const dir = await storage.dir(parts);
  if (join(dir, stem + ".mkv") !== filename) throw Error("CHECKSUM");
  const languages = new Set<string>();
  const hashes = new Set<string>();
  for (const item of parsed.data.tracks) {
    const tag = language(item.language);
    if (tag === "unknown" || languages.has(tag) || hashes.has(item.hash)) throw Error("SUBTITLE_REVIEW");
    languages.add(tag);
    hashes.add(item.hash);
    const path = join(dir, component(stem + "." + tag + ".srt"));
    const stat = await lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (
      !stat?.isFile() ||
      stat.size > 2 ** 20 ||
      stat.nlink !== 1 ||
      (await fileHash(path)) !== item.hash
    )
      throw Error("SUBTITLE_REVIEW");
  }
  if (!languages.has("en") || !(languages.has("es") || languages.has("es-419")))
    throw Error("SUBTITLE_REVIEW");
}
export async function prepare(storage: Storage, a: Target, source: Authorized, publish: boolean) {
  const t = a.data;
  const { path, bytes } = await storage.intake(source.source_name);
  if (bytes !== Number(source.size_bytes) || (await fileHash(path)) !== source.hash)
    throw Error("CHECKSUM");
  if (t.kind === "comic" || t.kind === "manga") {
    if (bytes > 128 * 2 ** 20 || !source.source_name.toLowerCase().endsWith(".cbz"))
      throw Error("BAD_MANIFEST");
    const data = await readFile(path);
    if (digest(data) !== source.hash) throw Error("CHECKSUM");
    const { info, cover, pages } = await inspectBook(data);
    const number = source.volume_number ?? a.unit;
    validateIdentity(t, number, info);
    const dest = bookPath({ ...t, volumesOnly: !!source.volume_number }, number);
    const report = { pages, language: info.LanguageISO === "en" ? "en" : "other" };
    if (publish) await storage.publish(["Artwork", dest.parts[2]], dest.stem + ".jpg", cover);
    return {
      hash: source.hash,
      bytes,
      report,
      filename: publish ? await storage.publish(dest.parts, dest.name, data) : path,
    };
  }
  if (!/\.mkv$/i.test(source.source_name)) throw Error("BAD_MANIFEST");
  const base = await inspectVideo(path, []);
  if (base.action !== "preserve") throw Error("DV_REVIEW");
  const subs = await verifiedTracks(storage, source.evidence, source.hash, base.duration);
  const report = await inspectVideo(
    path,
    subs.map((s) => s.track),
    source.hash,
  );
  if (!report.ready) throw Error("SUBTITLE_REVIEW");
  if (t.kind.startsWith("anime") && !report.audio.some((x) => /^(ja|jpn)$/i.test(x.language ?? "")))
    throw Error("AUDIO_REVIEW");
  const { parts, stem } = videoPath(t, a.season, a.unit);
  if (publish)
    for (const sub of subs) await storage.publish(parts, stem + "." + sub.tag + ".srt", sub.data);
  const filename = publish
    ? await storage.publishLarge(parts, stem + ".mkv", source.source_name, bytes, source.hash)
    : path;
  return { hash: source.hash, bytes, report, filename };
}
export async function bind(
  state: State,
  storage: Storage,
  id: string,
  name: string,
  expected: string,
  sidecar?: string,
  approval?: {
    request: string;
    key: string;
    revision: number;
    actor: string;
    kind: string;
    identity?: string;
    hash?: string;
  },
) {
  z.uuid().parse(id);
  hash.parse(expected);
  const a = (
    await state.pool.query<Target>(
      "select a.id,t.data,a.season,a.unit from assets a join titles t on a.title=t.id where a.id=$1 and a.state='needs_source'",
      [id],
    )
  ).rows[0];
  if (!a || a.data.generated || a.data.retired) throw Error("NOT_REQUESTED");
  const { bytes } = await storage.intake(name);
  let proof: Evidence | null = null;
  if (sidecar && !sidecar.startsWith("volume-")) {
    const file = await storage.intake(sidecar);
    if (!sidecar.endsWith(".json") || file.bytes > 16384) throw Error("BAD_MANIFEST");
    proof = evidence.parse(JSON.parse(await readFile(file.path, "utf8")));
  }
  const edition =
    sidecar?.startsWith("volume-") && a.data.kind === "manga" ? sidecar.slice(7) : undefined;
  const volume = edition
    ? (
        await state.pool.query(
          "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2 and format='volume' and (language='en' or language like 'en-%') and $3 between first_unit and last_unit and released<=current_date",
          [a.data.id, edition, a.unit],
        )
      ).rows[0]
    : undefined;
  if ((edition && !volume?.volume_number) || (a.data.volumesOnly && !volume))
    throw Error("VOLUME_REQUIRED");
  const source = {
    volume_number: volume?.volume_number,
    source_name: name,
    size_bytes: String(bytes),
    hash: expected,
    evidence: proof,
  };
  await prepare(storage, a, source, false);
  await state.tx(async (db) => {
    if (approval) {
      const gate = await db.query(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s join discoveries d on s.request=d.request join requests r on r.id=s.request join titles t on t.id=r.title where s.request=$1 and s.revision=$2 and (s.enabled or d.accepted) and s.phase not in ('cancelled','expired','complete','processing') and s.expires>now() and r.actor=$4 and d.key=$3 and d.attempt=s.attempt and not d.rejected and (d.accepted or exists(select 1 from trusted_sources where actor=$4 and kind=$5 and identity=$6)) and t.data->>'kind'=$5 and ($7::text is null or d.release->>'infoHash'=$7) for update of s,d",
        [
          approval.request,
          approval.revision,
          approval.key,
          approval.actor,
          approval.kind,
          approval.identity,
          approval.hash ?? null,
        ],
      );
      const consent = gate.rows[0];
      if (
        !consent ||
        consent.title !== a.data.id ||
        consent.season !== a.season ||
        !consent.units.includes(a.unit) ||
        (consent.release.extra && !consent.pack)
      )
        throw Error("SEARCH_CHANGED");
      if (volume) {
        const stated = consent.release.volume;
        if (
          !stated ||
          stated.first !== volume.first_unit ||
          stated.last !== volume.last_unit ||
          stated.number !== volume.volume_number ||
          stated.last - stated.first > 500
        )
          throw Error("SEARCH_CHANGED");
        const requested = new Set<number>(consent.units);
        const extras = Array.from(
          { length: stated.last - stated.first + 1 },
          (_, i) => stated.first + i,
        ).filter((n) => !requested.has(n));
        if (extras.length) {
          if (!consent.pack || !consent.release.extra) throw Error("COVERAGE_NOT_REQUESTED");
          // Record permitted chapters for reuse, without creating requests or changing anyone's reading progress.
          await db.query(
            "insert into assets(title,season,unit,state) select $1,$2,n,'needs_source' from unnest($3::int[]) n on conflict do nothing",
            [a.data.id, a.season, extras],
          );
        }
      }
    }
    if (volume) {
      const rows = await db.query(
        "select unit,state from assets where title=$1 and season=$2 and unit between $3 and $4 order by unit for update",
        [a.data.id, a.season, volume.first_unit, volume.last_unit],
      );
      if (
        rows.rowCount !== volume.last_unit - volume.first_unit + 1 ||
        rows.rows.some((r) => !["available", "needs_source"].includes(r.state))
      )
        throw Error("COVERAGE_NOT_REQUESTED");
      await db.query(
        "update assets set state='covered',covered_by=$1 where title=$2 and season=$3 and unit between $4 and $5 and id<>$1 and state='needs_source'",
        [id, a.data.id, a.season, volume.first_unit, volume.last_unit],
      );
    }
    const updated = await db.query(
      "update assets set state='queued',changed=now(),retry_at=now() where id=$1 and state='needs_source' and not exists(select 1 from assets where hash=$2)",
      [id, expected],
    );
    if (!updated.rowCount) throw Error("DUPLICATE");
    await db.query(
      "insert into sources(asset,hash,source_name,size_bytes,evidence,volume_number,edition_id) values($1,$2,$3,$4,$5,$6,$7)",
      [id, expected, name, bytes, proof ?? {}, volume?.volume_number, edition],
    );
  });
  return { id, status: "queued" };
}
