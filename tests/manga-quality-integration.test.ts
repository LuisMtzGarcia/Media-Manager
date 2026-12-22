import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import type { Title } from "../packages/core/catalog";
import { MANGA_QUALITY_POLICY } from "../packages/core/manga-quality";
import {
  compareStoredMangaQuality,
  measureVerifiedMangaQuality,
  recordMangaQualityProfile,
  storedMangaQualityByHash,
  type VerifiedMangaMeasurementInput,
} from "../packages/core/manga-quality-store";
import { decide, type Hit, type Target } from "../packages/core/selection";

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
  async query(sql: string, params: unknown[] = []) {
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
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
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
