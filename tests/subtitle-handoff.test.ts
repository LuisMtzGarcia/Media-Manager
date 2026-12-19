import assert from "node:assert/strict";
import test from "node:test";
import { catalog } from "../packages/core/catalog";
import { videoPath } from "../packages/core/intake";
import { digest } from "../packages/core/state";
import type { Storage } from "../packages/core/storage";
import { checkSubtitles, language, type Track } from "../packages/core/subtitles";
import { OpenSubtitles } from "../packages/core/sync";
import { compatibility } from "../packages/core/video";

function seriesTitle() {
  const series = catalog.find((entry) => entry.id === "demo-tv");
  assert.ok(series);
  return series;
}

function providerRow(
  languageTag: string,
  release: string | null | undefined,
  files: [number, string][],
  foreignPartsOnly?: boolean,
) {
  return {
    attributes: {
      language: languageTag,
      release,
      ...(foreignPartsOnly === undefined ? {} : { foreign_parts_only: foreignPartsOnly }),
      files: files.map(([file_id, file_name]) => ({ file_id, file_name })),
    },
  };
}

class MemoryStorage {
  readonly files = new Map<string, Buffer>();
  readonly published: { parts: string[]; name: string; bytes: Buffer }[] = [];
  async publish(parts: string[], name: string, bytes: Buffer) {
    this.published.push({ parts, name, bytes });
    const path = [...parts, name].join("/");
    const existing = this.files.get(path);
    if (existing && !existing.equals(bytes)) throw Error("CONFLICT");
    this.files.set(path, Buffer.from(bytes));
    return path;
  }
}

test("subtitle language normalization distinguishes Latin American Spanish from generic Spanish fallback", () => {
  for (const value of ["eng", "English", "en-US", "EN"]) assert.equal(language(value), "en");
  for (const value of ["es-419", "es-MX", "es_mx", "spa-MX", "es-AR", "es_CL", "latino"])
    assert.equal(language(value), "es-419");
  for (const value of ["es", "spa", "Spanish", "es-ES", "spa-ES"]) assert.equal(language(value), "es");
  for (const value of ["fra", "de", "pt-BR", ""]) assert.equal(language(value), "unknown");
});

test("OpenSubtitles search ranks exact episode releases, excludes forced or unknown identities and retains marked fallback", async () => {
  const release = "Harbor.Lights.S02E02.1080p.WEB-DL";
  const wrongEpisode = "Harbor.Lights.S02E03.1080p.WEB-DL";
  const wrongEdition = "Harbor.Lights.S02E02.Directors.Cut.1080p.WEB-DL";
  const requests: { url: string; init?: RequestInit }[] = [];
  const http: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return Response.json({
      data: [
        providerRow("en", release, [
          [11, "Harbor.Lights.S02E02.1080p.WEB-DL.en.srt"],
          [12, "Harbor.Lights.S02E02.1080p.WEB-DL.en.forced.srt"],
          [13, "Harbor.Lights.S02E02.1080p.WEB-DL.en.signs.only.srt"],
        ]),
        providerRow("es-MX", release, [[21, "Harbor.Lights.S02E02.1080p.WEB-DL.latino.srt"]]),
        providerRow("es-ES", release, [
          [41, "Harbor.Lights.S02E02.1080p.WEB-DL.es-ES.srt"],
          [42, "Harbor.Lights.S02E02.1080p.WEB-DL.es.forced.srt"],
        ]),
        providerRow("en", "HARBOR.LIGHTS.S02E02.1080P.WEB-DL", [
          [51, "Harbor.Lights.S02E02.1080p.WEB-DL.case-variant.srt"],
        ]),
        providerRow("es", release, [[61, "forced-only-row.srt"]], true),
        providerRow("de", release, [[71, "Harbor.Lights.S02E02.1080p.WEB-DL.de.srt"]]),
        providerRow("es-419", wrongEpisode, [[81, "Harbor.Lights.S02E03.1080p.WEB-DL.latino.srt"]]),
        providerRow("en", wrongEdition, [
          [91, "Harbor.Lights.S02E02.Directors.Cut.1080p.WEB-DL.en.srt"],
        ]),
        providerRow("en", null, [[101, "untagged-release.en.srt"]]),
        providerRow("spa", undefined, [[111, "missing-release.spa.srt"]]),
      ],
    });
  };
  const adapter = new OpenSubtitles("test-key", "test-token", http);
  const results = await adapter.search("12345", release);

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(
    request.url,
    "https://api.opensubtitles.com/api/v1/subtitles?tmdb_id=12345&languages=en,es,es-419&foreign_parts_only=exclude",
  );
  assert.equal(request.init?.method, "GET");
  assert.equal(request.init?.redirect, "error");
  assert.equal(request.init?.body, undefined);
  const headers = request.init?.headers as Record<string, string>;
  assert.equal(headers["Api-Key"], "test-key");
  assert.equal(headers.Authorization, "Bearer test-token");
  assert.equal(headers["User-Agent"], "MediaManager v1.0");

  assert.deepEqual(results, [
    { id: 21, language: "es-419", release, exact: true },
    { id: 11, language: "en", release, exact: true },
    { id: 41, language: "es", release, exact: true },
    { id: 51, language: "en", release: "HARBOR.LIGHTS.S02E02.1080P.WEB-DL", exact: true },
    { id: 81, language: "es-419", release: wrongEpisode, exact: false },
    { id: 91, language: "en", release: wrongEdition, exact: false },
    { id: 101, language: "en", release: null, exact: false },
    { id: 111, language: "es", release: undefined, exact: false },
  ]);
  assert.ok(!results.some((entry) => [12, 13, 42, 61, 71].includes(entry.id)));
});

test("OpenSubtitles search rejects malformed identity or blank release without a provider request", async () => {
  let calls = 0;
  const http: typeof fetch = async () => {
    calls++;
    return Response.json({ data: [] });
  };
  const adapter = new OpenSubtitles("test-key", "test-token", http);
  await assert.rejects(adapter.search("not-a-number", "Release"), /BAD_QUERY/);
  await assert.rejects(adapter.search("", "Release"), /BAD_QUERY/);
  await assert.rejects(adapter.search("123", ""), /BAD_QUERY/);
  assert.equal(calls, 0);
});

test("release-bound subtitle matching rejects wrong episode, wrong edition or missing identity and uses Spanish fallback", () => {
  const release = videoPath(seriesTitle(), 2, 2).stem;
  const wrongEpisode = videoPath(seriesTitle(), 2, 3).stem;
  assert.equal(release, "Harbor Lights (2026) - S02E02");
  assert.equal(wrongEpisode, "Harbor Lights (2026) - S02E03");
  const en: Track = {
    language: "eng",
    forced: false,
    full: true,
    driftMs: 80,
    confidence: 0.99,
    release,
  };
  const esLatino: Track = {
    language: "es-MX",
    forced: false,
    full: true,
    driftMs: 110,
    confidence: 0.97,
    release,
  };

  const accepted = checkSubtitles([en, esLatino], release);
  assert.equal(accepted.ready, true);
  assert.equal(accepted.english, en);
  assert.equal(accepted.spanish, esLatino);
  assert.deepEqual(accepted.missing, []);

  for (const wrong of [wrongEpisode, `${release} Director's Cut`]) {
    const withoutEnglish = checkSubtitles([{ ...en, release: wrong }, esLatino], release);
    assert.equal(withoutEnglish.ready, false);
    assert.equal(withoutEnglish.english, undefined);
    assert.equal(withoutEnglish.spanish, esLatino);
    assert.deepEqual(withoutEnglish.missing, ["en"]);

    const withoutSpanish = checkSubtitles([en, { ...esLatino, release: wrong }], release);
    assert.equal(withoutSpanish.ready, false);
    assert.equal(withoutSpanish.english, en);
    assert.equal(withoutSpanish.spanish, undefined);
    assert.deepEqual(withoutSpanish.missing, ["es"]);
  }

  const missingRelease = checkSubtitles(
    [
      { ...en, release: undefined },
      { ...esLatino, release: undefined },
    ],
    release,
  );
  assert.equal(missingRelease.ready, false);
  assert.deepEqual(missingRelease.missing, ["en", "es"]);

  const genericSpanish: Track = { ...esLatino, language: "spa-ES" };
  const fallback = checkSubtitles([en, genericSpanish], release);
  assert.equal(fallback.ready, true);
  assert.equal(fallback.english, en);
  assert.equal(fallback.spanish, genericSpanish);

  const preferred = checkSubtitles([{ ...esLatino, language: "es-ES" }, en, esLatino], release);
  assert.equal(preferred.ready, true);
  assert.equal(preferred.spanish, esLatino);

  const forcedLatino: Track = { ...esLatino, forced: true };
  const validFallback = checkSubtitles([en, forcedLatino, genericSpanish], release);
  assert.equal(validFallback.ready, true);
  assert.equal(validFallback.spanish, genericSpanish);

  const boundarySpanish: Track = { ...esLatino, driftMs: -500, confidence: 0.9 };
  const boundary = checkSubtitles([en, boundarySpanish], release);
  assert.equal(boundary.ready, true);
  assert.equal(boundary.spanish, boundarySpanish);

  const duplicateEnglish = checkSubtitles([en, { ...en, driftMs: 120 }], release);
  assert.equal(duplicateEnglish.ready, false);
  assert.equal(duplicateEnglish.english, en);
  assert.equal(duplicateEnglish.spanish, undefined);
  assert.deepEqual(duplicateEnglish.missing, ["es"]);

  const duplicateSpanish = checkSubtitles([esLatino, genericSpanish], release);
  assert.equal(duplicateSpanish.ready, false);
  assert.equal(duplicateSpanish.english, undefined);
  assert.equal(duplicateSpanish.spanish, esLatino);
  assert.deepEqual(duplicateSpanish.missing, ["en"]);
});

test("episode compatibility only reports ready when both handed-off tracks match the release", () => {
  const release = videoPath(seriesTitle(), 2, 2).stem;
  const wrongRelease = videoPath(seriesTitle(), 2, 3).stem;
  const en: Track = {
    language: "eng",
    forced: false,
    full: true,
    driftMs: 0,
    confidence: 1,
    release,
  };
  const es: Track = { ...en, language: "es-MX" };
  const probe = {
    format: { duration: "2700" },
    streams: [
      { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
      { codec_type: "audio", codec_name: "eac3", tags: { language: "eng" } },
      { codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng", title: "Full" } },
      {
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { language: "spa", title: "Forced" },
        disposition: { forced: 1 },
      },
    ],
  };

  const accepted = compatibility(probe, [en, es], release);
  assert.equal(accepted.action, "preserve");
  assert.equal(accepted.subtitles.ready, true);
  assert.equal(accepted.subtitles.english, en);
  assert.equal(accepted.subtitles.spanish, es);
  assert.deepEqual(accepted.subtitles.missing, []);
  assert.equal(accepted.embedded.length, 2);
  assert.equal(accepted.embedded[1].forced, true);
  assert.equal(accepted.ready, true);
  assert.equal(accepted.hardwareVerified, false);

  const stale = compatibility(
    probe,
    [
      { ...en, release: wrongRelease },
      { ...es, release: wrongRelease },
    ],
    release,
  );
  assert.equal(stale.action, "preserve");
  assert.equal(stale.subtitles.ready, false);
  assert.equal(stale.subtitles.english, undefined);
  assert.equal(stale.subtitles.spanish, undefined);
  assert.deepEqual(stale.subtitles.missing, ["en", "es"]);
  assert.equal(stale.ready, false);
});

test("repeated subtitle downloads stay on the same deterministic path while changed originals are preserved", async () => {
  const firstSrt = "1\n00:00:01,000 --> 00:00:02,000\nHola\n\n2\n00:00:03,000 --> 00:00:04,000\nAdiós\n";
  const secondSrt =
    "1\n00:00:01,000 --> 00:00:02,000\nBuenas\n\n2\n00:00:03,000 --> 00:00:04,000\nHasta luego\n";
  let body = firstSrt;
  let downloadRequests = 0;
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://api.opensubtitles.com/api/v1/download") {
      downloadRequests++;
      assert.equal(init?.method, "POST");
      assert.equal(init?.body, JSON.stringify({ file_id: 321, sub_format: "srt" }));
      return Response.json({ link: "https://dl.opensubtitles.com/es/321.srt" });
    }
    if (url === "https://dl.opensubtitles.com/es/321.srt") return new Response(body);
    throw Error(`unexpected subtitle request ${url}`);
  };
  const adapter = new OpenSubtitles("test-key", "test-token", http);
  const storage = new MemoryStorage();
  const target = storage as unknown as Storage;

  const first = await adapter.get(target, 321, 300);
  const firstHash = digest(Buffer.from(firstSrt));
  assert.equal(first.hash, firstHash);
  assert.equal(first.cues, 2);
  assert.equal(first.status, "review");
  assert.equal(first.path, `Downloads/Complete/opensubtitles-321-${firstHash}.srt`);
  assert.deepEqual(storage.published[0], {
    parts: ["Downloads", "Complete"],
    name: `opensubtitles-321-${firstHash}.srt`,
    bytes: Buffer.from(firstSrt),
  });

  const repeated = await adapter.get(target, 321, 300);
  assert.deepEqual(repeated, first);
  assert.equal(downloadRequests, 2);
  assert.equal(storage.files.size, 1);
  assert.deepEqual(storage.published[1], storage.published[0]);

  body = secondSrt;
  const changed = await adapter.get(target, 321, 300);
  const secondHash = digest(Buffer.from(secondSrt));
  assert.notEqual(changed.hash, first.hash);
  assert.equal(changed.path, `Downloads/Complete/opensubtitles-321-${secondHash}.srt`);
  assert.notEqual(changed.path, first.path);
  assert.equal(storage.files.size, 2);
  assert.deepEqual(storage.files.get(first.path), Buffer.from(firstSrt));
  assert.deepEqual(storage.files.get(changed.path), Buffer.from(secondSrt));
});
