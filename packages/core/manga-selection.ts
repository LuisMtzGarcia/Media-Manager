import { createHash } from "node:crypto";
import type { Hit } from "./selection";
import {
  MANGA_QUALITY_POLICY,
  rankMangaListing,
  type MangaListingInput,
  type MangaListingRank,
} from "./manga-quality";

// Integration seam between listing claims and real manga selection. The
// quality policy is advisory and isolated: claim-only ranks may only provide
// deterministic attempt ordering and warnings. They never reject a first
// intake, invent a measured score or authorize replacement. Calls are guarded
// so an unavailable/unsupported policy leaves existing first-intake checks
// untouched.

function fallbackKey(hit: Hit, file?: string) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        hit.provider,
        hit.ref,
        hit.infoHash ?? "",
        hit.name,
        file ?? "",
        hit.bytes ?? null,
      ]),
    )
    .digest("hex");
}

export function mangaListingInput(hit: Hit, file?: string): MangaListingInput {
  const name = file
    ? (file.split("/").at(-1) ?? file) +
      (/\bdigital\b/i.test(hit.name) && !/\bdigital\b/i.test(file) ? " Digital" : "")
    : hit.name;
  return {
    name,
    provider: hit.provider,
    id: hit.ref,
    ref: hit.ref,
    ...(hit.infoHash ? { infoHash: hit.infoHash } : {}),
    ...(hit.issuer ? { issuer: hit.issuer } : {}),
    ...(hit.language ? { language: hit.language } : {}),
    ...(hit.bytes !== undefined ? { bytes: hit.bytes } : {}),
    ...(hit.seeds !== undefined ? { seeders: hit.seeds } : {}),
    ...(hit.description ? { description: hit.description } : {}),
  };
}

export function safeMangaListingRank(hit: Hit, file?: string): MangaListingRank | undefined {
  try {
    return rankMangaListing(mangaListingInput(hit, file));
  } catch {
    return undefined;
  }
}

export function mangaListingOrderKey(hit: Hit, file?: string) {
  const rank = safeMangaListingRank(hit, file);
  const fallback = fallbackKey(hit, file);
  const key = rank && typeof rank.orderKey === "string" && rank.orderKey ? rank.orderKey : "";
  return key ? key + "|" + fallback : fallback;
}

export function mangaQualitySummary(hit: Hit) {
  const measured = hit.measured;
  if (
    measured &&
    measured.policy === MANGA_QUALITY_POLICY &&
    /^[a-f0-9]{64}$/.test(measured.profileHash ?? "") &&
    measured.status === "measured" &&
    typeof measured.score === "number" &&
    Number.isFinite(measured.score) &&
    measured.score >= 0 &&
    measured.score <= 10000
  ) {
    return {
      quality: measured.score,
      band: "measured" as const,
      summary:
        "manga · measured quality " +
        measured.score +
        " (" +
        measured.policy +
        ", confidence " +
        (measured.confidence ?? "unknown") +
        ")",
      reasons: [
        "stored measured profile " + measured.profileHash,
        "measured evidence is advisory; installed files are preserved",
      ],
    };
  }
  if (measured && (measured.status === "ineligible" || measured.status === "rejected")) {
    return {
      quality: 0,
      band: "claim" as const,
      summary: "manga · measured evidence rejected (no upgrade score)",
      reasons: [
        ...(measured.reviewReasons?.length
          ? measured.reviewReasons
          : measured.reasons?.length
            ? measured.reasons
            : ["measured evidence has an explicit contradiction or integrity failure"]),
      ],
    };
  }
  if (measured && (measured.status === "review" || measured.status === "unverified")) {
    const unverified = measured.status === "unverified";
    return {
      quality: 0,
      band: "claim" as const,
      summary: unverified
        ? "manga · unverified measured evidence requires review (no upgrade score)"
        : "manga · measured evidence requires review (no upgrade score)",
      reasons: [
        ...(measured.reviewReasons?.length
          ? measured.reviewReasons
          : measured.reasons?.length
            ? measured.reasons
            : [
                unverified
                  ? "unverified measured evidence requires review; installed files are preserved"
                  : "measured evidence requires review; installed files are preserved",
              ]),
      ],
    };
  }
  const rank = safeMangaListingRank(hit);
  const warnings = rank ? [...rank.warnings, ...rank.reasons] : [];
  return {
    quality: 0,
    band: "claim" as const,
    summary: "manga · claim-only (no measured score)",
    reasons: [
      "listing claims do not establish measured image quality",
      ...warnings.slice(0, 3),
    ],
    orderKey: mangaListingOrderKey(hit),
  };
}

export function mangaClaimQualitySummary(hit: Hit) {
  const { summary, reasons } = mangaQualitySummary(hit);
  return {
    summary,
    reasons,
    orderKey: mangaListingOrderKey(hit),
  };
}
