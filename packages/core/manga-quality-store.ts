import { lstat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Title } from "./catalog";
import {
  compareMangaQuality,
  MANGA_QUALITY_POLICY,
  mangaQualityCanonicalHash,
  type MangaQualityAssessment,
  type MangaQualityComparison,
} from "./manga-quality";
import { measureMangaQuality } from "./manga-quality-measure";

export const MANGA_QUALITY_MAX_ARCHIVE_BYTES = 32 * 1024 ** 2;
export const MANGA_QUALITY_MAX_PAGES = 48;

type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

export type VerifiedMangaMeasurementInput = {
  title: Title;
  unit: number;
  editionId?: string;
  data: Buffer;
  fileSha256: string;
  pageCount: number;
  provenance?: { provider?: string; source?: string; offerId?: string };
};

export type StoredMangaQuality = {
  status:
    | "stored"
    | "reused"
    | "unsupported"
    | "error"
    | "review"
    | "unverified"
    | "rejected";
  profileHash?: string;
  reason?: string;
  comparison?: AdvisoryMangaQualityComparison;
};

export type AdvisoryMangaQualityComparison = {
  decision: MangaQualityComparison["decision"] | "unknown";
  advisory: true;
  automatic: false;
  preservesInstalled: true;
  gain?: number;
  reasons: string[];
};

export type StoredMangaQualityEvidence = {
  policy: string;
  status: "measured" | "review" | "unverified" | "ineligible";
  profileHash: string;
  score?: number;
  confidence?: string;
  editionId?: string;
  units: number[];
  reviewReasons: string[];
};

export type CompactMangaQualityProfile = {
  policy: string;
  profileHash: string;
  status: MangaQualityAssessment["status"] | "review";
  confidence: string;
  scope?: "full" | "sample" | "volume";
  score: number | null;
  gates: MangaQualityAssessment["gates"];
  failedGates: MangaQualityAssessment["failedGates"];
  gateStates?: MangaQualityAssessment["gateStates"];
  unknownGates?: MangaQualityAssessment["unknownGates"];
  contradictionGates?: MangaQualityAssessment["contradictionGates"];
  criteria?: MangaQualityAssessment["criteria"];
  metrics?: MangaQualityAssessment["metrics"];
  flags: string[];
  reasons: string[];
  reviewReasons: string[];
  logicalPageCount?: number;
  physicalEntryCount?: number;
  pageEquivalents?: number;
  editionId?: string;
  units?: number[];
  tools?: MangaQualityAssessment["tools"];
  fileSha256: string;
  measurement:
    | { scope: "sample"; selectedPageEquivalents: { unit: number; index: number }[] }
    | { scope: "full" }
    | {
        scope: "volume";
        firstUnit: number;
        lastUnit: number;
        pageCount: number;
        bytes: number;
      };
  provenance: { provider: string; source: string; offerId: string };
};

function sha256(data: Buffer | string) {
  return createHash("sha256").update(data).digest("hex");
}

function boundedUnits(unit: number) {
  return Number.isSafeInteger(unit) && unit > 0 && unit <= 100000;
}

function reviewReasonsFor(assessment: MangaQualityAssessment, evidence: unknown) {
  const reasons: string[] = [];
  const measurement = (
    evidence as {
      measurement?: {
        pages?: {
          metrics?: { contrastRange?: number; whiteClip?: number };
          geometry?: { contentHeight?: number };
        }[];
        sourcePages?: {
          decoded?: { width?: number; height?: number };
          pageEquivalents?: { split?: boolean; half?: string }[];
          spreadStatus?: string;
          logicalPages?: number;
          logicalPageEvidence?: string;
        }[];
      };
    }
  )?.measurement;
  const pages = measurement?.pages ?? [];
  if (
    pages.some(
      (page) =>
        (typeof page.metrics?.contrastRange === "number" &&
          page.metrics.contrastRange <= 1 &&
          typeof page.metrics?.whiteClip === "number" &&
          page.metrics.whiteClip >= 0.98) ||
        (typeof page.geometry?.contentHeight === "number" && page.geometry.contentHeight <= 0),
    )
  )
    reasons.push("extra-blank-page requires reviewed page manifest");
  for (const page of measurement?.sourcePages ?? []) {
    const width = page.decoded?.width;
    const height = page.decoded?.height;
    const equivalents = page.pageEquivalents ?? [];
    const labeledSpread =
      page.spreadStatus === "label-spread-full-bleed" ||
      page.spreadStatus === "verified-spread-full-bleed" ||
      (typeof page.logicalPages === "number" && page.logicalPages > 1);
    if (
      typeof width === "number" &&
      typeof height === "number" &&
      height > 0 &&
      width >= height * 1.1 &&
      equivalents.length === 1 &&
      equivalents[0]?.split !== true &&
      !labeledSpread
    ) {
      reasons.push("spread-count-mismatch requires verified page manifest");
      break;
    }
  }
  if (assessment.flags.includes("crop-risk") && reasons.length) {
    // Keep the policy flag/reason but retain the review gate above.
  }
  return reasons;
}

function compactPayload(
  assessment: MangaQualityAssessment,
  input: VerifiedMangaMeasurementInput,
  reviewReasons: string[] = [],
): CompactMangaQualityProfile {
  const review = reviewReasons.length > 0;
  return {
    policy: assessment.policy,
    profileHash: String(assessment.profileHash),
    status:
      assessment.status === "measured" && review ? "review" : assessment.status,
    confidence: assessment.confidence,
    ...(assessment.scope ? { scope: assessment.scope } : {}),
    score: review || assessment.status !== "measured" ? null : (assessment.score ?? null),
    gates: assessment.gates,
    failedGates: assessment.failedGates,
    ...(assessment.gateStates ? { gateStates: assessment.gateStates } : {}),
    ...(assessment.unknownGates ? { unknownGates: assessment.unknownGates } : {}),
    ...(assessment.contradictionGates
      ? { contradictionGates: assessment.contradictionGates }
      : {}),
    ...(assessment.criteria ? { criteria: assessment.criteria } : {}),
    ...(assessment.metrics ? { metrics: assessment.metrics } : {}),
    flags: assessment.flags,
    reasons: [...new Set([...assessment.reasons.slice(0, 16), ...reviewReasons])],
    reviewReasons,
    ...(assessment.logicalPageCount !== undefined
      ? { logicalPageCount: assessment.logicalPageCount }
      : {}),
    ...(assessment.physicalEntryCount !== undefined
      ? { physicalEntryCount: assessment.physicalEntryCount }
      : {}),
    ...(assessment.pageEquivalents !== undefined
      ? { pageEquivalents: assessment.pageEquivalents }
      : {}),
    ...(assessment.editionId ? { editionId: assessment.editionId } : {}),
    ...(assessment.units ? { units: assessment.units } : {}),
    ...(assessment.tools ? { tools: assessment.tools } : {}),
    fileSha256: input.fileSha256,
    measurement: assessment.sample
      ? {
          scope: "sample",
          selectedPageEquivalents: assessment.sample.selectedPageEquivalents.slice(0, 48),
        }
      : { scope: "full" },
    provenance: {
      provider: input.provenance?.provider ?? "local",
      source: input.provenance?.source ?? "verified-intake",
      offerId: input.provenance?.offerId ?? "sha256:" + input.fileSha256,
    },
  };
}

function reviewComparison(reviewReasons: string[]): AdvisoryMangaQualityComparison {
  return {
    decision: "review",
    advisory: true,
    automatic: false,
    preservesInstalled: true,
    reasons: reviewReasons.length
      ? reviewReasons
      : ["measured evidence requires manual review; installed media preserved"],
  };
}

function rejectComparison(reasons: string[]): AdvisoryMangaQualityComparison {
  return {
    decision: "reject",
    advisory: true,
    automatic: false,
    preservesInstalled: true,
    reasons: reasons.length
      ? reasons
      : ["measured evidence has an explicit contradiction or integrity failure"],
  };
}

function parseReviewReasons(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const value = (payload as { reviewReasons?: unknown }).reviewReasons;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function storedEvidenceStatus(
  rowStatus: unknown,
  payload: unknown,
): StoredMangaQualityEvidence["status"] {
  const assessment = payload as Partial<MangaQualityAssessment> | undefined;
  const assessmentStatus = (assessment as { status?: unknown } | undefined)?.status;
  if (
    assessmentStatus === "ineligible" ||
    (Array.isArray(assessment?.contradictionGates) &&
      assessment.contradictionGates.length > 0)
  )
    return "ineligible";
  if (assessmentStatus === "unverified") return "unverified";
  if (assessmentStatus === "review") return "review";
  if (rowStatus === "review" || parseReviewReasons(payload).length > 0) return "review";
  return "measured";
}

export async function measureVerifiedMangaQuality(input: VerifiedMangaMeasurementInput) {
  const title = input.title;
  if (title.kind !== "manga" || title.generated || title.retired) {
    return { status: "unsupported" as const, reason: "not-a-manga" };
  }
  if (
    !boundedUnits(input.unit) ||
    !input.data?.length ||
    input.data.length > MANGA_QUALITY_MAX_ARCHIVE_BYTES ||
    !Number.isSafeInteger(input.pageCount) ||
    input.pageCount < 1 ||
    input.pageCount > MANGA_QUALITY_MAX_PAGES ||
    !/^[a-f0-9]{64}$/.test(input.fileSha256)
  )
    return { status: "unsupported" as const, reason: "bounded-limit" };
  if (sha256(input.data) !== input.fileSha256)
    return { status: "unsupported" as const, reason: "hash-mismatch" };
  const editionId =
    input.editionId && input.editionId.trim()
      ? input.editionId.trim()
      : "chapter:" + title.id + ":" + input.unit;
  try {
    const result = await measureMangaQuality({
      archive: {
        bytes: new Uint8Array(input.data),
        fileSha256: input.fileSha256,
        unit: input.unit,
      },
      edition: {
        editionId,
        targetEditionId: editionId,
        language: "en",
        languageVerified: true,
        languageVerificationMethod: "verified-normalized-comicinfo",
        equivalentToTarget: true,
        mappingVerified: true,
      },
      identity: {
        verified: true,
        series: title.name,
        run: String(title.year),
        year: title.year,
      },
      target: {
        units: [input.unit],
        manifest: [{ unit: input.unit, pageCount: input.pageCount }],
      },
      pageOrder: {
        verified: true,
        method: "archive-order",
        reason: "verified normalized archive order",
      },
      provenance: {
        provider: input.provenance?.provider ?? "local",
        source: input.provenance?.source ?? "verified-intake",
        offerId: input.provenance?.offerId ?? "sha256:" + input.fileSha256,
      },
      scope: "full",
    });
    const reviewReasons = reviewReasonsFor(result.assessment, result.evidence);
    if (result.assessment.status === "ineligible") {
      const reasons = [
        ...result.assessment.reasons,
        ...reviewReasons,
      ].filter(Boolean);
      return {
        status: "rejected" as const,
        reason: reasons.join("; ") || "ineligible",
        reviewReasons: reasons,
        assessment: result.assessment,
        compact: compactPayload(result.assessment, { ...input, editionId }, reasons),
      };
    }
    if (result.assessment.status === "unverified") {
      const reasons = [
        ...reviewReasons,
        ...result.assessment.reasons,
      ].filter(Boolean);
      return {
        status: "review" as const,
        reason: reasons.join("; ") || "unverified",
        reviewReasons: reasons,
        assessment: result.assessment,
        compact: compactPayload(result.assessment, { ...input, editionId }, reasons),
      };
    }
    if (
      result.assessment.status !== "measured" ||
      typeof result.assessment.score !== "number" ||
      !result.assessment.profileHash
    )
      return {
        status: "unsupported" as const,
        reason: result.assessment.failedGates.slice(0, 3).join(",") || "not-measured",
      };
    const compact = compactPayload(result.assessment, { ...input, editionId }, reviewReasons);
    return {
      status: reviewReasons.length ? ("review" as const) : ("measured" as const),
      ...(reviewReasons.length ? { reason: reviewReasons.join("; ") } : {}),
      reviewReasons,
      assessment: result.assessment,
      compact,
    };
  } catch (error) {
    return {
      status: "error" as const,
      reason: error instanceof Error ? error.message.slice(0, 80) : "measurement-error",
    };
  }
}

export async function recordMangaQualityProfile(
  db: Db,
  input: VerifiedMangaMeasurementInput,
): Promise<StoredMangaQuality> {
  try {
    if (input.title.kind !== "manga" || input.title.generated || input.title.retired)
      return { status: "unsupported", reason: "not-a-manga" };
    const editionId =
      input.editionId && input.editionId.trim()
        ? input.editionId.trim()
        : "chapter:" + input.title.id + ":" + input.unit;
    const existing = await db.query(
      "select profile_hash,status,payload from manga_quality_profiles where policy=$1 and file_sha256=$2 and edition_id=$3 and title=$4 and units=$5::int[] limit 1",
      [MANGA_QUALITY_POLICY, input.fileSha256, editionId, input.title.id, [input.unit]],
    );
    if (existing.rowCount) {
      const profileHash = String(existing.rows[0].profile_hash);
      const reviewReasons = parseReviewReasons(existing.rows[0].payload);
      const storedStatus = storedEvidenceStatus(existing.rows[0].status, existing.rows[0].payload);
      if (storedStatus === "measured")
        return {
          status: "reused",
          profileHash,
          comparison: await compareStoredMangaQuality(db, {
            titleId: input.title.id,
            unit: input.unit,
            editionId,
            candidateFileSha256: input.fileSha256,
          }),
        };
      const reason = reviewReasons.join("; ") || "review";
      return {
        status: storedStatus === "ineligible" ? "rejected" : storedStatus,
        profileHash,
        reason,
        comparison:
          storedStatus === "ineligible"
            ? rejectComparison(reviewReasons.length ? reviewReasons : [reason])
            : reviewComparison(reviewReasons.length ? reviewReasons : [reason]),
      };
    }
    const measured = await measureVerifiedMangaQuality({ ...input, editionId });
    if (measured.status === "rejected")
      return {
        status: "rejected",
        profileHash: String(measured.assessment.profileHash),
        reason: measured.reason,
        comparison: rejectComparison(measured.reviewReasons?.length ? measured.reviewReasons : [measured.reason]),
      };
    if (measured.status !== "measured" && measured.status !== "review") {
      if (measured.status === "unsupported")
        return { status: "unsupported", reason: measured.reason };
      return { status: "error", reason: measured.reason };
    }
    const assessment = measured.assessment;
    const review = measured.status === "review";
    const reviewReasons = measured.reviewReasons ?? [];
    const compact = measured.compact;
    const unverified = assessment.status === "unverified";
    const inserted = await db.query(
      "insert into manga_quality_profiles(policy,profile_hash,file_sha256,title,unit,units,edition_id,scope,status,confidence,score,payload) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) on conflict(policy,profile_hash,file_sha256,title,edition_id) do nothing",
      [
        MANGA_QUALITY_POLICY,
        assessment.profileHash,
        input.fileSha256,
        input.title.id,
        input.unit,
        [input.unit],
        editionId,
        assessment.scope ?? "full",
        review ? "review" : "measured",
        assessment.confidence,
        review ? null : assessment.score,
        JSON.stringify(compact),
      ],
    );
    if (review)
      return {
        status: unverified ? "unverified" : "review",
        profileHash: String(assessment.profileHash),
        reason: reviewReasons.join("; "),
        comparison: reviewComparison(reviewReasons),
      };
    return {
      status: inserted.rowCount ? "stored" : "reused",
      profileHash: assessment.profileHash,
      comparison: await compareStoredMangaQuality(db, {
        titleId: input.title.id,
        unit: input.unit,
        editionId,
        candidateFileSha256: input.fileSha256,
      }),
    };
  } catch (error) {
    return {
      status: "error",
      reason: error instanceof Error ? error.message.slice(0, 80) : "quality-store-error",
    };
  }
}

export async function compareStoredMangaQuality(
  db: Db,
  input: {
    titleId: string;
    unit: number;
    editionId?: string;
    candidateFileSha256: string;
    policy?: string;
  },
): Promise<AdvisoryMangaQualityComparison> {
  const editionId = input.editionId?.trim();
  if (!editionId)
    return {
      decision: "unknown",
      advisory: true,
      automatic: false,
      preservesInstalled: true,
      reasons: ["equivalent edition is unknown; distinct editions are not compared"],
    };
  const policies = input.policy ? [input.policy] : [MANGA_QUALITY_POLICY];
  const incumbent = (
    await db.query(
      "select payload from manga_quality_profiles where policy=$1 and title=$2 and unit=$3 and edition_id=$4 and file_sha256<>$5 order by created_at asc, profile_hash asc limit 1",
      [policies[0], input.titleId, input.unit, editionId, input.candidateFileSha256],
    )
  ).rows[0];
  const candidate = (
    await db.query(
      "select payload from manga_quality_profiles where policy=$1 and title=$2 and unit=$3 and edition_id=$4 and file_sha256=$5 order by created_at asc, profile_hash asc limit 1",
      [policies[0], input.titleId, input.unit, editionId, input.candidateFileSha256],
    )
  ).rows[0];
  if (!incumbent || !candidate) {
    return {
      decision: "unknown",
      advisory: true,
      automatic: false,
      preservesInstalled: true,
      reasons: ["measured evidence unavailable for an equivalent edition"],
    };
  }
  const incumbentReview = parseReviewReasons(incumbent.payload);
  const candidateReview = parseReviewReasons(candidate.payload);
  const installed = incumbent.payload as MangaQualityAssessment;
  const assessed = candidate.payload as MangaQualityAssessment;
  const installedStatus = storedEvidenceStatus("measured", installed);
  const candidateStatus = storedEvidenceStatus("measured", assessed);
  if (candidateStatus === "ineligible")
    return rejectComparison(candidateReview.length ? candidateReview : assessed.reasons ?? []);
  if (candidateStatus === "unverified")
    return reviewComparison([
      ...new Set([
        ...candidateReview,
        ...(assessed.reasons ?? []),
        "candidate has unknown/unverified gates requiring review",
      ]),
    ]);
  if (installedStatus === "ineligible" || installedStatus === "unverified")
    return reviewComparison([
      ...new Set([
        ...installed.reasons ?? [],
        "installed evidence is not a verified measured baseline; install media preserved",
      ]),
    ]);
  if (incumbentReview.length || candidateReview.length)
    return reviewComparison([...new Set([...incumbentReview, ...candidateReview])]);
  if (
    installed?.policy !== MANGA_QUALITY_POLICY ||
    assessed?.policy !== MANGA_QUALITY_POLICY ||
    installedStatus !== "measured" ||
    candidateStatus !== "measured" ||
    typeof installed.score !== "number" ||
    typeof assessed.score !== "number"
  ) {
    return {
      decision: "unknown",
      advisory: true,
      automatic: false,
      preservesInstalled: true,
      reasons: ["unsupported or cross-version measured evidence is not comparable"],
    };
  }
  try {
    const comparison = compareMangaQuality(installed, assessed);
    return {
      decision: comparison.decision,
      advisory: true,
      automatic: false,
      preservesInstalled: true,
      ...(comparison.gain !== undefined ? { gain: comparison.gain } : {}),
      reasons: comparison.reasons,
    };
  } catch {
    return {
      decision: "unknown",
      advisory: true,
      automatic: false,
      preservesInstalled: true,
      reasons: ["measured evidence could not be compared safely"],
    };
  }
}

export async function storedMangaQualityByHash(
  db: Db,
  input: { titleId: string; hashes: readonly string[] },
): Promise<Map<string, StoredMangaQualityEvidence[]>> {
  const hashes = [...new Set(input.hashes)]
    .filter((hash) => /^[a-f0-9]{64}$/.test(hash))
    .slice(0, 200);
  const output = new Map<string, StoredMangaQualityEvidence[]>();
  if (!hashes.length) return output;
  const rows = (
    await db.query(
      "select file_sha256,policy,profile_hash,status,score,confidence,edition_id,units,payload from manga_quality_profiles where policy=$1 and title=$2 and file_sha256=any($3::text[]) and status in ('measured','review') order by file_sha256 asc, unit asc, profile_hash asc limit 1000",
      [MANGA_QUALITY_POLICY, input.titleId, hashes],
    )
  ).rows;
  for (const row of rows) {
    const hash = String(row.file_sha256);
    const units = Array.isArray(row.units)
      ? row.units
          .map((unit: unknown) => Number(unit))
          .filter((unit: number) => Number.isSafeInteger(unit) && unit > 0)
      : [];
    const reviewReasons = parseReviewReasons(row.payload);
    const status = storedEvidenceStatus(row.status, row.payload);
    const entry: StoredMangaQualityEvidence = {
      policy: String(row.policy),
      status,
      profileHash: String(row.profile_hash),
      ...(status === "measured" && typeof row.score === "number" ? { score: row.score } : {}),
      ...(typeof row.confidence === "string" ? { confidence: row.confidence } : {}),
      ...(typeof row.edition_id === "string" ? { editionId: row.edition_id } : {}),
      units,
      reviewReasons,
    };
    const list = output.get(hash) ?? [];
    if (list.length < 20) list.push(entry);
    output.set(hash, list);
  }
  return output;
}

export async function storedMangaQualityForFile(
  db: Db,
  input: { titleId: string; fileSha256: string; units?: readonly number[] },
): Promise<StoredMangaQualityEvidence[]> {
  const rows = (
    await db.query(
      "select policy,profile_hash,status,score,confidence,edition_id,units,payload from manga_quality_profiles where policy=$1 and title=$2 and file_sha256=$3 and status in ('measured','review') order by unit asc, profile_hash asc limit 500",
      [MANGA_QUALITY_POLICY, input.titleId, input.fileSha256],
    )
  ).rows;
  const wanted = input.units?.length ? new Set(input.units) : undefined;
  const output: StoredMangaQualityEvidence[] = [];
  for (const row of rows) {
    const units = Array.isArray(row.units)
      ? row.units
          .map((unit: unknown) => Number(unit))
          .filter((unit: number) => Number.isSafeInteger(unit) && unit > 0)
      : [];
    if (wanted && units.length && !units.some((unit: number) => wanted.has(unit))) continue;
    const reviewReasons = parseReviewReasons(row.payload);
    const status = storedEvidenceStatus(row.status, row.payload);
    output.push({
      policy: String(row.policy),
      status,
      profileHash: String(row.profile_hash),
      ...(status === "measured" && typeof row.score === "number" ? { score: row.score } : {}),
      ...(typeof row.confidence === "string" ? { confidence: row.confidence } : {}),
      ...(typeof row.edition_id === "string" ? { editionId: row.edition_id } : {}),
      units,
      reviewReasons,
    });
  }
  return output;
}

async function recordMangaVolumeReview(
  db: Db,
  input: {
    title: Title;
    firstUnit: number;
    lastUnit: number;
    editionId: string;
    fileSha256: string;
    pageCount: number;
    bytes: number;
    reason?: string;
  },
): Promise<StoredMangaQuality> {
  const units = Array.from(
    { length: input.lastUnit - input.firstUnit + 1 },
    (_, index) => input.firstUnit + index,
  );
  const reason = input.reason ?? (
    "volume " +
    input.firstUnit +
    (input.lastUnit > input.firstUnit ? "-" + input.lastUnit : "") +
    " review pending verified chapter/page mapping and budgeted measurement"
  );
  const profileHash = mangaQualityCanonicalHash({
    policy: MANGA_QUALITY_POLICY,
    kind:
      input.lastUnit > input.firstUnit
        ? "multi-unit-volume-review"
        : "volume-budget-review",
    fileSha256: input.fileSha256,
    title: input.title.id,
    editionId: input.editionId,
    firstUnit: input.firstUnit,
    lastUnit: input.lastUnit,
    pageCount: input.pageCount,
  });
  const existing = await db.query(
    "select profile_hash,status,payload from manga_quality_profiles where policy=$1 and file_sha256=$2 and edition_id=$3 and title=$4 and units=$5::int[] limit 1",
    [MANGA_QUALITY_POLICY, input.fileSha256, input.editionId, input.title.id, units],
  );
  if (existing.rowCount) {
    const reviewReasons = parseReviewReasons(existing.rows[0].payload);
    return {
      status: "review",
      profileHash: String(existing.rows[0].profile_hash ?? profileHash),
      reason: reviewReasons.join("; ") || reason,
      comparison: reviewComparison(reviewReasons.length ? reviewReasons : [reason]),
    };
  }
  const compact: CompactMangaQualityProfile = {
    policy: MANGA_QUALITY_POLICY,
    profileHash,
    status: "review",
    confidence: "none",
    scope: "volume",
    score: null,
    gates: {
      identity: true,
      languageEnglish: true,
      editionEquivalent: true,
      coverageComplete: false,
      pagesComplete: false,
      integrityValid: false,
      pageOrderVerified: false,
      provenanceHash: true,
    },
    failedGates: [
      "coverageComplete",
      "pagesComplete",
      "integrityValid",
      "pageOrderVerified",
    ],
    flags: [],
    reasons: [reason],
    reviewReasons: [reason],
    editionId: input.editionId,
    units,
    fileSha256: input.fileSha256,
    measurement: {
      scope: "volume",
      firstUnit: input.firstUnit,
      lastUnit: input.lastUnit,
      pageCount: input.pageCount,
      bytes: input.bytes,
    },
    provenance: {
      provider: "local",
      source: "verified-intake",
      offerId: "sha256:" + input.fileSha256,
    },
  };
  const inserted = await db.query(
    "insert into manga_quality_profiles(policy,profile_hash,file_sha256,title,unit,units,edition_id,scope,status,confidence,score,payload) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) on conflict(policy,profile_hash,file_sha256,title,edition_id) do nothing",
    [
      MANGA_QUALITY_POLICY,
      profileHash,
      input.fileSha256,
      input.title.id,
      input.firstUnit,
      units,
      input.editionId,
      "volume",
      "review",
      "none",
      null,
      JSON.stringify(compact),
    ],
  );
  return {
    status: inserted.rowCount ? "review" : "reused",
    profileHash,
    ...(inserted.rowCount ? { reason } : {}),
    comparison: reviewComparison([reason]),
  };
}

export async function recordMangaQualityForAsset(
  db: Db,
  input: {
    title: Title;
    assetId: string;
    unit: number;
    filename: string;
    hash: string;
    pageCount: number;
  },
): Promise<StoredMangaQuality> {
  try {
    if (input.title.kind !== "manga" || input.title.generated || input.title.retired)
      return { status: "unsupported", reason: "not-a-manga" };
    if (!Number.isSafeInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > 100000)
      return { status: "unsupported", reason: "bounded-limit" };
    const source = (
      await db.query("select edition_id,volume_number from sources where asset=$1", [input.assetId])
    ).rows[0];
    const editionId = typeof source?.edition_id === "string" ? source.edition_id : undefined;
    let measuredUnit = input.unit;
    if (Number(source?.volume_number ?? 0) > 0) {
      if (!editionId) return { status: "unsupported", reason: "volume-edition-missing" };
      const mapping = (
        await db.query(
          "select first_unit,last_unit from editions where title=$1 and id=$2 and format='volume' and (language='en' or language like 'en-%') and released<=current_date",
          [input.title.id, editionId],
        )
      ).rows[0];
      if (!mapping) return { status: "unsupported", reason: "volume-edition-mapping-missing" };
      const first = Number(mapping.first_unit);
      const last = Number(mapping.last_unit);
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last - first > 500
      )
        return { status: "unsupported", reason: "volume-edition-mapping-invalid" };
      if (last > first || input.pageCount > MANGA_QUALITY_MAX_PAGES) {
        const stat = await lstat(input.filename);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1)
          return { status: "unsupported", reason: "bounded-limit" };
        const reasons: string[] = [];
        if (last > first)
          reasons.push(
            "multi-unit volume chapters " +
              first +
              "-" +
              last +
              " require verified chapter/page mapping before scoring",
          );
        if (input.pageCount > MANGA_QUALITY_MAX_PAGES)
          reasons.push(
            "volume page count " +
              input.pageCount +
              " exceeds measurement budget " +
              MANGA_QUALITY_MAX_PAGES +
              "; review without scoring never blocks first publication",
          );
        return await recordMangaVolumeReview(db, {
          title: input.title,
          firstUnit: first,
          lastUnit: last,
          editionId,
          fileSha256: input.hash,
          pageCount: input.pageCount,
          bytes: stat.size,
          ...(reasons.length ? { reason: reasons.join("; ") } : {}),
        });
      }
      measuredUnit = first;
    }
    if (input.pageCount > MANGA_QUALITY_MAX_PAGES)
      return { status: "unsupported", reason: "bounded-limit" };
    const stat = await lstat(input.filename);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size < 1 ||
      stat.size > MANGA_QUALITY_MAX_ARCHIVE_BYTES
    )
      return { status: "unsupported", reason: "bounded-limit" };
    const data = await readFile(input.filename);
    return await recordMangaQualityProfile(db, {
      title: input.title,
      unit: measuredUnit,
      ...(editionId ? { editionId } : {}),
      data,
      fileSha256: input.hash,
      pageCount: input.pageCount,
    });
  } catch (error) {
    return {
      status: "error",
      reason: error instanceof Error ? error.message.slice(0, 80) : "quality-measure-error",
    };
  }
}

export { MANGA_QUALITY_POLICY };
