import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import sharp from "sharp";
import { normalizeBook } from "../packages/core/book-normalize";
import type { Title } from "../packages/core/catalog";
import { selectMangaCollection } from "../packages/core/manga";
import { collectMangaEvidence, decide, type Hit, type Target } from "../packages/core/selection";
import { MANGA_QUALITY_POLICY } from "../packages/core/manga-quality";
import {
  compareStoredMangaQuality,
  measureVerifiedMangaQuality,
  recordMangaQualityForAsset,
  recordMangaQualityProfile,
  storedMangaQualityByHash,
  type VerifiedMangaMeasurementInput,
} from "../packages/core/manga-quality-store";
import type { EditionInput } from "../packages/core/releases";

const title: Title = {
  id: "mangabaka:708",
  name: "Kagurabachi",
  year: 2023,
  kind: "manga",
  aliases: [],
};

function sha256(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}

async function artwork(
  width: number,
  height: number,
  options: { margin?: number; jpegQuality?: number; seed?: number } = {},
) {
  const margin = options.margin ?? 18;
  const seed = options.seed ?? 1;
  const data = Buffer.alloc(width * height * 3, 244);
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const index = (y * width + x) * 3;
      const grid = (x + seed) % 23 === 0 || (y + seed * 3) % 31 === 0;
      const hatch = (x + y + seed) % 41 < 5;
      const value = grid ? 24 : hatch ? 70 : 156 + ((x * 5 + y * 7 + seed) % 78);
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
    }
  }
  const image = sharp(data, { raw: { width, height, channels: 3 } });
  return options.jpegQuality
    ? image.jpeg({ quality: options.jpegQuality, chromaSubsampling: "4:2:0" }).toBuffer()
    : image.png().toBuffer();
}

async function blankPage(width = 180, height = 270) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();
}

function archiveOf(pages: Buffer[], unit = 120) {
  const files: Record<string, Uint8Array> = {};
  pages.forEach((page, index) => {
    files[String(index + 1).padStart(3, "0") + ".png"] = page;
  });
  files["ComicInfo.xml"] = strToU8(
    `<ComicInfo><Series>Kagurabachi</Series><Number>${unit}</Number><Year>2023</Year><LanguageISO>en</LanguageISO><PageCount>${pages.length}</PageCount></ComicInfo>`,
  );
  return Buffer.from(zipSync(files, { level: 0, mtime: new Date(2020, 0, 1) }));
}

function measurementInput(
  archive: Buffer,
  overrides: Partial<VerifiedMangaMeasurementInput> = {},
): VerifiedMangaMeasurementInput {
  const editionId = overrides.editionId ?? "chapter:mangabaka:708:120";
  return {
    title,
    unit: 120,
    editionId,
    data: archive,
    fileSha256: sha256(archive),
    pageCount: 1,
    provenance: { provider: "nyaa", source: "nyaa", offerId: "listing-120" },
    ...overrides,
  };
}

type ProfileRow = {
  policy: string;
  profile_hash: string;
  file_sha256: string;
  title: string;
  unit: number;
  units: number[];
  edition_id: string;
  scope: string;
  status: string;
  confidence: string;
  score: number | null;
  payload: Record<string, unknown>;
  created_at: number;
};

class MemoryQualityDb {
  rows: ProfileRow[] = [];
  private serial = 0;
  sources = new Map<string, { edition_id?: string; volume_number?: number }>();
  editions = new Map<string, { first_unit: number; last_unit: number }>();
  async query(sql: string, params: unknown[] = []) {
    if (sql.includes("select edition_id,volume_number from sources where asset=$1")) {
      const row = this.sources.get(String(params[0]));
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
    }
    if (sql.includes("select first_unit,last_unit from editions where title=$1 and id=$2")) {
      const row = this.editions.get(String(params[0]) + "|" + String(params[1]));
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
    }
    if (sql.includes("select profile_hash,status,payload from manga_quality_profiles")) {
      const [policy, fileSha, editionId, titleId, units] = params as [
        string,
        string,
        string,
        string,
        number[],
      ];
      const row = this.rows.find(
        (item) =>
          item.policy === policy &&
          item.file_sha256 === fileSha &&
          item.edition_id === editionId &&
          item.title === titleId &&
          item.units.length === units.length &&
          item.units.every((unit, index) => unit === units[index]),
      );
      return { rowCount: row ? 1 : 0, rows: row ? [{ profile_hash: row.profile_hash, status: row.status, payload: row.payload }] : [] };
    }
    if (sql.includes("insert into manga_quality_profiles")) {
      const [
        policy,
        profileHash,
        fileSha,
        titleId,
        unit,
        units,
        editionId,
        scope,
        status,
        confidence,
        score,
        payload,
      ] = params as [
        string,
        string,
        string,
        string,
        number,
        number[],
        string,
        string,
        string,
        string,
        number | null,
        string,
      ];
      const exists = this.rows.some(
        (item) =>
          item.policy === policy &&
          item.profile_hash === profileHash &&
          item.file_sha256 === fileSha &&
          item.title === titleId &&
          item.edition_id === editionId,
      );
      if (exists) return { rowCount: 0, rows: [] };
      this.rows.push({
        policy,
        profile_hash: profileHash,
        file_sha256: fileSha,
        title: titleId,
        unit,
        units,
        edition_id: editionId,
        scope,
        status,
        confidence,
        score,
        payload: JSON.parse(payload),
        created_at: this.serial++,
      });
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes("select payload from manga_quality_profiles")) {
      const [policy, titleId, unit, editionId, candidateHash] = params as [
        string,
        string,
        number,
        string,
        string,
      ];
      const exclude = sql.includes("file_sha256<>$5");
      const matching = this.rows
        .filter(
          (row) =>
            row.policy === policy &&
            row.title === titleId &&
            row.unit === unit &&
            row.edition_id === editionId &&
            (exclude ? row.file_sha256 !== candidateHash : row.file_sha256 === candidateHash),
        )
        .sort(
          (a, b) =>
            a.created_at - b.created_at || a.profile_hash.localeCompare(b.profile_hash),
        );
      const row = matching[0];
      return { rowCount: row ? 1 : 0, rows: row ? [{ payload: row.payload }] : [] };
    }
    if (sql.includes("select file_sha256,policy,profile_hash,status,score")) {
      const [policy, titleId, hashes] = params as [string, string, string[]];
      const rows = this.rows
        .filter(
          (row) =>
            row.policy === policy &&
            row.title === titleId &&
            hashes.includes(row.file_sha256) &&
            (row.status === "measured" || row.status === "review"),
        )
        .map((row) => ({ ...row, payload: row.payload }));
      return { rowCount: rows.length, rows };
    }
    throw new Error("unexpected fake SQL: " + sql.slice(0, 80));
  }
}

test("verified acquired chapter 120 retains compact versioned evidence and reuses identical bytes", async () => {
  const page = await artwork(180, 270);
  const archive = archiveOf([page]);
  const input = measurementInput(archive);
  const first = await measureVerifiedMangaQuality(input);
  assert.equal(first.status, "measured");
  if (first.status !== "measured") return;
  assert.equal(first.assessment.status, "measured");
  assert.equal(first.assessment.policy, MANGA_QUALITY_POLICY);
  assert.equal(typeof first.assessment.score, "number");
  assert.equal(first.compact.status, "measured");
  assert.equal(first.compact.score, first.assessment.score);
  assert.deepEqual(first.compact.reviewReasons, []);
  assert.equal(first.compact.provenance.offerId, "listing-120");
  assert.match(first.compact.profileHash, /^[a-f0-9]{64}$/);
  const serialized = JSON.stringify(first.compact);
  assert.ok(serialized.length < 12000, "retained evidence stays compact");
  assert.ok(!serialized.includes("data:image"));
  assert.ok(!serialized.includes("fingerprint"));

  const second = await measureVerifiedMangaQuality(input);
  assert.equal(second.status, "measured");
  if (second.status !== "measured") return;
  assert.equal(second.compact.profileHash, first.compact.profileHash);
  assert.equal(second.compact.score, first.compact.score);
  assert.deepEqual(second.compact, first.compact);

  const unsupported = await measureVerifiedMangaQuality(
    measurementInput(Buffer.from(archive), { data: Buffer.concat([archive, Buffer.from([0])]) }),
  );
  assert.equal(unsupported.status, "unsupported");
  assert.equal(unsupported.reason, "hash-mismatch");
  assert.equal("compact" in unsupported, false);

  const db = new MemoryQualityDb();
  const stored = await recordMangaQualityProfile(db, input);
  assert.equal(stored.status, "stored");
  assert.equal(stored.profileHash, first.compact.profileHash);
  const reused = await recordMangaQualityProfile(db, input);
  assert.equal(reused.status, "reused");
  assert.equal(reused.profileHash, first.compact.profileHash);
  assert.equal(db.rows.length, 1, "identical chapter bytes never duplicate profile rows");

  const byHash = await storedMangaQualityByHash(db, {
    titleId: title.id,
    hashes: [input.fileSha256],
  });
  assert.equal(byHash.get(input.fileSha256)?.[0]?.status, "measured");
  assert.equal(byHash.get(input.fileSha256)?.[0]?.score, first.compact.score);
});

test("extra blank pages and unconfirmed spreads route measured evidence to review", async () => {
  const portrait = await artwork(180, 270);
  const blank = await blankPage();
  const blankArchive = archiveOf([portrait, blank]);
  const blankResult = await measureVerifiedMangaQuality(
    measurementInput(blankArchive, { pageCount: 2 }),
  );
  assert.equal(blankResult.status, "review");
  if (blankResult.status !== "review") return;
  assert.ok(blankResult.reviewReasons.includes("extra-blank-page requires reviewed page manifest"));
  assert.equal(blankResult.compact.status, "review");
  assert.equal(blankResult.compact.score, null);

  const landscape = await artwork(640, 400, { margin: 0 });
  const spreadArchive = archiveOf([landscape]);
  const spreadResult = await measureVerifiedMangaQuality(measurementInput(spreadArchive));
  assert.equal(spreadResult.status, "review");
  if (spreadResult.status !== "review") return;
  assert.ok(
    spreadResult.reviewReasons.includes("spread-count-mismatch requires verified page manifest"),
  );
  assert.equal(spreadResult.compact.score, null);

  const db = new MemoryQualityDb();
  const cleanInput = measurementInput(archiveOf([portrait]));
  const clean = await recordMangaQualityProfile(db, cleanInput);
  assert.equal(clean.status, "stored");
  const reviewed = await recordMangaQualityProfile(
    db,
    measurementInput(blankArchive, { pageCount: 2 }),
  );
  assert.equal(reviewed.status, "review");
  assert.match(reviewed.reason ?? "", /extra-blank-page/);
  assert.equal(reviewed.comparison?.decision, "review");
  assert.equal(reviewed.comparison?.automatic, false);
  assert.equal(reviewed.comparison?.preservesInstalled, true);

  const compared = await compareStoredMangaQuality(db, {
    titleId: title.id,
    unit: 120,
    editionId: "chapter:mangabaka:708:120",
    candidateFileSha256: sha256(blankArchive),
  });
  assert.equal(compared.decision, "review");
  assert.equal(compared.advisory, true);
  assert.equal(compared.automatic, false);
  assert.equal(compared.preservesInstalled, true);
  assert.ok(compared.reasons.some((reason) => reason.includes("extra-blank-page")));

  const spreadRecord = await recordMangaQualityProfile(
    db,
    measurementInput(spreadArchive),
  );
  assert.equal(spreadRecord.status, "review");
  assert.match(spreadRecord.reason ?? "", /spread-count-mismatch/);
  const reviewedRows = db.rows.filter((row) => row.status === "review");
  assert.equal(reviewedRows.length, 2);
  assert.ok(reviewedRows.every((row) => row.score === null));
});

test("measured evidence is used only for equivalent editions, stays advisory, and malformed evidence falls back to claim-only", async () => {
  const first = measurementInput(archiveOf([await artwork(180, 270, { seed: 2 })]));
  const second = measurementInput(
    archiveOf([await artwork(180, 270, { seed: 3, jpegQuality: 55 })]),
  );
  const db = new MemoryQualityDb();
  const storedFirst = await recordMangaQualityProfile(db, first);
  assert.equal(storedFirst.status, "stored");
  const storedSecond = await recordMangaQualityProfile(db, second);
  assert.equal(storedSecond.status, "stored");
  assert.ok(["keep", "upgrade", "review"].includes(storedSecond.comparison?.decision ?? "unknown"));
  assert.equal(storedSecond.comparison?.decision === "unknown", false);
  assert.equal(storedSecond.comparison?.automatic, false);
  assert.equal(storedSecond.comparison?.preservesInstalled, true);

  const distinct = await compareStoredMangaQuality(db, {
    titleId: title.id,
    unit: 120,
    editionId: "chapter:other-edition:120",
    candidateFileSha256: second.fileSha256,
  });
  assert.equal(distinct.decision, "unknown");
  assert.equal(distinct.automatic, false);
  assert.match(distinct.reasons.join(" "), /equivalent edition/);

  const target: Target = { data: title, season: 1, units: [120] };
  const measuredHit: Hit = {
    provider: "local",
    ref: "measured-artifact",
    name: "Kagurabachi c120 [English]",
    language: "en",
    seeds: 1,
    coverage: [120],
    measured: {
      policy: MANGA_QUALITY_POLICY,
      status: "measured",
      profileHash: storedSecond.profileHash ?? "a".repeat(64),
      score: 9200,
      confidence: "high",
    },
  };
  const claimHit: Hit = {
    provider: "nyaa",
    ref: "claim-only",
    name: "Kagurabachi c120 [Digital] [English]",
    infoHash: "e".repeat(40),
    language: "en",
    seeds: 99,
    coverage: [120],
  };
  const ranked = decide(target, [claimHit, measuredHit]);
  assert.equal(ranked[0].hit.ref, "measured-artifact");
  assert.equal(ranked[0].quality, 9200);
  assert.equal(ranked[0].ranking.band, "measured");
  const claim = ranked.find((entry) => entry.hit.ref === "claim-only");
  assert.equal(claim?.quality, 0);
  assert.equal(claim?.ranking.band, "claim");
  assert.match(claim?.ranking.summary ?? "", /claim-only \(no measured score\)/);

  const malformed: Hit = {
    provider: "local",
    ref: "malformed-evidence",
    name: "Kagurabachi c120",
    seeds: 1,
    coverage: [120],
    measured: {
      policy: "manga-quality/999",
      status: "measured",
      profileHash: "not-a-hash",
      score: 999999,
    },
  };
  const malformedRanked = decide(target, [malformed]);
  assert.equal(malformedRanked[0].outcome, "review");
  assert.equal(malformedRanked[0].quality, 0);
  assert.equal(malformedRanked[0].ranking.band, "claim");
  assert.match(malformedRanked[0].ranking.summary, /claim-only \(no measured score\)/);
});

test("normalization preserves labeled logical spreads and measured spread evidence", async () => {
  const portrait = await artwork(180, 270);
  const landscape = await artwork(640, 400, { margin: 0 });
  const raw = Buffer.from(
    zipSync(
      {
        "001.png": portrait,
        "002-003.png": landscape,
        "004.png": portrait,
      },
      { level: 0, mtime: new Date(2020, 0, 1) },
    ),
  );
  const normalized = await normalizeBook(raw, title, 120, true);
  const files = unzipSync(normalized);
  assert.deepEqual(Object.keys(files).sort(), [
    "0001.png",
    "0002-p002-003.png",
    "0003.png",
    "ComicInfo.xml",
  ]);
  const result = await measureVerifiedMangaQuality(
    measurementInput(normalized, { pageCount: 3 }),
  );
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  assert.equal(result.assessment.logicalPageCount, 4);
  assert.equal(result.assessment.physicalEntryCount, 3);
  assert.equal(result.compact.logicalPageCount, 4);
  assert.equal(result.compact.status, "measured");
  assert.deepEqual(result.compact.reviewReasons, []);
  // Archive order alone caps confidence at low; the labeled full-bleed spread
  // is preserved as logical evidence rather than routed back to review.
  assert.equal(result.assessment.confidence, "low");
});

test("stored profiles and selection distinguish unverified review from explicit rejection", async () => {
  const db = new MemoryQualityDb();
  const editionId = "chapter:mangabaka:708:120";
  const gates = {
    identity: true,
    languageEnglish: true,
    editionEquivalent: true,
    coverageComplete: true,
    pagesComplete: true,
    integrityValid: true,
    pageOrderVerified: true,
    provenanceHash: true,
  };
  const row = (
    serial: number,
    hash: string,
    rowStatus: string,
    payload: Record<string, unknown>,
    confidence: string,
    score: number | null,
  ): ProfileRow => ({
    policy: MANGA_QUALITY_POLICY,
    profile_hash: String(serial + 1).repeat(64).slice(0, 64),
    file_sha256: hash,
    title: title.id,
    unit: 120,
    units: [120],
    edition_id: editionId,
    scope: "full",
    status: rowStatus,
    confidence,
    score,
    payload,
    created_at: serial,
  });
  const baseline = row(
    0,
    "a".repeat(64),
    "measured",
    {
      policy: MANGA_QUALITY_POLICY,
      status: "measured",
      confidence: "high",
      score: 8000,
      gates,
      failedGates: [],
      flags: [],
      reasons: [],
      reviewReasons: [],
      units: [120],
      editionId,
    },
    "high",
    8000,
  );
  const unverified = row(
    1,
    "b".repeat(64),
    "review",
    {
      policy: MANGA_QUALITY_POLICY,
      status: "unverified",
      confidence: "none",
      gates: { ...gates, languageEnglish: false },
      failedGates: ["languageEnglish"],
      unknownGates: ["languageEnglish"],
      contradictionGates: [],
      flags: [],
      reasons: ["languageEnglish: English artifact language not verified"],
      reviewReasons: [],
      units: [120],
      editionId,
    },
    "none",
    null,
  );
  const rejected = row(
    2,
    "c".repeat(64),
    "review",
    {
      policy: MANGA_QUALITY_POLICY,
      status: "ineligible",
      confidence: "none",
      gates: { ...gates, pagesComplete: false },
      failedGates: ["pagesComplete"],
      unknownGates: [],
      contradictionGates: ["pagesComplete"],
      flags: [],
      reasons: ["pagesComplete: page count mismatch"],
      reviewReasons: [],
      units: [120],
      editionId,
    },
    "none",
    null,
  );
  db.rows.push(baseline, unverified, rejected);

  const unverifiedComparison = await compareStoredMangaQuality(db, {
    titleId: title.id,
    unit: 120,
    editionId,
    candidateFileSha256: unverified.file_sha256,
  });
  assert.equal(unverifiedComparison.decision, "review");
  assert.equal(unverifiedComparison.automatic, false);
  assert.equal(unverifiedComparison.preservesInstalled, true);
  assert.match(unverifiedComparison.reasons.join(" "), /unknown\/unverified/);

  const rejectedComparison = await compareStoredMangaQuality(db, {
    titleId: title.id,
    unit: 120,
    editionId,
    candidateFileSha256: rejected.file_sha256,
  });
  assert.equal(rejectedComparison.decision, "reject");
  assert.equal(rejectedComparison.automatic, false);
  assert.equal(rejectedComparison.preservesInstalled, true);
  assert.match(rejectedComparison.reasons.join(" "), /pagesComplete/);

  const stored = await storedMangaQualityByHash(db, {
    titleId: title.id,
    hashes: [baseline.file_sha256, unverified.file_sha256, rejected.file_sha256],
  });
  assert.equal(stored.get(baseline.file_sha256)?.[0]?.status, "measured");
  assert.equal(stored.get(baseline.file_sha256)?.[0]?.score, 8000);
  assert.equal(stored.get(unverified.file_sha256)?.[0]?.status, "unverified");
  assert.equal(stored.get(unverified.file_sha256)?.[0]?.score, undefined);
  assert.equal(stored.get(rejected.file_sha256)?.[0]?.status, "ineligible");
  assert.equal(stored.get(rejected.file_sha256)?.[0]?.score, undefined);

  const target: Target = { data: title, season: 1, units: [120] };
  const hit = (
    ref: string,
    measured: NonNullable<Hit["measured"]>,
  ): Hit => ({
    provider: "local",
    ref,
    name: "Kagurabachi c120 [English]",
    language: "en",
    seeds: 1,
    coverage: [120],
    measured,
  });
  const [unverifiedVerdict] = decide(target, [
    hit("unverified", {
      policy: MANGA_QUALITY_POLICY,
      status: "unverified",
      profileHash: unverified.profile_hash,
      reviewReasons: ["languageEnglish: English artifact language not verified"],
    }),
  ]);
  assert.equal(unverifiedVerdict.outcome, "review");
  assert.equal(unverifiedVerdict.quality, 0);
  assert.match(unverifiedVerdict.ranking.summary, /unverified measured evidence requires review/);

  const [rejectedVerdict] = decide(target, [
    hit("rejected", {
      policy: MANGA_QUALITY_POLICY,
      status: "ineligible",
      profileHash: rejected.profile_hash,
      reviewReasons: ["pagesComplete: page count mismatch"],
    }),
  ]);
  assert.equal(rejectedVerdict.outcome, "reject");
  assert.equal(rejectedVerdict.quality, 0);
  assert.match(rejectedVerdict.ranking.summary, /measured evidence rejected/);
});

test("198 page volume records a review fallback without blocking first publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mm-manga-volume-"));
  try {
    const filename = join(dir, "synthetic-volume.cbz");
    await writeFile(filename, Buffer.from("synthetic-volume-placeholder"));
    const db = new MemoryQualityDb();
    db.sources.set("asset-v1", { edition_id: "viz-en-v01", volume_number: 1 });
    db.editions.set(title.id + "|viz-en-v01", { first_unit: 1, last_unit: 8 });
    const result = await recordMangaQualityForAsset(db, {
      title,
      assetId: "asset-v1",
      unit: 1,
      filename,
      hash: "d".repeat(64),
      pageCount: 198,
    });
    assert.equal(result.status, "review");
    assert.match(result.reason ?? "", /198/);
    assert.match(result.reason ?? "", /never blocks first publication/);
    assert.equal(result.comparison?.decision, "review");
    assert.equal(result.comparison?.preservesInstalled, true);
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].status, "review");
    assert.equal(db.rows[0].scope, "volume");
    assert.equal(db.rows[0].score, null);
    assert.deepEqual(db.rows[0].units, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(
      (db.rows[0].payload.measurement as { pageCount?: number }).pageCount,
      198,
    );
    const repeated = await recordMangaQualityForAsset(db, {
      title,
      assetId: "asset-v1",
      unit: 1,
      filename,
      hash: "d".repeat(64),
      pageCount: 198,
    });
    assert.equal(repeated.status, "review");
    assert.equal(db.rows.length, 1);

    db.sources.set("asset-v2", { edition_id: "viz-en-single", volume_number: 2 });
    db.editions.set(title.id + "|viz-en-single", { first_unit: 9, last_unit: 9 });
    const budgetFallback = await recordMangaQualityForAsset(db, {
      title,
      assetId: "asset-v2",
      unit: 9,
      filename,
      hash: "e".repeat(64),
      pageCount: 198,
    });
    assert.equal(budgetFallback.status, "review");
    assert.match(budgetFallback.reason ?? "", /exceeds measurement budget 48/);
    assert.equal(db.rows.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("synthetic Kagurabachi acquisition uses actual LuCaZ, 1r0n and Rillant fixtures, reuses 120 and explains profile counts", async () => {
  const fixture = JSON.parse(
    readFileSync("tests/fixtures/kagurabachi-quality.json", "utf8"),
  ) as {
    listings: {
      id: string;
      provider: string;
      title: string;
      submitter: string;
      groupClaim: string;
      infoHash: string;
      files: { name: string }[];
    }[];
  };
  const hits: Hit[] = fixture.listings.map((listing) => ({
    provider: listing.provider,
    ref: "/view/" + listing.id,
    name: listing.title,
    infoHash: listing.infoHash,
    seeds: 12,
    issuer: listing.groupClaim ?? listing.submitter,
    language: "en",
    files: listing.files.map((file) => file.name),
    bytes: listing.files.length * 3_000_000,
  }));
  const ranges: [number, number, number][] = [
    [1, 1, 8],
    [2, 9, 18],
    [3, 19, 27],
    [4, 28, 37],
    [5, 38, 46],
    [6, 47, 56],
    [7, 57, 65],
    [8, 66, 74],
    [9, 75, 85],
  ];
  const editions: EditionInput[] = ranges.map(([number, start, end]) => ({
    id: "viz-en-v0" + number,
    format: "volume",
    language: "en",
    quality: 85,
    start,
    end,
    released: "2024-01-01",
    volume: number,
  }));
  const acquisitionTitle: Title = {
    id: "mangabaka:708",
    name: "Kagurabachi",
    year: 2023,
    kind: "manga",
    aliases: [],
    finished: false,
    publication: { through: 143, finished: false, source: "mangabaka" },
  };
  const target: Target = {
    data: acquisitionTitle,
    season: 1,
    units: [
      ...Array.from({ length: 119 }, (_, index) => index + 1),
      ...Array.from({ length: 23 }, (_, index) => index + 121),
    ],
    requested: Array.from({ length: 143 }, (_, index) => index + 1),
    availableUnits: [120],
    mangaCollection: true,
    editions: editions.map((entry) => ({
      id: entry.id,
      format: entry.format,
      language: entry.language,
      quality: entry.quality,
      start: entry.start,
      end: entry.end,
      released: entry.released,
      volume: entry.volume,
    })),
  };
  const evidence = collectMangaEvidence(target, hits);
  const plan = selectMangaCollection({
    desiredUnits: target.requested ?? target.units,
    availableUnits: [120],
    candidates: evidence.candidates,
    unresolved: evidence.unresolved,
    bonus: evidence.bonus,
  });
  const volumeEntries = plan.selected.filter((entry) => entry.kind === "volume");
  const chapterEntries = plan.selected.filter((entry) => entry.kind === "chapter");
  assert.deepEqual(volumeEntries.map((entry) => entry.number), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(
    chapterEntries.map((entry) => entry.number),
    Array.from({ length: 34 }, (_, index) => 86 + index),
  );
  assert.ok(
    volumeEntries.some(
      (entry) => entry.number === 8 && /Rillant/.test(entry.file ?? ""),
    ),
  );
  assert.deepEqual(plan.missingUnits, Array.from({ length: 23 }, (_, index) => 121 + index));
  assert.ok(!plan.selected.some((entry) => entry.kind === "chapter" && entry.number === 120));
  const fixtureFiles = new Set(fixture.listings.flatMap((listing) => listing.files.map((file) => file.name)));
  assert.ok(plan.selected.every((entry) => entry.file && fixtureFiles.has(entry.file)));

  const dir = await mkdtemp(join(tmpdir(), "mm-kagura-acquisition-"));
  try {
    const page = await artwork(48, 72, { margin: 8, seed: 5 });
    const archive = archiveOf([page], 86);
    const filename = join(dir, "synthetic-chapter.cbz");
    await writeFile(filename, archive);
    const archiveHash = sha256(archive);
    const db = new MemoryQualityDb();
    for (const [index, entry] of plan.selected.entries()) {
      const assetId = "asset-" + index;
      if (entry.kind === "volume") {
        assert.equal(typeof entry.editionId, "string");
        assert.ok(entry.editionFirst && entry.editionLast);
        db.sources.set(assetId, {
          edition_id: entry.editionId,
          volume_number: entry.number,
        });
        db.editions.set(acquisitionTitle.id + "|" + entry.editionId, {
          first_unit: entry.editionFirst,
          last_unit: entry.editionLast,
        });
        const recorded = await recordMangaQualityForAsset(db, {
          title: acquisitionTitle,
          assetId,
          unit: entry.editionFirst,
          filename,
          hash: archiveHash,
          pageCount: entry.number === 1 ? 198 : 64,
        });
        assert.equal(recorded.status, "review", "volume " + entry.number);
      } else {
        db.sources.set(assetId, {});
        const recorded = await recordMangaQualityForAsset(db, {
          title: acquisitionTitle,
          assetId,
          unit: entry.number,
          filename,
          hash: archiveHash,
          pageCount: 1,
        });
        assert.equal(recorded.status, "stored", "chapter " + entry.number);
      }
    }
    // 34 exact chapter files (86-119) become measured profiles; 9 volume files
    // (v01-v09) become one bounded review profile each (one row per volume with
    // its covered units array, not one row per chapter). Existing chapter 120 is
    // reused from availableUnits and is neither re-acquired nor re-profiled.
    assert.equal(
      db.rows.length,
      43,
      "34 measured chapter profiles + 9 volume review profiles = 43; reused chapter 120 adds none",
    );
    assert.equal(db.rows.filter((row) => row.status === "measured").length, 34);
    assert.equal(
      db.rows.filter((row) => row.status === "review" && row.scope === "volume").length,
      9,
    );
    assert.ok(
      db.rows
        .filter((row) => row.scope === "volume")
        .every((row) => row.score === null && row.confidence === "none"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
