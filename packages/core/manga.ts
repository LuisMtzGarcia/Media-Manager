import type { Title } from "./catalog";
import type { EditionInput } from "./releases";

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
  editions?: EditionInput[];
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

function eligibleVolume(edition: EditionInput, day: string) {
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
  const editions = new Map<string, EditionInput>();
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
    if (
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

  const explicit = uniqueUnits(input.title.units, Math.max(limit, 1));
  const released = positiveInteger(input.title.released, 1_000_000) ? input.title.released : undefined;
  let desiredUnits: number[] = [];
  let limited = false;
  let unknownTotal = false;
  if (publication) {
    desiredUnits = range(1, publication.through, limit + 1);
    limited = publication.through > limit;
    desiredUnits = desiredUnits.slice(0, limit);
  } else if (explicit.length) {
    desiredUnits = explicit.slice(0, limit);
    limited = explicit.length > limit;
  } else if (released !== undefined) {
    desiredUnits = range(1, released, limit + 1);
    limited = released > limit;
    desiredUnits = desiredUnits.slice(0, limit);
  } else if (installedUnits.length) {
    // Without an independent publication endpoint, installed chapter evidence
    // is only a lower bound on the contiguous numbered series. It cannot prove
    // the latest chapter or completion.
    const lowerBound = installedUnits[installedUnits.length - 1];
    desiredUnits = range(1, lowerBound, limit);
    limited = lowerBound > limit;
    unknownTotal = true;
  } else {
    unknownTotal = true;
  }

  const installed = new Set(installedUnits);
  const uncoveredUnits = desiredUnits.filter((unit) => !installed.has(unit));
  const missingUnits = uncoveredUnits.filter((unit) => !pending.has(unit));
  const caughtUp =
    !!publication &&
    desiredUnits.length > 0 &&
    !limited &&
    desiredUnits.every((unit) => installed.has(unit));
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
        " published chapter(s) missing, coverage incomplete.",
    );
  }
  if (limited)
    notes.push("Manga coverage was limited to the first " + limit + " chapter units.");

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

export function parseMangaIntent(text: string): MangaIntent {
  const chapter = text.match(/\b(?:chapter|ch)\.?\s*#?(\d+)\b/i);
  if (chapter) {
    const number = Number(chapter[1]);
    if (Number.isSafeInteger(number) && number > 0 && number <= 100_000)
      return { scope: "chapter", chapter: number };
  }
  if (
    /\b(?:future|new)[\s-]+(?:chapters?|releases?)\s+only\b|\bfuture[\s-]+only\b|\bonly\s+(?:future|new)\s+(?:chapters?|releases?)\b|\bfuture\s+chapters?\b/i.test(
      text,
    )
  )
    return { scope: "future" };
  if (
    /\b(?:latest|newest|most[\s-]+recent)(?:\s+(?:chapter|release))?\b/i.test(text)
  )
    return { scope: "latest" };
  if (
    /\b(?:sample|first\s+(?:three|3)\s+chapters?|three[\s-]+chapters?\s+sample)\b/i.test(text)
  )
    return { scope: "sample" };
  return { scope: "series" };
}
