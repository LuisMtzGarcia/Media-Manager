import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

interface JellyfinLibrary {
  name: string;
  locations: string[];
  realtimeMonitor: boolean;
  internetProviders: boolean;
  autoRefreshDays: number;
  chapterImages: boolean;
  trickplayImages: boolean;
  lufsScan: boolean;
}

interface KomgaLibrary {
  name: string;
  root: string;
  scanOnStartup: boolean;
  scanInterval: string;
  emptyTrashAfterScan: boolean;
  convertToCbz: boolean;
  repairExtensions: boolean;
}

interface Snapshot {
  jellyfin: {
    network: {
      internalHttpPort: number;
      publicHttpPort: number;
      remoteAccess: boolean;
      ipv6: boolean;
      upnp: boolean;
      autoDiscovery: boolean;
      localAddresses: string[];
    };
    startup: { wizardCompleted: boolean };
    scanTaskTriggers: number;
    libraries: JellyfinLibrary[];
  };
  komga: {
    server: { bindAddress: string; port: number; claimed: boolean };
    launcher: { scanCron: string; checkNewVersion: boolean };
    libraries: KomgaLibrary[];
  };
}

interface CheckReport {
  id: string;
  status: "pass" | "fail";
}

interface Output {
  ready: boolean;
  checks: CheckReport[];
  failed: string[];
  error?: string;
}

const readinessScript = resolve(__dirname, "../../scripts/readiness.mjs");

const CHECK_IDS = [
  "jellyfin.port",
  "jellyfin.private.remoteAccess",
  "jellyfin.private.upnp",
  "jellyfin.private.autoDiscovery",
  "jellyfin.private.ipv6",
  "jellyfin.private.addresses",
  "jellyfin.startup.wizard",
  "jellyfin.libraries.names",
  "jellyfin.libraries.paths",
  "jellyfin.libraries.watchers",
  "jellyfin.libraries.refresh",
  "jellyfin.libraries.mediaScan",
  "jellyfin.startup.scanTriggers",
  "komga.port",
  "komga.private.bind",
  "komga.private.claimed",
  "komga.startup.checkNewVersion",
  "komga.startup.scanCron",
  "komga.libraries.names",
  "komga.libraries.paths",
  "komga.libraries.scans",
  "komga.libraries.mutations",
];

function jellyfinLibrary(name: string): JellyfinLibrary {
  return {
    name,
    locations: [`D:\\MediaManager\\Library\\${name}`],
    realtimeMonitor: false,
    internetProviders: false,
    autoRefreshDays: 0,
    chapterImages: false,
    trickplayImages: false,
    lufsScan: false,
  };
}

function komgaLibrary(name: string): KomgaLibrary {
  return {
    name,
    root: `D:\\MediaManager\\Library\\${name}`,
    scanOnStartup: false,
    scanInterval: "DISABLED",
    emptyTrashAfterScan: false,
    convertToCbz: false,
    repairExtensions: false,
  };
}

function readySnapshot(): Snapshot {
  return {
    jellyfin: {
      network: {
        internalHttpPort: 18096,
        publicHttpPort: 18096,
        remoteAccess: false,
        ipv6: false,
        upnp: false,
        autoDiscovery: false,
        localAddresses: ["127.0.0.1", "192.168.1.108"],
      },
      startup: { wizardCompleted: true },
      scanTaskTriggers: 0,
      libraries: [
        jellyfinLibrary("Movies"),
        jellyfinLibrary("TV Shows"),
        jellyfinLibrary("Anime Movies"),
        jellyfinLibrary("Anime Shows"),
      ],
    },
    komga: {
      server: { bindAddress: "127.0.0.1", port: 25601, claimed: true },
      launcher: { scanCron: "disabled", checkNewVersion: false },
      libraries: [komgaLibrary("Comics"), komgaLibrary("Manga")],
    },
  };
}

function mutate(change: (snapshot: Snapshot) => void): Snapshot {
  const snapshot = readySnapshot();
  change(snapshot);
  return snapshot;
}

function run(input: string | Buffer) {
  return spawnSync(process.execPath, [readinessScript], {
    input,
    encoding: "utf8",
    windowsHide: true,
  });
}

function parseOutput(result: ReturnType<typeof run>): Output {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return JSON.parse(result.stdout) as Output;
}

function expectReady(snapshot: Snapshot): void {
  const result = run(JSON.stringify(snapshot));
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const output = parseOutput(result);
  assert.deepEqual(Object.keys(output), ["ready", "checks", "failed"]);
  assert.equal(output.ready, true);
  assert.deepEqual(
    output.checks.map((check) => check.id),
    CHECK_IDS,
  );
  assert.ok(output.checks.every((check) => check.status === "pass"));
  assert.deepEqual(output.failed, []);
}

function expectFailed(snapshot: Snapshot, failedIds: string[]): void {
  const result = run(JSON.stringify(snapshot));
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const output = parseOutput(result);
  assert.deepEqual(Object.keys(output), ["ready", "checks", "failed"]);
  assert.equal(output.ready, false);
  assert.deepEqual(
    output.checks.map((check) => check.id),
    CHECK_IDS,
  );
  assert.deepEqual(output.failed, failedIds);
  for (const check of output.checks) {
    assert.equal(check.status, failedIds.includes(check.id) ? "fail" : "pass");
  }
}

test("ready snapshots pass every check", () => {
  expectReady(readySnapshot());

  const loopback = readySnapshot();
  loopback.jellyfin.network.localAddresses = ["127.0.0.1"];
  loopback.komga.server.bindAddress = "127.0.0.1";
  loopback.jellyfin.libraries[0].locations = ["d:\\mediamanager\\library\\movies\\"];
  loopback.komga.libraries[0].root = "D:\\MediaManager\\Library\\Comics\\";
  loopback.komga.launcher.scanCron = "  Disabled  ";
  loopback.komga.libraries[1].scanInterval = " disabled ";
  expectReady(loopback);

  const privateBind = readySnapshot();
  privateBind.komga.server.bindAddress = "192.168.1.108";
  expectReady(privateBind);

  const dashCron = readySnapshot();
  dashCron.komga.launcher.scanCron = " - ";
  expectReady(dashCron);

  const privateAddresses = readySnapshot();
  privateAddresses.jellyfin.network.localAddresses = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
  ];
  expectReady(privateAddresses);
});

test("jellyfin private network failures", () => {
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.remoteAccess = true;
    }),
    ["jellyfin.private.remoteAccess"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.upnp = true;
    }),
    ["jellyfin.private.upnp"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.autoDiscovery = true;
    }),
    ["jellyfin.private.autoDiscovery"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.ipv6 = true;
    }),
    ["jellyfin.private.ipv6"],
  );

  for (const addresses of [
    ["0.0.0.0"],
    ["8.8.8.8"],
    [],
    ["example.com"],
    ["10.0.0.0/8"],
    ["::1"],
    ["172.15.0.1"],
    ["192.168.1.108", "192.168.2.256"],
  ]) {
    expectFailed(
      mutate((snapshot) => {
        snapshot.jellyfin.network.localAddresses = [...addresses];
      }),
      ["jellyfin.private.addresses"],
    );
  }
});

test("jellyfin startup and library failures", () => {
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.startup.wizardCompleted = false;
    }),
    ["jellyfin.startup.wizard"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries.pop();
    }),
    ["jellyfin.libraries.names"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries.push(jellyfinLibrary("Extras"));
    }),
    ["jellyfin.libraries.names", "jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      const duplicate = jellyfinLibrary("Movies");
      snapshot.jellyfin.libraries.push(duplicate);
    }),
    ["jellyfin.libraries.names"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[0].locations = ["D:\\MediaManager\\Library\\TV Shows"];
    }),
    ["jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[0].locations = ["D:\\"];
    }),
    ["jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[0].locations.push("D:\\MediaManager\\Library\\Movies");
    }),
    ["jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[1].realtimeMonitor = true;
    }),
    ["jellyfin.libraries.watchers"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[1].internetProviders = true;
    }),
    ["jellyfin.libraries.refresh"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[1].autoRefreshDays = 1;
    }),
    ["jellyfin.libraries.refresh"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[2].chapterImages = true;
    }),
    ["jellyfin.libraries.mediaScan"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[2].trickplayImages = true;
    }),
    ["jellyfin.libraries.mediaScan"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[2].lufsScan = true;
    }),
    ["jellyfin.libraries.mediaScan"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.scanTaskTriggers = 1;
    }),
    ["jellyfin.startup.scanTriggers"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.internalHttpPort = 8096;
    }),
    ["jellyfin.port"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.network.publicHttpPort = 8096;
    }),
    ["jellyfin.port"],
  );
});

test("komga private failures", () => {
  for (const bindAddress of ["0.0.0.0", "8.8.8.8", "example.com", "::", "10.0.0.0/8", "192.168.1.256"]) {
    expectFailed(
      mutate((snapshot) => {
        snapshot.komga.server.bindAddress = bindAddress;
      }),
      ["komga.private.bind"],
    );
  }
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.server.port = 25602;
    }),
    ["komga.port"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.server.claimed = false;
    }),
    ["komga.private.claimed"],
  );
});

test("komga startup and library failures", () => {
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.launcher.checkNewVersion = true;
    }),
    ["komga.startup.checkNewVersion"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.launcher.scanCron = "0 0 * * * *";
    }),
    ["komga.startup.scanCron"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries.pop();
    }),
    ["komga.libraries.names"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries.push(komgaLibrary("Books"));
    }),
    ["komga.libraries.names", "komga.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries.push(komgaLibrary("Comics"));
    }),
    ["komga.libraries.names"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].root = "D:\\MediaManager\\Library\\Manga";
    }),
    ["komga.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[1].root = "D:\\";
    }),
    ["komga.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].scanOnStartup = true;
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].scanInterval = "DAILY";
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[1].emptyTrashAfterScan = true;
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].convertToCbz = true;
    }),
    ["komga.libraries.mutations"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[1].repairExtensions = true;
    }),
    ["komga.libraries.mutations"],
  );
});

test("ambiguous or malformed snapshot values fail closed", () => {
  const marker = "SECRET_READINESS_MARKER_7f3a9c";

  function expectInvalid(input: string): void {
    const result = run(input);
    assert.equal(result.status, 2);
    const output = parseOutput(result);
    assert.deepEqual(output, { ready: false, error: "INVALID_INPUT", checks: [], failed: [] });
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.includes(marker), false);
    assert.equal(result.stderr.includes(marker), false);
  }

  const baseJson = JSON.stringify(readySnapshot());

  const duplicateTop = baseJson.replace(
    '"remoteAccess":false',
    `"remoteAccess":"${marker}","remoteAccess":false`,
  );
  assert.ok(duplicateTop.includes(marker));
  expectInvalid(duplicateTop);

  const duplicateEscaped = baseJson.replace(
    '"remoteAccess":false',
    '"remoteAccess":true,"\\u0072emoteAccess":false',
  );
  expectInvalid(duplicateEscaped);

  const duplicateNested = baseJson.replace(
    '"bindAddress":"127.0.0.1"',
    '"bindAddress":"0.0.0.0","bindAddress":"127.0.0.1"',
  );
  expectInvalid(duplicateNested);

  const negativeZeroRefresh = baseJson.replace('"autoRefreshDays":0', '"autoRefreshDays":-0');
  expectInvalid(negativeZeroRefresh);

  const negativeZeroTriggers = baseJson.replace('"scanTaskTriggers":0', '"scanTaskTriggers":-0');
  expectInvalid(negativeZeroTriggers);
});

test("non-ASCII lookalike or whitespace settings fail", () => {
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].scanInterval = "d\u0131SABLED";
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[1].scanInterval = "di\u017fabled";
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].scanInterval = "\u00a0disabled\u00a0";
    }),
    ["komga.libraries.scans"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.launcher.scanCron = "\u00a0disabled\u00a0";
    }),
    ["komga.startup.scanCron"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.launcher.scanCron = "-\u00a0";
    }),
    ["komga.startup.scanCron"],
  );

  const asciiWhitespace = readySnapshot();
  asciiWhitespace.komga.launcher.scanCron = "\tDisabled\n";
  asciiWhitespace.komga.libraries[0].scanInterval = "\nDISABLED\t";
  expectReady(asciiWhitespace);
});

test("unsafe library path aliases fail while legitimate Windows paths pass", () => {
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[0].locations = ["D:\\MediaManager\\Library\\Movies\\\\\\\\"];
    }),
    ["jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[0].root = "D:\\MediaManager\\Library\\Comics\\\\";
    }),
    ["komga.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.jellyfin.libraries[1].locations = ["D:\\MediaManager\\Library\\TV Shows\\..\\TV Shows"];
    }),
    ["jellyfin.libraries.paths"],
  );
  expectFailed(
    mutate((snapshot) => {
      snapshot.komga.libraries[1].root = "D:\\MediaManager\\Library\\Manga\\.";
    }),
    ["komga.libraries.paths"],
  );

  const legitimate = readySnapshot();
  for (const library of legitimate.jellyfin.libraries) {
    library.locations = [`${library.locations[0].toUpperCase()}\\`];
  }
  for (const library of legitimate.komga.libraries) {
    library.root = `${library.root.toUpperCase()}\\`;
  }
  expectReady(legitimate);
});

test("invalid inputs exit 2 with INVALID_INPUT and never echo raw input", () => {
  const marker = "SECRET_READINESS_MARKER_7f3a9c";

  function expectInvalid(input: string | Buffer, expectMarker = false): void {
    const result = run(input);
    assert.equal(result.status, 2);
    const output = parseOutput(result);
    assert.deepEqual(output, { ready: false, error: "INVALID_INPUT", checks: [], failed: [] });
    assert.equal(result.stderr, "");
    if (expectMarker) {
      assert.equal(result.stdout.includes(marker), false);
      assert.equal(result.stderr.includes(marker), false);
    }
  }

  expectInvalid("");
  expectInvalid("   \n");
  expectInvalid(`{"jellyfin":"${marker}",`, true);

  const missing = readySnapshot();
  missing.komga.libraries[0].root = marker;
  delete (missing.jellyfin.startup as unknown as Record<string, unknown>).wizardCompleted;
  const missingJson = JSON.stringify(missing);
  assert.ok(missingJson.includes(marker));
  expectInvalid(missingJson, true);

  const wrongType = readySnapshot();
  (wrongType.jellyfin.network as unknown as Record<string, unknown>).internalHttpPort = marker;
  const wrongTypeJson = JSON.stringify(wrongType);
  assert.ok(wrongTypeJson.includes(marker));
  expectInvalid(wrongTypeJson, true);

  const oversized = readySnapshot();
  oversized.jellyfin.network.localAddresses = [marker + "x".repeat(65536)];
  const oversizedJson = JSON.stringify(oversized);
  assert.ok(Buffer.byteLength(oversizedJson, "utf8") > 65536);
  assert.ok(oversizedJson.includes(marker));
  expectInvalid(oversizedJson, true);
});
