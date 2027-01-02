import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { titleBookStatus, type Title } from "./catalog";
import { isMangaEditionAssetUnit, mangaEditionAssetUnit } from "./manga";
import { bookArchiveLimit, bookPath, inspectBook } from "./books";
import { type State, digest } from "./state";
import {
  boundedComponent,
  component,
  fileHash,
  readBoundedFile,
  rememberVerifiedHash,
  verifiedFileHash,
  type MoveJournal,
  type Storage,
} from "./storage";
import { inspectVideo } from "./video";
import { cues, language } from "./subtitles";
import {
  requiredSubtitleLanguages,
  subtitleLanguagesPresent,
  type SubtitleLanguage,
} from "./movie-preferences";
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
export const evidence = z.object({ verifiedFor: hash, tracks: z.array(track).min(1).max(4) }).strict();
type Evidence = z.infer<typeof evidence>;
export type RequiredLanguage = SubtitleLanguage;
export type PendingSubtitles = {
  status: "pending";
  verifiedFor: string;
  languages: RequiredLanguage[];
};
export type PendingSubtitleEvidence = { pendingSubtitles: PendingSubtitles };
const pendingSubtitles = z
  .object({
    status: z.literal("pending"),
    verifiedFor: hash,
    languages: z
      .array(z.enum(["en", "es"]))
      .min(1)
      .max(2)
      .refine((items) => new Set(items).size === items.length),
  })
  .strict();
const pendingEvidence = z.object({ pendingSubtitles }).strict();
export function pendingSubtitleWork(
  verifiedFor: string,
  languages: RequiredLanguage[] = requiredSubtitleLanguages(),
): PendingSubtitleEvidence {
  return {
    pendingSubtitles: {
      status: "pending",
      verifiedFor,
      languages: [...languages],
    },
  };
}
export function pendingSubtitleWorkOf(value: unknown): PendingSubtitles | undefined {
  const parsed = pendingEvidence.safeParse(value);
  return parsed.success ? parsed.data.pendingSubtitles : undefined;
}
export function subtitleSkippable(error: unknown) {
  if (error instanceof z.ZodError) return true;
  if (!(error instanceof Error)) return false;
  if (error.message === "VOLUME_OFFLINE" || error.message === "LOW_SPACE") return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "VOLUME_OFFLINE" || code === "LOW_SPACE") return false;
  if (
    error.name === "TypeError" ||
    error.name === "SyntaxError" ||
    [
      "SUBTITLE_REVIEW",
      "STALE_EVIDENCE",
      "SUBTITLE_INVALID",
      "SUBTITLE_DRIFT",
      "BAD_MANIFEST",
      "ENOENT",
      "UNSAFE_FILE",
      "UNSAFE_PATH",
    ].includes(error.message)
  )
    return true;
  return (
    typeof code === "string" &&
    ["ENOENT", "EACCES", "EPERM", "UNSAFE_FILE", "UNSAFE_PATH"].includes(code)
  );
}
export async function readSubtitleProof(storage: Storage, sidecar: string) {
  if (sidecar.startsWith("volume-")) return null;
  const file = await storage.intake(sidecar);
  if (!sidecar.endsWith(".json") || file.bytes > 16384) throw Error("BAD_MANIFEST");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file.path, "utf8"));
  } catch {
    throw Error("BAD_MANIFEST");
  }
  return evidence.parse(parsed);
}
export type SubtitleEvidenceInput = Evidence | PendingSubtitleEvidence | null;
type Target = { id: string; data: Title; unit: number; season: number };
export type Authorized = {
  volume_number?: number;
  hash: string;
  source_name: string;
  size_bytes: string;
  evidence: SubtitleEvidenceInput;
  moved_to?: string | null;
};
async function sourceFile(storage: Storage, source: Authorized) {
  try {
    return await storage.intake(source.source_name);
  } catch (error) {
    const code =
      (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : "");
    if (code !== "ENOENT" && code !== "UNSAFE_FILE" && code !== "UNSAFE_PATH") throw error;
    if (source.moved_to) return storage.existing(source.moved_to);
    throw error;
  }
}
export function videoPath(t: Title, season: number, unit: number) {
  const category = { tv: "TV Shows", movie: "Movies", anime: "Anime Shows", animeMovie: "Anime Movies" }[
    t.kind as "tv" | "movie" | "anime" | "animeMovie"
  ];
  if (!category) throw Error("WRONG_KIND");
  const base = t.name.replace(/[?<>:"/\\|*]/g, " -").trim() + " (" + t.year + ")";
  const num = (n: number) => String(n).padStart(2, "0");
  const episodic = t.kind === "tv" || t.kind === "anime";
  const suffix = episodic ? " - S" + num(season) + "E" + num(unit) : "";
  const maxSlug = 120 - suffix.length - ".es-419.srt".length;
  const oldMax = 120 - suffix.length - ".mkv".length;
  const slug =
    base.length <= oldMax
      ? component(base)
      : boundedComponent(base, maxSlug, [t.id, t.kind, t.name, t.year].join("|"));
  return {
    parts: ["Library", category, slug, ...(episodic ? ["Season " + num(season)] : [])],
    stem: slug + suffix,
  };
}
export async function preview(storage: Storage, name: string, options?: { mangaVolume?: boolean }) {
  const { path, bytes } = await storage.intake(name);
  const mangaVolume = options?.mangaVolume === true;
  if (/\.cbz$/i.test(name) && bytes > 0 && bytes <= bookArchiveLimit(mangaVolume)) {
    const data = await readBoundedFile(path);
    const { info, pages } = await inspectBook(data, { mangaVolume });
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
export function movieSubtitleRule(kind: string) {
  return kind === "movie" || kind === "animeMovie";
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
  const { parts, stem } = videoPath(target.data, target.season, target.unit);
  const dir = await storage.dir(parts);
  if (join(dir, stem + ".mkv") !== filename) throw Error("CHECKSUM");
  const pending = pendingSubtitleWorkOf(source.evidence);
  if (pending) {
    if (!movieSubtitleRule(target.data.kind) || pending.verifiedFor !== hash || source.hash !== hash)
      throw Error("STALE_EVIDENCE");
    return "pending" as const;
  }
  const parsed = evidence.safeParse(source.evidence);
  if (!parsed.success || parsed.data.verifiedFor !== hash || source.hash !== hash)
    throw Error("STALE_EVIDENCE");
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
  if (!languages.has("en")) throw Error("SUBTITLE_REVIEW");
  return "verified" as const;
}
export async function prepare(
  storage: Storage,
  a: Target,
  source: Authorized,
  publish: boolean,
  options?: {
    requiredLanguages?: readonly RequiredLanguage[];
    journal?: MoveJournal;
    asset?: string;
  },
) {
  const t = a.data;
  const required = options?.requiredLanguages ?? requiredSubtitleLanguages();
  const { path, bytes } = await sourceFile(storage, source);
  if (bytes !== Number(source.size_bytes)) throw Error("CHECKSUM");
  if (t.kind === "comic" || t.kind === "manga") {
    const volumeBacked =
      t.kind === "comic"
        ? source.volume_number !== undefined
        : source.volume_number !== undefined || t.volumesOnly === true;
    if (bytes > bookArchiveLimit(volumeBacked) || !source.source_name.toLowerCase().endsWith(".cbz"))
      throw Error("BAD_MANIFEST");
    const data = await readBoundedFile(path);
    if (digest(data) !== source.hash) throw Error("CHECKSUM");
    await rememberVerifiedHash(path, source.hash);
    const { info, cover, pages } = await inspectBook(data, { mangaVolume: volumeBacked });
    const number = source.volume_number ?? a.unit;
    validateIdentity(t, number, info);
    const dest = bookPath({ ...t, volumesOnly: !!source.volume_number }, number);
    const report = { pages, language: info.LanguageISO === "en" ? "en" : "other" };
    if (publish) await storage.publish(["Artwork", dest.parts[2]], dest.stem + ".jpg", cover);
    return {
      hash: source.hash,
      bytes,
      report,
      filename: publish
        ? await storage.moveFileTo(dest.parts, dest.name, path, bytes, source.hash, {
            ...(options?.journal ? { journal: options.journal } : {}),
            ...(options?.asset ? { asset: options.asset } : {}),
          })
        : path,
      subtitleEvidence: null,
    };
  }
  if (!/\.mkv$/i.test(source.source_name)) throw Error("BAD_MANIFEST");
  const base = await inspectVideo(path, []);
  if (base.action !== "preserve") throw Error("DV_REVIEW");
  const movie = movieSubtitleRule(t.kind);
  let proof: Evidence | null = null;
  let subs: Awaited<ReturnType<typeof verifiedTracks>> = [];
  let pending: PendingSubtitles | null = null;
  if (movie) {
    const recorded = pendingSubtitleWorkOf(source.evidence);
    if (recorded) {
      if (recorded.verifiedFor !== source.hash) throw Error("STALE_EVIDENCE");
      pending = { ...recorded, languages: [...required] };
    } else if (source.evidence !== null) {
      try {
        const parsed = evidence.parse(source.evidence);
        if (parsed.verifiedFor !== source.hash) throw Error("STALE_EVIDENCE");
        const verified = await verifiedTracks(storage, parsed, source.hash, base.duration);
        const tags = new Set(verified.map((item) => item.tag));
        if (!subtitleLanguagesPresent(tags, required)) throw Error("SUBTITLE_REVIEW");
        subs = verified;
        proof = parsed;
      } catch (error) {
        if (!subtitleSkippable(error)) throw error;
        pending = pendingSubtitleWork(source.hash, [...required]).pendingSubtitles;
      }
    } else {
      pending = pendingSubtitleWork(source.hash, [...required]).pendingSubtitles;
    }
  } else {
    const parsed = evidence.safeParse(source.evidence);
    if (!parsed.success) throw Error("SUBTITLE_REVIEW");
    subs = await verifiedTracks(storage, parsed.data, source.hash, base.duration);
    const tags = new Set(subs.map((item) => item.tag));
    if (!subtitleLanguagesPresent(tags, required)) throw Error("SUBTITLE_REVIEW");
    proof = parsed.data;
  }
  const inspected = await inspectVideo(
    path,
    subs.map((s) => s.track),
    source.hash,
    required,
  );
  const report = pending
    ? {
        ...inspected,
        ready: false,
        subtitles: {
          ...inspected.subtitles,
          ready: false,
          missing: [...pending.languages],
        },
        pendingSubtitles: {
          status: "pending" as const,
          verifiedFor: source.hash,
          languages: [...pending.languages],
        },
      }
    : inspected;
  if (!movie && !report.ready) throw Error("SUBTITLE_REVIEW");
  if (t.kind.startsWith("anime") && !report.audio.some((x) => /^(ja|jpn)$/i.test(x.language ?? "")))
    throw Error("AUDIO_REVIEW");
  const actual = await verifiedFileHash(path);
  if (actual !== source.hash) throw Error("CHECKSUM");
  const { parts, stem } = videoPath(t, a.season, a.unit);
  if (publish)
    for (const sub of subs) await storage.publish(parts, stem + "." + sub.tag + ".srt", sub.data);
  const filename = publish
    ? await storage.moveFileTo(parts, stem + ".mkv", path, bytes, source.hash, {
        ...(options?.journal ? { journal: options.journal } : {}),
        ...(options?.asset ? { asset: options.asset } : {}),
      })
    : path;
  return {
    hash: source.hash,
    bytes,
    report,
    filename,
    subtitleEvidence: proof ?? (pending ? pendingSubtitleWork(source.hash, pending.languages) : null),
  };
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
    file?: string;
    volume?: { number: number; first: number; last: number; edition: string };
    wholeEdition?: {
    id: string;
    volume: number;
    volumes: number;
    rawHash?: string;
    rawRelative?: string;
  };
    subtitlePreference?: unknown;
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
  const whole = approval?.wholeEdition;
  if (whole) {
    const expectedUnit =
      a.data.kind === "manga" && titleBookStatus(a.data) === "finished"
        ? mangaEditionAssetUnit(String(approval?.hash ?? ""), whole.volume)
        : undefined;
    if (
      !expectedUnit ||
      !isMangaEditionAssetUnit(a.unit) ||
      a.unit !== expectedUnit ||
      !Number.isSafeInteger(whole.volumes) ||
      whole.volumes < 1 ||
      whole.volume < 1 ||
      whole.volume > whole.volumes
    )
      throw Error("BAD_MANIFEST");
  }
  const { bytes } = await storage.intake(name);
  let proof: Evidence | null = null;
  if (sidecar && !sidecar.startsWith("volume-")) {
    try {
      proof = await readSubtitleProof(storage, sidecar);
    } catch (error) {
      if (!movieSubtitleRule(a.data.kind) || !subtitleSkippable(error)) throw error;
      proof = null;
    }
  }
  const edition =
    sidecar?.startsWith("volume-") &&
    (a.data.kind === "manga" || a.data.kind === "comic")
      ? sidecar.slice(7)
      : undefined;
  if (edition && !/^[A-Za-z0-9._-]{1,90}$/.test(edition)) throw Error("BAD_MANIFEST");
  let volume = edition
    ? (
        await state.pool.query(
          a.data.kind === "comic"
            ? "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2 and format='collection' and (language='en' or language like 'en-%') and $3 between first_unit and last_unit and released<=current_date"
            : "select volume_number,first_unit,last_unit from editions where title=$1 and id=$2 and format='volume' and (language='en' or language like 'en-%') and $3 between first_unit and last_unit and released<=current_date",
          [a.data.id, edition, a.unit],
        )
      ).rows[0]
    : undefined;
  // GetComics-stated collection runs are accepted from the approved plan even
  // without a verified catalog row. Only approval-backed listing editions with
  // a matching encoded range qualify; all wrong-run checks still apply below.
  const listed = a.data.kind === "comic" ? approval?.volume : undefined;
  const listing =
    listed && edition && listed.edition === edition
      ? (/^listing-(?:tpb|omnibus|compendium|hardcover|collection)-(\d+)-(\d+)$/.exec(edition) ??
        (edition.startsWith("listing-edition-")
          ? ([edition, String(listed.first), String(listed.last)] as unknown as RegExpExecArray)
          : null))
      : null;
  if (
    !volume &&
    listed &&
    listing &&
    Number.isSafeInteger(listed.number) &&
    listed.number > 0 &&
    Number.isSafeInteger(listed.first) &&
    Number.isSafeInteger(listed.last) &&
    listed.first >= 0 &&
    listed.last >= listed.first &&
    listed.last - listed.first <= 500 &&
    listing[1] === String(listed.first) &&
    listing[2] === String(listed.last)
  ) {
    volume = {
      volume_number: listed.number,
      first_unit: listed.first,
      last_unit: listed.last,
    };
  }
  if (!whole && ((edition && !volume?.volume_number) || (a.data.volumesOnly && !volume)))
    throw Error("VOLUME_REQUIRED");
  const source = {
    volume_number: whole?.volume ?? volume?.volume_number,
    source_name: name,
    size_bytes: String(bytes),
    hash: expected,
    evidence: proof,
  };
  let subtitlePreference = approval?.subtitlePreference;
  if (
    subtitlePreference === undefined &&
    approval?.request &&
    ["movie", "tv", "anime", "animeMovie"].includes(a.data.kind)
  ) {
    subtitlePreference = (
      await state.pool.query("select subtitle_preference from requests where id=$1", [approval.request])
    ).rows[0]?.subtitle_preference;
  }
  const required = requiredSubtitleLanguages(subtitlePreference);
  const prepared = await prepare(storage, a, source, false, { requiredLanguages: required });
  await state.tx(async (db) => {
    if (approval) {
      const gate = await db.query(
        "select s.request,r.title,r.season,r.units,d.pack,d.release,d.attempt from searches s join discoveries d on s.request=d.request join requests r on r.id=s.request join titles t on t.id=r.title where s.request=$1 and s.revision>=$2 and (s.enabled or d.accepted) and s.phase not in ('cancelled','expired','complete','processing') and s.expires>now() and r.actor=$4 and d.key=$3 and (d.attempt=s.attempt or s.attempt=0) and not d.rejected and (d.accepted or exists(select 1 from trusted_sources where actor=$4 and kind=$5 and identity=$6)) and t.data->>'kind'=$5 and ($7::text is null or d.release->>'infoHash'=$7) for update of s,d",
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
        (!consent.units.includes(a.unit) && !whole) ||
        (consent.release.extra && !consent.pack)
      )
        throw Error("SEARCH_CHANGED");
      if (whole) {
        const decision = (
          await db.query("select decision from discoveries where request=$1 and key=$2", [
            approval.request,
            approval.key,
          ])
        ).rows[0]?.decision as
          | {
              wholeEdition?: {
                id?: unknown;
                volumes?: unknown;
                files?: { volume?: unknown; file?: unknown }[];
              };
            }
          | undefined;
        const planned = decision?.wholeEdition;
        const matched = planned?.files?.find(
          (entry) =>
            entry.volume === whole.volume &&
            typeof entry.file === "string" &&
            entry.file.toLowerCase() === String(approval.file ?? "").toLowerCase(),
        );
        if (
          !planned ||
          planned.id !== whole.id ||
          planned.volumes !== whole.volumes ||
          !matched ||
          (consent.release.infoHash &&
            approval.hash &&
            String(consent.release.infoHash).toLowerCase() !== approval.hash.toLowerCase())
        )
          throw Error("SEARCH_CHANGED");
      }
      if (volume && !whole) {
        const decision = (
          await db.query("select decision from discoveries where request=$1 and key=$2", [
            approval.request,
            approval.key,
          ])
        ).rows[0]?.decision as
          | {
              planFiles?: {
                kind?: unknown;
                number?: unknown;
                file?: unknown;
                editionId?: unknown;
                editionFirst?: unknown;
                editionLast?: unknown;
                coverage?: unknown;
              }[];
            }
          | undefined;
        const planFiles = Array.isArray(decision?.planFiles) ? decision.planFiles : undefined;
        const planned = planFiles?.find(
          (entry) =>
            entry.kind === "volume" &&
            entry.number === volume.volume_number &&
            entry.editionId === edition &&
            entry.editionFirst === volume.first_unit &&
            entry.editionLast === volume.last_unit,
        );
        const stated = consent.release.volume ?? (planFiles ? approval.volume : undefined);
        if (
          !stated ||
          stated.first !== volume.first_unit ||
          stated.last !== volume.last_unit ||
          stated.number !== volume.volume_number ||
          stated.last - stated.first > 500 ||
          (approval.volume &&
            (approval.volume.edition !== edition ||
              approval.volume.number !== volume.volume_number ||
              approval.volume.first !== volume.first_unit ||
              approval.volume.last !== volume.last_unit))
        )
          throw Error("SEARCH_CHANGED");
        if (planFiles) {
          if (!planned) throw Error("SEARCH_CHANGED");
          if (
            approval.file &&
            String(planned.file ?? "").toLowerCase() !== approval.file.toLowerCase()
          )
            throw Error("SEARCH_CHANGED");
        }
        const requested = new Set<number>(consent.units);
        if (
          a.data.kind === "comic" &&
          (!requested.size ||
            [...requested].some((unit) => !Number.isSafeInteger(unit)) ||
            a.unit < stated.first ||
            a.unit > stated.last ||
            ![...requested].some((unit) => unit >= stated.first && unit <= stated.last))
        )
          throw Error("COVERAGE_NOT_REQUESTED");
        const extras = Array.from(
          { length: stated.last - stated.first + 1 },
          (_, i) => stated.first + i,
        ).filter((n) => !requested.has(n));
        if (extras.length) {
          // Collections cover the requested run and may include extra issues;
          // manga volumes still require explicit pack consent for extras.
          if (a.data.kind !== "comic" && (!consent.pack || !consent.release.extra))
            throw Error("COVERAGE_NOT_REQUESTED");
          // Record permitted chapters for reuse, without creating requests or changing anyone's reading progress.
          await db.query(
            "insert into assets(title,season,unit,state) select $1,$2,n,'needs_source' from unnest($3::int[]) n on conflict do nothing",
            [a.data.id, a.season, extras],
          );
        }
      }
    }
    if (volume && !whole) {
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
      [
        id,
        expected,
        name,
        bytes,
        whole
          ? {
              wholeEdition: {
                id: whole.id,
                volume: whole.volume,
                volumes: whole.volumes,
                request: approval?.request,
                key: approval?.key,
                ...(whole.rawHash ? { rawHash: whole.rawHash } : {}),
                ...(whole.rawRelative ? { rawRelative: whole.rawRelative } : {}),
              },
            }
          : (prepared.subtitleEvidence ?? proof ?? {}),
        whole?.volume ?? volume?.volume_number,
        whole?.id ?? edition,
      ],
    );
    if (approval)
      await db.query(
        "update acquisition_steps set state='bound',error=null,failures=0,changed=now() where asset=$1 and request=$2 and key=$3 and revision=$4 and state in ('planned','downloading','checking','staging')",
        [id, approval.request, approval.key, approval.revision],
      );
  });
  return { id, status: "queued" };
}
