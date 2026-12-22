import type { Title } from "./catalog";
import { chooseEditions, type EditionInput } from "./releases";
import {
  decide,
  evaluateQuality,
  type Hit,
  type Target,
  type Verdict,
} from "./selection";

// Every collection recommendation is advisory. These pure helpers never approve,
// download, delete, replace, or change stored library state.

export type OwnedEntry = {
  unit: number;
  state?: string;
  name?: string;
  quality?: number;
  edition?: string;
  bytes?: number;
  source?: string;
  bitrateKbps?: number;
  description?: string;
  runtimeMinutes?: number;
  stepState?: string;
  postState?: string;
  postError?: string;
};

export type CandidateInfo = {
  key: string;
  name: string;
  outcome: "review" | "eligible";
  quality: number;
  rankingSummary: string;
  grant: boolean;
  authorizationRequired: boolean;
};

export type CollectionRecommendation = {
  unit: number;
  kind: "missing" | "upgrade";
  advisory: true;
  automatic: false;
  requiresConfirmation: true;
  reason: string;
  candidate?: CandidateInfo;
  installed?: {
    unit: number;
    quality?: number;
    name?: string;
    edition?: string;
  };
  warnings: string[];
};

export type CollectionAdvice = {
  advisory: true;
  automatic: false;
  titleId: string;
  season: number;
  desiredUnits: number[];
  installedUnits: number[];
  pendingUnits: number[];
  missingUnits: number[];
  notes: string[];
  recommendations: CollectionRecommendation[];
};

export type CollectionInput = {
  title: Title;
  season?: number;
  units?: number[];
  edition?: string;
  requested?: number[];
  owned?: OwnedEntry[];
  discovered?: Hit[];
};

const PENDING_STATES = new Set([
  "processing",
  "downloading",
  "checking",
  "staging",
  "pending",
  "transferring",
  "queued",
  "running",
  "published",
  "retry",
  "held",
  "covered",
]);

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function uniqueUnits(values: number[] | undefined) {
  return [...new Set((values ?? []).filter(positiveInteger))].sort((a, b) => a - b);
}

function desiredUnits(input: CollectionInput, season: number) {
  if (input.units) return uniqueUnits(input.units);
  if (input.title.kind === "movie" || input.title.kind === "animeMovie") return [1];
  const info = input.title.seasons?.[season - 1];
  const explicit = uniqueUnits(info?.units ?? input.title.units);
  if (explicit.length) return explicit;
  const released = info?.released ?? input.title.released ?? 0;
  return Array.from({ length: Math.max(0, released) }, (_, index) => index + 1);
}

function normalizedState(value: string | undefined) {
  const state = value?.trim().toLowerCase();
  return state || undefined;
}

function entryState(entry: OwnedEntry) {
  const state = normalizedState(entry.state) ?? "available";
  if (state === "available") return "installed";
  if (PENDING_STATES.has(state)) return "pending";
  const step = normalizedState(entry.stepState);
  const post = normalizedState(entry.postState);
  if (
    post === "pending" ||
    post === "working" ||
    post === "held" ||
    post === "handed" ||
    step === "preparing" ||
    step === "predownloading" ||
    step === "prestaged" ||
    step === "prestop" ||
    step === "bound"
  )
    return "pending";
  return "missing";
}

function pendingNote(unit: number, entry: OwnedEntry | undefined) {
  const head = "Unit " + unit + " is already pending; no duplicate recommendation.";
  if (!entry) return head;
  const state = normalizedState(entry.state);
  const step = normalizedState(entry.stepState);
  const post = normalizedState(entry.postState);
  const error = entry.postError?.trim();
  if (step || post || error) {
    const details: string[] = [];
    if (step) details.push("acquisition step " + step);
    if (post) details.push("post-transfer " + post);
    const hold = post === "held" || !!error;
    return (
      head +
      " Transfer staged/completed:" +
      (details.length ? " " + details.join("; ") + "." : "") +
      (error ? " Hold reason: " + error.slice(0, 40) + "." : "") +
      " Not missing" +
      (hold ? "; resolve the hold before retrying." : ".")
    );
  }
  return (
    head +
    (state && state !== "pending" ? " Current state: " + state + "." : "") +
    (state === "held" ? " Resolve the hold before retrying." : "")
  );
}

function finiteQuality(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function installedQuality(title: Title, entry: OwnedEntry, edition?: string) {
  const explicit = finiteQuality(entry.quality);
  if (explicit !== undefined) return explicit;
  if (!entry.name) return undefined;
  const pseudo: Hit = {
    provider: "library",
    ref: "installed:" + entry.unit,
    name: entry.name,
    bytes: entry.bytes,
    source: entry.source,
    bitrateKbps: entry.bitrateKbps,
    description: entry.description,
    edition: entry.edition,
    runtimeMinutes: entry.runtimeMinutes,
  };
  return evaluateQuality(title, pseudo, edition).quality;
}

function usable(verdict: Verdict): verdict is Verdict & { outcome: "review" | "eligible" } {
  return verdict.outcome !== "reject";
}

function candidateInfo(verdict: Verdict & { outcome: "review" | "eligible" }): CandidateInfo {
  return {
    key: verdict.key,
    name: verdict.hit.name,
    outcome: verdict.outcome,
    quality: verdict.quality,
    rankingSummary: verdict.ranking.summary,
    grant: !!verdict.hit.grant,
    authorizationRequired: !verdict.hit.grant,
  };
}

function cutBlocked(title: Title, verdict: Verdict, edition?: string) {
  if (title.kind !== "movie" || !edition?.trim()) return false;
  const cut = verdict.ranking.evidence?.cut;
  if (!cut) return false;
  if (cut.state === "conflict" || cut.state === "ambiguous") return true;
  if (cut.state !== "unknown") return false;
  // Criterion remains the documented pinnacle even when the cut is unlabeled,
  // but the advisory warns the owner to review the edition before approving.
  return verdict.ranking.band !== "criterion" && verdict.ranking.band !== "criterion-4k";
}

function candidateWarnings(verdict: Verdict & { outcome: "review" | "eligible" }) {
  const warnings: string[] = [];
  if (!verdict.hit.grant) warnings.push("Verify permissions and authorization before acquisition.");
  else warnings.push("Existing authorization still requires explicit approval; nothing is replaced.");
  if (verdict.ranking.band === "criterion" || verdict.ranking.band === "criterion-4k")
    warnings.push("Criterion release; review edition/cut before approving.");
  else if (verdict.ranking.evidence?.cut.state === "match")
    warnings.push("Review the matched edition/cut before approving.");
  return warnings;
}

export function recommendCollection(input: CollectionInput): CollectionAdvice {
  const season = positiveInteger(input.season ?? 1) ? (input.season ?? 1) : 1;
  const desired = desiredUnits(input, season);
  const notes: string[] = [];
  const installed = new Map<number, OwnedEntry>();
  const pending = new Set<number>();
  const pendingEntries = new Map<number, OwnedEntry>();
  for (const entry of input.owned ?? []) {
    if (!positiveInteger(entry.unit)) continue;
    const state = entryState(entry);
    if (state === "installed") {
      const old = installed.get(entry.unit);
      if (!old) installed.set(entry.unit, entry);
      else {
        const oldQuality = finiteQuality(old.quality);
        const newQuality = finiteQuality(entry.quality);
        if ((newQuality ?? -1) > (oldQuality ?? -1)) installed.set(entry.unit, entry);
      }
    } else if (state === "pending") {
      pending.add(entry.unit);
      const current = pendingEntries.get(entry.unit);
      const detailed = !!(
        entry.stepState ||
        entry.postState ||
        entry.postError ||
        !current ||
        (!current.stepState && !current.postState && !current.postError)
      );
      if (detailed) pendingEntries.set(entry.unit, entry);
    }
  }
  const effectivePending = new Set([...pending].filter((unit) => !installed.has(unit)));
  const installedUnits = [...installed.keys()].sort((a, b) => a - b);
  const pendingUnits = [...effectivePending]
    .filter((unit) => desired.includes(unit))
    .sort((a, b) => a - b);
  const missingUnits = desired.filter((unit) => !installed.has(unit) && !effectivePending.has(unit));
  const discovered = input.discovered ?? [];
  const recommendations: CollectionRecommendation[] = [];

  for (const unit of desired) {
    if (effectivePending.has(unit)) {
      notes.push(pendingNote(unit, pendingEntries.get(unit)));
      continue;
    }
    const target: Target = {
      data: input.title,
      season,
      units: [unit],
      ...(input.edition ? { edition: input.edition } : {}),
      ...(input.requested ? { requested: input.requested } : {}),
    };
    const allVerdicts = decide(target, discovered);
    const verdicts = allVerdicts.filter(
      (verdict): verdict is Verdict & { outcome: "review" | "eligible" } =>
        usable(verdict) && verdict.units.includes(unit),
    );
    const compatible = (verdict: Verdict & { outcome: "review" | "eligible" }) => {
      if (cutBlocked(input.title, verdict, input.edition)) {
        const cut = verdict.ranking.evidence?.cut;
        notes.push(
          "Unit " +
            unit +
            ": skipped " +
            verdict.hit.name.slice(0, 80) +
            " (" +
            (cut?.label ?? "edition not confirmed") +
            ").",
        );
        return false;
      }
      return true;
    };

    if (!installed.has(unit)) {
      const best = verdicts.find(compatible);
      if (best) {
        recommendations.push({
          unit,
          kind: "missing",
          advisory: true,
          automatic: false,
          requiresConfirmation: true,
          reason:
            "Unit " +
            unit +
            " is missing; candidate " +
            best.hit.name.slice(0, 100) +
            " is available for review." +
            (best.hit.grant
              ? " Existing authorization still requires explicit approval."
              : " Verify permissions and authorization first.") +
            " Advisory only; no transfer or approval was started.",
          candidate: candidateInfo(best),
          warnings: candidateWarnings(best),
        });
      } else {
        const rejected = allVerdicts.filter((verdict) => verdict.outcome === "reject").length;
        const uncovered = allVerdicts.filter(
          (verdict) => verdict.outcome !== "reject" && !verdict.units.includes(unit),
        ).length;
        const gaps = [
          ...(rejected ? [rejected + " rejected or incompatible"] : []),
          ...(uncovered ? [uncovered + " did not cover unit " + unit] : []),
        ];
        const detail = discovered.length
          ? " Reviewed " +
            discovered.length +
            " stored candidate(s)" +
            (gaps.length ? ": " + gaps.join(", ") : " for unit coverage") +
            "."
          : " No stored candidates were found for this unit.";
        recommendations.push({
          unit,
          kind: "missing",
          advisory: true,
          automatic: false,
          requiresConfirmation: true,
          reason:
            "Unit " +
            unit +
            " is missing and no compatible candidate was found." +
            detail +
            " Search again later or check /searches and /results. Advisory only.",
          warnings: ["No automatic discovery or acquisition was started."],
        });
      }
      continue;
    }

    const entry = installed.get(unit)!;
    const installedScore = installedQuality(input.title, entry, input.edition);
    if (installedScore === undefined) {
      notes.push(
        "Unit " +
          unit +
          ": installed quality metadata is missing; upgrade not recommended. Add release name, size or bitrate evidence before expecting upgrade advice.",
      );
      continue;
    }
    const usableCandidates = verdicts.filter(compatible);
    const better = usableCandidates.find((verdict) => verdict.quality > installedScore);
    if (!better) {
      let retained: string;
      if (!discovered.length) retained = "no discovered candidates";
      else if (!usableCandidates.length) retained = "no compatible candidate covers this unit";
      else {
        const top = usableCandidates[0];
        retained =
          "no strictly better compatible candidate (installed quality " +
          installedScore +
          ", best compatible quality " +
          top.quality +
          ")";
      }
      notes.push("Unit " + unit + ": retained installed release (" + retained + ").");
      continue;
    }
    const installedRelease = [
      entry.name ? entry.name.slice(0, 100) : "",
      entry.edition ? "edition " + entry.edition.slice(0, 60) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    recommendations.push({
      unit,
      kind: "upgrade",
      advisory: true,
      automatic: false,
      requiresConfirmation: true,
      reason:
        "Installed quality " +
        installedScore +
        " is below candidate quality " +
        better.quality +
        " (" +
        better.ranking.summary +
        ")." +
        (installedRelease ? " Installed release: " + installedRelease + "." : "") +
        " Candidate: " +
        better.hit.name.slice(0, 100) +
        " · key " +
        better.key.slice(0, 12) +
        " · " +
        better.outcome +
        " · " +
        (better.hit.grant ? "authorized; explicit confirmation still required" : "authorization required") +
        ". Advisory review only; existing media and progress are preserved and no automatic replacement occurs.",
      candidate: candidateInfo(better),
      installed: {
        unit,
        quality: installedScore,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.edition ? { edition: entry.edition } : {}),
      },
      warnings: candidateWarnings(better),
    });
  }

  return {
    advisory: true,
    automatic: false,
    titleId: input.title.id,
    season,
    desiredUnits: desired,
    installedUnits,
    pendingUnits,
    missingUnits,
    notes,
    recommendations,
  };
}

export type EditionCollectionInput = {
  editions: EditionInput[];
  installed?: { unit: number; edition?: string; quality?: number }[];
  units?: number[];
  manga: boolean;
  day?: string;
};

export type EditionUpgrade = {
  unit: number;
  installedEdition?: string;
  installedQuality?: number;
  edition: EditionInput;
  advisory: true;
  automatic: false;
  requiresConfirmation: true;
  reason: string;
};

export type EditionMissing = {
  unit: number;
  edition?: EditionInput;
  advisory: true;
  automatic: false;
  requiresConfirmation: true;
  reason: string;
};

export type EditionCollectionAdvice = {
  advisory: true;
  automatic: false;
  desiredUnits: number[];
  availableUnits: number[];
  installedUnits: number[];
  missing: EditionMissing[];
  upgrades: EditionUpgrade[];
  requiresReview: { unit: number; advisory: true; automatic: false; reason: string }[];
  unchanged: number[];
  notes: string[];
};

function defaultDay() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Mexico_City" }).format(new Date());
}

export function recommendEditionCollection(input: EditionCollectionInput): EditionCollectionAdvice {
  const day = input.day ?? defaultDay();
  const best = chooseEditions(input.editions, input.manga, day);
  const byId = new Map(input.editions.map((edition) => [edition.id, edition]));
  const availableUnits = [...best.keys()].sort((a, b) => a - b);
  const desired = input.units ? uniqueUnits(input.units) : availableUnits;
  const installed = new Map<number, { edition?: string; quality?: number }>();
  for (const entry of input.installed ?? []) {
    if (!positiveInteger(entry.unit)) continue;
    const editionQuality = entry.edition ? byId.get(entry.edition)?.quality : undefined;
    const quality = finiteQuality(entry.quality) ?? finiteQuality(editionQuality);
    const old = installed.get(entry.unit);
    if (!old) installed.set(entry.unit, { edition: entry.edition, quality });
    else if ((quality ?? -1) > (old.quality ?? -1))
      installed.set(entry.unit, { edition: entry.edition ?? old.edition, quality: quality ?? old.quality });
  }
  const notes: string[] = [];
  const missing: EditionMissing[] = [];
  const upgrades: EditionUpgrade[] = [];
  const requiresReview: EditionCollectionAdvice["requiresReview"] = [];
  const unchanged: number[] = [];

  for (const unit of desired) {
    const installedEntry = installed.get(unit);
    const bestId = best.get(unit);
    const bestEdition = bestId ? byId.get(bestId) : undefined;
    if (!installedEntry) {
      if (bestEdition) {
        missing.push({
          unit,
          edition: bestEdition,
          advisory: true,
          automatic: false,
          requiresConfirmation: true,
          reason:
            "Unit " +
            unit +
            " is missing; eligible edition " +
            bestEdition.id +
            " (quality " +
            bestEdition.quality +
            ") is available for review. Advisory only; no download or replacement was started.",
        });
      } else {
        missing.push({
          unit,
          advisory: true,
          automatic: false,
          requiresConfirmation: true,
          reason:
            "Unit " +
            unit +
            " is missing and no eligible released edition is available (future, special or wrong-language editions are not offered). Advisory only.",
        });
      }
      continue;
    }
    if (!bestEdition) {
      unchanged.push(unit);
      notes.push("Unit " + unit + ": no eligible released edition found; retained installed edition.");
      continue;
    }
    if (bestEdition.id === installedEntry.edition) {
      unchanged.push(unit);
      continue;
    }
    if (installedEntry.quality === undefined) {
      requiresReview.push({
        unit,
        advisory: true,
        automatic: false,
        reason:
          "Installed quality for unit " +
          unit +
          " is unknown; cannot recommend an upgrade safely. Record the installed edition or quality evidence before retrying.",
      });
      continue;
    }
    if (bestEdition.quality > installedEntry.quality) {
      upgrades.push({
        unit,
        ...(installedEntry.edition ? { installedEdition: installedEntry.edition } : {}),
        installedQuality: installedEntry.quality,
        edition: bestEdition,
        advisory: true,
        automatic: false,
        requiresConfirmation: true,
        reason:
          "Eligible edition " +
          bestEdition.id +
          " has quality " +
          bestEdition.quality +
          " above installed quality " +
          installedEntry.quality +
          (installedEntry.edition
            ? " (installed edition " + installedEntry.edition + ")"
            : " (installed edition not recorded)") +
          ". Advisory review only; existing files and reading progress are preserved and no automatic replacement occurs.",
      });
    } else {
      unchanged.push(unit);
      if (bestEdition.quality < installedEntry.quality)
        notes.push(
          "Unit " +
            unit +
            ": higher-quality installed edition retained (installed quality " +
            installedEntry.quality +
            ", best eligible " +
            bestEdition.quality +
            "); no downgrade.",
        );
    }
  }

  return {
    advisory: true,
    automatic: false,
    desiredUnits: desired,
    availableUnits,
    installedUnits: [...installed.keys()].sort((a, b) => a - b),
    missing,
    upgrades,
    requiresReview,
    unchanged: [...new Set(unchanged)].sort((a, b) => a - b),
    notes,
  };
}
