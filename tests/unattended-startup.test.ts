import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const recoveryPath = resolve(projectRoot, "scripts/service-recovery.ps1");
const unattendedPath = resolve(projectRoot, "scripts/unattended-startup.ps1");
const relayPath = resolve(projectRoot, "scripts/komga-relay.ps1");
const startPath = resolve(projectRoot, "scripts/start.ps1");

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findPowerShell(): string {
  const candidates = [
    process.env.UNATTENDED_STARTUP_SHELL,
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
  throw new Error("PowerShell is required for unattended startup tests");
}

const shell = findPowerShell();

function runPowerShell(script: string): string {
  const args = ["-NoProfile", "-NonInteractive"];
  if (process.platform === "win32") args.push("-ExecutionPolicy", "Bypass");
  args.push(
    "-Command",
    "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))",
  );
  const result = spawnSync(shell, args, { encoding: "utf8", input: script, timeout: 45000 });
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
    `. ${psQuote(recoveryPath)}`,
    `. ${psQuote(unattendedPath)}`,
    `. ${psQuote(relayPath)}`,
  ].join("\n");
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

interface TaskDefinition {
  TaskName: string;
  UserId: string;
  Executable: string;
  Arguments: string;
  WorkingDirectory: string;
  ScriptPath: string;
  IncludeKomgaRelay: boolean;
  WaitForVolumeSeconds: number;
  StartupAttempts: number;
  RetryDelaySeconds: number;
  Trigger: string;
  RunLevel: string;
  MultipleInstances: string;
  Description: string;
}

test("opt-in task definition captures bounded settings and relay consent only when explicit", () => {
  const script = `${driverPrefix()}
$root='C:\\__mm_unattended_memory__\\repo'
$pwshPath='C:\\__mm_unattended_memory__\\pwsh.exe'
$base=Get-UnattendedStartupDefinition -RepositoryRoot $root -TaskName 'MediaManager.Test' -UserId 'TEST\\owner' -PowerShellPath $pwshPath
$relay=Get-UnattendedStartupDefinition -RepositoryRoot $root -TaskName 'MediaManager.Test' -UserId 'TEST\\owner' -PowerShellPath $pwshPath -IncludeKomgaRelay -WaitForVolumeSeconds 45 -StartupAttempts 3 -RetryDelaySeconds 9
$errors=@()
$invalidCases=@(
  @{WaitForVolumeSeconds=-1},
  @{WaitForVolumeSeconds=86401},
  @{StartupAttempts=0},
  @{StartupAttempts=11},
  @{RetryDelaySeconds=-1},
  @{RetryDelaySeconds=3601}
)
foreach($case in $invalidCases){
  try{
    $null=Get-UnattendedStartupDefinition -RepositoryRoot $root -UserId 'TEST\\owner' -PowerShellPath $pwshPath @case
    $errors+='none'
  }catch{ $errors+=[string]$_.Exception.Message }
}
$found=Resolve-UnattendedPowerShellPath -RepositoryRoot $root -Adapters @{
  Exists={ param($path) return $false }.GetNewClosure()
  FindPowerShell={ param() return [pscustomobject]@{Source='C:\\found\\pwsh.exe'} }.GetNewClosure()
}
$bundled=Resolve-UnattendedPowerShellPath -RepositoryRoot $root -Adapters @{
  Exists={ param($path) return $true }.GetNewClosure()
}
$missingError=$null
try{
  $null=Resolve-UnattendedPowerShellPath -RepositoryRoot $root -Adapters @{
    Exists={ param($path) return $false }.GetNewClosure()
    FindPowerShell={ param() return $null }.GetNewClosure()
  }
}catch{ $missingError=[string]$_.Exception.Message }
$out=[ordered]@{
  base=$base
  relay=$relay
  errors=@($errors)
  found=$found
  bundled=$bundled
  missingError=$missingError
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    base: TaskDefinition;
    relay: TaskDefinition;
    errors: string[];
    found: string;
    bundled: string;
    missingError: string | null;
  };
  assert.equal(output.base.TaskName, "MediaManager.Test");
  assert.equal(output.base.UserId, "TEST\\owner");
  assert.equal(output.base.Executable, "C:\\__mm_unattended_memory__\\pwsh.exe");
  assert.equal(output.base.WorkingDirectory, "C:\\__mm_unattended_memory__\\repo");
  assert.equal(
    output.base.ScriptPath,
    "C:\\__mm_unattended_memory__\\repo\\scripts\\unattended-startup.ps1",
  );
  assert.equal(output.base.IncludeKomgaRelay, false);
  assert.equal(output.base.Trigger, "AtLogOn");
  assert.equal(output.base.RunLevel, "Limited");
  assert.equal(output.base.MultipleInstances, "IgnoreNew");
  assert.ok(output.base.Arguments.includes("-NoLogo -NoProfile -NonInteractive"));
  assert.ok(output.base.Arguments.includes("-ExecutionPolicy Bypass -File "));
  assert.ok(output.base.Arguments.includes(output.base.ScriptPath));
  assert.ok(output.base.Arguments.includes("-Run -WaitForVolumeSeconds 180"));
  assert.ok(output.base.Arguments.includes("-StartupAttempts 2 -RetryDelaySeconds 20"));
  assert.equal(output.base.Arguments.includes("-IncludeKomgaRelay"), false);

  assert.equal(output.relay.IncludeKomgaRelay, true);
  assert.ok(output.relay.Arguments.includes("-WaitForVolumeSeconds 45"));
  assert.ok(output.relay.Arguments.includes("-StartupAttempts 3 -RetryDelaySeconds 9"));
  assert.ok(output.relay.Arguments.endsWith("-IncludeKomgaRelay"));
  assert.equal(output.errors.length, 6);
  for (const error of output.errors) assert.match(error, /must be between/);
  assert.equal(output.found, "C:\\found\\pwsh.exe");
  assert.equal(output.bundled, "C:\\__mm_unattended_memory__\\repo\\.tools\\pwsh\\pwsh.exe");
  assert.match(output.missingError ?? "", /PowerShell 7 \(pwsh\.exe\) was not found/);
});

interface RegisterResult {
  ok: boolean;
  status: string | null;
  error: string | null;
  calls: number;
  count: number;
}

test("task registration is idempotent and preserves foreign tasks", () => {
  const script = `${driverPrefix()}
$root='C:\\__mm_unattended_memory__\\repo'
$state=@{ tasks=@{}; registerCalls=0; unregisterCalls=0 }
$adapters=@{
  GetTask={ param($name) if($state.tasks.ContainsKey($name)){ return [pscustomobject]$state.tasks[$name] }; return $null }.GetNewClosure()
  RegisterTask={
    param($definition)
    $state.registerCalls++
    $state.tasks[$definition.TaskName]=[pscustomobject]@{TaskName=$definition.TaskName;Execute=$definition.Executable;Arguments=$definition.Arguments;WorkingDirectory=$definition.WorkingDirectory;UserId=$definition.UserId;State='Ready'}
  }.GetNewClosure()
  UnregisterTask={ param($name) $state.unregisterCalls++; [void]$state.tasks.Remove($name) }.GetNewClosure()
}
function Invoke-Register {
  param([switch]$Relay)
  try{
    $r=Register-UnattendedStartupTask -RepositoryRoot $root -UserId 'TEST\\owner' -PowerShellPath 'C:\\__mm_unattended_memory__\\pwsh.exe' -IncludeKomgaRelay:$Relay -Adapters $adapters
    return [ordered]@{ ok=$true; status=$r.Status; error=$null; calls=[int]$state.registerCalls; count=@($state.tasks.Keys).Count }
  }catch{
    return [ordered]@{ ok=$false; status=$null; error=[string]$_.Exception.Message; calls=[int]$state.registerCalls; count=@($state.tasks.Keys).Count }
  }
}
$first=Invoke-Register
$second=Invoke-Register
$relayFirst=Invoke-Register -Relay
$relaySecond=Invoke-Register -Relay
$registryArguments=[string]$state.tasks['MediaManager.UnattendedStartup'].Arguments
$taskStatus=Get-UnattendedStartupStatus -RepositoryRoot $root -Adapters $adapters
$state.tasks['MediaManager.UnattendedStartup']=[pscustomobject]@{
  TaskName='MediaManager.UnattendedStartup'
  Execute='C:\\Windows\\System32\\cmd.exe'
  Arguments='/c echo other'
  WorkingDirectory='C:\\other'
  UserId='TEST\\owner'
  State='Ready'
}
$state.registerCalls=0
$foreignRegister=Invoke-Register
$foreignUnregister=$null
try{
  $null=Unregister-UnattendedStartupTask -RepositoryRoot $root -Adapters $adapters
  $foreignUnregister=[ordered]@{ ok=$true; error=$null; calls=[int]$state.unregisterCalls }
}catch{
  $foreignUnregister=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; calls=[int]$state.unregisterCalls }
}
$foreignArguments=[string]$state.tasks['MediaManager.UnattendedStartup'].Arguments
$state.tasks=@{}
$absentUnregister=Unregister-UnattendedStartupTask -RepositoryRoot $root -Adapters $adapters
$state.registerCalls=0
$state.unregisterCalls=0
$null=Invoke-Register
$removed=Unregister-UnattendedStartupTask -RepositoryRoot $root -Adapters $adapters
$absentAgain=Unregister-UnattendedStartupTask -RepositoryRoot $root -Adapters $adapters
$out=[ordered]@{
  first=$first
  second=$second
  relayFirst=$relayFirst
  relaySecond=$relaySecond
  registryArguments=$registryArguments
  status=[ordered]@{ exists=$taskStatus.Exists; owned=$taskStatus.Owned; userId=$taskStatus.UserId; arguments=$taskStatus.Arguments }
  foreignRegister=$foreignRegister
  foreignUnregister=$foreignUnregister
  foreignArguments=$foreignArguments
  absentUnregister=[ordered]@{ status=$absentUnregister.Status; removed=$absentUnregister.Removed }
  removed=[ordered]@{ status=$removed.Status; removed=$removed.Removed }
  absentAgain=[ordered]@{ status=$absentAgain.Status; removed=$absentAgain.Removed }
  unregisterCalls=[int]$state.unregisterCalls
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    first: RegisterResult;
    second: RegisterResult;
    relayFirst: RegisterResult;
    relaySecond: RegisterResult;
    registryArguments: string;
    status: { exists: boolean; owned: boolean; userId: string; arguments: string };
    foreignRegister: RegisterResult;
    foreignUnregister: { ok: boolean; error: string | null; calls: number };
    foreignArguments: string;
    absentUnregister: { status: string; removed: boolean };
    removed: { status: string; removed: boolean };
    absentAgain: { status: string; removed: boolean };
    unregisterCalls: number;
  };
  assert.deepEqual(output.first, {
    ok: true,
    status: "Installed",
    error: null,
    calls: 1,
    count: 1,
  });
  assert.deepEqual(output.second, {
    ok: true,
    status: "Unchanged",
    error: null,
    calls: 1,
    count: 1,
  });
  assert.deepEqual(output.relayFirst, {
    ok: true,
    status: "Updated",
    error: null,
    calls: 2,
    count: 1,
  });
  assert.deepEqual(output.relaySecond, {
    ok: true,
    status: "Unchanged",
    error: null,
    calls: 2,
    count: 1,
  });
  assert.ok(output.registryArguments.includes("-IncludeKomgaRelay"));
  assert.equal(output.status.exists, true);
  assert.equal(output.status.owned, true);
  assert.equal(output.status.userId, "TEST\\owner");
  assert.equal(output.status.arguments, output.registryArguments);
  assert.equal(output.foreignRegister.ok, false);
  assert.equal(output.foreignRegister.calls, 0);
  assert.equal(output.foreignRegister.count, 1);
  assert.match(output.foreignRegister.error ?? "", /not owned by this repository/);
  assert.equal(output.foreignUnregister.ok, false);
  assert.equal(output.foreignUnregister.calls, 0);
  assert.match(output.foreignUnregister.error ?? "", /not owned by this repository/);
  assert.equal(output.foreignArguments, "/c echo other");
  assert.deepEqual(output.absentUnregister, { status: "Absent", removed: false });
  assert.deepEqual(output.removed, { status: "Removed", removed: true });
  assert.deepEqual(output.absentAgain, { status: "Absent", removed: false });
  assert.equal(output.unregisterCalls, 1);
});

interface RunCaseResult {
  ok: boolean;
  status: string | null;
  attempts: number | null;
  volumeAttempts: number | null;
  relay: boolean | null;
  error: string | null;
  log: string[];
  sleeps: number[];
  verifyCalls: number;
  startCalls: number;
  order: string[];
  options: Record<string, unknown>[];
  lockEntries: number;
  lockExits: number;
}

test("unattended startup verifies the drive before writes and retries idempotently within bounds", () => {
  const script = `${driverPrefix()}
$root='C:\\__mm_unattended_memory__\\repo'
$state=@{}
$adapters=@{
  EnterLock={
    param($name)
    if($state.lockBusy){ return $null }
    $state.lockEntries++
    return [pscustomobject]@{Name=[string]$name}
  }.GetNewClosure()
  ExitLock={ param($mutex) $state.lockExits++ }.GetNewClosure()
  TestPeriodicSupervisionTask={ return $false }.GetNewClosure()
  Log={ param($message) [void]$state.log.Add([string]$message) }.GetNewClosure()
  Sleep={ param($ms) [void]$state.sleeps.Add([int]$ms) }.GetNewClosure()
  VerifyVolume={
    param($rootPath)
    $state.verifyCalls++
    [void]$state.order.Add('volume')
    if($state.verifyNever -or $state.verifyCalls -le $state.verifyFailures){ throw 'Storage drive D: unavailable' }
    return $true
  }.GetNewClosure()
  StartServices={
    param($rootPath,$options)
    $state.startCalls++
    [void]$state.order.Add('start')
    $copy=@{}
    foreach($key in $options.Keys){ $copy[$key]=$options[$key] }
    [void]$state.options.Add($copy)
    if($state.startAlways -or $state.startCalls -le $state.startFailures){ throw 'Komga unavailable' }
    return $true
  }.GetNewClosure()
}
function Set-Case {
  param([int]$verifyFailures=0,[bool]$verifyNever=$false,[int]$startFailures=0,[bool]$startAlways=$false,[bool]$lockBusy=$false)
  $state.log=New-Object System.Collections.ArrayList
  $state.sleeps=New-Object System.Collections.ArrayList
  $state.options=New-Object System.Collections.ArrayList
  $state.order=New-Object System.Collections.ArrayList
  $state.verifyCalls=0
  $state.startCalls=0
  $state.lockEntries=0
  $state.lockExits=0
  $state.verifyFailures=$verifyFailures
  $state.verifyNever=$verifyNever
  $state.startFailures=$startFailures
  $state.startAlways=$startAlways
  $state.lockBusy=$lockBusy
}
function Invoke-Case {
  param([int]$waitSeconds,[int]$attempts,[int]$delaySeconds,[switch]$Relay)
  try{
    $r=Invoke-UnattendedStartup -RepositoryRoot $root -WaitForVolumeSeconds $waitSeconds -StartupAttempts $attempts -RetryDelaySeconds $delaySeconds -IncludeKomgaRelay:$Relay -Adapters $adapters
    return [ordered]@{
      ok=$true
      status=$r.Status
      attempts=$r.Attempts
      volumeAttempts=$r.VolumeAttempts
      relay=[bool]$r.IncludeKomgaRelay
      error=$null
      log=@($state.log)
      sleeps=@($state.sleeps | ForEach-Object { [int]$_ })
      verifyCalls=[int]$state.verifyCalls
      startCalls=[int]$state.startCalls
      order=@($state.order)
      options=@($state.options)
      lockEntries=[int]$state.lockEntries
      lockExits=[int]$state.lockExits
    }
  }catch{
    return [ordered]@{
      ok=$false
      status=$null
      attempts=$null
      volumeAttempts=$null
      relay=$null
      error=[string]$_.Exception.Message
      log=@($state.log)
      sleeps=@($state.sleeps | ForEach-Object { [int]$_ })
      verifyCalls=[int]$state.verifyCalls
      startCalls=[int]$state.startCalls
      order=@($state.order)
      options=@($state.options)
      lockEntries=[int]$state.lockEntries
      lockExits=[int]$state.lockExits
    }
  }
}
Set-Case -verifyFailures 2
$retryVolume=Invoke-Case -waitSeconds 10 -attempts 2 -delaySeconds 7
Set-Case -verifyNever $true
$noVolume=Invoke-Case -waitSeconds 10 -attempts 2 -delaySeconds 7
Set-Case -startAlways $true
$alwaysFail=Invoke-Case -waitSeconds 0 -attempts 3 -delaySeconds 7
Set-Case -startFailures 1
$retryStart=Invoke-Case -waitSeconds 0 -attempts 2 -delaySeconds 0
Set-Case
$defaultStart=Invoke-Case -waitSeconds 0 -attempts 1 -delaySeconds 0
Set-Case
$relayStart=Invoke-Case -waitSeconds 0 -attempts 1 -delaySeconds 0 -Relay
Set-Case -lockBusy $true
$busy=Invoke-Case -waitSeconds 0 -attempts 1 -delaySeconds 0
$out=[ordered]@{
  retryVolume=$retryVolume
  noVolume=$noVolume
  alwaysFail=$alwaysFail
  retryStart=$retryStart
  defaultStart=$defaultStart
  relayStart=$relayStart
  busy=$busy
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const output = JSON.parse(runPowerShell(script)) as Record<string, RunCaseResult>;
  const retryVolume = output.retryVolume;
  assert.equal(retryVolume.ok, true, retryVolume.error ?? "");
  assert.equal(retryVolume.status, "Ready");
  assert.equal(retryVolume.attempts, 1);
  assert.equal(retryVolume.volumeAttempts, 3);
  assert.equal(retryVolume.relay, false);
  assert.deepEqual(retryVolume.order, ["volume", "volume", "volume", "start"]);
  assert.deepEqual(retryVolume.sleeps, [5000, 5000]);
  assert.equal(retryVolume.verifyCalls, 3);
  assert.equal(retryVolume.startCalls, 1);
  assert.equal(retryVolume.lockEntries, 1);
  assert.equal(retryVolume.lockExits, 1);
  assert.equal(Object.hasOwn(retryVolume.options[0] ?? {}, "IncludeKomgaRelay"), false);
  assert.ok(retryVolume.log.some((line) => line.includes("Volume verified after 3 attempt(s)")));

  const noVolume = output.noVolume;
  assert.equal(noVolume.ok, false);
  assert.equal(
    noVolume.error,
    "Storage volume not verified after 10 seconds: Storage drive D: unavailable",
  );
  assert.deepEqual(noVolume.order, ["volume", "volume", "volume"]);
  assert.deepEqual(noVolume.sleeps, [5000, 5000]);
  assert.equal(noVolume.verifyCalls, 3);
  assert.equal(noVolume.startCalls, 0);
  assert.deepEqual(noVolume.log, []);
  assert.equal(noVolume.lockEntries, 1);
  assert.equal(noVolume.lockExits, 1);

  const alwaysFail = output.alwaysFail;
  assert.equal(alwaysFail.ok, false);
  assert.match(alwaysFail.error ?? "", /failed after 3 attempt\(s\): Komga unavailable/);
  assert.deepEqual(alwaysFail.order, ["volume", "start", "start", "start"]);
  assert.deepEqual(alwaysFail.sleeps, [7000, 7000]);
  assert.equal(alwaysFail.verifyCalls, 1);
  assert.equal(alwaysFail.startCalls, 3);
  assert.equal(alwaysFail.lockExits, 1);
  assert.ok(alwaysFail.log.some((line) => line.includes("Startup attempt 3 failed")));

  const retryStart = output.retryStart;
  assert.equal(retryStart.ok, true, retryStart.error ?? "");
  assert.equal(retryStart.status, "Ready");
  assert.equal(retryStart.attempts, 2);
  assert.equal(retryStart.volumeAttempts, 1);
  assert.deepEqual(retryStart.order, ["volume", "start", "start"]);
  assert.deepEqual(retryStart.sleeps, []);
  assert.equal(retryStart.startCalls, 2);
  assert.ok(retryStart.log.some((line) => line.includes("Startup attempt 1 failed")));
  assert.ok(retryStart.log.some((line) => line.includes("Startup succeeded on attempt 2")));

  const defaultStart = output.defaultStart;
  assert.equal(defaultStart.ok, true, defaultStart.error ?? "");
  assert.equal(defaultStart.relay, false);
  assert.equal(Object.hasOwn(defaultStart.options[0] ?? {}, "IncludeKomgaRelay"), false);

  const relayStart = output.relayStart;
  assert.equal(relayStart.ok, true, relayStart.error ?? "");
  assert.equal(relayStart.relay, true);
  assert.equal(relayStart.options[0]?.IncludeKomgaRelay, true);

  const busy = output.busy;
  assert.equal(busy.ok, false);
  assert.match(busy.error ?? "", /already in progress/);
  assert.equal(busy.verifyCalls, 0);
  assert.equal(busy.startCalls, 0);
  assert.deepEqual(busy.order, []);
  assert.equal(busy.lockEntries, 0);
  assert.equal(busy.lockExits, 0);
});

test("managed Komga relay filters only loopback target listeners and protects foreign owners", () => {
  const script = `${driverPrefix()}
${inMemoryPidPrefix()}
$root='C:\\__mm_relay_memory__\\repo'
$resolvedNode='C:\\__mm_relay_memory__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$resolvedScript='C:\\__mm_relay_memory__\\repo\\scripts\\komga-relay.mjs'
$relayCommand='"'+$resolvedNode+'" "'+$resolvedScript+'"'
$state=@{ processes=@(); listeners=@(); actions=(New-Object System.Collections.ArrayList); targetReady=$true }
function Get-MockProcess {
  param($id)
  foreach($p in @($state.processes)){
    if([int]$p.Id -eq [int]$id){
      return [pscustomobject]@{Id=[int]$p.Id;Path=[string]$p.Path;CommandLine=[string]$p.CommandLine}
    }
  }
  return $null
}
$adapters=@{
  Exists={ param($path) return $true }.GetNewClosure()
  ResolvePath={ param($path) if([string]$path -like '*komga-relay.mjs'){ return $resolvedScript }; return $resolvedNode }.GetNewClosure()
  VerifyVolume={ param($rootPath) $state.verifyCalls=[int]$state.verifyCalls+1 }.GetNewClosure()
  TestTarget={ param() return [bool]$state.targetReady }.GetNewClosure()
  EnsureRuntime={ param($directory) $state.runtimeChecks=[int]$state.runtimeChecks+1 }.GetNewClosure()
  GetListeners={ param($port) return @($state.listeners) }.GetNewClosure()
  GetProcess={ param($id) return (Get-MockProcess $id) }.GetNewClosure()
  GetProcessStartIdentity={ param($id) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
  FindProcesses={ param($path) return @($state.processes) }.GetNewClosure()
  StopProcess={
    param($id)
    [void]$state.actions.Add('stop:'+[int]$id)
    $kept=@()
    foreach($p in @($state.processes)){ if([int]$p.Id -ne [int]$id){ $kept+=$p } }
    $state.processes=$kept
    $keptListeners=@()
    foreach($listener in @($state.listeners)){ if([int]$listener.OwningProcess -ne [int]$id){ $keptListeners+=$listener } }
    $state.listeners=$keptListeners
  }.GetNewClosure()
  Sleep={ param($ms) [void]$state.actions.Add('sleep:'+[int]$ms) }.GetNewClosure()
}
function Reset-State {
  $state.processes=@()
  $state.listeners=@()
  $state.actions=New-Object System.Collections.ArrayList
  $state.targetReady=$true
  $global:__mmPidStore=@{}
}
$results=[ordered]@{}
$filterListeners=@(
  [pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=25601;OwningProcess=100},
  [pscustomobject]@{LocalAddress='::1';LocalPort=25601;OwningProcess=100},
  [pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=300},
  [pscustomobject]@{LocalAddress='0.0.0.0';LocalPort=25601;OwningProcess=200}
)
$filterAdapters=New-KomgaRelayListenerAdapters -GetAllListeners ({ param($port) return $filterListeners }).GetNewClosure()
$filtered=@(& $filterAdapters['GetListeners'] 25601)
$results.filtered=@($filtered | ForEach-Object { ([string]$_.LocalAddress)+'@'+[int]$_.OwningProcess })

Reset-State
$state.processes=@(
  [pscustomobject]@{Id=100;Path='C:\\java\\bin\\java.exe';CommandLine='java -jar komga.jar --server.port=25601'},
  [pscustomobject]@{Id=300;Path=$resolvedNode;CommandLine=$relayCommand}
)
$state.listeners=@(
  [pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=25601;OwningProcess=100},
  [pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=300}
)
$relayPidPath=Join-Path (Join-Path $root '.runtime') 'komga-relay.pid'
$global:__mmPidStore[[string]$relayPidPath]='300'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'
$started=Start-KomgaRelay -RepositoryRoot $root -Adapters $adapters
$pidInfo=Read-RecoveryPidFile -Path $relayPidPath
$results.adopt=[ordered]@{
  status=$started.Status
  pid=[int]$started.ProcessId
  repaired=[bool]$started.PidRepaired
  pidFile=$pidInfo.Value
  actions=@($state.actions)
}

Reset-State
$state.processes=@(
  [pscustomobject]@{Id=300;Path=$resolvedNode;CommandLine=$relayCommand},
  [pscustomobject]@{Id=200;Path='C:\\other\\foreign.exe';CommandLine='foreign'}
)
$state.listeners=@(
  [pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=300},
  [pscustomobject]@{LocalAddress='0.0.0.0';LocalPort=25601;OwningProcess=200}
)
try{
  $null=Start-KomgaRelay -RepositoryRoot $root -Adapters $adapters
  $results.exposed=[ordered]@{ ok=$true; error=$null; actions=@($state.actions) }
}catch{
  $results.exposed=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; actions=@($state.actions) }
}

Reset-State
$state.targetReady=$false
try{
  $null=Start-KomgaRelay -RepositoryRoot $root -Adapters $adapters
  $results.target=[ordered]@{ ok=$true; error=$null; actions=@($state.actions) }
}catch{
  $results.target=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; actions=@($state.actions) }
}

Reset-State
$state.processes=@([pscustomobject]@{Id=200;Path='C:\\other\\foreign.exe';CommandLine='foreign'})
$state.listeners=@([pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=200})
try{
  $null=Stop-KomgaRelay -RepositoryRoot $root -Adapters $adapters
  $results.stopForeign=[ordered]@{ ok=$true; error=$null; processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
}catch{
  $results.stopForeign=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
}

Reset-State
$state.processes=@([pscustomobject]@{Id=300;Path=$resolvedNode;CommandLine=$relayCommand})
$state.listeners=@([pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=300})
$global:__mmPidStore[[string]$relayPidPath]='300'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'
$stopped=Stop-KomgaRelay -RepositoryRoot $root -Adapters $adapters
$results.stopVerified=[ordered]@{
  status=$stopped.Status
  stopped=[bool]$stopped.Stopped
  pid=[int]$stopped.ProcessId
  remaining=@($state.processes).Count
  listeners=@($state.listeners).Count
  actions=@($state.actions)
}

Reset-State
$idle=Stop-KomgaRelay -RepositoryRoot $root -Adapters $adapters
$results.idle=[ordered]@{ status=$idle.Status; stopped=[bool]$idle.Stopped }
Write-Output ('RESULT:' + (ConvertTo-Json $results -Compress -Depth 10))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    filtered: string[];
    adopt: {
      status: string;
      pid: number;
      repaired: boolean;
      pidFile: number | null;
      actions: string[];
    };
    exposed: { ok: boolean; error: string | null; actions: string[] };
    target: { ok: boolean; error: string | null; actions: string[] };
    stopForeign: { ok: boolean; error: string | null; processes: number[] };
    stopVerified: {
      status: string;
      stopped: boolean;
      pid: number;
      remaining: number;
      listeners: number;
      actions: string[];
    };
    idle: { status: string; stopped: boolean };
  };
  assert.deepEqual(output.filtered, ["192.168.1.108@300", "0.0.0.0@200"]);
  assert.equal(output.adopt.status, "Adopted");
  assert.equal(output.adopt.pid, 300);
  assert.equal(output.adopt.repaired, false);
  assert.equal(output.adopt.pidFile, 300);
  assert.deepEqual(output.adopt.actions, []);
  assert.equal(output.exposed.ok, false);
  assert.match(output.exposed.error ?? "", /not loopback/i);
  assert.deepEqual(output.exposed.actions, []);
  assert.equal(output.target.ok, false);
  assert.match(output.target.error ?? "", /Komga loopback target .* is not ready/);
  assert.deepEqual(output.target.actions, []);
  assert.equal(output.stopForeign.ok, false);
  assert.match(output.stopForeign.error ?? "", /owned by another process/);
  assert.deepEqual(output.stopForeign.processes, [200]);
  assert.equal(output.stopVerified.status, "Stopped");
  assert.equal(output.stopVerified.stopped, true);
  assert.equal(output.stopVerified.pid, 300);
  assert.equal(output.stopVerified.remaining, 0);
  assert.equal(output.stopVerified.listeners, 0);
  assert.deepEqual(output.stopVerified.actions, ["stop:300"]);
  assert.deepEqual(output.idle, { status: "NotRunning", stopped: false });
});

test("unattended task ownership rejects spoofed actions and accepts sibling snapshot scripts", () => {
  const script = `${driverPrefix()}
$root='C:\\__mm_unattended_memory__\\repo'
$scriptPath=Join-Path (Join-Path $root 'scripts') 'unattended-startup.ps1'
$good=[pscustomobject]@{ Execute='C:\\tools\\pwsh.exe'; Arguments='-NoLogo -File "'+$scriptPath+'" -Run'; WorkingDirectory=$root }
$spoof=[pscustomobject]@{ Execute='C:\\Windows\\System32\\cmd.exe'; Arguments='/c echo "'+$scriptPath+'"'; WorkingDirectory=$root }
$command=[pscustomobject]@{ Execute='C:\\tools\\pwsh.exe'; Arguments='-Command "'+$scriptPath+'"'; WorkingDirectory=$root }
$snapshotRoot=Join-Path $root '.data\\deploy-old'
$snapshotScript=Join-Path (Join-Path $snapshotRoot 'scripts') 'unattended-startup.ps1'
$snapshot=[pscustomobject]@{ Execute='C:\\tools\\pwsh.exe'; Arguments='-NoLogo -File "'+$snapshotScript+'" -Run'; WorkingDirectory=$snapshotRoot }
$out=[ordered]@{
  good=(Test-UnattendedStartupTaskOwned -Existing $good -RepositoryRoot $root)
  spoof=(Test-UnattendedStartupTaskOwned -Existing $spoof -RepositoryRoot $root)
  command=(Test-UnattendedStartupTaskOwned -Existing $command -RepositoryRoot $root)
  snapshot=(Test-UnattendedStartupTaskOwned -Existing $snapshot -RepositoryRoot $snapshotRoot)
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
  const output = JSON.parse(runPowerShell(script)) as Record<string, boolean>;
  assert.equal(output.good, true);
  assert.equal(output.spoof, false);
  assert.equal(output.command, false);
  assert.equal(output.snapshot, true);
});

test("start.ps1 verifies the volume first, serializes startup and gates the LAN relay", () => {
  const start = readFileSync(startPath, "utf8");
  assert.match(start, /\[switch\]\$IncludeKomgaRelay/);
  assert.match(start, /\[int\]\$WaitForVolumeSeconds=0/);
  assert.match(start, /Enter-RecoveryLock -Name 'startup'/);
  const volumeIndex = start.indexOf("volume.ps1");
  assert.ok(volumeIndex >= 0);
  for (const marker of [
    "pnpm.cmd build",
    "pnpm.cmd studies:build",
    "infra.ps1",
    "prowlarr.ps1",
    "main.js migrate",
    "komga.ps1",
    "jellyfin.ps1",
    "qbittorrent.ps1",
    "komga-relay.ps1",
    "main.js worker",
  ]) {
    const index = start.indexOf(marker);
    assert.ok(index > volumeIndex, `${marker} must appear after volume verification`);
  }
  assert.match(start, /if\(\$IncludeKomgaRelay\)\{&\s*"\$PSScriptRoot\\komga-relay\.ps1"\}/);
  assert.match(start, /Test-RecoveryWebChatConfigured/);
  assert.match(start, /Test-RecoveryWebChatSupported/);
  assert.match(start, /-Name 'web-chat'/);
  assert.match(start, /-Port 3220/);
  assert.match(start, /http:\/\/127\.0\.0\.1:3220\/healthz/);
  assert.match(start, /AllowedListenerAddresses @\('127\.0\.0\.1'\)/);
  assert.match(start, /Web chat did not start:/);
  assert.match(start, /Web chat not started: WEB_CHAT_ORIGIN is not configured\./);
  const unattended = readFileSync(unattendedPath, "utf8");
  assert.match(unattended, /Test-RecoveryWebChatConfigured/);
  assert.match(unattended, /webChatConfigured/);
  assert.match(unattended, /MultipleInstances IgnoreNew/);
  assert.match(unattended, /-AtLogOn -User \$definition\.UserId/);
  assert.match(unattended, /-RunLevel Limited/);
  assert.match(unattended, /RunLevel='Limited'/);
  assert.match(unattended, /-LogonType Interactive/);
  assert.match(
    unattended,
    /if\(\$IncludeKomgaRelay\.IsPresent\)\{\$arguments\+=' -IncludeKomgaRelay'\}/,
  );
  assert.match(
    unattended,
    /if\(\$IncludeKomgaRelay\.IsPresent\)\{\$options\['IncludeKomgaRelay'\]=\$true\}/,
  );
});
