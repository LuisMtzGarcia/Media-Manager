import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const helperPath = resolve(projectRoot, "scripts/jellyfin-network.ps1");
const jellyfinPath = resolve(projectRoot, "scripts/jellyfin.ps1");
const setupPath = resolve(projectRoot, "scripts/setup-jellyfin.ps1");

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findShell(): string {
  const candidates = [
    join(projectRoot, ".tools", "pwsh", "pwsh.exe"),
    "pwsh",
    process.platform === "win32"
      ? join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        )
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes("\\") || candidate.includes("/")) {
      if (!existsSync(candidate)) continue;
    }
    const probe = spawnSync(
      candidate,
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Write([string]$PSVersionTable.PSVersion.Major)"],
      { encoding: "utf8", timeout: 15000 },
    );
    if (!probe.error && probe.status === 0 && Number.isInteger(Number(probe.stdout.trim()))) return candidate;
  }
  throw new Error("PowerShell is required for Jellyfin network tests");
}

const shell = findShell();

function runDriver<T>(body: string): T {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `. ${psQuote(helperPath)}`,
    body,
  ].join("\n");
  const args = ["-NoProfile", "-NonInteractive"];
  if (process.platform === "win32") args.push("-ExecutionPolicy", "Bypass");
  args.push("-Command", script);
  const result = spawnSync(shell, args, {
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `PowerShell failed: ${result.stderr}`);
  const marker = result.stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
  assert.ok(marker, `Missing RESULT marker. stdout=${result.stdout} stderr=${result.stderr}`);
  return JSON.parse(marker.slice("RESULT:".length)) as T;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
}

test("Jellyfin LAN setting is explicit, private-IPv4-only and loopback remains the default", () => {
  const result = runDriver<{
    defaultLan: string | null;
    defaultAllowed: string[];
    envAllowed: string[];
    fileLan: string;
    overrideLan: string;
    invalid: string[];
  }>(`
$root=Join-Path ([IO.Path]::GetTempPath()) ('mm-jellyfin-net-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
  $out=[ordered]@{}
  $out.defaultLan=Get-JellyfinLanAddress -RepositoryRoot $root -EnvironmentValue $null
  $out.defaultAllowed=@(Get-JellyfinAllowedAddresses -LanAddress $out.defaultLan)
  $out.envAllowed=@(Get-JellyfinAllowedAddresses -LanAddress '10.0.0.8')
  Set-Content -LiteralPath (Join-Path $root '.env') -Value 'JELLYFIN_LAN_ADDRESS=192.168.1.50'
  $out.fileLan=Get-JellyfinLanAddress -RepositoryRoot $root -EnvironmentValue $null
  $out.overrideLan=Get-JellyfinLanAddress -RepositoryRoot $root -EnvironmentValue '172.16.4.2'
  $invalid=@()
  foreach($bad in @('0.0.0.0','127.0.0.1','8.8.8.8','192.168.1.108/24','not-an-ip','172.32.0.1')){
    try { $null=ConvertFrom-JellyfinPrivateLanAddress -Value $bad; $invalid+='accepted:'+$bad } catch { $invalid+='rejected:'+$bad }
  }
  $out.invalid=$invalid
  Write-Output ('RESULT:'+($out | ConvertTo-Json -Depth 8 -Compress))
} finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
`);
  assert.equal(result.defaultLan, null);
  assert.deepEqual(asArray(result.defaultAllowed), ["127.0.0.1"]);
  assert.deepEqual(asArray(result.envAllowed), ["127.0.0.1", "10.0.0.8"]);
  assert.equal(result.fileLan, "192.168.1.50");
  assert.equal(result.overrideLan, "172.16.4.2");
  assert.deepEqual(
    asArray(result.invalid),
    ["0.0.0.0", "127.0.0.1", "8.8.8.8", "192.168.1.108/24", "not-an-ip", "172.32.0.1"].map(
      (value) => `rejected:${value}`,
    ),
  );
});

test("Jellyfin network.xml stays loopback-only by default, applies opt-in LAN and strips it when removed", () => {
  const result = runDriver<{
    created: boolean;
    firstAddresses: string[];
    firstRemote: string;
    unchanged: boolean;
    lanChanged: boolean;
    secondAddresses: string[];
    cleanChanged: boolean;
    thirdAddresses: string[];
    baseUrl: string;
    thirdRemote: string;
    template: string;
  }>(`
$root=Join-Path ([IO.Path]::GetTempPath()) ('mm-jellyfin-net-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
  $network=Join-Path $root 'config/network.xml'
  $out=[ordered]@{}
  $out.created=Sync-JellyfinNetworkConfiguration -Path $network -AllowedAddresses @('127.0.0.1')
  [xml]$first=Get-Content -Raw -LiteralPath $network
  $out.firstAddresses=@($first.NetworkConfiguration.LocalNetworkAddresses.string)
  $out.firstRemote=[string]$first.NetworkConfiguration.EnableRemoteAccess
  $out.unchanged=Sync-JellyfinNetworkConfiguration -Path $network -AllowedAddresses @('127.0.0.1')
  $out.lanChanged=Sync-JellyfinNetworkConfiguration -Path $network -AllowedAddresses @('127.0.0.1','10.0.0.8')
  [xml]$second=Get-Content -Raw -LiteralPath $network
  $out.secondAddresses=@($second.NetworkConfiguration.LocalNetworkAddresses.string)
  $baseNode=$second.NetworkConfiguration.SelectSingleNode('BaseUrl')
  if($null -eq $baseNode){
    $baseNode=$second.CreateElement('BaseUrl')
    [void]$second.NetworkConfiguration.AppendChild($baseNode)
  }
  $baseNode.InnerText='http://example.invalid'
  $second.NetworkConfiguration.EnableRemoteAccess='true'
  $second.Save($network)
  $out.cleanChanged=Sync-JellyfinNetworkConfiguration -Path $network -AllowedAddresses @('127.0.0.1')
  [xml]$third=Get-Content -Raw -LiteralPath $network
  $out.thirdAddresses=@($third.NetworkConfiguration.LocalNetworkAddresses.string)
  $out.baseUrl=[string]$third.NetworkConfiguration.BaseUrl
  $out.thirdRemote=[string]$third.NetworkConfiguration.EnableRemoteAccess
  $out.template=[IO.File]::ReadAllText($network)
  Write-Output ('RESULT:'+($out | ConvertTo-Json -Depth 8 -Compress))
} finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
`);
  assert.equal(result.created, true);
  assert.deepEqual(asArray(result.firstAddresses), ["127.0.0.1"]);
  assert.equal(result.firstRemote, "false");
  assert.equal(result.unchanged, false);
  assert.equal(result.lanChanged, true);
  assert.deepEqual(asArray(result.secondAddresses), ["127.0.0.1", "10.0.0.8"]);
  assert.equal(result.cleanChanged, true);
  assert.deepEqual(asArray(result.thirdAddresses), ["127.0.0.1"]);
  assert.equal(result.baseUrl, "http://example.invalid");
  assert.equal(result.thirdRemote, "false");
  assert.match(result.template, /<LocalNetworkAddresses><string>127\.0\.0\.1<\/string><\/LocalNetworkAddresses>/);
  assert.doesNotMatch(result.template, /192\.168\.1\.108|10\.0\.0\.8/);
});

test("Jellyfin startup uses the opt-in helper and setup accepts only the configured listener addresses", () => {
  const jellyfin = readFileSync(jellyfinPath, "utf8");
  const setup = readFileSync(setupPath, "utf8");
  const helper = readFileSync(helperPath, "utf8");
  assert.doesNotMatch(jellyfin, /192\.168\.1\.108/);
  assert.doesNotMatch(setup, /192\.168\.1\.108/);
  assert.doesNotMatch(helper, /192\.168\.1\.108/);
  assert.match(jellyfin, /Get-JellyfinLanAddress/);
  assert.match(jellyfin, /Sync-JellyfinNetworkConfiguration/);
  assert.match(jellyfin, /Test-JellyfinListenersComplete/);
  assert.match(setup, /AllowedListenerAddresses \$jellyfinAllowed/);
  const supervisorPath = resolve(projectRoot, "scripts/service-supervisor.ps1");
  if (existsSync(supervisorPath)) {
    const supervisor = readFileSync(supervisorPath, "utf8");
    if (supervisor.includes("Name='jellyfin'")) {
      assert.doesNotMatch(supervisor, /AllowedListenerAddresses=@\('127\.0\.0\.1','192\.168\.1\.108'\)/);
      assert.match(supervisor, /Get-ServiceSupervisionJellyfinAllowedAddresses/);
    }
  }
  const docs = readFileSync(resolve(projectRoot, "docs/DEVICE-SETUP.md"), "utf8");
  assert.match(docs, /JELLYFIN_LAN_ADDRESS/);
  assert.match(docs, /loopback-only by default/);
});

test("Jellyfin setup rejects unexpected libraries and unsafe roots while allowing only missing managed libraries", () => {
  const setup = readFileSync(setupPath, "utf8");
  assert.match(setup, /Get-JellyfinLibraryState/);
  assert.match(setup, /Unsafe Jellyfin libraries/);
  const result = runDriver<{
    safe: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    live: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    wrongRoot: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    wrongWatch: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    wrongType: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    missing: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
    empty: { problems: string[]; missing: string[]; safe: boolean; complete: boolean };
  }>(`
. ${psQuote(setupPath)}
$root='D:\\MediaManager\\Library'
$downloads='D:\\MediaManager\\Downloads\\Incomplete'
function New-JellyfinFixtureLibrary($name,$type,$path,$watch=$false){
  [pscustomobject]@{Name=$name;CollectionType=$type;Locations=@($path);LibraryOptions=[pscustomobject]@{EnableRealtimeMonitor=$watch}}
}
function Get-StateSummary($state){
  [ordered]@{problems=@($state.Problems);missing=@($state.Missing);safe=[bool]$state.Safe;complete=[bool]$state.Complete}
}
$expected=@(
  New-JellyfinFixtureLibrary 'Movies' 'movies' (Join-Path $root 'Movies')
  New-JellyfinFixtureLibrary 'TV Shows' 'tvshows' (Join-Path $root 'TV Shows')
  New-JellyfinFixtureLibrary 'Anime Movies' 'movies' (Join-Path $root 'Anime Movies')
  New-JellyfinFixtureLibrary 'Anime Shows' 'tvshows' (Join-Path $root 'Anime Shows')
)
$out=[ordered]@{}
$out.safe=Get-StateSummary (Get-JellyfinLibraryState -Libraries $expected)
$out.live=Get-StateSummary (Get-JellyfinLibraryState -Libraries (@($expected)+(New-JellyfinFixtureLibrary 'Playback Tests' 'movies' $downloads)))
$out.wrongRoot=Get-StateSummary (Get-JellyfinLibraryState -Libraries @($expected | ForEach-Object { if($_.Name -eq 'Movies'){New-JellyfinFixtureLibrary 'Movies' 'movies' $downloads}else{$_} }))
$out.wrongWatch=Get-StateSummary (Get-JellyfinLibraryState -Libraries @($expected | ForEach-Object { if($_.Name -eq 'TV Shows'){New-JellyfinFixtureLibrary 'TV Shows' 'tvshows' (Join-Path $root 'TV Shows') $true}else{$_} }))
$out.wrongType=Get-StateSummary (Get-JellyfinLibraryState -Libraries @($expected | ForEach-Object { if($_.Name -eq 'Anime Movies'){New-JellyfinFixtureLibrary 'Anime Movies' 'tvshows' (Join-Path $root 'Anime Movies')}else{$_} }))
$out.missing=Get-StateSummary (Get-JellyfinLibraryState -Libraries @($expected[0],$expected[1]))
$out.empty=Get-StateSummary (Get-JellyfinLibraryState -Libraries @())
Write-Output ('RESULT:'+($out | ConvertTo-Json -Depth 8 -Compress))
`);
  assert.deepEqual(result.safe, { problems: [], missing: [], safe: true, complete: true });
  assert.deepEqual(result.live, {
    problems: ["Unexpected Jellyfin library: Playback Tests"],
    missing: [],
    safe: false,
    complete: false,
  });
  assert.deepEqual(result.wrongRoot, {
    problems: ["Unsafe Jellyfin library root: Movies"],
    missing: [],
    safe: false,
    complete: false,
  });
  assert.deepEqual(result.wrongWatch, {
    problems: ["Unsafe Jellyfin library watch setting: TV Shows"],
    missing: [],
    safe: false,
    complete: false,
  });
  assert.deepEqual(result.wrongType, {
    problems: ["Unsafe Jellyfin library type: Anime Movies"],
    missing: [],
    safe: false,
    complete: false,
  });
  assert.deepEqual(result.missing, {
    problems: [],
    missing: ["Anime Movies", "Anime Shows"],
    safe: true,
    complete: false,
  });
  assert.deepEqual(result.empty, {
    problems: [],
    missing: ["Movies", "TV Shows", "Anime Movies", "Anime Shows"],
    safe: true,
    complete: false,
  });
});
