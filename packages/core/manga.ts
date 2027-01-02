import { titleBookStatus, type Title } from "./catalog";
import {
  canonicalBookFile,
  parseMangaFile,
  stripLeadingTags,
  wrongLanguage,
} from "./book-feed-match";

// Reusable manga coverage planning. Publication metadata is kept separate from
// edition/discovery feed units so a seen or discovered chapter can never
// establish a publication total or completion. All helpers are pure and advisory.

export const MANGA_COLLECTION_LIMIT = 500;
export const MANGA_VOLUME_SPAN_LIMIT = 500;

export type MangaPublication = {
  through: number;
  finished: boolean;
  source: string;
};

export type MangaIntentScope = "series" | "chapter" | "sample" | "latest" | "future";

export type MangaIntent = {
  scope: MangaIntentScope;
  chapter?: number;
};

export type MangaEditionMapping = {
  id: string;
  format: string;
  language: string;
  quality: number;
  start: number;
  end: number;
  released: string;
  volume?: number;
};

export type MangaCollectionCandidate = {
  key: string;
  hitKey: string;
  file?: string;
  kind: "volume" | "chapter";
  number: number;
  coverage: number[];
  quality: number;
  claimOrderKey?: string;
  editionId?: string;
  editionQuality?: number;
  editionFirst?: number;
  editionLast?: number;
};

export type MangaCollectionNeed = {
  kind: "volume" | "chapter" | "range" | "release";
  number?: number;
  file?: string;
  release?: string;
  reason: string;
};

export type MangaCollectionBonus = {
  file?: string;
  release?: string;
  kind: "volume" | "chapter";
  whole: number;
  decimal: string;
};

export type MangaCollectionInput = {
  desiredUnits: number[];
  availableUnits: number[];
  candidates: MangaCollectionCandidate[];
  unresolved?: MangaCollectionNeed[];
  bonus?: MangaCollectionBonus[];
  limit?: number;
};

export type MangaCollectionPlan = {
  advisory: true;
  automatic: false;
  selected: (MangaCollectionCandidate & { adds: number[] })[];
  coveredUnits: number[];
  missingUnits: number[];
  unresolved: MangaCollectionNeed[];
  bonus: MangaCollectionBonus[];
  needs: string[];
  limited: boolean;
};

export type MangaAssetEvidence = {
  unit: number;
  state?: string;
  editionId?: string;
  volumeNumber?: number;
  coveredBy?: boolean;
  parentAvailable?: boolean;
};

export type MangaCoverageInput = {
  title: Pick<Title, "id" | "name" | "kind" | "units" | "released" | "finished" | "publication">;
  editions?: MangaEditionMapping[];
  assets?: MangaAssetEvidence[];
  pending?: number[];
  day?: string;
  limit?: number;
  publication?: MangaPublication;
};

export type MangaCoverageUnit = {
  unit: number;
  via: "volume" | "chapter";
  editions: string[];
};

export type MangaCoveragePlan = {
  advisory: true;
  automatic: false;
  publicationVerified: boolean;
  publication?: MangaPublication;
  latestUnresolved: boolean;
  unknownTotal: boolean;
  desiredUnits: number[];
  installedUnits: number[];
  installedByUnit: MangaCoverageUnit[];
  pendingUnits: number[];
  missingUnits: number[];
  uncoveredUnits: number[];
  complete: boolean;
  caughtUp: boolean;
  limited: boolean;
  notes: string[];
};

function positiveInteger(value: unknown, max = 100_000): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function uniqueUnits(values: readonly unknown[] | undefined, limit = 100_000): number[] {
  const units = new Set<number>();
  for (const value of values ?? []) {
    if (positiveInteger(value)) units.add(value);
    if (units.size >= limit) break;
  }
  return [...units].sort((a, b) => a - b);
}

function defaultDay() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
}

export function validMangaPublication(value: unknown): MangaPublication | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const through = raw.through;
  const finished = raw.finished;
  const source = typeof raw.source === "string" ? raw.source.trim() : "";
  if (
    !positiveInteger(through) ||
    typeof finished !== "boolean" ||
    !source ||
    source.length > 120
  )
    return undefined;
  return { through, finished, source };
}

export function mangaPublication(
  title: Pick<Title, "publication"> | undefined,
): MangaPublication | undefined {
  return validMangaPublication(title?.publication);
}

function range(first: number, last: number, limit: number) {
  const start = Math.max(1, Math.trunc(first));
  const end = Math.max(start, Math.trunc(last));
  const result: number[] = [];
  for (let unit = start; unit <= end && result.length < limit; unit++) result.push(unit);
  return result;
}

function eligibleVolume(edition: MangaEditionMapping, day: string) {
  return (
    edition.format === "volume" &&
    /^en(-|$)/i.test(edition.language) &&
    edition.released <= day &&
    positiveInteger(edition.volume) &&
    positiveInteger(edition.start) &&
    positiveInteger(edition.end) &&
    edition.end >= edition.start &&
    edition.end - edition.start <= MANGA_VOLUME_SPAN_LIMIT
  );
}

export function planMangaCoverage(input: MangaCoverageInput): MangaCoveragePlan {
  const day = input.day ?? defaultDay();
  const limit = positiveInteger(input.limit, 100_000)
    ? (input.limit as number)
    : MANGA_COLLECTION_LIMIT;
  const publication =
    validMangaPublication(input.publication) ?? validMangaPublication(input.title.publication);
  const editions = new Map<string, MangaEditionMapping>();
  for (const edition of input.editions ?? []) {
    if (!edition || typeof edition.id !== "string") continue;
    if (eligibleVolume(edition, day) && !editions.has(edition.id))
      editions.set(edition.id, edition);
  }

  const coverage = new Map<number, { via: "volume" | "chapter"; editions: Set<string> }>();
  const addUnit = (unit: number, via: "volume" | "chapter", edition?: string) => {
    if (!positiveInteger(unit)) return;
    const existing = coverage.get(unit);
    if (!existing) {
      coverage.set(unit, { via, editions: new Set(edition ? [edition] : []) });
      return;
    }
    if (via === "volume") existing.via = "volume";
    if (edition) existing.editions.add(edition);
  };
  for (const asset of input.assets ?? []) {
    if (!asset || !positiveInteger(asset.unit)) continue;
    if ((asset.state ?? "available").trim().toLowerCase() !== "available") continue;
    if (asset.coveredBy && asset.parentAvailable === false) continue;
    // Exact individual unit evidence always proves only that unit. A collected
    // volume expands only when its source carries the verified volume number and
    // matching released English edition mapping covering that unit.
    addUnit(asset.unit, "chapter");
    // A child covered_by row proves only its own chapter. The parent volume
    // mapping expands only when the parent asset itself is owner-authorized
    // (returned as a non-covered row by the owner-scoped query).
    if (
      !asset.coveredBy &&
      positiveInteger(asset.volumeNumber) &&
      typeof asset.editionId === "string" &&
      asset.editionId
    ) {
      const mapping = editions.get(asset.editionId);
      if (
        mapping &&
        mapping.volume === asset.volumeNumber &&
        asset.unit >= mapping.start &&
        asset.unit <= mapping.end
      ) {
        for (let unit = mapping.start; unit <= mapping.end; unit++)
          addUnit(unit, "volume", mapping.id);
      }
    }
  }

  const installedUnits = [...coverage.keys()].sort((a, b) => a - b);
  const installedByUnit: MangaCoverageUnit[] = installedUnits.map((unit) => {
    const entry = coverage.get(unit) as { via: "volume" | "chapter"; editions: Set<string> };
    return { unit, via: entry.via, editions: [...entry.editions].sort() };
  });
  const pendingUnits = uniqueUnits(input.pending, limit);
  const pending = new Set(pendingUnits);

  const explicit = uniqueUnits(input.title.units, 1_000_001);
  const released = positiveInteger(input.title.released, 1_000_000) ? input.title.released : undefined;
  let fullDesired: number[] = [];
  let limited = false;
  let unknownTotal = false;
  if (publication) {
    fullDesired = range(1, publication.through, 1_000_001);
    limited = publication.through > limit;
  } else if (explicit.length) {
    fullDesired = explicit;
    limited = explicit.length > limit;
  } else if (released !== undefined) {
    fullDesired = range(1, released, 1_000_001);
    limited = released > limit;
  } else if (installedUnits.length) {
    // Without an independent publication endpoint, installed chapter evidence
    // is only a lower bound on the contiguous numbered series. It cannot prove
    // the latest chapter or completion.
    const lowerBound = installedUnits[installedUnits.length - 1];
    fullDesired = range(1, lowerBound, 1_000_001);
    limited = lowerBound > limit;
    unknownTotal = true;
  } else {
    unknownTotal = true;
  }
  const desiredUnits = fullDesired.slice(0, limit);
  const installed = new Set(installedUnits);
  const uncoveredUnits = fullDesired.filter((unit) => !installed.has(unit));
  const missingUnits = uncoveredUnits.filter((unit) => !pending.has(unit));
  const caughtUp =
    !!publication &&
    fullDesired.length > 0 &&
    fullDesired.every((unit) => installed.has(unit));
  const complete =
    !!publication &&
    publication.finished === true &&
    caughtUp &&
    missingUnits.length === 0;
  const notes: string[] = [];
  if (!publication) {
    notes.push(
      unknownTotal
        ? "Latest published chapter is unresolved and the total is unknown; coverage is not confirmed complete."
        : "Latest published chapter is unresolved; desired units come from catalog metadata only.",
    );
  } else if (complete) {
    notes.push(
      "Publication independently verified through chapter " +
        publication.through +
        " (finished); collection complete.",
    );
  } else if (caughtUp) {
    notes.push(
      "Publication independently verified through chapter " +
        publication.through +
        " (ongoing); current published chapters covered, series not complete.",
    );
  } else {
    notes.push(
      "Publication independently verified through chapter " +
        publication.through +
        " (" +
        (publication.finished ? "finished" : "ongoing") +
        "); " +
        missingUnits.length +
        " published chapter(s) missing, coverage incomplete." +
        (limited
          ? " The limit is " +
            limit +
            " chapters; chapters " +
            (limit + 1) +
            "-" +
            publication.through +
            " are not automatically requested."
          : ""),
    );
  }
  if (limited) {
    const beyond = missingUnits.filter((unit) => unit > limit);
    notes.push(
      "Manga coverage inspection/request was limited to the first " +
        limit +
        " chapter units" +
        (beyond.length ? "; missing beyond the limit: " + formatMangaUnits(beyond) + "." : "."),
    );
  }

  return {
    advisory: true,
    automatic: false,
    publicationVerified: !!publication,
    ...(publication ? { publication } : {}),
    latestUnresolved: !publication,
    unknownTotal,
    desiredUnits,
    installedUnits,
    installedByUnit,
    pendingUnits,
    missingUnits,
    uncoveredUnits,
    complete,
    caughtUp,
    limited,
    notes,
  };
}

export function eligibleMangaEditions(
  editions: readonly MangaEditionMapping[] | undefined,
  day = defaultDay(),
) {
  const episodes = new Map<number, MangaEditionMapping[]>();
  for (const edition of editions ?? []) {
    if (
      !edition ||
      typeof edition.id !== "string" ||
      !/^[A-Za-z0-9._-]{1,90}$/.test(edition.id) ||
      edition.format !== "volume" ||
      !/^en(-|$)/i.test(edition.language) ||
      typeof edition.released !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(edition.released) ||
      edition.released > day ||
      !positiveInteger(edition.volume) ||
      !positiveInteger(edition.start) ||
      !positiveInteger(edition.end) ||
      edition.end < edition.start ||
      edition.end - edition.start > MANGA_VOLUME_SPAN_LIMIT ||
      !Number.isSafeInteger(edition.quality) ||
      edition.quality < 0 ||
      edition.quality > 100
    )
      continue;
    const list = episodes.get(edition.volume) ?? [];
    list.push(edition);
    episodes.set(edition.volume, list);
  }
  for (const list of episodes.values())
    list.sort((a, b) => b.quality - a.quality || a.id.localeCompare(b.id));
  return episodes;
}

export function verifiedMangaCoverageText(
  editions: readonly MangaEditionMapping[] | undefined,
  day = defaultDay(),
  maxLength = 120,
) {
  const eligible = eligibleMangaEditions(editions, day);
  const intervals: [number, number][] = [];
  for (const volume of eligible.keys()) {
    const resolved = verifiedMangaVolume(eligible, volume);
    if (!resolved.mapping) continue;
    intervals.push([resolved.mapping.start, resolved.mapping.end]);
  }
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of intervals) {
    const last = merged.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const parts = merged.map(([start, end]) =>
    start === end ? String(start) : `${start}-${end}`,
  );
  let text = "";
  for (const part of parts) {
    const next = text ? `${text},${part}` : part;
    if (next.length <= maxLength) {
      text = next;
      continue;
    }
    if (!text) return part.slice(0, Math.max(1, maxLength - 1)) + "…";
    const suffix = ", …";
    let base = text;
    if (base.length + suffix.length > maxLength) {
      const cut = base.lastIndexOf(",", maxLength - suffix.length);
      base = cut > 0 ? base.slice(0, cut) : base.slice(0, Math.max(1, maxLength - suffix.length));
    }
    return base + suffix;
  }
  return text;
}

export function verifiedMangaVolume(
  editions: Map<number, MangaEditionMapping[]>,
  volume: number,
): { mapping?: MangaEditionMapping; ambiguous?: MangaEditionMapping[] } {
  const matches = editions.get(volume) ?? [];
  if (!matches.length) return {};
  const ranges = new Map<string, MangaEditionMapping>();
  for (const mapping of matches) {
    const key = mapping.start + ":" + mapping.end;
    if (!ranges.has(key)) ranges.set(key, mapping);
  }
  if (ranges.size > 1) return { ambiguous: [...ranges.values()] };
  return { mapping: matches[0] };
}

export function formatMangaUnits(values: readonly number[]) {
  const units = uniqueUnits(values);
  if (!units.length) return "none";
  const ranges: string[] = [];
  let start = units[0];
  let previous = start;
  for (const unit of units.slice(1)) {
    if (unit === previous + 1) {
      previous = unit;
      continue;
    }
    ranges.push(start === previous ? String(start) : start + "-" + previous);
    start = previous = unit;
  }
  ranges.push(start === previous ? String(start) : start + "-" + previous);
  const joined = ranges.join(",");
  return joined.length <= 120 ? joined : joined.slice(0, 117) + "...";
}

export function selectMangaCollection(input: MangaCollectionInput): MangaCollectionPlan {
  const limit = positiveInteger(input.limit, 100_000) ? (input.limit as number) : 100_000;
  const desired = uniqueUnits(input.desiredUnits, limit + 1);
  const limited = desired.length > limit;
  const wanted = desired.slice(0, limit);
  const desiredSet = new Set(wanted);
  const covered = new Set(uniqueUnits(input.availableUnits));
  const unresolved = [...(input.unresolved ?? [])];
  const bonus = [...(input.bonus ?? [])];
  const candidates = new Map<string, MangaCollectionCandidate>();
  for (const raw of input.candidates) {
    if (!raw || typeof raw.key !== "string" || !raw.key) continue;
    if (raw.kind !== "volume" && raw.kind !== "chapter") continue;
    if (!positiveInteger(raw.number, 1_000_000)) continue;
    const coverage = uniqueUnits(raw.coverage).filter((unit) => desiredSet.has(unit));
    if (!coverage.length) continue;
    const quality = Number.isFinite(raw.quality) ? raw.quality : 0;
    const editionQuality = Number.isFinite(raw.editionQuality) ? (raw.editionQuality as number) : 0;
    candidates.set(raw.key, {
      ...raw,
      coverage,
      quality,
      editionQuality,
      ...(raw.editionId ? { editionId: raw.editionId } : {}),
    });
  }
  // A single release (hit) can describe several verified files. Prefer a hit's
  // own candidates for every volume it covers over an equally-ranked single-file
  // hit that would split the collection across sources.
  const hitCoverage = new Map<string, Set<number>>();
  for (const candidate of candidates.values()) {
    const units = hitCoverage.get(candidate.hitKey) ?? new Set<number>();
    for (const unit of candidate.coverage) units.add(unit);
    hitCoverage.set(candidate.hitKey, units);
  }
  const hitCoverageCount = (candidate: MangaCollectionCandidate) =>
    hitCoverage.get(candidate.hitKey)?.size ?? candidate.coverage.length;
  const selected: (MangaCollectionCandidate & { adds: number[] })[] = [];
  const selectedKeys = new Set<string>();
  const skipped = new Set<number>();
  for (;;) {
    const next = wanted.find((unit) => !covered.has(unit) && !skipped.has(unit));
    if (next === undefined) break;
    const options = [...candidates.values()].filter(
      (candidate) =>
        !selectedKeys.has(candidate.key) &&
        candidate.coverage.includes(next) &&
        candidate.coverage.some((unit) => !covered.has(unit)),
    );
    if (!options.length) {
      skipped.add(next);
      continue;
    }
    // Quality ordering is intentionally isolated here so collection ranking can
    // be replaced once edition-quality research is verified.
    options.sort((a, b) => {
      const overlapA = a.coverage.filter((unit) => covered.has(unit)).length;
      const overlapB = b.coverage.filter((unit) => covered.has(unit)).length;
      return (
        b.quality - a.quality ||
        (b.editionQuality ?? 0) - (a.editionQuality ?? 0) ||
        overlapA - overlapB ||
        Number(b.kind === "volume") - Number(a.kind === "volume") ||
        hitCoverageCount(b) - hitCoverageCount(a) ||
        b.coverage.length - a.coverage.length ||
        a.coverage[0] - b.coverage[0] ||
        (a.claimOrderKey ?? a.key).localeCompare(b.claimOrderKey ?? b.key) ||
        a.key.localeCompare(b.key)
      );
    });
    const best = options[0];
    const adds = best.coverage.filter((unit) => !covered.has(unit));
    if (!adds.length) {
      skipped.add(next);
      continue;
    }
    selectedKeys.add(best.key);
    selected.push({ ...best, adds });
    for (const unit of best.coverage) covered.add(unit);
  }
  const missingUnits = wanted.filter((unit) => !covered.has(unit));
  const needs: string[] = [];
  const seenNeeds = new Set<string>();
  const addNeed = (reason: string) => {
    const clipped = reason.replace(/\s+/g, " ").trim().slice(0, 220);
    if (!clipped || seenNeeds.has(clipped)) return;
    seenNeeds.add(clipped);
    needs.push(clipped);
  };
  const unresolvedVolumes = new Set<number>();
  for (const need of unresolved) {
    if (need.kind === "volume" && positiveInteger(need.number)) unresolvedVolumes.add(need.number);
    addNeed(need.reason);
  }
  if (missingUnits.length) {
    const missing = formatMangaUnits(missingUnits);
    const volumeNumbers = [...unresolvedVolumes].sort((a, b) => a - b);
    addNeed(
      "Uncovered chapters " +
        missing +
        (volumeNumbers.length ? " (volume mapping unresolved for volume " + volumeNumbers.join(", ") + ")" : "") +
        ".",
    );
  }
  if (limited) addNeed("Manga collection planning was limited to the first " + limit + " units.");
  return {
    advisory: true,
    automatic: false,
    selected,
    coveredUnits: [...covered].filter((unit) => unit >= 1).sort((a, b) => a - b),
    missingUnits,
    unresolved,
    bonus,
    needs,
    limited,
  };
}

export type MangaWholeEditionBasis =
  | "catalogue"
  | "sibling"
  | "listing"
  | "complete-by-edition";

export type MangaWholeEdition = {
  id: string;
  volumes: number;
  files: { volume: number; file: string }[];
  label: string;
  basis: MangaWholeEditionBasis;
  quality: number;
  measuredQuality?: number;
  note: string;
};

export type MangaWholeEditionRelease = {
  name: string;
  files?: unknown;
  language?: string;
  seeds?: number;
  infoHash?: string;
  provider?: string;
  origin?: string;
  english?: boolean;
  measured?: { status?: string; score?: number };
};

// Whole-edition volume assets live in a disjoint positive namespace so a
// volume number can never be mistaken for a chapter unit.
export const MANGA_EDITION_ASSET_BASE = 100_000_000;
export function mangaEditionAssetUnit(infoHash: string, volume: number) {
  if (!/^[a-f0-9]{40}$/i.test(infoHash) || !positiveInteger(volume, 1000)) return;
  const slot = Number.parseInt(infoHash.slice(0, 8), 16) % 1_000_000;
  return MANGA_EDITION_ASSET_BASE + slot * 1000 + volume;
}
export function isMangaEditionAssetUnit(unit: number) {
  return Number.isSafeInteger(unit) && unit >= MANGA_EDITION_ASSET_BASE;
}

const WHOLE_EDITION_REJECT =
  /\b(?:movie|film|live[- ]action|academy|gaiden|side[- ]?story|spin[- ]?off|prequel|sequel|anthology|one[- ]?shot|art[\s_-]*books?|data[\s_-]*books?|fan[\s_-]*books?|guide[\s_-]*books?|illustrations?|artworks?|art[\s_-]*works?|character[\s_-]*books?|picture[\s_-]*books?|artbook|databook|guidebook|omakes?|bonus(?:es)?|extras?|specials?|pilots?|variants?|splits?|novel|novels|light\s+novel|audiobook|audio\s+book|soundtrack|magazine)\b|\(\s*(?:sp|specials?|extras?|bonus(?:es)?|omakes?|books?|illustrations?|art[\s_-]*books?)\s*\)/i;
const EDITION_WORD =
  /^(?:master|deluxe|omnibus|complete|completed|full|edition|official|perfect|ultimate|collector|collectors|collector's|library|hardcover|paperback|revised|remastered|kanzenban|digital|scan|scanlation|ver|version|by)$/i;
const COMPLETE_MARKER = /\b(?:complete|completed|full|entire|all[-\s]?in[-\s]?one)\b|\[\s*full\s*\]|\[\s*complete\s*\]/i;
const YEAR_RANGE = /\b(?:19|20)\d{2}\s*[-–—~]\s*(?:19|20)\d{2}\b/;

function editionLabel(raw: string) {
  const text = stripLeadingTags(raw);
  if (/\bmaster\b/i.test(text)) return { label: "Master Edition", quality: 100 };
  if (/\b(?:deluxe|perfect|kanzenban|ultimate|collector'?s?|library)\b/i.test(text))
    return { label: "Deluxe Edition", quality: 90 };
  if (/\bomnibus\b/i.test(text)) return { label: "Omnibus Edition", quality: 80 };
  if (/\btokyopop\b/i.test(text)) return { label: "Tokyopop Edition", quality: 20 };
  if (/\b(?:complete|completed|full|collection)\b/i.test(text))
    return { label: "Complete Edition", quality: 70 };
  return { label: "Edition", quality: 50 };
}

function editionSplit(t: Title, raw: string) {
  const stripped = stripLeadingTags(raw).replace(
    /\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i,
    "",
  );
  const tokens = stripped
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const aliases = [
    ...new Set([t.name, ...t.aliases].map((value) => normalizeText(value)).filter(Boolean)),
  ].sort((a, b) => b.length - a.length);
  for (const alias of aliases) {
    let joined = "";
    let matched = -1;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index].replace(/^[()[\]]+|[()[\]]+$/g, "");
      if (!token || /^[-:;,]+$/.test(token)) continue;
      joined = normalizeText(joined + " " + token);
      if (!joined || !alias.startsWith(joined)) break;
      if (joined === alias) matched = index + 1;
    }
    if (matched < 0) continue;
    const restText = tokens.slice(matched).join(" ");
    const restCheck = restText
      .replace(/\.(?:cbz|cbr|zip|rar|7z|pdf|epub)\b.*$/i, "")
      .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
      .replace(/\b(vol(?:ume)?|v)\.?\s+(\d)/gi, (_, marker: string, digits: string) =>
        marker.replace(/\./g, "").toLowerCase() + digits,
      )
      .replace(/[:;,+&]+/g, " ")
      .replace(/\s+-\s+/g, " ")
      .replace(/^[\s-]+|[\s-]+$/g, "")
      .trim();
    const checkTokens = restCheck.split(/\s+/).filter(Boolean);
    if (
      checkTokens.every(
        (token) =>
          !token ||
          EDITION_WORD.test(token) ||
          /^(?:v|vol(?:ume)?|c|ch|chapter)\.?\d+(?:[-~]\s*v?\d+)?$/i.test(token) ||
          /^[-–—~]+$/.test(token) ||
          /^\d+[-~]\d+$/.test(token) ||
          /^(?:19|20)\d{2}$/.test(token),
      )
    )
      return { restText, restCheck };
  }
  return undefined;
}

function normalizeText(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/\u00d7/g, "x")
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function titleVolumeCount(t: Title) {
  const value = t.volumeCount;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1000
    ? value
    : undefined;
}

function explicitRange(raw: string) {
  const match = stripLeadingTags(raw).match(
    /\b(?:vol(?:ume)?|v)\.?\s*0*(\d{1,4})\s*[-–—~]\s*(?:vol(?:ume)?|v)?\.?\s*0*(\d{1,4})\b/i,
  );
  if (!match) return;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!positiveInteger(first, 1000) || !positiveInteger(last, 1000) || last < first) return;
  return { first, last };
}

function maxVolumeNumber(raw: string) {
  let max: number | undefined;
  for (const match of raw.matchAll(
    /\b(?:vol(?:ume)?|v)\.?\s*0*(\d{1,4})(?:\s*[-–—~]\s*(?:vol(?:ume)?|v)?\.?\s*0*(\d{1,4}))?/gi,
  )) {
    for (const value of [Number(match[1]), match[2] !== undefined ? Number(match[2]) : Number.NaN])
      if (positiveInteger(value, 1000) && (max === undefined || value > max)) max = value;
  }
  return max;
}

function looseChapterRange(raw: string) {
  const withoutVolumes = raw
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(
      /\b(?:vol(?:ume)?|v)\.?\s*0*\d{1,4}(?:\s*[-–—~]\s*(?:vol(?:ume)?|v)?\.?\s*0*\d{1,4})?/gi,
      " ",
    );
  let first: number | undefined;
  let last: number | undefined;
  for (const match of withoutVolumes.matchAll(
    /(?<![\p{L}\p{N}])(?:c|ch|chapter)?\.?\s*(\d{1,5})(?:\s*[-–—~]\s*(?:c|ch|chapter)?\.?\s*(\d{1,5}))?(?![\p{L}\p{N}])/giu,
  )) {
    for (const value of [Number(match[1]), match[2] !== undefined ? Number(match[2]) : Number.NaN]) {
      if (!positiveInteger(value, 100_000)) continue;
      if (/^(?:19|20)\d{2}$/.test(String(value))) continue;
      if (first === undefined || value < first) first = value;
      if (last === undefined || value > last) last = value;
    }
  }
  return first !== undefined && last !== undefined ? { first, last } : undefined;
}

function siblingSupport(
  t: Title,
  ownName: string,
  ownLabel: string,
  volumes: number,
  siblingNames: readonly string[],
) {
  let found: number | undefined;
  let blocked = false;
  for (const name of siblingNames) {
    if (typeof name !== "string" || name === ownName) continue;
    if (wrongLanguage(name, t)) continue;
    const split = editionSplit(t, name);
    if (!split) continue;
    if (wrongLanguage(split.restText, t) || WHOLE_EDITION_REJECT.test(split.restText)) continue;
    const label = editionLabel(split.restText);
    const max = maxVolumeNumber(split.restCheck);
    const range = explicitRange(split.restCheck);
    if (label.label === ownLabel) {
      if ((max !== undefined && max > volumes) || (range && range.last > volumes)) {
        blocked = true;
        break;
      }
      if (range && range.first === 1 && range.last === volumes) found = volumes;
    }
    // Chapter numbers are never compared with volume numbers. Only a mixed
    // listing that also states a volume range and loose chapters beyond that
    // set proves the series continues past it.
    const hasVolumeSet = max !== undefined || range !== undefined;
    const loose = looseChapterRange(split.restCheck);
    if (hasVolumeSet && loose && loose.first > volumes && loose.last > volumes) {
      blocked = true;
      break;
    }
  }
  return { found, blocked };
}

export function wholeMangaEdition(
  t: Title,
  release: MangaWholeEditionRelease,
  options: { siblingNames?: readonly string[]; ownedUnits?: readonly number[] } = {},
): MangaWholeEdition | undefined {
  if (!t || t.kind !== "manga" || titleBookStatus(t) !== "finished") return;
  if (t.finished === false || t.publication?.finished === false) return;
  if (options.ownedUnits?.length) return;
  if (!release || typeof release.name !== "string" || !release.name.trim()) return;
  if (release.language !== undefined && release.language !== "en" && release.english !== true) return;
  if (typeof release.seeds !== "number" || !Number.isSafeInteger(release.seeds) || release.seeds <= 0)
    return;
  if (!Array.isArray(release.files) || !release.files.length) return;
  const infoHash = release.infoHash ?? "";
  if (!/^[a-f0-9]{40}$/i.test(infoHash)) return;
  const name = release.name;
  if (wrongLanguage(name, t)) return;
  const own = editionSplit(t, name);
  if (!own) return;
  if (wrongLanguage(own.restText, t) || WHOLE_EDITION_REJECT.test(own.restText)) return;
  const files: { volume: number; file: string }[] = [];
  const seen = new Set<number>();
  for (const raw of release.files) {
    const canonical = canonicalBookFile(raw);
    if (!canonical) return;
    const isArchive = /\.(?:cbz|cbr|zip|rar|7z|pdf|epub)$/i.test(canonical);
    const leaf = canonical.split("/").at(-1) ?? canonical;
    if (wrongLanguage(canonical, t)) return;
    const fileSplit = editionSplit(t, leaf);
    if (!fileSplit) {
      if (isArchive) return;
      continue;
    }
    if (wrongLanguage(fileSplit.restText, t) || WHOLE_EDITION_REJECT.test(fileSplit.restText)) return;
    const parsed = parseMangaFile(t, canonical);
    if (!parsed) {
      if (isArchive) return;
      continue;
    }
    if (parsed.kind !== "volume") return;
    if (seen.has(parsed.number)) return;
    seen.add(parsed.number);
    files.push({ volume: parsed.number, file: parsed.canonical });
  }
  if (!files.length) return;
  files.sort((a, b) => a.volume - b.volume);
  const volumes = files.at(-1)?.volume as number;
  if (volumes > 500 || files.length !== volumes) return;
  for (let index = 0; index < files.length; index++)
    if (files[index].volume !== index + 1) return;
  const range = explicitRange(own.restCheck);
  const completeMarker = COMPLETE_MARKER.test(own.restText);
  const yearRange = YEAR_RANGE.test(own.restText);
  const label = editionLabel(own.restText);
  if (range && range.first !== 1) return;
  if (range && range.last !== volumes) return;
  const ownLoose = looseChapterRange(own.restCheck);
  if (range && ownLoose && ownLoose.first > volumes && ownLoose.last > volumes) return;
  const catalogue = titleVolumeCount(t);
  const sibling = siblingSupport(t, name, label.label, volumes, options.siblingNames ?? []);
  if (sibling.blocked) return;
  let basis: MangaWholeEditionBasis;
  if (range) {
    // A stated range needs a complete marker, an equal catalogue count, or a
    // same-edition sibling that supports it. A year range alone is not enough.
    if (completeMarker) basis = "listing";
    else if (catalogue !== undefined && catalogue === volumes) basis = "catalogue";
    else if (sibling.found === volumes) basis = "sibling";
    else return;
  } else if (completeMarker) {
    basis = "listing";
  } else if (catalogue !== undefined && catalogue === volumes) {
    basis = "catalogue";
  } else if (catalogue !== undefined && (label.label === "Edition" || label.label === "Tokyopop Edition")) {
    return;
  } else if (sibling.found !== undefined) {
    basis = "sibling";
  } else if (yearRange) {
    basis = "listing";
  } else {
    // No independent total: accept only an edition explicitly presented as a
    // whole edition, never a bare partial range, and record the weaker basis.
    if (label.label === "Edition") return;
    basis = "complete-by-edition";
  }
  const measured =
    release.measured?.status === "measured" &&
    typeof release.measured.score === "number" &&
    Number.isFinite(release.measured.score)
      ? release.measured.score
      : undefined;
  return {
    id: "whole-" + infoHash.slice(0, 12).toLowerCase(),
    volumes,
    files,
    label: label.label,
    basis,
    quality: label.quality,
    ...(measured !== undefined ? { measuredQuality: measured } : {}),
    note:
      "complete by edition: " +
      label.label +
      " (" +
      volumes +
      " volumes, " +
      basis +
      ")",
  };
}

export function parseMangaIntentDetailed(
  text: string,
): { intent?: MangaIntent; error?: string } {
  const chapter = text.match(/\b(?:chapter|ch)\.?\s*#?(\d+)\b/i);
  if (chapter) {
    const number = Number(chapter[1]);
    if (!Number.isSafeInteger(number) || number < 1 || number > 100_000)
      return {
        error: "Invalid chapter number. Use a chapter number from 1 to 100000. Nothing was queued.",
      };
    return { intent: { scope: "chapter", chapter: number } };
  }
  if (
    /\b(?:future|new)[\s-]+(?:chapters?|releases?)\s+only\b|\bfuture[\s-]+only\b|\bonly\s+(?:future|new)\s+(?:chapters?|releases?)\b|\bfuture\s+chapters?\b/i.test(
      text,
    )
  )
    return { intent: { scope: "future" } };
  if (/\b(?:latest|newest|most[\s-]+recent)(?:\s+(?:chapter|release))?\b/i.test(text))
    return { intent: { scope: "latest" } };
  if (
    /\b(?:sample|first\s+(?:three|3)\s+chapters?|three[\s-]+chapters?\s+sample)\b/i.test(text)
  )
    return { intent: { scope: "sample" } };
  return { intent: { scope: "series" } };
}

export function parseMangaIntent(text: string): MangaIntent {
  return parseMangaIntentDetailed(text).intent ?? { scope: "series" };
}
