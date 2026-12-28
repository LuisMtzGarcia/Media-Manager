"use strict";
// Standalone controlled library scan. Start with scripts/readiness-libraries.ps1.
const { root, port, storage, checkRoot } = require("../scripts/readiness-library-guard.cjs").guard(
  "jellyfin",
);
const path = require("node:path"),
  assert = require("node:assert/strict"),
  crypto = require("node:crypto");
const { sampleClip, Jellyfin } = require(path.resolve("dist/packages/core/video.js"));
const { videoPath } = require(path.resolve("dist/packages/core/intake.js"));
const { fileHash } = require(path.resolve("dist/packages/core/storage.js"));
const { setTimeout: wait } = require("node:timers/promises");
const base = "http://127.0.0.1:" + port + "/",
  pwd = crypto.randomBytes(26).toString("hex");
let auth = 'MediaBrowser Client="MediaManager", Device="Local", DeviceId="mm-audit", Version="1.0"';
const http = globalThis.fetch;
let phase = "profile",
  calls = 0;
const check = async () => {
  checkRoot();
  await storage.verify();
};
async function api(route, body) {
  if (!/^[a-zA-Z0-9%?&=.,/_-]+$/.test(route) || route.includes("..") || route.startsWith("/"))
    throw Error("BAD_PATH");
  let headers = { Authorization: auth };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await http(base + route, {
    headers,
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(17000),
  });
  if (!r.ok) throw Error("HTTP_" + r.status);
  if (body === undefined || route === "Users/AuthenticateByName") return r.json();
  await r.body?.cancel();
}
globalThis.fetch = async (uri, options) => {
  const u = new URL(uri);
  if (u.origin !== "http://127.0.0.1:18096" || u.username || u.password || u.hash)
    throw Error("BAD_TARGET");
  if (options?.headers?.Authorization !== 'MediaBrowser Token="' + process.env.JELLY_KEY + '"')
    throw Error("BAD_AUTH");
  calls++;
  return http(base + u.pathname.slice(1) + u.search, { ...options, redirect: "error" });
};
const files = [];
const stage = async (kind, name, unit, sampleUnit, lang) => {
  phase = "generate-" + kind;
  const clip = await sampleClip(storage, 1, sampleUnit, lang);
  assert.equal(clip.report.embedded.length, 2);
  assert(clip.report.audio.some((track) => track.language === lang));
  assert(clip.report.ready);
  const target = videoPath({ kind, name, year: 2026 }, 1, unit);
  const file = await storage.publish(target.parts, target.stem + ".mkv", clip.bytes);
  const hash = crypto.createHash("sha256").update(clip.bytes).digest("hex");
  assert.equal(await fileHash(file), hash);
  files.push({ file, hash, kind, name, unit, lang });
};
(async () => {
  await check();
  assert.equal((await api("System/Info/Public")).StartupWizardCompleted, false);
  phase = "configure";
  await api("Startup/Configuration", {
    ServerName: "MM controlled check",
    UICulture: "en-US",
    MetadataCountryCode: "MX",
    PreferredMetadataLanguage: "en",
  });
  await api("Startup/User");
  await api("Startup/User", { Name: "manager", Password: pwd });
  await api("Startup/RemoteAccess", { EnableRemoteAccess: false, EnableAutomaticPortMapping: false });
  await api("Startup/Complete", {});
  phase = "auth";
  const token = (await api("Users/AuthenticateByName", { Username: "manager", Pw: pwd })).AccessToken;
  assert(token);
  auth += ', Token="' + token + '"';
  process.env.JELLY_KEY = token;
  phase = "tasks";
  const tasks = await api("ScheduledTasks");
  const scans = tasks.filter((t) => /RefreshLibrary|ScanMediaLibrary/.test(t.Key));
  assert(scans.length > 0);
  for (const scan of scans) await api("ScheduledTasks/" + scan.Id + "/Triggers", []);
  phase = "libraries";
  assert.equal((await api("Library/VirtualFolders")).length, 0);
  for (const name of ["Movies", "TV Shows", "Anime Movies", "Anime Shows"]) {
    const folder = await storage.dir(["Library", name], true);
    await api(
      "Library/VirtualFolders?name=" +
        encodeURIComponent(name) +
        "&collectionType=" +
        (name.endsWith("Movies") ? "movies" : "tvshows") +
        "&paths=" +
        encodeURIComponent(folder) +
        "&refreshLibrary=false",
      {
        LibraryOptions: {
          EnableRealtimeMonitor: false,
          EnableInternetProviders: false,
          AutomaticRefreshIntervalDays: 0,
          EnableChapterImageExtraction: false,
          EnableTrickplayImageExtraction: false,
          EnableLUFSScan: false,
        },
      },
    );
  }
  if (process.env.AUDIT_SUITE) {
    phase = "isolated-db";
    await require("../scripts/readiness-library.cjs").runLibraryTests("jellyfin");
    phase = "inventory";
    await check();
    const expected = [
      { kind: "movie", name: "Signal Harbor", year: 2026, unit: 1 },
      { kind: "animeMovie", name: "Moonlit Archive", year: 2025, unit: 1 },
      { kind: "tv", name: "Copper Valley", year: 2024, unit: 1 },
      { kind: "tv", name: "Copper Valley", year: 2024, unit: 2 },
      { kind: "tv", name: "Copper Valley", year: 2024, unit: 3 },
      { kind: "tv", name: "Copper Valley", year: 2024, unit: 4 },
      { kind: "tv", name: "Copper Headland", year: 2026, unit: 4 },
    ];
    const items = (
      await api("Items?Recursive=true&IncludeItemTypes=Episode,Movie&Fields=Path&Limit=100")
    ).Items;
    assert.equal(items.length, expected.length, "unexpected extra library items");
    assert.equal(new Set(items.map((x) => x.Id)).size, expected.length);
    const adapter = new Jellyfin(storage);
    for (const entry of expected) {
      const target = videoPath(entry, 1, entry.unit);
      const file = path.join(await storage.dir(target.parts), target.stem + ".mkv");
      const matches = items.filter((item) => item.Path === file);
      assert.equal(matches.length, 1, "expected one item for " + entry.name + " " + entry.unit);
      const item = matches[0];
      assert.equal(item.Type, entry.kind === "tv" ? "Episode" : "Movie");
      if (entry.kind === "tv") {
        assert.equal(item.ParentIndexNumber, 1);
        assert.equal(item.IndexNumber, entry.unit);
      }
      assert.equal(await adapter.verify(file, await fileHash(file)), item.Id);
    }
    const refused = path.join(
      await storage.dir(["Library", "Anime Movies"]),
      "Moonlit Archive Dub (2025)",
      "Moonlit Archive Dub (2025).mkv",
    );
    assert.equal(items.some((item) => item.Path === refused), false);
    const after = (
      await api("Items?Recursive=true&IncludeItemTypes=Episode,Movie&Fields=Path&Limit=100")
    ).Items;
    assert.deepEqual(
      after.map((item) => item.Id).sort(),
      items.map((item) => item.Id).sort(),
    );
    console.log(
      "JELLY_DB_OBSERVED",
      JSON.stringify({
        suite: process.env.AUDIT_SUITE,
        items: items.length,
        movies: items.filter((item) => item.Type === "Movie").length,
        episodes: items.filter((item) => item.Type === "Episode").length,
        unique: new Set(items.map((item) => item.Id)).size,
        rescan: "same IDs",
      }),
    );
    return;
  }
  phase = "toolchain";
  const adapter = new Jellyfin(storage);
  await stage("movie", "Cloud Piers", 1, 21, "eng");
  await stage("animeMovie", "Sky Station", 1, 22, "jpn");
  for (const unit of [1, 3]) await stage("tv", "Copper Valley", unit, unit, "eng");
  const observed = async () => {
    await adapter.verify(files.at(-1).file, files.at(-1).hash);
    for (let attempt = 0; attempt < 30; attempt++) {
      const items = (
        await api("Items?Recursive=true&IncludeItemTypes=Episode,Movie&Fields=Path&Limit=100")
      ).Items;
      if (items.length === files.length) {
        const state = files.map((file) => {
          const x = items.find((z) => z.Path === file.file);
          return {
            match: !!x?.Id,
            type: x?.Type === "Episode" ? "E" : x?.Type === "Movie" ? "M" : "?",
            season: x?.ParentIndexNumber,
            unit: x?.IndexNumber,
            expected: file.unit,
          };
        });
        const allMapped = state.every(
          (x) => x.match && (x.type !== "E" || (x.season === 1 && x.unit === x.expected)),
        );
        if (attempt === 0 || allMapped || attempt === 29)
          console.log("JELLY_MAP", phase, attempt, JSON.stringify(state));
        if (!allMapped && attempt < 29) {
          await wait(750);
          continue;
        }
        for (const file of files) {
          const item = items.find((x) => x.Path === file.file);
          assert(item?.Id);
          assert.equal(item.Type, file.kind === "tv" ? "Episode" : "Movie");
          if (file.kind === "tv") {
            assert.equal(item.ParentIndexNumber, 1);
            assert.equal(item.IndexNumber, file.unit);
          }
          if (file.id) assert.equal(item.Id, file.id);
          file.id = item.Id;
          assert.equal(await fileHash(file.file), file.hash);
        }
        assert.equal(new Set(files.map((x) => x.id)).size, files.length);
        return;
      }
      await wait(700);
    }
    throw Error("ITEMS_MISSING");
  };
  phase = "scan-4";
  await observed();
  const first = files.map((x) => x.id);
  phase = "first-replay";
  assert.equal(await adapter.verify(files[0].file, files[0].hash), first[0]);
  for (const unit of [2, 4]) await stage("tv", "Copper Valley", unit, unit, "eng");
  phase = "scan-6";
  await observed();
  phase = "repeat";
  await observed();
  assert.deepEqual(
    files.slice(0, 4).map((x) => x.id),
    first,
  );
  console.log(
    "JELLY_OBSERVED",
    JSON.stringify({
      physicalFiles: files.length,
      movies: 2,
      animeAudio: files[1].lang,
      tvUnits: files
        .filter((f) => f.kind === "tv")
        .map((f) => f.unit)
        .sort(),
      originalStable: first.length,
      adapterCalls: calls,
      unique: new Set(files.map((x) => x.id)).size,
    }),
  );
})().catch((e) => {
  console.log(
    "JELLY_CHECK_FAILED",
    phase,
    String(e.stack || "").match(/readiness-jellyfin[.]cjs:(\d+)/)?.[1] || 0,
    /^[A-Z_0-9]{3,33}$/.test(e.message) ? e.message : e.code || e.name,
  );
  process.exitCode = 1;
});
