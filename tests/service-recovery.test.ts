import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolvePwsh } from "../packages/core/storage";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const scriptsRoot = resolve(projectRoot, "scripts");
const libraryPath = resolve(scriptsRoot, "service-recovery.ps1");
const syntheticPidFile =
  process.platform === "win32"
    ? "C:\\__mm_service_recovery_memory__\\service.pid"
    : "/__mm_service_recovery_memory__/service.pid";

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findPowerShell(): string {
  const candidates = [
    process.env.SERVICE_RECOVERY_SHELL,
    "pwsh",
    "powershell.exe",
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
    const result = spawnSync(candidate, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
      encoding: "utf8",
    });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("PowerShell is required for service recovery tests");
}

const shell = findPowerShell();

function runPowerShell(script: string): string {
  const args = ["-NoProfile", "-NonInteractive"];
  if (process.platform === "win32") args.push("-ExecutionPolicy", "Bypass");
  args.push(
    "-Command",
    "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))",
  );
  const result = spawnSync(shell, args, {
    encoding: "utf8",
    input: script,
    timeout: 30000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `PowerShell failed (status ${result.status}): ${result.stderr}`);
  const marker = result.stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
  assert.ok(marker, `Missing RESULT marker. stdout=${result.stdout} stderr=${result.stderr}`);
  return marker.slice("RESULT:".length);
}

function driverPrefix(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `. ${psQuote(libraryPath)}`,
  ].join("\n");
}

function createRehearsalRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mm-rehearsal-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(join(scriptsRoot, "service-recovery.ps1"), join(root, "scripts", "service-recovery.ps1"));
  copyFileSync(join(scriptsRoot, "detached-launch.ps1"), join(root, "scripts", "detached-launch.ps1"));
  mkdirSync(join(root, ".runtime"), { recursive: true });
  return root;
}

function inMemoryPidPrefix(): string {
  return `$global:__mmPidStore=@{}
function Read-RecoveryPidFile {
  param([Parameter(Mandatory=$true)][string]$Path)
  if(-not $global:__mmPidStore.ContainsKey($Path)){
    return [pscustomobject]@{ Exists=$false; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$null }
  }
  $lines=@(([string]$global:__mmPidStore[$Path]) -split "\r?\n")
  $processId=ConvertFrom-RecoveryPidText ([string]$lines[0])
  if($null -eq $processId){
    return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$null }
  }
  $startIdentity=$null
  if($lines.Count -ge 2 -and -not [string]::IsNullOrWhiteSpace([string]$lines[1])){ $startIdentity=([string]$lines[1]).Trim() }
  return [pscustomobject]@{ Exists=$true; Valid=$true; Value=[int]$processId; StartIdentity=$startIdentity; LastWriteTimeUtc=[DateTime]::UtcNow }
}
function Write-RecoveryPidFile {
  param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId,[AllowNull()][AllowEmptyString()][string]$StartIdentity='')
  $content=([string]$ProcessId)+[Environment]::NewLine
  if(-not [string]::IsNullOrWhiteSpace($StartIdentity)){ $content+=$StartIdentity.Trim()+[Environment]::NewLine }
  $global:__mmPidStore[$Path]=$content
}
function Remove-RecoveryPidFileIfMatch {
  param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
  $info=Read-RecoveryPidFile -Path $Path
  if($info.Exists -and $info.Valid -and $info.Value -eq $ProcessId){
    [void]$global:__mmPidStore.Remove($Path)
  }
}`;
}

test("pid parsing and identity helpers reject malformed, stale and unrelated processes", () => {
  const script = `${driverPrefix()}
$result=[ordered]@{}
$result.pid=[ordered]@{
  simple=(ConvertFrom-RecoveryPidText '123')
  trimmed=(ConvertFrom-RecoveryPidText " 42\r\n")
  zero=(ConvertFrom-RecoveryPidText '0')
  negative=(ConvertFrom-RecoveryPidText '-1')
  leading=(ConvertFrom-RecoveryPidText '0123')
  suffix=(ConvertFrom-RecoveryPidText '12x')
  blank=(ConvertFrom-RecoveryPidText '   ')
  missing=(ConvertFrom-RecoveryPidText $null)
  max=(ConvertFrom-RecoveryPidText '2147483647')
  overflow=(ConvertFrom-RecoveryPidText '2147483648')
  fraction=(ConvertFrom-RecoveryPidText '1.5')
  multiline=(ConvertFrom-RecoveryPidText "12\n34")
}
$exe='C:\\svc\\node.exe'
$result.identity=[ordered]@{
  match=(Test-RecoveryProcessIdentity -Process @{Path='c:\\svc\\NODE.EXE';CommandLine='node.exe --env-file=.env dist/apps/manager/main.js api'} -ExpectedPath $exe -RequiredTokens @('dist/apps/manager/main.js','api'))
  wrongPath=(Test-RecoveryProcessIdentity -Process @{Path='C:\\other\\node.exe';CommandLine='dist/apps/manager/main.js api'} -ExpectedPath $exe -RequiredTokens @('main.js'))
  missingToken=(Test-RecoveryProcessIdentity -Process @{Path=$exe;CommandLine='node.exe dist/apps/manager/main.js worker'} -ExpectedPath $exe -RequiredTokens @('main.js','api'))
  emptyToken=(Test-RecoveryProcessIdentity -Process @{Path=$exe;CommandLine='node.exe api'} -ExpectedPath $exe -RequiredTokens @(''))
  noCommandLine=(Test-RecoveryProcessIdentity -Process @{Path=$exe;CommandLine=$null} -ExpectedPath $exe -RequiredTokens @('api'))
  noTokens=(Test-RecoveryProcessIdentity -Process @{Path=$exe;CommandLine=$null} -ExpectedPath $exe -RequiredTokens @())
  nullProcess=(Test-RecoveryProcessIdentity -Process $null -ExpectedPath $exe -RequiredTokens @('api'))
}
$mixed=@(
  @{Id=10;Path=$exe;CommandLine='node.exe main.js api'},
  @{Id=11;Path='C:\\other\\node.exe';CommandLine='node.exe main.js api'},
  @{Id=12;Path=$exe;CommandLine='node.exe main.js worker'}
)
$matched=@(Get-RecoveryMatchingProcesses -Candidates $mixed -ExpectedPath $exe -RequiredTokens @('main.js','api'))
$result.matchedIds=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
$result.listeners=[ordered]@{
  empty=(Get-RecoveryListenerStatus -Listeners @())
  private=(Get-RecoveryListenerStatus -Listeners @(@{LocalAddress='127.0.0.1';OwningProcess=5},@{LocalAddress='::1';OwningProcess=5}))
  exposed=(Get-RecoveryListenerStatus -Listeners @(@{LocalAddress='0.0.0.0';OwningProcess=5}))
  owners=(Get-RecoveryListenerStatus -Listeners @(@{LocalAddress='127.0.0.1';OwningProcess=5},@{LocalAddress='127.0.0.1';OwningProcess=6}))
}
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    pid: Record<string, number | null>;
    identity: Record<string, boolean>;
    matchedIds: number[];
    listeners: Record<string, { Present: boolean; ValidLoopback: boolean; OwnerIds: number[] }>;
  };
  assert.deepEqual(output.pid, {
    simple: 123,
    trimmed: 42,
    zero: null,
    negative: null,
    leading: null,
    suffix: null,
    blank: null,
    missing: null,
    max: 2147483647,
    overflow: null,
    fraction: null,
    multiline: null,
  });
  assert.deepEqual(output.identity, {
    match: true,
    wrongPath: false,
    missingToken: false,
    emptyToken: false,
    noCommandLine: false,
    noTokens: true,
    nullProcess: false,
  });
  assert.deepEqual(output.matchedIds, [10]);
  assert.equal(output.listeners.empty.Present, false);
  assert.equal(output.listeners.empty.ValidLoopback, false);
  assert.equal(output.listeners.private.Present, true);
  assert.equal(output.listeners.private.ValidLoopback, true);
  assert.deepEqual(output.listeners.private.OwnerIds, [5]);
  assert.equal(output.listeners.exposed.Present, true);
  assert.equal(output.listeners.exposed.ValidLoopback, false);
  assert.deepEqual(output.listeners.owners.OwnerIds, [5, 6]);
});

test("process identity matches path tokens only by fully resolved real paths", () => {
  const base = mkdtempSync(join(tmpdir(), "mm-runtime-paths-"));
  const live = join(base, "repo with spaces");
  const snapshot = join(live, ".data", "deploy-838f032");
  const wrongSnapshot = join(live, ".data", "deploy-wrong");
  const otherRuntime = join(base, "other runtime");
  const junctions: string[] = [];
  const addJunction = (target: string, link: string): void => {
    symlinkSync(target, link, "junction");
    junctions.push(link);
  };
  try {
    mkdirSync(join(live, ".runtime", "indexer"), { recursive: true });
    mkdirSync(join(live, ".runtime", "profile folder"), { recursive: true });
    mkdirSync(join(live, ".tools", "Prowlarr"), { recursive: true });
    writeFileSync(join(live, ".tools", "Prowlarr", "Prowlarr.Console.exe"), "fixture\n");
    mkdirSync(join(snapshot, ".runtime-old", "indexer"), { recursive: true });
    mkdirSync(join(otherRuntime, "indexer"), { recursive: true });
    mkdirSync(wrongSnapshot, { recursive: true });
    addJunction(join(live, ".runtime"), join(snapshot, ".runtime"));
    addJunction(join(live, ".tools"), join(snapshot, ".tools"));
    addJunction(otherRuntime, join(wrongSnapshot, ".runtime"));
    const realLive = realpathSync.native(live);
    const exe = join(realLive, ".tools", "Prowlarr", "Prowlarr.Console.exe");
    const expectedIndexer = join(realLive, ".runtime", "indexer");
    const expectedProfile = join(realLive, ".runtime", "profile folder");
    const oldExe = join(snapshot, ".tools", "Prowlarr", "Prowlarr.Console.exe");
    const script = `${driverPrefix()}
$exe=${psQuote(exe)}
$expectedIndexer=${psQuote(expectedIndexer)}
$expectedProfile=${psQuote(expectedProfile)}
$oldExe=${psQuote(oldExe)}
$snapshot=${psQuote(snapshot)}
$wrongSnapshot=${psQuote(wrongSnapshot)}
$otherRuntime=${psQuote(otherRuntime)}
$result=[ordered]@{
  junction=$false
  caseFold=$false
  quotedSpaces=$false
  profilePrefix=$false
  oldExecutable=$false
  lookalike=$false
  wrongJunction=$false
  prefix=$false
  missingTarget=$false
  missingExpected=$false
  wrongExecutable=$false
  nonPathStillTextual=$false
  nonPathMismatch=$false
}
$result.junction=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime\\indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$casePath=(Join-Path $snapshot '.RUNTIME\\INDEXER').ToUpperInvariant()
$result.caseFold=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+$casePath+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.quotedSpaces=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime\\profile folder')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedProfile)
$result.profilePrefix=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" --profile="'+(Join-Path $snapshot '.runtime\\profile folder')+'" --confirm-legal-notice')}) -ExpectedPath $exe -RequiredTokens @('--profile=',$expectedProfile,'--confirm-legal-notice')
$result.oldExecutable=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$oldExe;CommandLine=('"'+$oldExe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime\\indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.lookalike=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime-old\\indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.wrongJunction=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $wrongSnapshot '.runtime\\indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.prefix=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+($expectedIndexer+'-old')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.missingTarget=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime\\missing-indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.missingExpected=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+(Join-Path $snapshot '.runtime\\missing-indexer')+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',(Join-Path $expectedIndexer 'missing-indexer'))
$result.wrongExecutable=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=(Join-Path $otherRuntime 'indexer');CommandLine=('"'+$exe+'" -nobrowser -data="'+$expectedIndexer+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser',$expectedIndexer)
$result.nonPathStillTextual=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+$expectedIndexer+'"')}) -ExpectedPath $exe -RequiredTokens @('-nobrowser')
$result.nonPathMismatch=Test-RecoveryProcessIdentity -Process ([pscustomobject]@{Path=$exe;CommandLine=('"'+$exe+'" -nobrowser -data="'+$expectedIndexer+'"')}) -ExpectedPath $exe -RequiredTokens @('-wrong')
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress))
`;
    const output = JSON.parse(runPowerShell(script)) as Record<string, boolean>;
    assert.equal(output.junction, true);
    assert.equal(output.caseFold, true);
    assert.equal(output.quotedSpaces, true);
    assert.equal(output.profilePrefix, true);
    assert.equal(output.oldExecutable, true);
    assert.equal(output.lookalike, false);
    assert.equal(output.wrongJunction, false);
    assert.equal(output.prefix, false);
    assert.equal(output.missingTarget, false);
    assert.equal(output.missingExpected, false);
    assert.equal(output.wrongExecutable, false);
    assert.equal(output.nonPathStillTextual, true);
    assert.equal(output.nonPathMismatch, false);
  } finally {
    for (const path of [...junctions].reverse()) {
      try {
        if (existsSync(path) && lstatSync(path).isSymbolicLink()) rmdirSync(path);
      } catch {}
    }
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  }
});

test("bounded retries stop on success, fatal errors and exact attempt caps", () => {
  const script = `${driverPrefix()}
$result=[ordered]@{}
$sleeps=New-Object System.Collections.ArrayList
$sleep={ param($ms) [void]$sleeps.Add([int]$ms) }
$calls=0
$success=Wait-RecoveryCondition -Attempts 4 -DelayMilliseconds 25 -Sleep $sleep -Check { param($n) $script:calls++; if($script:calls -ge 3){return $true}; return $false }
$result.success=[ordered]@{ ready=$success.Ready; fatal=$success.Fatal; attempts=$success.Attempts; sleeps=@($sleeps) }
$sleeps.Clear()
$calls=0
$fatal=Wait-RecoveryCondition -Attempts 5 -DelayMilliseconds 25 -Sleep $sleep -Check { param($n) $script:calls++; return @{Status='Fatal';Detail='stop';Code='Bad'} }
$result.fatal=[ordered]@{ ready=$fatal.Ready; fatal=$fatal.Fatal; attempts=$fatal.Attempts; code=$fatal.Code; detail=$fatal.Detail; sleeps=@($sleeps) }
$sleeps.Clear()
$calls=0
$timeout=Wait-RecoveryCondition -Attempts 3 -DelayMilliseconds 25 -Sleep $sleep -Check { param($n) $script:calls++; return @{Status='Retry';Detail='still waiting'} }
$result.timeout=[ordered]@{ ready=$timeout.Ready; fatal=$timeout.Fatal; attempts=$timeout.Attempts; detail=$timeout.Detail; sleeps=@($sleeps) }
$sleeps.Clear()
$calls=0
$consecutive=Wait-RecoveryCondition -Attempts 6 -DelayMilliseconds 10 -ConsecutiveSuccesses 3 -Sleep $sleep -Check { param($n) $script:calls++; if($script:calls -eq 3){return @{Status='Retry'}}; return $true }
$result.consecutive=[ordered]@{ ready=$consecutive.Ready; attempts=$consecutive.Attempts; sleeps=@($sleeps) }
$sleeps.Clear()
$calls=0
$threw=Wait-RecoveryCondition -Attempts 3 -DelayMilliseconds 10 -Sleep $sleep -Check { param($n) $script:calls++; if($script:calls -eq 1){throw 'transient'}; return $true }
$result.threw=[ordered]@{ ready=$threw.Ready; attempts=$threw.Attempts; sleeps=@($sleeps) }
$throws=@()
try{ $null=Wait-RecoveryCondition -Attempts 0 -Check { return $true } }catch{ $throws+='attempts' }
try{ $null=Wait-RecoveryCondition -Attempts 2 -ConsecutiveSuccesses 3 -Check { return $true } }catch{ $throws+='consecutive' }
$result.invalid=@($throws)
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    success: { ready: boolean; attempts: number; sleeps: number[] };
    fatal: { fatal: boolean; attempts: number; code: string; detail: string; sleeps: number[] };
    timeout: { ready: boolean; attempts: number; detail: string; sleeps: number[] };
    consecutive: { ready: boolean; attempts: number; sleeps: number[] };
    threw: { ready: boolean; attempts: number; sleeps: number[] };
    invalid: string[];
  };
  assert.deepEqual(output.success, { ready: true, fatal: false, attempts: 3, sleeps: [25, 25] });
  assert.equal(output.fatal.fatal, true);
  assert.equal(output.fatal.attempts, 1);
  assert.equal(output.fatal.code, "Bad");
  assert.equal(output.fatal.detail, "stop");
  assert.deepEqual(output.fatal.sleeps, []);
  assert.equal(output.timeout.ready, false);
  assert.equal(output.timeout.attempts, 3);
  assert.equal(output.timeout.detail, "still waiting");
  assert.deepEqual(output.timeout.sleeps, [25, 25]);
  assert.equal(output.consecutive.ready, true);
  assert.equal(output.consecutive.attempts, 6);
  assert.deepEqual(output.consecutive.sleeps, [10, 10, 10, 10, 10]);
  assert.equal(output.threw.ready, true);
  assert.equal(output.threw.attempts, 2);
  assert.deepEqual(output.threw.sleeps, [10]);
  assert.deepEqual(output.invalid, ["attempts", "consecutive"]);
});

test("volume shape, hash and enrollment validation cover negative cases", () => {
  const uniqueId = "usb-identity-1";
  const serial = "serial-42";
  const size = 1919238406144;
  const expectedHash = createHash("sha256")
    .update(`${uniqueId}|${serial}|${size}`, "utf8")
    .digest("hex")
    .toUpperCase();
  const script = `${driverPrefix()}
$result=[ordered]@{}
$drive=[pscustomobject]@{FileSystemLabel='ExtHDD';FileSystem='exFAT';UniqueId=${psQuote(uniqueId)};Size=[uint64]${size};HealthStatus='Healthy'}
$disk=[pscustomobject]@{SerialNumber=${psQuote(serial)};BusType='USB';FriendlyName='TOSHIBA External USB 3.0'}
$result.shape=[ordered]@{
  healthy=(Test-RecoveryVolumeShape -Drive $drive -Disk $disk)
  nullDrive=(Test-RecoveryVolumeShape -Drive $null -Disk $disk)
  wrongLabel=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='Other';FileSystem='exFAT';UniqueId='x';Size=[uint64]1;HealthStatus='Healthy'}) -Disk $disk)
  labelCase=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='exthdd';FileSystem='exFAT';UniqueId='x';Size=[uint64]1;HealthStatus='Healthy'}) -Disk $disk)
  wrongFs=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='ExtHDD';FileSystem='NTFS';UniqueId='x';Size=[uint64]1;HealthStatus='Healthy'}) -Disk $disk)
  missingId=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='ExtHDD';FileSystem='exFAT';UniqueId='';Size=[uint64]1;HealthStatus='Healthy'}) -Disk $disk)
  zeroSize=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='ExtHDD';FileSystem='exFAT';UniqueId='x';Size=[uint64]0;HealthStatus='Healthy'}) -Disk $disk)
  missingSerial=(Test-RecoveryVolumeShape -Drive $drive -Disk ([pscustomobject]@{SerialNumber='';BusType='USB';FriendlyName='TOSHIBA External'}))
  wrongBus=(Test-RecoveryVolumeShape -Drive $drive -Disk ([pscustomobject]@{SerialNumber=${psQuote(serial)};BusType='SATA';FriendlyName='TOSHIBA External'}))
  wrongVendor=(Test-RecoveryVolumeShape -Drive $drive -Disk ([pscustomobject]@{SerialNumber=${psQuote(serial)};BusType='USB';FriendlyName='Other External'}))
  unhealthy=(Test-RecoveryVolumeShape -Drive ([pscustomobject]@{FileSystemLabel='ExtHDD';FileSystem='exFAT';UniqueId='x';Size=[uint64]1;HealthStatus='Warning'}) -Disk $disk)
}
$hash=Get-RecoveryVolumeHash -UniqueId ${psQuote(uniqueId)} -SerialNumber ${psQuote(serial)} -Size ([uint64]${size})
$result.hash=$hash
$result.enrollment=[ordered]@{
  valid=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash $hash -Marker 'marker-1' -ExpectedMarker 'marker-1' -LinkType '')
  wrongHash=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash ('0'*64) -Marker 'marker-1' -ExpectedMarker 'marker-1' -LinkType '')
  badExpected=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash 'not-a-hash' -Marker 'marker-1' -ExpectedMarker 'marker-1' -LinkType '')
  wrongMarker=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash $hash -Marker 'other' -ExpectedMarker 'marker-1' -LinkType '')
  missingMarker=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash $hash -Marker '' -ExpectedMarker 'marker-1' -LinkType '')
  missingExpected=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash $hash -Marker '' -ExpectedMarker '' -LinkType '')
  linked=(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash $hash -Marker 'marker-1' -ExpectedMarker 'marker-1' -LinkType 'Junction')
}
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    shape: Record<string, boolean>;
    hash: string;
    enrollment: Record<string, boolean>;
  };
  assert.deepEqual(output.shape, {
    healthy: true,
    nullDrive: false,
    wrongLabel: false,
    labelCase: false,
    wrongFs: false,
    missingId: false,
    zeroSize: false,
    missingSerial: false,
    wrongBus: false,
    wrongVendor: false,
    unhealthy: false,
  });
  assert.equal(output.hash, expectedHash);
  assert.deepEqual(output.enrollment, {
    valid: true,
    wrongHash: false,
    badExpected: false,
    wrongMarker: false,
    missingMarker: false,
    missingExpected: false,
    linked: false,
  });
});

interface ProcessFixture {
  id: number;
  path: string;
  commandLine: string;
  startIdentity?: string;
}

interface ListenerFixture {
  localAddress: string;
  owningProcess: number;
  localPort?: number;
}

interface Scenario {
  name?: string;
  port?: number;
  expectedPath?: string;
  requiredTokens?: string[];
  commandLine?: string;
  attempts?: number;
  delay?: number;
  consecutive?: number;
  stopAttempts?: number;
  stopDelay?: number;
  useProbe?: boolean;
  initialProcesses?: ProcessFixture[];
  initialListeners?: ListenerFixture[];
  initialPidText?: string | null;
  startMode?: "listen" | "exit" | "neverListen" | "foreignListener";
  startListenerAfterCalls?: number;
  orphanListenAfterCalls?: number;
  orphanExitAfterChecks?: number;
  probeFailures?: number;
  probeFatal?: string | null;
  stopStuck?: boolean;
  allowedListenerAddresses?: string[] | null;
  matcher?: "rejectExtra" | null;
  startListenerAddress?: string;
  rehearsal?: boolean;
  rehearsalRoot?: string;
  pidFile?: string;
}

interface ScenarioOutput {
  ok: boolean;
  error: string | null;
  result: {
    Name: string;
    Status: string;
    ProcessId: number;
    Started: boolean;
    Healthy: boolean;
    PidRepaired: boolean;
    Recovered: boolean;
    Attempts: number;
  } | null;
  actions: string[];
  sleepCalls: number;
  probeCalls: number;
  listenerCalls: number;
  processes: ProcessFixture[];
  listeners: ListenerFixture[];
  pidFile: { exists: boolean; valid: boolean; value: number | null; raw: string | null };
}

function defaultScenario(): Required<
  Omit<Scenario, "initialPidText" | "probeFatal" | "allowedListenerAddresses" | "matcher" | "rehearsalRoot" | "pidFile">
> & {
  initialPidText: string | null;
  probeFatal: string | null;
  allowedListenerAddresses: string[] | null;
  matcher: "rejectExtra" | null;
  rehearsalRoot: string | null;
  pidFile: string | null;
} {
  const isWindows = process.platform === "win32";
  const exe = isWindows ? "C:\\svc\\svc.exe" : "/svc/svc.exe";
  return {
    name: "unit-service",
    port: 18080,
    expectedPath: exe,
    requiredTokens: ["--profile=unit", "service"],
    commandLine: `${exe} --profile=unit service`,
    attempts: 4,
    delay: 10,
    consecutive: 1,
    stopAttempts: 3,
    stopDelay: 10,
    useProbe: true,
    initialProcesses: [],
    initialListeners: [],
    initialPidText: null,
    startMode: "listen",
    startListenerAfterCalls: 1,
    orphanListenAfterCalls: 0,
    orphanExitAfterChecks: 0,
    probeFailures: 0,
    probeFatal: null,
    stopStuck: false,
    allowedListenerAddresses: null,
    matcher: null,
    startListenerAddress: "127.0.0.1",
    rehearsal: false,
    rehearsalRoot: null,
    pidFile: null,
  };
}

function scenarioFixture(overrides: Partial<Scenario>) {
  const scenario = { ...defaultScenario(), ...overrides };
  return {
    name: scenario.name,
    port: scenario.port,
    expectedPath: scenario.expectedPath,
    requiredTokens: scenario.requiredTokens,
    commandLine: scenario.commandLine,
    attempts: scenario.attempts,
    delay: scenario.delay,
    consecutive: scenario.consecutive,
    stopAttempts: scenario.stopAttempts,
    stopDelay: scenario.stopDelay,
    useProbe: scenario.useProbe,
    initialProcesses: scenario.initialProcesses,
    initialListeners: scenario.initialListeners,
    initialPidText: scenario.initialPidText,
    startMode: scenario.startMode,
    startListenerAfterCalls: scenario.startListenerAfterCalls,
    orphanListenAfterCalls: scenario.orphanListenAfterCalls,
    orphanExitAfterChecks: scenario.orphanExitAfterChecks,
    probeFailures: scenario.probeFailures,
    probeFatal: scenario.probeFatal,
    stopStuck: scenario.stopStuck,
    allowedListenerAddresses: scenario.allowedListenerAddresses,
    matcher: scenario.matcher,
    startListenerAddress: scenario.startListenerAddress,
    rehearsal: scenario.rehearsal,
    rehearsalRoot: scenario.rehearsalRoot,
    pidFile: scenario.pidFile ?? syntheticPidFile,
  };
}

function scenarioBody(): string {
  return `
if([bool]$fixture.rehearsal){
  $env:MM_REHEARSAL_MODE='1'
  $rehearsalRoot=[string]$fixture.rehearsalRoot
  if([string]::IsNullOrWhiteSpace($rehearsalRoot)){ throw 'Rehearsal fixture root missing' }
  $env:MM_REHEARSAL_ROOT=$rehearsalRoot
  . (Join-Path $rehearsalRoot 'scripts\\service-recovery.ps1')
}else{
  Remove-Item Env:MM_REHEARSAL_MODE -ErrorAction SilentlyContinue
  Remove-Item Env:MM_REHEARSAL_ROOT -ErrorAction SilentlyContinue
}
${inMemoryPidPrefix()}
if($null -ne $fixture.initialPidText){ $global:__mmPidStore[[string]$fixture.pidFile]=[string]$fixture.initialPidText }
$state = @{
  processes = @()
  listeners = @()
  actions = (New-Object System.Collections.ArrayList)
  nextPid = 9000
  listenerCalls = 0
  probeCalls = 0
  sleepCalls = 0
  processCalls = 0
  listenerAfter = 0
  listenerTarget = 0
  expectedPath = [string]$fixture.expectedPath
  pidFile = [string]$fixture.pidFile
  stopStuck = [bool]$fixture.stopStuck
  probeFailures = [int]$fixture.probeFailures
  probeFatal = [string]$fixture.probeFatal
  orphanExitAfter = [int]$fixture.orphanExitAfterChecks
  orphanTarget = 0
  listenerAddress = [string]$fixture.startListenerAddress
}
if([string]::IsNullOrWhiteSpace([string]$state.listenerAddress)){ $state.listenerAddress='127.0.0.1' }
foreach($p in @($fixture.initialProcesses)){
  if($null -ne $p){
    $rawStart=$p.startIdentity
    if($rawStart -is [DateTime]){ $start=$rawStart.ToUniversalTime().ToString('o') }
    else { $start=[string]$rawStart }
    if([string]::IsNullOrWhiteSpace($start)){ $start='2026-01-01T00:00:00.0000000Z' }
    $state.processes += @{ Id=[int]$p.id; Path=[string]$p.path; CommandLine=[string]$p.commandLine; Start=$start }
  }
}
foreach($l in @($fixture.initialListeners)){
  if($null -ne $l){
    $localPort=[int]$fixture.port
    if($null -ne $l.localPort){ $localPort=[int]$l.localPort }
    $state.listeners += @{ LocalAddress=[string]$l.localAddress; OwningProcess=[int]$l.owningProcess; LocalPort=$localPort }
  }
}
if(@($state.processes).Count -gt 0){
  foreach($p in $state.processes){
    if($p.CommandLine -like '*service*' -and $p.Path -eq $state.expectedPath){ $state.orphanTarget=[int]$p.Id; break }
  }
}
if([int]$fixture.orphanListenAfterCalls -gt 0 -and $state.orphanTarget -gt 0){
  $state.listenerTarget=$state.orphanTarget
  $state.listenerAfter=[int]$fixture.orphanListenAfterCalls
}
$adapters=@{
  GetListeners=({
    param($port)
    $state.listenerCalls++
    $targetPresent=$false
    foreach($existing in @($state.listeners)){
      if([int]$existing.OwningProcess -eq [int]$state.listenerTarget -and [int]$existing.LocalPort -eq [int]$fixture.port){ $targetPresent=$true }
    }
    if($state.listenerAfter -gt 0 -and $state.listenerCalls -ge $state.listenerAfter -and -not $targetPresent -and $state.listenerTarget -gt 0){
      $state.listeners += @{ LocalAddress=[string]$state.listenerAddress; OwningProcess=[int]$state.listenerTarget; LocalPort=[int]$fixture.port }
    }
    $result=@()
    foreach($l in @($state.listeners)){
      if([int]$l.LocalPort -eq [int]$port){ $result += [pscustomobject]@{ LocalAddress=[string]$l.LocalAddress; OwningProcess=[int]$l.OwningProcess; LocalPort=[int]$l.LocalPort } }
    }
    return $result
  }).GetNewClosure()
  GetProcessListeners=({
    param($processId)
    $result=@()
    foreach($l in @($state.listeners)){
      if([int]$l.OwningProcess -eq [int]$processId){ $result += [pscustomobject]@{ LocalAddress=[string]$l.LocalAddress; OwningProcess=[int]$l.OwningProcess; LocalPort=[int]$l.LocalPort } }
    }
    return $result
  }).GetNewClosure()
  GetProcessStartIdentity=({
    param($processId)
    foreach($p in $state.processes){
      if([int]$p.Id -eq [int]$processId){ return [string]$p.Start }
    }
    return $null
  }).GetNewClosure()
  GetProcess=({
    param($processId)
    if($state.orphanExitAfter -gt 0 -and $state.orphanTarget -eq [int]$processId){
      $state.processCalls++
      if($state.processCalls -ge $state.orphanExitAfter){
        $kept=@()
        foreach($p in $state.processes){ if([int]$p.Id -ne [int]$processId){ $kept += $p } }
        $state.processes=$kept
        return $null
      }
    }
    foreach($p in $state.processes){
      if([int]$p.Id -eq [int]$processId){ return [pscustomobject]@{ Id=[int]$p.Id; Path=[string]$p.Path; CommandLine=[string]$p.CommandLine } }
    }
    return $null
  }).GetNewClosure()
  FindProcesses=({
    param($expectedPath)
    $result=@()
    foreach($p in $state.processes){ $result += [pscustomobject]@{ Id=[int]$p.Id; Path=[string]$p.Path; CommandLine=[string]$p.CommandLine } }
    return $result
  }).GetNewClosure()
  StopProcess=({
    param($processId)
    [void]$state.actions.Add('stop:' + [int]$processId)
    if($state.stopStuck){ return }
    $kept=@()
    foreach($p in $state.processes){ if([int]$p.Id -ne [int]$processId){ $kept += $p } }
    $state.processes=$kept
    $keptListeners=@()
    foreach($l in $state.listeners){ if([int]$l.OwningProcess -ne [int]$processId){ $keptListeners += $l } }
    $state.listeners=$keptListeners
  }).GetNewClosure()
  Sleep=({
    param($ms)
    $state.sleepCalls++
    [void]$state.actions.Add('sleep:' + [int]$ms)
  }).GetNewClosure()
}
$start=({
  $state.nextPid++
  $newId=[int]$state.nextPid
  [void]$state.actions.Add('start:' + $newId)
  if($fixture.startMode -eq 'exit'){
    $state.listenerTarget=0
    $state.listenerAfter=0
  }else{
    $state.processes += @{ Id=$newId; Path=$state.expectedPath; CommandLine=[string]$fixture.commandLine; Start=[DateTimeOffset]::UtcNow.ToString('o') }
    if($fixture.startMode -eq 'listen'){
      $state.listenerTarget=$newId
      $state.listenerAfter=$state.listenerCalls + [int]$fixture.startListenerAfterCalls
    }elseif($fixture.startMode -eq 'foreignListener'){
      $state.processes += @{ Id=7777; Path='C:\\other\\foreign.exe'; CommandLine='foreign'; Start=[DateTimeOffset]::UtcNow.ToString('o') }
      $state.listenerTarget=7777
      $state.listenerAfter=$state.listenerCalls + 1
    }else{
      $state.listenerTarget=0
      $state.listenerAfter=0
    }
  }
  return [pscustomobject]@{ Id=$newId }
}).GetNewClosure()
$probe=({
  param()
  $state.probeCalls++
  if([string]::IsNullOrEmpty($state.probeFatal) -eq $false){ return @{Status='Fatal';Detail=[string]$state.probeFatal} }
  if($state.probeCalls -le $state.probeFailures){ return $false }
  return $true
}).GetNewClosure()
$params=@{
  Name=[string]$fixture.name
  Port=[int]$fixture.port
  ExpectedPath=[string]$fixture.expectedPath
  RequiredTokens=@($fixture.requiredTokens)
  PidFile=[string]$fixture.pidFile
  Start=$start
  StartupAttempts=[int]$fixture.attempts
  StartupDelayMilliseconds=[int]$fixture.delay
  ConsecutiveSuccesses=[int]$fixture.consecutive
  StopAttempts=[int]$fixture.stopAttempts
  StopDelayMilliseconds=[int]$fixture.stopDelay
  Adapters=$adapters
}
if($null -ne $fixture.allowedListenerAddresses -and @($fixture.allowedListenerAddresses).Count -gt 0){
  $params['AllowedListenerAddresses']=@($fixture.allowedListenerAddresses)
}
if([string]$fixture.matcher -eq 'rejectExtra'){
  $params['ProcessMatcher']={ param($process) return ([string](Get-RecoveryField $process 'CommandLine') -notmatch '--bad') }.GetNewClosure()
}
if([bool]$fixture.useProbe){ $params.Probe=$probe }
$outcome=[ordered]@{ ok=$false; error=$null; result=$null }
try{
  $started=Start-RecoveryService @params
  $outcome.ok=$true
  $outcome.result=$started
}catch{
  $outcome.error=$_.Exception.Message
}
$pidInfo=Read-RecoveryPidFile -Path $state.pidFile
$rawPid=$null
if($global:__mmPidStore.ContainsKey($state.pidFile)){ $rawPid=[string]$global:__mmPidStore[$state.pidFile] }
$processes=@()
foreach($p in $state.processes){ $processes += [ordered]@{ id=[int]$p.Id; path=[string]$p.Path; commandLine=[string]$p.CommandLine } }
$listeners=@()
foreach($l in $state.listeners){ $listeners += [ordered]@{ localAddress=[string]$l.LocalAddress; owningProcess=[int]$l.OwningProcess } }
$output=[ordered]@{
  ok=$outcome.ok
  error=$outcome.error
  result=$outcome.result
  actions=@($state.actions)
  sleepCalls=[int]$state.sleepCalls
  probeCalls=[int]$state.probeCalls
  listenerCalls=[int]$state.listenerCalls
  processes=$processes
  listeners=$listeners
  pidFile=[ordered]@{ exists=$pidInfo.Exists; valid=$pidInfo.Valid; value=$pidInfo.Value; raw=$rawPid }
}
Write-Output ('RESULT:' + (ConvertTo-Json $output -Compress -Depth 10))
`;
}

function prepareScenario(
  overrides: Partial<Scenario>,
  createdRoots: string[],
): Partial<Scenario> {
  if (!overrides.rehearsal) return overrides;
  let rehearsalRoot = overrides.rehearsalRoot;
  if (!rehearsalRoot) {
    rehearsalRoot = createRehearsalRoot();
    createdRoots.push(rehearsalRoot);
  }
  const pidFile = overrides.pidFile ?? join(rehearsalRoot, ".runtime", "service.pid");
  return { ...overrides, rehearsalRoot, pidFile };
}

function runScenario(overrides: Partial<Scenario>): ScenarioOutput {
  const createdRoots: string[] = [];
  try {
    const fixture = scenarioFixture(prepareScenario(overrides, createdRoots));
    const script = `${driverPrefix()}
$fixture = ConvertFrom-Json @'
${JSON.stringify(fixture)}
'@
${scenarioBody()}`;
    return JSON.parse(runPowerShell(script)) as ScenarioOutput;
  } finally {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
}

function runScenarios(overridesList: Partial<Scenario>[]): ScenarioOutput[] {
  const createdRoots: string[] = [];
  try {
    const fixtures = overridesList.map((overrides) =>
      scenarioFixture(prepareScenario(overrides, createdRoots)),
    );
    const script = `${driverPrefix()}
$batchFixtures = ConvertFrom-Json @'
${JSON.stringify(fixtures)}
'@
$batchResults = @()
foreach($fixture in @($batchFixtures)){
  try{
    $caseOutput = & { param($fixture)
${scenarioBody()}
    } $fixture
    $marker=@($caseOutput | ForEach-Object { [string]$_ } | Where-Object { $_ -like 'RESULT:*' } | Select-Object -Last 1)
    if($marker.Count -eq 0 -or [string]::IsNullOrEmpty($marker[0])){ throw 'Missing RESULT marker' }
    $batchResults += [ordered]@{ ok=$true; result=[string]$marker[0] }
  }catch{
    $batchResults += [ordered]@{ ok=$false; error=$_.Exception.Message }
  }
}
Write-Output ('RESULT:' + (ConvertTo-Json $batchResults -Compress -Depth 12))`;
    const results = JSON.parse(runPowerShell(script)) as {
      ok: boolean;
      result?: string;
      error?: string;
    }[];
    return results.map((entry, index) => {
      if (!entry.ok || !entry.result)
        throw new Error(`Scenario ${index} failed in PowerShell: ${entry.error ?? "missing result"}`);
      const marker = entry.result.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
      if (!marker) throw new Error(`Scenario ${index} missing RESULT marker: ${entry.result}`);
      return JSON.parse(marker.slice("RESULT:".length)) as ScenarioOutput;
    });
  } finally {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
}

const executable = defaultScenario().expectedPath;

test("healthy managed listener upgrades a legacy PID-only record with its start time", () => {
  const scenario = runScenario({
    initialProcesses: [
      { id: 100, path: executable, commandLine: defaultScenario().commandLine },
      { id: 55, path: "C:\\other\\unrelated.exe", commandLine: "unrelated" },
    ],
    initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
    initialPidText: "100",
  });
  assert.equal(scenario.ok, true, scenario.error ?? "");
  assert.equal(scenario.result?.Status, "Adopted");
  assert.equal(scenario.result?.Started, false);
  assert.equal(scenario.result?.PidRepaired, true);
  assert.equal(scenario.result?.ProcessId, 100);
  assert.deepEqual(scenario.actions, []);
  assert.equal(scenario.pidFile.value, 100);
  assert.match(scenario.pidFile.raw ?? "", /^100\r?\n2026-01-01T00:00:00\.0000000Z/);
  assert.deepEqual(
    scenario.processes.map((p) => p.id).sort((a, b) => a - b),
    [55, 100],
  );
});

test("healthy managed listener with missing, corrupt or foreign PID record fails closed", () => {
  const scenarios = runScenarios(
    [null, "garbage", "55"].map((initialPidText) => ({
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
      initialPidText,
    })),
  );
  for (const scenario of scenarios) {
    assert.equal(scenario.ok, false);
    assert.match(scenario.error ?? "", /not owned by this root's PID record/i);
    assert.deepEqual(scenario.actions, []);
    assert.equal(scenario.processes.length, 1);
  }
});

test("foreign, exposed and duplicate services fail safely without killing existing processes", () => {
  const [foreign, exposed, duplicate, duplicatesWithoutListener] = runScenarios([
    {
      initialProcesses: [{ id: 55, path: "C:\\other\\unrelated.exe", commandLine: "unrelated" }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 55 }],
    },
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialListeners: [{ localAddress: "0.0.0.0", owningProcess: 100 }],
    },
    {
      initialProcesses: [
        { id: 100, path: executable, commandLine: defaultScenario().commandLine },
        { id: 101, path: executable, commandLine: defaultScenario().commandLine },
      ],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
    },
    {
      initialProcesses: [
        { id: 100, path: executable, commandLine: defaultScenario().commandLine },
        { id: 101, path: executable, commandLine: defaultScenario().commandLine },
      ],
    },
  ]);
  assert.equal(foreign.ok, false);
  assert.match(foreign.error ?? "", /owned by another process|not the managed process|another process/i);
  assert.deepEqual(foreign.actions, []);
  assert.equal(foreign.processes.length, 1);
  assert.equal(foreign.processes[0].id, 55);
  assert.equal(foreign.listeners.length, 1);

  assert.equal(exposed.ok, false);
  assert.match(exposed.error ?? "", /not loopback/i);
  assert.deepEqual(exposed.actions, []);

  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error ?? "", /duplicate managed processes/i);
  assert.deepEqual(duplicate.actions, []);
  assert.equal(duplicate.processes.length, 2);

  assert.equal(duplicatesWithoutListener.ok, false);
  assert.match(duplicatesWithoutListener.error ?? "", /duplicate managed processes/i);
  assert.deepEqual(duplicatesWithoutListener.actions, []);
  assert.equal(duplicatesWithoutListener.processes.length, 2);
});

test("missing listener starts once and replaces stale or reused PID without touching unrelated processes", () => {
  const [scenario, corrupt] = runScenarios([
    {
      initialProcesses: [{ id: 55, path: "C:\\other\\unrelated.exe", commandLine: "unrelated" }],
      initialPidText: "55",
    },
    { initialPidText: "not-a-pid" },
  ]);
  assert.equal(scenario.ok, true, scenario.error ?? "");
  assert.equal(scenario.result?.Status, "Started");
  assert.equal(scenario.result?.Started, true);
  assert.equal(scenario.result?.PidRepaired, true);
  assert.equal(scenario.result?.ProcessId, 9001);
  assert.deepEqual(
    scenario.actions.filter((a) => a !== "start:9001"),
    [],
  );
  assert.ok(scenario.actions.includes("start:9001"));
  assert.equal(scenario.pidFile.value, 9001);
  assert.deepEqual(
    scenario.processes.map((p) => p.id).sort((a, b) => a - b),
    [55, 9001],
  );

  assert.equal(corrupt.ok, true, corrupt.error ?? "");
  assert.equal(corrupt.result?.Status, "Started");
  assert.equal(corrupt.result?.PidRepaired, true);
  assert.equal(corrupt.pidFile.value, 9001);
});

test("existing managed process that becomes ready is adopted and repaired", () => {
  const scenario = runScenario({
    initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
    orphanListenAfterCalls: 3,
    initialPidText: "100",
    attempts: 5,
  });
  assert.equal(scenario.ok, true, scenario.error ?? "");
  assert.equal(scenario.result?.Status, "Adopted");
  assert.equal(scenario.result?.ProcessId, 100);
  assert.equal(scenario.result?.PidRepaired, true);
  assert.equal(scenario.sleepCalls, 1);
  assert.deepEqual(scenario.actions, ["sleep:10"]);
  assert.equal(scenario.pidFile.value, 100);
});

test("existing managed process that exits lets startup continue; stuck partial process is recovered", () => {
  const [exited, recovered] = runScenarios([
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      orphanExitAfterChecks: 1,
    },
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialPidText: "100\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
    },
  ]);
  assert.equal(exited.ok, true, exited.error ?? "");
  assert.equal(exited.result?.Status, "Started");
  assert.equal(exited.result?.ProcessId, 9001);
  assert.deepEqual(
    exited.actions.filter((a) => a !== "start:9001" && !a.startsWith("sleep:")),
    [],
  );
  assert.ok(exited.actions.includes("start:9001"));
  assert.equal(exited.pidFile.value, 9001);

  assert.equal(recovered.ok, true, recovered.error ?? "");
  assert.equal(recovered.result?.Status, "Recovered");
  assert.equal(recovered.result?.Started, true);
  assert.equal(recovered.result?.Recovered, true);
  assert.equal(recovered.result?.ProcessId, 9001);
  const stopIndex = recovered.actions.indexOf("stop:100");
  const startIndex = recovered.actions.indexOf("start:9001");
  assert.ok(stopIndex >= 0, recovered.actions.join(","));
  assert.ok(startIndex > stopIndex, recovered.actions.join(","));
  assert.equal(recovered.pidFile.value, 9001);
  assert.deepEqual(
    recovered.processes.map((p) => p.id),
    [9001],
  );
  assert.equal(recovered.sleepCalls, 2);
});

test("launched process exiting early fails safely and removes its PID record", () => {
  const scenario = runScenario({ startMode: "exit" });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /exited|failed health check/i);
  assert.ok(scenario.actions.includes("start:9001"));
  assert.equal(scenario.sleepCalls, 0);
  assert.equal(scenario.pidFile.exists, false);
  assert.equal(scenario.processes.length, 0);
});

test("launched process without readiness is stopped within bounded retries and cleans its PID", () => {
  const scenario = runScenario({ startMode: "neverListen", attempts: 3, delay: 10 });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /failed health check after 3 attempt/i);
  assert.deepEqual(scenario.actions, ["start:9001", "sleep:10", "sleep:10", "stop:9001"]);
  assert.equal(scenario.sleepCalls, 2);
  assert.equal(scenario.listenerCalls, 4);
  assert.equal(scenario.pidFile.exists, false);
  assert.equal(scenario.processes.length, 0);
});

test("transient probe and listener failures retry then succeed; permanent failures clean up", () => {
  const [retried, failed] = runScenarios([
    {
      startListenerAfterCalls: 2,
      probeFailures: 2,
      attempts: 6,
    },
    { probeFailures: 99, attempts: 3, delay: 10 },
  ]);
  assert.equal(retried.ok, true, retried.error ?? "");
  assert.equal(retried.result?.Status, "Started");
  assert.equal(retried.result?.Attempts, 4);
  assert.equal(retried.probeCalls, 3);
  assert.equal(retried.sleepCalls, 3);
  assert.deepEqual(retried.actions, ["start:9001", "sleep:10", "sleep:10", "sleep:10"]);
  assert.equal(retried.pidFile.value, 9001);

  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /failed health check after 3 attempt/i);
  assert.equal(failed.probeCalls, 3);
  assert.equal(failed.sleepCalls, 2);
  assert.ok(failed.actions.includes("stop:9001"));
  assert.equal(failed.pidFile.exists, false);
  assert.equal(failed.processes.length, 0);
});

test("fatal probe failure preserves existing healthy service but cleans up a new launch", () => {
  const [existing, launched] = runScenarios([
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
      initialPidText: "100",
      probeFatal: "Unexpected settings",
      attempts: 5,
    },
    { probeFatal: "Unexpected settings", attempts: 5 },
  ]);
  assert.equal(existing.ok, false);
  assert.match(existing.error ?? "", /Unexpected settings/);
  assert.equal(existing.result, null);
  assert.deepEqual(existing.actions, []);
  assert.equal(existing.processes.length, 1);
  assert.equal(existing.processes[0].id, 100);
  assert.equal(existing.pidFile.value, 100);

  assert.equal(launched.ok, false);
  assert.match(launched.error ?? "", /Unexpected settings/);
  assert.equal(launched.probeCalls, 1);
  assert.ok(launched.actions.includes("stop:9001"));
  assert.equal(launched.pidFile.exists, false);
  assert.equal(launched.processes.length, 0);
});

test("foreign listener during launch stops only the partial launched process", () => {
  const scenario = runScenario({ startMode: "foreignListener", attempts: 5 });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /another process|preserved the other listener/i);
  assert.ok(scenario.actions.includes("start:9001"));
  assert.ok(scenario.actions.includes("stop:9001"));
  assert.equal(scenario.pidFile.exists, false);
  assert.deepEqual(
    scenario.processes.map((p) => p.id),
    [7777],
  );
  assert.equal(scenario.listeners.length, 1);
  assert.equal(scenario.listeners[0].owningProcess, 7777);
});

test("stuck partial process fails without hiding the process or deleting its PID", () => {
  const scenario = runScenario({
    startMode: "neverListen",
    attempts: 2,
    delay: 10,
    stopStuck: true,
    stopAttempts: 2,
    stopDelay: 10,
  });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /could not be stopped safely/i);
  assert.equal(scenario.actions.filter((a) => a.startsWith("stop:")).length, 1);
  assert.equal(scenario.pidFile.value, 9001);
  assert.deepEqual(
    scenario.processes.map((p) => p.id),
    [9001],
  );
});

test("process-only service supports stable checks and bounded adoption or startup", () => {
  const [adopted, launched] = runScenarios([
    {
      port: 0,
      useProbe: false,
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialPidText: "100",
      attempts: 4,
      delay: 10,
      consecutive: 3,
    },
    {
      port: 0,
      useProbe: false,
      attempts: 4,
      delay: 10,
      consecutive: 3,
    },
  ]);
  assert.equal(adopted.ok, true, adopted.error ?? "");
  assert.equal(adopted.result?.Status, "Adopted");
  assert.equal(adopted.result?.ProcessId, 100);
  assert.equal(adopted.result?.Attempts, 3);
  assert.equal(adopted.sleepCalls, 2);
  assert.equal(adopted.pidFile.value, 100);
  assert.deepEqual(adopted.actions, ["sleep:10", "sleep:10"]);

  assert.equal(launched.ok, true, launched.error ?? "");
  assert.equal(launched.result?.Status, "Started");
  assert.equal(launched.result?.Attempts, 3);
  assert.equal(launched.sleepCalls, 2);
  assert.ok(launched.actions.includes("start:9001"));
});

test("listener assertion requires managed loopback owner and matching PID when requested", () => {
  const script = `${driverPrefix()}
${inMemoryPidPrefix()}
function Run-Assertion {
  param($listeners, $processes, $pidText, [bool]$requirePid)
  $pidPath=${psQuote(syntheticPidFile)}
  $global:__mmPidStore=@{}
  if($null -ne $pidText){ $global:__mmPidStore[$pidPath]=[string]$pidText }
  $adapters=@{
    GetListeners={ param($port) return @($listeners) }.GetNewClosure()
    GetProcess={ param($id) foreach($p in @($processes)){ if([int]$p.Id -eq [int]$id){ return $p } }; return $null }.GetNewClosure()
  }
  try{
    $listenerPid=Assert-RecoveryServiceListener -Name 'unit' -Port 18080 -PidFile $pidPath -ExpectedPath 'C:\\svc\\svc.exe' -RequiredTokens @('service') -Adapters $adapters -RequirePidMatch:$requirePid
    return [ordered]@{ ok=$true; pid=[int]$listenerPid; error=$null }
  }catch{ return [ordered]@{ ok=$false; pid=$null; error=$_.Exception.Message } }
}
$managed=[pscustomobject]@{Id=100;Path='C:\\svc\\svc.exe';CommandLine='svc.exe service'}
$foreign=[pscustomobject]@{Id=200;Path='C:\\other\\svc.exe';CommandLine='svc.exe service'}
$result=[ordered]@{
  good=(Run-Assertion -listeners @(@{LocalAddress='127.0.0.1';OwningProcess=100}) -processes @($managed) -pidText '100' -requirePid $true)
  stale=(Run-Assertion -listeners @(@{LocalAddress='127.0.0.1';OwningProcess=100}) -processes @($managed) -pidText '55' -requirePid $true)
  missingPid=(Run-Assertion -listeners @(@{LocalAddress='127.0.0.1';OwningProcess=100}) -processes @($managed) -pidText $null -requirePid $true)
  noPidRequirement=(Run-Assertion -listeners @(@{LocalAddress='127.0.0.1';OwningProcess=100}) -processes @($managed) -pidText '55' -requirePid $false)
  foreign=(Run-Assertion -listeners @(@{LocalAddress='127.0.0.1';OwningProcess=200}) -processes @($foreign) -pidText '200' -requirePid $true)
  exposed=(Run-Assertion -listeners @(@{LocalAddress='0.0.0.0';OwningProcess=100}) -processes @($managed) -pidText '100' -requirePid $true)
  absent=(Run-Assertion -listeners @() -processes @($managed) -pidText '100' -requirePid $true)
}
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as Record<
    string,
    { ok: boolean; pid: number | null; error: string | null }
  >;
  assert.equal(output.good.ok, true);
  assert.equal(output.good.pid, 100);
  assert.equal(output.stale.ok, false);
  assert.match(output.stale.error ?? "", /pid file does not match/i);
  assert.equal(output.missingPid.ok, false);
  assert.equal(output.noPidRequirement.ok, true);
  assert.equal(output.foreign.ok, false);
  assert.match(output.foreign.error ?? "", /not the managed process/i);
  assert.equal(output.exposed.ok, false);
  assert.match(output.exposed.error ?? "", /not loopback/i);
  assert.equal(output.absent.ok, false);
  assert.match(output.absent.error ?? "", /not running/i);
});

test("fixed-address relay listeners require explicit private addresses and strict matching", () => {
  const relayExe = "C:\\svc\\node.exe";
  const relayCommandLine = '"C:\\svc\\node.exe" "C:\\repo\\scripts\\komga-relay.mjs"';
  const relayScenario = {
    name: "komga-relay",
    port: 25601,
    expectedPath: relayExe,
    requiredTokens: ["komga-relay.mjs"],
    commandLine: relayCommandLine,
    allowedListenerAddresses: ["192.168.1.108"],
    startListenerAddress: "192.168.1.108",
  };
  const extraArgument: Partial<Scenario> = {
    ...relayScenario,
    commandLine: `${relayCommandLine} --bad`,
    initialProcesses: [{ id: 300, path: relayExe, commandLine: `${relayCommandLine} --bad` }],
    initialListeners: [{ localAddress: "192.168.1.108", owningProcess: 300 }],
    initialPidText: "300",
  };
  const [adopted, loopbackRejected, exposed, started, ...rest] = runScenarios([
    {
      ...relayScenario,
      initialProcesses: [
        { id: 300, path: relayExe, commandLine: relayCommandLine },
        { id: 55, path: "C:\\other\\unrelated.exe", commandLine: "unrelated" },
      ],
      initialListeners: [{ localAddress: "192.168.1.108", owningProcess: 300 }],
      initialPidText: "300",
    },
    {
      ...relayScenario,
      initialProcesses: [{ id: 300, path: relayExe, commandLine: relayCommandLine }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 300 }],
    },
    {
      ...relayScenario,
      initialProcesses: [
        { id: 300, path: relayExe, commandLine: relayCommandLine },
        { id: 200, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
      ],
      initialListeners: [
        { localAddress: "192.168.1.108", owningProcess: 300 },
        { localAddress: "0.0.0.0", owningProcess: 200 },
      ],
    },
    relayScenario,
    ...([["0.0.0.0"], ["::"], ["8.8.8.8"], ["not-an-address"]] as string[][]).map(
      (allowedListenerAddresses) => ({ ...relayScenario, allowedListenerAddresses }),
    ),
    { ...extraArgument, matcher: "rejectExtra" },
    { ...extraArgument, matcher: null },
  ]);
  const invalidResults = rest.slice(0, 4);
  const rejectedMatcher = rest[4];
  const withoutMatcher = rest[5];
  assert.equal(adopted.ok, true, adopted.error ?? "");
  assert.equal(adopted.result?.Status, "Adopted");
  assert.equal(adopted.result?.ProcessId, 300);
  assert.equal(adopted.result?.PidRepaired, true);
  assert.deepEqual(adopted.actions, []);
  assert.equal(adopted.pidFile.value, 300);

  assert.equal(loopbackRejected.ok, false);
  assert.match(loopbackRejected.error ?? "", /not loopback/i);
  assert.deepEqual(loopbackRejected.actions, []);
  assert.equal(loopbackRejected.processes.length, 1);

  assert.equal(exposed.ok, false);
  assert.match(exposed.error ?? "", /not loopback/i);
  assert.deepEqual(exposed.actions, []);

  assert.equal(started.ok, true, started.error ?? "");
  assert.equal(started.result?.Status, "Started");
  assert.equal(started.result?.ProcessId, 9001);
  assert.equal(started.listeners[0].localAddress, "192.168.1.108");
  assert.ok(started.actions.includes("start:9001"));

  for (const invalid of invalidResults) {
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? "", /fixed loopback or private address/i);
    assert.deepEqual(invalid.actions, []);
  }

  assert.equal(rejectedMatcher.ok, false);
  assert.match(rejectedMatcher.error ?? "", /another process/i);
  assert.deepEqual(rejectedMatcher.actions, []);
  assert.equal(rejectedMatcher.processes.length, 1);

  assert.equal(withoutMatcher.ok, true, withoutMatcher.error ?? "");
  assert.equal(withoutMatcher.result?.Status, "Adopted");
});

test("bounded volume wait stops on verification, caps attempts and rejects invalid settings", () => {
  const script = `${driverPrefix()}
$result=[ordered]@{}
$sleeps=New-Object System.Collections.ArrayList
$sleep={ param($ms) [void]$sleeps.Add([int]$ms) }
$calls=0
$delayed=Wait-RecoveryVolume -Verify { param($attempt) $script:calls++; if($script:calls -lt 3){throw 'Storage drive D: unavailable'}; return $true } -WaitSeconds 10 -IntervalSeconds 5 -Sleep $sleep
$result.delayed=[ordered]@{ ready=$delayed.Ready; attempts=$delayed.Attempts; detail=$delayed.Detail; calls=$calls; sleeps=@($sleeps | ForEach-Object { [int]$_ }) }
$sleeps.Clear()
$calls=0
$failed=Wait-RecoveryVolume -Verify { param($attempt) $script:calls++; return $false } -WaitSeconds 10 -IntervalSeconds 5 -Sleep $sleep
$result.failed=[ordered]@{ ready=$failed.Ready; attempts=$failed.Attempts; detail=$failed.Detail; calls=$calls; sleeps=@($sleeps | ForEach-Object { [int]$_ }) }
$sleeps.Clear()
$calls=0
$immediate=Wait-RecoveryVolume -Verify { param($attempt) $script:calls++; throw 'Storage drive D: unavailable' } -WaitSeconds 0 -IntervalSeconds 5 -Sleep $sleep
$result.immediate=[ordered]@{ ready=$immediate.Ready; attempts=$immediate.Attempts; detail=$immediate.Detail; calls=$calls; sleeps=@($sleeps | ForEach-Object { [int]$_ }) }
$errors=@()
try{ $null=Wait-RecoveryVolume -Verify { return $true } -WaitSeconds -1 }catch{ $errors+=$_.Exception.Message }
try{ $null=Wait-RecoveryVolume -Verify { return $true } -WaitSeconds 5 -IntervalSeconds 0 }catch{ $errors+=$_.Exception.Message }
$result.invalid=@($errors)
Write-Output ('RESULT:' + (ConvertTo-Json $result -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    delayed: {
      ready: boolean;
      attempts: number;
      detail: string | null;
      calls: number;
      sleeps: number[];
    };
    failed: { ready: boolean; attempts: number; detail: string | null; calls: number; sleeps: number[] };
    immediate: {
      ready: boolean;
      attempts: number;
      detail: string | null;
      calls: number;
      sleeps: number[];
    };
    invalid: string[];
  };
  assert.deepEqual(output.delayed, {
    ready: true,
    attempts: 3,
    detail: "Storage drive D: unavailable",
    calls: 3,
    sleeps: [5000, 5000],
  });
  assert.deepEqual(output.failed, {
    ready: false,
    attempts: 3,
    detail: "volume not verified",
    calls: 3,
    sleeps: [5000, 5000],
  });
  assert.deepEqual(output.immediate, {
    ready: false,
    attempts: 1,
    detail: "Storage drive D: unavailable",
    calls: 1,
    sleeps: [],
  });
  assert.equal(output.invalid.length, 2);
  assert.match(output.invalid[0], /WaitSeconds cannot be negative/);
  assert.match(output.invalid[1], /IntervalSeconds must be at least 1/);
});

test("storage resolves bundled pwsh when pwsh.exe is absent from PATH", () => {
  const base = mkdtempSync(join(tmpdir(), "mm-resolve-pwsh-"));
  try {
    const tools = join(base, "external-tools");
    mkdirSync(join(tools, "pwsh"), { recursive: true });
    const external = join(tools, "pwsh", "pwsh.exe");
    writeFileSync(external, "");
    const project = join(base, "project");
    mkdirSync(join(project, ".tools", "pwsh"), { recursive: true });
    const bundled = join(project, ".tools", "pwsh", "pwsh.exe");
    writeFileSync(bundled, "");
    assert.equal(resolvePwsh({ MM_SUPERVISION_TOOLS: tools }, project), external);
    assert.equal(resolvePwsh({}, project), bundled);
    assert.equal(
      resolvePwsh({ MM_SUPERVISION_PWSH: external, MM_SUPERVISION_TOOLS: tools }, base),
      external,
    );
    assert.equal(resolvePwsh({ MM_SUPERVISION_TOOLS: join(base, "missing") }, project), bundled);
    assert.equal(resolvePwsh({}, base), "pwsh.exe");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("user identity, script invocation and role availability helpers reject spoofed or conflicting processes", () => {
  const script = `${driverPrefix()}
$node='C:\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$entry='C:\\repo\\dist\\apps\\manager\\main.js'
$launch='--env-file="C:\\repo\\.env" "C:\\repo\\dist\\apps\\manager\\main.js" worker'
$legacy='--env-file=.env dist/apps/manager/main.js worker'
$out=[ordered]@{}
$out.userShort=(Test-RecoveryUserIdEqual 'Luis Martinez' 'desktop\\Luis Martinez')
$out.userOther=(Test-RecoveryUserIdEqual 'OTHER\\Luis Martinez' 'desktop\\Luis Martinez')
$out.userExact=(Test-RecoveryUserIdEqual 'TEST\\owner' 'test\\OWNER')
$out.scriptOk=(Test-RecoveryScriptInvocation -Arguments '-NoLogo -File "C:\\repo\\scripts\\service-supervisor.ps1" -Run' -ScriptPath 'C:\\repo\\scripts\\service-supervisor.ps1')
$out.scriptEcho=(Test-RecoveryScriptInvocation -Arguments 'cmd /c echo "C:\\repo\\scripts\\service-supervisor.ps1"' -ScriptPath 'C:\\repo\\scripts\\service-supervisor.ps1')
$out.scriptCommand=(Test-RecoveryScriptInvocation -Arguments '-Command "C:\\repo\\scripts\\service-supervisor.ps1"' -ScriptPath 'C:\\repo\\scripts\\service-supervisor.ps1')
$out.ownError=$null
try{ Assert-RecoveryDeploymentRoleAvailable -Candidates @([pscustomobject]@{ Id=10; Path=$node; CommandLine=($node+' '+$launch) }) -ExpectedPath $node -EntryPath $entry -Role 'worker' -LaunchArguments $launch -LegacyArguments $legacy -DeploymentRoot 'C:\\repo' }catch{ $out.ownError=[string]$_.Exception.Message }
$out.legacyError=$null
try{ Assert-RecoveryDeploymentRoleAvailable -Candidates @([pscustomobject]@{ Id=11; Path=$node; CommandLine=($node+' '+$legacy) }) -ExpectedPath $node -EntryPath $entry -Role 'worker' -LaunchArguments $launch -LegacyArguments $legacy -DeploymentRoot 'C:\\repo' }catch{ $out.legacyError=[string]$_.Exception.Message }
$out.conflictError=$null
try{ Assert-RecoveryDeploymentRoleAvailable -Candidates @([pscustomobject]@{ Id=12; Path=$node; CommandLine=($node+' --env-file="C:\\other\\.env" "C:\\other\\dist\\apps\\manager\\main.js" worker') }) -ExpectedPath $node -EntryPath $entry -Role 'worker' -LaunchArguments $launch -LegacyArguments $legacy -DeploymentRoot 'C:\\repo' }catch{ $out.conflictError=[string]$_.Exception.Message }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 6))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    userShort: boolean;
    userOther: boolean;
    userExact: boolean;
    scriptOk: boolean;
    scriptEcho: boolean;
    scriptCommand: boolean;
    ownError: string | null;
    legacyError: string | null;
    conflictError: string | null;
  };
  assert.equal(output.userShort, true);
  assert.equal(output.userOther, false);
  assert.equal(output.userExact, true);
  assert.equal(output.scriptOk, true);
  assert.equal(output.scriptEcho, false);
  assert.equal(output.scriptCommand, false);
  assert.equal(output.ownError, null);
  assert.match(output.legacyError ?? "", /Legacy relative-entry worker process found \(11\)/);
  assert.match(output.conflictError ?? "", /conflicting deployment root/);
});

test("rehearsal Memurai startup preserves a live-shaped process on 16379 and starts its own copy", () => {
  const memurai = "C:\\__mm_live_root__\\.tools\\redis\\Memurai\\memurai.exe";
  const scenario = runScenario({
    name: "redis",
    port: 26379,
    rehearsal: true,
    expectedPath: memurai,
    requiredTokens: ["local.conf"],
    commandLine: `${memurai} local.conf`,
    initialProcesses: [
      {
        id: 500,
        path: memurai,
        commandLine: `${memurai} local.conf`,
        startIdentity: "2026-12-28T09:00:00.0000000Z",
      },
    ],
    initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 500, localPort: 16379 }],
    initialPidText: null,
    attempts: 3,
    delay: 10,
  });
  assert.equal(scenario.ok, true, scenario.error ?? "");
  assert.equal(scenario.result?.Status, "Started");
  assert.equal(scenario.result?.ProcessId, 9001);
  assert.equal(scenario.actions.includes("stop:500"), false);
  assert.ok(scenario.actions.includes("start:9001"));
  assert.deepEqual(
    scenario.processes.map((p) => p.id).sort((a, b) => a - b),
    [500, 9001],
  );
  assert.ok(scenario.listeners.some((l) => l.owningProcess === 500));
  assert.equal(scenario.pidFile.value, 9001);
});

test("live mode fails closed on an unproven orphan and recovers a proven-owned hung service", () => {
  const [unproven, proven, oldPidOnly] = runScenarios([
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      attempts: 3,
      delay: 10,
    },
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialPidText: "100\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
      delay: 10,
    },
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialPidText: "100",
      attempts: 3,
      delay: 10,
    },
  ]);
  assert.equal(unproven.ok, false);
  assert.match(unproven.error ?? "", /ownership is unproven/i);
  assert.equal(unproven.actions.some((a) => a.startsWith("stop:")), false);
  assert.deepEqual(
    unproven.processes.map((p) => p.id),
    [100],
  );

  assert.equal(proven.ok, true, proven.error ?? "");
  assert.equal(proven.result?.Status, "Recovered");
  assert.ok(proven.actions.includes("stop:100"));
  assert.ok(proven.actions.includes("start:9001"));
  assert.equal(proven.pidFile.value, 9001);

  assert.equal(oldPidOnly.ok, false);
  assert.match(oldPidOnly.error ?? "", /recorded start time is missing or unparseable/i);
  assert.equal(oldPidOnly.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(oldPidOnly.pidFile.value, 100);
});

test("PID reuse and rehearsal live-port ownership never stop or adopt another root's process", () => {
  const [reusedLive, reusedRehearsal, rehearsalWithMatchingPid] = runScenarios([
    {
      initialProcesses: [
        {
          id: 100,
          path: executable,
          commandLine: defaultScenario().commandLine,
          startIdentity: "2026-01-02T00:00:00.0000000Z",
        },
      ],
      initialPidText: "100\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
      delay: 10,
    },
    {
      rehearsal: true,
      port: 26379,
      initialProcesses: [
        {
          id: 100,
          path: executable,
          commandLine: defaultScenario().commandLine,
          startIdentity: "2026-01-02T00:00:00.0000000Z",
        },
      ],
      initialPidText: "100\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
      delay: 10,
    },
    {
      rehearsal: true,
      port: 26379,
      initialProcesses: [
        {
          id: 500,
          path: executable,
          commandLine: defaultScenario().commandLine,
          startIdentity: "2026-01-01T00:00:00.0000000Z",
        },
      ],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 500, localPort: 16379 }],
      initialPidText: "500\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
      delay: 10,
    },
  ]);
  assert.equal(reusedLive.ok, false);
  assert.match(reusedLive.error ?? "", /start time mismatch|ownership is unproven/i);
  assert.equal(reusedLive.actions.some((a) => a.startsWith("stop:")), false);

  assert.equal(reusedRehearsal.ok, true, reusedRehearsal.error ?? "");
  assert.equal(reusedRehearsal.result?.Status, "Started");
  assert.equal(reusedRehearsal.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(reusedRehearsal.pidFile.value, 9001);

  assert.equal(rehearsalWithMatchingPid.ok, true, rehearsalWithMatchingPid.error ?? "");
  assert.equal(rehearsalWithMatchingPid.result?.Status, "Started");
  assert.equal(rehearsalWithMatchingPid.actions.some((a) => a.startsWith("stop:")), false);
  assert.ok(rehearsalWithMatchingPid.processes.some((p) => p.id === 500));
  assert.equal(rehearsalWithMatchingPid.pidFile.value, 9001);
});

test("rehearsal preserves live-port owners for every managed service and multiple matches", () => {
  const services = [
    { name: "redis", port: 26379, livePort: 16379, path: "C:\\svc\\memurai.exe", tokens: ["local.conf"], commandLine: "memurai.exe local.conf" },
    { name: "postgres", port: 25432, livePort: 15432, path: "C:\\svc\\postgres.exe", tokens: ["-D", "pg"], commandLine: "postgres.exe -D pg" },
    { name: "flaresolverr", port: 28191, livePort: 8191, path: "C:\\svc\\flaresolverr.exe", tokens: [], commandLine: "flaresolverr.exe" },
    { name: "prowlarr", port: 29696, livePort: 9696, path: "C:\\svc\\Prowlarr.Console.exe", tokens: ["-nobrowser"], commandLine: "Prowlarr.Console.exe -nobrowser" },
    { name: "komga", port: 35601, livePort: 25601, path: "C:\\svc\\java.exe", tokens: ["komga.jar"], commandLine: "java.exe -jar komga.jar" },
    { name: "qbittorrent", port: 28081, livePort: 8081, path: "C:\\svc\\qbittorrent.exe", tokens: ["--profile="], commandLine: "qbittorrent.exe --profile=profile" },
    { name: "jellyfin", port: 28096, livePort: 18096, path: "C:\\svc\\jellyfin.exe", tokens: ["--datadir"], commandLine: "jellyfin.exe --datadir data" },
    { name: "komga-relay", port: 35602, livePort: 25601, path: "C:\\svc\\node.exe", tokens: ["komga-relay.mjs"], commandLine: "node.exe komga-relay.mjs" },
    { name: "api", port: 23210, livePort: 3210, path: "C:\\svc\\node.exe", tokens: ["main.js", "api"], commandLine: "node.exe main.js api" },
    { name: "worker", port: 0, livePort: 0, path: "C:\\svc\\node.exe", tokens: ["main.js", "worker"], commandLine: "node.exe main.js worker" },
  ];
  const scenarios = services.map((service) => ({
    name: service.name,
    port: service.port,
    rehearsal: true,
    expectedPath: service.path,
    requiredTokens: service.tokens,
    commandLine: service.commandLine,
    initialProcesses: [
      {
        id: 500,
        path: service.path,
        commandLine: service.commandLine,
        startIdentity: "2026-01-01T00:00:00.0000000Z",
      },
    ],
    initialListeners:
      service.livePort > 0
        ? [{ localAddress: "127.0.0.1", owningProcess: 500, localPort: service.livePort }]
        : [],
    initialPidText: service.name === "worker" ? null : "500\n2026-01-01T00:00:00.0000000Z",
    attempts: 3,
    delay: 10,
  }));
  const results = runScenarios(scenarios);
  for (const [index, result] of results.entries()) {
    const service = services[index];
    assert.equal(result.ok, true, `${service.name}: ${result.error ?? ""}`);
    assert.equal(result.result?.Status, "Started", service.name);
    assert.equal(result.actions.some((a) => a.startsWith("stop:")), false, service.name);
    assert.ok(result.processes.some((p) => p.id === 500), service.name);
    assert.equal(result.pidFile.value, 9001, service.name);
  }

  const multiple = runScenario({
    name: "redis",
    port: 26379,
    rehearsal: true,
    expectedPath: "C:\\svc\\memurai.exe",
    requiredTokens: ["local.conf"],
    commandLine: "memurai.exe local.conf",
    initialProcesses: [
      { id: 500, path: "C:\\svc\\memurai.exe", commandLine: "memurai.exe local.conf", startIdentity: "2026-01-01T00:00:00.0000000Z" },
      { id: 501, path: "C:\\svc\\memurai.exe", commandLine: "memurai.exe local.conf", startIdentity: "2026-01-01T00:00:01.0000000Z" },
    ],
    initialListeners: [
      { localAddress: "127.0.0.1", owningProcess: 500, localPort: 16379 },
      { localAddress: "127.0.0.1", owningProcess: 501, localPort: 16380 },
    ],
    attempts: 3,
    delay: 10,
  });
  assert.equal(multiple.ok, true, multiple.error ?? "");
  assert.equal(multiple.result?.Status, "Started");
  assert.equal(multiple.actions.some((a) => a.startsWith("stop:")), false);
  assert.deepEqual(
    multiple.processes.map((p) => p.id).sort((a, b) => a - b),
    [500, 501, 9001],
  );
});

test("Stop-RecoveryVerifiedProcess enforces the recorded start time and preserves mismatches", () => {
  const script = `${driverPrefix()}
$state=@{ current=[pscustomobject]@{ Id=707; Path='C:/synthetic/worker.exe'; CommandLine='C:/synthetic/worker.exe --unit' }; stops=0 }
$adapters=@{
  GetProcess={ param($id) if([int]$id -eq 707){ return $state.current }; return $null }.GetNewClosure()
  GetProcessStartIdentity={ param($id) return '2026-01-02T00:00:00.0000000Z' }.GetNewClosure()
  StopProcess={ param($id) $state.stops++; $state.current=$null }.GetNewClosure()
  Sleep={ param($ms) }.GetNewClosure()
}
$mismatch=Stop-RecoveryVerifiedProcess -ProcessId 707 -ExpectedPath 'C:/synthetic/worker.exe' -RequiredTokens @('--unit') -Adapters $adapters -WaitAttempts 1 -WaitDelayMilliseconds 0 -ExpectedStartIdentity '2026-01-01T00:00:00.0000000Z'
$stopsAfterMismatch=[int]$state.stops
$match=Stop-RecoveryVerifiedProcess -ProcessId 707 -ExpectedPath 'C:/synthetic/worker.exe' -RequiredTokens @('--unit') -Adapters $adapters -WaitAttempts 1 -WaitDelayMilliseconds 0 -ExpectedStartIdentity '2026-01-02T00:00:00.0000000Z'
$out=[ordered]@{
  mismatchPreserved=[bool]$mismatch.Preserved
  mismatchGone=[bool]$mismatch.Gone
  stopsAfterMismatch=$stopsAfterMismatch
  matchStopped=[bool]$match.Stopped
  matchGone=[bool]$match.Gone
  stops=[int]$state.stops
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    mismatchPreserved: boolean;
    mismatchGone: boolean;
    stopsAfterMismatch: number;
    matchStopped: boolean;
    matchGone: boolean;
    stops: number;
  };
  assert.deepEqual(output, {
    mismatchPreserved: true,
    mismatchGone: false,
    stopsAfterMismatch: 0,
    matchStopped: true,
    matchGone: true,
    stops: 1,
  });
});

test("infra shutdown requires recorded PID, start time and port ownership and fails closed", () => {
  const infra = readFileSync(resolve(projectRoot, "scripts/infra.ps1"), "utf8");
  assert.match(infra, /Read-RecoveryPidFile -Path \$redisPidFile/);
  assert.match(infra, /Redis PID record lacks a verified start time; preserving Memurai/);
  assert.match(infra, /Get-RecoveryNativeProcessStartIdentity \$redisProcessId/);
  assert.match(infra, /Redis start time does not match PID record; preserving Memurai/);
  assert.match(infra, /Get-RecoveryListenerStatus \$listeners/);
  assert.match(infra, /Redis port 16379 is not owned by the recorded process; preserving Memurai/);
  assert.match(infra, /ExpectedStartIdentity \$currentStart -Port 16379/);
  assert.doesNotMatch(infra, /\$redisProcessId=\$ownerId/);
  assert.doesNotMatch(infra, /if\(\$null -eq \$redisProcessId\)/);
});

test("rehearsal guard fails closed for partial or invalid environment and unsafe runtime links", () => {
  const createdRoots: string[] = [];
  try {
    const validRoot = createRehearsalRoot();
    createdRoots.push(validRoot);
    writeFileSync(join(validRoot, "sentinel.txt"), "unchanged");
    const validScript = `$ErrorActionPreference='Stop'
$env:MM_REHEARSAL_MODE='1'
$env:MM_REHEARSAL_ROOT=${psQuote(validRoot)}
. ${psQuote(join(validRoot, "scripts", "service-recovery.ps1"))}
$out=[ordered]@{ mode=[bool](Test-RecoveryRehearsalMode); sentinel=[IO.File]::ReadAllText(${psQuote(join(validRoot, "sentinel.txt"))}) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
    const valid = JSON.parse(runPowerShell(validScript)) as { mode: boolean; sentinel: string };
    assert.deepEqual(valid, { mode: true, sentinel: "unchanged" });

    const outside = mkdtempSync(join(tmpdir(), "mm-rehearsal-outside-"));
    createdRoots.push(outside);
    mkdirSync(join(outside, "queue"), { recursive: true });

    const cases: { name: string; root: string; mode: string | null; rehearsalRoot: string | null }[] = [
      { name: "mode true", root: createRehearsalRoot(), mode: "true", rehearsalRoot: null },
      { name: "mode space 1", root: createRehearsalRoot(), mode: " 1", rehearsalRoot: null },
      { name: "missing root", root: createRehearsalRoot(), mode: "1", rehearsalRoot: null },
      { name: "missing mode", root: createRehearsalRoot(), mode: null, rehearsalRoot: null },
      { name: "root mismatch", root: createRehearsalRoot(), mode: "1", rehearsalRoot: createRehearsalRoot() },
      { name: "junction at runtime", root: createRehearsalRoot(), mode: "1", rehearsalRoot: null },
      { name: "junction at runtime queue", root: createRehearsalRoot(), mode: "1", rehearsalRoot: null },
    ];
    for (const item of cases) {
      createdRoots.push(item.root);
      if (item.rehearsalRoot) createdRoots.push(item.rehearsalRoot);
      writeFileSync(join(item.root, "sentinel.txt"), "unchanged");
      if (item.name === "junction at runtime") {
        rmSync(join(item.root, ".runtime"), { recursive: true, force: true });
        symlinkSync(outside, join(item.root, ".runtime"), "junction");
      }
      if (item.name === "junction at runtime queue") {
        symlinkSync(join(outside, "queue"), join(item.root, ".runtime", "queue"), "junction");
      }
      const rehearsalRoot = item.rehearsalRoot ?? item.root;
      const script = `$ErrorActionPreference='Stop'
$root=${psQuote(item.root)}
$sentinel=Join-Path $root 'sentinel.txt'
$before=[IO.File]::ReadAllText($sentinel)
Remove-Item Env:MM_REHEARSAL_MODE -ErrorAction SilentlyContinue
Remove-Item Env:MM_REHEARSAL_ROOT -ErrorAction SilentlyContinue
. (Join-Path $root 'scripts\\service-recovery.ps1')
${item.mode === null ? "Remove-Item Env:MM_REHEARSAL_MODE -ErrorAction SilentlyContinue" : `$env:MM_REHEARSAL_MODE=${psQuote(item.mode)}`}
${item.name === "missing root" ? "Remove-Item Env:MM_REHEARSAL_ROOT -ErrorAction SilentlyContinue" : `$env:MM_REHEARSAL_ROOT=${psQuote(rehearsalRoot)}`}
$out=[ordered]@{ dotSourceError=$null; startError=$null; actions=@(); pidExists=$false; sentinelSame=$false }
try { . (Join-Path $root 'scripts\\service-recovery.ps1') } catch { $out.dotSourceError=$_.Exception.Message }
$state=@{ actions=(New-Object System.Collections.ArrayList) }
$adapters=@{
  GetListeners={ param($port) return @() }.GetNewClosure()
  GetProcess={ param($id) return $null }.GetNewClosure()
  FindProcesses={ param($p) return @() }.GetNewClosure()
  StopProcess={ param($id) [void]$state.actions.Add('stop:'+[int]$id) }.GetNewClosure()
  Sleep={ param($ms) [void]$state.actions.Add('sleep:'+[int]$ms) }.GetNewClosure()
}
$start={ [void]$state.actions.Add('start'); return [pscustomobject]@{Id=9001} }.GetNewClosure()
try { $null=Start-RecoveryService -Name 'unit' -Port 28080 -ExpectedPath 'C:\\svc\\svc.exe' -RequiredTokens @('service') -PidFile (Join-Path $root '.runtime\\unit.pid') -Start $start -StartupAttempts 1 -StartupDelayMilliseconds 0 -Adapters $adapters } catch { $out.startError=$_.Exception.Message }
$out.actions=@($state.actions)
$out.pidExists=Test-Path -LiteralPath (Join-Path $root '.runtime\\unit.pid')
$out.sentinelSame=([IO.File]::ReadAllText($sentinel) -eq $before)
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 6))
`;
      const output = JSON.parse(runPowerShell(script)) as {
        dotSourceError: string | null;
        startError: string | null;
        actions: string[];
        pidExists: boolean;
        sentinelSame: boolean;
      };
      assert.match(output.dotSourceError ?? "", /Invalid rehearsal configuration/i, item.name);
      assert.match(output.startError ?? "", /Invalid rehearsal configuration/i, item.name);
      assert.deepEqual(output.actions, [], item.name);
      assert.equal(output.pidExists, false, item.name);
      assert.equal(output.sentinelSame, true, item.name);
    }
  } finally {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
});

test("rehearsal mode resolves its scripts root when called from a nested script scope", () => {
  const root = createRehearsalRoot();
  try {
    const inner = join(root, "inner.ps1");
    const outer = join(root, "outer.ps1");
    writeFileSync(
      inner,
      `$ErrorActionPreference='Stop'
$out=[ordered]@{ mode=$null; error=$null }
try { $out.mode=[bool](Test-RecoveryRehearsalMode) } catch { $out.error=$_.Exception.Message }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`,
    );
    writeFileSync(
      outer,
      `$ErrorActionPreference='Stop'
$env:MM_REHEARSAL_MODE='1'
$env:MM_REHEARSAL_ROOT=${psQuote(root)}
. ${psQuote(join(root, "scripts", "service-recovery.ps1"))}
& ${psQuote(inner)}
`,
    );
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith("MM_REHEARSAL_")) delete env[key];
    }
    const result = spawnSync(
      shell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", outer],
      { encoding: "utf8", timeout: 30000, env },
    );
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, `PowerShell failed: ${result.stderr}`);
    const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith("RESULT:"));
    assert.ok(line, `Missing RESULT marker. stdout=${result.stdout} stderr=${result.stderr}`);
    const output = JSON.parse(line.slice("RESULT:".length)) as {
      mode: boolean | null;
      error: string | null;
    };
    assert.equal(output.error, null);
    assert.equal(output.mode, true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("rehearsal mode requires explicit ports and refuses scripts with hardcoded live ports", () => {
  const createdRoots: string[] = [];
  try {
    const root = createRehearsalRoot();
    createdRoots.push(root);
    writeFileSync(join(root, "sentinel.txt"), "unchanged");
    const portScript = `$ErrorActionPreference='Stop'
$env:MM_REHEARSAL_MODE='1'
$env:MM_REHEARSAL_ROOT=${psQuote(root)}
. ${psQuote(join(root, "scripts", "service-recovery.ps1"))}
$out=[ordered]@{ error=$null; sentinel=[IO.File]::ReadAllText(${psQuote(join(root, "sentinel.txt"))}) }
try { $null=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432 } catch { $out.error=$_.Exception.Message }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
    const portOutput = JSON.parse(runPowerShell(portScript)) as { error: string | null; sentinel: string };
    assert.match(portOutput.error ?? "", /MM_REHEARSAL_PG_PORT is required/i);
    assert.equal(portOutput.sentinel, "unchanged");

    const scriptRoot = createRehearsalRoot();
    createdRoots.push(scriptRoot);
    for (const name of ["env.ps1", "device-setup.ps1"]) {
      copyFileSync(join(scriptsRoot, name), join(scriptRoot, "scripts", name));
    }
    mkdirSync(join(scriptRoot, ".tools", "node-v24.24.0-win-x64"), { recursive: true });
    writeFileSync(join(scriptRoot, ".tools", "node-v24.24.0-win-x64", "node.exe"), "");
    writeFileSync(join(scriptRoot, "sentinel.txt"), "unchanged");
    const scriptNames = [
      "infra.ps1",
      "komga.ps1",
      "jellyfin.ps1",
      "komga-relay.ps1",
      "start.ps1",
      "qbittorrent.ps1",
      "prowlarr.ps1",
      "flaresolverr.ps1",
      "setup-komga.ps1",
      "setup-jellyfin.ps1",
    ];
    for (const name of scriptNames) {
      copyFileSync(join(scriptsRoot, name), join(scriptRoot, "scripts", name));
    }
    const before = readdirSync(scriptRoot, { recursive: true }).map(String).sort();
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.toUpperCase().startsWith("MM_REHEARSAL_")) env[key] = value;
    }
    env.MM_REHEARSAL_MODE = "1";
    env.MM_REHEARSAL_ROOT = scriptRoot;
    for (const name of scriptNames) {
      const result = spawnSync(
        shell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(scriptRoot, "scripts", name),
        ],
        { encoding: "utf8", timeout: 30000, env },
      );
      assert.notEqual(result.status, 0, `${name} should refuse rehearsal mode`);
      assert.match(
        `${result.stdout}\n${result.stderr}`,
        /does not support rehearsal mode/i,
        `${name} refusal message`,
      );
    }
    const after = readdirSync(scriptRoot, { recursive: true }).map(String).sort();
    assert.deepEqual(after, before);
    assert.equal(readFileSync(join(scriptRoot, "sentinel.txt"), "utf8"), "unchanged");
  } finally {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
});

test("rehearsal infra stop refuses PostgreSQL unless postmaster.pid names this root's data directory", () => {
  const createdRoots: string[] = [];
  try {
    const outside = mkdtempSync(join(tmpdir(), "mm-infra-outside-"));
    createdRoots.push(outside);
    mkdirSync(join(outside, "pg"), { recursive: true });

    function createInfraRoot(): { root: string; marker: string } {
      const root = createRehearsalRoot();
      createdRoots.push(root);
      copyFileSync(join(scriptsRoot, "env.ps1"), join(root, "scripts", "env.ps1"));
      copyFileSync(join(scriptsRoot, "infra.ps1"), join(root, "scripts", "infra.ps1"));
      mkdirSync(join(root, ".tools", "node-v24.24.0-win-x64"), { recursive: true });
      writeFileSync(join(root, ".tools", "node-v24.24.0-win-x64", "node.exe"), "");
      mkdirSync(join(root, ".tools", "pgsql", "bin"), { recursive: true });
      const marker = join(root, "pg_ctl.calls");
      writeFileSync(
        join(root, ".tools", "pgsql", "bin", "pg_ctl.cmd"),
        `@echo off\r\necho %*>>"${marker}"\r\nexit /b 0\r\n`,
      );
      mkdirSync(join(root, ".runtime", "pg"), { recursive: true });
      writeFileSync(join(root, ".runtime", "pg", "PG_VERSION"), "17\n");
      writeFileSync(
        join(root, ".env"),
        `PGPASSWORD=${"a".repeat(64)}\nREDIS_PASSWORD=${"b".repeat(64)}\n`,
      );
      return { root, marker };
    }

    function runInfraStop(root: string, rehearsal: boolean): { status: number | null; output: string } {
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (!key.toUpperCase().startsWith("MM_REHEARSAL_")) env[key] = value;
      }
      if (rehearsal) {
        env.MM_REHEARSAL_MODE = "1";
        env.MM_REHEARSAL_ROOT = root;
      }
      const result = spawnSync(
        shell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(root, "scripts", "infra.ps1"),
          "-Stop",
        ],
        { encoding: "utf8", timeout: 30000, env },
      );
      return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
    }

    const mismatch = createInfraRoot();
    writeFileSync(
      join(mismatch.root, ".runtime", "pg", "postmaster.pid"),
      `12345\n${join(outside, "pg")}\n2026-01-01 00:00:00\n15432\n`,
    );
    const mismatchBefore = readdirSync(mismatch.root, { recursive: true }).map(String).sort();
    const mismatchResult = runInfraStop(mismatch.root, true);
    assert.notEqual(mismatchResult.status, 0);
    assert.match(mismatchResult.output, /postmaster\.pid does not name this root's data directory/i);
    assert.equal(existsSync(mismatch.marker), false);
    assert.deepEqual(readdirSync(mismatch.root, { recursive: true }).map(String).sort(), mismatchBefore);

    const missing = createInfraRoot();
    const missingBefore = readdirSync(missing.root, { recursive: true }).map(String).sort();
    const missingResult = runInfraStop(missing.root, true);
    assert.notEqual(missingResult.status, 0);
    assert.match(missingResult.output, /postmaster\.pid does not name this root's data directory/i);
    assert.equal(existsSync(missing.marker), false);
    assert.deepEqual(readdirSync(missing.root, { recursive: true }).map(String).sort(), missingBefore);

    const matching = createInfraRoot();
    writeFileSync(
      join(matching.root, ".runtime", "pg", "postmaster.pid"),
      `12345\n${join(matching.root, ".runtime", "pg")}\n2026-01-01 00:00:00\n15432\n`,
    );
    const matchingResult = runInfraStop(matching.root, true);
    assert.equal(matchingResult.status, 0, matchingResult.output);
    assert.equal(existsSync(matching.marker), true);
    assert.match(readFileSync(matching.marker, "utf8"), /-m fast -w stop/);

    const liveMismatch = createInfraRoot();
    writeFileSync(
      join(liveMismatch.root, ".runtime", "pg", "postmaster.pid"),
      `12345\n${join(outside, "pg")}\n2026-01-01 00:00:00\n15432\n`,
    );
    const liveResult = runInfraStop(liveMismatch.root, false);
    assert.equal(liveResult.status, 0, liveResult.output);
    assert.equal(existsSync(liveMismatch.marker), true);
    assert.match(readFileSync(liveMismatch.marker, "utf8"), /-m fast -w stop/);

    const memurai = createInfraRoot();
    mkdirSync(join(memurai.root, ".tools", "redis", "Memurai"), { recursive: true });
    writeFileSync(join(memurai.root, ".tools", "redis", "Memurai", "memurai.exe"), "");
    const memuraiMarker = join(memurai.root, "memurai.calls");
    writeFileSync(
      join(memurai.root, ".tools", "redis", "Memurai", "memurai-cli.cmd"),
      `@echo off\r\necho %*>>"${memuraiMarker}"\r\nexit /b 0\r\n`,
    );
    writeFileSync(
      join(memurai.root, ".runtime", "pg", "postmaster.pid"),
      `12345\n${join(memurai.root, ".runtime", "pg")}\n2026-01-01 00:00:00\n15432\n`,
    );
    const memuraiBefore = readdirSync(memurai.root, { recursive: true }).map(String).sort();
    const memuraiResult = runInfraStop(memurai.root, true);
    assert.notEqual(memuraiResult.status, 0);
    assert.match(memuraiResult.output, /Memurai/i);
    assert.equal(existsSync(memurai.marker), false);
    assert.equal(existsSync(memuraiMarker), false);
    assert.deepEqual(readdirSync(memurai.root, { recursive: true }).map(String).sort(), memuraiBefore);
  } finally {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  }
});

test("production PowerShell scripts parse cleanly with the test shell", () => {
  const scripts = [
    "service-recovery.ps1",
    "volume.ps1",
    "start.ps1",
    "komga.ps1",
    "setup-komga.ps1",
    "setup-jellyfin.ps1",
    "qbittorrent.ps1",
    "flaresolverr.ps1",
    "prowlarr.ps1",
    "infra.ps1",
    "komga-relay.ps1",
    "unattended-startup.ps1",
  ];
  const paths = scripts.map((name) => resolve(projectRoot, "scripts", name));
  for (const path of paths) assert.equal(existsSync(path), true, path);
  const script = `${driverPrefix()}
$failed=@()
foreach($file in @(${paths.map(psQuote).join(",")})){
  $tokens=$null
  $errors=$null
  [void][System.Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
  if($errors.Count -gt 0){ $failed += @([ordered]@{ file=[IO.Path]::GetFileName($file); messages=@($errors | ForEach-Object { $_.Message }) }) }
}
Write-Output ('RESULT:' + (ConvertTo-Json @{ failed=$failed } -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    failed: { file: string; messages: string[] }[];
  };
  assert.deepEqual(output.failed, []);
});

test("rehearsal never stops or adopts a pre-existing not-yet-listening process and refuses foreign paths", () => {
  const memurai = "C:\\__mm_live_root__\\.tools\\redis\\Memurai\\memurai.exe";
  const [loading, foreignPath] = runScenarios([
    {
      name: "redis",
      port: 26379,
      rehearsal: true,
      expectedPath: memurai,
      requiredTokens: ["local.conf"],
      commandLine: `${memurai} local.conf`,
      initialProcesses: [
        {
          id: 500,
          path: memurai,
          commandLine: `${memurai} local.conf`,
          startIdentity: "2026-01-01T00:00:00.0000000Z",
        },
      ],
      initialListeners: [],
      initialPidText: "500\n2026-01-01T00:00:00.0000000Z",
      attempts: 3,
      delay: 10,
    },
    {
      name: "redis",
      port: 26379,
      rehearsal: true,
      pidFile: "C:\\__mm_other_rehearsal_root__\\service.pid",
      expectedPath: memurai,
      requiredTokens: ["local.conf"],
      commandLine: `${memurai} local.conf`,
      initialProcesses: [],
      initialListeners: [],
      attempts: 3,
      delay: 10,
    },
  ]);
  assert.equal(loading.ok, true, loading.error ?? "");
  assert.equal(loading.result?.Status, "Started");
  assert.equal(loading.actions.some((a) => a.startsWith("stop:")), false);
  assert.ok(loading.processes.some((p) => p.id === 500));
  assert.equal(loading.pidFile.value, 9001);

  assert.equal(foreignPath.ok, false);
  assert.match(foreignPath.error ?? "", /resolves outside rehearsal root/i);
  assert.deepEqual(foreignPath.actions, []);
});

test("live mode preserves a not-yet-listening process during its startup grace period", () => {
  const recent = new Date().toISOString();
  const scenario = runScenario({
    initialProcesses: [
      {
        id: 100,
        path: executable,
        commandLine: defaultScenario().commandLine,
        startIdentity: recent,
      },
    ],
    initialPidText: `100\n${recent}`,
    attempts: 3,
    delay: 10,
  });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /startup grace period/i);
  assert.equal(scenario.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(scenario.pidFile.value, 100);
  assert.ok(scenario.processes.some((p) => p.id === 100));
});

test("live mode preserves a young unhealthy listener process during its startup grace period", () => {
  const recent = new Date().toISOString();
  const scenario = runScenario({
    initialProcesses: [
      {
        id: 100,
        path: executable,
        commandLine: defaultScenario().commandLine,
        startIdentity: recent,
      },
    ],
    initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
    initialPidText: `100\n${recent}`,
    probeFailures: 3,
    attempts: 3,
    delay: 10,
  });
  assert.equal(scenario.ok, false);
  assert.match(scenario.error ?? "", /startup grace period/i);
  assert.equal(scenario.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(scenario.pidFile.value, 100);
  assert.ok(scenario.processes.some((p) => p.id === 100));
});

test("missing or unparseable start time is not owned and a refused stop keeps the PID file", () => {
  const unparseable = runScenario({
    initialProcesses: [
      {
        id: 100,
        path: executable,
        commandLine: defaultScenario().commandLine,
        startIdentity: "not-a-time",
      },
    ],
    initialPidText: "100\nnot-a-time",
    attempts: 3,
    delay: 10,
  });
  assert.equal(unparseable.ok, false);
  assert.match(unparseable.error ?? "", /start time is missing or unparseable/i);
  assert.equal(unparseable.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(unparseable.pidFile.value, 100);

  const script = `${driverPrefix()}
${inMemoryPidPrefix()}
$pidPath=${psQuote(syntheticPidFile)}
$global:__mmPidStore[$pidPath]='707'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'
$state=@{ current=[pscustomobject]@{ Id=707; Path='C:/synthetic/worker.exe'; CommandLine='C:/synthetic/worker.exe --unit' }; stops=0 }
$adapters=@{
  GetProcess={ param($id) if([int]$id -eq 707){ return $state.current }; return $null }.GetNewClosure()
  GetProcessStartIdentity={ param($id) return '2026-01-02T00:00:00.0000000Z' }.GetNewClosure()
  StopProcess={ param($id) $state.stops++ }.GetNewClosure()
  Sleep={ param($ms) }.GetNewClosure()
}
$result=Stop-RecoveryService -ProcessId 707 -PidFile $pidPath -ExpectedPath 'C:/synthetic/worker.exe' -RequiredTokens @('--unit') -Adapters $adapters -WaitAttempts 1 -WaitDelayMilliseconds 0
$out=[ordered]@{
  gone=[bool]$result.Gone
  preserved=[bool]$result.Preserved
  stops=[int]$state.stops
  pidStillRecorded=$global:__mmPidStore.ContainsKey($pidPath)
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    gone: boolean;
    preserved: boolean;
    stops: number;
    pidStillRecorded: boolean;
  };
  assert.deepEqual(output, {
    gone: false,
    preserved: true,
    stops: 0,
    pidStillRecorded: true,
  });
});

test("owned hung service holding its port is recovered after repeated failed health checks", () => {
  const [owned, unowned] = runScenarios([
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
      initialPidText: "100\n2026-01-01T00:00:00.0000000Z",
      probeFailures: 3,
      attempts: 3,
      delay: 10,
    },
    {
      initialProcesses: [{ id: 100, path: executable, commandLine: defaultScenario().commandLine }],
      initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 100 }],
      initialPidText: "55",
      probeFailures: 3,
      attempts: 3,
      delay: 10,
    },
  ]);
  assert.equal(owned.ok, true, owned.error ?? "");
  assert.equal(owned.result?.Status, "Recovered");
  assert.ok(owned.actions.includes("stop:100"));
  assert.ok(owned.actions.includes("start:9001"));
  assert.equal(owned.pidFile.value, 9001);

  assert.equal(unowned.ok, false);
  assert.match(unowned.error ?? "", /not owned by this root's PID record/i);
  assert.equal(unowned.actions.some((a) => a.startsWith("stop:")), false);
  assert.equal(unowned.pidFile.value, 55);
});
