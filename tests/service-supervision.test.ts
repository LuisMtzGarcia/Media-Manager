import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const recoveryPath = resolve(projectRoot, "scripts/service-recovery.ps1");
const supervisorPath = resolve(projectRoot, "scripts/service-supervisor.ps1");
const isWindows = process.platform === "win32";
const memoryRoot = isWindows
  ? "C:\\__mm_service_supervision_memory__\\repo"
  : "/__mm_service_supervision_memory__/repo";
const memoryNode = isWindows
  ? "C:\\__mm_service_supervision_memory__\\node.exe"
  : "/__mm_service_supervision_memory__/node.exe";
const apiArgs = "--env-file=.env dist/apps/manager/main.js api";
const workerArgs = "--env-file=.env dist/apps/manager/main.js worker";

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findPowerShell(): string {
  const candidates = [
    process.env.SERVICE_SUPERVISION_SHELL,
    process.env.SERVICE_RECOVERY_SHELL,
    "pwsh",
    "powershell.exe",
    isWindows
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
  throw new Error("PowerShell is required for service supervision tests");
}

const shell = findPowerShell();

function runPowerShell(script: string): string {
  const args = ["-NoProfile", "-NonInteractive"];
  if (isWindows) args.push("-ExecutionPolicy", "Bypass");
  args.push(
    "-Command",
    "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))",
  );
  const result = spawnSync(shell, args, { encoding: "utf8", input: script, timeout: 60000 });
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
    `. ${psQuote(supervisorPath)}`,
  ].join("\n");
}

function inMemoryPidPrefix(): string {
  return `$global:__mmPidStore=@{}
function Read-RecoveryPidFile {
  param([Parameter(Mandatory=$true)][string]$Path)
  if(-not $global:__mmPidStore.ContainsKey($Path)){
    return [pscustomobject]@{ Exists=$false; Valid=$false; Value=$null }
  }
  $processId=ConvertFrom-RecoveryPidText ([string]$global:__mmPidStore[$Path])
  if($null -eq $processId){
    return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null }
  }
  return [pscustomobject]@{ Exists=$true; Valid=$true; Value=[int]$processId }
}
function Write-RecoveryPidFile {
  param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
  $global:__mmPidStore[$Path]=([string]$ProcessId)+[Environment]::NewLine
}
function Remove-RecoveryPidFileIfMatch {
  param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
  $info=Read-RecoveryPidFile -Path $Path
  if($info.Exists -and $info.Valid -and $info.Value -eq $ProcessId){
    [void]$global:__mmPidStore.Remove($Path)
  }
}`;
}

function toArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

interface ProcessFixture {
  id: number;
  path: string;
  commandLine: string;
}

interface ListenerFixture {
  localAddress: string;
  owningProcess: number;
  localPort: number;
}

interface ScenarioFixture {
  root: string;
  nodePath: string;
  now: number;
  waitForVolumeSeconds: number;
  cooldownSeconds: number;
  maxCooldownSeconds: number;
  startupLockTimeoutMs: number;
  initialProcesses: ProcessFixture[];
  initialListeners: ListenerFixture[];
  initialApiPidText: string | null;
  initialWorkerPidText: string | null;
  initialStateRaw: string | null;
  pauseInitially: boolean;
  pauseAfterCalls: number;
  supervisorLockBusy: boolean;
  startupLockBusy: boolean;
  verifyFailures: number;
  apiProbeReady: boolean;
  apiStartMode: "listen" | "exit" | "neverListen";
  workerStartMode: "process" | "exit";
}

function defaultFixture(overrides: Partial<ScenarioFixture> = {}): ScenarioFixture {
  return {
    root: memoryRoot,
    nodePath: memoryNode,
    now: 1_000_000,
    waitForVolumeSeconds: 0,
    cooldownSeconds: 120,
    maxCooldownSeconds: 1800,
    startupLockTimeoutMs: 1000,
    initialProcesses: [],
    initialListeners: [],
    initialApiPidText: null,
    initialWorkerPidText: null,
    initialStateRaw: null,
    pauseInitially: false,
    pauseAfterCalls: 0,
    supervisorLockBusy: false,
    startupLockBusy: false,
    verifyFailures: 0,
    apiProbeReady: true,
    apiStartMode: "listen",
    workerStartMode: "process",
    ...overrides,
  };
}

function scenarioScript(fixture: ScenarioFixture, body: string): string {
  const payload = JSON.stringify(fixture);
  return `${driverPrefix()}
${inMemoryPidPrefix()}
$fixture = ConvertFrom-Json @'
${payload}
'@
$root=[string]$fixture.root
$nodePath=[string]$fixture.nodePath
$apiPidPath=Join-Path (Join-Path $root '.runtime') 'api.pid'
$workerPidPath=Join-Path (Join-Path $root '.runtime') 'worker.pid'
if($null -ne $fixture.initialApiPidText){ $global:__mmPidStore[$apiPidPath]=[string]$fixture.initialApiPidText }
if($null -ne $fixture.initialWorkerPidText){ $global:__mmPidStore[$workerPidPath]=[string]$fixture.initialWorkerPidText }
$state=@{
  processes=@()
  listeners=@()
  actions=(New-Object System.Collections.ArrayList)
  nextPid=9000
  verifyCalls=0
  verifyFailures=[int]$fixture.verifyFailures
  ensureRuntimeCalls=0
  pauseCalls=0
  paused=[bool]$fixture.pauseInitially
  pauseInitially=[bool]$fixture.pauseInitially
  pauseAfterCalls=[int]$fixture.pauseAfterCalls
  stateText=$fixture.initialStateRaw
  stateWrites=0
  now=[int64]$fixture.now
  log=(New-Object System.Collections.ArrayList)
  lockCalls=(New-Object System.Collections.ArrayList)
  lockHeld=@{}
  lockExits=0
  supervisorLockBusy=[bool]$fixture.supervisorLockBusy
  startupLockBusy=[bool]$fixture.startupLockBusy
  apiProbeReady=[bool]$fixture.apiProbeReady
  apiStartMode=[string]$fixture.apiStartMode
  workerStartMode=[string]$fixture.workerStartMode
  sleepCalls=0
}
foreach($p in @($fixture.initialProcesses)){
  if($null -ne $p){ $state.processes += @{ Id=[int]$p.id; Path=[string]$p.path; CommandLine=[string]$p.commandLine } }
}
foreach($l in @($fixture.initialListeners)){
  if($null -ne $l){ $state.listeners += @{ LocalAddress=[string]$l.localAddress; OwningProcess=[int]$l.owningProcess; LocalPort=[int]$l.localPort } }
}
$adapters=@{
  EnterLock=({ param($name,$timeout) [void]$state.lockCalls.Add([string]$name+':'+[int]$timeout); if([string]$name -eq 'ServiceSupervision' -and $state.supervisorLockBusy){ return $null }; if([string]$name -eq 'startup' -and $state.startupLockBusy){ return $null }; if($state.lockHeld.ContainsKey([string]$name) -and [bool]$state.lockHeld[[string]$name]){ return $null }; $state.lockHeld[[string]$name]=$true; return [pscustomobject]@{ Name=[string]$name } }).GetNewClosure()
  ExitLock=({ param($mutex) if($null -ne $mutex){ $state.lockHeld[[string]$mutex.Name]=$false }; $state.lockExits++ }).GetNewClosure()
  TestPause=({ param($path) $state.pauseCalls++; if($state.pauseInitially){ return $true }; if($state.pauseAfterCalls -gt 0 -and $state.pauseCalls -ge $state.pauseAfterCalls){ $state.paused=$true }; return [bool]$state.paused }).GetNewClosure()
  VerifyVolume=({ param($rootPath) $state.verifyCalls++; [void]$state.actions.Add('verify:volume'); if($state.verifyFailures -gt 0){ $state.verifyFailures--; throw 'Storage drive D: unavailable' }; return $true }).GetNewClosure()
  EnsureRuntime=({ param($directory) $state.ensureRuntimeCalls++ }).GetNewClosure()
  ResolveNodePath=({ param($rootPath) return $nodePath }).GetNewClosure()
  ReadState=({ param($path) return $state.stateText }).GetNewClosure()
  WriteState=({ param($path,$content) $state.stateWrites++; $state.stateText=[string]$content }).GetNewClosure()
  NowUnixSeconds=({ return [int64]$state.now }).GetNewClosure()
  Log=({ param($message) [void]$state.log.Add([string]$message) }).GetNewClosure()
  TestApi=({ param($url) return [bool]$state.apiProbeReady }).GetNewClosure()
  StartProcess=({ param($service)
    $state.nextPid++
    $newId=[int]$state.nextPid
    [void]$state.actions.Add('start:'+[string]$service.Name+':'+[string]$newId)
    if([string]$service.Name -eq 'api'){
      if($state.apiStartMode -eq 'exit'){ return [pscustomobject]@{ Id=$newId } }
      $state.processes += @{ Id=$newId; Path=$nodePath; CommandLine=($nodePath+' '+[string]$service.Arguments) }
      if($state.apiStartMode -eq 'listen'){
        $state.listeners += @{ LocalAddress='127.0.0.1'; OwningProcess=$newId; LocalPort=3210 }
        $state.apiProbeReady=$true
      }
      return [pscustomobject]@{ Id=$newId }
    }
    if($state.workerStartMode -eq 'exit'){ return [pscustomobject]@{ Id=$newId } }
    $state.processes += @{ Id=$newId; Path=$nodePath; CommandLine=($nodePath+' '+[string]$service.Arguments) }
    return [pscustomobject]@{ Id=$newId }
  }).GetNewClosure()
  GetListeners=({ param($port)
    $result=@()
    foreach($l in @($state.listeners)){
      if([int]$l.LocalPort -eq [int]$port){
        $result += [pscustomobject]@{ LocalAddress=[string]$l.LocalAddress; LocalPort=[int]$l.LocalPort; OwningProcess=[int]$l.OwningProcess }
      }
    }
    return $result
  }).GetNewClosure()
  GetProcess=({ param($processId)
    foreach($p in @($state.processes)){
      if([int]$p.Id -eq [int]$processId){ return [pscustomobject]@{ Id=[int]$p.Id; Path=[string]$p.Path; CommandLine=[string]$p.CommandLine } }
    }
    return $null
  }).GetNewClosure()
  FindProcesses=({ param($expectedPath)
    $result=@()
    foreach($p in @($state.processes)){ $result += [pscustomobject]@{ Id=[int]$p.Id; Path=[string]$p.Path; CommandLine=[string]$p.CommandLine } }
    return $result
  }).GetNewClosure()
  StopProcess=({ param($processId)
    [void]$state.actions.Add('stop:'+[int]$processId)
    $kept=@()
    foreach($p in @($state.processes)){ if([int]$p.Id -ne [int]$processId){ $kept += $p } }
    $state.processes=$kept
    $keptListeners=@()
    foreach($l in @($state.listeners)){ if([int]$l.OwningProcess -ne [int]$processId){ $keptListeners += $l } }
    $state.listeners=$keptListeners
  }).GetNewClosure()
  Sleep=({ param($ms) $state.sleepCalls++; [void]$state.actions.Add('sleep:'+[int]$ms) }).GetNewClosure()
}
${body}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 12))
`;
}

interface ServiceOutcome {
  name: string;
  status: string;
  processId: number | null;
  started: boolean;
  healthy: boolean;
  recovered: boolean;
  pidRepaired: boolean;
  attempts: number;
  error: string | null;
  cooldownUntilEpochSeconds: number | null;
}

interface ScenarioOutput {
  ok: boolean;
  error: string | null;
  status: string | null;
  paused: boolean | null;
  volumeAttempts: number | null;
  services: ServiceOutcome[];
  actions: string[];
  processes: { id: number; path: string; commandLine: string }[];
  listeners: { localAddress: string; localPort: number; owningProcess: number }[];
  pidFiles: Record<string, { exists: boolean; valid: boolean; value: number | null }>;
  stateWrites: number;
  stateRaw: string | null;
  log: string[];
  verifyCalls: number;
  ensureRuntimeCalls: number;
  pauseCalls: number;
  lockCalls: string[];
  lockExits: number;
  sleepCalls: number;
}

const cycleOutput = `
$outcome=[ordered]@{ ok=$false; error=$null; result=$null }
try{
  $result=Invoke-ServiceSupervision -RepositoryRoot $root -WaitForVolumeSeconds ([int]$fixture.waitForVolumeSeconds) -CooldownSeconds ([int]$fixture.cooldownSeconds) -MaxCooldownSeconds ([int]$fixture.maxCooldownSeconds) -StartupLockTimeoutMilliseconds ([int]$fixture.startupLockTimeoutMs) -Adapters $adapters
  $outcome.ok=$true
  $outcome.result=$result
}catch{
  $outcome.error=[string]$_.Exception.Message
}
$services=@()
if($null -ne $outcome.result){
  foreach($svc in @($outcome.result.Services)){
    $svcError=$null
    if($null -ne $svc.Error){ $svcError=[string]$svc.Error }
    $services += [ordered]@{
      name=[string]$svc.Name
      status=[string]$svc.Status
      processId=$svc.ProcessId
      started=[bool]$svc.Started
      healthy=[bool]$svc.Healthy
      recovered=[bool]$svc.Recovered
      pidRepaired=[bool]$svc.PidRepaired
      attempts=[int]$svc.Attempts
      error=$svcError
      cooldownUntilEpochSeconds=$svc.CooldownUntilEpochSeconds
    }
  }
}
$cycleStatus=$null
$paused=$null
$volumeAttempts=$null
if($null -ne $outcome.result){
  $cycleStatus=[string]$outcome.result.Status
  $paused=[bool]$outcome.result.Paused
  $volumeAttempts=[int]$outcome.result.VolumeAttempts
}
$processes=@()
foreach($p in @($state.processes)){ $processes += [ordered]@{ id=[int]$p.Id; path=[string]$p.Path; commandLine=[string]$p.CommandLine } }
$listeners=@()
foreach($l in @($state.listeners)){ $listeners += [ordered]@{ localAddress=[string]$l.LocalAddress; localPort=[int]$l.LocalPort; owningProcess=[int]$l.OwningProcess } }
$apiPid=Read-RecoveryPidFile -Path $apiPidPath
$workerPid=Read-RecoveryPidFile -Path $workerPidPath
$stateRaw=$null
if($null -ne $state.stateText){ $stateRaw=[string]$state.stateText }
$out=[ordered]@{
  ok=[bool]$outcome.ok
  error=$outcome.error
  status=$cycleStatus
  paused=$paused
  volumeAttempts=$volumeAttempts
  services=@($services)
  actions=@($state.actions)
  processes=@($processes)
  listeners=@($listeners)
  pidFiles=[ordered]@{
    api=[ordered]@{ exists=$apiPid.Exists; valid=$apiPid.Valid; value=$apiPid.Value }
    worker=[ordered]@{ exists=$workerPid.Exists; valid=$workerPid.Valid; value=$workerPid.Value }
  }
  stateWrites=[int]$state.stateWrites
  stateRaw=$stateRaw
  log=@($state.log)
  verifyCalls=[int]$state.verifyCalls
  ensureRuntimeCalls=[int]$state.ensureRuntimeCalls
  pauseCalls=[int]$state.pauseCalls
  lockCalls=@($state.lockCalls)
  lockExits=[int]$state.lockExits
  sleepCalls=[int]$state.sleepCalls
}`;

function runScenario(overrides: Partial<ScenarioFixture> = {}): ScenarioOutput {
  const fixture = defaultFixture(overrides);
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, cycleOutput))) as ScenarioOutput;
  raw.services = toArray(raw.services);
  raw.actions = toArray(raw.actions);
  raw.processes = toArray(raw.processes);
  raw.listeners = toArray(raw.listeners);
  raw.log = toArray(raw.log);
  raw.lockCalls = toArray(raw.lockCalls);
  return raw;
}

function apiProcess(
  id = 100,
  path = memoryNode,
  commandLine = `${memoryNode} ${apiArgs}`,
): ProcessFixture {
  return { id, path, commandLine };
}

function workerProcess(
  id = 200,
  path = memoryNode,
  commandLine = `${memoryNode} ${workerArgs}`,
): ProcessFixture {
  return { id, path, commandLine };
}

function serviceByName(output: ScenarioOutput, name: string): ServiceOutcome {
  const found = output.services.find((service) => service.name === name);
  assert.ok(found, `Missing service ${name} in ${JSON.stringify(output.services)}`);
  return found;
}

function actionsExceptVerify(output: ScenarioOutput): string[] {
  return output.actions.filter((action) => action !== "verify:volume" && !action.startsWith("sleep:"));
}

interface TaskDefinition {
  TaskName: string;
  UserId: string;
  Executable: string;
  Arguments: string;
  WorkingDirectory: string;
  ScriptPath: string;
  IntervalMinutes: number;
  WaitForVolumeSeconds: number;
  CooldownSeconds: number;
  MaxCooldownSeconds: number;
  StartupLockTimeoutMilliseconds: number;
  Trigger: string;
  RepetitionIntervalMinutes: number;
  RepetitionDurationDays: number;
  RunLevel: string;
  MultipleInstances: string;
  Description: string;
}

test("task definition, periodic trigger and explicit opt-in registration are idempotent and preserve other tasks", () => {
  const script = `${driverPrefix()}
$root=${psQuote(memoryRoot)}
$pwshPath=${psQuote(memoryNode.replace(/node\.exe$/, "pwsh.exe"))}
$base=Get-ServiceSupervisionTaskDefinition -RepositoryRoot $root -TaskName 'MediaManager.TestSupervision' -UserId 'TEST\\owner' -PowerShellPath $pwshPath
$changed=Get-ServiceSupervisionTaskDefinition -RepositoryRoot $root -TaskName 'MediaManager.TestSupervision' -UserId 'TEST\\owner' -PowerShellPath $pwshPath -IntervalMinutes 5 -WaitForVolumeSeconds 45 -CooldownSeconds 60 -MaxCooldownSeconds 300 -StartupLockTimeoutMilliseconds 250
$errors=@()
$invalidCases=@(
  @{IntervalMinutes=0},
  @{IntervalMinutes=1441},
  @{WaitForVolumeSeconds=-1},
  @{WaitForVolumeSeconds=86401},
  @{CooldownSeconds=0},
  @{CooldownSeconds=86401},
  @{MaxCooldownSeconds=10;CooldownSeconds=60},
  @{MaxCooldownSeconds=604801},
  @{StartupLockTimeoutMilliseconds=-1},
  @{StartupLockTimeoutMilliseconds=60001}
)
foreach($case in $invalidCases){
  try{
    $null=Get-ServiceSupervisionTaskDefinition -RepositoryRoot $root -UserId 'TEST\\owner' -PowerShellPath $pwshPath @case
    $errors+='none'
  }catch{ $errors+=[string]$_.Exception.Message }
}
$found=Resolve-ServiceSupervisionPowerShellPath -RepositoryRoot $root -Adapters @{
  Exists={ param($path) return $false }.GetNewClosure()
  FindPowerShell={ param() return [pscustomobject]@{Source='C:\\found\\pwsh.exe'} }.GetNewClosure()
}
$bundled=Resolve-ServiceSupervisionPowerShellPath -RepositoryRoot $root -Adapters @{
  Exists={ param($path) return $true }.GetNewClosure()
}
$missingError=$null
try{
  $null=Resolve-ServiceSupervisionPowerShellPath -RepositoryRoot $root -Adapters @{
    Exists={ param($path) return $false }.GetNewClosure()
    FindPowerShell={ param() return $null }.GetNewClosure()
  }
}catch{ $missingError=[string]$_.Exception.Message }
$tasks=@{
  'MediaManager.UnattendedStartup'=[pscustomobject]@{
    TaskName='MediaManager.UnattendedStartup'
    Execute='C:\\existing\\pwsh.exe'
    Arguments='-File "'+$root+'\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay'
    WorkingDirectory=$root
    UserId='TEST\\owner'
    State='Ready'
  }
}
$taskState=@{ registerCalls=0; unregisterCalls=0; definitions=(New-Object System.Collections.ArrayList); lastRegistered=$null }
$adapters=@{
  GetTask={ param($name) if($tasks.ContainsKey([string]$name)){ return [pscustomobject]$tasks[[string]$name] }; return $null }.GetNewClosure()
  RegisterTask={
    param($definition)
    $taskState.registerCalls++
    [void]$taskState.definitions.Add($definition)
    $taskState.lastRegistered=$definition
    $tasks[[string]$definition.TaskName]=[pscustomobject]@{
      TaskName=[string]$definition.TaskName
      Execute=[string]$definition.Executable
      Arguments=[string]$definition.Arguments
      WorkingDirectory=[string]$definition.WorkingDirectory
      UserId=[string]$definition.UserId
      State='Ready'
    }
  }.GetNewClosure()
  UnregisterTask={ param($name) $taskState.unregisterCalls++; [void]$tasks.Remove([string]$name) }.GetNewClosure()
  TestPause={ param($path) return $false }.GetNewClosure()
}
function Invoke-Register {
  param([int]$interval=2,[int]$waitSeconds=0)
  try{
    $r=Register-ServiceSupervisionTask -RepositoryRoot $root -UserId 'TEST\\owner' -PowerShellPath $pwshPath -IntervalMinutes $interval -WaitForVolumeSeconds $waitSeconds -Adapters $adapters
    return [ordered]@{ ok=$true; status=$r.Status; error=$null; calls=[int]$taskState.registerCalls; count=@($tasks.Keys).Count }
  }catch{
    return [ordered]@{ ok=$false; status=$null; error=[string]$_.Exception.Message; calls=[int]$taskState.registerCalls; count=@($tasks.Keys).Count }
  }
}
$first=Invoke-Register
$second=Invoke-Register
$updated=Invoke-Register -interval 5 -waitSeconds 30
$updatedAgain=Invoke-Register -interval 5 -waitSeconds 30
$registeredTask=$tasks['MediaManager.ServiceSupervision']
$lastDefinition=$taskState.lastRegistered
$taskStatus=Get-ServiceSupervisionStatus -RepositoryRoot $root -Adapters $adapters
$existingBefore=[string]$tasks['MediaManager.UnattendedStartup'].Arguments
$tasks['MediaManager.ServiceSupervision']=[pscustomobject]@{
  TaskName='MediaManager.ServiceSupervision'
  Execute='C:\\Windows\\System32\\cmd.exe'
  Arguments='/c echo other'
  WorkingDirectory='C:\\other'
  UserId='TEST\\owner'
  State='Ready'
}
$taskState.registerCalls=0
$foreignRegister=Invoke-Register
$foreignUnregister=$null
try{
  $null=Unregister-ServiceSupervisionTask -RepositoryRoot $root -Adapters $adapters
  $foreignUnregister=[ordered]@{ ok=$true; error=$null; calls=[int]$taskState.unregisterCalls }
}catch{
  $foreignUnregister=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; calls=[int]$taskState.unregisterCalls }
}
$foreignArguments=[string]$tasks['MediaManager.ServiceSupervision'].Arguments
$null=$tasks.Remove('MediaManager.ServiceSupervision')
$absentUnregister=Unregister-ServiceSupervisionTask -RepositoryRoot $root -Adapters $adapters
$taskState.registerCalls=0
$taskState.unregisterCalls=0
$null=Invoke-Register
$removed=Unregister-ServiceSupervisionTask -RepositoryRoot $root -Adapters $adapters
$removedAgain=Unregister-ServiceSupervisionTask -RepositoryRoot $root -Adapters $adapters
$existingAfter=[string]$tasks['MediaManager.UnattendedStartup'].Arguments
$out=[ordered]@{
  base=$base
  changed=$changed
  errors=@($errors)
  found=$found
  bundled=$bundled
  missingError=$missingError
  first=$first
  second=$second
  updated=$updated
  updatedAgain=$updatedAgain
  registered=[ordered]@{ taskName=[string]$registeredTask.TaskName; execute=[string]$registeredTask.Execute; arguments=[string]$registeredTask.Arguments; workingDirectory=[string]$registeredTask.WorkingDirectory; userId=[string]$registeredTask.UserId }
  lastDefinition=[ordered]@{ interval=[int]$lastDefinition.IntervalMinutes; trigger=[string]$lastDefinition.Trigger; repetitionInterval=[int]$lastDefinition.RepetitionIntervalMinutes; repetitionDurationDays=[int]$lastDefinition.RepetitionDurationDays; multipleInstances=[string]$lastDefinition.MultipleInstances; runLevel=[string]$lastDefinition.RunLevel }
  status=[ordered]@{ exists=[bool]$taskStatus.Exists; owned=[bool]$taskStatus.Owned; paused=[bool]$taskStatus.Paused; userId=[string]$taskStatus.UserId; arguments=[string]$taskStatus.Arguments }
  existingBefore=$existingBefore
  existingAfter=$existingAfter
  foreignRegister=$foreignRegister
  foreignUnregister=$foreignUnregister
  foreignArguments=$foreignArguments
  absentUnregister=[ordered]@{ status=$absentUnregister.Status; removed=[bool]$absentUnregister.Removed }
  removed=[ordered]@{ status=$removed.Status; removed=[bool]$removed.Removed }
  removedAgain=[ordered]@{ status=$removedAgain.Status; removed=[bool]$removedAgain.Removed }
  unregisterCalls=[int]$taskState.unregisterCalls
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    base: TaskDefinition;
    changed: TaskDefinition;
    errors: string[];
    found: string;
    bundled: string;
    missingError: string | null;
    first: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    second: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    updated: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    updatedAgain: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    registered: {
      taskName: string;
      execute: string;
      arguments: string;
      workingDirectory: string;
      userId: string;
    };
    lastDefinition: {
      interval: number;
      trigger: string;
      repetitionInterval: number;
      repetitionDurationDays: number;
      multipleInstances: string;
      runLevel: string;
    };
    status: {
      exists: boolean;
      owned: boolean;
      paused: boolean;
      userId: string;
      arguments: string;
    };
    existingBefore: string;
    existingAfter: string;
    foreignRegister: {
      ok: boolean;
      status: string | null;
      error: string | null;
      calls: number;
      count: number;
    };
    foreignUnregister: { ok: boolean; error: string | null; calls: number };
    foreignArguments: string;
    absentUnregister: { status: string; removed: boolean };
    removed: { status: string; removed: boolean };
    removedAgain: { status: string; removed: boolean };
    unregisterCalls: number;
  };
  assert.equal(output.base.TaskName, "MediaManager.TestSupervision");
  assert.equal(output.base.UserId, "TEST\\owner");
  assert.equal(output.base.Executable, "C:\\__mm_service_supervision_memory__\\pwsh.exe");
  assert.equal(output.base.WorkingDirectory, memoryRoot);
  assert.equal(output.base.ScriptPath, `${memoryRoot}\\scripts\\service-supervisor.ps1`);
  assert.equal(output.base.Trigger, "Once");
  assert.equal(output.base.RepetitionIntervalMinutes, 2);
  assert.equal(output.base.IntervalMinutes, 2);
  assert.ok(output.base.RepetitionDurationDays > 0);
  assert.equal(output.base.RunLevel, "Limited");
  assert.equal(output.base.MultipleInstances, "IgnoreNew");
  assert.ok(output.base.Arguments.includes("-NoLogo -NoProfile -NonInteractive"));
  assert.ok(output.base.Arguments.includes("-ExecutionPolicy Bypass -File "));
  assert.ok(output.base.Arguments.includes(output.base.ScriptPath));
  assert.ok(output.base.Arguments.includes("-Run -IntervalMinutes 2 -WaitForVolumeSeconds 0"));
  assert.ok(output.base.Arguments.includes("-CooldownSeconds 120 -MaxCooldownSeconds 1800"));
  assert.ok(output.base.Arguments.includes("-StartupLockTimeoutMilliseconds 1000"));
  assert.equal(output.changed.IntervalMinutes, 5);
  assert.equal(output.changed.WaitForVolumeSeconds, 45);
  assert.equal(output.changed.CooldownSeconds, 60);
  assert.equal(output.changed.MaxCooldownSeconds, 300);
  assert.equal(output.changed.StartupLockTimeoutMilliseconds, 250);
  assert.equal(output.changed.RepetitionIntervalMinutes, 5);
  assert.equal(output.errors.length, 10);
  for (const error of output.errors) assert.match(error, /must be between/);
  assert.equal(output.found, "C:\\found\\pwsh.exe");
  assert.equal(output.bundled, `${memoryRoot}\\.tools\\pwsh\\pwsh.exe`);
  assert.match(output.missingError ?? "", /PowerShell 7 \(pwsh\.exe\) was not found/);
  assert.deepEqual(output.first, { ok: true, status: "Installed", error: null, calls: 1, count: 2 });
  assert.deepEqual(output.second, { ok: true, status: "Unchanged", error: null, calls: 1, count: 2 });
  assert.deepEqual(output.updated, { ok: true, status: "Updated", error: null, calls: 2, count: 2 });
  assert.deepEqual(output.updatedAgain, {
    ok: true,
    status: "Unchanged",
    error: null,
    calls: 2,
    count: 2,
  });
  assert.equal(output.registered.taskName, "MediaManager.ServiceSupervision");
  assert.ok(output.registered.arguments.includes("-IntervalMinutes 5"));
  assert.ok(output.registered.arguments.includes("-WaitForVolumeSeconds 30"));
  assert.equal(output.lastDefinition.interval, 5);
  assert.equal(output.lastDefinition.trigger, "Once");
  assert.equal(output.lastDefinition.repetitionInterval, 5);
  assert.equal(output.lastDefinition.multipleInstances, "IgnoreNew");
  assert.equal(output.lastDefinition.runLevel, "Limited");
  assert.equal(output.status.exists, true);
  assert.equal(output.status.owned, true);
  assert.equal(output.status.paused, false);
  assert.equal(output.status.userId, "TEST\\owner");
  assert.equal(output.status.arguments, output.registered.arguments);
  assert.equal(output.existingBefore, output.existingAfter);
  assert.ok(output.existingBefore.includes("unattended-startup.ps1"));
  assert.ok(output.existingBefore.includes("-IncludeKomgaRelay"));
  assert.equal(output.foreignRegister.ok, false);
  assert.equal(output.foreignRegister.calls, 0);
  assert.match(output.foreignRegister.error ?? "", /not owned by this repository/);
  assert.equal(output.foreignUnregister.ok, false);
  assert.match(output.foreignUnregister.error ?? "", /not owned by this repository/);
  assert.equal(output.foreignArguments, "/c echo other");
  assert.deepEqual(output.absentUnregister, { status: "Absent", removed: false });
  assert.deepEqual(output.removed, { status: "Removed", removed: true });
  assert.deepEqual(output.removedAgain, { status: "Absent", removed: false });
  assert.equal(output.unregisterCalls, 1);
});

test("durable pause marker is idempotent, serialized and blocks supervision before any service action", () => {
  const pauseScript = `${driverPrefix()}
$root=${psQuote(memoryRoot)}
$state=@{ paused=$false; pauseText=$null; ensureCalls=0; lockCalls=0; lockExits=0; busy=$false; now=[int64]123456 }
$adapters=@{
  EnterLock={ param($name,$timeout) $state.lockCalls++; if($state.busy){ return $null }; return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) $state.lockExits++ }.GetNewClosure()
  TestPause={ param($path) return [bool]$state.paused }.GetNewClosure()
  EnsureRuntime={ param($directory) $state.ensureCalls++ }.GetNewClosure()
  WritePause={ param($path,$content) $state.paused=$true; $state.pauseText=[string]$content }.GetNewClosure()
  RemovePause={ param($path) $state.paused=$false }.GetNewClosure()
  NowUnixSeconds={ param() return [int64]$state.now }.GetNewClosure()
}
$first=Set-ServiceSupervisionPause -RepositoryRoot $root -Reason 'maintenance window' -Adapters $adapters
$firstText=$state.pauseText
$ensureAfterFirst=[int]$state.ensureCalls
$second=Set-ServiceSupervisionPause -RepositoryRoot $root -Reason 'second' -Adapters $adapters
$clearFirst=Clear-ServiceSupervisionPause -RepositoryRoot $root -Adapters $adapters
$clearAgain=Clear-ServiceSupervisionPause -RepositoryRoot $root -Adapters $adapters
$state.busy=$true
$busyPause=$null
try{ $null=Set-ServiceSupervisionPause -RepositoryRoot $root -Adapters $adapters; $busyPause=[ordered]@{ ok=$true; error=$null } }catch{ $busyPause=[ordered]@{ ok=$false; error=[string]$_.Exception.Message } }
$busyResume=$null
try{ $null=Clear-ServiceSupervisionPause -RepositoryRoot $root -Adapters $adapters; $busyResume=[ordered]@{ ok=$true; error=$null } }catch{ $busyResume=[ordered]@{ ok=$false; error=[string]$_.Exception.Message } }
$parsed=$null
try{ $parsed=ConvertFrom-Json -InputObject ([string]$firstText) }catch{ $parsed=$null }
$out=[ordered]@{
  first=[ordered]@{ status=$first.Status; paused=[bool]$first.Paused }
  second=[ordered]@{ status=$second.Status; paused=[bool]$second.Paused }
  clearFirst=[ordered]@{ status=$clearFirst.Status; paused=[bool]$clearFirst.Paused }
  clearAgain=[ordered]@{ status=$clearAgain.Status; paused=[bool]$clearAgain.Paused }
  busyPause=$busyPause
  busyResume=$busyResume
  ensureCalls=[int]$state.ensureCalls
  ensureAfterFirst=$ensureAfterFirst
  lockCalls=[int]$state.lockCalls
  lockExits=[int]$state.lockExits
  pauseSchema=[string]$parsed.schema
  pausedAt=$parsed.pausedAtEpochSeconds
  reason=[string]$parsed.reason
  secondDidNotRewrite=($firstText -eq $state.pauseText)
  pausedFinal=[bool]$state.paused
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
  const pauseOutput = JSON.parse(runPowerShell(pauseScript)) as {
    first: { status: string; paused: boolean };
    second: { status: string; paused: boolean };
    clearFirst: { status: string; paused: boolean };
    clearAgain: { status: string; paused: boolean };
    busyPause: { ok: boolean; error: string | null };
    busyResume: { ok: boolean; error: string | null };
    ensureCalls: number;
    ensureAfterFirst: number;
    lockCalls: number;
    lockExits: number;
    pauseSchema: string;
    pausedAt: number;
    reason: string;
    secondDidNotRewrite: boolean;
    pausedFinal: boolean;
  };
  assert.deepEqual(pauseOutput.first, { status: "Paused", paused: true });
  assert.deepEqual(pauseOutput.second, { status: "AlreadyPaused", paused: true });
  assert.deepEqual(pauseOutput.clearFirst, { status: "Resumed", paused: false });
  assert.deepEqual(pauseOutput.clearAgain, { status: "NotPaused", paused: false });
  assert.equal(pauseOutput.busyPause.ok, false);
  assert.match(pauseOutput.busyPause.error ?? "", /busy/);
  assert.equal(pauseOutput.busyResume.ok, false);
  assert.match(pauseOutput.busyResume.error ?? "", /busy/);
  assert.equal(pauseOutput.ensureAfterFirst, 1);
  assert.equal(pauseOutput.ensureCalls, 1);
  assert.equal(pauseOutput.lockCalls, 6);
  assert.equal(pauseOutput.lockExits, 4);
  assert.equal(pauseOutput.pauseSchema, "media-manager-service-supervision-pause-v1");
  assert.equal(pauseOutput.pausedAt, 123456);
  assert.equal(pauseOutput.reason, "maintenance window");
  assert.equal(pauseOutput.pausedFinal, false);

  const prePaused = runScenario({ pauseInitially: true });
  assert.equal(prePaused.ok, true, prePaused.error ?? "");
  assert.equal(prePaused.status, "Paused");
  assert.equal(prePaused.paused, true);
  assert.deepEqual(prePaused.services, []);
  assert.deepEqual(prePaused.actions, []);
  assert.deepEqual(prePaused.lockCalls, ["ServiceSupervision:0"]);
  assert.equal(prePaused.lockExits, 1);
  assert.equal(prePaused.verifyCalls, 0);
  assert.equal(prePaused.pauseCalls, 1);
  assert.equal(prePaused.ensureRuntimeCalls, 0);
  assert.equal(prePaused.stateWrites, 0);
  assert.deepEqual(prePaused.log, []);
  assert.deepEqual(prePaused.processes, []);

  const midCycle = runScenario({ pauseAfterCalls: 5 });
  assert.equal(midCycle.ok, true, midCycle.error ?? "");
  assert.equal(midCycle.status, "Paused");
  assert.equal(midCycle.paused, true);
  assert.equal(serviceByName(midCycle, "api").status, "Started");
  assert.equal(serviceByName(midCycle, "worker").status, "Paused");
  assert.deepEqual(actionsExceptVerify(midCycle), ["start:api:9001"]);
  assert.deepEqual(
    midCycle.processes.map((process) => process.id),
    [9001],
  );
  assert.equal(midCycle.pidFiles.api.value, 9001);
  assert.equal(midCycle.pidFiles.worker.exists, false);
  assert.equal(midCycle.verifyCalls, 1);
  assert.equal(midCycle.stateWrites, 0);
});

test("volume gate fails closed before service writes and honors bounded waits", () => {
  const unavailable = runScenario({
    waitForVolumeSeconds: 10,
    verifyFailures: 99,
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, null);
  assert.equal(
    unavailable.error,
    "Storage volume not verified after 10 seconds: Storage drive D: unavailable",
  );
  assert.equal(unavailable.verifyCalls, 3);
  assert.equal(unavailable.sleepCalls, 2);
  assert.deepEqual(unavailable.actions, [
    "verify:volume",
    "sleep:5000",
    "verify:volume",
    "sleep:5000",
    "verify:volume",
  ]);
  assert.deepEqual(unavailable.processes, []);
  assert.deepEqual(unavailable.listeners, []);
  assert.equal(unavailable.ensureRuntimeCalls, 0);
  assert.equal(unavailable.stateWrites, 0);
  assert.deepEqual(unavailable.log, []);
  assert.deepEqual(unavailable.lockCalls, ["ServiceSupervision:0", "startup:1000"]);
  assert.equal(unavailable.lockExits, 2);

  const immediate = runScenario({ waitForVolumeSeconds: 0, verifyFailures: 1 });
  assert.equal(immediate.ok, false);
  assert.equal(
    immediate.error,
    "Storage volume not verified after 0 seconds: Storage drive D: unavailable",
  );
  assert.equal(immediate.verifyCalls, 1);
  assert.equal(immediate.sleepCalls, 0);
  assert.deepEqual(immediate.actions, ["verify:volume"]);
  assert.equal(immediate.ensureRuntimeCalls, 0);
  assert.equal(immediate.stateWrites, 0);

  const ordering = runScenario();
  assert.equal(ordering.ok, true, ordering.error ?? "");
  assert.equal(ordering.status, "Recovered");
  assert.equal(ordering.verifyCalls, 1);
  assert.equal(ordering.actions[0], "verify:volume");
  assert.deepEqual(
    ordering.actions.filter((action) => action.startsWith("start:")),
    ["start:api:9001", "start:worker:9002"],
  );
  assert.equal(ordering.ensureRuntimeCalls, 1);
});

test("identity rejection and idempotence preserve healthy, foreign, exposed and duplicate processes", () => {
  const healthy = runScenario({
    initialProcesses: [apiProcess(100), workerProcess(200)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "55",
    initialWorkerPidText: "garbage",
  });
  assert.equal(healthy.ok, true, healthy.error ?? "");
  assert.equal(healthy.status, "Ready");
  assert.equal(healthy.paused, false);
  assert.equal(healthy.verifyCalls, 1);
  assert.equal(healthy.volumeAttempts, 1);
  assert.equal(serviceByName(healthy, "api").status, "Adopted");
  assert.equal(serviceByName(healthy, "api").processId, 100);
  assert.equal(serviceByName(healthy, "api").pidRepaired, true);
  assert.equal(serviceByName(healthy, "worker").status, "Adopted");
  assert.equal(serviceByName(healthy, "worker").processId, 200);
  assert.equal(serviceByName(healthy, "worker").pidRepaired, true);
  assert.deepEqual(actionsExceptVerify(healthy), []);
  assert.deepEqual(
    healthy.processes.map((process) => process.id).sort((a, b) => a - b),
    [100, 200],
  );
  assert.equal(healthy.listeners.length, 1);
  assert.equal(healthy.listeners[0].owningProcess, 100);
  assert.equal(healthy.pidFiles.api.value, 100);
  assert.equal(healthy.pidFiles.worker.value, 200);
  assert.equal(healthy.stateWrites, 0);
  assert.deepEqual(healthy.log, []);

  const steady = runScenario({
    initialProcesses: [apiProcess(100), workerProcess(200)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
    initialWorkerPidText: "200",
  });
  assert.equal(steady.ok, true, steady.error ?? "");
  assert.equal(steady.status, "Ready");
  assert.equal(serviceByName(steady, "api").status, "Adopted");
  assert.equal(serviceByName(steady, "worker").status, "Adopted");
  assert.equal(serviceByName(steady, "api").pidRepaired, false);
  assert.equal(serviceByName(steady, "worker").pidRepaired, false);
  assert.deepEqual(actionsExceptVerify(steady), []);
  assert.equal(steady.stateWrites, 0);

  const foreign = runScenario({
    initialProcesses: [
      { id: 55, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
      workerProcess(200),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 55 }],
    initialWorkerPidText: "200",
  });
  assert.equal(foreign.ok, true, foreign.error ?? "");
  assert.equal(foreign.status, "Degraded");
  const foreignApi = serviceByName(foreign, "api");
  assert.equal(foreignApi.status, "Failed");
  assert.match(foreignApi.error ?? "", /owned by another process|preserving existing listener/i);
  assert.equal(serviceByName(foreign, "worker").status, "Adopted");
  assert.deepEqual(actionsExceptVerify(foreign), []);
  assert.deepEqual(
    foreign.processes.map((process) => process.id).sort((a, b) => a - b),
    [55, 200],
  );
  assert.equal(foreign.listeners.length, 1);
  assert.equal(foreign.listeners[0].owningProcess, 55);
  assert.equal(foreign.stateWrites, 1);
  const foreignState = JSON.parse(foreign.stateRaw ?? "{}") as {
    services: { api: { failures: number; nextAttemptEpochSeconds: number } };
  };
  assert.equal(foreignState.services.api.failures, 1);
  assert.equal(foreignState.services.api.nextAttemptEpochSeconds, 1_000_000 + 120);
  assert.ok(foreign.log.some((line) => line.includes("api supervision failed")));
  assert.equal(
    foreign.log.some((line) => line.includes("foreign")),
    false,
  );

  const exposed = runScenario({
    initialProcesses: [apiProcess(100), workerProcess(200)],
    initialListeners: [{ localAddress: "0.0.0.0", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
    initialWorkerPidText: "200",
  });
  assert.equal(exposed.ok, true, exposed.error ?? "");
  assert.equal(exposed.status, "Degraded");
  assert.equal(serviceByName(exposed, "api").status, "Failed");
  assert.match(serviceByName(exposed, "api").error ?? "", /not loopback/i);
  assert.deepEqual(actionsExceptVerify(exposed), []);
  assert.equal(exposed.processes.length, 2);
  assert.equal(exposed.listeners.length, 1);

  const duplicate = runScenario({
    initialProcesses: [apiProcess(100), apiProcess(101), workerProcess(200)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
    initialWorkerPidText: "200",
  });
  assert.equal(duplicate.ok, true, duplicate.error ?? "");
  assert.equal(duplicate.status, "Degraded");
  assert.equal(serviceByName(duplicate, "api").status, "Failed");
  assert.match(serviceByName(duplicate, "api").error ?? "", /duplicate managed processes/i);
  assert.deepEqual(actionsExceptVerify(duplicate), []);
  assert.deepEqual(
    duplicate.processes.map((process) => process.id).sort((a, b) => a - b),
    [100, 101, 200],
  );
  assert.equal(duplicate.listeners.length, 1);

  const wrongWorker = runScenario({
    initialProcesses: [apiProcess(300)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 300 }],
    initialApiPidText: "300",
  });
  assert.equal(wrongWorker.ok, true, wrongWorker.error ?? "");
  assert.equal(wrongWorker.status, "Recovered");
  assert.equal(serviceByName(wrongWorker, "api").status, "Adopted");
  assert.equal(serviceByName(wrongWorker, "api").processId, 300);
  assert.equal(serviceByName(wrongWorker, "worker").status, "Started");
  assert.equal(serviceByName(wrongWorker, "worker").processId, 9001);
  assert.deepEqual(actionsExceptVerify(wrongWorker), ["start:worker:9001"]);
  assert.deepEqual(
    wrongWorker.processes.map((process) => process.id).sort((a, b) => a - b),
    [300, 9001],
  );
  assert.equal(wrongWorker.listeners.length, 1);
  assert.equal(wrongWorker.listeners[0].owningProcess, 300);
  assert.equal(wrongWorker.pidFiles.worker.value, 9001);
});

test("cooldown persists across cycles, backs off exponentially to the cap and resets on recovery", () => {
  const fixture = defaultFixture({
    now: 1000,
    cooldownSeconds: 60,
    maxCooldownSeconds: 150,
    startupLockTimeoutMs: 0,
    initialProcesses: [workerProcess(200)],
    initialWorkerPidText: "200",
    apiStartMode: "exit",
  });
  const body = `
$backoff=[ordered]@{
  one=(Get-ServiceSupervisionBackoffSeconds -Failures 1 -BaseCooldownSeconds 60 -MaxCooldownSeconds 150)
  two=(Get-ServiceSupervisionBackoffSeconds -Failures 2 -BaseCooldownSeconds 60 -MaxCooldownSeconds 150)
  three=(Get-ServiceSupervisionBackoffSeconds -Failures 3 -BaseCooldownSeconds 60 -MaxCooldownSeconds 150)
  four=(Get-ServiceSupervisionBackoffSeconds -Failures 4 -BaseCooldownSeconds 60 -MaxCooldownSeconds 150)
}
$backoffErrors=@()
try{ $null=Get-ServiceSupervisionBackoffSeconds -Failures 0 -BaseCooldownSeconds 60 -MaxCooldownSeconds 150 }catch{ $backoffErrors+=[string]$_.Exception.Message }
try{ $null=Get-ServiceSupervisionBackoffSeconds -Failures 1 -BaseCooldownSeconds 60 -MaxCooldownSeconds 30 }catch{ $backoffErrors+=[string]$_.Exception.Message }
$cycles=(New-Object System.Collections.ArrayList)
function Add-CycleResult {
  param($result)
  $services=@()
  foreach($svc in @($result.Services)){
    $svcError=$null
    if($null -ne $svc.Error){ $svcError=[string]$svc.Error }
    $services += [ordered]@{
      name=[string]$svc.Name
      status=[string]$svc.Status
      processId=$svc.ProcessId
      cooldownUntilEpochSeconds=$svc.CooldownUntilEpochSeconds
      error=$svcError
    }
  }
  $stateRaw=$null
  if($null -ne $state.stateText){ $stateRaw=[string]$state.stateText }
  [void]$cycles.Add([ordered]@{
    status=[string]$result.Status
    services=@($services)
    stateRaw=$stateRaw
    startApiCount=@($state.actions | Where-Object { $_ -like 'start:api:*' }).Count
    startWorkerCount=@($state.actions | Where-Object { $_ -like 'start:worker:*' }).Count
    log=@($state.log)
  })
}
function Invoke-Cycle {
  $result=Invoke-ServiceSupervision -RepositoryRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 150 -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
  Add-CycleResult $result
}
Invoke-Cycle
Invoke-Cycle
$state.now=[int64]1059
Invoke-Cycle
$state.now=[int64]1060
Invoke-Cycle
$state.now=[int64]1179
Invoke-Cycle
$state.now=[int64]1180
Invoke-Cycle
$state.now=[int64]1329
Invoke-Cycle
$state.now=[int64]1330
$state.apiStartMode='listen'
Invoke-Cycle
Invoke-Cycle
$parsedCycles=@()
foreach($cycle in @($cycles)){
  $parsedState=$null
  if($null -ne $cycle.stateRaw){ $parsedState=ConvertFrom-Json -InputObject ([string]$cycle.stateRaw) }
  $apiFailures=$null
  $apiNext=$null
  $workerFailures=$null
  if($null -ne $parsedState){
    $apiFailures=[int]$parsedState.services.api.failures
    $apiNext=[int64]$parsedState.services.api.nextAttemptEpochSeconds
    $workerFailures=[int]$parsedState.services.worker.failures
  }
  $parsedCycles += [ordered]@{
    status=[string]$cycle.status
    services=@($cycle.services)
    startApiCount=[int]$cycle.startApiCount
    startWorkerCount=[int]$cycle.startWorkerCount
    apiFailures=$apiFailures
    apiNext=$apiNext
    workerFailures=$workerFailures
    logCount=@($cycle.log).Count
  }
}
$out=[ordered]@{
  backoff=$backoff
  backoffErrors=@($backoffErrors)
  cycles=@($parsedCycles)
  finalProcesses=@($state.processes | ForEach-Object { [ordered]@{ id=[int]$_.Id; commandLine=[string]$_.CommandLine } })
  finalListeners=@($state.listeners | ForEach-Object { [ordered]@{ localAddress=[string]$_.LocalAddress; owningProcess=[int]$_.OwningProcess } })
  finalLog=@($state.log)
  finalStateWrites=[int]$state.stateWrites
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    backoff: Record<string, number>;
    backoffErrors: string[];
    cycles: {
      status: string;
      services: ServiceOutcome[];
      startApiCount: number;
      startWorkerCount: number;
      apiFailures: number;
      apiNext: number;
      workerFailures: number;
      logCount: number;
    }[];
    finalProcesses: { id: number; commandLine: string }[];
    finalListeners: { localAddress: string; owningProcess: number }[];
    finalLog: string[];
    finalStateWrites: number;
  };
  const cycles = toArray(raw.cycles).map((cycle) => ({
    ...cycle,
    services: toArray(cycle.services),
  }));
  assert.deepEqual(raw.backoff, { one: 60, two: 120, three: 150, four: 150 });
  assert.equal(raw.backoffErrors.length, 2);
  assert.equal(cycles.length, 9);

  assert.equal(cycles[0].status, "Degraded");
  assert.equal(cycles[0].services.find((s) => s.name === "api")?.status, "Failed");
  assert.equal(cycles[0].services.find((s) => s.name === "worker")?.status, "Adopted");
  assert.equal(cycles[0].apiFailures, 1);
  assert.equal(cycles[0].apiNext, 1060);
  assert.equal(cycles[0].startApiCount, 1);
  assert.equal(cycles[0].startWorkerCount, 0);
  assert.equal(cycles[0].logCount, 1);

  assert.equal(cycles[1].status, "Degraded");
  assert.equal(cycles[1].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[1].services.find((s) => s.name === "api")?.cooldownUntilEpochSeconds, 1060);
  assert.equal(cycles[1].services.find((s) => s.name === "worker")?.status, "Adopted");
  assert.equal(cycles[1].startApiCount, 1);
  assert.equal(cycles[1].logCount, 1);

  assert.equal(cycles[2].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[2].startApiCount, 1);
  assert.equal(cycles[3].services.find((s) => s.name === "api")?.status, "Failed");
  assert.equal(cycles[3].apiFailures, 2);
  assert.equal(cycles[3].apiNext, 1180);
  assert.equal(cycles[3].startApiCount, 2);
  assert.equal(cycles[3].logCount, 2);
  assert.equal(cycles[4].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[5].services.find((s) => s.name === "api")?.status, "Failed");
  assert.equal(cycles[5].apiFailures, 3);
  assert.equal(cycles[5].apiNext, 1330);
  assert.equal(cycles[5].startApiCount, 3);
  assert.equal(cycles[5].logCount, 3);
  assert.equal(cycles[6].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[7].status, "Recovered");
  assert.equal(cycles[7].services.find((s) => s.name === "api")?.status, "Started");
  assert.equal(cycles[7].services.find((s) => s.name === "worker")?.status, "Adopted");
  assert.equal(cycles[7].apiFailures, 0);
  assert.equal(cycles[7].apiNext, 0);
  assert.equal(cycles[7].workerFailures, 0);
  assert.equal(cycles[7].startApiCount, 4);
  assert.equal(cycles[7].startWorkerCount, 0);
  assert.equal(cycles[8].status, "Ready");
  assert.equal(cycles[8].services.find((s) => s.name === "api")?.status, "Adopted");
  assert.equal(cycles[8].startApiCount, 4);
  assert.equal(cycles[8].apiFailures, 0);
  assert.equal(cycles[8].logCount, 4);
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 60s")));
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 120s")));
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 150s")));
  assert.ok(raw.finalLog.some((line) => line.includes("api started")));
  assert.equal(raw.finalProcesses.length, 2);
  assert.equal(raw.finalListeners.length, 1);
  assert.equal(raw.finalStateWrites, 4);
});

test("partial outages recover only the affected service and preserve unrelated or failing work", () => {
  const apiDown = runScenario({
    initialProcesses: [workerProcess(200)],
    initialWorkerPidText: "200",
  });
  assert.equal(apiDown.ok, true, apiDown.error ?? "");
  assert.equal(apiDown.status, "Recovered");
  assert.equal(serviceByName(apiDown, "api").status, "Started");
  assert.equal(serviceByName(apiDown, "api").processId, 9001);
  assert.equal(serviceByName(apiDown, "worker").status, "Adopted");
  assert.equal(serviceByName(apiDown, "worker").processId, 200);
  assert.deepEqual(actionsExceptVerify(apiDown), ["start:api:9001"]);
  assert.deepEqual(
    apiDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [200, 9001],
  );
  assert.deepEqual(apiDown.listeners, [
    { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 9001 },
  ]);
  assert.equal(apiDown.pidFiles.api.value, 9001);
  assert.equal(apiDown.pidFiles.worker.value, 200);
  assert.equal(apiDown.pauseCalls, 5);

  const workerDown = runScenario({
    initialProcesses: [apiProcess(100)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(workerDown.ok, true, workerDown.error ?? "");
  assert.equal(workerDown.status, "Recovered");
  assert.equal(serviceByName(workerDown, "api").status, "Adopted");
  assert.equal(serviceByName(workerDown, "api").processId, 100);
  assert.equal(serviceByName(workerDown, "worker").status, "Started");
  assert.equal(serviceByName(workerDown, "worker").processId, 9001);
  assert.deepEqual(actionsExceptVerify(workerDown), ["start:worker:9001"]);
  assert.deepEqual(
    workerDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [100, 9001],
  );
  assert.equal(workerDown.listeners[0].owningProcess, 100);
  assert.equal(workerDown.pidFiles.worker.value, 9001);

  const bothDown = runScenario();
  assert.equal(bothDown.ok, true, bothDown.error ?? "");
  assert.equal(bothDown.status, "Recovered");
  assert.equal(serviceByName(bothDown, "api").status, "Started");
  assert.equal(serviceByName(bothDown, "worker").status, "Started");
  assert.deepEqual(actionsExceptVerify(bothDown), ["start:api:9001", "start:worker:9002"]);
  assert.equal(bothDown.processes.length, 2);
  assert.equal(bothDown.listeners.length, 1);
  assert.equal(bothDown.pidFiles.api.value, 9001);
  assert.equal(bothDown.pidFiles.worker.value, 9002);

  const conflictPlusWorkerDown = runScenario({
    initialProcesses: [{ id: 55, path: "C:\\other\\foreign.exe", commandLine: "foreign" }],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 55 }],
  });
  assert.equal(conflictPlusWorkerDown.ok, true, conflictPlusWorkerDown.error ?? "");
  assert.equal(conflictPlusWorkerDown.status, "Degraded");
  assert.equal(serviceByName(conflictPlusWorkerDown, "api").status, "Failed");
  assert.equal(serviceByName(conflictPlusWorkerDown, "worker").status, "Started");
  assert.equal(serviceByName(conflictPlusWorkerDown, "worker").processId, 9001);
  assert.deepEqual(actionsExceptVerify(conflictPlusWorkerDown), ["start:worker:9001"]);
  assert.deepEqual(
    conflictPlusWorkerDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [55, 9001],
  );
  assert.equal(conflictPlusWorkerDown.listeners.length, 1);
  assert.equal(conflictPlusWorkerDown.listeners[0].owningProcess, 55);
  const partialState = JSON.parse(conflictPlusWorkerDown.stateRaw ?? "{}") as {
    services: {
      api: { failures: number; nextAttemptEpochSeconds: number };
      worker: { failures: number; nextAttemptEpochSeconds: number };
    };
  };
  assert.equal(partialState.services.api.failures, 1);
  assert.equal(partialState.services.worker.failures, 0);
  assert.equal(partialState.services.worker.nextAttemptEpochSeconds, 0);

  const workerFailsAfterApiRecovery = runScenario({ workerStartMode: "exit" });
  assert.equal(workerFailsAfterApiRecovery.ok, true, workerFailsAfterApiRecovery.error ?? "");
  assert.equal(workerFailsAfterApiRecovery.status, "Degraded");
  assert.equal(serviceByName(workerFailsAfterApiRecovery, "api").status, "Started");
  assert.equal(serviceByName(workerFailsAfterApiRecovery, "worker").status, "Failed");
  assert.deepEqual(actionsExceptVerify(workerFailsAfterApiRecovery), [
    "start:api:9001",
    "start:worker:9002",
  ]);
  assert.deepEqual(
    workerFailsAfterApiRecovery.processes.map((process) => process.id),
    [9001],
  );
  assert.equal(workerFailsAfterApiRecovery.listeners.length, 1);
  assert.equal(workerFailsAfterApiRecovery.listeners[0].owningProcess, 9001);
  assert.equal(workerFailsAfterApiRecovery.pidFiles.worker.exists, false);
  const failedState = JSON.parse(workerFailsAfterApiRecovery.stateRaw ?? "{}") as {
    services: {
      api: { failures: number };
      worker: { failures: number; nextAttemptEpochSeconds: number };
    };
  };
  assert.equal(failedState.services.api.failures, 0);
  assert.equal(failedState.services.worker.failures, 1);
  assert.equal(failedState.services.worker.nextAttemptEpochSeconds, 1_000_000 + 120);
});

test("locks skip races with startup or another supervisor without touching any service", () => {
  const supervisorBusy = runScenario({ supervisorLockBusy: true });
  assert.equal(supervisorBusy.ok, true, supervisorBusy.error ?? "");
  assert.equal(supervisorBusy.status, "Busy");
  assert.equal(supervisorBusy.paused, false);
  assert.deepEqual(supervisorBusy.services, []);
  assert.deepEqual(supervisorBusy.actions, []);
  assert.deepEqual(supervisorBusy.lockCalls, ["ServiceSupervision:0"]);
  assert.equal(supervisorBusy.lockExits, 0);
  assert.equal(supervisorBusy.pauseCalls, 0);
  assert.equal(supervisorBusy.verifyCalls, 0);
  assert.equal(supervisorBusy.ensureRuntimeCalls, 0);
  assert.equal(supervisorBusy.stateWrites, 0);
  assert.deepEqual(supervisorBusy.log, []);
  assert.deepEqual(supervisorBusy.processes, []);

  const startupBusy = runScenario({ startupLockBusy: true });
  assert.equal(startupBusy.ok, true, startupBusy.error ?? "");
  assert.equal(startupBusy.status, "StartupBusy");
  assert.equal(startupBusy.paused, false);
  assert.deepEqual(startupBusy.services, []);
  assert.deepEqual(startupBusy.actions, []);
  assert.deepEqual(startupBusy.lockCalls, ["ServiceSupervision:0", "startup:1000"]);
  assert.equal(startupBusy.lockExits, 1);
  assert.equal(startupBusy.pauseCalls, 1);
  assert.equal(startupBusy.verifyCalls, 0);
  assert.equal(startupBusy.ensureRuntimeCalls, 0);
  assert.equal(startupBusy.stateWrites, 0);
  assert.deepEqual(startupBusy.log, []);
  assert.deepEqual(startupBusy.processes, []);

  const zeroWait = runScenario({ startupLockBusy: true, startupLockTimeoutMs: 0 });
  assert.equal(zeroWait.ok, true, zeroWait.error ?? "");
  assert.equal(zeroWait.status, "StartupBusy");
  assert.deepEqual(zeroWait.lockCalls, ["ServiceSupervision:0", "startup:0"]);
});

test("supervision script stays API/worker-only and parses cleanly in every test shell", () => {
  const source = readFileSync(supervisorPath, "utf8");
  assert.match(source, /Start-RecoveryService/);
  assert.match(source, /Wait-RecoveryVolume/);
  assert.match(source, /Enter-RecoveryLock/);
  assert.match(source, /service-recovery\.ps1/);
  assert.match(source, /volume\.ps1/);
  assert.match(source, /Name='api'/);
  assert.match(source, /Name='worker'/);
  assert.match(source, /service-supervision\.pause/);
  assert.match(source, /service-supervision\.json/);
  assert.match(source, /TaskName='MediaManager\.ServiceSupervision'/);
  assert.match(source, /New-ScheduledTaskTrigger -Once/);
  assert.match(source, /-RepetitionInterval/);
  assert.match(source, /MultipleInstances IgnoreNew/);
  assert.match(source, /& \$enterLock 'ServiceSupervision' 0/);
  assert.match(source, /& \$enterLock 'startup'/);
  for (const forbidden of [
    "start.ps1",
    "pnpm",
    "migrate",
    "jellyfin.ps1",
    "komga.ps1",
    "qbittorrent.ps1",
    "prowlarr.ps1",
    "flaresolverr.ps1",
    "infra.ps1",
    "unattended-startup.ps1",
    "studies",
  ]) {
    assert.equal(source.includes(forbidden), false, `Unexpected reference: ${forbidden}`);
  }
  const script = `${driverPrefix()}
$failed=@()
$tokens=$null
$errors=$null
[void][System.Management.Automation.Language.Parser]::ParseFile(${psQuote(supervisorPath)},[ref]$tokens,[ref]$errors)
if($errors.Count -gt 0){ $failed += @($errors | ForEach-Object { $_.Message }) }
Write-Output ('RESULT:' + (ConvertTo-Json @{ failed=@($failed) } -Compress -Depth 5))
`;
  const parsed = JSON.parse(runPowerShell(script)) as { failed: string[] | string };
  assert.deepEqual(toArray(parsed.failed), []);
});
