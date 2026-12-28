import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { join } from "node:path";
import fsModule = require("node:fs");
import fspModule = require("node:fs/promises");
import videoModule = require("../packages/core/video");
import { catalog, type Title } from "../packages/core/catalog";
import {
  type Authorized,
  pendingSubtitleWork,
  pendingSubtitleWorkOf,
  prepare,
  verifyPublishedTracks,
} from "../packages/core/intake";
import { digest } from "../packages/core/state";
import { requiredSubtitleLanguages } from "../packages/core/movie-preferences";
import type { Storage } from "../packages/core/storage";

const MOVIE_ID = "tmdb:1858";
const EN_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nFirst line\n\n2\n00:00:45,000 --> 00:00:50,000\nLast line\n";
const ES_SRT =
  "1\n00:00:01,000 --> 00:00:05,000\nPrimera linea\n\n2\n00:00:45,000 --> 00:00:50,000\nUltima linea\n";

function replaceProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
  const old = target[key];
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => Object.defineProperty(target, key, { value: old, configurable: true, writable: true });
}

function title(kind: Title["kind"]): Title {
  const found = catalog.find((entry) => entry.id === MOVIE_ID);
  assert.ok(found);
  return { ...found, id: "synthetic:subtitle-" + kind, kind };
}

function runtime(t: test.TestContext, files: Map<string, Buffer>, audioLanguage = "eng") {
  const inspectCalls: { file: string; tracks: unknown[] }[] = [];
  const restoreRead = replaceProperty(fspModule, "readFile", (async (
    path: unknown,
    encoding?: unknown,
  ) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    const enc =
      typeof encoding === "string" ? encoding : (encoding as { encoding?: BufferEncoding })?.encoding;
    return enc ? data.toString(enc as BufferEncoding) : Buffer.from(data);
  }) as typeof fspModule.readFile);
  const restoreLstat = replaceProperty(fspModule, "lstat", (async (path: unknown) => {
    const data = files.get(String(path));
    if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
    return {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      nlink: 1,
      size: data.length,
    };
  }) as unknown as typeof fspModule.lstat);
  const restoreStream = replaceProperty(fsModule, "createReadStream", ((path: unknown) => {
    const data = files.get(String(path));
    if (!data) {
      return new Readable({
        read() {
          this.destroy(Object.assign(Error("ENOENT"), { code: "ENOENT" }));
        },
      });
    }
    return Readable.from([Buffer.from(data)]);
  }) as unknown as typeof fsModule.createReadStream);
  const restoreInspect = replaceProperty(videoModule, "inspectVideo", (async (
    file: string,
    tracks: unknown[],
  ) => {
    inspectCalls.push({ file, tracks: structuredClone(tracks) });
    return {
      action: "preserve",
      profile: "none",
      duration: 60,
      width: 1920,
      height: 1080,
      codec: "h264",
      pq: false,
      audio: [{ language: audioLanguage, codec: "aac", delivery: "no verified Atmos" }],
      embedded: [{ language: "eng", forced: false, codec: "subrip" }],
      subtitles: {
        ready: tracks.length >= 1,
        missing: tracks.length >= 1 ? [] : ["en"],
      },
      mediaInfo: ["AVC", "AAC"],
      mkvTracks: 3,
      ready: tracks.length >= 1,
    };
  }) as unknown as typeof videoModule.inspectVideo);
  t.after(() => {
    restoreInspect();
    restoreStream();
    restoreLstat();
    restoreRead();
  });
  return { inspectCalls };
}

function fakeStorage(files: Map<string, Buffer>) {
  const published: string[] = [];
  const storage = {
    intake: async (name: string) => {
      const path = join("virtual", "Downloads", "Complete", name);
      const data = files.get(path);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return { path, bytes: data.length };
    },
    dir: async (parts: string[]) => join("virtual", ...parts),
    publish: async (parts: string[], name: string, bytes: Buffer) => {
      const target = join("virtual", ...parts, name);
      const existing = files.get(target);
      if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
      files.set(target, Buffer.from(bytes));
      published.push(target);
      return target;
    },
    publishLarge: async (parts: string[], name: string, source: string, bytes: number, hash: string) => {
      const target = join("virtual", ...parts, name);
      const from = join("virtual", "Downloads", "Complete", source);
      const existing = files.get(target);
      if (existing) {
        if (existing.length !== bytes || digest(existing) !== hash)
          throw Error("MOVE_TARGET_MISMATCH");
        const sourceData = files.get(from);
        if (sourceData) {
          if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
          files.delete(from);
        }
        return target;
      }
      const data = files.get(from);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      if (data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
      files.set(target, Buffer.from(data));
      files.delete(from);
      published.push(target);
      return target;
    },
    moveFileTo: async (
      parts: string[],
      name: string,
      sourcePath: string,
      bytes: number,
      hash: string,
    ) => {
      const target = join("virtual", ...parts, name);
      const existing = files.get(target);
      if (existing) {
        if (existing.length !== bytes || digest(existing) !== hash)
          throw Error("MOVE_TARGET_MISMATCH");
        const sourceData = files.get(sourcePath);
        if (sourceData) {
          if (sourceData.length !== bytes || digest(sourceData) !== hash) throw Error("CHECKSUM");
          files.delete(sourcePath);
        }
        return target;
      }
      const data = files.get(sourcePath);
      if (!data) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      if (data.length !== bytes || digest(data) !== hash) throw Error("CHECKSUM");
      files.set(target, Buffer.from(data));
      files.delete(sourcePath);
      published.push(target);
      return target;
    },
  } as unknown as Storage;
  return { storage, published };
}

function fixture(t: test.TestContext, kind: Title["kind"] = "movie", audioLanguage = "eng") {
  const movie = Buffer.from("synthetic movie bytes for subtitle import verification");
  const hash = digest(movie);
  const files = new Map<string, Buffer>([
    [join("virtual", "Downloads", "Complete", hash + ".mkv"), movie],
  ]);
  const runtimeEnv = runtime(t, files, audioLanguage);
  const storageEnv = fakeStorage(files);
  const target = title(kind);
  const source = (evidence: unknown): Authorized => ({
    hash,
    source_name: hash + ".mkv",
    size_bytes: String(movie.length),
    evidence: evidence as Authorized["evidence"],
  });
  return { movie, hash, files, target, source, runtime: runtimeEnv, storage: storageEnv };
}

function videoReport(result: Awaited<ReturnType<typeof prepare>>) {
  return result.report as {
    ready: boolean;
    subtitles: { ready: boolean; missing: string[] };
    pendingSubtitles?: { status: string; verifiedFor: string; languages: string[] };
  };
}

function addProof(files: Map<string, Buffer>, hash: string) {
  const en = Buffer.from(EN_SRT);
  const es = Buffer.from(ES_SRT);
  const dir = join("virtual", "Downloads", "Complete");
  files.set(join(dir, "en.srt"), en);
  files.set(join(dir, "es-419.srt"), es);
  const proof = {
    verifiedFor: hash,
    tracks: [
      {
        name: "en.srt",
        hash: digest(en),
        language: "en",
        full: true as const,
        forced: false as const,
        verifiedDriftMs: 0,
      },
      {
        name: "es-419.srt",
        hash: digest(es),
        language: "es-MX",
        full: true as const,
        forced: false as const,
        verifiedDriftMs: 0,
      },
    ],
  };
  files.set(join(dir, "proof.json"), Buffer.from(JSON.stringify(proof)));
  return proof;
}

function addEnglishProof(files: Map<string, Buffer>, hash: string) {
  const en = Buffer.from(EN_SRT);
  const dir = join("virtual", "Downloads", "Complete");
  files.set(join(dir, "en.srt"), en);
  const proof = {
    verifiedFor: hash,
    tracks: [
      {
        name: "en.srt",
        hash: digest(en),
        language: "en",
        full: true as const,
        forced: false as const,
        verifiedDriftMs: 0,
      },
    ],
  };
  files.set(join(dir, "proof.json"), Buffer.from(JSON.stringify(proof)));
  return proof;
}

test("movie publication imports without subtitles, skips unverified sidecars and never reports ready", async (t) => {
  for (const evidence of [null, "invalid", "stale", "incomplete", "corrupt"] as const) {
    const env = fixture(t);
    const proof = addProof(env.files, env.hash);
    let input: unknown = null;
    if (evidence === "invalid") input = { verifiedFor: env.hash, tracks: [] };
    if (evidence === "stale") input = { ...proof, verifiedFor: "a".repeat(64) };
    if (evidence === "incomplete") {
      input = {
        ...proof,
        tracks: [proof.tracks[0], { ...proof.tracks[1], language: "fr" }],
      };
    }
    if (evidence === "corrupt") {
      const bad = Buffer.from([0xff, 0xfe, 0x00]);
      env.files.set(join("virtual", "Downloads", "Complete", "en.srt"), bad);
      input = {
        ...proof,
        tracks: [{ ...proof.tracks[0], hash: digest(bad) }, proof.tracks[1]],
      };
    }
    const result = await prepare(
      env.storage.storage,
      { id: env.target.id, data: env.target, season: 1, unit: 1 },
      env.source(input),
      true,
    );
    assert.equal(
      result.filename,
      join("virtual", "Library", "Movies", "Transformers (2007)", "Transformers (2007).mkv"),
    );
    const report = videoReport(result);
    assert.equal(report.ready, false);
    assert.equal(report.subtitles.ready, false);
    assert.deepEqual(report.subtitles.missing, ["en"]);
    assert.deepEqual(report.pendingSubtitles, {
      status: "pending",
      verifiedFor: env.hash,
      languages: ["en"],
    });
    assert.deepEqual(pendingSubtitleWorkOf(result.subtitleEvidence), {
      status: "pending",
      verifiedFor: env.hash,
      languages: ["en"],
    });
    assert.equal(
      env.storage.published.some((path) => path.endsWith(".srt")),
      false,
      evidence + " sidecar must be skipped",
    );
    assert.equal(
      env.files.has(
        join("virtual", "Library", "Movies", "Transformers (2007)", "Transformers (2007).mkv"),
      ),
      true,
    );
    assert.equal(
      await verifyPublishedTracks(
        env.storage.storage,
        { id: env.target.id, data: env.target, season: 1, unit: 1 },
        result.filename,
        env.hash,
        { hash: env.hash, evidence: result.subtitleEvidence },
      ),
      "pending",
    );
  }

  const recorded = fixture(t);
  const pending = await prepare(
    recorded.storage.storage,
    { id: recorded.target.id, data: recorded.target, season: 1, unit: 1 },
    recorded.source(pendingSubtitleWork(recorded.hash)),
    true,
  );
  assert.equal(videoReport(pending).ready, false);
  assert.equal(videoReport(pending).subtitles.ready, false);
  assert.equal(
    recorded.runtime.inspectCalls.some((call) => call.tracks.length > 0),
    false,
  );
});

test("verified movie subtitles still publish and reject tampered sidecars while non-movie gates stay intact", async (t) => {
  const env = fixture(t);
  const proof = addProof(env.files, env.hash);
  const result = await prepare(
    env.storage.storage,
    { id: env.target.id, data: env.target, season: 1, unit: 1 },
    env.source(proof),
    true,
  );
  const report = videoReport(result);
  assert.equal(report.ready, true);
  assert.equal(report.subtitles.ready, true);
  assert.equal("pendingSubtitles" in report, false);
  assert.deepEqual(report.subtitles.missing, []);
  assert.deepEqual(result.subtitleEvidence, proof);
  const dir = join("virtual", "Library", "Movies", "Transformers (2007)");
  assert.equal(env.files.has(join(dir, "Transformers (2007).en.srt")), true);
  assert.equal(env.files.has(join(dir, "Transformers (2007).es-419.srt")), true);
  assert.equal(
    await verifyPublishedTracks(
      env.storage.storage,
      { id: env.target.id, data: env.target, season: 1, unit: 1 },
      result.filename,
      env.hash,
      { hash: env.hash, evidence: proof },
    ),
    "verified",
  );
  const tampered = fixture(t);
  const tamperedProof = addProof(tampered.files, tampered.hash);
  await prepare(
    tampered.storage.storage,
    { id: tampered.target.id, data: tampered.target, season: 1, unit: 1 },
    tampered.source(tamperedProof),
    true,
  );
  tampered.files.delete(
    join("virtual", "Library", "Movies", "Transformers (2007)", "Transformers (2007).en.srt"),
  );
  await assert.rejects(
    verifyPublishedTracks(
      tampered.storage.storage,
      { id: tampered.target.id, data: tampered.target, season: 1, unit: 1 },
      join("virtual", "Library", "Movies", "Transformers (2007)", "Transformers (2007).mkv"),
      tampered.hash,
      { hash: tampered.hash, evidence: tamperedProof },
    ),
    /SUBTITLE_REVIEW/,
  );

  const tv = fixture(t, "tv");
  await assert.rejects(
    prepare(
      tv.storage.storage,
      { id: tv.target.id, data: tv.target, season: 1, unit: 1 },
      tv.source(null),
      true,
    ),
    /SUBTITLE_REVIEW/,
  );
  await assert.rejects(
    verifyPublishedTracks(
      tv.storage.storage,
      { id: tv.target.id, data: tv.target, season: 1, unit: 1 },
      join(
        "virtual",
        "Library",
        "TV Shows",
        "Transformers (2007)",
        "Season 01",
        "Transformers (2007) - S01E01.mkv",
      ),
      tv.hash,
      { hash: tv.hash, evidence: pendingSubtitleWork(tv.hash) },
    ),
    /STALE_EVIDENCE/,
  );
});

test("English-only subtitle evidence passes by default for movies and TV, including Frieren-style episodes", async (t) => {
  assert.deepEqual(requiredSubtitleLanguages(undefined), ["en"]);
  assert.deepEqual(requiredSubtitleLanguages("English"), ["en"]);
  assert.deepEqual(requiredSubtitleLanguages("Spanish"), ["en", "es"]);
  assert.deepEqual(requiredSubtitleLanguages("es-419"), ["en", "es"]);

  for (const kind of ["movie", "tv"] as const) {
    const env = fixture(t, kind);
    const proof = addEnglishProof(env.files, env.hash);
    const result = await prepare(
      env.storage.storage,
      { id: env.target.id, data: env.target, season: 1, unit: 1 },
      env.source(proof),
      true,
    );
    const report = videoReport(result);
    assert.equal(report.ready, true, kind);
    assert.equal(report.subtitles.ready, true, kind);
    assert.equal("pendingSubtitles" in report, false, kind);
    assert.deepEqual(report.subtitles.missing, [], kind);
    assert.deepEqual(result.subtitleEvidence, proof, kind);
    assert.equal(
      env.storage.published.some((path) => path.endsWith(".en.srt")),
      true,
      kind,
    );
    assert.equal(
      env.storage.published.some((path) => path.endsWith(".es.srt") || path.endsWith(".es-419.srt")),
      false,
      kind,
    );
    assert.equal(
      await verifyPublishedTracks(
        env.storage.storage,
        { id: env.target.id, data: env.target, season: 1, unit: 1 },
        result.filename,
        env.hash,
        { hash: env.hash, evidence: proof },
      ),
      "verified",
      kind,
    );
  }
});

test("anime movies follow the movie subtitle rule while keeping Japanese audio and episode holds", async (t) => {
  const japanese = fixture(t, "animeMovie", "jpn");
  const pending = await prepare(
    japanese.storage.storage,
    { id: japanese.target.id, data: japanese.target, season: 1, unit: 1 },
    japanese.source(null),
    true,
  );
  const pendingReport = videoReport(pending);
  assert.equal(pendingReport.ready, false);
  assert.equal(pendingReport.subtitles.ready, false);
  assert.deepEqual(pendingReport.subtitles.missing, ["en"]);
  assert.deepEqual(pendingReport.pendingSubtitles, {
    status: "pending",
    verifiedFor: japanese.hash,
    languages: ["en"],
  });
  assert.deepEqual(pendingSubtitleWorkOf(pending.subtitleEvidence), {
    status: "pending",
    verifiedFor: japanese.hash,
    languages: ["en"],
  });
  assert.equal(
    japanese.storage.published.some((path) => path.endsWith(".srt")),
    false,
  );
  assert.equal(
    await verifyPublishedTracks(
      japanese.storage.storage,
      { id: japanese.target.id, data: japanese.target, season: 1, unit: 1 },
      pending.filename,
      japanese.hash,
      { hash: japanese.hash, evidence: pending.subtitleEvidence },
    ),
    "pending",
  );

  const english = fixture(t, "animeMovie", "eng");
  await assert.rejects(
    prepare(
      english.storage.storage,
      { id: english.target.id, data: english.target, season: 1, unit: 1 },
      english.source(null),
      true,
    ),
    /AUDIO_REVIEW/,
  );

  const stale = fixture(t, "animeMovie", "jpn");
  const proof = addProof(stale.files, stale.hash);
  const staleResult = await prepare(
    stale.storage.storage,
    { id: stale.target.id, data: stale.target, season: 1, unit: 1 },
    stale.source({ ...proof, verifiedFor: "a".repeat(64) }),
    true,
  );
  assert.equal(videoReport(staleResult).ready, false);
  assert.deepEqual(videoReport(staleResult).pendingSubtitles, {
    status: "pending",
    verifiedFor: stale.hash,
    languages: ["en"],
  });
  assert.equal(
    stale.storage.published.some((path) => path.endsWith(".srt")),
    false,
  );

  for (const kind of ["tv", "anime"] as const) {
    const episode = fixture(t, kind, kind === "anime" ? "jpn" : "eng");
    await assert.rejects(
      prepare(
        episode.storage.storage,
        { id: episode.target.id, data: episode.target, season: 1, unit: 1 },
        episode.source(null),
        true,
      ),
      /SUBTITLE_REVIEW/,
      kind,
    );
  }
});

test("a request with a Spanish subtitle preference still requires Spanish evidence", async (t) => {
  const required = requiredSubtitleLanguages("Spanish");

  const movie = fixture(t, "movie");
  const englishOnly = addEnglishProof(movie.files, movie.hash);
  const pending = await prepare(
    movie.storage.storage,
    { id: movie.target.id, data: movie.target, season: 1, unit: 1 },
    movie.source(englishOnly),
    true,
    { requiredLanguages: required },
  );
  const pendingReport = videoReport(pending);
  assert.equal(pendingReport.ready, false);
  assert.equal(pendingReport.subtitles.ready, false);
  assert.deepEqual(pendingReport.subtitles.missing, ["en", "es"]);
  assert.deepEqual(pendingReport.pendingSubtitles, {
    status: "pending",
    verifiedFor: movie.hash,
    languages: ["en", "es"],
  });
  assert.deepEqual(pendingSubtitleWorkOf(pending.subtitleEvidence), {
    status: "pending",
    verifiedFor: movie.hash,
    languages: ["en", "es"],
  });

  const tv = fixture(t, "tv");
  const tvEnglishOnly = addEnglishProof(tv.files, tv.hash);
  await assert.rejects(
    prepare(
      tv.storage.storage,
      { id: tv.target.id, data: tv.target, season: 1, unit: 1 },
      tv.source(tvEnglishOnly),
      true,
      { requiredLanguages: required },
    ),
    /SUBTITLE_REVIEW/,
  );

  const complete = fixture(t, "tv");
  const completeProof = addProof(complete.files, complete.hash);
  const verified = await prepare(
    complete.storage.storage,
    { id: complete.target.id, data: complete.target, season: 1, unit: 1 },
    complete.source(completeProof),
    true,
    { requiredLanguages: required },
  );
  const completeReport = videoReport(verified);
  assert.equal(completeReport.ready, true);
  assert.equal(completeReport.subtitles.ready, true);
  assert.equal("pendingSubtitles" in completeReport, false);
  assert.deepEqual(verified.subtitleEvidence, completeProof);
});
