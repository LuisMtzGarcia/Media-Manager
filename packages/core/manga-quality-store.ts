import { lstat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Title } from "./catalog";
import {
  compareMangaQuality,
  MANGA_QUALITY_POLICY,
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
  status: "stored" | "reused" | "unsupported" | "error" | "review";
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
  status: "measured" | "review";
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
  scope?: "full" | "sample";
  score: number | null;
  gates: MangaQualityAssessment["gates"];
  failedGates: MangaQualityAssessment["failedGates"];
  criteria?: MangaQualityAssessment["criteria"];
  metrics?: MangaQualityAssessment["metrics"];
  flags: string[];
  reasons: string[];
  reviewReasons: string[];
  editionId?: string;
  units?: number[];
  tools?: MangaQualityAssessment["tools"];
  fileSha256: string;
  measurement:
    | { scope: "sample"; selectedPageEquivalents: { unit: number; index: number }[] }
    | { scope: "full" };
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
          typeof page.metrics.whiteClip === "number" &&
          page.metrics.whiteClip >= 0.98) ||
        (typeof page.geometry?.contentHeight === "number" && page.geometry.contentHeight <= 0),
    )
  )
    reasons.push("extra-blank-page requires reviewed page manifest");
  for (const page of measurement?.sourcePages ?? []) {
    const width = page.decoded?.width;
    const height = page.decoded?.height;
    const equivalents = page.pageEquivalents ?? [];
    if (
      typeof width === "number" &&
      typeof height === "number" &&
      height > 0 &&
      width >= height * 1.1 &&
      equivalents.length === 1 &&
      equivalents[0]?.split !== true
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
    status: review ? "review" : assessment.status,
    confidence: assessment.confidence,
    ...(assessment.scope ? { scope: assessment.scope } : {}),
    score: review ? null : (assessment.score ?? null),
    gates: assessment.gates,
    failedGates: assessment.failedGates,
    ...(assessment.criteria ? { criteria: assessment.criteria } : {}),
    ...(assessment.metrics ? { metrics: assessment.metrics } : {}),
    flags: assessment.flags,
    reasons: [...new Set([...assessment.reasons.slice(0, 16), ...reviewReasons])],
    reviewReasons,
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

function parseReviewReasons(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const value = (payload as { reviewReasons?: unknown }).reviewReasons;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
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
    if (
      result.assessment.status !== "measured" ||
      typeof result.assessment.score !== "number" ||
      !result.assessment.profileHash
    )
      return {
        status: "unsupported" as const,
        reason: result.assessment.failedGates.slice(0, 3).join(",") || "not-measured",
      };
    const reviewReasons = reviewReasonsFor(result.assessment, result.evidence);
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
      if (existing.rows[0].status === "review" || reviewReasons.length)
        return {
          status: "review",
          profileHash,
          reason: reviewReasons.join("; ") || "review",
          comparison: reviewComparison(reviewReasons),
        };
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
    }
    const measured = await measureVerifiedMangaQuality({ ...input, editionId });
    if (measured.status !== "measured" && measured.status !== "review") {
      if (measured.status === "unsupported")
        return { status: "unsupported", reason: measured.reason };
      return { status: "error", reason: measured.reason };
    }
    const assessment = measured.assessment;
    const review = measured.status === "review";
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
        JSON.stringify(measured.compact),
      ],
    );
    if (review)
      return {
        status: "review",
        profileHash: String(assessment.profileHash),
        reason: measured.reviewReasons.join("; "),
        comparison: reviewComparison(measured.reviewReasons),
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
  if (incumbentReview.length || candidateReview.length)
    return reviewComparison([...new Set([...incumbentReview, ...candidateReview])]);
  const installed = incumbent.payload as MangaQualityAssessment;
  const assessed = candidate.payload as MangaQualityAssessment;
  const installedStatus = (installed as { status?: unknown })?.status;
  const candidateStatus = (assessed as { status?: unknown })?.status;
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
    const status = row.status === "review" || reviewReasons.length ? "review" : "measured";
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
    const status = row.status === "review" || reviewReasons.length ? "review" : "measured";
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
    if (
      !Number.isSafeInteger(input.pageCount) ||
      input.pageCount < 1 ||
      input.pageCount > MANGA_QUALITY_MAX_PAGES
    )
      return { status: "unsupported", reason: "bounded-limit" };
    const source = (
      await db.query("select edition_id,volume_number from sources where asset=$1", [input.assetId])
    ).rows[0];
    const editionId = typeof source?.edition_id === "string" ? source.edition_id : undefined;
    if (Number(source?.volume_number ?? 0) > 0) {
      // Multi-chapter volume files are not split by filename/aspect; only
      // verified single-unit coverage is measured.
      if (!editionId) return { status: "unsupported", reason: "volume-edition-missing" };
      const mapping = (
        await db.query(
          "select first_unit,last_unit from editions where title=$1 and id=$2 and format='volume' and (language='en' or language like 'en-%') and released<=current_date",
          [input.title.id, editionId],
        )
      ).rows[0];
      if (!mapping || Number(mapping.first_unit) !== Number(mapping.last_unit))
        return { status: "unsupported", reason: "multi-unit-volume-unsupported" };
    }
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
      unit: input.unit,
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
