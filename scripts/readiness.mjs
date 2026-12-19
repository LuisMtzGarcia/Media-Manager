// Offline read-only readiness check for Jellyfin/Komga private access and safe startup.
// Checks configuration only, not reachability, firewall rules, or live network exposure.
// Usage: node scripts/readiness.mjs < snapshot.json
// Reads a bounded synthetic settings snapshot from stdin and writes a JSON report to stdout.
// Exit 0 = ready, 1 = checks failed, 2 = invalid input. No filesystem, network or service access.
const MAX_INPUT_BYTES = 65536;

const JELLYFIN_LIBRARY_NAMES = ["Movies", "TV Shows", "Anime Movies", "Anime Shows"];
const KOMGA_LIBRARY_NAMES = ["Comics", "Manga"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function validNetwork(network) {
  return (
    hasExactKeys(network, [
      "internalHttpPort",
      "publicHttpPort",
      "remoteAccess",
      "ipv6",
      "upnp",
      "autoDiscovery",
      "localAddresses",
    ]) &&
    isFiniteNumber(network.internalHttpPort) &&
    isFiniteNumber(network.publicHttpPort) &&
    typeof network.remoteAccess === "boolean" &&
    typeof network.ipv6 === "boolean" &&
    typeof network.upnp === "boolean" &&
    typeof network.autoDiscovery === "boolean" &&
    isStringArray(network.localAddresses)
  );
}

function validJellyfinLibrary(library) {
  return (
    hasExactKeys(library, [
      "name",
      "locations",
      "realtimeMonitor",
      "internetProviders",
      "autoRefreshDays",
      "chapterImages",
      "trickplayImages",
      "lufsScan",
    ]) &&
    typeof library.name === "string" &&
    isStringArray(library.locations) &&
    typeof library.realtimeMonitor === "boolean" &&
    typeof library.internetProviders === "boolean" &&
    isFiniteNumber(library.autoRefreshDays) &&
    typeof library.chapterImages === "boolean" &&
    typeof library.trickplayImages === "boolean" &&
    typeof library.lufsScan === "boolean"
  );
}

function validJellyfin(jellyfin) {
  return (
    hasExactKeys(jellyfin, ["network", "startup", "scanTaskTriggers", "libraries"]) &&
    validNetwork(jellyfin.network) &&
    hasExactKeys(jellyfin.startup, ["wizardCompleted"]) &&
    typeof jellyfin.startup.wizardCompleted === "boolean" &&
    isFiniteNumber(jellyfin.scanTaskTriggers) &&
    Array.isArray(jellyfin.libraries) &&
    jellyfin.libraries.every(validJellyfinLibrary)
  );
}

function validKomgaLibrary(library) {
  return (
    hasExactKeys(library, [
      "name",
      "root",
      "scanOnStartup",
      "scanInterval",
      "emptyTrashAfterScan",
      "convertToCbz",
      "repairExtensions",
    ]) &&
    typeof library.name === "string" &&
    typeof library.root === "string" &&
    typeof library.scanOnStartup === "boolean" &&
    typeof library.scanInterval === "string" &&
    typeof library.emptyTrashAfterScan === "boolean" &&
    typeof library.convertToCbz === "boolean" &&
    typeof library.repairExtensions === "boolean"
  );
}

function validKomga(komga) {
  return (
    hasExactKeys(komga, ["server", "launcher", "libraries"]) &&
    hasExactKeys(komga.server, ["bindAddress", "port", "claimed"]) &&
    typeof komga.server.bindAddress === "string" &&
    isFiniteNumber(komga.server.port) &&
    typeof komga.server.claimed === "boolean" &&
    hasExactKeys(komga.launcher, ["scanCron", "checkNewVersion"]) &&
    typeof komga.launcher.scanCron === "string" &&
    typeof komga.launcher.checkNewVersion === "boolean" &&
    Array.isArray(komga.libraries) &&
    komga.libraries.every(validKomgaLibrary)
  );
}

function validSnapshot(snapshot) {
  return (
    hasExactKeys(snapshot, ["jellyfin", "komga"]) &&
    validJellyfin(snapshot.jellyfin) &&
    validKomga(snapshot.komga)
  );
}

function parseIpv4Literal(value) {
  const match =
    /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(value);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets;
}

function isRfc1918(value) {
  const octets = parseIpv4Literal(value);
  if (!octets) return false;
  const [first, second] = octets;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isAllowedLocalAddress(value) {
  return value === "127.0.0.1" || isRfc1918(value);
}

function isAllowedBindAddress(value) {
  return value === "127.0.0.1" || isRfc1918(value);
}

function isExactNameSet(names, expected) {
  if (names.length !== expected.length) return false;
  const seen = new Set();
  for (const name of names) {
    if (seen.has(name) || !expected.includes(name)) return false;
    seen.add(name);
  }
  return expected.every((name) => seen.has(name));
}

function normalizePath(value) {
  return value.replace(/\\+$/, "").toLowerCase();
}

function expectedLibraryPath(name) {
  return normalizePath(`D:\\MediaManager\\Library\\${name}`);
}

function jellyfinPathsMatch(libraries) {
  return libraries.every(
    (library) =>
      JELLYFIN_LIBRARY_NAMES.includes(library.name) &&
      library.locations.length === 1 &&
      normalizePath(library.locations[0]) === expectedLibraryPath(library.name),
  );
}

function komgaPathsMatch(libraries) {
  return libraries.every(
    (library) =>
      KOMGA_LIBRARY_NAMES.includes(library.name) &&
      normalizePath(library.root) === expectedLibraryPath(library.name),
  );
}

function makeCheck(id, passed) {
  return { id, status: passed ? "pass" : "fail" };
}

function evaluate(snapshot) {
  const { jellyfin, komga } = snapshot;
  const { network, startup, libraries: jellyfinLibraries } = jellyfin;
  const { server, launcher, libraries: komgaLibraries } = komga;

  const scanCron = launcher.scanCron.trim().toLowerCase();

  const checks = [
    makeCheck(
      "jellyfin.port",
      network.internalHttpPort === 18096 && network.publicHttpPort === 18096,
    ),
    makeCheck("jellyfin.private.remoteAccess", network.remoteAccess === false),
    makeCheck("jellyfin.private.upnp", network.upnp === false),
    makeCheck("jellyfin.private.autoDiscovery", network.autoDiscovery === false),
    makeCheck("jellyfin.private.ipv6", network.ipv6 === false),
    makeCheck(
      "jellyfin.private.addresses",
      network.localAddresses.length > 0 && network.localAddresses.every(isAllowedLocalAddress),
    ),
    makeCheck("jellyfin.startup.wizard", startup.wizardCompleted === true),
    makeCheck(
      "jellyfin.libraries.names",
      isExactNameSet(
        jellyfinLibraries.map((library) => library.name),
        JELLYFIN_LIBRARY_NAMES,
      ),
    ),
    makeCheck("jellyfin.libraries.paths", jellyfinPathsMatch(jellyfinLibraries)),
    makeCheck(
      "jellyfin.libraries.watchers",
      jellyfinLibraries.every((library) => library.realtimeMonitor === false),
    ),
    makeCheck(
      "jellyfin.libraries.refresh",
      jellyfinLibraries.every(
        (library) => library.internetProviders === false && library.autoRefreshDays === 0,
      ),
    ),
    makeCheck(
      "jellyfin.libraries.mediaScan",
      jellyfinLibraries.every(
        (library) =>
          library.chapterImages === false &&
          library.trickplayImages === false &&
          library.lufsScan === false,
      ),
    ),
    makeCheck("jellyfin.startup.scanTriggers", jellyfin.scanTaskTriggers === 0),
    makeCheck("komga.port", server.port === 25601),
    makeCheck("komga.private.bind", isAllowedBindAddress(server.bindAddress)),
    makeCheck("komga.private.claimed", server.claimed === true),
    makeCheck("komga.startup.checkNewVersion", launcher.checkNewVersion === false),
    makeCheck("komga.startup.scanCron", scanCron === "-" || scanCron === "disabled"),
    makeCheck(
      "komga.libraries.names",
      isExactNameSet(
        komgaLibraries.map((library) => library.name),
        KOMGA_LIBRARY_NAMES,
      ),
    ),
    makeCheck("komga.libraries.paths", komgaPathsMatch(komgaLibraries)),
    makeCheck(
      "komga.libraries.scans",
      komgaLibraries.every(
        (library) =>
          library.scanOnStartup === false &&
          library.scanInterval.trim().toUpperCase() === "DISABLED" &&
          library.emptyTrashAfterScan === false,
      ),
    ),
    makeCheck(
      "komga.libraries.mutations",
      komgaLibraries.every(
        (library) => library.convertToCbz === false && library.repairExtensions === false,
      ),
    ),
  ];

  const failed = checks.filter((check) => check.status === "fail").map((check) => check.id);
  return { ready: failed.length === 0, checks, failed };
}

let finished = false;

function writeOutput(payload, exitCode) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = exitCode;
}

function finishInvalid() {
  if (finished) return;
  finished = true;
  writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
}

function finishInput(rawBytes) {
  if (finished) return;
  finished = true;

  if (rawBytes.length === 0 || rawBytes.length > MAX_INPUT_BYTES) {
    writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
    return;
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
    return;
  }

  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
    return;
  }

  if (!validSnapshot(snapshot)) {
    writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
    return;
  }

  const report = evaluate(snapshot);
  writeOutput(report, report.ready ? 0 : 1);
}

const chunks = [];
let totalBytes = 0;
let oversized = false;

process.stdin.on("data", (chunk) => {
  if (oversized || finished) return;
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  totalBytes += bytes.length;
  if (totalBytes > MAX_INPUT_BYTES) {
    oversized = true;
    chunks.length = 0;
    return;
  }
  chunks.push(bytes);
});

process.stdin.on("end", () => {
  if (finished) return;
  if (oversized) {
    finished = true;
    writeOutput({ ready: false, error: "INVALID_INPUT", checks: [], failed: [] }, 2);
    return;
  }
  finishInput(Buffer.concat(chunks, totalBytes));
});

process.stdin.on("error", () => {
  finishInvalid();
});
