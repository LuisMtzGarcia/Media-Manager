import { digest } from "./state";
import { catalog, normalize, type Title } from "./catalog";
import {
  canonicalBookFile,
  isMangaNonComicForTitle,
  matchSeriesPrefix,
  packChapters,
  parseMangaFile,
  parseMangaRelease,
  untagTitleName,
  wrongLanguage,
} from "./book-feed-match";
import {
  eligibleMangaEditions,
  wholeMangaEdition,
  type MangaCollectionBonus,
  type MangaCollectionCandidate,
  type MangaCollectionNeed,
  type MangaEditionMapping,
  type MangaWholeEdition,
  verifiedMangaVolume,
} from "./manga";
import {
  mangaListingOrderKey,
  mangaQualitySummary,
} from "./manga-selection";
import { MANGA_QUALITY_POLICY } from "./manga-quality";
import {
  audioPreferenceRank,
  evaluateMovieAudioPreference,
  type AudioPreferenceResult,
  type MoviePreferences,
} from "./movie-preferences";
import {
  checkMovieTitle,
  parseReleaseEvidence,
  rankMovieRelease,
  type RankingExplanation,
} from "./ranking";
import { bookOffer, type BookOffer } from "./book-acquisition";
import {
  OPM_WEBCOMIC_SOURCE,
  isOpmWebcomicReleaseName,
  isOpmWebcomicTitle,
} from "./book-feed-opm";
import { comicListingFit, type ComicListingFitContext } from "./comic-intake";
import type { VerifiedEditionCatalog } from "./verified-editions";

export type Target = {
  data: Title;
  season: number;
  units: number[];
  edition?: string;
  requested?: number[];
  volumes?: Map<string, { first: number; last: number; number: number }>;
  preferences?: MoviePreferences;
  editions?: MangaEditionMapping[];
  mangaCollection?: boolean;
  availableUnits?: number[];
  attempt?: number;
  searchedUnits?: number[];
};
export type Hit = {
  provider: string;
  ref: string;
  name: string;
  bytes?: number;
  infoHash?: string;
  seeds?: number;
  issuer?: string;
  files?: string[];
  mirrors?: string[];
  language?: string;
  origin?: string;
  // Only a locally checked rights manifest can set these fields.
  grant?: string;
  coverage?: number[];
  selected?: number;
  extra?: boolean;
  volume?: { first: number; last: number; number: number };
  quality?: number;
  sha256?: string;
  measured?: MangaMeasuredQuality;
  // Reliable release metadata for ranking. Subtitle availability is never an input.
  source?: string;
  bitrateKbps?: number;
  description?: string;
  edition?: string;
  runtimeMinutes?: number;
  // Structured audio evidence supplied by an authorized/probed source.
  audioLanguages?: string[];
  originalAudio?: boolean;
};
export type MangaMeasuredQuality = {
  policy: string;
  status: "measured" | "review" | "unverified" | "ineligible" | "rejected";
  profileHash: string;
  score?: number;
  confidence?: string;
  reviewReasons?: string[];
  reasons?: string[];
};
export type Verdict = {
  key: string;
  hit: Hit;
  units: number[];
  outcome: "reject" | "review" | "eligible";
  reasons: string[];
  quality: number;
  ranking: RankingExplanation;
  audioPreference?: AudioPreferenceResult;
  wholeEdition?: MangaWholeEdition;
};
const torrentProviders = new Set(["nyaa", "prowlarr"]);
export function isTorrentProvider(provider: string | undefined) {
  return provider !== undefined && torrentProviders.has(provider);
}
// Torrent sources must prove a live seeder before discovery can surface them
// for review or approval. Non-torrent providers (GetComics, Pixeldrain) have no
// seeder count and are unaffected. A locally verified grant is already
// authorized and bypasses the remote-health gate.
export function hasConfirmedSeeders(hit: { provider: string; seeds?: number; grant?: string }) {
  if (hit.grant) return true;
  if (!isTorrentProvider(hit.provider)) return true;
  return typeof hit.seeds === "number" && Number.isSafeInteger(hit.seeds) && hit.seeds > 0;
}
// Indexers often normalize titles to plain words. Keep one bounded movie
// variant that drops internal apostrophes and turns commas into word spaces.
function movieTitleVariant(name: string) {
  return name
    .normalize("NFKC")
    .replace(/(?<=[\p{L}\p{N}])['\u2018\u2019`](?=[\p{L}\p{N}])/gu, "")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const MANGA_UNIT_QUERY_LIMIT = 6;
export const COMIC_UNIT_QUERY_LIMIT = 6;

export function missingUnitNumbers(target: Target, kind: "manga" | "comic") {
  if (target.data.kind !== kind) return [];
  const available = new Set(target.availableUnits ?? []);
  return [
    ...new Set(
      target.units.filter(
        (unit) => Number.isSafeInteger(unit) && unit > 0 && unit <= 100000 && !available.has(unit),
      ),
    ),
  ].sort((a, b) => a - b);
}

function missingUnitQueries(target: Target, kind: "manga" | "comic", limit: number) {
  const units = missingUnitNumbers(target, kind);
  if (!units.length) return [];
  const searched = Array.isArray(target.searchedUnits)
    ? new Set(target.searchedUnits.filter((unit) => Number.isSafeInteger(unit) && unit > 0))
    : undefined;
  const pending = searched ? units.filter((unit) => !searched.has(unit)) : units;
  const pool = pending.length ? pending : units;
  const sliceLimit = Math.min(limit, pool.length);
  const rawAttempt = target.attempt;
  const attempt =
    Number.isSafeInteger(rawAttempt) && (rawAttempt as number) > 0 ? (rawAttempt as number) : 0;
  const offset = searched ? 0 : (attempt * sliceLimit) % pool.length;
  const name = target.data.name.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) return [];
  const slice: number[] = [];
  for (let index = 0; index < sliceLimit; index++)
    slice.push(pool[(offset + index) % pool.length]);
  return slice.map((unit) => (name + " " + unit).replace(/\s+/g, " ").trim().slice(0, 160));
}

// Plain-number Nyaa chapter uploads (for example "Kagurabachi 121") are not
// matched by the generic title/alias queries. Search a bounded, attempt-rotated
// slice of requested units per discovery pass so later missing chapters are
// covered over retries without exhausting the shared daily request budget.
export function mangaUnitQueries(target: Target) {
  return missingUnitQueries(target, "manga", MANGA_UNIT_QUERY_LIMIT);
}

// GetComics issue listings also need per-issue searches for later missing
// units. Rotate a bounded slice by attempt so every missing issue is reached
// within ceil(missing / limit) attempts without exceeding the daily budget.
export function comicUnitQueries(target: Target) {
  return missingUnitQueries(target, "comic", COMIC_UNIT_QUERY_LIMIT);
}

export function queries(target: Target) {
  const { data: t, season, units } = target;
  const n = Math.min(...units),
    p = String(n).padStart(2, "0"),
    s = "S" + String(season).padStart(2, "0");
  const groups: Record<Title["kind"], string[]> = {
    comic: [t.year + " " + n, String(t.year), "", "#" + n, p.padStart(3, "0"), "Complete"],
    manga: ["c" + p.padStart(3, "0"), "", "v" + p, "English", "Digital", "Complete"],
    movie: [String(t.year), "", t.year + " Remux", "2160p", "1080p"],
    tv: [s + "E" + p, s, "", "Season " + season, s + " Complete"],
    anime: [
      s + "E" + p,
      "",
      s,
      "Season " + season,
      ...(season === 1 || t.absoluteOffsets?.[season - 1] !== undefined
        ? ["- " + String(n + (t.absoluteOffsets?.[season - 1] ?? 0)).padStart(2, "0")]
        : []),
      "Batch",
      "BD",
    ],
    animeMovie: [String(t.year), "", "Movie", "BD", "1080p"],
  };
  const suffix = groups[t.kind];
  const aliases = [...new Set(t.aliases.filter((a) => a.trim() && a !== t.name))].sort().slice(0, 4);
  const edition = target.edition?.trim();
  const original = t.name.replace(/\s+/g, " ").trim();
  const variant = t.kind === "movie" ? movieTitleVariant(t.name) : "";
  const stripped = variant && variant !== original ? variant : "";
  const list =
    t.kind === "manga"
      ? [
          [t.name, ""],
          ...aliases.map((a) => [a, ""]),
          ...mangaUnitQueries(target).map((query): [string, string] => [query, ""]),
          ...suffix
            .filter((x) => x && x !== "v" + p)
            .map((x) => [t.name, x]),
          ...aliases.map((a) => [a, suffix[0] ?? ""]),
        ]
      : [
          ...(edition ? [[t.name, edition], ...aliases.map((a) => [a, edition])] : []),
          ...suffix
            .slice(0, 3)
            .flatMap((x, index) =>
              index === 0 && stripped
                ? [
                    [t.name, x],
                    [stripped, x],
                  ]
                : [[t.name, x]],
            ),
          ...aliases.map((a) => [a, ""]),
          ...suffix.slice(3).map((x) => [t.name, x]),
          ...aliases.map((a) => [a, suffix[0]]),
          ...mangaUnitQueries(target).map((query): [string, string] => [query, ""]),
          ...comicUnitQueries(target).map((query): [string, string] => [query, ""]),
        ];
  return [...new Set(list.map(([a, b]) => (a + " " + b).replace(/\s+/g, " ").trim().slice(0, 160)))];
}
export function identity(h: Hit) {
  return h.issuer ? h.provider + "/" + h.issuer : undefined;
}
export function fingerprint(h: Hit) {
  // The same authorized file can appear via several listings or vanish from the index.
  if (h.grant && h.volume)
    return digest(
      JSON.stringify([h.grant, h.volume.number, h.volume.first, h.volume.last, h.extra]),
    ).slice(0, 24);
  if (h.grant) return digest("manifest/" + h.grant).slice(0, 24);
  return digest(
    JSON.stringify([
      h.provider,
      h.ref,
      h.issuer,
      h.infoHash,
      h.name,
      h.bytes,
      h.grant,
      h.coverage,
      h.selected,
      h.extra,
    ]),
  ).slice(0, 24);
}
export function evaluateQuality(t: Title, h: Hit, edition?: string) {
  return qualityDetails(h, t, edition);
}
// 4K HDR Dolby Vision ranks above 4K HDR10 but below every Criterion band.
const DOLBY_VISION_TIER = 1_000_000_000;
function hasDolbyVisionEvidence(h: Hit, ranking: RankingExplanation) {
  if (ranking.evidence?.dolbyVision) return true;
  return (
    ranking.evidence?.uhd === true &&
    ranking.evidence.hdr === true &&
    /\b(?:dv|dovi)\b|\bdolby\s*vision\b/i.test(h.name + " " + (h.description ?? ""))
  );
}
function qualityDetails(
  h: Hit,
  t: Title,
  edition?: string,
): { quality: number; ranking: RankingExplanation } {
  if (h.grant && h.quality !== undefined) {
    const evidence = parseReleaseEvidence(h, edition);
    const cutNote = edition?.trim() ? " · " + evidence.cut.label : "";
    return {
      quality: h.quality,
      ranking: {
        score: h.quality,
        band: "grant",
        summary: "owner manifest quality " + h.quality + cutNote,
        reasons: [
          "authorized manifest quality supplied by owner",
          ...(edition?.trim() && evidence.cut.state !== "match" ? [evidence.cut.label] : []),
        ],
        evidence,
      },
    };
  }
  if (t.kind === "movie" || t.kind === "tv") {
    const ranking = rankMovieRelease(t, h, edition);
    if (!hasDolbyVisionEvidence(h, ranking))
      return { quality: ranking.score, ranking };
    const score = ranking.score + DOLBY_VISION_TIER;
    return {
      quality: score,
      ranking: {
        ...ranking,
        score,
        reasons: [...ranking.reasons, "4K HDR Dolby Vision tier above HDR10"],
      },
    };
  }
  const n = h.name.toLowerCase();
  const res = /2160p|\b4k\b/.test(n) ? 4 : /1080p/.test(n) ? 3 : /720p/.test(n) ? 2 : 1;
  const remux = /\bremux\b/.test(n),
    bd = /\b(?:blu[- .]?ray|bd|bdrip)\b/.test(n);
  let score: number;
  let summary: string;
  let reasons = ["non-movie policy unchanged"];
  if (t.kind === "manga") {
    const policy = mangaQualitySummary(h);
    return {
      quality: policy.quality,
      ranking: {
        score: policy.quality,
        band: policy.band,
        summary: policy.summary,
        reasons: policy.reasons,
      },
    };
  } else if (t.kind === "comic") {
    score = /digital/i.test(n) ? 10 : 0;
    summary = "comic · " + (score ? "digital" : "standard") + " edition";
  } else {
    score =
      (remux ? 0 : bd ? 400 : /web/.test(n) ? 300 : 200) + res * 10 + Number(/atmos/.test(n));
    summary =
      "anime · " +
      (remux ? "remux" : bd ? "BD" : /web/.test(n) ? "web" : "encode") +
      " · " +
      (res === 4 ? "2160p" : res === 3 ? "1080p" : res === 2 ? "720p" : "SD");
  }
  return {
    quality: score,
    ranking: {
      score,
      band: "other",
      summary,
      reasons,
    },
  };
}
function mangaDay() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
}

function mangaFileQuality(t: Title, h: Hit, _file?: string, unit?: number) {
  if (h.measured && unit !== undefined && h.coverage?.length && !h.coverage.includes(unit))
    return 0;
  return t.kind === "manga" ? mangaQualitySummary(h).quality : evaluateQuality(t, h).quality;
}

export type MangaHitEvidence = {
  candidates: MangaCollectionCandidate[];
  unresolved: MangaCollectionNeed[];
  bonus: MangaCollectionBonus[];
  whole?: MangaWholeEdition;
};

function ownedMangaUnits(target: Target) {
  const owned = new Set<number>(
    (target.availableUnits ?? []).filter(
      (unit) => Number.isSafeInteger(unit) && unit > 0 && unit <= 100000,
    ),
  );
  if (Array.isArray(target.requested)) {
    for (const unit of target.requested)
      if (
        Number.isSafeInteger(unit) &&
        unit > 0 &&
        unit <= 100000 &&
        !target.units.includes(unit)
      )
        owned.add(unit);
  }
  return [...owned];
}

const MANGA_EDITION_TAG_TOKENS = [
  "tokyopop",
  "vizmedia",
  "viz",
  "kodansha",
  "yenpress",
  "sevenseas",
  "darkhorse",
  "vertical",
  "denpa",
  "squareenix",
  "shogakukan",
  "shueisha",
  "masteredition",
  "master",
  "deluxe",
  "omnibus",
  "collector",
  "collectors",
  "hardcover",
  "library",
  "perfect",
];
function explicitEditionConflict(names: readonly (string | undefined)[], mappingId: string) {
  const idKey = mappingId.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const raw of names) {
    if (!raw) continue;
    for (const match of raw.matchAll(/[([（【]([^)\]）】]{1,100})[)\]）】]/g)) {
      const segment = (match[1] ?? "").trim();
      const key = segment.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!key) continue;
      for (const token of MANGA_EDITION_TAG_TOKENS) {
        if (!key.includes(token)) continue;
        if (!idKey.includes(token)) return segment.slice(0, 60);
      }
    }
  }
  return undefined;
}

export function mangaFileEvidence(
  target: Target,
  h: Hit,
  siblingNames?: readonly string[],
): MangaHitEvidence {
  const t = target.data;
  const candidates: MangaCollectionCandidate[] = [];
  const unresolved: MangaCollectionNeed[] = [];
  const bonus: MangaCollectionBonus[] = [];
  if (t.kind !== "manga" || h.grant) return { candidates, unresolved, bonus };
  if (h.language !== undefined && h.language !== "en")
    return { candidates, unresolved, bonus };
  const files = Array.isArray(h.files) ? h.files : [];
  const english = h.language === "en" || (h as { english?: unknown }).english === true;
  if (!english && files.length) {
    unresolved.push({
      kind: "release",
      release: h.name.slice(0, 120),
      reason: "English file evidence is missing for " + h.name.slice(0, 80) + ".",
    });
    return { candidates, unresolved, bonus };
  }
  const editions = eligibleMangaEditions(target.editions, mangaDay());
  if (target.mangaCollection && files.length && !editions.size) {
    const whole = wholeMangaEdition(t, h, {
      siblingNames: siblingNames ?? [],
      ownedUnits: ownedMangaUnits(target),
    });
    if (whole) return { candidates, unresolved, bonus, whole };
  }
  const hitKey = fingerprint(h);
  const parsedFiles = files.length
    ? files.flatMap((file) => {
        const canonical = canonicalBookFile(file);
        if (!canonical || wrongLanguage(canonical, t)) return [];
        const parsed = parseMangaFile(t, canonical);
        return parsed ? [parsed] : [];
      })
    : (() => {
        const parsed = parseMangaRelease(t, h.name);
        return parsed ? [parsed] : [];
      })();
  const unparsedRange = !files.length && !parsedFiles.length
    ? h.name.match(/\bv(?:ol(?:ume)?)?\.?\s*\d+\s*-\s*v?\d+/i)
    : null;
  if (unparsedRange?.index !== undefined) {
    const rawPrefix = h.name.slice(0, unparsedRange.index);
    // Nyaa metadata may appear between the title and its v-range
    // ("Title (2014) (Digital) v01-v05", "Title [Group] v01-v09"). Strip
    // bracketed metadata, years and trailing edition descriptors before
    // comparing the series prefix, while keeping sequel titles distinct.
    const stripped = rawPrefix.replace(/\([^()]*\)|\[[^\[\]]*\]/g, " ");
    const tokens = stripped
      .split(/\s+/)
      .map((token) => token.replace(/^[\s,;:-]+|[\s,;:-]+$/g, ""))
      .filter(Boolean);
    while (tokens.length) {
      const last = tokens.at(-1) as string;
      const clean = last.replace(/[.,;:]+$/g, "");
      if (
        !clean ||
        /^[-\u2013\u2014:]+$/.test(clean) ||
        /^(?:19|20)\d{2}$/.test(clean) ||
        /^(?:master|deluxe|omnibus|complete|full|edition|official|ver|version|by|digital|scan|scanlation|repack|fixed|uncensored|raw)$/i.test(
          clean,
        )
      ) {
        tokens.pop();
        continue;
      }
      break;
    }
    const prefix = tokens.join(" ");
    // Only report range listings for this title; unrelated sequels/spin-offs
    // (for example a "Mars Chronicle" range under a shared prefix) are not
    // candidates for the requested series.
    if (prefix && matchSeriesPrefix(prefix, t)) {
      unresolved.push({
        kind: "release",
        release: h.name.slice(0, 120),
        reason:
          "Release " +
          h.name.slice(0, 80) +
          " contains a volume range without an exact file list; ranges are not inferred.",
      });
      return { candidates, unresolved, bonus };
    }
  }
  const grouped = new Map<string, MangaCollectionCandidate[]>();
  for (const parsed of parsedFiles) {
    if (parsed.kind === "range") {
      unresolved.push({
        kind: "range",
        file: parsed.canonical.slice(0, 140),
        release: h.name.slice(0, 120),
        reason:
          parsed.target +
          " range file " +
          (parsed.canonical.split("/").at(-1) ?? parsed.canonical).slice(0, 80) +
          " is not inferred; exact files or a verified edition mapping are required.",
      });
      continue;
    }
    if (parsed.kind === "bonus") {
      bonus.push({
        file: parsed.canonical.split("/").at(-1) ?? parsed.canonical,
        release: h.name.slice(0, 120),
        kind: parsed.target,
        whole: parsed.whole,
        decimal: parsed.decimal,
      });
      continue;
    }
    const file = parsed.canonical;
    const archiveFile = files.length ? file : undefined;
    if (parsed.kind === "chapter") {
      const candidate: MangaCollectionCandidate = {
        key: hitKey + ":chapter:" + parsed.number + (files.length ? ":" + file : ""),
        hitKey,
        ...(archiveFile ? { file: archiveFile } : {}),
        kind: "chapter",
        number: parsed.number,
        coverage: [parsed.number],
        quality: mangaFileQuality(t, h, file, parsed.number),
        claimOrderKey: mangaListingOrderKey(h, file),
      };
      const list = grouped.get("chapter:" + parsed.number) ?? [];
      list.push(candidate);
      grouped.set("chapter:" + parsed.number, list);
      continue;
    }
    const resolved = verifiedMangaVolume(editions, parsed.number);
    const leaf = file.split("/").at(-1) ?? file;
    if (resolved.ambiguous?.length) {
      unresolved.push({
        kind: "volume",
        number: parsed.number,
        file: leaf.slice(0, 120),
        release: h.name.slice(0, 120),
        reason:
          "Volume " +
          parsed.number +
          " has ambiguous verified English edition mappings (" +
          resolved.ambiguous.map((mapping) => mapping.id + ":" + mapping.start + "-" + mapping.end).join(", ") +
          ").",
      });
      continue;
    }
    const mapping = resolved.mapping;
    if (!mapping) {
      unresolved.push({
        kind: "volume",
        number: parsed.number,
        file: leaf.slice(0, 120),
        release: h.name.slice(0, 120),
        reason:
          "Volume " +
          parsed.number +
          " (" +
          leaf.slice(0, 80) +
          ") has no verified English edition mapping.",
      });
      continue;
    }
    const conflict = explicitEditionConflict([h.name, file], mapping.id);
    if (conflict) {
      unresolved.push({
        kind: "volume",
        number: parsed.number,
        file: leaf.slice(0, 120),
        release: h.name.slice(0, 120),
        reason:
          "Volume " +
          parsed.number +
          " (" +
          leaf.slice(0, 80) +
          ") has conflicting edition tag \"" +
          conflict +
          "\" for verified English edition mapping " +
          mapping.id +
          ".",
      });
      continue;
    }
    const coverage: number[] = [];
    for (let unit = mapping.start; unit <= mapping.end; unit++) coverage.push(unit);
    const candidate: MangaCollectionCandidate = {
      key: hitKey + ":volume:" + parsed.number + (files.length ? ":" + file : ""),
      hitKey,
      ...(archiveFile ? { file: archiveFile } : {}),
      kind: "volume",
      number: parsed.number,
      coverage,
      quality: mangaFileQuality(t, h, file, parsed.number),
      claimOrderKey: mangaListingOrderKey(h, file),
      editionId: mapping.id,
      editionQuality: mapping.quality,
      editionFirst: mapping.start,
      editionLast: mapping.end,
    };
    const list = grouped.get("volume:" + parsed.number) ?? [];
    list.push(candidate);
    grouped.set("volume:" + parsed.number, list);
  }
  for (const [key, list] of grouped) {
    const distinct = [...new Map(list.map((entry) => [entry.file ?? "", entry])).values()];
    if (distinct.length !== 1) {
      const [kind, number] = key.split(":");
      unresolved.push({
        kind: kind === "volume" ? "volume" : "chapter",
        number: Number(number),
        release: h.name.slice(0, 120),
        reason:
          "Duplicate " +
          (kind === "volume" ? "volume " : "chapter ") +
          number +
          " files in " +
          h.name.slice(0, 80) +
          " are ambiguous and were not selected.",
      });
      continue;
    }
    candidates.push(distinct[0]);
  }
  return { candidates, unresolved, bonus };
}

export function collectMangaEvidence(target: Target, hits: Hit[]) {
  const candidates: MangaCollectionCandidate[] = [];
  const unresolved: MangaCollectionNeed[] = [];
  const bonus: MangaCollectionBonus[] = [];
  const siblingNames = hits.map((hit) => hit.name);
  for (const hit of hits) {
    if (hit.grant) continue;
    const evidence = mangaFileEvidence(target, hit, siblingNames);
    candidates.push(...evidence.candidates);
    unresolved.push(...evidence.unresolved);
    bonus.push(...evidence.bonus);
  }
  return { candidates, unresolved, bonus };
}

function multipleRuns(t: Title) {
  const names = new Set([t.name, ...t.aliases].map(normalize).filter(Boolean));
  return catalog.some(
    (other) =>
      other.kind === t.kind &&
      other.year !== t.year &&
      [other.name, ...other.aliases].some((name) => names.has(normalize(name))),
  );
}
function ongoingComic(t: Title, year: number) {
  if (t.kind !== "comic" || t.retired || year <= t.year || multipleRuns(t)) return false;
  const meta = t as Title & { finished?: boolean; ongoing?: boolean; status?: string };
  if (typeof meta.finished === "boolean") return meta.finished === false;
  if (meta.ongoing !== undefined) return meta.ongoing === true;
  if (typeof meta.status === "string")
    return /^(?:ongoing|continuing|running|present)$/i.test(meta.status.trim());
  // Built-in catalog titles carry no explicit status. Only allow a recent
  // known unique run; unknown same-title releases and old finished runs fail.
  return (
    year - t.year <= 2 &&
    catalog.some((other) => other.id === t.id && other.year === t.year && other.kind === t.kind)
  );
}
function bareComicHeading(name: string, aliases: string[]) {
  const tokens = name.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
  const known = new Set(aliases);
  let matched = 0;
  let joined = "";
  for (let index = 0; index < tokens.length; index++) {
    joined += normalize(tokens[index]);
    if (known.has(joined)) matched = index + 1;
  }
  if (!matched) return false;
  const rest = tokens.slice(matched);
  const issue = rest[0];
  if (!issue || !/^0*[1-9]\d{0,4}$/.test(issue) || /^(?:19|20)\d{2}$/.test(issue)) return false;
  return !rest.slice(1).some((token) => /^\d{1,5}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token));
}
// A single trailing "Comics" word is allowed only when the rest is an exact
// title/alias, the heading states an explicit issue range covering every
// requested unit, and the explicit year matches the title year.
function comicComicsHeading(
  name: string,
  heading: string,
  aliases: string[],
  t: Title,
  units: number[],
) {
  const trailing = heading.match(/^(.*\S)\s+Comics$/i);
  if (!trailing) return false;
  const rest = normalize(trailing[1]);
  if (!rest || !aliases.includes(rest)) return false;
  const range = name.match(/#\s*(\d+)\s*-\s*#?(\d+)(?!\d)/i);
  if (!range) return false;
  const first = Number(range[1]);
  const last = Number(range[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first)
    return false;
  const requested = [...new Set(units)].filter(
    (unit) => Number.isSafeInteger(unit) && unit > 0,
  );
  if (!requested.length || !requested.every((unit) => unit >= first && unit <= last)) return false;
  const year = Number(name.match(/\b((?:19|20)\d{2})\b/)?.[1]);
  return Number.isSafeInteger(year) && year === t.year;
}
function listingContext(
  context: ComicListingFitContext | undefined,
  siblingNames: readonly string[],
): ComicListingFitContext {
  const names = new Set<string>();
  for (const entry of context?.otherListings ?? []) {
    const name = typeof entry === "string" ? entry : entry?.name;
    if (typeof name === "string" && name.trim()) names.add(name);
  }
  for (const name of siblingNames) if (typeof name === "string" && name.trim()) names.add(name);
  return { ...context, otherListings: [...names] };
}
function inspect(
  target: Target,
  h: Hit,
  siblingNames?: readonly string[],
  fitContext?: ComicListingFitContext,
): Verdict {
  const { data: t, season, units } = target;
  const cleanedName = h.name
    .replace(/\u00e2\u20ac\u201c/g, "–")
    .normalize("NFKC")
    .replace(/[–—−]/g, "-")
    .replace(/[._]/g, " ")
    .trim();
  const name =
    untagTitleName(t, cleanedName) ??
    cleanedName
      .replace(/^(?:\s*\[[^\]]{1,100}\]\s*)+/, "")
      .replace(/^(?:\s*【[^】]{1,100}】\s*)+/, "")
      .trim();
  const aliases = [t.name, ...t.aliases].map(normalize).filter(Boolean);
  const reasons: string[] = [];
  let reject = false;
  const bad = (s: string) => {
    reasons.push(s);
    reject = true;
  };
  const video = !["comic", "manga"].includes(t.kind),
    episodic = !!(t.kind === "anime" || t.kind === "tv");
  const series = normalize(name);
  const title = aliases.sort((a, b) => b.length - a.length).find((x) => series.startsWith(x));
  const opmRelease = isOpmWebcomicReleaseName(h.name);
  if (!h.grant) {
    if (opmRelease && !isOpmWebcomicTitle(t)) bad("different title");
    if (isOpmWebcomicTitle(t) && h.provider !== OPM_WEBCOMIC_SOURCE && !opmRelease)
      bad("different title");
  }
  const comicFit =
    t.kind === "comic" && !h.grant
      ? comicListingFit(
          t,
          h,
          units,
          listingContext(fitContext, siblingNames ?? []),
        )
      : undefined;
  const whole =
    t.kind === "manga" && target.mangaCollection && title
      ? wholeMangaEdition(t, h, {
          siblingNames: siblingNames ?? [],
          ownedUnits: ownedMangaUnits(target),
        })
      : undefined;
  const qualityInfo = qualityDetails(h, t, target.edition);
  const audioPreference =
    t.kind === "movie" && target.preferences?.audio
      ? evaluateMovieAudioPreference(target.preferences.audio, {
          name: h.name,
          description: h.description,
          audioLanguages: h.audioLanguages,
          originalAudio: h.originalAudio,
        })
      : undefined;
  if (audioPreference && audioPreference.state !== "none") {
    qualityInfo.ranking = {
      ...qualityInfo.ranking,
      summary: qualityInfo.ranking.summary + " · audio preference: " + audioPreference.label,
      ...(qualityInfo.ranking.evidence
        ? {
            evidence: {
              ...qualityInfo.ranking.evidence,
              audioPreference,
            },
          }
        : {}),
    };
  }
  const measured = h.measured;
  if (
    t.kind === "manga" &&
    measured &&
    measured.policy === MANGA_QUALITY_POLICY &&
    /^[a-f0-9]{64}$/.test(measured.profileHash ?? "") &&
    (measured.status === "ineligible" || measured.status === "rejected")
  )
    bad("measured evidence rejected: explicit contradiction or integrity failure");
  const cut = qualityInfo.ranking.evidence?.cut;
  const savedCut =
    t.kind === "movie" &&
    !!target.edition?.trim() &&
    cut &&
    ["conflict", "ambiguous", "unknown"].includes(cut.state);
  let match: number[] = [];
  if (h.grant && h.coverage) match = units.filter((n) => h.coverage?.includes(n));
  else {
    if (t.kind === "movie") {
      const check = checkMovieTitle(name, [t.name, ...t.aliases], t.year);
      if (!title && !check.matched) bad("different title");
      if (check.issue) bad(check.issue);
      if (check.verifyYear) reasons.push("verify year");
    } else if (comicFit) {
      if (comicFit.rejected) bad(comicFit.rejected);
      else {
        if (!comicFit.workMatch)
          bad(
            aliases.some((alias) => comicFit.seriesKey.startsWith(alias))
              ? "spin-off or different title"
              : "different title",
          );
        if (!comicFit.yearOk) bad("wrong year or run");
        if (comicFit.verifyYear) reasons.push("verify year");
        if (comicFit.titlePartial) reasons.push("partial title match");
      }
    } else {
      if (!title) bad("different title");
      const year = Number(name.match(/\b((?:19|20)\d{2})\b/)?.[1]);
      const yearRange = /\b(?:19|20)\d{2}\s*[-\u2013\u2014]\s*(?:19|20)\d{2}\b/.test(name);
      const editionForm =
        /\b(?:tpb|trade\s+paperback|omnibus|deluxe|book|vol(?:ume)?|complete|collection|compendium|hardcover|extras?|edition)\b/i.test(
          name,
        );
      if (!episodic && t.kind !== "manga" && year && year !== t.year) {
        const editionYear =
          t.kind === "comic" &&
          t.finished !== false &&
          editionForm &&
          (yearRange || year === t.year + 1);
        if (!(t.kind === "comic" && (ongoingComic(t, year) || editionYear)))
          bad("wrong year or run");
      }
      if (!year && !episodic && t.kind !== "manga") reasons.push("verify year");
      if (t.kind === "comic" && title) {
        const cut = name.indexOf("#");
        if (cut >= 0) {
          const heading = name
            .slice(0, cut)
            .replace(/\b(?:19|20)\d{2}\b/g, " ")
            .trim();
          if (
            !aliases.includes(normalize(heading)) &&
            !comicComicsHeading(name, heading, aliases, t, units)
          )
            bad("spin-off or different title");
        } else if (!bareComicHeading(name, aliases)) {
          // GetComics file names may omit "#": "Absolute Batman 025 (2026)".
          // The exact full title/alias must be followed by one standalone positive
          // issue token; continuations, years, ranges, collections and variants fail.
          bad("spin-off or different title");
        }
      }
    }
    if (t.kind === "manga" && isMangaNonComicForTitle(t, name))
      bad("special or unrelated edition");
    if (
      /\b(trailer|teaser|featurette|sample|recap|creditless|ncop|nced|ova|oad|bonus only|annual|variant|team[- ]up|raws? only)\b/i.test(
        name,
      )
    )
      bad("special or unrelated edition");
    if (
      t.kind === "comic" &&
      /\b(?:virgin|incentive|retailer|foil|sketch|facsimile|reprints?|second\s+printing|2nd\s+printing|3rd\s+printing|4th\s+printing|cover\s+[a-h]|[a-h]\s+cover)\b/i.test(
        name,
      )
    )
      bad("special or unrelated edition");
    if (
      !whole &&
      /colored|colour|director.s cut|extended|alternate cut|omnibus|tpb/i.test(name) &&
      !(t.kind === "movie" && cut?.state === "match")
    )
      reasons.push("alternate edition");
    if (video) {
      if (/\b(camrip|hdcam|telesync|cam)\b/i.test(name)) bad("ineligible video source");
      const ep = name.match(/\bS(\d{1,3})(?:E(\d{1,4})(?:\s*-\s*E?(\d+))?)?/i);
      const sn = Number(
        ep?.[1] ??
          name.match(/\bseason\s*(\d+)/i)?.[1] ??
          name.match(/\b(\d+)(?:st|nd|rd|th)\s*season/i)?.[1],
      );
      if (!episodic && sn) bad("episodic release");
      if (episodic) {
        if (sn && sn !== season) bad("wrong season");
        const absolute = name.match(/\s-\s*(\d{1,4})(?:v\d)?(?:\s|\[|$)/i);
        const offset = t.absoluteOffsets?.[season - 1] ?? (season === 1 ? 0 : undefined);
        if (!sn && t.kind === "anime" && absolute && offset !== undefined)
          match = units.filter((x) => x + offset === Number(absolute[1]));
        if (!sn && !match.length) reasons.push("episode mapping required");
        if (ep?.[2]) match = units.filter((x) => x >= Number(ep[2]) && x <= Number(ep[3] ?? ep[2]));
        else if (sn) match = units;
        if (
          !match.length &&
          (ep?.[2] || (!sn && t.kind === "anime" && absolute && offset !== undefined))
        )
          bad("no requested episodes");
      } else match = units;
      reasons.push("verify audio, video and both subtitles");
    } else if (comicFit) {
      if (comicFit.rejected) match = [];
      else if (comicFit.full) match = units.slice();
      else if (comicFit.covered.length)
        match = units.filter((unit) => comicFit.covered.includes(unit));
      else if (
        comicFit.singleVolume ||
        (comicFit.editionLike && !(comicFit.volumeLessEdition && t.finished === true))
      )
        bad("collection instead of issues");
      else if (
        (comicFit.range || comicFit.single !== undefined) &&
        comicFit.workMatch &&
        comicFit.yearOk
      )
        bad("no requested units");
      else reasons.push("unknown coverage");
    } else {
      const vol = name.match(/\bv(?:ol(?:ume)?)?\.?\s*(\d+)(?:\s*-\s*v?(\d+))?/i);
      let ranges: [number, number][] = [];
      if (t.kind === "comic") {
        const m = name.match(/#\s*(\d+)(?:\s*-\s*#?(\d+))?/i);
        if (m) ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
      } else {
        for (const m of name.matchAll(
          /\b(?:c|ch|chapter)\.?\s*(\d+)(?:\s*-\s*(?:c|ch)?\.?\s*(\d+))?/gi,
        ))
          ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
        if (vol) {
          const suffix = name.match(
            /\bv(?:ol(?:ume)?)?\.?\s*\d+(?:\s*-\s*v?\d+)?((?:\s*,\s*\d+(?:\s*-\s*\d+)?)+)/i,
          );
          if (suffix)
            for (const m of suffix[1].matchAll(/(\d+)(?:\s*-\s*(\d+))?/g))
              ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
        }
        ranges = ranges.filter(([first, last]) => first >= 1 && last >= first && last <= 100000);
      }
      if (t.kind === "manga" && target.mangaCollection) {
        const evidence = mangaFileEvidence(target, h, siblingNames);
        if (evidence.whole) {
          match = units.slice();
          reasons.push(evidence.whole.note);
        } else {
          const coverage = new Set(evidence.candidates.flatMap((candidate) => candidate.coverage));
          match = units.filter((unit) => coverage.has(unit));
          for (const need of evidence.unresolved) reasons.push(need.reason);
          if (!coverage.size && evidence.unresolved.some((need) => need.kind === "volume" || need.kind === "release"))
            reasons.push("volume mapping uncertain; confirmation required before download");
          for (const item of evidence.bonus)
            reasons.push(
              "bonus " +
                item.kind +
                " " +
                item.whole +
                "." +
                item.decimal +
                " kept separate from numbered coverage",
            );
          if (!coverage.size) reasons.push("verify chapter coverage");
        }
      } else if (t.kind === "manga" && vol) {
        // Volume/chapter packs are only navigable through explicit individual
        // chapter files. Never claim coverage from the volume or title ranges.
        const backed = new Set(packChapters(t, Array.isArray(h.files) ? h.files : []).keys());
        match = units.filter((x) => backed.has(x));
        if (!match.length) {
          if (units.includes(1) && Number(vol[1]) > 1) bad("volume one missing");
          reasons.push("verify chapter coverage");
        }
      } else if (ranges.length) {
        match = units.filter((x) => ranges.some(([first, last]) => x >= first && x <= last));
        if (!match.length) bad("no requested units");
      } else if (vol) {
        if (t.kind === "comic") bad("collection instead of issues");
        if (units.includes(1) && Number(vol[1]) > 1) bad("volume one missing");
        reasons.push("verify chapter coverage");
      } else reasons.push("unit mapping required");
      if (t.kind === "manga") {
        if (h.language && h.language !== "en") bad("not English");
        if (!h.language) reasons.push("verify English pages");
        const prefix = name
          .split(
            /\b(?:v(?:ol(?:ume)?)?|c(?:h(?:ap(?:ter)?)?)?s?)\.?\s*\d|\(\s*(?:19|20)\d{2}|\[\s*(?:19|20)\d{2}|\b(?:19|20)\d{2}\b|\[|(?:\s+-\s*)?\s+#?\s*\d+(?=\s*(?:[\[(]|$))/i,
          )[0]
          .replace(/\([^)]*\b(?:ver(?:sion)?|edition)\b[^)]*\)/gi, " ")
          .replace(/\b(?:master|deluxe|omnibus|complete|full|perfect|ultimate|collector'?s?|library)\s+edition\b/gi, " ")
          .replace(/\b(?:master|deluxe|omnibus|complete|full|perfect|ultimate|collector'?s?)\b/gi, " ")
          .replace(/\b(?:digital|colored|coloured|edition|scan|scanlation)\b/gi, " ");
        if (!aliases.includes(normalize(prefix))) bad("possible spin-off");
      }
    }
    if (!match.length) reasons.push("unknown coverage");
    if (!h.issuer) reasons.push("unknown source");
    if (isTorrentProvider(h.provider) && !hasConfirmedSeeders(h)) {
      bad(h.seeds === 0 ? "no confirmed seeder" : "unknown seeder count");
    } else if (h.seeds === 0) reasons.push("no confirmed seeder");
    reasons.push("needs authorized file manifest");
  }
  if (h.grant && !match.length) bad("no requested units");
  if (t.kind === "movie" && !!target.edition?.trim() && cut?.state === "ambiguous")
    bad("ambiguous alternate cut");
  if (savedCut && cut) {
    if (cut.state === "conflict")
      reasons.push("alternate cut (" + cut.release.join("/") + ")");
    else if (cut.state === "ambiguous") {
      if (!reasons.includes("ambiguous alternate cut")) reasons.push("ambiguous alternate cut");
    } else if (cut.state === "unknown") reasons.push("requested edition not confirmed");
  }
  if (audioPreference && audioPreference.state !== "none")
    reasons.push("audio preference: " + audioPreference.label);
  const wholeQuality = whole ? (whole.measuredQuality ?? whole.quality) : undefined;
  const ranking = wholeQuality !== undefined
    ? {
        ...qualityInfo.ranking,
        score: wholeQuality,
        summary: qualityInfo.ranking.summary + " · " + (whole as MangaWholeEdition).note,
      }
    : qualityInfo.ranking;
  reasons.push("ranking: " + ranking.summary);
  return {
    hit: h,
    key: fingerprint(h),
    units: match,
    outcome: reject ? "reject" : h.grant ? "eligible" : "review",
    quality: wholeQuality ?? qualityInfo.quality,
    ranking,
    reasons,
    ...(audioPreference && audioPreference.state !== "none" ? { audioPreference } : {}),
    ...(whole ? { wholeEdition: whole } : {}),
  };
}
export function decide(
  t: Target,
  hits: Hit[],
  verifiedCatalog?: VerifiedEditionCatalog,
  fitContext?: ComicListingFitContext,
) {
  const weight = { eligible: 0, review: 1, reject: 2 };
  const movie = t.data.kind === "movie";
  const siblingNames = hits.map((h) => h.name);
  const effectiveContext = listingContext(fitContext, siblingNames);
  const inspected = hits.map((h) => inspect(t, h, siblingNames, effectiveContext));
  // Owner directive: for comic runs, verified collections (TPB/omnibus/etc.)
  // outrank individual issues, and once a collection covers the requested
  // units, individual issue candidates for those units are not pursued.
  const offers = new Map<Hit, BookOffer | undefined>();
  if (t.data.kind === "comic" || t.data.kind === "manga") {
    for (const verdict of inspected)
      offers.set(
        verdict.hit,
        bookOffer(t, verdict.hit, verdict, false, verifiedCatalog, effectiveContext),
      );
  }
  const requested = [...new Set(t.units)].filter((unit) => unit > 0);
  const collections = inspected.flatMap((verdict) => {
    const offer = offers.get(verdict.hit);
    return t.data.kind === "comic" && offer?.plan.volume ? [offer] : [];
  });
  const covered = new Set(collections.flatMap((offer) => offer.plan.coverage ?? []));
  const fullCollection = collections.some(
    (offer) =>
      requested.length > 0 && requested.every((unit) => offer.plan.coverage?.includes(unit)),
  );
  const candidates = collections.length
    ? inspected.filter((verdict) => {
        const offer = offers.get(verdict.hit);
        if (offer?.plan.volume) return true;
        // Keep unrelated rejections; suppress single-issue candidates only for
        // covered units (or all series singles when a collection covers all).
        const singleIssue =
          verdict.units.some((unit) => requested.includes(unit)) ||
          verdict.reasons.includes("no requested units");
        if (!singleIssue) return true;
        const collectionLike =
          verdict.reasons.includes("collection instead of issues") ||
          /\b(?:tpb|trade\s+paperback|omnibus|deluxe|collection|complete)\b|(?:book|vol(?:ume)?)\.?\s*\d+\s*[-~\u2013\u2014]\s*(?:book|vol(?:ume)?)?\.?\s*\d+|#\s*\d+\s*[-~\u2013\u2014]\s*#?\d+/i.test(
            verdict.hit.name,
          );
        if (collectionLike) return true;
        if (fullCollection) return false;
        const units = verdict.units.filter((unit) => requested.includes(unit));
        return !units.length || !units.every((unit) => covered.has(unit));
      })
    : inspected;
  const sorted = candidates
    .sort(
      (a, b) =>
        (t.data.kind === "comic" || t.data.kind === "manga"
          ? Number(!!offers.get(b.hit)?.plan.volume) -
            Number(!!offers.get(a.hit)?.plan.volume)
          : 0) ||
        (t.data.kind === "comic"
          ? (offers.get(a.hit)?.plan.collectionRank ?? 9) -
            (offers.get(b.hit)?.plan.collectionRank ?? 9)
          : 0) ||
        (movie
          ? Number(a.outcome === "reject") - Number(b.outcome === "reject")
          : weight[a.outcome] - weight[b.outcome]) ||
        Number(!!b.units.length) - Number(!!a.units.length) ||
        Number(!hasConfirmedSeeders(a.hit)) - Number(!hasConfirmedSeeders(b.hit)) ||
        b.quality - a.quality ||
        // Audio preference breaks only otherwise equal movie quality; it never changes quality.
        (movie ? audioPreferenceRank(b.audioPreference) - audioPreferenceRank(a.audioPreference) : 0) ||
        // Movies choose edition and quality first; an existing grant only breaks equal-quality ties.
        (movie ? weight[a.outcome] - weight[b.outcome] : 0) ||
        b.units.length - a.units.length ||
        // Graded seeder preference at equal quality; zero-seeders remain last above.
        (b.hit.seeds ?? 0) - (a.hit.seeds ?? 0) ||
        Number(!!a.hit.extra) - Number(!!b.hit.extra) ||
        (a.hit.selected ?? a.hit.bytes ?? Infinity) - (b.hit.selected ?? b.hit.bytes ?? Infinity) ||
        Number(b.hit.provider === "pixeldrain") - Number(a.hit.provider === "pixeldrain") ||
        (t.data.kind === "manga"
          ? mangaListingOrderKey(a.hit).localeCompare(mangaListingOrderKey(b.hit))
          : 0) ||
        a.key.localeCompare(b.key),
    );
  const seen = new Set<string>();
  return sorted.filter(({ hit: h, key }) => {
    const id = h.grant ? key : (h.infoHash ?? h.provider + ":" + h.ref);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
