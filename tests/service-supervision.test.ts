import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  cleanupProcessesByMarker,
  findProcessesByMarker,
  registerExitCleanup,
  type RecordedProcess,
} from "./process-cleanup";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const recoveryPath = resolve(projectRoot, "scripts/service-recovery.ps1");
const supervisorPath = resolve(projectRoot, "scripts/service-supervisor.ps1");
const startPath = resolve(projectRoot, "scripts/start.ps1");
const isWindows = process.platform === "win32";
const memoryRoot = isWindows
  ? "C:\\__mm_service_supervision_memory__\\repo"
  : "/__mm_service_supervision_memory__/repo";
const memoryNode = isWindows
  ? `${memoryRoot}\\.tools\\node-v24.24.0-win-x64\\node.exe`
  : `${memoryRoot}/.tools/node-v24.24.0-win-x64/node.exe`;
const memoryPwsh = isWindows
  ? `${memoryRoot}\\.tools\\pwsh\\pwsh.exe`
  : `${memoryRoot}/.tools/pwsh/pwsh.exe`;
const memoryEntry = isWindows
  ? `${memoryRoot}\\dist\\apps\\manager\\main.js`
  : `${memoryRoot}/dist/apps/manager/main.js`;
const memoryEnv = isWindows ? `${memoryRoot}\\.env` : `${memoryRoot}/.env`;
const apiArgs = `--env-file=${memoryEnv} ${memoryEntry} api`;
const workerArgs = `--env-file=${memoryEnv} ${memoryEntry} worker`;
const legacyApiArgs = "--env-file=.env dist/apps/manager/main.js api";
const legacyWorkerArgs = "--env-file=.env dist/apps/manager/main.js worker";
const requiredScripts = [
  "scripts/service-supervisor.ps1",
  "scripts/service-recovery.ps1",
  "scripts/volume.ps1",
  "scripts/detached-launch.ps1",
];
const requiredTools = [".tools/node-v24.24.0-win-x64/node.exe", ".tools/pwsh/pwsh.exe"];
const compiledRoots = ["dist/apps/manager", "dist/packages"];
const defaultCompiledFiles = ["dist/apps/manager/main.js", "dist/packages/core/index.js"];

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

function toArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

interface DeploymentFileState {
  exists: boolean;
  container: boolean;
  safe: boolean;
  bytes: number;
  sha256: string;
}

interface ProcessFixture {
  id: number;
  path: string;
  commandLine: string;
  startIdentity?: string;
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
  probationSeconds: number;
  initialProcesses: ProcessFixture[];
  initialListeners: ListenerFixture[];
  initialApiPidText: string | null;
  initialWorkerPidText: string | null;
  initialWebChatPidText: string | null;
  initialStateRaw: string | null;
  deploymentFiles: Record<string, DeploymentFileState>;
  compiledFiles: string[];
  manifestText: string | null;
  rootAvailable: boolean;
  pauseInitially: boolean;
  pauseAfterCalls: number;
  supervisorLockBusy: boolean;
  startupLockBusy: boolean;
  verifyFailures: number;
  apiProbeReady: boolean;
  apiStartMode: "listen" | "exit" | "neverListen";
  workerStartMode: "process" | "exit";
  webChatConfigured: boolean;
  webChatSupported: boolean;
  webChatProbeReady: boolean;
  webChatStartMode: "listen" | "exit" | "neverListen" | "exposed";
  oldRoot: string | null;
  oldDeploymentFiles: Record<string, DeploymentFileState> | null;
  oldCompiledFiles: string[] | null;
  oldManifestText: string | null;
  oldWebChatSupported: boolean | null;
  gracefulStopSucceeds: boolean;
  dependencyFailures: string[];
}

function hashFor(name: string): string {
  return createHash("sha256").update(`fixture:${name}`, "utf8").digest("hex");
}

function defaultDeploymentFiles(): Record<string, DeploymentFileState> {
  const files: Record<string, DeploymentFileState> = {
    __root__: { exists: true, container: true, safe: true, bytes: 0, sha256: "" },
    ".env": { exists: true, container: false, safe: true, bytes: 24, sha256: "" },
  };
  for (const relativePath of [...defaultCompiledFiles, ...requiredScripts, ...requiredTools]) {
    files[relativePath] = {
      exists: true,
      container: false,
      safe: true,
      bytes: 100 + relativePath.length,
      sha256: hashFor(relativePath),
    };
  }
  return files;
}

function compiledFromFiles(files: Record<string, DeploymentFileState>): string[] {
  return Object.keys(files)
    .filter(
      (relativePath) =>
        files[relativePath]?.exists === true &&
        compiledRoots.some((root) => relativePath.startsWith(`${root}/`)),
    )
    .sort();
}

function buildManifest(
  files: Record<string, DeploymentFileState>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const compiled = compiledFromFiles(files);
  const listed = [...compiled, ...requiredScripts, ...requiredTools].sort();
  const entries = listed.map((relativePath) => ({
    relativePath,
    bytes: files[relativePath].bytes,
    sha256: files[relativePath].sha256,
  }));
  return {
    schema: "media-manager-service-supervision-deployment-v1",
    deploymentRoot: memoryRoot,
    pinnedAtEpochSeconds: 1234,
    entryRelativePath: "dist/apps/manager/main.js",
    envRelativePath: ".env",
    nodeRelativePath: ".tools/node-v24.24.0-win-x64/node.exe",
    powershellRelativePath: ".tools/pwsh/pwsh.exe",
    compiledRoots,
    files: entries,
    ...overrides,
  };
}

interface ScenarioOverrides {
  files?: Record<string, Partial<DeploymentFileState> | null>;
  compiledFiles?: string[];
  manifest?: unknown;
  manifestText?: string | null;
  rootAvailable?: boolean;
}

function defaultFixture(overrides: ScenarioOverrides & Partial<ScenarioFixture> = {}): ScenarioFixture {
  const files = defaultDeploymentFiles();
  if (overrides.files) {
    for (const [relativePath, state] of Object.entries(overrides.files)) {
      if (state === null) {
        delete files[relativePath];
      } else {
        files[relativePath] = {
          ...(files[relativePath] ?? {
            exists: false,
            container: false,
            safe: false,
            bytes: 0,
            sha256: "",
          }),
          ...state,
        };
      }
    }
  }
  const compiledFiles = overrides.compiledFiles ?? compiledFromFiles(files);
  let manifestText: string | null;
  if (overrides.manifestText !== undefined) {
    manifestText = overrides.manifestText;
  } else if (overrides.manifest === null) {
    manifestText = null;
  } else if (overrides.manifest !== undefined) {
    manifestText = JSON.stringify(overrides.manifest);
  } else {
    manifestText = JSON.stringify(buildManifest(files));
  }
  return {
    root: memoryRoot,
    nodePath: memoryNode,
    now: 1_000_000,
    waitForVolumeSeconds: 0,
    cooldownSeconds: 120,
    maxCooldownSeconds: 1800,
    startupLockTimeoutMs: 1000,
    probationSeconds: 60,
    initialProcesses: [],
    initialListeners: [],
    initialApiPidText: null,
    initialWorkerPidText: null,
    initialWebChatPidText: null,
    initialStateRaw: null,
    deploymentFiles: files,
    compiledFiles,
    manifestText,
    rootAvailable: true,
    pauseInitially: false,
    pauseAfterCalls: 0,
    supervisorLockBusy: false,
    startupLockBusy: false,
    verifyFailures: 0,
    apiProbeReady: true,
    apiStartMode: "listen",
    workerStartMode: "process",
    webChatConfigured: false,
    webChatSupported: false,
    webChatProbeReady: true,
    webChatStartMode: "listen",
    oldRoot: null,
    oldDeploymentFiles: null,
    oldCompiledFiles: null,
    oldManifestText: null,
    oldWebChatSupported: null,
    gracefulStopSucceeds: true,
    dependencyFailures: [],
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
$webChatPidPath=Join-Path (Join-Path $root '.runtime') 'web-chat.pid'
if($null -ne $fixture.initialApiPidText){ $global:__mmPidStore[$apiPidPath]=[string]$fixture.initialApiPidText }
if($null -ne $fixture.initialWorkerPidText){ $global:__mmPidStore[$workerPidPath]=[string]$fixture.initialWorkerPidText }
if($null -ne $fixture.initialWebChatPidText){ $global:__mmPidStore[$webChatPidPath]=[string]$fixture.initialWebChatPidText }
if([bool]$fixture.webChatConfigured){ $env:WEB_CHAT_ORIGIN='https://desktop.tail98308c.ts.net' }else{ Remove-Item Env:WEB_CHAT_ORIGIN -ErrorAction SilentlyContinue }
$state=@{
  processes=@()
  listeners=@()
  actions=(New-Object System.Collections.ArrayList)
  nextPid=9000
  verifyCalls=0
  verifyRoots=(New-Object System.Collections.ArrayList)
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
  webChatConfigured=[bool]$fixture.webChatConfigured
  webChatSupported=[bool]$fixture.webChatSupported
  webChatProbeReady=[bool]$fixture.webChatProbeReady
  webChatStartMode=[string]$fixture.webChatStartMode
  gracefulStopSucceeds=[bool]$fixture.gracefulStopSucceeds
  dependencyFailures=@($fixture.dependencyFailures)
  sleepCalls=0
  deploymentFiles=@{}
  compiledFiles=@($fixture.compiledFiles)
  manifestText=$fixture.manifestText
  manifestWrites=0
  rootAvailable=[bool]$fixture.rootAvailable
  oldRoot=if($null -ne $fixture.oldRoot){[string]$fixture.oldRoot}else{''}
  oldDeploymentFiles=@{}
  oldCompiledFiles=@()
  oldManifestText=$fixture.oldManifestText
  oldWebChatSupported=($null -ne $fixture.oldWebChatSupported -and [bool]$fixture.oldWebChatSupported)
}
if($null -ne $fixture.oldCompiledFiles){ $state.oldCompiledFiles=@($fixture.oldCompiledFiles) }
foreach($property in $fixture.deploymentFiles.PSObject.Properties){
  $value=$property.Value
  $state.deploymentFiles[$property.Name]=@{
    exists=[bool]$value.exists
    container=[bool]$value.container
    safe=[bool]$value.safe
    bytes=[int64]$value.bytes
    sha256=[string]$value.sha256
  }
}
if($null -ne $fixture.oldDeploymentFiles){
  foreach($property in $fixture.oldDeploymentFiles.PSObject.Properties){
    $value=$property.Value
    $state.oldDeploymentFiles[$property.Name]=@{
      exists=[bool]$value.exists
      container=[bool]$value.container
      safe=[bool]$value.safe
      bytes=[int64]$value.bytes
      sha256=[string]$value.sha256
    }
  }
}
foreach($p in @($fixture.initialProcesses)){
  if($null -ne $p){
    $rawStart=$p.startIdentity
    if($rawStart -is [DateTime]){ $startIdentity=$rawStart.ToUniversalTime().ToString('o') }
    else { $startIdentity=[string]$rawStart }
    if([string]::IsNullOrWhiteSpace($startIdentity)){ $startIdentity='2026-01-01T00:00:00.0000000Z' }
    $state.processes += @{ Id=[int]$p.id; Path=[string]$p.path; CommandLine=[string]$p.commandLine; Start=$startIdentity }
  }
}
foreach($l in @($fixture.initialListeners)){
  if($null -ne $l){ $state.listeners += @{ LocalAddress=[string]$l.localAddress; OwningProcess=[int]$l.owningProcess; LocalPort=[int]$l.localPort } }
}
$adapters=@{
  ResolveDeploymentRoot=({ param($path)
    if(-not $state.rootAvailable){ throw 'deployment root unavailable' }
    if($state.oldRoot -ne '' -and (Test-RecoveryPathEqual ([string]$path) ([string]$state.oldRoot))){ return [string]$state.oldRoot }
    return $root
  }).GetNewClosure()
  GetDeploymentPathState=({ param($rootPath,$relativePath,$isFile,$hash)
    $key=([string]$relativePath).Replace('\\','/')
    if($key -eq ''){ $key='__root__' }
    $isOld=($state.oldRoot -ne '' -and (Test-RecoveryPathEqual ([string]$rootPath) ([string]$state.oldRoot)))
    $map=if($isOld){$state.oldDeploymentFiles}else{$state.deploymentFiles}
    if(-not $map.ContainsKey($key)){
      return [pscustomobject]@{ Exists=$false; Container=$false; Safe=$false; Bytes=[int64]0; Sha256='' }
    }
    $entry=$map[$key]
    return [pscustomobject]@{ Exists=[bool]$entry.exists; Container=[bool]$entry.container; Safe=[bool]$entry.safe; Bytes=[int64]$entry.bytes; Sha256=[string]$entry.sha256 }
  }).GetNewClosure()
  EnumerateCompiledFiles=({ param($rootPath)
    $isOld=($state.oldRoot -ne '' -and (Test-RecoveryPathEqual ([string]$rootPath) ([string]$state.oldRoot)))
    if($isOld){ return @($state.oldCompiledFiles) }
    return @($state.compiledFiles)
  }).GetNewClosure()
  ReadDeploymentManifest=({ param($path)
    $isOld=($state.oldRoot -ne '' -and ([string]$path).StartsWith([string]$state.oldRoot,[StringComparison]::OrdinalIgnoreCase))
    if($isOld){ return $state.oldManifestText }
    return $state.manifestText
  }).GetNewClosure()
  WriteDeploymentManifest=({ param($path,$content)
    $state.manifestWrites++
    $isOld=($state.oldRoot -ne '' -and ([string]$path).StartsWith([string]$state.oldRoot,[StringComparison]::OrdinalIgnoreCase))
    if($isOld){ $state.oldManifestText=[string]$content }else{ $state.manifestText=[string]$content }
  }).GetNewClosure()
  ReadSupervisorScript=({ param($path) return ('param([switch]$Scheduled)'+[Environment]::NewLine+'# service-supervision.stopped'+[Environment]::NewLine) }).GetNewClosure()
  CurrentUserId=({ return 'TEST\\owner' }).GetNewClosure()
  EnterLock=({ param($name,$timeout) [void]$state.lockCalls.Add([string]$name+':'+[int]$timeout); if([string]$name -eq 'ServiceSupervision' -and $state.supervisorLockBusy){ return $null }; if([string]$name -eq 'startup' -and $state.startupLockBusy){ return $null }; if($state.lockHeld.ContainsKey([string]$name) -and [bool]$state.lockHeld[[string]$name]){ return $null }; $state.lockHeld[[string]$name]=$true; return [pscustomobject]@{ Name=[string]$name } }).GetNewClosure()
  ExitLock=({ param($mutex) if($null -ne $mutex){ $state.lockHeld[[string]$mutex.Name]=$false }; $state.lockExits++ }).GetNewClosure()
  TestPause=({ param($path) $state.pauseCalls++; if($state.pauseInitially){ return $true }; if($state.pauseAfterCalls -gt 0 -and $state.pauseCalls -ge $state.pauseAfterCalls){ $state.paused=$true }; return [bool]$state.paused }).GetNewClosure()
  VerifyVolume=({ param($rootPath) $state.verifyCalls++; [void]$state.verifyRoots.Add([string]$rootPath); [void]$state.actions.Add('verify:volume'); if($state.verifyFailures -gt 0){ $state.verifyFailures--; throw 'Storage drive D: unavailable' }; return $true }).GetNewClosure()
  EnsureRuntime=({ param($directory) $state.ensureRuntimeCalls++ }).GetNewClosure()
  ReadState=({ param($path) return $state.stateText }).GetNewClosure()
  WriteState=({ param($path,$content) $state.stateWrites++; $state.stateText=[string]$content }).GetNewClosure()
  NowUnixSeconds=({ return [int64]$state.now }).GetNewClosure()
  Log=({ param($message) [void]$state.log.Add([string]$message) }).GetNewClosure()
  TestApi=({ param($url) if(([string]$url).EndsWith('/healthz')){ return [bool]$state.webChatProbeReady }; return [bool]$state.apiProbeReady }).GetNewClosure()
  TestWebChatSupported=({ param($rootPath)
    $isOld=($state.oldRoot -ne '' -and (Test-RecoveryPathEqual ([string]$rootPath) ([string]$state.oldRoot)))
    if($isOld){ return [bool]$state.oldWebChatSupported }
    return [bool]$state.webChatSupported
  }).GetNewClosure()
  GetProcessStartIdentity=({ param($processId)
    foreach($p in @($state.processes)){ if([int]$p.Id -eq [int]$processId){ return [string]$p.Start } }
    return $null
  }).GetNewClosure()
  StartProcess=({ param($service)
    $state.nextPid++
    $newId=[int]$state.nextPid
    $startIdentity='2026-01-01T00:00:00.0000000Z'
    $processNode=$nodePath
    if($state.oldRoot -ne '' -and ([string]$service.LaunchArguments).Contains([string]$state.oldRoot)){
      $processNode=Join-Path (Join-Path ([string]$state.oldRoot) '.tools') 'node-v24.24.0-win-x64\node.exe'
    }
    [void]$state.actions.Add('start:'+[string]$service.Name+':'+[string]$newId)
    if([string]$service.Name -eq 'api'){
      if($state.apiStartMode -eq 'exit'){ return [pscustomobject]@{ Id=$newId } }
      $state.processes += @{ Id=$newId; Path=$processNode; CommandLine=($processNode+' '+[string]$service.LaunchArguments); Start=$startIdentity }
      if($state.apiStartMode -eq 'listen'){
        $state.listeners += @{ LocalAddress='127.0.0.1'; OwningProcess=$newId; LocalPort=3210 }
        $state.apiProbeReady=$true
      }
      return [pscustomobject]@{ Id=$newId }
    }
    if([string]$service.Name -eq 'web-chat'){
      if($state.webChatStartMode -eq 'exit'){ return [pscustomobject]@{ Id=$newId } }
      $state.processes += @{ Id=$newId; Path=$processNode; CommandLine=($processNode+' '+[string]$service.LaunchArguments); Start=$startIdentity }
      if($state.webChatStartMode -eq 'listen'){
        $state.listeners += @{ LocalAddress='127.0.0.1'; OwningProcess=$newId; LocalPort=3220 }
        $state.webChatProbeReady=$true
      }
      if($state.webChatStartMode -eq 'exposed'){
        $state.listeners += @{ LocalAddress='0.0.0.0'; OwningProcess=$newId; LocalPort=3220 }
        $state.webChatProbeReady=$true
      }
      return [pscustomobject]@{ Id=$newId }
    }
    if($state.workerStartMode -eq 'exit'){ return [pscustomobject]@{ Id=$newId } }
    $state.processes += @{ Id=$newId; Path=$processNode; CommandLine=($processNode+' '+[string]$service.LaunchArguments); Start=$startIdentity }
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
  GetProcessListeners=({ param($processId)
    $result=@()
    foreach($l in @($state.listeners)){
      if([int]$l.OwningProcess -eq [int]$processId){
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
  GetDependencies=({ param($rootPath) return @() }).GetNewClosure()
  CheckDependency=({ param($definition,$rootPath)
    $name=[string]$definition.Name
    if(@($state.dependencyFailures) -contains $name){ throw ("dependency unavailable: "+$name) }
    return [pscustomobject]@{ Name=$name; Status='Adopted'; Healthy=$true }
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
  RequestGracefulStop=({ param($processId)
    [void]$state.actions.Add('graceful:'+[int]$processId)
    if($state.gracefulStopSucceeds){
      $kept=@()
      foreach($p in @($state.processes)){ if([int]$p.Id -ne [int]$processId){ $kept += $p } }
      $state.processes=$kept
      $keptListeners=@()
      foreach($l in @($state.listeners)){ if([int]$l.OwningProcess -ne [int]$processId){ $keptListeners += $l } }
      $state.listeners=$keptListeners
    }
  }).GetNewClosure()
  Sleep=({ param($ms) $state.sleepCalls++; [void]$state.actions.Add('sleep:'+[int]$ms) }).GetNewClosure()
}
function ConvertTo-ScenarioProbation {
  param($Value)
  if($null -eq $Value){ return $null }
  $startValue=$Value.startIdentity
  $start=[string]$startValue
  if($startValue -is [DateTime]){ $start=$startValue.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
  elseif($start -match '^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2})\\.0+Z$'){ $start=$Matches[1]+'Z' }
  return [pscustomobject]@{ processId=[int]$Value.processId; startIdentity=$start; startedAtEpochSeconds=[int64]$Value.startedAtEpochSeconds }
}
${body}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 14))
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
  pidFiles: Record<
    string,
    { exists: boolean; valid: boolean; value: number | null; startIdentity?: string | null }
  >;
  stateWrites: number;
  stateRaw: string | null;
  log: string[];
  verifyCalls: number;
  verifyRoots: string[];
  ensureRuntimeCalls: number;
  pauseCalls: number;
  lockCalls: string[];
  lockExits: number;
  sleepCalls: number;
  manifestWrites: number;
}

const cycleOutput = `
$outcome=[ordered]@{ ok=$false; error=$null; result=$null }
try{
  $result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds ([int]$fixture.waitForVolumeSeconds) -CooldownSeconds ([int]$fixture.cooldownSeconds) -MaxCooldownSeconds ([int]$fixture.maxCooldownSeconds) -StartupLockTimeoutMilliseconds ([int]$fixture.startupLockTimeoutMs) -ProbationSeconds ([int]$fixture.probationSeconds) -Adapters $adapters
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
$webChatPid=Read-RecoveryPidFile -Path $webChatPidPath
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
    webChat=[ordered]@{ exists=$webChatPid.Exists; valid=$webChatPid.Valid; value=$webChatPid.Value; startIdentity=$webChatPid.StartIdentity }
  }
  stateWrites=[int]$state.stateWrites
  stateRaw=$stateRaw
  log=@($state.log)
  verifyCalls=[int]$state.verifyCalls
  verifyRoots=@($state.verifyRoots)
  ensureRuntimeCalls=[int]$state.ensureRuntimeCalls
  pauseCalls=[int]$state.pauseCalls
  lockCalls=@($state.lockCalls)
  lockExits=[int]$state.lockExits
  sleepCalls=[int]$state.sleepCalls
  manifestWrites=[int]$state.manifestWrites
}`;

function runScenario(overrides: ScenarioOverrides & Partial<ScenarioFixture> = {}): ScenarioOutput {
  const fixture = defaultFixture(overrides);
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, cycleOutput))) as ScenarioOutput;
  raw.services = toArray(raw.services);
  raw.actions = toArray(raw.actions);
  raw.processes = toArray(raw.processes);
  raw.listeners = toArray(raw.listeners);
  raw.log = toArray(raw.log);
  raw.verifyRoots = toArray(raw.verifyRoots);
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

const webChatArgs = `--env-file=${memoryEnv} ${memoryEntry} web-chat start`;

function webChatProcess(
  id = 300,
  path = memoryNode,
  commandLine = `${memoryNode} ${webChatArgs}`,
): ProcessFixture {
  return { id, path, commandLine };
}

function serviceByName(output: ScenarioOutput, name: string): ServiceOutcome {
  const found = output.services.find((service) => service.name === name);
  assert.ok(found, `Missing service ${name} in ${JSON.stringify(output.services)}`);
  return found;
}

function actionsExceptNoise(output: ScenarioOutput): string[] {
  return output.actions.filter(
    (action) =>
      action !== "verify:volume" && !action.startsWith("sleep:") && !action.startsWith("verify:"),
  );
}

test("deployment manifest pins compiled files, scripts and tools and fails closed on changes or wrong roots", () => {
  const fixture = defaultFixture();
  const body = `
function Invoke-ExpectError {
  param([scriptblock]$Action,[string]$Pattern)
  try{
    & $Action | Out-Null
    return [ordered]@{ ok=$true; error=$null; matched=$false }
  }catch{
    $message=[string]$_.Exception.Message
    $matched=($message -match $Pattern)
    return [ordered]@{ ok=$false; error=$message; matched=$matched }
  }
}
$pinErrors=@()
$state.manifestText=$null
$state.deploymentFiles.Remove('dist/apps/manager/main.js')
$state.compiledFiles=@('dist/packages/core/index.js')
$pinErrors+=(Invoke-ExpectError { Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Compiled deployment entry missing')
$state.deploymentFiles['dist/apps/manager/main.js']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('a'*64) }
$state.compiledFiles=@('dist/packages/core/index.js','dist/apps/manager/main.js')
$state.deploymentFiles.Remove('scripts/service-recovery.ps1')
$pinErrors+=(Invoke-ExpectError { Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Required deployment file unavailable')
$state.deploymentFiles['scripts/service-recovery.ps1']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('b'*64) }
$state.deploymentFiles.Remove('.env')
$pinErrors+=(Invoke-ExpectError { Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Deployment env file missing')
$state.deploymentFiles['.env']=@{ exists=$true; container=$false; safe=$true; bytes=24; sha256='' }
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].safe=$false
$pinErrors+=(Invoke-ExpectError { Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Required deployment file unavailable or unsafe')
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].safe=$true
$state.manifestWrites=0
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters
$state.deploymentFiles['dist/packages/core/index.js']=@{ exists=$true; container=$false; safe=$true; bytes=123; sha256=('c'*64) }
$state.deploymentFiles['scripts/service-supervisor.ps1']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('d'*64) }
$state.deploymentFiles['.tools/node-v24.24.0-win-x64/node.exe']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('e'*64) }
$state.deploymentFiles['scripts/service-recovery.ps1']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('f'*64) }
$state.deploymentFiles['scripts/volume.ps1']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('1'*64) }
$state.deploymentFiles['.tools/pwsh/pwsh.exe']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('2'*64) }
$state.deploymentFiles['dist/apps/manager/main.js']=@{ exists=$true; container=$false; safe=$true; bytes=100; sha256=('3'*64) }
$state.deploymentFiles['.env']=@{ exists=$true; container=$false; safe=$true; bytes=24; sha256='' }
$state.compiledFiles=@('dist/packages/core/index.js','dist/apps/manager/main.js')
$state.deploymentFiles['dist/apps/manager/main.js'].sha256=('0'*64)
$state.deploymentFiles['dist/packages/core/index.js'].sha256=('4'*64)
$state.deploymentFiles['scripts/service-supervisor.ps1'].sha256=('5'*64)
$state.deploymentFiles['scripts/service-recovery.ps1'].sha256=('6'*64)
$state.deploymentFiles['scripts/volume.ps1'].sha256=('7'*64)
$state.deploymentFiles['.tools/node-v24.24.0-win-x64/node.exe'].sha256=('8'*64)
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].sha256=('9'*64)
# Repin a clean valid state for follow-up assertions.
$state.manifestText=$null
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters
$validManifest=$state.manifestText
$valid=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters
$roundTrip=ConvertFrom-Json -InputObject ([string]$validManifest)
$manifestPaths=@($roundTrip.files | ForEach-Object { [string]$_.relativePath })
$checks=@()
$state.deploymentFiles['scripts/volume.ps1'].sha256=('0'*64)
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'checksum changed')
$state.deploymentFiles['scripts/volume.ps1'].sha256=('7'*64)
$state.deploymentFiles['dist/apps/manager/main.js'].bytes=101
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'size changed')
$state.deploymentFiles['dist/apps/manager/main.js'].bytes=100
$state.deploymentFiles['dist/packages/core/extra.js']=@{ exists=$true; container=$false; safe=$true; bytes=10; sha256=('a'*64) }
$state.compiledFiles=@('dist/packages/core/extra.js','dist/packages/core/index.js','dist/apps/manager/main.js')
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Compiled files differ')
$state.deploymentFiles.Remove('dist/packages/core/extra.js')
$state.compiledFiles=@('dist/packages/core/index.js','dist/apps/manager/main.js')
$savedManifest=$state.manifestText
$state.manifestText=$null
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Deployment manifest missing')
$wrongManifest=ConvertFrom-Json -InputObject ([string]$savedManifest)
$wrongManifest.deploymentRoot='C:\\__mm_other_deployment__'
$state.manifestText=ConvertTo-Json -InputObject $wrongManifest -Depth 8 -Compress
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'does not match the pinned deployment manifest')
$state.manifestText=$savedManifest
$state.deploymentFiles['.env'].exists=$false
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Deployment env file missing')
$state.deploymentFiles['.env'].exists=$true
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].safe=$false
$pwshError=(Invoke-ExpectError { Resolve-ServiceSupervisionPowerShellPath -DeploymentRoot $root -Adapters $adapters } 'Bundled PowerShell 7')
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].safe=$true
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].exists=$false
$checks+=,(Invoke-ExpectError { Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters } 'Deployment file unavailable')
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].exists=$true
$out=[ordered]@{
  pin=[ordered]@{ status=$pin.Status; root=$pin.DeploymentRoot; fileCount=[int]$pin.FileCount; compiledCount=[int]$pin.CompiledFileCount; writes=[int]$state.manifestWrites }
  pinErrors=@($pinErrors)
  manifestSchema=[string]$roundTrip.schema
  manifestRoot=[string]$roundTrip.deploymentRoot
  manifestPaths=@($manifestPaths)
  envListed=@($manifestPaths | Where-Object { $_ -eq '.env' }).Count
  validatedRoot=[string]$valid.DeploymentRoot
  checks=@($checks)
  pwshError=$pwshError
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    pin: { status: string; root: string; fileCount: number; compiledCount: number; writes: number };
    pinErrors: { ok: boolean; error: string | null; matched: boolean }[];
    manifestSchema: string;
    manifestRoot: string;
    manifestPaths: string[];
    envListed: number;
    validatedRoot: string;
    checks: { ok: boolean; error: string | null; matched: boolean }[];
    pwshError: { ok: boolean; error: string | null; matched: boolean };
  };
  assert.equal(raw.pin.status, "Pinned");
  assert.equal(raw.pin.root, memoryRoot);
  assert.equal(raw.pin.fileCount, 8);
  assert.equal(raw.pin.compiledCount, 2);
  assert.equal(raw.pin.writes, 2);
  assert.equal(raw.pinErrors.length, 4);
  for (const item of raw.pinErrors) {
    assert.equal(item.ok, false);
    assert.equal(item.matched, true, item.error ?? "");
  }
  assert.equal(raw.manifestSchema, "media-manager-service-supervision-deployment-v1");
  assert.equal(raw.manifestRoot, memoryRoot);
  assert.equal(raw.envListed, 0);
  for (const path of [...defaultCompiledFiles, ...requiredScripts, ...requiredTools]) {
    assert.ok(raw.manifestPaths.includes(path), `manifest missing ${path}`);
  }
  assert.equal(raw.validatedRoot, memoryRoot);
  assert.equal(raw.checks.length, 7);
  for (const item of raw.checks) {
    assert.equal(item.ok, false);
    assert.equal(item.matched, true, item.error ?? "");
  }
  assert.equal(raw.pwshError.ok, false);
  assert.equal(raw.pwshError.matched, true, raw.pwshError.error ?? "");

  const validManifest = buildManifest(defaultDeploymentFiles());
  const wrongRoot = runScenario({
    manifest: { ...validManifest, deploymentRoot: "C:\\__mm_other_deployment__" },
  });
  assert.equal(wrongRoot.ok, false);
  assert.match(wrongRoot.error ?? "", /does not match the pinned deployment manifest/);
  assert.deepEqual(wrongRoot.actions, []);
  assert.equal(wrongRoot.verifyCalls, 0);
  assert.equal(wrongRoot.ensureRuntimeCalls, 0);
  assert.equal(wrongRoot.stateWrites, 0);
  assert.deepEqual(wrongRoot.log, []);

  const tampered = runScenario({
    manifest: validManifest,
    files: { "scripts/volume.ps1": { sha256: "0".repeat(64) } },
  });
  assert.equal(tampered.ok, false);
  assert.match(tampered.error ?? "", /checksum changed/);
  assert.deepEqual(tampered.actions, []);
  assert.equal(tampered.verifyCalls, 0);

  const extraCompiled = runScenario({
    manifest: validManifest,
    files: { "dist/packages/core/extra.js": { exists: true, bytes: 10, sha256: "a".repeat(64) } },
    compiledFiles: [
      "dist/apps/manager/main.js",
      "dist/packages/core/index.js",
      "dist/packages/core/extra.js",
    ],
  });
  assert.equal(extraCompiled.ok, false);
  assert.match(extraCompiled.error ?? "", /Compiled files differ from the pinned manifest/);
  assert.deepEqual(extraCompiled.actions, []);

  const missingManifest = runScenario({ manifest: null });
  assert.equal(missingManifest.ok, false);
  assert.match(missingManifest.error ?? "", /Deployment manifest missing/);
  assert.deepEqual(missingManifest.actions, []);

  const missingEnv = runScenario({
    manifest: validManifest,
    files: { ".env": { exists: false } },
  });
  assert.equal(missingEnv.ok, false);
  assert.match(missingEnv.error ?? "", /Deployment env file missing/);
  assert.deepEqual(missingEnv.actions, []);

  const unavailableRoot = runScenario({ rootAvailable: false });
  assert.equal(unavailableRoot.ok, false);
  assert.match(unavailableRoot.error ?? "", /Deployment root unavailable/);
  assert.deepEqual(unavailableRoot.actions, []);
});

test("absolute deployment launch identity rejects legacy or alternate-Node processes and transition retires only verified legacy ones", () => {
  const healthy = runScenario({
    initialProcesses: [apiProcess(100), workerProcess(200)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
    initialWorkerPidText: "200",
  });
  assert.equal(healthy.ok, true, healthy.error ?? "");
  assert.equal(healthy.status, "Ready");
  assert.equal(serviceByName(healthy, "api").status, "Adopted");
  assert.equal(serviceByName(healthy, "worker").status, "Adopted");
  assert.deepEqual(actionsExceptNoise(healthy), []);
  assert.deepEqual(healthy.verifyRoots, [memoryRoot]);

  const legacyWorker = runScenario({
    initialProcesses: [
      apiProcess(100),
      workerProcess(200, memoryNode, `${memoryNode} ${legacyWorkerArgs}`),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(legacyWorker.ok, true, legacyWorker.error ?? "");
  assert.equal(legacyWorker.status, "Degraded");
  assert.equal(serviceByName(legacyWorker, "api").status, "Adopted");
  const legacyWorkerResult = serviceByName(legacyWorker, "worker");
  assert.equal(legacyWorkerResult.status, "Failed");
  assert.match(legacyWorkerResult.error ?? "", /legacy relative-entry process 200/);
  assert.deepEqual(actionsExceptNoise(legacyWorker), []);
  assert.deepEqual(
    legacyWorker.processes.map((process) => process.id),
    [100, 200],
  );
  const legacyWorkerState = JSON.parse(legacyWorker.stateRaw ?? "{}") as {
    services: { worker: { failures: number; nextAttemptEpochSeconds: number } };
  };
  assert.equal(legacyWorkerState.services.worker.failures, 1);
  assert.equal(legacyWorkerState.services.worker.nextAttemptEpochSeconds, 1_000_000 + 120);

  const alternateLegacy = runScenario({
    initialProcesses: [
      apiProcess(100),
      workerProcess(200, "C:\\other\\node.exe", `C:\\other\\node.exe ${legacyWorkerArgs}`),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(alternateLegacy.status, "Degraded");
  assert.match(
    serviceByName(alternateLegacy, "worker").error ?? "",
    /different executable/,
  );
  assert.doesNotMatch(
    serviceByName(alternateLegacy, "worker").error ?? "",
    /legacy relative-entry process 200/,
  );
  assert.deepEqual(actionsExceptNoise(alternateLegacy), []);
  assert.deepEqual(
    alternateLegacy.processes.map((process) => process.id),
    [100, 200],
  );

  const alternateNode = runScenario({
    initialProcesses: [
      apiProcess(100),
      workerProcess(300, "C:\\other\\node.exe", `C:\\other\\node.exe ${workerArgs}`),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(alternateNode.status, "Degraded");
  assert.match(serviceByName(alternateNode, "worker").error ?? "", /different executable/);
  assert.deepEqual(actionsExceptNoise(alternateNode), []);
  assert.deepEqual(
    alternateNode.processes.map((process) => process.id),
    [100, 300],
  );

  const ambiguous = runScenario({
    initialProcesses: [
      apiProcess(100),
      workerProcess(200, memoryNode, `${memoryNode} ${workerArgs} --extra`),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(ambiguous.status, "Degraded");
  assert.match(serviceByName(ambiguous, "worker").error ?? "", /ambiguous deployment arguments/);
  assert.deepEqual(actionsExceptNoise(ambiguous), []);
  assert.deepEqual(
    ambiguous.processes.map((process) => process.id),
    [100, 200],
  );

  const conflictingRoot = runScenario({
    initialProcesses: [
      apiProcess(100),
      workerProcess(
        300,
        memoryNode,
        `${memoryNode} --env-file="C:\\other root\\.env" "C:\\other root\\dist\\apps\\manager\\main.js" worker`,
      ),
    ],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(conflictingRoot.status, "Degraded");
  assert.match(serviceByName(conflictingRoot, "worker").error ?? "", /conflicting deployment root/);
  assert.deepEqual(actionsExceptNoise(conflictingRoot), []);
  assert.deepEqual(
    conflictingRoot.processes.map((process) => process.id),
    [100, 300],
  );

  const transitionFixture = defaultFixture({
    initialProcesses: [
      workerProcess(100, memoryNode, `${memoryNode} ${legacyApiArgs}`),
      workerProcess(200, memoryNode, `${memoryNode} ${legacyWorkerArgs}`),
      workerProcess(300, "C:\\other\\node.exe", `C:\\other\\node.exe ${workerArgs}`),
      { id: 55, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
  });
  const transitionBody = `
$transitionResult=Invoke-ServiceSupervisionTransition -DeploymentRoot $root -StartupLockTimeoutMilliseconds 1000 -Adapters $adapters
$retired=@()
foreach($item in @($transitionResult.Retired)){ $retired += [ordered]@{ role=[string]$item.Role; processId=[int]$item.ProcessId; status=[string]$item.Status } }
$apiPid=Read-RecoveryPidFile -Path $apiPidPath
$workerPid=Read-RecoveryPidFile -Path $workerPidPath
$out=[ordered]@{
  status=[string]$transitionResult.Status
  retired=@($retired)
  actions=@($state.actions)
  processes=@($state.processes | ForEach-Object { [ordered]@{ id=[int]$_.Id; path=[string]$_.Path; commandLine=[string]$_.CommandLine } })
  apiPid=[ordered]@{ exists=$apiPid.Exists; value=$apiPid.Value }
  workerPid=[ordered]@{ exists=$workerPid.Exists; value=$workerPid.Value }
  lockCalls=@($state.lockCalls)
  lockExits=[int]$state.lockExits
}`;
  const transition = JSON.parse(runPowerShell(scenarioScript(transitionFixture, transitionBody))) as {
    status: string;
    retired: { role: string; processId: number; status: string }[];
    actions: string[];
    processes: { id: number; path: string; commandLine: string }[];
    apiPid: { exists: boolean; value: number | null };
    workerPid: { exists: boolean; value: number | null };
    lockCalls: string[];
    lockExits: number;
  };
  assert.equal(transition.status, "Retired");
  assert.deepEqual(
    toArray(transition.retired)
      .map((item) => `${item.role}:${item.processId}:${item.status}`)
      .sort(),
    ["api:100:Retired", "worker:200:Retired"],
  );
  assert.deepEqual(toArray(transition.actions), ["stop:100", "stop:200"]);
  assert.deepEqual(
    toArray(transition.processes)
      .map((process) => process.id)
      .sort((a, b) => a - b),
    [55, 300],
  );
  assert.equal(transition.apiPid.exists, false);
  assert.equal(transition.workerPid.exists, false);
  assert.deepEqual(toArray(transition.lockCalls), ["ServiceSupervision:30000", "startup:1000"]);
  assert.equal(transition.lockExits, 2);

  const emptyTransitionFixture = defaultFixture({
    initialProcesses: [apiProcess(100), workerProcess(200)],
  });
  const emptyBody = `
$transitionResult=Invoke-ServiceSupervisionTransition -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$transitionResult.Status; retired=@($transitionResult.Retired); actions=@($state.actions) }`;
  const empty = JSON.parse(runPowerShell(scenarioScript(emptyTransitionFixture, emptyBody))) as {
    status: string;
    retired: unknown;
    actions: string[];
  };
  assert.equal(empty.status, "NotRequired");
  assert.deepEqual(toArray(empty.retired), []);
  assert.deepEqual(toArray(empty.actions), []);

  const identityScript = `${driverPrefix()}
$root='C:\\__mm_sp__\\root with spaces'
$identity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'api'
$out=[ordered]@{
  nodePath=[string]$identity.NodePath
  entryPath=[string]$identity.EntryPath
  envFile=[string]$identity.EnvFile
  launchArguments=[string]$identity.LaunchArguments
  legacyArguments=[string]$identity.LegacyArguments
  matches=(Test-RecoveryCommandLineSuffix -CommandLine ('"'+[string]$identity.NodePath+'" '+[string]$identity.LaunchArguments) -Suffix ([string]$identity.LaunchArguments))
  rejectsExtra=(Test-RecoveryCommandLineSuffix -CommandLine ('"'+[string]$identity.NodePath+'" '+[string]$identity.LaunchArguments+' --extra') -Suffix ([string]$identity.LaunchArguments))
  rejectsLegacy=(Test-RecoveryCommandLineSuffix -CommandLine ([string]$identity.LaunchArguments) -Suffix ([string]$identity.LegacyArguments))
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))`;
  const identity = JSON.parse(runPowerShell(identityScript)) as {
    nodePath: string;
    entryPath: string;
    envFile: string;
    launchArguments: string;
    legacyArguments: string;
    matches: boolean;
    rejectsExtra: boolean;
    rejectsLegacy: boolean;
  };
  assert.equal(
    identity.nodePath,
    "C:\\__mm_sp__\\root with spaces\\.tools\\node-v24.24.0-win-x64\\node.exe",
  );
  assert.equal(identity.entryPath, "C:\\__mm_sp__\\root with spaces\\dist\\apps\\manager\\main.js");
  assert.equal(identity.envFile, "C:\\__mm_sp__\\root with spaces\\.env");
  assert.equal(
    identity.launchArguments,
    '--env-file="C:\\__mm_sp__\\root with spaces\\.env" "C:\\__mm_sp__\\root with spaces\\dist\\apps\\manager\\main.js" api',
  );
  assert.equal(identity.legacyArguments, legacyApiArgs);
  assert.equal(identity.matches, true);
  assert.equal(identity.rejectsExtra, false);
  assert.equal(identity.rejectsLegacy, false);
});

test("durable pause marker is idempotent, serialized and blocks supervision before deployment or service actions", () => {
  const pauseScript = `${driverPrefix()}
$root=${psQuote(memoryRoot)}
$state=@{ paused=$false; pauseText=$null; ensureCalls=0; lockCalls=0; lockExits=0; busy=$false; now=[int64]123456 }
$adapters=@{
  ResolveDeploymentRoot={ param($path) return $root }.GetNewClosure()
  EnterLock={ param($name,$timeout) $state.lockCalls++; if($state.busy){ return $null }; return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) $state.lockExits++ }.GetNewClosure()
  TestPause={ param($path) return [bool]$state.paused }.GetNewClosure()
  EnsureRuntime={ param($directory) $state.ensureCalls++ }.GetNewClosure()
  WritePause={ param($path,$content) $state.paused=$true; $state.pauseText=[string]$content }.GetNewClosure()
  RemovePause={ param($path) $state.paused=$false }.GetNewClosure()
  NowUnixSeconds={ param() return [int64]$state.now }.GetNewClosure()
}
$first=Set-ServiceSupervisionPause -DeploymentRoot $root -Reason 'maintenance window' -Adapters $adapters
$firstText=$state.pauseText
$ensureAfterFirst=[int]$state.ensureCalls
$second=Set-ServiceSupervisionPause -DeploymentRoot $root -Reason 'second' -Adapters $adapters
$clearFirst=Clear-ServiceSupervisionPause -DeploymentRoot $root -Adapters $adapters
$clearAgain=Clear-ServiceSupervisionPause -DeploymentRoot $root -Adapters $adapters
$state.busy=$true
$busyPause=$null
try{ $null=Set-ServiceSupervisionPause -DeploymentRoot $root -Adapters $adapters; $busyPause=[ordered]@{ ok=$true; error=$null } }catch{ $busyPause=[ordered]@{ ok=$false; error=[string]$_.Exception.Message } }
$busyResume=$null
try{ $null=Clear-ServiceSupervisionPause -DeploymentRoot $root -Adapters $adapters; $busyResume=[ordered]@{ ok=$true; error=$null } }catch{ $busyResume=[ordered]@{ ok=$false; error=[string]$_.Exception.Message } }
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
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))`;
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

  const prePaused = runScenario({ pauseInitially: true, manifest: null });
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

  const midCycle = runScenario({ pauseAfterCalls: 6 });
  assert.equal(midCycle.ok, true, midCycle.error ?? "");
  assert.equal(midCycle.status, "Paused");
  assert.equal(midCycle.paused, true);
  assert.equal(serviceByName(midCycle, "api").status, "Probation");
  assert.equal(serviceByName(midCycle, "worker").status, "Paused");
  assert.deepEqual(actionsExceptNoise(midCycle), ["start:api:9001"]);
  assert.deepEqual(
    midCycle.processes.map((process) => process.id),
    [9001],
  );
  assert.equal(midCycle.pidFiles.api.value, 9001);
  assert.equal(midCycle.pidFiles.worker.exists, false);
  assert.equal(midCycle.verifyCalls, 1);
  assert.equal(midCycle.stateWrites, 1);
  assert.equal(midCycle.pauseCalls, 6);
});

test("volume gate fails closed in the actual deployment root and honors bounded waits", () => {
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
  assert.deepEqual(unavailable.verifyRoots, [memoryRoot, memoryRoot, memoryRoot]);
  assert.deepEqual(unavailable.processes, []);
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
  assert.equal(ordering.status, "Probation");
  assert.equal(ordering.verifyCalls, 1);
  assert.deepEqual(ordering.verifyRoots, [memoryRoot]);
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
    initialApiPidText: "100",
    initialWorkerPidText: "200",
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
  assert.deepEqual(actionsExceptNoise(healthy), []);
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
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(steady.ok, true, steady.error ?? "");
  assert.equal(steady.status, "Ready");
  assert.equal(serviceByName(steady, "api").status, "Adopted");
  assert.equal(serviceByName(steady, "worker").status, "Adopted");
  assert.equal(serviceByName(steady, "api").pidRepaired, false);
  assert.equal(serviceByName(steady, "worker").pidRepaired, false);
  assert.deepEqual(actionsExceptNoise(steady), []);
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
  assert.deepEqual(actionsExceptNoise(foreign), []);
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
  assert.deepEqual(actionsExceptNoise(exposed), []);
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
  assert.deepEqual(actionsExceptNoise(duplicate), []);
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
  assert.equal(wrongWorker.status, "Probation");
  assert.equal(serviceByName(wrongWorker, "api").status, "Adopted");
  assert.equal(serviceByName(wrongWorker, "api").processId, 300);
  assert.equal(serviceByName(wrongWorker, "worker").status, "Probation");
  assert.equal(serviceByName(wrongWorker, "worker").processId, 9001);
  assert.deepEqual(actionsExceptNoise(wrongWorker), ["start:worker:9001"]);
  assert.deepEqual(
    wrongWorker.processes.map((process) => process.id).sort((a, b) => a - b),
    [300, 9001],
  );
  assert.equal(wrongWorker.listeners.length, 1);
  assert.equal(wrongWorker.listeners[0].owningProcess, 300);
  assert.equal(wrongWorker.pidFiles.worker.value, 9001);
});

test("cooldown persists across cycles, backs off exponentially to the cap and resets only after probation", () => {
  const fixture = defaultFixture({
    now: 1000,
    cooldownSeconds: 60,
    maxCooldownSeconds: 150,
    probationSeconds: 30,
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
      recovered=[bool]$svc.Recovered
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
  $result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 150 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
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
$state.now=[int64]1340
Invoke-Cycle
$state.now=[int64]1360
Invoke-Cycle
Invoke-Cycle
$parsedCycles=@()
foreach($cycle in @($cycles)){
  $parsedState=$null
  if($null -ne $cycle.stateRaw){ $parsedState=ConvertFrom-Json -InputObject ([string]$cycle.stateRaw) }
  $apiFailures=$null
  $apiNext=$null
  $apiProbation=$null
  $workerFailures=$null
  if($null -ne $parsedState){
    $apiFailures=[int]$parsedState.services.api.failures
    $apiNext=[int64]$parsedState.services.api.nextAttemptEpochSeconds
    $apiProbation=ConvertTo-ScenarioProbation $parsedState.services.api.probation
    $workerFailures=[int]$parsedState.services.worker.failures
  }
  $parsedCycles += [ordered]@{
    status=[string]$cycle.status
    services=@($cycle.services)
    startApiCount=[int]$cycle.startApiCount
    startWorkerCount=[int]$cycle.startWorkerCount
    apiFailures=$apiFailures
    apiNext=$apiNext
    apiProbation=$apiProbation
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
      apiProbation: { processId: number; startIdentity: string; startedAtEpochSeconds: number } | null;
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
  assert.equal(cycles.length, 11);

  assert.equal(cycles[0].status, "Degraded");
  assert.equal(cycles[0].services.find((s) => s.name === "api")?.status, "Failed");
  assert.equal(cycles[0].services.find((s) => s.name === "worker")?.status, "Adopted");
  assert.equal(cycles[0].apiFailures, 1);
  assert.equal(cycles[0].apiNext, 1060);
  assert.equal(cycles[0].startApiCount, 1);
  assert.equal(cycles[0].logCount, 1);

  assert.equal(cycles[1].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[1].startApiCount, 1);
  assert.equal(cycles[2].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[3].apiFailures, 2);
  assert.equal(cycles[3].apiNext, 1180);
  assert.equal(cycles[3].startApiCount, 2);
  assert.equal(cycles[4].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[5].apiFailures, 3);
  assert.equal(cycles[5].apiNext, 1330);
  assert.equal(cycles[5].startApiCount, 3);
  assert.equal(cycles[6].services.find((s) => s.name === "api")?.status, "Cooldown");

  assert.equal(cycles[7].status, "Probation");
  assert.equal(cycles[7].services.find((s) => s.name === "api")?.status, "Probation");
  assert.equal(cycles[7].services.find((s) => s.name === "api")?.processId, 9004);
  assert.equal(cycles[7].apiFailures, 3);
  assert.equal(cycles[7].apiNext, 0);
  assert.equal(cycles[7].apiProbation?.processId, 9004);
  assert.equal(cycles[7].apiProbation?.startIdentity, "2026-01-01T00:00:00Z");
  assert.equal(cycles[7].apiProbation?.startedAtEpochSeconds, 1330);
  assert.equal(cycles[7].startApiCount, 4);
  assert.equal(cycles[7].startWorkerCount, 0);

  assert.equal(cycles[8].status, "Probation");
  assert.equal(cycles[8].services.find((s) => s.name === "api")?.status, "Probation");
  assert.equal(cycles[8].apiFailures, 3);
  assert.equal(cycles[8].apiProbation?.processId, 9004);
  assert.equal(cycles[8].startApiCount, 4);

  assert.equal(cycles[9].status, "Recovered");
  assert.equal(cycles[9].services.find((s) => s.name === "api")?.status, "Stable");
  assert.equal(cycles[9].services.find((s) => s.name === "api")?.recovered, true);
  assert.equal(cycles[9].apiFailures, 0);
  assert.equal(cycles[9].apiNext, 0);
  assert.equal(cycles[9].apiProbation, null);
  assert.equal(cycles[9].workerFailures, 0);
  assert.equal(cycles[9].startApiCount, 4);

  assert.equal(cycles[10].status, "Ready");
  assert.equal(cycles[10].services.find((s) => s.name === "api")?.status, "Adopted");
  assert.equal(cycles[10].startApiCount, 4);
  assert.equal(cycles[10].logCount, 6);
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 60s")));
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 120s")));
  assert.ok(raw.finalLog.some((line) => line.includes("backoff 150s")));
  assert.ok(raw.finalLog.some((line) => line.includes("api probation cleared")));
  assert.ok(raw.finalLog.some((line) => line.includes("api recovered after")));
  assert.equal(raw.finalProcesses.length, 2);
  assert.equal(raw.finalListeners.length, 1);
  assert.equal(raw.finalStateWrites, 5);
});

test("probation persists pid and start identity, backs off disposable exits and resets only after sustained health", () => {
  const fixture = defaultFixture({
    now: 2000,
    cooldownSeconds: 60,
    maxCooldownSeconds: 150,
    probationSeconds: 30,
    startupLockTimeoutMs: 0,
    initialProcesses: [workerProcess(200)],
    initialWorkerPidText: "200",
  });
  const body = `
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
      error=$svcError
      cooldownUntilEpochSeconds=$svc.CooldownUntilEpochSeconds
    }
  }
  $stateRaw=$null
  if($null -ne $state.stateText){ $stateRaw=[string]$state.stateText }
  [void]$cycles.Add([ordered]@{
    status=[string]$result.Status
    services=@($services)
    stateRaw=$stateRaw
    startApiCount=@($state.actions | Where-Object { $_ -like 'start:api:*' }).Count
    stopCount=@($state.actions | Where-Object { $_ -like 'stop:*' }).Count
    log=@($state.log)
  })
}
function Invoke-Cycle {
  $result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 150 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
  Add-CycleResult $result
}
Invoke-Cycle
# Disposable child exits at about 1.8s, before the next scheduled cycle.
$state.processes=@($state.processes | Where-Object { [int]$_.Id -ne 9001 })
$state.listeners=@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9001 })
$state.now=[int64]2001
Invoke-Cycle
$state.now=[int64]2060
Invoke-Cycle
$state.now=[int64]2061
Invoke-Cycle
$state.processes=@($state.processes | Where-Object { [int]$_.Id -ne 9002 })
$state.listeners=@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9002 })
$state.now=[int64]2062
Invoke-Cycle
$state.now=[int64]2181
Invoke-Cycle
$state.now=[int64]2182
Invoke-Cycle
# Simulate a reused PID with a changed process start identity while the process stays alive.
foreach($p in @($state.processes)){ if([int]$p.Id -eq 9003){ $p.Start='reused-start' } }
Invoke-Cycle
$parsedCycles=@()
foreach($cycle in @($cycles)){
  $parsedState=$null
  if($null -ne $cycle.stateRaw){ $parsedState=ConvertFrom-Json -InputObject ([string]$cycle.stateRaw) }
  $apiFailures=$null
  $apiNext=$null
  $apiProbation=$null
  if($null -ne $parsedState){
    $apiFailures=[int]$parsedState.services.api.failures
    $apiNext=[int64]$parsedState.services.api.nextAttemptEpochSeconds
    $apiProbation=ConvertTo-ScenarioProbation $parsedState.services.api.probation
  }
  $parsedCycles += [ordered]@{
    status=[string]$cycle.status
    services=@($cycle.services)
    startApiCount=[int]$cycle.startApiCount
    stopCount=[int]$cycle.stopCount
    apiFailures=$apiFailures
    apiNext=$apiNext
    apiProbation=$apiProbation
    logCount=@($cycle.log).Count
  }
}
$out=[ordered]@{
  cycles=@($parsedCycles)
  processes=@($state.processes | ForEach-Object { [ordered]@{ id=[int]$_.Id; start=[string]$_.Start } })
  log=@($state.log)
  stateWrites=[int]$state.stateWrites
  schema=[string](ConvertFrom-Json -InputObject ([string]$state.stateText)).schema
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    cycles: {
      status: string;
      services: ServiceOutcome[];
      startApiCount: number;
      stopCount: number;
      apiFailures: number;
      apiNext: number;
      apiProbation: { processId: number; startIdentity: string; startedAtEpochSeconds: number } | null;
      logCount: number;
    }[];
    processes: { id: number; start: string }[];
    log: string[];
    stateWrites: number;
    schema: string;
  };
  const cycles = toArray(raw.cycles).map((cycle) => ({
    ...cycle,
    services: toArray(cycle.services),
  }));
  assert.equal(cycles.length, 8);
  assert.equal(cycles[0].status, "Probation");
  assert.equal(cycles[0].services.find((s) => s.name === "api")?.status, "Probation");
  assert.equal(cycles[0].apiProbation?.processId, 9001);
  assert.equal(cycles[0].apiProbation?.startIdentity, "2026-01-01T00:00:00Z");
  assert.equal(cycles[0].startApiCount, 1);
  assert.equal(cycles[0].stopCount, 0);

  assert.equal(cycles[1].status, "Degraded");
  const exitOne = cycles[1].services.find((s) => s.name === "api");
  assert.equal(exitOne?.status, "Failed");
  assert.match(exitOne?.error ?? "", /probation failed: process 9001 exited/);
  assert.equal(cycles[1].apiFailures, 1);
  assert.equal(cycles[1].apiNext, 2061);
  assert.equal(cycles[1].apiProbation, null);
  assert.equal(cycles[1].startApiCount, 1);
  assert.equal(cycles[1].stopCount, 0);

  assert.equal(cycles[2].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[2].startApiCount, 1);
  assert.equal(cycles[3].status, "Probation");
  assert.equal(cycles[3].services.find((s) => s.name === "api")?.processId, 9002);
  assert.equal(cycles[3].apiFailures, 1);
  assert.equal(cycles[3].startApiCount, 2);

  assert.equal(cycles[4].status, "Degraded");
  assert.equal(cycles[4].services.find((s) => s.name === "api")?.status, "Failed");
  assert.equal(cycles[4].apiFailures, 2);
  assert.equal(cycles[4].apiNext, 2182);
  assert.equal(cycles[4].startApiCount, 2);

  assert.equal(cycles[5].status, "Degraded");
  assert.equal(cycles[5].services.find((s) => s.name === "api")?.status, "Cooldown");
  assert.equal(cycles[5].startApiCount, 2);

  assert.equal(cycles[6].status, "Probation");
  assert.equal(cycles[6].services.find((s) => s.name === "api")?.processId, 9003);
  assert.equal(cycles[6].apiFailures, 2);
  assert.equal(cycles[6].startApiCount, 3);

  assert.equal(cycles[7].status, "Degraded");
  const reused = cycles[7].services.find((s) => s.name === "api");
  assert.equal(reused?.status, "Failed");
  assert.match(reused?.error ?? "", /start identity changed/);
  assert.equal(cycles[7].apiFailures, 3);
  assert.equal(cycles[7].startApiCount, 3);
  assert.equal(cycles[7].stopCount, 0);
  assert.deepEqual(
    toArray(raw.processes)
      .map((process) => process.id)
      .sort((a, b) => a - b),
    [200, 9003],
  );
  assert.equal(raw.schema, "media-manager-service-supervision-v3");
  assert.ok(raw.log.some((line) => line.includes("launch-9001") === false));
  assert.ok(raw.log.some((line) => line.includes("probation failed")));
});

test("partial outages recover only the affected service and preserve unrelated or failing work", () => {
  const apiDown = runScenario({
    initialProcesses: [workerProcess(200)],
    initialWorkerPidText: "200",
  });
  assert.equal(apiDown.ok, true, apiDown.error ?? "");
  assert.equal(apiDown.status, "Probation");
  assert.equal(serviceByName(apiDown, "api").status, "Probation");
  assert.equal(serviceByName(apiDown, "api").processId, 9001);
  assert.equal(serviceByName(apiDown, "worker").status, "Adopted");
  assert.equal(serviceByName(apiDown, "worker").processId, 200);
  assert.deepEqual(actionsExceptNoise(apiDown), ["start:api:9001"]);
  assert.deepEqual(
    apiDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [200, 9001],
  );
  assert.deepEqual(apiDown.listeners, [
    { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 9001 },
  ]);
  assert.equal(apiDown.pidFiles.api.value, 9001);
  assert.equal(apiDown.pidFiles.worker.value, 200);
  assert.equal(apiDown.stateWrites, 1);

  const workerDown = runScenario({
    initialProcesses: [apiProcess(100)],
    initialListeners: [{ localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 }],
    initialApiPidText: "100",
  });
  assert.equal(workerDown.ok, true, workerDown.error ?? "");
  assert.equal(workerDown.status, "Probation");
  assert.equal(serviceByName(workerDown, "api").status, "Adopted");
  assert.equal(serviceByName(workerDown, "api").processId, 100);
  assert.equal(serviceByName(workerDown, "worker").status, "Probation");
  assert.equal(serviceByName(workerDown, "worker").processId, 9001);
  assert.deepEqual(actionsExceptNoise(workerDown), ["start:worker:9001"]);
  assert.deepEqual(
    workerDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [100, 9001],
  );
  assert.equal(workerDown.listeners[0].owningProcess, 100);
  assert.equal(workerDown.pidFiles.worker.value, 9001);

  const bothDown = runScenario();
  assert.equal(bothDown.ok, true, bothDown.error ?? "");
  assert.equal(bothDown.status, "Probation");
  assert.equal(serviceByName(bothDown, "api").status, "Probation");
  assert.equal(serviceByName(bothDown, "worker").status, "Probation");
  assert.deepEqual(actionsExceptNoise(bothDown), ["start:api:9001", "start:worker:9002"]);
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
  assert.equal(serviceByName(conflictPlusWorkerDown, "worker").status, "Probation");
  assert.equal(serviceByName(conflictPlusWorkerDown, "worker").processId, 9001);
  assert.deepEqual(actionsExceptNoise(conflictPlusWorkerDown), ["start:worker:9001"]);
  assert.deepEqual(
    conflictPlusWorkerDown.processes.map((process) => process.id).sort((a, b) => a - b),
    [55, 9001],
  );
  assert.equal(conflictPlusWorkerDown.listeners.length, 1);
  assert.equal(conflictPlusWorkerDown.listeners[0].owningProcess, 55);
  const partialState = JSON.parse(conflictPlusWorkerDown.stateRaw ?? "{}") as {
    services: {
      api: { failures: number; nextAttemptEpochSeconds: number };
      worker: { failures: number; nextAttemptEpochSeconds: number; probation: unknown };
    };
  };
  assert.equal(partialState.services.api.failures, 1);
  assert.equal(partialState.services.worker.failures, 0);
  assert.equal(partialState.services.worker.nextAttemptEpochSeconds, 0);
  assert.ok(partialState.services.worker.probation);

  const workerFailsAfterApiRecovery = runScenario({ workerStartMode: "exit" });
  assert.equal(workerFailsAfterApiRecovery.ok, true, workerFailsAfterApiRecovery.error ?? "");
  assert.equal(workerFailsAfterApiRecovery.status, "Degraded");
  assert.equal(serviceByName(workerFailsAfterApiRecovery, "api").status, "Probation");
  assert.equal(serviceByName(workerFailsAfterApiRecovery, "worker").status, "Failed");
  assert.deepEqual(actionsExceptNoise(workerFailsAfterApiRecovery), [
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
      api: { failures: number; probation: unknown };
      worker: { failures: number; nextAttemptEpochSeconds: number };
    };
  };
  assert.equal(failedState.services.api.failures, 0);
  assert.ok(failedState.services.api.probation);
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

test("state parsing carries v1 cooldowns into v2 probation state and rejects corrupt data safely", () => {
  const fixture = defaultFixture({
    now: 1000,
    initialProcesses: [workerProcess(200)],
    initialWorkerPidText: "200",
    initialStateRaw: JSON.stringify({
      schema: "media-manager-service-supervision-v1",
      updatedAtEpochSeconds: 10,
      services: {
        api: { failures: 2, nextAttemptEpochSeconds: 1500 },
        worker: { failures: 0, nextAttemptEpochSeconds: 0 },
      },
    }),
  });
  const body = `
$v1=ConvertFrom-ServiceSupervisionState -Json ([string]$state.stateText)
$v2raw='{"schema":"media-manager-service-supervision-v2","updatedAtEpochSeconds":20,"services":{"api":{"failures":1,"nextAttemptEpochSeconds":2000,"probation":{"processId":42,"startIdentity":"start-42","startedAtEpochSeconds":1000}},"worker":{"failures":0,"nextAttemptEpochSeconds":0,"probation":null}}}'
$v2=ConvertFrom-ServiceSupervisionState -Json $v2raw
$v2json=ConvertTo-ServiceSupervisionStateJson -State $v2
$round=ConvertFrom-Json -InputObject $v2json
$bad=ConvertFrom-ServiceSupervisionState -Json '{not json'
$unknown=ConvertFrom-ServiceSupervisionState -Json '{"schema":"other","services":{"api":{"failures":9}}}'
$cycle=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 180 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$out=[ordered]@{
  v1=[ordered]@{ apiFailures=[int]$v1.services.api.failures; apiNext=[int64]$v1.services.api.nextAttemptEpochSeconds; workerFailures=[int]$v1.services.worker.failures; hasProbation=($null -ne $v1.services.api.probation) }
  v2=[ordered]@{ apiFailures=[int]$v2.services.api.failures; apiNext=[int64]$v2.services.api.nextAttemptEpochSeconds; probationPid=[int]$v2.services.api.probation.processId; probationStart=[string]$v2.services.api.probation.startIdentity; probationStarted=[int64]$v2.services.api.probation.startedAtEpochSeconds }
  round=[ordered]@{ schema=[string]$round.schema; apiFailures=[int]$round.services.api.failures; apiNext=[int64]$round.services.api.nextAttemptEpochSeconds; probationPid=[int]$round.services.api.probation.processId }
  bad=[ordered]@{ apiFailures=[int]$bad.services.api.failures; apiNext=[int64]$bad.services.api.nextAttemptEpochSeconds; hasProbation=($null -ne $bad.services.api.probation) }
  unknown=[ordered]@{ apiFailures=[int]$unknown.services.api.failures }
  cycleStatus=[string]$cycle.Status
  cycleApiStatus=[string](@($cycle.Services | Where-Object { $_.Name -eq 'api' })[0].Status)
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    v1: { apiFailures: number; apiNext: number; workerFailures: number; hasProbation: boolean };
    v2: {
      apiFailures: number;
      apiNext: number;
      probationPid: number;
      probationStart: string;
      probationStarted: number;
    };
    round: { schema: string; apiFailures: number; apiNext: number; probationPid: number };
    bad: { apiFailures: number; apiNext: number; hasProbation: boolean };
    unknown: { apiFailures: number };
    cycleStatus: string;
    cycleApiStatus: string;
  };
  assert.deepEqual(raw.v1, {
    apiFailures: 2,
    apiNext: 1500,
    workerFailures: 0,
    hasProbation: false,
  });
  assert.deepEqual(raw.v2, {
    apiFailures: 1,
    apiNext: 2000,
    probationPid: 42,
    probationStart: "start-42",
    probationStarted: 1000,
  });
  assert.deepEqual(raw.round, {
    schema: "media-manager-service-supervision-v3",
    apiFailures: 1,
    apiNext: 2000,
    probationPid: 42,
  });
  assert.deepEqual(raw.bad, { apiFailures: 0, apiNext: 0, hasProbation: false });
  assert.deepEqual(raw.unknown, { apiFailures: 0 });
  assert.equal(raw.cycleStatus, "Degraded");
  assert.equal(raw.cycleApiStatus, "Cooldown");
});

test("task definition and mocked opt-in registration are idempotent and reject foreign tasks", () => {
  const fixture = defaultFixture();
  const body = `
$base=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -TaskName 'MediaManager.TestSupervision' -UserId 'TEST\\owner' -Adapters $adapters
$changed=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -TaskName 'MediaManager.TestSupervision' -UserId 'TEST\\owner' -IntervalMinutes 5 -WaitForVolumeSeconds 45 -CooldownSeconds 60 -MaxCooldownSeconds 300 -StartupLockTimeoutMilliseconds 250 -ProbationSeconds 45 -Adapters $adapters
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
  @{StartupLockTimeoutMilliseconds=60001},
  @{ProbationSeconds=0},
  @{ProbationSeconds=86401}
)
foreach($case in $invalidCases){
  try{
    $null=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -UserId 'TEST\\owner' -Adapters $adapters @case
    $errors+='none'
  }catch{ $errors+=[string]$_.Exception.Message }
}
$pwshPath=Resolve-ServiceSupervisionPowerShellPath -DeploymentRoot $root -Adapters $adapters
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].exists=$false
$pwshMissing=$null
try{ $null=Resolve-ServiceSupervisionPowerShellPath -DeploymentRoot $root -Adapters $adapters; $pwshMissing='none' }catch{ $pwshMissing=[string]$_.Exception.Message }
$state.deploymentFiles['.tools/pwsh/pwsh.exe'].exists=$true
$isoMinutes=ConvertFrom-ServiceSupervisionIsoDurationSeconds -Text 'PT2M'
$isoDays=ConvertFrom-ServiceSupervisionIsoDurationSeconds -Text 'P3650D'
function New-MockTaskFromDefinition {
  param($definition)
  return [pscustomobject]@{
    TaskName=[string]$definition.TaskName
    Actions=@([pscustomobject]@{ Execute=[string]$definition.Executable; Arguments=[string]$definition.Arguments; WorkingDirectory=[string]$definition.WorkingDirectory })
    Principal=[pscustomobject]@{ UserId=[string]$definition.Principal.UserId; LogonType='Interactive'; RunLevel='Limited' }
    Triggers=@([pscustomobject]@{ Kind='Once'; Enabled=$true; RepetitionIntervalSeconds=[int64]$definition.ExpectedTrigger.RepetitionIntervalSeconds; RepetitionDurationSeconds=[int64]$definition.ExpectedTrigger.RepetitionDurationSeconds })
    Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true; ExecutionTimeLimitSeconds=[int64]$definition.ExecutionTimeLimitSeconds; Priority=[int]$definition.Priority }
    State='Ready'
    Enabled=$true
    Execute=[string]$definition.Executable
    Arguments=[string]$definition.Arguments
    WorkingDirectory=[string]$definition.WorkingDirectory
    UserId=[string]$definition.Principal.UserId
  }
}
$tasks=@{
  'MediaManager.UnattendedStartup'=[pscustomobject]@{
    TaskName='MediaManager.UnattendedStartup'
    Actions=@([pscustomobject]@{ Execute='C:\\existing\\pwsh.exe'; Arguments='-File "'+$root+'\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay'; WorkingDirectory=$root })
    Principal=[pscustomobject]@{ UserId='TEST\\owner'; LogonType='Interactive'; RunLevel='Limited' }
    Triggers=@([pscustomobject]@{ Kind='AtLogOn'; Enabled=$true; RepetitionIntervalSeconds=$null; RepetitionDurationSeconds=$null })
    Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true }
    State='Ready'
    Enabled=$true
    Execute='C:\\existing\\pwsh.exe'
    Arguments='-File "'+$root+'\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay'
    WorkingDirectory=$root
    UserId='TEST\\owner'
  }
}
$taskState=@{ registerCalls=0; unregisterCalls=0; definitions=(New-Object System.Collections.ArrayList); lastRegistered=$null }
$taskAdapters=@{}
foreach($key in $adapters.Keys){ $taskAdapters[$key]=$adapters[$key] }
$taskAdapters['GetTask']={ param($name) if($tasks.ContainsKey([string]$name)){ return $tasks[[string]$name] }; return $null }.GetNewClosure()
$taskAdapters['RegisterTask']={
  param($definition)
  $taskState.registerCalls++
  [void]$taskState.definitions.Add($definition)
  $taskState.lastRegistered=$definition
  $tasks[[string]$definition.TaskName]=New-MockTaskFromDefinition $definition
}.GetNewClosure()
$taskAdapters['UnregisterTask']={ param($name) $taskState.unregisterCalls++; [void]$tasks.Remove([string]$name) }.GetNewClosure()
$taskAdapters['TestPause']={ param($path) return $false }.GetNewClosure()
function Invoke-Register {
  param([int]$interval=2,[int]$waitSeconds=0,[int]$probation=45)
  try{
    $r=Register-ServiceSupervisionTask -DeploymentRoot $root -UserId 'TEST\\owner' -IntervalMinutes $interval -WaitForVolumeSeconds $waitSeconds -ProbationSeconds $probation -Adapters $taskAdapters
    return [ordered]@{ ok=$true; status=$r.Status; error=$null; calls=[int]$taskState.registerCalls; count=@($tasks.Keys).Count }
  }catch{
    return [ordered]@{ ok=$false; status=$null; error=[string]$_.Exception.Message; calls=[int]$taskState.registerCalls; count=@($tasks.Keys).Count }
  }
}
$first=Invoke-Register
$second=Invoke-Register
$updated=Invoke-Register -interval 5 -waitSeconds 30 -probation 45
$updatedAgain=Invoke-Register -interval 5 -waitSeconds 30 -probation 45
$registeredTask=$tasks['MediaManager.ServiceSupervision']
$lastDefinition=$taskState.lastRegistered
$taskStatus=Get-ServiceSupervisionStatus -DeploymentRoot $root -TaskName 'MediaManager.ServiceSupervision' -Adapters $taskAdapters
$taskOwned=(Test-ServiceSupervisionTaskOwned -Existing $registeredTask -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $taskAdapters)
$existingBefore=[string]$tasks['MediaManager.UnattendedStartup'].Arguments
$tasks['MediaManager.ServiceSupervision']=[pscustomobject]@{
  TaskName='MediaManager.ServiceSupervision'
  Actions=@([pscustomobject]@{ Execute='C:\\Windows\\System32\\cmd.exe'; Arguments='/c echo "'+$root+'\\scripts\\service-supervisor.ps1" -DeploymentRoot "'+$root+'" -Run'; WorkingDirectory=$root })
  Principal=[pscustomobject]@{ UserId='TEST\\owner'; LogonType='Interactive'; RunLevel='Limited' }
  Triggers=@([pscustomobject]@{ Kind='Once'; Enabled=$true; RepetitionIntervalSeconds=120; RepetitionDurationSeconds=315360000 })
  Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true }
  State='Ready'
  Enabled=$true
  Execute='C:\\Windows\\System32\\cmd.exe'
  Arguments='/c echo "'+$root+'\\scripts\\service-supervisor.ps1" -DeploymentRoot "'+$root+'" -Run'
  WorkingDirectory=$root
  UserId='TEST\\owner'
}
$taskState.registerCalls=0
$foreignRegister=Invoke-Register
$foreignUnregister=$null
try{
  $null=Unregister-ServiceSupervisionTask -DeploymentRoot $root -Adapters $taskAdapters
  $foreignUnregister=[ordered]@{ ok=$true; error=$null; calls=[int]$taskState.unregisterCalls }
}catch{
  $foreignUnregister=[ordered]@{ ok=$false; error=[string]$_.Exception.Message; calls=[int]$taskState.unregisterCalls }
}
$foreignArguments=[string]$tasks['MediaManager.ServiceSupervision'].Arguments
$null=$tasks.Remove('MediaManager.ServiceSupervision')
$absentUnregister=Unregister-ServiceSupervisionTask -DeploymentRoot $root -Adapters $taskAdapters
$taskState.registerCalls=0
$taskState.unregisterCalls=0
$null=Invoke-Register
$removed=Unregister-ServiceSupervisionTask -DeploymentRoot $root -Adapters $taskAdapters
$removedAgain=Unregister-ServiceSupervisionTask -DeploymentRoot $root -Adapters $taskAdapters
$existingAfter=[string]$tasks['MediaManager.UnattendedStartup'].Arguments
$out=[ordered]@{
  base=[ordered]@{ TaskName=[string]$base.TaskName; DeploymentRoot=[string]$base.DeploymentRoot; Executable=[string]$base.Executable; Arguments=[string]$base.Arguments; WorkingDirectory=[string]$base.WorkingDirectory; ScriptPath=[string]$base.ScriptPath; Trigger=[string]$base.Trigger; RepetitionIntervalSeconds=[int64]$base.RepetitionIntervalSeconds; RepetitionDurationSeconds=[int64]$base.RepetitionDurationSeconds; ProbationSeconds=[int]$base.ProbationSeconds; RunLevel=[string]$base.RunLevel; MultipleInstances=[string]$base.MultipleInstances; UserId=[string]$base.Principal.UserId; LogonType=[string]$base.Principal.LogonType; RunLevelPrincipal=[string]$base.Principal.RunLevel; SettingsEnabled=[bool]$base.Settings.Enabled; StartWhenAvailable=[bool]$base.Settings.StartWhenAvailable; AllowStartIfOnBatteries=[bool]$base.Settings.AllowStartIfOnBatteries; DontStopIfGoingOnBatteries=[bool]$base.Settings.DontStopIfGoingOnBatteries }
  changed=[ordered]@{ IntervalMinutes=[int]$changed.IntervalMinutes; WaitForVolumeSeconds=[int]$changed.WaitForVolumeSeconds; CooldownSeconds=[int]$changed.CooldownSeconds; MaxCooldownSeconds=[int]$changed.MaxCooldownSeconds; StartupLockTimeoutMilliseconds=[int]$changed.StartupLockTimeoutMilliseconds; ProbationSeconds=[int]$changed.ProbationSeconds; RepetitionIntervalSeconds=[int64]$changed.RepetitionIntervalSeconds; Arguments=[string]$changed.Arguments }
  errors=@($errors)
  pwshPath=$pwshPath
  pwshMissing=$pwshMissing
  isoMinutes=$isoMinutes
  isoDays=$isoDays
  first=$first
  second=$second
  updated=$updated
  updatedAgain=$updatedAgain
  registered=[ordered]@{ taskName=[string]$registeredTask.TaskName; enabled=[bool]$registeredTask.Enabled; state=[string]$registeredTask.State; execute=[string]$registeredTask.Actions[0].Execute; arguments=[string]$registeredTask.Actions[0].Arguments; workingDirectory=[string]$registeredTask.Actions[0].WorkingDirectory; userId=[string]$registeredTask.Principal.UserId; logonType=[string]$registeredTask.Principal.LogonType; runLevel=[string]$registeredTask.Principal.RunLevel; triggerKind=[string]$registeredTask.Triggers[0].Kind; triggerInterval=[int64]$registeredTask.Triggers[0].RepetitionIntervalSeconds; triggerDuration=[int64]$registeredTask.Triggers[0].RepetitionDurationSeconds; settingsMultipleInstances=[string]$registeredTask.Settings.MultipleInstances }
  lastDefinition=[ordered]@{ interval=[int]$lastDefinition.IntervalMinutes; probation=[int]$lastDefinition.ProbationSeconds; trigger=[string]$lastDefinition.Trigger; repetitionInterval=[int]$lastDefinition.RepetitionIntervalMinutes }
  status=[ordered]@{ exists=[bool]$taskStatus.Exists; owned=[bool]$taskStatus.Owned; paused=[bool]$taskStatus.Paused; userId=[string]$taskStatus.UserId; arguments=[string]$taskStatus.Arguments; deploymentRoot=[string]$taskStatus.DeploymentRoot }
  taskOwned=[bool]$taskOwned
  existingBefore=$existingBefore
  existingAfter=$existingAfter
  foreignRegister=$foreignRegister
  foreignUnregister=$foreignUnregister
  foreignArguments=$foreignArguments
  absentUnregister=[ordered]@{ status=[string]$absentUnregister.Status; removed=[bool]$absentUnregister.Removed }
  removed=[ordered]@{ status=[string]$removed.Status; removed=[bool]$removed.Removed }
  removedAgain=[ordered]@{ status=[string]$removedAgain.Status; removed=[bool]$removedAgain.Removed }
  unregisterCalls=[int]$taskState.unregisterCalls
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    base: {
      TaskName: string;
      DeploymentRoot: string;
      Executable: string;
      Arguments: string;
      WorkingDirectory: string;
      ScriptPath: string;
      Trigger: string;
      RepetitionIntervalSeconds: number;
      RepetitionDurationSeconds: number;
      ProbationSeconds: number;
      RunLevel: string;
      MultipleInstances: string;
      UserId: string;
      LogonType: string;
      RunLevelPrincipal: string;
      SettingsEnabled: boolean;
      StartWhenAvailable: boolean;
      AllowStartIfOnBatteries: boolean;
      DontStopIfGoingOnBatteries: boolean;
    };
    changed: {
      IntervalMinutes: number;
      WaitForVolumeSeconds: number;
      CooldownSeconds: number;
      MaxCooldownSeconds: number;
      StartupLockTimeoutMilliseconds: number;
      ProbationSeconds: number;
      RepetitionIntervalSeconds: number;
      Arguments: string;
    };
    errors: string[];
    pwshPath: string;
    pwshMissing: string | null;
    isoMinutes: number;
    isoDays: number;
    first: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    second: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    updated: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    updatedAgain: { ok: boolean; status: string; error: string | null; calls: number; count: number };
    registered: {
      taskName: string;
      enabled: boolean;
      state: string;
      execute: string;
      arguments: string;
      workingDirectory: string;
      userId: string;
      logonType: string;
      runLevel: string;
      triggerKind: string;
      triggerInterval: number;
      triggerDuration: number;
      settingsMultipleInstances: string;
    };
    lastDefinition: { interval: number; probation: number; trigger: string; repetitionInterval: number };
    status: {
      exists: boolean;
      owned: boolean;
      paused: boolean;
      userId: string;
      arguments: string;
      deploymentRoot: string;
    };
    taskOwned: boolean;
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
  assert.equal(raw.base.TaskName, "MediaManager.TestSupervision");
  assert.equal(raw.base.DeploymentRoot, memoryRoot);
  assert.equal(raw.base.Executable, `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\conhost.exe`);
  assert.equal(raw.base.WorkingDirectory, memoryRoot);
  assert.equal(raw.base.ScriptPath, `${memoryRoot}\\scripts\\service-supervisor.ps1`);
  assert.equal(raw.base.Trigger, "Once");
  assert.equal(raw.base.RepetitionIntervalSeconds, 300);
  assert.equal(raw.base.RepetitionDurationSeconds, 3650 * 86400);
  assert.equal(raw.base.ProbationSeconds, 60);
  assert.equal(raw.base.RunLevel, "Limited");
  assert.equal(raw.base.MultipleInstances, "IgnoreNew");
  assert.equal(raw.base.UserId, "TEST\\owner");
  assert.equal(raw.base.LogonType, "Interactive");
  assert.equal(raw.base.RunLevelPrincipal, "Limited");
  assert.equal(raw.base.SettingsEnabled, true);
  assert.equal(raw.base.StartWhenAvailable, true);
  assert.equal(raw.base.AllowStartIfOnBatteries, true);
  assert.equal(raw.base.DontStopIfGoingOnBatteries, true);
  assert.ok(raw.base.Arguments.startsWith(`--headless "${memoryPwsh}" -NoLogo -NoProfile -NonInteractive`));
  assert.ok(raw.base.Arguments.includes("-File "));
  assert.ok(raw.base.Arguments.includes(`-DeploymentRoot "${memoryRoot}"`));
  assert.ok(raw.base.Arguments.includes("-Run -IntervalMinutes 5 -WaitForVolumeSeconds 0"));
  assert.ok(raw.base.Arguments.includes("-CooldownSeconds 120 -MaxCooldownSeconds 1800"));
  assert.ok(raw.base.Arguments.includes("-StartupLockTimeoutMilliseconds 1000 -ProbationSeconds 60"));
  assert.equal(raw.changed.IntervalMinutes, 5);
  assert.equal(raw.changed.WaitForVolumeSeconds, 45);
  assert.equal(raw.changed.CooldownSeconds, 60);
  assert.equal(raw.changed.MaxCooldownSeconds, 300);
  assert.equal(raw.changed.StartupLockTimeoutMilliseconds, 250);
  assert.equal(raw.changed.ProbationSeconds, 45);
  assert.equal(raw.changed.RepetitionIntervalSeconds, 300);
  assert.ok(raw.changed.Arguments.includes("-ProbationSeconds 45"));
  assert.equal(raw.errors.length, 12);
  for (const error of raw.errors) assert.match(error, /must be between/);
  assert.equal(raw.pwshPath, memoryPwsh);
  assert.match(raw.pwshMissing ?? "", /Bundled PowerShell 7/);
  assert.equal(raw.isoMinutes, 120);
  assert.equal(raw.isoDays, 3650 * 86400);
  assert.deepEqual(raw.first, { ok: true, status: "Installed", error: null, calls: 1, count: 2 });
  assert.deepEqual(raw.second, { ok: true, status: "Unchanged", error: null, calls: 1, count: 2 });
  assert.deepEqual(raw.updated, { ok: true, status: "Updated", error: null, calls: 2, count: 2 });
  assert.deepEqual(raw.updatedAgain, { ok: true, status: "Unchanged", error: null, calls: 2, count: 2 });
  assert.equal(raw.registered.taskName, "MediaManager.ServiceSupervision");
  assert.equal(raw.registered.enabled, true);
  assert.equal(raw.registered.state, "Ready");
  assert.equal(raw.registered.execute, `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\conhost.exe`);
  assert.equal(raw.registered.userId, "TEST\\owner");
  assert.equal(raw.registered.logonType, "Interactive");
  assert.equal(raw.registered.runLevel, "Limited");
  assert.equal(raw.registered.triggerKind, "Once");
  assert.equal(raw.registered.triggerInterval, 300);
  assert.equal(raw.registered.triggerDuration, 3650 * 86400);
  assert.equal(raw.registered.settingsMultipleInstances, "IgnoreNew");
  assert.equal(raw.lastDefinition.interval, 5);
  assert.equal(raw.lastDefinition.probation, 45);
  assert.equal(raw.lastDefinition.trigger, "Once");
  assert.equal(raw.lastDefinition.repetitionInterval, 5);
  assert.equal(raw.status.exists, true);
  assert.equal(raw.status.owned, true);
  assert.equal(raw.status.paused, false);
  assert.equal(raw.status.userId, "TEST\\owner");
  assert.equal(raw.status.deploymentRoot, memoryRoot);
  assert.equal(raw.status.arguments, raw.registered.arguments);
  assert.equal(raw.taskOwned, true);
  assert.equal(raw.existingBefore, raw.existingAfter);
  assert.ok(raw.existingBefore.includes("unattended-startup.ps1"));
  assert.ok(raw.existingBefore.includes("-IncludeKomgaRelay"));
  assert.equal(raw.foreignRegister.ok, false);
  assert.equal(raw.foreignRegister.calls, 0);
  assert.match(raw.foreignRegister.error ?? "", /not owned by this repository/);
  assert.equal(raw.foreignUnregister.ok, false);
  assert.match(raw.foreignUnregister.error ?? "", /not owned by this repository/);
  assert.ok(raw.foreignArguments.includes("/c echo"));
  assert.deepEqual(raw.absentUnregister, { status: "Absent", removed: false });
  assert.deepEqual(raw.removed, { status: "Removed", removed: true });
  assert.deepEqual(raw.removedAgain, { status: "Absent", removed: false });
  assert.equal(raw.unregisterCalls, 1);
});

test("task ownership rejects spoofed command actions and foreign principals and repairs only owned disabled or drifted tasks", () => {
  const fixture = defaultFixture();
  const body = `
$definition=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -TaskName 'MediaManager.ServiceSupervision' -UserId 'TEST\\owner' -IntervalMinutes 5 -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 1000 -ProbationSeconds 60 -Adapters $adapters
function New-MockTaskFromDefinition {
  param($def)
  return [pscustomobject]@{
    TaskName=[string]$def.TaskName
    Actions=@([pscustomobject]@{ Execute=[string]$def.Executable; Arguments=[string]$def.Arguments; WorkingDirectory=[string]$def.WorkingDirectory })
    Principal=[pscustomobject]@{ UserId=[string]$def.Principal.UserId; LogonType='Interactive'; RunLevel='Limited' }
    Triggers=@([pscustomobject]@{ Kind='Once'; Enabled=$true; RepetitionIntervalSeconds=[int64]$def.ExpectedTrigger.RepetitionIntervalSeconds; RepetitionDurationSeconds=[int64]$def.ExpectedTrigger.RepetitionDurationSeconds })
    Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true; ExecutionTimeLimitSeconds=[int64]$def.ExecutionTimeLimitSeconds; Priority=[int]$def.Priority }
    State='Ready'
    Enabled=$true
    Execute=[string]$def.Executable
    Arguments=[string]$def.Arguments
    WorkingDirectory=[string]$def.WorkingDirectory
    UserId=[string]$def.Principal.UserId
  }
}
$taskState=@{ registerCalls=0; tasks=@{} }
$taskAdapters=@{}
foreach($key in $adapters.Keys){ $taskAdapters[$key]=$adapters[$key] }
$taskAdapters['GetTask']={ param($name) if($taskState.tasks.ContainsKey([string]$name)){ return $taskState.tasks[[string]$name] }; return $null }.GetNewClosure()
$taskAdapters['RegisterTask']={
  param($def)
  $taskState.registerCalls++
  $taskState.tasks[[string]$def.TaskName]=New-MockTaskFromDefinition $def
}.GetNewClosure()
$taskAdapters['UnregisterTask']={ param($name) [void]$taskState.tasks.Remove([string]$name) }.GetNewClosure()
$taskAdapters['TestPause']={ param($path) return $false }.GetNewClosure()
$installed=Register-ServiceSupervisionTask -DeploymentRoot $root -UserId 'TEST\\owner' -Adapters $taskAdapters
$baseTask=New-MockTaskFromDefinition $definition
function Test-OwnedCase {
  param($task)
  return (Test-ServiceSupervisionTaskOwned -Existing $task -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $taskAdapters)
}
function Test-MatchCase {
  param($task)
  return (Test-ServiceSupervisionTaskMatch -Existing $task -Definition $definition)
}
function Invoke-RegisterCase {
  try{
    $r=Register-ServiceSupervisionTask -DeploymentRoot $root -UserId 'TEST\\owner' -Adapters $taskAdapters
    return [ordered]@{ ok=$true; status=$r.Status; error=$null; calls=[int]$taskState.registerCalls; task=$taskState.tasks['MediaManager.ServiceSupervision'] }
  }catch{
    return [ordered]@{ ok=$false; status=$null; error=[string]$_.Exception.Message; calls=[int]$taskState.registerCalls; task=$taskState.tasks['MediaManager.ServiceSupervision'] }
  }
}
function Invoke-UnregisterCase {
  try{
    $r=Unregister-ServiceSupervisionTask -DeploymentRoot $root -Adapters $taskAdapters
    return [ordered]@{ ok=$true; status=$r.Status; error=$null }
  }catch{
    return [ordered]@{ ok=$false; status=$null; error=[string]$_.Exception.Message }
  }
}
$spoofCommand=New-MockTaskFromDefinition $definition
$spoofCommand.Actions[0].Execute='C:\\Windows\\System32\\cmd.exe'
$spoofCommand.Actions[0].Arguments='/c echo "'+$definition.ScriptPath+'" -DeploymentRoot "'+$root+'" -Run'
$spoofCommand.Execute=$spoofCommand.Actions[0].Execute
$spoofCommand.Arguments=$spoofCommand.Actions[0].Arguments
$spoofCommandOwned=(Test-OwnedCase $spoofCommand)
$spoofCommandMatch=(Test-MatchCase $spoofCommand)
$taskState.tasks['MediaManager.ServiceSupervision']=$spoofCommand
$taskState.registerCalls=0
$spoofCommandRegister=(Invoke-RegisterCase)
$spoofCommandUnregister=(Invoke-UnregisterCase)
$spoofCommandPreserved=[string]$taskState.tasks['MediaManager.ServiceSupervision'].Arguments

$spoofCommandArg=New-MockTaskFromDefinition $definition
$spoofCommandArg.Actions[0].Arguments='-NoLogo -NoProfile -Command "echo '+$definition.ScriptPath+'"'
$spoofCommandArg.Arguments=$spoofCommandArg.Actions[0].Arguments
$spoofCommandArgOwned=(Test-OwnedCase $spoofCommandArg)

$foreignPrincipal=New-MockTaskFromDefinition $definition
$foreignPrincipal.Principal.UserId='NT AUTHORITY\\SYSTEM'
$foreignPrincipal.UserId='NT AUTHORITY\\SYSTEM'
$foreignPrincipalOwned=(Test-OwnedCase $foreignPrincipal)
$taskState.tasks['MediaManager.ServiceSupervision']=$foreignPrincipal
$foreignPrincipalRegister=(Invoke-RegisterCase)
$foreignPrincipalPreserved=[string]$taskState.tasks['MediaManager.ServiceSupervision'].Principal.UserId

$elevated=New-MockTaskFromDefinition $definition
$elevated.Principal.RunLevel='Highest'
$elevatedOwned=(Test-OwnedCase $elevated)

$logon=New-MockTaskFromDefinition $definition
$logon.Principal.LogonType='Password'
$logonOwned=(Test-OwnedCase $logon)

$extraAction=New-MockTaskFromDefinition $definition
$extraAction.Actions+= [pscustomobject]@{ Execute='C:\\Windows\\System32\\cmd.exe'; Arguments='/c echo other'; WorkingDirectory='C:\\other' }
$extraActionOwned=(Test-OwnedCase $extraAction)

$disabled=New-MockTaskFromDefinition $definition
$disabled.State='Disabled'
$disabled.Enabled=$false
$disabled.Settings.Enabled=$false
$disabledOwned=(Test-OwnedCase $disabled)
$disabledMatch=(Test-MatchCase $disabled)
$taskState.tasks['MediaManager.ServiceSupervision']=$disabled
$taskState.registerCalls=0
$disabledRepair=(Invoke-RegisterCase)
$disabledAfterRegister=New-MockTaskFromDefinition $definition
$disabledRepairedOwned=(Test-OwnedCase $taskState.tasks['MediaManager.ServiceSupervision'])
$disabledRepairedMatch=(Test-MatchCase $taskState.tasks['MediaManager.ServiceSupervision'])
$disabledRepairCalls=[int]$taskState.registerCalls
$disabledRepairAgain=(Invoke-RegisterCase)

$wrongWorkdir=New-MockTaskFromDefinition $definition
$wrongWorkdir.Actions[0].WorkingDirectory='C:\\other'
$wrongWorkdir.WorkingDirectory='C:\\other'
$wrongWorkdirOwned=(Test-OwnedCase $wrongWorkdir)
$wrongWorkdirMatch=(Test-MatchCase $wrongWorkdir)
$wrongWorkdirTasks=@{ 'MediaManager.ServiceSupervision'=$wrongWorkdir }
$taskState.tasks=$wrongWorkdirTasks
$taskState.registerCalls=0
$wrongWorkdirRepair=(Invoke-RegisterCase)
$wrongWorkdirMatchAfter=(Test-MatchCase $taskState.tasks['MediaManager.ServiceSupervision'])

$wrongTrigger=New-MockTaskFromDefinition $definition
$wrongTrigger.Triggers[0].RepetitionIntervalSeconds=600
$wrongTriggerOwned=(Test-OwnedCase $wrongTrigger)
$wrongTriggerMatch=(Test-MatchCase $wrongTrigger)
$taskState.tasks=@{ 'MediaManager.ServiceSupervision'=$wrongTrigger }
$taskState.registerCalls=0
$wrongTriggerRepair=(Invoke-RegisterCase)
$wrongTriggerMatchAfter=(Test-MatchCase $taskState.tasks['MediaManager.ServiceSupervision'])

$wrongSettings=New-MockTaskFromDefinition $definition
$wrongSettings.Settings.MultipleInstances='Parallel'
$wrongSettings.Settings.StartWhenAvailable=$false
$wrongSettings.Settings.AllowStartIfOnBatteries=$false
$wrongSettingsOwned=(Test-OwnedCase $wrongSettings)
$wrongSettingsMatch=(Test-MatchCase $wrongSettings)
$taskState.tasks=@{ 'MediaManager.ServiceSupervision'=$wrongSettings }
$taskState.registerCalls=0
$wrongSettingsRepair=(Invoke-RegisterCase)
$wrongSettingsMatchAfter=(Test-MatchCase $taskState.tasks['MediaManager.ServiceSupervision'])

$driftedArgs=New-MockTaskFromDefinition $definition
$driftedArgs.Actions[0].Arguments=([string]$definition.Arguments -replace ' -ProbationSeconds 60',' -ProbationSeconds 5')
$driftedArgs.Arguments=$driftedArgs.Actions[0].Arguments
$driftedArgsOwned=(Test-OwnedCase $driftedArgs)
$driftedArgsMatch=(Test-MatchCase $driftedArgs)
$taskState.tasks=@{ 'MediaManager.ServiceSupervision'=$driftedArgs }
$taskState.registerCalls=0
$driftedArgsRepair=(Invoke-RegisterCase)
$driftedArgsMatchAfter=(Test-MatchCase $taskState.tasks['MediaManager.ServiceSupervision'])

$taskState.tasks=@{ 'MediaManager.ServiceSupervision'=$disabled }
$disabledUnregister=(Invoke-UnregisterCase)
$taskState.tasks=@{ 'MediaManager.ServiceSupervision'=$spoofCommand }
$spoofUnregisterAgain=(Invoke-UnregisterCase)
$out=[ordered]@{
  installedStatus=[string]$installed.Status
  baseOwned=(Test-OwnedCase $baseTask)
  baseMatch=(Test-MatchCase $baseTask)
  spoofCommand=[ordered]@{ owned=[bool]$spoofCommandOwned; match=[bool]$spoofCommandMatch; register=$spoofCommandRegister; unregister=$spoofCommandUnregister; preserved=$spoofCommandPreserved }
  spoofCommandArgOwned=[bool]$spoofCommandArgOwned
  foreignPrincipal=[ordered]@{ owned=[bool]$foreignPrincipalOwned; register=$foreignPrincipalRegister; preserved=$foreignPrincipalPreserved }
  elevatedOwned=[bool]$elevatedOwned
  logonOwned=[bool]$logonOwned
  extraActionOwned=[bool]$extraActionOwned
  disabled=[ordered]@{ owned=[bool]$disabledOwned; match=[bool]$disabledMatch; repairStatus=[string]$disabledRepair.status; repairCalls=$disabledRepairCalls; repairedOwned=[bool]$disabledRepairedOwned; repairedMatch=[bool]$disabledRepairedMatch; repairAgain=[string]$disabledRepairAgain.status; stateAfter=[string]$taskState.tasks['MediaManager.ServiceSupervision'].State }
  wrongWorkdir=[ordered]@{ owned=[bool]$wrongWorkdirOwned; match=[bool]$wrongWorkdirMatch; repairStatus=[string]$wrongWorkdirRepair.status; matchAfter=[bool]$wrongWorkdirMatchAfter }
  wrongTrigger=[ordered]@{ owned=[bool]$wrongTriggerOwned; match=[bool]$wrongTriggerMatch; repairStatus=[string]$wrongTriggerRepair.status; matchAfter=[bool]$wrongTriggerMatchAfter }
  wrongSettings=[ordered]@{ owned=[bool]$wrongSettingsOwned; match=[bool]$wrongSettingsMatch; repairStatus=[string]$wrongSettingsRepair.status; matchAfter=[bool]$wrongSettingsMatchAfter }
  driftedArgs=[ordered]@{ owned=[bool]$driftedArgsOwned; match=[bool]$driftedArgsMatch; repairStatus=[string]$driftedArgsRepair.status; matchAfter=[bool]$driftedArgsMatchAfter }
  disabledUnregister=$disabledUnregister
  spoofUnregisterAgain=$spoofUnregisterAgain
}`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    installedStatus: string;
    baseOwned: boolean;
    baseMatch: boolean;
    spoofCommand: {
      owned: boolean;
      match: boolean;
      register: { ok: boolean; status: string | null; error: string | null; calls: number };
      unregister: { ok: boolean; status: string | null; error: string | null };
      preserved: string;
    };
    spoofCommandArgOwned: boolean;
    foreignPrincipal: {
      owned: boolean;
      register: { ok: boolean; status: string | null; error: string | null; calls: number };
      preserved: string;
    };
    elevatedOwned: boolean;
    logonOwned: boolean;
    extraActionOwned: boolean;
    disabled: {
      owned: boolean;
      match: boolean;
      repairStatus: string;
      repairCalls: number;
      repairedOwned: boolean;
      repairedMatch: boolean;
      repairAgain: string;
    };
    wrongWorkdir: { owned: boolean; match: boolean; repairStatus: string; matchAfter: boolean };
    wrongTrigger: { owned: boolean; match: boolean; repairStatus: string; matchAfter: boolean };
    wrongSettings: { owned: boolean; match: boolean; repairStatus: string; matchAfter: boolean };
    driftedArgs: { owned: boolean; match: boolean; repairStatus: string; matchAfter: boolean };
    disabledUnregister: { ok: boolean; status: string | null; error: string | null };
    spoofUnregisterAgain: { ok: boolean; status: string | null; error: string | null };
  };
  assert.equal(raw.installedStatus, "Installed");
  assert.equal(raw.baseOwned, true);
  assert.equal(raw.baseMatch, true);
  assert.equal(raw.spoofCommand.owned, false);
  assert.equal(raw.spoofCommand.match, false);
  assert.equal(raw.spoofCommand.register.ok, false);
  assert.match(raw.spoofCommand.register.error ?? "", /not owned by this repository/);
  assert.equal(raw.spoofCommand.register.calls, 0);
  assert.equal(raw.spoofCommand.unregister.ok, false);
  assert.match(raw.spoofCommand.unregister.error ?? "", /not owned by this repository/);
  assert.ok(raw.spoofCommand.preserved.includes("/c echo"));
  assert.equal(raw.spoofCommandArgOwned, false);
  assert.equal(raw.foreignPrincipal.owned, false);
  assert.equal(raw.foreignPrincipal.register.ok, false);
  assert.match(raw.foreignPrincipal.register.error ?? "", /not owned by this repository/);
  assert.equal(raw.foreignPrincipal.preserved, "NT AUTHORITY\\SYSTEM");
  assert.equal(raw.elevatedOwned, false);
  assert.equal(raw.logonOwned, false);
  assert.equal(raw.extraActionOwned, false);
  assert.equal(raw.disabled.owned, true);
  assert.equal(raw.disabled.match, false);
  assert.equal(raw.disabled.repairStatus, "Updated");
  assert.equal(raw.disabled.repairCalls, 1);
  assert.equal(raw.disabled.repairedOwned, true);
  assert.equal(raw.disabled.repairedMatch, true);
  assert.equal(raw.disabled.repairAgain, "Unchanged");
  assert.equal(raw.wrongWorkdir.owned, true);
  assert.equal(raw.wrongWorkdir.match, false);
  assert.equal(raw.wrongWorkdir.repairStatus, "Updated");
  assert.equal(raw.wrongWorkdir.matchAfter, true);
  assert.equal(raw.wrongTrigger.owned, true);
  assert.equal(raw.wrongTrigger.match, false);
  assert.equal(raw.wrongTrigger.repairStatus, "Updated");
  assert.equal(raw.wrongTrigger.matchAfter, true);
  assert.equal(raw.wrongSettings.owned, true);
  assert.equal(raw.wrongSettings.match, false);
  assert.equal(raw.wrongSettings.repairStatus, "Updated");
  assert.equal(raw.wrongSettings.matchAfter, true);
  assert.equal(raw.driftedArgs.owned, true);
  assert.equal(raw.driftedArgs.match, false);
  assert.equal(raw.driftedArgs.repairStatus, "Updated");
  assert.equal(raw.driftedArgs.matchAfter, true);
  assert.equal(raw.disabledUnregister.ok, true);
  assert.equal(raw.disabledUnregister.status, "Removed");
  assert.equal(raw.spoofUnregisterAgain.ok, false);
});

test("supervision and startup scripts stay API/worker-only, use pinned deployment identity and parse cleanly in every test shell", () => {
  const source = readFileSync(supervisorPath, "utf8");
  assert.match(source, /Start-RecoveryService/);
  assert.match(source, /Wait-RecoveryVolume/);
  assert.match(source, /Enter-RecoveryLock/);
  assert.match(source, /Assert-ServiceSupervisionDeployment/);
  assert.match(source, /Register-ServiceSupervisionDeployment/);
  assert.match(source, /Get-RecoveryDeploymentLaunchIdentity/);
  assert.match(source, /GetDeploymentPathState/);
  assert.match(source, /Probation/);
  assert.match(source, /Invoke-ServiceSupervisionTransition/);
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
  assert.match(
    source,
    /Start-RecoveryDetachedProcess -FilePath \$servicePath -Arguments \$service\.LaunchArguments -WorkingDirectory \$serviceWorking -StandardOutputPath \$service\.OutputLog -StandardErrorPath \$service\.ErrorLog/,
  );
  assert.match(source, /Push-Location -LiteralPath \$rootPath/);
  assert.equal(source.includes("Get-Command node.exe"), false);
  assert.equal(source.includes("Get-Command pwsh.exe"), false);
  assert.equal(source.includes("FindPowerShell"), false);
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
  ]) {
    assert.equal(source.includes(forbidden), false, `Unexpected reference: ${forbidden}`);
  }
  const startSource = readFileSync(startPath, "utf8");
  const recoverySource = readFileSync(recoveryPath, "utf8");
  assert.match(source, /Name='web-chat'/);
  assert.match(source, /WebChatArguments/);
  assert.match(startSource, /Get-RecoveryDeploymentLaunchIdentity/);
  assert.match(startSource, /Assert-RecoveryDeploymentRoleAvailable/);
  assert.match(startSource, /Refusing to build into a pinned snapshot/);
  assert.match(startSource, /-ProcessMatcher \$Matcher/);
  assert.match(startSource, /Test-RecoveryWebChatConfigured/);
  assert.match(startSource, /Test-RecoveryWebChatSupported/);
  assert.match(startSource, /-Name 'web-chat'/);
  assert.match(startSource, /-Port 3220/);
  assert.match(startSource, /http:\/\/127\.0\.0\.1:3220\/healthz/);
  assert.match(startSource, /AllowedListenerAddresses @\('127\.0\.0\.1'\)/);
  assert.match(startSource, /Web chat did not start:/);
  assert.match(startSource, /Web chat not started: WEB_CHAT_ORIGIN is not configured\./);
  assert.match(recoverySource, /function Test-RecoveryWebChatConfigured/);
  assert.match(recoverySource, /function Test-RecoveryWebChatSupported/);
  assert.match(recoverySource, /web-chat start/);
  assert.match(recoverySource, /3220/);
  assert.match(recoverySource, /-Transition/);
  assert.match(startSource, /-Arguments \$apiLaunchIdentity\.LaunchArguments/);
  assert.match(startSource, /-Arguments \$workerLaunchIdentity\.LaunchArguments/);
  assert.match(recoverySource, /different executable/);
  assert.match(
    recoverySource,
    /ambiguous \$\{?\w*\}? deployment arguments|ambiguous .* deployment arguments/,
  );
  const script = `${driverPrefix()}
$failed=@()
$files=@(${psQuote(supervisorPath)},${psQuote(startPath)},${psQuote(recoveryPath)},${psQuote(resolve(projectRoot, "scripts/detached-launch.ps1"))})
foreach($file in $files){
  $tokens=$null
  $errors=$null
  [void][System.Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
  if($errors.Count -gt 0){ $failed += @($errors | ForEach-Object { [IO.Path]::GetFileName($file)+': '+$_.Message }) }
}
Write-Output ('RESULT:' + (ConvertTo-Json @{ failed=@($failed) } -Compress -Depth 5))
`;
  const parsed = JSON.parse(runPowerShell(script)) as { failed: string[] | string };
  assert.deepEqual(toArray(parsed.failed), []);
});

test("dependency outage simulation blocks launches, honors repeated-check cooldown and persists bounded outage/recovery events across launcher runs", () => {
  const fixture = defaultFixture({
    now: 1000,
    cooldownSeconds: 60,
    maxCooldownSeconds: 150,
    probationSeconds: 30,
    startupLockTimeoutMs: 0,
  });
  const body = `
$calls=New-Object System.Collections.ArrayList
$mode=@{ postgres='down'; redis='down' }
$adapters['GetDependencies']={ param($rootPath) return @([pscustomobject]@{Name='postgres';Order=10},[pscustomobject]@{Name='redis';Order=20}) }.GetNewClosure()
$adapters['InvokeDependency']={ param($definition,$rootPath)
  $name=[string]$definition.Name
  [void]$calls.Add($name)
  if([string]$mode[$name] -eq 'down'){ throw ($name+' unavailable: '+('x'*260)) }
  $status='Adopted'
  $processId=$null
  $started=$false
  if($name -eq 'redis'){ $status='Started'; $processId=500; $started=$true }
  return [pscustomobject]@{ Name=$name; Status=$status; ProcessId=$processId; Started=$started; Healthy=$true; Attempts=1 }
}.GetNewClosure()
$cycles=(New-Object System.Collections.ArrayList)
function Invoke-DepCycle {
  param([int64]$Now,[string]$PostgresMode,[string]$RedisMode)
  $state.now=$Now
  $mode['postgres']=$PostgresMode
  $mode['redis']=$RedisMode
  $result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 150 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
  $services=@()
  foreach($svc in @($result.Services)){
    $services += [ordered]@{ name=[string]$svc.Name; status=[string]$svc.Status; error=$svc.Error; cooldown=$svc.CooldownUntilEpochSeconds }
  }
  $stateText=$null
  $stateParsed=$null
  if($null -ne $state.stateText){
    $stateText=[string]$state.stateText
    try{$stateParsed=ConvertFrom-Json -InputObject $stateText}catch{$stateParsed=$null}
  }
  $events=@()
  if($null -ne $stateParsed -and $null -ne $stateParsed.events){
    foreach($ev in @($stateParsed.events)){
      $events += [ordered]@{ service=[string]$ev.service; kind=[string]$ev.kind; at=[int64]$ev.atEpochSeconds; reason=[string]$ev.reason }
    }
  }
  $pgFailures=-1; $pgNext=-1; $redisFailures=-1; $redisNext=-1
  if($null -ne $stateParsed){
    if($null -ne $stateParsed.services.postgres){ $pgFailures=[int]$stateParsed.services.postgres.failures; $pgNext=[int64]$stateParsed.services.postgres.nextAttemptEpochSeconds }
    if($null -ne $stateParsed.services.redis){ $redisFailures=[int]$stateParsed.services.redis.failures; $redisNext=[int64]$stateParsed.services.redis.nextAttemptEpochSeconds }
  }
  [void]$cycles.Add([ordered]@{
    status=[string]$result.Status
    services=@($services)
    calls=@($calls.ToArray())
    actions=@($state.actions.ToArray())
    stateText=$stateText
    events=@($events)
    pgFailures=$pgFailures
    pgNext=$pgNext
    redisFailures=$redisFailures
    redisNext=$redisNext
  })
}
Invoke-DepCycle -Now 1000 -PostgresMode 'down' -RedisMode 'down'
Invoke-DepCycle -Now 1030 -PostgresMode 'down' -RedisMode 'down'
Invoke-DepCycle -Now 1060 -PostgresMode 'up' -RedisMode 'down'
Invoke-DepCycle -Now 1180 -PostgresMode 'up' -RedisMode 'up'
$out=[ordered]@{ cycles=@($cycles); finalStateText=[string]$state.stateText; finalActions=@($state.actions.ToArray()); finalLogs=@($state.log.ToArray()) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 16))
`;
  const first = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    cycles: {
      status: string;
      services: { name: string; status: string; error: string | null; cooldown: number | null }[];
      calls: string[];
      actions: string[];
      stateText: string | null;
      events: { service: string; kind: string; at: number; reason: string }[];
      pgFailures: number;
      pgNext: number;
      redisFailures: number;
      redisNext: number;
    }[];
    finalStateText: string;
    finalActions: string[];
    finalLogs: string[];
  };
  const cycle1 = first.cycles[0];
  assert.equal(cycle1.status, "Degraded");
  assert.deepEqual(cycle1.calls, ["postgres", "redis"]);
  assert.deepEqual(cycle1.actions.filter((action) => action.startsWith("start:")), []);
  assert.equal(cycle1.services.find((s) => s.name === "api")?.status, "Blocked");
  assert.equal(cycle1.services.find((s) => s.name === "worker")?.status, "Blocked");
  const pgFailure = cycle1.services.find((s) => s.name === "postgres");
  const redisFailure = cycle1.services.find((s) => s.name === "redis");
  assert.equal(pgFailure?.status, "Failed");
  assert.equal(redisFailure?.status, "Failed");
  assert.equal(pgFailure?.cooldown, 1060);
  assert.ok((pgFailure?.error ?? "").length <= 200);
  assert.equal(cycle1.events.map((e) => `${e.service}:${e.kind}@${e.at}`).join(","), "postgres:outage@1000,redis:outage@1000");
  assert.ok(cycle1.events.every((e) => e.reason.length <= 200));
  assert.equal(cycle1.pgFailures, 1);
  assert.equal(cycle1.pgNext, 1060);
  assert.equal(cycle1.redisFailures, 1);
  assert.equal(cycle1.redisNext, 1060);

  const cycle2 = first.cycles[1];
  assert.equal(cycle2.status, "Degraded");
  assert.deepEqual(cycle2.calls, ["postgres", "redis"]);
  assert.deepEqual(cycle2.actions.filter((action) => action.startsWith("start:")), []);
  assert.equal(cycle2.services.find((s) => s.name === "postgres")?.status, "Cooldown");
  assert.equal(cycle2.services.find((s) => s.name === "redis")?.status, "Cooldown");
  assert.equal(cycle2.events.length, 2);

  const cycle3 = first.cycles[2];
  assert.equal(cycle3.status, "Degraded");
  assert.deepEqual(cycle3.calls, ["postgres", "redis", "postgres", "redis"]);
  assert.deepEqual(cycle3.actions.filter((action) => action.startsWith("start:")), []);
  assert.equal(cycle3.services.find((s) => s.name === "postgres")?.status, "Recovered");
  assert.equal(cycle3.services.find((s) => s.name === "redis")?.status, "Failed");
  assert.equal(cycle3.services.find((s) => s.name === "worker")?.status, "Blocked");
  assert.equal(cycle3.pgFailures, 0);
  assert.equal(cycle3.pgNext, 0);
  assert.equal(cycle3.redisFailures, 2);
  assert.equal(cycle3.redisNext, 1180);
  assert.equal(cycle3.events.map((e) => `${e.service}:${e.kind}@${e.at}`).join(","), "postgres:outage@1000,redis:outage@1000,postgres:recovery@1060");
  assert.ok(cycle3.stateText);

  const cycle4 = first.cycles[3];
  assert.equal(cycle4.status, "Probation");
  assert.deepEqual(cycle4.calls, ["postgres", "redis", "postgres", "redis", "postgres", "redis"]);
  assert.equal(cycle4.services.find((s) => s.name === "redis")?.status, "Recovered");
  assert.equal(cycle4.services.find((s) => s.name === "api")?.status, "Probation");
  assert.equal(cycle4.services.find((s) => s.name === "worker")?.status, "Probation");
  assert.deepEqual(cycle4.actions.filter((action) => action.startsWith("start:")), [
    "start:api:9001",
    "start:worker:9002",
  ]);
  assert.equal(cycle4.events.map((e) => `${e.service}:${e.kind}@${e.at}`).join(","), "postgres:outage@1000,redis:outage@1000,postgres:recovery@1060,redis:recovery@1180");
  assert.ok(first.finalLogs.some((line) => line.includes("postgres recovered after 60s")));
  assert.ok(first.finalLogs.some((line) => line.includes("redis recovered after 180s")));

  const persistedState = String(cycle3.stateText);
  const launcherExitFixture = defaultFixture({
    now: 1180,
    cooldownSeconds: 60,
    maxCooldownSeconds: 150,
    probationSeconds: 30,
    startupLockTimeoutMs: 0,
    initialStateRaw: persistedState,
  });
  const launcherExitBody = `
$mode=@{ postgres='up'; redis='up' }
$adapters['GetDependencies']={ param($rootPath) return @([pscustomobject]@{Name='postgres';Order=10},[pscustomobject]@{Name='redis';Order=20}) }.GetNewClosure()
$adapters['InvokeDependency']={ param($definition,$rootPath)
  $name=[string]$definition.Name
  if([string]$mode[$name] -eq 'down'){ throw ($name+' unavailable') }
  return [pscustomobject]@{ Name=$name; Status='Adopted'; ProcessId=$null; Started=$false; Healthy=$true; Attempts=1 }
}.GetNewClosure()
$result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 60 -MaxCooldownSeconds 150 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$parsed=ConvertFrom-Json -InputObject ([string]$state.stateText)
$events=@()
foreach($ev in @($parsed.events)){ $events += [ordered]@{ service=[string]$ev.service; kind=[string]$ev.kind; at=[int64]$ev.atEpochSeconds } }
$services=@()
foreach($svc in @($result.Services)){ $services += [ordered]@{ name=[string]$svc.Name; status=[string]$svc.Status } }
$out=[ordered]@{
  status=[string]$result.Status
  services=@($services)
  events=@($events)
  redisFailures=[int]$parsed.services.redis.failures
  redisOutage=$parsed.services.redis.outage
  redisRecoveryAt=[int64]$parsed.services.redis.lastRecovery.atEpochSeconds
  actions=@($state.actions.ToArray())
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 14))
`;
  const relaunched = JSON.parse(runPowerShell(scenarioScript(launcherExitFixture, launcherExitBody))) as {
    status: string;
    services: { name: string; status: string }[];
    events: { service: string; kind: string; at: number }[];
    redisFailures: number;
    redisOutage: unknown;
    redisRecoveryAt: number;
    actions: string[];
  };
  assert.equal(relaunched.status, "Probation");
  assert.equal(relaunched.services.find((s) => s.name === "redis")?.status, "Recovered");
  assert.equal(relaunched.redisFailures, 0);
  assert.equal(relaunched.redisOutage, null);
  assert.equal(relaunched.redisRecoveryAt, 1180);
  assert.deepEqual(
    relaunched.events.map((e) => `${e.service}:${e.kind}@${e.at}`),
    ["postgres:outage@1000", "redis:outage@1000", "postgres:recovery@1060", "redis:recovery@1180"],
  );
  assert.deepEqual(
    relaunched.actions.filter((action) => action.startsWith("start:")),
    ["start:api:9001", "start:worker:9002"],
  );
});

test("managed dependency definitions keep startup order and gate indexers and relay on existing configuration or opt-in", () => {
  const base = mkdtempSync(join(tmpdir(), "mm-dependency-defs-"));
  try {
    const root = join(base, "repo with spaces");
    mkdirSync(join(root, ".runtime", "indexer"), { recursive: true });
    const script = `${driverPrefix()}
$root=${psQuote(root)}
$empty=@(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $root -Adapters @{ GetUnattendedStartupTask={ param($name) return $null }.GetNewClosure() })
Write-Output ('RESULT:' + (ConvertTo-Json @{ names=@($empty | ForEach-Object { [string]$_.Name }) } -Compress))
`;
    const defaults = JSON.parse(runPowerShell(script)) as { names: string[] };
    assert.deepEqual(defaults.names, ["postgres", "redis", "komga", "qbittorrent"]);

    writeFileSync(join(root, ".runtime", "indexer", "config.xml"), "<Config />");
    writeFileSync(join(root, ".runtime", "komga-relay.pid"), "55");
    const withIndexersAndRelay = `${driverPrefix()}
$root=${psQuote(root)}
$defs=@(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $root -Adapters @{ GetUnattendedStartupTask={ param($name) return $null }.GetNewClosure() })
Write-Output ('RESULT:' + (ConvertTo-Json @{ names=@($defs | ForEach-Object { [string]$_.Name }) } -Compress))
`;
    const configured = JSON.parse(runPowerShell(withIndexersAndRelay)) as { names: string[] };
    assert.deepEqual(configured.names, [
      "postgres",
      "redis",
      "flaresolverr",
      "prowlarr",
      "komga",
      "qbittorrent",
      "komga-relay",
    ]);

    rmSync(join(root, ".runtime", "komga-relay.pid"), { force: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "unattended-startup.ps1"), "# fixture\n");
    const taskOptIn = `${driverPrefix()}
$root=${psQuote(root)}
$task=[pscustomobject]@{ Actions=@([pscustomobject]@{ Arguments='-NoLogo -NoProfile -File "'+$root+'\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay' }) }
$defs=@(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $root -Adapters @{ GetUnattendedStartupTask={ param($name) return $task }.GetNewClosure() })
Write-Output ('RESULT:' + (ConvertTo-Json @{ names=@($defs | ForEach-Object { [string]$_.Name }) } -Compress))
`;
    const optedIn = JSON.parse(runPowerShell(taskOptIn)) as { names: string[] };
    assert.equal(optedIn.names.includes("komga-relay"), true);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("PostgreSQL listener ownership requires quoted relative cluster path proven by expected postmaster.pid", () => {
  const script = `${driverPrefix()}
$expected='C:\\repo\\.tools\\pgsql\\bin\\postgres.exe'
$processes=@{
  700=[pscustomobject]@{ Id=700; Path=$expected; CommandLine='"C:/repo/.tools/pgsql/bin/postgres.exe"  -D ".runtime/pg"  ' }
  701=[pscustomobject]@{ Id=701; Path='C:\\other\\postgres.exe'; CommandLine='C:\\other\\postgres.exe -D ".runtime/pg"' }
  702=[pscustomobject]@{ Id=702; Path=$expected; CommandLine=('"'+$expected+'" -D C:\\other\\pg') }
  703=[pscustomobject]@{ Id=703; Path=$expected; CommandLine=('"'+$expected+'" -D ".runtime/other"') }
  704=[pscustomobject]@{ Id=704; Path=$expected; CommandLine=('"'+$expected+'" --fake .runtime/pg') }
  705=[pscustomobject]@{ Id=705; Path=$expected; CommandLine=('"'+$expected+'" -D ".runtime/pg/../other"') }
  706=[pscustomobject]@{ Id=706; Path=$expected; CommandLine=('"'+$expected+'" -D ".runtime/pg"') }
  707=[pscustomobject]@{ Id=707; Path=$expected; CommandLine=('"'+$expected+'" -D ".runtime/pg"') }
}
$getProcess={ param($processId) if($processes.ContainsKey([int]$processId)){ return $processes[[int]$processId] }; return $null }.GetNewClosure()
function Check([object[]]$listeners,[int]$postmasterPid=700,[string]$postmasterData='C:/repo/.runtime/pg',[string]$postmasterPort='15432',[object[]]$postmasterLines=$null,[bool]$postmasterExists=$true){
  $adapters=@{ ReadPostgresPostmasterPid={ param($path)
    if(-not $postmasterExists){ return $null }
    if($null -ne $postmasterLines){ return @($postmasterLines) }
    return @([string]$postmasterPid,$postmasterData,'',[string]$postmasterPort)
  }.GetNewClosure() }
  $result=Test-RecoveryPostgresListenerOwnership -Listeners $listeners -GetProcess $getProcess -ExpectedPath $expected -DataDirectory 'C:\\repo\\.runtime\\pg' -Adapters $adapters
  return [ordered]@{ present=[bool]$result.Present; valid=[bool]$result.Valid; owner=$result.OwnerId; detail=$result.Detail }
}
$out=[ordered]@{
  none=(Check @())
  quotedRelative=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 }))
  nonloopback=(Check @([pscustomobject]@{ LocalAddress='0.0.0.0'; LocalPort=15432; OwningProcess=700 }))
  duplicate=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 },[pscustomobject]@{ LocalAddress='::1'; LocalPort=15432; OwningProcess=701 }))
  foreign=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=701 }))
  absoluteOther=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=702 }))
  relativeOther=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=703 }))
  arbitrarySuffix=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=704 }))
  traversalSuffix=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=705 }))
  pidMismatch=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=706 }) 999 'C:/repo/.runtime/pg')
  dataMismatch=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=707 }) 707 'C:/repo/.runtime/other')
  absentPid=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 }) 700 'C:/repo/.runtime/pg' '15432' $null $false)
  missingPort=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 }) 700 'C:/repo/.runtime/pg' '15432' @('700','C:/repo/.runtime/pg'))
  malformedPort=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 }) 700 'C:/repo/.runtime/pg' 'not-a-port')
  wrongPort=(Check @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=15432; OwningProcess=700 }) 700 'C:/repo/.runtime/pg' '5432')
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
  const raw = JSON.parse(runPowerShell(script)) as Record<
    string,
    { present: boolean; valid: boolean; owner: number | null; detail: string | null }
  >;
  assert.equal(raw.none.present, false);
  assert.equal(raw.none.valid, true);
  assert.equal(raw.quotedRelative.present, true);
  assert.equal(raw.quotedRelative.valid, true, raw.quotedRelative.detail ?? "");
  assert.equal(raw.quotedRelative.owner, 700);
  assert.equal(raw.nonloopback.valid, false);
  assert.match(raw.nonloopback.detail ?? "", /not loopback/);
  assert.equal(raw.duplicate.valid, false);
  assert.match(raw.duplicate.detail ?? "", /multiple listener owners/);
  assert.equal(raw.foreign.valid, false);
  assert.match(raw.foreign.detail ?? "", /managed PostgreSQL/);
  assert.equal(raw.absoluteOther.valid, false);
  assert.match(raw.absoluteOther.detail ?? "", /another PostgreSQL cluster/);
  assert.equal(raw.relativeOther.valid, false);
  assert.match(raw.relativeOther.detail ?? "", /another relative PostgreSQL cluster/);
  assert.equal(raw.arbitrarySuffix.valid, false);
  assert.match(raw.arbitrarySuffix.detail ?? "", /lacks one managed -D/);
  assert.equal(raw.traversalSuffix.valid, false);
  assert.match(raw.traversalSuffix.detail ?? "", /another relative PostgreSQL cluster/);
  assert.equal(raw.pidMismatch.valid, false);
  assert.match(raw.pidMismatch.detail ?? "", /PID does not match/);
  assert.equal(raw.dataMismatch.valid, false);
  assert.match(raw.dataMismatch.detail ?? "", /data directory does not match/);
  assert.equal(raw.absentPid.valid, false);
  assert.match(raw.absentPid.detail ?? "", /postmaster\.pid missing or invalid/);
  assert.equal(raw.missingPort.valid, false);
  assert.match(raw.missingPort.detail ?? "", /port is missing or invalid/);
  assert.equal(raw.malformedPort.valid, false);
  assert.match(raw.malformedPort.detail ?? "", /port is missing or invalid/);
  assert.equal(raw.wrongPort.valid, false);
  assert.match(raw.wrongPort.detail ?? "", /port does not match 15432/);
});

test("real layout fixture aligns sign-in startup and supervisor on pinned snapshot root and canonical verified shared runtime", () => {
  const fixture = createDisposableRepo("", false);
  try {
    mkdirSync(join(fixture.repo, ".tools", "Prowlarr"), { recursive: true });
    writeFileSync(join(fixture.repo, ".tools", "Prowlarr", "Prowlarr.Console.exe"), "fixture prowlarr\n");
    writeFileSync(join(fixture.repo, ".tools", "qbittorrent.exe"), "fixture qbittorrent\n");
    mkdirSync(join(fixture.repo, ".runtime", "indexer"), { recursive: true });
    writeFileSync(
      join(fixture.repo, ".runtime", "indexer", "config.xml"),
      "<Config><BindAddress>127.0.0.1</BindAddress><Port>9696</Port><ApiKey>0123456789abcdef0123456789abcdef</ApiKey><AuthenticationMethod>Forms</AuthenticationMethod><AuthenticationRequired>Enabled</AuthenticationRequired></Config>",
    );
    mkdirSync(join(fixture.repo, ".runtime", "qbittorrent", "qBittorrent", "config"), { recursive: true });
    writeFileSync(
      join(fixture.repo, ".runtime", "qbittorrent", "qBittorrent", "config", "qBittorrent.ini"),
      "[Preferences]\n",
    );
    writeFileSync(join(fixture.repo, ".runtime", "qbittorrent", "password"), "fixture-secret-not-real\n");
    const oldSnapshot = join(fixture.repo, ".data", "deploy-838f032");
    mkdirSync(oldSnapshot, { recursive: true });
    symlinkSync(join(fixture.repo, ".runtime"), join(oldSnapshot, ".runtime"), "junction");
    fixture.junctions.push(join(oldSnapshot, ".runtime"));
    symlinkSync(join(fixture.repo, ".tools"), join(oldSnapshot, ".tools"), "junction");
    fixture.junctions.push(join(oldSnapshot, ".tools"));

    const unattendedPath = resolve(projectRoot, "scripts/unattended-startup.ps1");
    const probe = `${driverPrefix()}
. ${psQuote(unattendedPath)}
$repo=${psQuote(fixture.repo)}
$deploy=${psQuote(fixture.deploy)}
$oldSnapshot=${psQuote(oldSnapshot)}
$canonicalRepo=Get-RecoveryCanonicalPath -Path $repo
$canonicalDeploy=Get-RecoveryCanonicalPath -Path $deploy
$canonicalRuntime=Get-RecoveryCanonicalPath -Path (Join-Path $repo '.runtime')
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $canonicalDeploy
$resolvedFromRepo=Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $canonicalRepo
$resolvedFromSnapshot=Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $canonicalDeploy
$captured=[ordered]@{ verifyRoots=@(); startPaths=@(); options=@() }
$unattendedAdapters=@{
  EnterLock={ param($name) return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) }.GetNewClosure()
  TestPeriodicSupervisionTask={ return $false }.GetNewClosure()
  VerifyVolume={ param($path) $captured.verifyRoots += [string]$path; return $true }.GetNewClosure()
  StartServices={ param($path,$options) $captured.startPaths += [string]$path; $relay=[bool]($options.ContainsKey('IncludeKomgaRelay') -and $options['IncludeKomgaRelay']); $captured.options += [ordered]@{ includeRelay=$relay }; return $true }.GetNewClosure()
  Sleep={ param($ms) }.GetNewClosure()
  Log={ param($message) }.GetNewClosure()
}
$unattended=Invoke-UnattendedStartup -RepositoryRoot $canonicalRepo -WaitForVolumeSeconds 0 -StartupAttempts 1 -RetryDelaySeconds 0 -IncludeKomgaRelay -Adapters $unattendedAdapters
$rootTask=[pscustomobject]@{ Actions=@([pscustomobject]@{ Arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$canonicalRepo+'\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay' }) }
$otherTask=[pscustomobject]@{ Actions=@([pscustomobject]@{ Arguments='-NoLogo -NoProfile -File "C:\\other\\scripts\\unattended-startup.ps1" -Run -IncludeKomgaRelay' }) }
$rootTaskAdapters=@{ GetUnattendedStartupTask={ param($name) return $rootTask }.GetNewClosure() }
$otherTaskAdapters=@{ GetUnattendedStartupTask={ param($name) return $otherTask }.GetNewClosure() }
$relayOptIn=Test-RecoveryUnattendedTaskRelayOptIn -RepositoryRoot $canonicalDeploy -Adapters $rootTaskAdapters
$otherOptIn=Test-RecoveryUnattendedTaskRelayOptIn -RepositoryRoot $canonicalDeploy -Adapters $otherTaskAdapters
$definitions=@(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $canonicalDeploy -Adapters $rootTaskAdapters)
$definitionNames=@($definitions | ForEach-Object { [string]$_.Name })
$runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $canonicalDeploy
$prowlarrFolder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'indexer'
$qbitFolder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent'
$prowlarrExe=Get-RecoveryCanonicalPath -Path (Join-Path $repo '.tools\\Prowlarr\\Prowlarr.Console.exe')
$oldProwlarrExe=Join-Path $oldSnapshot '.tools\\Prowlarr\\Prowlarr.Console.exe'
$oldProwlarrFolder=Join-Path $oldSnapshot '.runtime\\indexer'
$prowlarrProcess=[pscustomobject]@{ Id=701; Path=$oldProwlarrExe; CommandLine=('"'+$oldProwlarrExe+'" -nobrowser -data="'+$oldProwlarrFolder+'"') }
[IO.File]::WriteAllText((Join-Path $prowlarrFolder 'profile.pid'),'701'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'+[Environment]::NewLine)
$prowlarrAdapters=@{
  GetListeners={ param($port) if([int]$port -eq 9696){ return @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=9696; OwningProcess=701 }) }; return @() }.GetNewClosure()
  FindProcesses={ param($expectedPath) return @($prowlarrProcess) }.GetNewClosure()
  GetProcess={ param($processId) if([int]$processId -eq 701){ return $prowlarrProcess }; return $null }.GetNewClosure()
  GetProcessStartIdentity={ param($processId) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
  TestProwlarrProbe={ return $true }.GetNewClosure()
  StopProcess={ param($id) }.GetNewClosure()
}
$prowlarrResult=Invoke-RecoveryProwlarrDependency -RepositoryRoot $canonicalDeploy -Adapters $prowlarrAdapters
$qbitExe=Get-RecoveryCanonicalPath -Path (Join-Path $repo '.tools\\qbittorrent.exe')
$oldQbitExe=Join-Path $oldSnapshot '.tools\\qbittorrent.exe'
$oldQbitFolder=Join-Path $oldSnapshot '.runtime\\qbittorrent'
$qbitProcess=[pscustomobject]@{ Id=702; Path=$oldQbitExe; CommandLine=('"'+$oldQbitExe+'" --profile="'+$oldQbitFolder+'" --no-splash --confirm-legal-notice') }
[IO.File]::WriteAllText((Join-Path $qbitFolder 'qbittorrent.pid'),'702'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'+[Environment]::NewLine)
$qbitAdapters=@{
  ResolveQbittorrentExecutable={ return $qbitExe }.GetNewClosure()
  GetListeners={ param($port) if([int]$port -eq 8081){ return @([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=8081; OwningProcess=702 }) }; return @() }.GetNewClosure()
  FindProcesses={ param($expectedPath) return @($qbitProcess) }.GetNewClosure()
  GetProcess={ param($processId) if([int]$processId -eq 702){ return $qbitProcess }; return $null }.GetNewClosure()
  GetProcessStartIdentity={ param($processId) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
  TestQbittorrentProbe={ return $true }.GetNewClosure()
  StopProcess={ param($id) }.GetNewClosure()
}
$qbitResult=Invoke-RecoveryQbittorrentDependency -RepositoryRoot $canonicalDeploy -Adapters $qbitAdapters
$snapshotWorker=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $canonicalDeploy -Role 'worker'
$rootWorker=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $canonicalRepo -Role 'worker'
$nodePath=$snapshotWorker.NodePath
$ownCandidate=[pscustomobject]@{ Id=900; Path=$nodePath; CommandLine=('"'+$nodePath+'" '+$snapshotWorker.LaunchArguments) }
$rootCandidate=[pscustomobject]@{ Id=901; Path=$nodePath; CommandLine=('"'+$nodePath+'" '+$rootWorker.LaunchArguments) }
$legacyExact=[pscustomobject]@{ Id=902; Path=$nodePath; CommandLine=('"'+$nodePath+'" '+$snapshotWorker.LegacyArguments) }
$legacyOther=[pscustomobject]@{ Id=903; Path='C:\\other\\node.exe'; CommandLine=('C:\\other\\node.exe '+$snapshotWorker.LegacyArguments) }
$ownConflict=Get-RecoveryDeploymentRoleConflict -Candidates @($ownCandidate) -ExpectedPath $nodePath -EntryPath $snapshotWorker.EntryPath -Role 'worker' -LaunchArguments $snapshotWorker.LaunchArguments -LegacyArguments $snapshotWorker.LegacyArguments
$rootConflict=Get-RecoveryDeploymentRoleConflict -Candidates @($rootCandidate) -ExpectedPath $nodePath -EntryPath $snapshotWorker.EntryPath -Role 'worker' -LaunchArguments $snapshotWorker.LaunchArguments -LegacyArguments $snapshotWorker.LegacyArguments
$legacyExactConflict=Get-RecoveryDeploymentRoleConflict -Candidates @($legacyExact) -ExpectedPath $nodePath -EntryPath $snapshotWorker.EntryPath -Role 'worker' -LaunchArguments $snapshotWorker.LaunchArguments -LegacyArguments $snapshotWorker.LegacyArguments
$legacyOtherConflict=Get-RecoveryDeploymentRoleConflict -Candidates @($legacyOther) -ExpectedPath $nodePath -EntryPath $snapshotWorker.EntryPath -Role 'worker' -LaunchArguments $snapshotWorker.LaunchArguments -LegacyArguments $snapshotWorker.LegacyArguments
$out=[ordered]@{
  pinnedRoot=$canonicalDeploy
  resolvedFromRepo=$resolvedFromRepo
  resolvedFromSnapshot=$resolvedFromSnapshot
  verifyRoots=@($captured.verifyRoots)
  startPaths=@($captured.startPaths)
  options=@($captured.options)
  unattendedIncludeRelay=[bool]$unattended.IncludeKomgaRelay
  relayOptIn=[bool]$relayOptIn
  otherOptIn=[bool]$otherOptIn
  definitionNames=@($definitionNames)
  runtimeRoot=$runtimeRoot
  prowlarrFolder=$prowlarrFolder
  qbitFolder=$qbitFolder
  prowlarrStatus=[string]$prowlarrResult.Status
  prowlarrProcessId=$prowlarrResult.ProcessId
  qbitStatus=[string]$qbitResult.Status
  qbitProcessId=$qbitResult.ProcessId
  ownConflict=$ownConflict
  rootConflictCode=[string]$rootConflict.Code
  legacyExactCode=[string]$legacyExactConflict.Code
  legacyOtherCode=[string]$legacyOtherConflict.Code
}
$outText=ConvertTo-Json $out -Compress -Depth 10
$out.secretAbsent=(-not $outText.Contains('fixture-secret-not-real'))
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
    const raw = JSON.parse(runPowerShell(probe)) as {
      pinnedRoot: string;
      resolvedFromRepo: string;
      resolvedFromSnapshot: string;
      verifyRoots: string[];
      startPaths: string[];
      options: { includeRelay: boolean }[];
      unattendedIncludeRelay: boolean;
      relayOptIn: boolean;
      otherOptIn: boolean;
      definitionNames: string[];
      runtimeRoot: string;
      prowlarrFolder: string;
      qbitFolder: string;
      prowlarrStatus: string;
      prowlarrProcessId: number | null;
      qbitStatus: string;
      qbitProcessId: number | null;
      ownConflict: unknown;
      rootConflictCode: string;
      legacyExactCode: string;
      legacyOtherCode: string;
      secretAbsent: boolean;
    };
    assert.equal(raw.resolvedFromRepo.toLowerCase(), raw.pinnedRoot.toLowerCase());
    assert.equal(raw.resolvedFromSnapshot.toLowerCase(), raw.pinnedRoot.toLowerCase());
    assert.deepEqual(raw.verifyRoots.map((p) => p.toLowerCase()), [raw.pinnedRoot.toLowerCase()]);
    assert.deepEqual(raw.startPaths.map((p) => p.toLowerCase()), [raw.pinnedRoot.toLowerCase()]);
    assert.deepEqual(raw.options, [{ includeRelay: true }]);
    assert.equal(raw.unattendedIncludeRelay, true);
    assert.equal(raw.relayOptIn, true);
    assert.equal(raw.otherOptIn, false);
    assert.ok(raw.definitionNames.includes("komga-relay"));
    const canonicalRuntime = join(realpathSync.native(fixture.repo), ".runtime");
    assert.equal(raw.runtimeRoot.toLowerCase(), canonicalRuntime.toLowerCase());
    assert.equal(raw.prowlarrFolder.toLowerCase(), join(canonicalRuntime, "indexer").toLowerCase());
    assert.equal(raw.qbitFolder.toLowerCase(), join(canonicalRuntime, "qbittorrent").toLowerCase());
    assert.equal(raw.prowlarrStatus, "Adopted");
    assert.equal(raw.prowlarrProcessId, 701);
    assert.equal(raw.qbitStatus, "Adopted");
    assert.equal(raw.qbitProcessId, 702);
    assert.equal(raw.ownConflict, null);
    assert.equal(raw.rootConflictCode, "ConflictingRoot");
    assert.equal(raw.legacyExactCode, "Legacy");
    assert.equal(raw.legacyOtherCode, "DifferentExecutable");
    assert.equal(raw.secretAbsent, true);

    const otherRuntime = join(fixture.base, "other runtime");
    mkdirSync(otherRuntime, { recursive: true });
    removeJunction(join(fixture.deploy, ".runtime"));
    symlinkSync(otherRuntime, join(fixture.deploy, ".runtime"), "junction");
    fixture.junctions.push(join(fixture.deploy, ".runtime"));
    const untrustedScript = `${driverPrefix()}
$deploy=${psQuote(fixture.deploy)}
$runtimeError=$null
try{ $null=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $deploy }catch{ $runtimeError=[string]$_.Exception.Message }
$prowlarrError=$null
try{ $null=Invoke-RecoveryProwlarrDependency -RepositoryRoot $deploy -Adapters @{} }catch{ $prowlarrError=[string]$_.Exception.Message }
$out=[ordered]@{ runtimeError=$runtimeError; prowlarrError=$prowlarrError }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 6))
`;
    const untrusted = JSON.parse(runPowerShell(untrustedScript)) as {
      runtimeError: string | null;
      prowlarrError: string | null;
    };
    assert.match(untrusted.runtimeError ?? "", /verified shared repository runtime/);
    assert.match(untrusted.prowlarrError ?? "", /verified shared repository runtime/);
    const startSource = readFileSync(startPath, "utf8");
    assert.match(startSource, /Resolve-RecoveryPinnedSnapshotRoot/);
    assert.match(startSource, /\$snapshotStart/);
  } finally {
    fixture.cleanup();
  }
});

interface DisposableRepoFixture {
  base: string;
  repo: string;
  deploy: string;
  outDir: string;
  toolsRoot: string;
  junctions: string[];
  cleanup(): void;
}

function removeJunction(path: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) rmdirSync(path);
}

function createDisposableRepo(toolsRoot: string, realChild: boolean): DisposableRepoFixture {
  const base = mkdtempSync(join(tmpdir(), "mm-service-supervision-"));
  const repo = join(base, "repo with spaces");
  const deploy = join(repo, ".data", "deploy-27c7568");
  const outDir = join(base, "probe output");
  const junctions: string[] = [];
  const addJunction = (target: string, link: string): void => {
    symlinkSync(target, link, "junction");
    junctions.push(link);
  };
  mkdirSync(join(repo, ".runtime"), { recursive: true });
  mkdirSync(join(repo, "migrations"), { recursive: true });
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "dist", "apps", "manager"), { recursive: true });
  mkdirSync(join(repo, "dist", "packages", "core"), { recursive: true });
  mkdirSync(join(deploy, "scripts"), { recursive: true });
  mkdirSync(join(deploy, "migrations"), { recursive: true });
  mkdirSync(join(deploy, "dist", "apps", "manager"), { recursive: true });
  mkdirSync(join(deploy, "dist", "packages", "core"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  for (const script of [
    "service-recovery.ps1",
    "service-supervisor.ps1",
    "volume.ps1",
    "detached-launch.ps1",
    "unattended-startup.ps1",
  ]) {
    copyFileSync(join(projectRoot, "scripts", script), join(repo, "scripts", script));
    copyFileSync(join(projectRoot, "scripts", script), join(deploy, "scripts", script));
  }
  const mainSource = realChild
    ? `
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const role = process.argv[2] || "unknown";
const outDir = process.env.MM_SUPERVISION_PROBE_OUT;
if (outDir) {
  let pwshPath = "";
  let pwshError = false;
  try {
    pwshPath = execFileSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write([System.Environment]::ProcessPath)"], { encoding: "utf8" }).trim();
  } catch (error) {
    pwshPath = String(error.message);
    pwshError = true;
  }
  const record = {
    role,
    pid: process.pid,
    cwd: process.cwd(),
    execPath: process.execPath,
    pwshPath,
    pwshError,
    envLoaded: process.env.SECRET_SENTINEL === "do-not-log-this-value",
    pathEntries: String(process.env.Path || process.env.PATH || "").split(";").slice(0, 6)
  };
  fs.writeFileSync(path.join(outDir, role + ".json"), JSON.stringify(record));
}
const lifetimeMs = Number(process.env.MM_SUPERVISION_PROBE_LIFETIME_MS || "90000");
const deadline = Date.now() + (Number.isFinite(lifetimeMs) && lifetimeMs > 0 ? lifetimeMs : 90000);
setInterval(() => { if (Date.now() >= deadline) process.exit(0); }, 500);
`
    : `console.log(${JSON.stringify("harmless fixture main")});\n`;
  for (const target of [repo, deploy]) {
    writeFileSync(join(target, "dist", "apps", "manager", "main.js"), mainSource);
    writeFileSync(join(target, "dist", "packages", "core", "index.js"), "module.exports = 1;\n");
  }
  writeFileSync(join(repo, ".env"), "SECRET_SENTINEL=do-not-log-this-value\nDUMMY_SETTING=1\n");
  linkSync(join(repo, ".env"), join(deploy, ".env"));
  if (realChild) {
    addJunction(toolsRoot, join(repo, ".tools"));
  } else {
    mkdirSync(join(repo, ".tools", "node-v24.24.0-win-x64"), { recursive: true });
    mkdirSync(join(repo, ".tools", "pwsh"), { recursive: true });
    writeFileSync(join(repo, ".tools", "node-v24.24.0-win-x64", "node.exe"), "fixture node\n");
    writeFileSync(join(repo, ".tools", "pwsh", "pwsh.exe"), "fixture pwsh\n");
  }
  addJunction(join(repo, ".tools"), join(deploy, ".tools"));
  addJunction(join(repo, ".runtime"), join(deploy, ".runtime"));
  return {
    base,
    repo,
    deploy,
    outDir,
    toolsRoot,
    junctions,
    cleanup(): void {
      for (const path of [...junctions].reverse()) {
        try {
          removeJunction(path);
        } catch {}
      }
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {}
    },
  };
}

function findRealToolsRoot(): string | null {
  const candidates: string[] = [];
  if (process.env.MM_SUPERVISION_TOOLS) candidates.push(process.env.MM_SUPERVISION_TOOLS);
  if (process.env.MM_SUPERVISION_PWSH) {
    candidates.push(resolve(dirname(process.env.MM_SUPERVISION_PWSH), ".."));
  }
  if (process.env.SERVICE_SUPERVISION_SHELL) {
    candidates.push(resolve(dirname(process.env.SERVICE_SUPERVISION_SHELL), ".."));
  }
  candidates.push(join(projectRoot, ".tools"));
  for (const root of candidates) {
    if (
      existsSync(join(root, "node-v24.24.0-win-x64", "node.exe")) &&
      existsSync(join(root, "pwsh", "pwsh.exe"))
    ) {
      return root;
    }
  }
  return null;
}

function invokeDisposablePinProbe(repo: string, deploy: string): Record<string, unknown> {
  const script = `${driverPrefix()}
$repo=${psQuote(repo)}
$deploy=${psQuote(deploy)}
$secret='do-not-log-this-value'
$cRoot=Get-ServiceSupervisionConfiguration -DeploymentRoot $repo
$cDeploy=Get-ServiceSupervisionConfiguration -DeploymentRoot $deploy
$out=[ordered]@{}
try{
  $pinRoot=Register-ServiceSupervisionDeployment -DeploymentRoot $repo
  $pinDeploy=Register-ServiceSupervisionDeployment -DeploymentRoot $deploy
  $assertRoot=Assert-ServiceSupervisionDeployment -DeploymentRoot $repo
  $assertDeploy=Assert-ServiceSupervisionDeployment -DeploymentRoot $deploy
  $rootText=[IO.File]::ReadAllText($cRoot.DeploymentManifestFile)
  $deployText=[IO.File]::ReadAllText($cDeploy.DeploymentManifestFile)
  $logText=''
  if(Test-Path -LiteralPath (Join-Path (Join-Path $deploy '.runtime') 'service-supervision.log') -PathType Leaf){
    $logText=[IO.File]::ReadAllText((Join-Path (Join-Path $deploy '.runtime') 'service-supervision.log'))
  }
  $out.ok=$true
  $out.error=$null
  $out.distinct=($cRoot.DeploymentManifestFile -ine $cDeploy.DeploymentManifestFile)
  $out.rootManifest=$cRoot.DeploymentManifestFile
  $out.deployManifest=$cDeploy.DeploymentManifestFile
  $out.rootValid=[bool]($assertRoot.DeploymentRoot -ieq (Get-RecoveryCanonicalPath -Path $repo))
  $out.deployValid=[bool]($assertDeploy.DeploymentRoot -ieq (Get-RecoveryCanonicalPath -Path $deploy))
  $out.rootManifestExists=(Test-Path -LiteralPath $cRoot.DeploymentManifestFile -PathType Leaf)
  $out.deployManifestExists=(Test-Path -LiteralPath $cDeploy.DeploymentManifestFile -PathType Leaf)
  $out.rootNode=$cRoot.NodePath
  $out.deployNode=$cDeploy.NodePath
  $out.rootPwsh=$cRoot.PowerShellPath
  $out.deployPwsh=$cDeploy.PowerShellPath
  $out.secretAbsent=(-not ($rootText.Contains($secret) -or $deployText.Contains($secret) -or $logText.Contains($secret)))
}catch{
  $out.ok=$false
  $out.error=[string]$_.Exception.Message
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  return JSON.parse(runPowerShell(script)) as Record<string, unknown>;
}

test("trusted deployment links validate canonical resources and per-root manifests do not collide", () => {
  const fixture = createDisposableRepo("", false);
  try {
    const pinned = invokeDisposablePinProbe(fixture.repo, fixture.deploy);
    assert.equal(pinned.ok, true, String(pinned.error ?? ""));
    assert.equal(pinned.distinct, true);
    assert.equal(pinned.rootManifestExists, true);
    assert.equal(pinned.deployManifestExists, true);
    assert.equal(pinned.rootValid, true);
    assert.equal(pinned.deployValid, true);
    assert.equal(pinned.secretAbsent, true);
    assert.match(String(pinned.rootManifest), /service-supervision\.deployment\.[0-9a-f]{16}\.json$/);
    assert.match(String(pinned.deployManifest), /service-supervision\.deployment\.[0-9a-f]{16}\.json$/);
    assert.notEqual(pinned.rootManifest, pinned.deployManifest);
    const expectedNode = join(
      realpathSync.native(fixture.repo),
      ".tools",
      "node-v24.24.0-win-x64",
      "node.exe",
    );
    assert.equal(
      String(pinned.rootNode).toLowerCase(),
      expectedNode.toLowerCase(),
    );
    assert.equal(String(pinned.rootNode), String(pinned.deployNode));
    assert.equal(String(pinned.rootPwsh), String(pinned.deployPwsh));

    const retargeted = join(fixture.base, "other-tools");
    mkdirSync(join(retargeted, "node-v24.24.0-win-x64"), { recursive: true });
    mkdirSync(join(retargeted, "pwsh"), { recursive: true });
    writeFileSync(join(retargeted, "node-v24.24.0-win-x64", "node.exe"), "other node\n");
    writeFileSync(join(retargeted, "pwsh", "pwsh.exe"), "other pwsh\n");
    removeJunction(join(fixture.deploy, ".tools"));
    symlinkSync(retargeted, join(fixture.deploy, ".tools"), "junction");
    fixture.junctions.push(join(fixture.deploy, ".tools"));
    const rejectedRetargeted = invokeDisposablePinProbe(fixture.repo, fixture.deploy);
    assert.equal(rejectedRetargeted.ok, false);
    assert.match(String(rejectedRetargeted.error), /unavailable or unsafe/i);

    removeJunction(join(fixture.deploy, ".tools"));
    symlinkSync(join(fixture.repo, ".tools"), join(fixture.deploy, ".tools"), "junction");
    fixture.junctions.push(join(fixture.deploy, ".tools"));
    unlinkSync(join(fixture.deploy, ".env"));
    const otherEnv = join(fixture.base, "other.env");
    writeFileSync(otherEnv, "SECRET_SENTINEL=other-value\n");
    linkSync(otherEnv, join(fixture.deploy, ".env"));
    const rejectedHardlink = invokeDisposablePinProbe(fixture.repo, fixture.deploy);
    assert.equal(rejectedHardlink.ok, false);
    assert.match(String(rejectedHardlink.error), /unavailable or unsafe/i);

    unlinkSync(join(fixture.deploy, ".env"));
    linkSync(join(fixture.repo, ".env"), join(fixture.deploy, ".env"));
    rmSync(join(fixture.deploy, "dist"), { recursive: true, force: true });
    symlinkSync(join(fixture.repo, "dist"), join(fixture.deploy, "dist"), "junction");
    fixture.junctions.push(join(fixture.deploy, "dist"));
    const rejectedUnexpected = invokeDisposablePinProbe(fixture.repo, fixture.deploy);
    assert.equal(rejectedUnexpected.ok, false);
    assert.match(String(rejectedUnexpected.error), /unavailable or unsafe/i);
  } finally {
    fixture.cleanup();
  }
});

test("role conflict helper rejects conflicting roots, legacy and alternate executables without touching processes", () => {
  const script = `${driverPrefix()}
$root=${psQuote(memoryRoot)}
$node=${psQuote(memoryNode)}
$api=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'api'
$worker=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'worker'
$cases=[ordered]@{}
$cases.own=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=10; Path=$node; CommandLine=($node+' '+$worker.LaunchArguments) }) -ExpectedPath $node -EntryPath $worker.EntryPath -Role 'worker' -LaunchArguments $worker.LaunchArguments -LegacyArguments $worker.LegacyArguments
$cases.legacy=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=11; Path=$node; CommandLine=($node+' '+$worker.LegacyArguments) }) -ExpectedPath $node -EntryPath $worker.EntryPath -Role 'worker' -LaunchArguments $worker.LaunchArguments -LegacyArguments $worker.LegacyArguments
$cases.otherRoot=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=12; Path=$node; CommandLine=($node+' --env-file="C:\\other root\\.env" "C:\\other root\\dist\\apps\\manager\\main.js" worker') }) -ExpectedPath $node -EntryPath $worker.EntryPath -Role 'worker' -LaunchArguments $worker.LaunchArguments -LegacyArguments $worker.LegacyArguments
$cases.alternate=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=13; Path='C:\\other\\node.exe'; CommandLine=('C:\\other\\node.exe '+$worker.LaunchArguments) }) -ExpectedPath $node -EntryPath $worker.EntryPath -Role 'worker' -LaunchArguments $worker.LaunchArguments -LegacyArguments $worker.LegacyArguments
$cases.ambiguous=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=14; Path=$node; CommandLine=($node+' '+$worker.LaunchArguments+' --extra') }) -ExpectedPath $node -EntryPath $worker.EntryPath -Role 'worker' -LaunchArguments $worker.LaunchArguments -LegacyArguments $worker.LegacyArguments
$out=[ordered]@{}
foreach($key in $cases.Keys){ $value=$cases[$key]; $out[$key]=if($null -eq $value){$null}else{[ordered]@{ code=[string]$value.Code; id=[int]$value.ProcessId; message=[string]$value.Message }} }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const result = JSON.parse(runPowerShell(script)) as Record<
    string,
    { code: string; id: number; message: string } | null
  >;
  assert.equal(result.own, null);
  assert.equal(result.legacy?.code, "Legacy");
  assert.equal(result.legacy?.id, 11);
  assert.equal(result.otherRoot?.code, "ConflictingRoot");
  assert.equal(result.otherRoot?.id, 12);
  assert.equal(result.alternate?.code, "DifferentExecutable");
  assert.equal(result.alternate?.id, 13);
  assert.equal(result.ambiguous?.code, "Ambiguous");
  assert.equal(result.ambiguous?.id, 14);
});

test("conflict rule ignores unrelated roots and blocks same-root path forms and shared-data workers", { skip: !isWindows }, () => {
  const base = mkdtempSync(join(tmpdir(), "mm-conflict-"));
  const repo = join(base, "Media Manager Repo");
  const snapshot = join(repo, ".data", "deploy-old");
  const foreign = join(base, "foreign root");
  const junction = join(base, "repo-link");
  try {
    for (const root of [repo, snapshot, foreign]) {
      mkdirSync(join(root, "dist", "apps", "manager"), { recursive: true });
    }
    writeFileSync(join(repo, ".env"), "PGPASSWORD=live-pg\nREDIS_PASSWORD=live-redis\n");
    writeFileSync(join(snapshot, ".env"), "PGPASSWORD=live-pg\nREDIS_PASSWORD=live-redis\n");
    writeFileSync(join(foreign, ".env"), "PGPASSWORD=other-pg\nREDIS_PASSWORD=other-redis\n");
    symlinkSync(repo, junction, "junction");
    const shortRepo = spawnSync("cmd.exe", ["/c", `for %I in ("${repo}") do @echo %~sI`], { encoding: "utf8" }).stdout.trim();
    const node = join(repo, ".tools", "node-v24.24.0-win-x64", "node.exe");
    const script = `${driverPrefix()}
$repo=${psQuote(repo)}
$snapshot=${psQuote(snapshot)}
$foreign=${psQuote(foreign)}
$junction=${psQuote(junction)}
$shortRepo=${psQuote(shortRepo)}
$upperRepo=${psQuote(repo.toUpperCase())}
$node=${psQuote(node)}
$api=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $repo -Role 'api'
$worker=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $repo -Role 'worker'
$envMap=@{ 21=@{PGPASSWORD='other-pg';REDIS_PASSWORD='other-redis'}; 22=@{PGPASSWORD='live-pg';REDIS_PASSWORD='other-redis'} }
$connMap=@{ 24=@(15432) }
function Get-RecoveryProcessEnvironment { param($ProcessId) if($envMap.ContainsKey([int]$ProcessId)){ return $envMap[[int]$ProcessId] }; return $null }
function Get-RecoveryProcessDataConnections { param($ProcessId,$Ports) if($connMap.ContainsKey([int]$ProcessId)){ return @($connMap[[int]$ProcessId]) }; return @() }
function Invoke-Case([int]$id,[string]$root,[string]$role,[string]$envFile){
  $entry=Join-Path $root 'dist\\apps\\manager\\main.js'
  $cmd=$node+' --env-file="'+$envFile+'" "'+$entry+'" '+$role
  $ignored=New-Object System.Collections.ArrayList
  $identity=if($role -eq 'api'){$api}else{$worker}
  $conflict=Get-RecoveryDeploymentRoleConflict -Candidates @([pscustomobject]@{ Id=$id; Path=$node; CommandLine=$cmd }) -ExpectedPath $node -EntryPath $identity.EntryPath -Role $role -LaunchArguments $identity.LaunchArguments -LegacyArguments $identity.LegacyArguments -DeploymentRoot $repo -Ignored $ignored
  return [ordered]@{ code=if($null -eq $conflict){$null}else{[string]$conflict.Code}; message=if($null -eq $conflict){$null}else{[string]$conflict.Message}; ignored=@($ignored) }
}
$out=[ordered]@{
  foreignApi=(Invoke-Case 20 $foreign 'api' (Join-Path $foreign '.env'))
  foreignWorkerIsolated=(Invoke-Case 21 $foreign 'worker' (Join-Path $foreign '.env'))
  foreignWorkerSharedPg=(Invoke-Case 22 $foreign 'worker' (Join-Path $foreign '.env'))
  foreignWorkerSharedFile=(Invoke-Case 23 $foreign 'worker' (Join-Path $repo '.env'))
  foreignWorkerLiveConnection=(Invoke-Case 24 $foreign 'worker' (Join-Path $foreign '.env'))
  foreignWorkerUncertain=(Invoke-Case 25 $foreign 'worker' (Join-Path $foreign '.env'))
  sameRootSnapshot=(Invoke-Case 26 $snapshot 'worker' (Join-Path $snapshot '.env'))
  sameRootJunction=(Invoke-Case 27 $junction 'worker' (Join-Path $junction '.env'))
  sameRootShort=(Invoke-Case 28 $shortRepo 'worker' (Join-Path $shortRepo '.env'))
  sameRootCase=(Invoke-Case 29 $upperRepo 'worker' (Join-Path $upperRepo '.env'))
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
    const result = JSON.parse(runPowerShell(script)) as Record<string, { code: string | null; message: string | null; ignored: string[] }>;
    assert.equal(result.foreignApi.code, null);
    assert.ok(result.foreignApi.ignored.length > 0);
    assert.equal(result.foreignWorkerIsolated.code, null);
    assert.ok(result.foreignWorkerIsolated.ignored.length > 0);
    assert.equal(result.foreignWorkerSharedPg.code, "ConflictingRoot");
    assert.match(result.foreignWorkerSharedPg.message ?? "", /shares the live database or queue/);
    assert.equal(result.foreignWorkerSharedFile.code, "ConflictingRoot");
    assert.equal(result.foreignWorkerLiveConnection.code, "ConflictingRoot");
    assert.equal(result.foreignWorkerUncertain.code, "ConflictingRoot");
    assert.match(result.foreignWorkerUncertain.message ?? "", /cannot be verified/);
    for (const key of ["sameRootSnapshot", "sameRootJunction", "sameRootShort", "sameRootCase"]) {
      assert.equal(result[key].code, "ConflictingRoot", key);
    }
  } finally {
    try { unlinkSync(junction); } catch {}
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("task ownership accepts short usernames and sibling snapshot scripts while rejecting foreign tasks", () => {
  const fixture = defaultFixture();
  const body = `
$definition=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -TaskName 'MediaManager.ServiceSupervision' -UserId 'TEST\\owner' -Adapters $adapters
function New-Task([string]$arguments,[string]$userId,[string]$execute){
  return [pscustomobject]@{
    TaskName=$definition.TaskName
    Actions=@([pscustomobject]@{ Execute=$execute; Arguments=$arguments; WorkingDirectory=$definition.WorkingDirectory })
    Principal=[pscustomobject]@{ UserId=$userId; LogonType='Interactive'; RunLevel='Limited' }
    Triggers=@([pscustomobject]@{ Kind='Once'; Enabled=$true; RepetitionIntervalSeconds=$definition.ExpectedTrigger.RepetitionIntervalSeconds; RepetitionDurationSeconds=$definition.ExpectedTrigger.RepetitionDurationSeconds })
    Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true; ExecutionTimeLimitSeconds=[int64]$definition.ExecutionTimeLimitSeconds; Priority=[int]$definition.Priority }
    Enabled=$true
    State='Ready'
  }
}
$shortUser=New-Task $definition.Arguments 'owner' $definition.Executable
$oldScript=Join-Path (Join-Path $root '.data\\deploy-old') 'scripts\\service-supervisor.ps1'
$oldArgs=$definition.Arguments.Replace((Join-Path (Join-Path $root 'scripts') 'service-supervisor.ps1'),$oldScript)
$oldSnapshot=New-Task $oldArgs 'owner' $definition.Executable
$otherRoot=New-Task ($definition.Arguments.Replace((Join-Path (Join-Path $root 'scripts') 'service-supervisor.ps1'),'C:\\other\\scripts\\service-supervisor.ps1')) 'owner' $definition.Executable
$spoofed=New-Task ('/c echo "'+(Join-Path (Join-Path $root 'scripts') 'service-supervisor.ps1')+'"') 'owner' 'C:\\Windows\\System32\\cmd.exe'
$foreignUser=New-Task $definition.Arguments 'OTHER\\owner' $definition.Executable
$out=[ordered]@{
  shortOwned=(Test-ServiceSupervisionTaskOwned -Existing $shortUser -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $adapters)
  shortMatch=(Test-ServiceSupervisionTaskMatch -Existing $shortUser -Definition $definition)
  oldOwned=(Test-ServiceSupervisionTaskOwned -Existing $oldSnapshot -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $adapters)
  oldMatch=(Test-ServiceSupervisionTaskMatch -Existing $oldSnapshot -Definition $definition)
  otherOwned=(Test-ServiceSupervisionTaskOwned -Existing $otherRoot -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $adapters)
  spoofedOwned=(Test-ServiceSupervisionTaskOwned -Existing $spoofed -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $adapters)
  foreignOwned=(Test-ServiceSupervisionTaskOwned -Existing $foreignUser -DeploymentRoot $root -ExpectedUserId 'TEST\\owner' -Adapters $adapters)
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as Record<string, boolean>;
  assert.equal(raw.shortOwned, true);
  assert.equal(raw.shortMatch, true);
  assert.equal(raw.oldOwned, true);
  assert.equal(raw.oldMatch, false);
  assert.equal(raw.otherOwned, false);
  assert.equal(raw.spoofedOwned, false);
  assert.equal(raw.foreignOwned, false);
});

test("configured web chat starts after API and worker on loopback, is adopted when healthy, and is skipped when unconfigured or unsupported", () => {
  const started = runScenario({ webChatConfigured: true, webChatSupported: true });
  assert.equal(started.ok, true, started.error ?? "");
  assert.equal(started.status, "Probation");
  assert.deepEqual(actionsExceptNoise(started), [
    "start:api:9001",
    "start:worker:9002",
    "start:web-chat:9003",
  ]);
  assert.equal(serviceByName(started, "api").status, "Probation");
  assert.equal(serviceByName(started, "worker").status, "Probation");
  assert.equal(serviceByName(started, "web-chat").status, "Probation");
  assert.equal(serviceByName(started, "web-chat").processId, 9003);
  assert.equal(started.pidFiles.webChat.valid, true);
  assert.equal(started.pidFiles.webChat.value, 9003);
  assert.ok(started.pidFiles.webChat.startIdentity);
  assert.deepEqual(
    started.listeners.filter((listener) => listener.localPort === 3220),
    [{ localAddress: "127.0.0.1", localPort: 3220, owningProcess: 9003 }],
  );

  const adopted = runScenario({
    webChatConfigured: true,
    webChatSupported: true,
    initialProcesses: [apiProcess(100), workerProcess(200), webChatProcess(300)],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(adopted.ok, true, adopted.error ?? "");
  assert.equal(adopted.status, "Ready");
  assert.equal(serviceByName(adopted, "web-chat").status, "Adopted");
  assert.equal(serviceByName(adopted, "web-chat").processId, 300);
  assert.equal(serviceByName(adopted, "web-chat").pidRepaired, false);
  assert.deepEqual(actionsExceptNoise(adopted), []);
  assert.equal(adopted.pidFiles.webChat.value, 300);
  assert.equal(adopted.pidFiles.webChat.startIdentity, "2026-01-01T00:00:00.0000000Z");

  const unconfigured = runScenario({ webChatConfigured: false, webChatSupported: true });
  assert.equal(unconfigured.ok, true, unconfigured.error ?? "");
  assert.equal(
    unconfigured.services.some((service) => service.name === "web-chat"),
    false,
  );
  assert.deepEqual(actionsExceptNoise(unconfigured), ["start:api:9001", "start:worker:9002"]);
  assert.equal(unconfigured.listeners.some((listener) => listener.localPort === 3220), false);
  assert.equal(unconfigured.pidFiles.webChat.exists, false);

  const unsupported = runScenario({ webChatConfigured: true, webChatSupported: false });
  assert.equal(unsupported.ok, true, unsupported.error ?? "");
  assert.equal(
    unsupported.services.some((service) => service.name === "web-chat"),
    false,
  );
  assert.deepEqual(actionsExceptNoise(unsupported), ["start:api:9001", "start:worker:9002"]);
  assert.equal(unsupported.listeners.some((listener) => listener.localPort === 3220), false);
  assert.ok(
    unsupported.log.some((line) => line.includes("no web chat support; skipping")),
    JSON.stringify(unsupported.log),
  );
});

test("web chat startup failure or crash loop stays isolated from API and worker and backs off", () => {
  const failed = runScenario({
    webChatConfigured: true,
    webChatSupported: true,
    webChatStartMode: "neverListen",
  });
  assert.equal(failed.ok, true, failed.error ?? "");
  assert.equal(failed.status, "Degraded");
  assert.equal(serviceByName(failed, "api").status, "Probation");
  assert.equal(serviceByName(failed, "worker").status, "Probation");
  const webChat = serviceByName(failed, "web-chat");
  assert.equal(webChat.status, "Failed");
  assert.match(webChat.error ?? "", /failed health check|timeout|listening/i);
  assert.equal(failed.pidFiles.webChat.exists, false);
  assert.equal(
    failed.processes.some((process) => process.commandLine.includes("web-chat start")),
    false,
  );
  assert.ok(failed.actions.includes("start:web-chat:9003"));
  assert.ok(failed.actions.includes("stop:9003"));
  const failedState = JSON.parse(failed.stateRaw ?? "{}") as {
    services: Record<string, { failures: number; nextAttemptEpochSeconds: number }>;
  };
  assert.equal(failedState.services["web-chat"].failures, 1);
  assert.equal(failedState.services["web-chat"].nextAttemptEpochSeconds, 1_000_000 + 120);
  assert.equal(failedState.services.api.failures, 0);
  assert.equal(failedState.services.worker.failures, 0);

  const crashFixture = defaultFixture({
    webChatConfigured: true,
    webChatSupported: true,
    webChatStartMode: "exit",
  });
  const crashBody = `
$first=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$second=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
function Svc($result,$name){ @($result.Services | Where-Object { $_.Name -eq $name })[0] }
$out=[ordered]@{
  firstStatus=[string]$first.Status
  firstApi=[string](Svc $first 'api').Status
  firstWorker=[string](Svc $first 'worker').Status
  firstWebChat=[string](Svc $first 'web-chat').Status
  secondStatus=[string]$second.Status
  secondApi=[string](Svc $second 'api').Status
  secondWorker=[string](Svc $second 'worker').Status
  secondWebChat=[string](Svc $second 'web-chat').Status
  actions=@($state.actions)
  processes=@($state.processes | ForEach-Object { [int]$_.Id })
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const crash = JSON.parse(runPowerShell(scenarioScript(crashFixture, crashBody))) as {
    firstStatus: string;
    firstApi: string;
    firstWorker: string;
    firstWebChat: string;
    secondStatus: string;
    secondApi: string;
    secondWorker: string;
    secondWebChat: string;
    actions: string[];
    processes: number[];
  };
  assert.equal(crash.firstStatus, "Degraded");
  assert.equal(crash.firstApi, "Probation");
  assert.equal(crash.firstWorker, "Probation");
  assert.equal(crash.firstWebChat, "Failed");
  assert.equal(crash.secondStatus, "Degraded");
  assert.equal(crash.secondApi, "Probation");
  assert.equal(crash.secondWorker, "Probation");
  assert.equal(crash.secondWebChat, "Cooldown");
  assert.equal(
    crash.actions.filter((action) => action.startsWith("start:web-chat:")).length,
    1,
  );
  assert.deepEqual(crash.processes.sort((a, b) => a - b), [9001, 9002]);
});

test("web chat refuses foreign, exposed and duplicate listeners or processes without killing them", () => {
  const foreign = runScenario({
    webChatConfigured: true,
    webChatSupported: true,
    initialProcesses: [
      apiProcess(100),
      workerProcess(200),
      { id: 777, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
    ],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 777 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(foreign.ok, true, foreign.error ?? "");
  assert.equal(foreign.status, "Degraded");
  assert.equal(serviceByName(foreign, "api").status, "Adopted");
  assert.equal(serviceByName(foreign, "worker").status, "Adopted");
  assert.equal(serviceByName(foreign, "web-chat").status, "Failed");
  assert.match(serviceByName(foreign, "web-chat").error ?? "", /owned by another process|preserving existing listener/i);
  assert.equal(foreign.actions.some((action) => action.startsWith("stop:")), false);
  assert.ok(foreign.processes.some((process) => process.id === 777));
  assert.deepEqual(
    foreign.listeners.filter((listener) => listener.localPort === 3220),
    [{ localAddress: "127.0.0.1", localPort: 3220, owningProcess: 777 }],
  );

  const exposed = runScenario({
    webChatConfigured: true,
    webChatSupported: true,
    initialProcesses: [apiProcess(100), workerProcess(200), webChatProcess(300)],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "0.0.0.0", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(exposed.ok, true, exposed.error ?? "");
  assert.equal(exposed.status, "Degraded");
  assert.equal(serviceByName(exposed, "web-chat").status, "Failed");
  assert.match(serviceByName(exposed, "web-chat").error ?? "", /not loopback/i);
  assert.equal(exposed.actions.some((action) => action.startsWith("stop:")), false);
  assert.ok(exposed.processes.some((process) => process.id === 300));

  const duplicate = runScenario({
    webChatConfigured: true,
    webChatSupported: true,
    initialProcesses: [
      apiProcess(100),
      workerProcess(200),
      webChatProcess(300),
      webChatProcess(301),
    ],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(duplicate.ok, true, duplicate.error ?? "");
  assert.equal(duplicate.status, "Degraded");
  assert.equal(serviceByName(duplicate, "web-chat").status, "Failed");
  assert.match(serviceByName(duplicate, "web-chat").error ?? "", /duplicate managed processes/i);
  assert.equal(duplicate.actions.some((action) => action.startsWith("stop:")), false);
  assert.ok(duplicate.processes.some((process) => process.id === 300));
  assert.ok(duplicate.processes.some((process) => process.id === 301));
});

test("stop-managed stops web chat for the pinned deployment even when unconfigured or unsupported, and start check reports it", () => {
  const stopFixture = defaultFixture({
    pauseInitially: true,
    webChatConfigured: false,
    webChatSupported: false,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
      { id: 103, path: memoryNode, commandLine: `"${memoryNode}" ${webChatArgs}` },
    ],
  });
  const stopBody = `
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{
  status=[string]$result.Status
  stopped=@($result.Stopped | ForEach-Object { [ordered]@{ role=[string]$_.Role; pid=[int]$_.ProcessId } })
  actions=@($state.actions)
  processes=@($state.processes | ForEach-Object { [int]$_.Id })
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const stopped = JSON.parse(runPowerShell(scenarioScript(stopFixture, stopBody))) as {
    status: string;
    stopped: { role: string; pid: number }[];
    actions: string[];
    processes: number[];
  };
  assert.equal(stopped.status, "Stopped");
  assert.deepEqual(stopped.stopped, [
    { role: "api", pid: 101 },
    { role: "worker", pid: 102 },
    { role: "web-chat", pid: 103 },
  ]);
  assert.deepEqual(stopped.actions, ["graceful:101", "graceful:102", "graceful:103"]);
  assert.deepEqual(stopped.processes, []);

  const checkBody = `
$result=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; failures=@($result.Failures); checks=@($result.Checks | ForEach-Object { [ordered]@{ name=[string]$_.Name; ok=[bool]$_.Ok; detail=[string]$_.Detail } }); actions=@($state.actions) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const checkConfigured = JSON.parse(
    runPowerShell(
      scenarioScript(
        defaultFixture({ webChatConfigured: true, webChatSupported: true }),
        checkBody,
      ),
    ),
  ) as {
    status: string;
    failures: string[];
    checks: { name: string; ok: boolean; detail: string }[];
    actions: string[];
  };
  assert.equal(checkConfigured.status, "Ready", JSON.stringify(checkConfigured.failures));
  assert.ok(
    checkConfigured.checks.some(
      (check) => check.name === "service:web-chat" && check.ok && check.detail.includes("free"),
    ),
    JSON.stringify(checkConfigured.checks),
  );
  assert.equal(
    checkConfigured.actions.some(
      (action) => action.startsWith("start:") || action.startsWith("stop:"),
    ),
    false,
  );

  const checkAdopted = JSON.parse(
    runPowerShell(
      scenarioScript(
        defaultFixture({
          webChatConfigured: true,
          webChatSupported: true,
          initialProcesses: [webChatProcess(300)],
          initialListeners: [{ localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 }],
          initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
        }),
        checkBody,
      ),
    ),
  ) as {
    status: string;
    failures: string[];
    checks: { name: string; ok: boolean; detail: string }[];
  };
  assert.equal(checkAdopted.status, "Ready", JSON.stringify(checkAdopted.failures));
  assert.ok(
    checkAdopted.checks.some(
      (check) => check.name === "service:web-chat" && check.ok && check.detail.includes("adopted"),
    ),
    JSON.stringify(checkAdopted.checks),
  );

  const checkForeign = JSON.parse(
    runPowerShell(
      scenarioScript(
        defaultFixture({
          webChatConfigured: true,
          webChatSupported: true,
          initialProcesses: [
            { id: 777, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
          ],
          initialListeners: [
            { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 777 },
          ],
        }),
        checkBody,
      ),
    ),
  ) as { status: string; failures: string[] };
  assert.equal(checkForeign.status, "Blocked");
  assert.ok(
    checkForeign.failures.some(
      (line) => line.includes("service:web-chat") && line.includes("owned by another process"),
    ),
    JSON.stringify(checkForeign.failures),
  );

  const checkUnsupported = JSON.parse(
    runPowerShell(
      scenarioScript(
        defaultFixture({ webChatConfigured: true, webChatSupported: false }),
        checkBody,
      ),
    ),
  ) as {
    status: string;
    failures: string[];
    checks: { name: string; ok: boolean; detail: string }[];
  };
  assert.equal(checkUnsupported.status, "Ready", JSON.stringify(checkUnsupported.failures));
  assert.ok(
    checkUnsupported.checks.some(
      (check) =>
        check.name === "service:web-chat" && check.ok && check.detail.includes("no web chat support"),
    ),
    JSON.stringify(checkUnsupported.checks),
  );
});

test("pinning records the compiled web chat server so rollback manifests validate it", () => {
  const fixture = defaultFixture({
    files: {
      "dist/apps/manager/web-chat-server.js": {
        exists: true,
        container: false,
        safe: true,
        bytes: 256,
        sha256: hashFor("dist/apps/manager/web-chat-server.js"),
      },
    },
  });
  const body = `
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters
$manifest=ConvertFrom-Json -InputObject ([string]$state.manifestText)
$paths=@($manifest.files | ForEach-Object { [string]$_.relativePath })
$valid=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters
$state.deploymentFiles['dist/apps/manager/web-chat-server.js'].sha256=('f'*64)
$changed=$null
try{ $null=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $adapters; $changed='none' }catch{ $changed=[string]$_.Exception.Message }
$out=[ordered]@{ compiledCount=[int]$pin.CompiledFileCount; paths=$paths; validRoot=[string]$valid.DeploymentRoot; changed=$changed }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    compiledCount: number;
    paths: string[];
    validRoot: string;
    changed: string;
  };
  assert.ok(raw.paths.includes("dist/apps/manager/web-chat-server.js"));
  assert.equal(raw.validRoot, memoryRoot);
  assert.match(raw.changed, /checksum changed/);
});

test("unconfigured web chat stops only verified processes, preserves anything else on 3220, and start check reports leftovers", () => {
  const stopped = runScenario({
    webChatConfigured: false,
    webChatSupported: true,
    initialProcesses: [apiProcess(100), workerProcess(200), webChatProcess(300)],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(stopped.ok, true, stopped.error ?? "");
  assert.equal(serviceByName(stopped, "api").status, "Adopted");
  assert.equal(serviceByName(stopped, "worker").status, "Adopted");
  assert.equal(serviceByName(stopped, "web-chat").status, "Stopped");
  assert.equal(serviceByName(stopped, "web-chat").processId, 300);
  assert.deepEqual(actionsExceptNoise(stopped), ["stop:300"]);
  assert.equal(stopped.processes.some((process) => process.id === 300), false);
  assert.equal(stopped.listeners.some((listener) => listener.localPort === 3220), false);
  assert.equal(stopped.pidFiles.webChat.exists, false);

  const foreign = runScenario({
    webChatConfigured: false,
    webChatSupported: true,
    initialProcesses: [
      apiProcess(100),
      workerProcess(200),
      { id: 777, path: "C:\\other\\foreign.exe", commandLine: "foreign" },
    ],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 777 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
  });
  assert.equal(foreign.ok, true, foreign.error ?? "");
  assert.equal(foreign.status, "Ready");
  assert.equal(foreign.actions.some((action) => action.startsWith("stop:")), false);
  assert.ok(foreign.processes.some((process) => process.id === 777));
  assert.deepEqual(
    foreign.listeners.filter((listener) => listener.localPort === 3220),
    [{ localAddress: "127.0.0.1", localPort: 3220, owningProcess: 777 }],
  );

  const mismatched = runScenario({
    webChatConfigured: false,
    webChatSupported: true,
    initialProcesses: [apiProcess(100), workerProcess(200), webChatProcess(300)],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:05.0000000Z",
  });
  assert.equal(mismatched.ok, true, mismatched.error ?? "");
  assert.equal(mismatched.actions.some((action) => action.startsWith("stop:")), false);
  assert.ok(mismatched.processes.some((process) => process.id === 300));
  assert.ok(
    mismatched.log.some((line) => line.includes("web-chat") && line.includes("not stopped")),
    JSON.stringify(mismatched.log),
  );

  const checkBody = `
$result=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; failures=@($result.Failures); checks=@($result.Checks | ForEach-Object { [ordered]@{ name=[string]$_.Name; ok=[bool]$_.Ok; detail=[string]$_.Detail } }) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const checkLeftover = JSON.parse(
    runPowerShell(
      scenarioScript(
        defaultFixture({
          webChatConfigured: false,
          webChatSupported: true,
          initialProcesses: [webChatProcess(300)],
          initialListeners: [{ localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 }],
          initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
        }),
        checkBody,
      ),
    ),
  ) as {
    status: string;
    failures: string[];
    checks: { name: string; ok: boolean; detail: string }[];
  };
  assert.equal(checkLeftover.status, "Blocked");
  assert.ok(
    checkLeftover.failures.some(
      (line) =>
        line.includes("service:web-chat") &&
        line.includes("running") &&
        line.includes("WEB_CHAT_ORIGIN"),
    ),
    JSON.stringify(checkLeftover.failures),
  );

  const startSource = readFileSync(startPath, "utf8");
  assert.match(startSource, /Stop-RecoveryDisabledWebChat/);
  assert.match(startSource, /Web chat stopped/);
  assert.match(startSource, /WEB_CHAT_ORIGIN is not configured/);
});

test("rehearsal web chat configuration requires an explicit web chat port and never falls back to 3220", () => {
  const fixture = createDisposableRepo("", false);
  try {
    writeFileSync(
      join(fixture.repo, ".env"),
      "SECRET_SENTINEL=do-not-log-this-value\nWEB_CHAT_ORIGIN=https://desktop.tail98308c.ts.net\n",
    );
    const script = `${driverPrefix()}
$env:MM_REHEARSAL_MODE='1'
$env:MM_REHEARSAL_ROOT=${psQuote(fixture.repo)}
$env:MM_REHEARSAL_API_PORT='20100'
Remove-Item Env:MM_REHEARSAL_WEB_CHAT_PORT -ErrorAction SilentlyContinue
. ${psQuote(join(fixture.repo, "scripts", "service-recovery.ps1"))}
. ${psQuote(join(fixture.repo, "scripts", "service-supervisor.ps1"))}
$missing=$null
try{ $null=Get-ServiceSupervisionConfiguration -DeploymentRoot ${psQuote(fixture.repo)}; $missing='none' }catch{ $missing=[string]$_.Exception.Message }
$env:MM_REHEARSAL_WEB_CHAT_PORT='20101'
$configured=Get-ServiceSupervisionConfiguration -DeploymentRoot ${psQuote(fixture.repo)}
$out=[ordered]@{ missing=$missing; port=[int]$configured.WebChatPort; probe=[string]$configured.WebChatProbeUrl; configured=[bool]$configured.WebChatConfigured }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
    const raw = JSON.parse(runPowerShell(script)) as {
      missing: string;
      port: number;
      probe: string;
      configured: boolean;
    };
    assert.match(raw.missing, /MM_REHEARSAL_WEB_CHAT_PORT is required/i);
    assert.equal(raw.port, 20101);
    assert.equal(raw.probe, "http://127.0.0.1:20101/healthz");
    assert.equal(raw.configured, true);
  } finally {
    fixture.cleanup();
  }
});

test("rollback order stops web chat with the new supervisor before pinning and running a snapshot without web chat", () => {
  const oldRoot = `${memoryRoot}-old`;
  const newFiles = defaultDeploymentFiles();
  newFiles["dist/apps/manager/web-chat-server.js"] = {
    exists: true,
    container: false,
    safe: true,
    bytes: 256,
    sha256: hashFor("dist/apps/manager/web-chat-server.js"),
  };
  const oldFiles = defaultDeploymentFiles();
  const oldManifest = { ...buildManifest(oldFiles), deploymentRoot: oldRoot };
  const fixture = defaultFixture({
    root: memoryRoot,
    files: {
      "dist/apps/manager/web-chat-server.js":
        newFiles["dist/apps/manager/web-chat-server.js"],
    },
    manifestText: JSON.stringify({ ...buildManifest(newFiles), deploymentRoot: memoryRoot }),
    oldRoot,
    oldDeploymentFiles: oldFiles,
    oldCompiledFiles: compiledFromFiles(oldFiles),
    oldManifestText: JSON.stringify(oldManifest),
    oldWebChatSupported: false,
    webChatConfigured: true,
    webChatSupported: true,
    initialProcesses: [apiProcess(100), workerProcess(200), webChatProcess(300)],
    initialListeners: [
      { localAddress: "127.0.0.1", localPort: 3210, owningProcess: 100 },
      { localAddress: "127.0.0.1", localPort: 3220, owningProcess: 300 },
    ],
    initialApiPidText: "100\n2026-01-01T00:00:00.0000000Z",
    initialWorkerPidText: "200\n2026-01-01T00:00:00.0000000Z",
    initialWebChatPidText: "300\n2026-01-01T00:00:00.0000000Z",
  });
  const body = `
$oldRoot=[string]$fixture.oldRoot
$state.paused=$true
$stop=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$afterStopProcesses=@($state.processes | ForEach-Object { [int]$_.Id })
$afterStop3220=@($state.listeners | Where-Object { [int]$_.LocalPort -eq 3220 }).Count
$state.paused=$false
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $oldRoot -Adapters $adapters
$oldConfig=Get-ServiceSupervisionConfiguration -DeploymentRoot $oldRoot
$oldStart='2026-01-01T00:00:00.0000000Z'
$state.processes += @{ Id=901; Path=$oldConfig.NodePath; CommandLine=($oldConfig.NodePath+' '+$oldConfig.ApiArguments); Start=$oldStart }
$state.processes += @{ Id=902; Path=$oldConfig.NodePath; CommandLine=($oldConfig.NodePath+' '+$oldConfig.WorkerArguments); Start=$oldStart }
$state.listeners += @{ LocalAddress='127.0.0.1'; OwningProcess=901; LocalPort=3210 }
$oldApiPidPath=Join-Path (Join-Path $oldRoot '.runtime') 'api.pid'
$oldWorkerPidPath=Join-Path (Join-Path $oldRoot '.runtime') 'worker.pid'
$global:__mmPidStore[$oldApiPidPath]='901'+[Environment]::NewLine+$oldStart
$global:__mmPidStore[$oldWorkerPidPath]='902'+[Environment]::NewLine+$oldStart
$check=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $oldRoot -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$runResult=Invoke-ServiceSupervision -DeploymentRoot $oldRoot -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$runServices=@($runResult.Services | ForEach-Object { [ordered]@{ name=[string]$_.Name; status=[string]$_.Status } })
$out=[ordered]@{
  stopStatus=[string]$stop.Status
  stopRoles=@($stop.Stopped | ForEach-Object { [string]$_.Role })
  afterStopProcesses=$afterStopProcesses
  afterStop3220=$afterStop3220
  pinStatus=[string]$pin.Status
  checkStatus=[string]$check.Status
  checkFailures=@($check.Failures)
  runStatus=[string]$runResult.Status
  runServices=$runServices
  finalProcesses=@($state.processes | ForEach-Object { [int]$_.Id })
  final3220=@($state.listeners | Where-Object { [int]$_.LocalPort -eq 3220 }).Count
  actions=@($state.actions)
  log=@($state.log)
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    stopStatus: string;
    stopRoles: string[];
    afterStopProcesses: number[];
    afterStop3220: number;
    pinStatus: string;
    checkStatus: string;
    checkFailures: string[];
    runStatus: string;
    runServices: { name: string; status: string }[];
    finalProcesses: number[];
    final3220: number;
    actions: string[];
    log: string[];
  };
  assert.equal(raw.stopStatus, "Stopped");
  assert.deepEqual(raw.stopRoles, ["api", "worker", "web-chat"]);
  assert.deepEqual(raw.afterStopProcesses, []);
  assert.equal(raw.afterStop3220, 0);
  assert.equal(raw.pinStatus, "Pinned");
  assert.equal(raw.checkStatus, "Ready", JSON.stringify(raw.checkFailures));
  assert.equal(raw.runStatus, "Ready", JSON.stringify(raw));
  assert.deepEqual(raw.runServices, [
    { name: "api", status: "Adopted" },
    { name: "worker", status: "Adopted" },
  ]);
  assert.equal(raw.final3220, 0);
  assert.deepEqual(raw.finalProcesses.sort((a, b) => a - b), [901, 902]);
  assert.ok(raw.log.some((line) => line.includes("no web chat support; skipping")));
  const stopIndex = raw.actions.indexOf("graceful:300");
  assert.ok(stopIndex >= 0, JSON.stringify(raw.actions));
  assert.equal(
    raw.actions.some((action) => action.startsWith("start:web-chat:")),
    false,
  );
});

test("stop-managed stops only verified API and worker for the pinned deployment and preserves other processes", () => {
  const fixture = defaultFixture({
    pauseInitially: true,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
      { id: 103, path: memoryNode, commandLine: `"${memoryNode}" --env-file="C:\\other\\.env" "C:\\other\\dist\\apps\\manager\\main.js" worker` },
      { id: 104, path: memoryNode, commandLine: `"${memoryNode}" ${legacyWorkerArgs}` },
      { id: 105, path: "C:\\other\\node.exe", commandLine: `C:\\other\\node.exe --env-file="C:\\other\\.env" "C:\\other\\dist\\apps\\manager\\main.js" worker` },
    ],
  });
  const body = `
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{
  status=[string]$result.Status
  stopped=@($result.Stopped | ForEach-Object { [ordered]@{ role=[string]$_.Role; pid=[int]$_.ProcessId } })
  preserved=@($result.Preserved | ForEach-Object { [ordered]@{ role=[string]$_.Role; pid=[int]$_.ProcessId } })
  actions=@($state.actions)
  processes=@($state.processes | ForEach-Object { [int]$_.Id })
  lockCalls=@($state.lockCalls)
  lockExits=[int]$state.lockExits
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    status: string;
    stopped: { role: string; pid: number }[];
    preserved: { role: string; pid: number }[];
    actions: string[];
    processes: number[];
    lockCalls: string[];
    lockExits: number;
  };
  assert.equal(raw.status, "Stopped");
  assert.deepEqual(raw.stopped, [
    { role: "api", pid: 101 },
    { role: "worker", pid: 102 },
  ]);
  assert.deepEqual(raw.preserved, []);
  assert.deepEqual(raw.actions, ["graceful:101", "graceful:102"]);
  assert.deepEqual(raw.processes, [103, 104, 105]);
  assert.deepEqual(raw.lockCalls, ["ServiceSupervision:30000", "startup:0"]);
  assert.equal(raw.lockExits, 2);
});

test("stop-managed requires pause and fails closed on conflicting processes without stopping anything", () => {
  const unpaused = defaultFixture({
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
    ],
  });
  const body = `
$errorText=$null
try{ $null=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters }catch{ $errorText=[string]$_.Exception.Message }
$out=[ordered]@{ error=$errorText; processes=@($state.processes | ForEach-Object { [int]$_.Id }); actions=@($state.actions) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(unpaused, body))) as {
    error: string | null;
    processes: number[];
    actions: string[];
  };
  assert.match(raw.error ?? "", /not paused/i);
  assert.deepEqual(raw.processes, [101, 102]);
  assert.deepEqual(raw.actions, []);

  const conflict = defaultFixture({
    pauseInitially: true,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
      { id: 105, path: "C:\\other\\node.exe", commandLine: `C:\\other\\node.exe ${workerArgs}` },
    ],
  });
  const conflictRaw = JSON.parse(runPowerShell(scenarioScript(conflict, body))) as {
    error: string | null;
    processes: number[];
    actions: string[];
  };
  assert.match(conflictRaw.error ?? "", /Cannot safely identify worker process/);
  assert.deepEqual(conflictRaw.processes, [101, 102, 105]);
  assert.deepEqual(conflictRaw.actions, []);
});

test("stop-managed identifies missing or stale ownership by exact deployment path and is idempotent", () => {
  const fixture = defaultFixture({
    pauseInitially: true,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
    ],
    initialApiPidText: "999",
    initialWorkerPidText: null,
  });
  const body = `
$first=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$second=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{
  firstStatus=[string]$first.Status
  firstStopped=@($first.Stopped | ForEach-Object { [ordered]@{ role=[string]$_.Role; pid=[int]$_.ProcessId; ownership=[string]$_.Ownership } })
  firstOwnership=@($first.Ownership | ForEach-Object { [ordered]@{ role=[string]$_.Role; status=[string]$_.Status } })
  secondStatus=[string]$second.Status
  secondStopped=@($second.Stopped).Count
  processes=@($state.processes | ForEach-Object { [int]$_.Id })
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    firstStatus: string;
    firstStopped: { role: string; pid: number; ownership: string }[];
    firstOwnership: { role: string; status: string }[];
    secondStatus: string;
    secondStopped: number;
    processes: number[];
  };
  assert.equal(raw.firstStatus, "Stopped");
  assert.deepEqual(raw.firstStopped, [
    { role: "api", pid: 101, ownership: "Stale" },
    { role: "worker", pid: 102, ownership: "Missing" },
  ]);
  assert.deepEqual(raw.firstOwnership, [
    { role: "api", status: "Stale" },
    { role: "worker", status: "Missing" },
    { role: "web-chat", status: "Missing" },
  ]);
  assert.equal(raw.secondStatus, "NotRunning");
  assert.equal(raw.secondStopped, 0);
  assert.deepEqual(raw.processes, []);
});

test("stop-managed clears api and worker probation state so rollback can start the other snapshot", () => {
  const initialStateRaw = JSON.stringify({
    schema: "media-manager-service-supervision-v3",
    updatedAtEpochSeconds: 100,
    services: {
      api: {
        failures: 1,
        nextAttemptEpochSeconds: 200,
        probation: { processId: 101, startIdentity: "fixture-start-101", startedAtEpochSeconds: 90 },
        outage: { startedAtEpochSeconds: 80, reason: "probation failed" },
        lastRecovery: null,
      },
      worker: {
        failures: 0,
        nextAttemptEpochSeconds: 0,
        probation: { processId: 102, startIdentity: "fixture-start-102", startedAtEpochSeconds: 90 },
        outage: null,
        lastRecovery: null,
      },
      postgres: { failures: 0, nextAttemptEpochSeconds: 0, probation: null, outage: null, lastRecovery: null },
    },
    events: [],
  });
  const fixture = defaultFixture({
    pauseInitially: true,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
    ],
    initialStateRaw,
  });
  const body = `
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; stateCleared=[bool]$result.StateCleared; stateRaw=[string]$state.stateText; stateWrites=[int]$state.stateWrites }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    status: string;
    stateCleared: boolean;
    stateRaw: string;
    stateWrites: number;
  };
  assert.equal(raw.status, "Stopped");
  assert.equal(raw.stateCleared, true);
  assert.equal(raw.stateWrites, 1);
  const state = JSON.parse(raw.stateRaw) as {
    services: Record<string, { failures: number; nextAttemptEpochSeconds: number; probation: unknown; outage: unknown }>;
  };
  assert.equal(state.services.api.probation, null);
  assert.equal(state.services.api.failures, 0);
  assert.equal(state.services.api.nextAttemptEpochSeconds, 0);
  assert.equal(state.services.api.outage, null);
  assert.equal(state.services.worker.probation, null);
  assert.equal(state.services.postgres.probation, null);
});

test("state parsing preserves ISO probation start identity exactly", () => {
  const script = `${driverPrefix()}
$json='{"schema":"media-manager-service-supervision-v3","updatedAtEpochSeconds":100,"services":{"api":{"failures":0,"nextAttemptEpochSeconds":0,"probation":{"processId":101,"startIdentity":"2026-12-28T15:09:43.6641250Z","startedAtEpochSeconds":90},"outage":null,"lastRecovery":null}},"events":[]}'
$state=ConvertFrom-ServiceSupervisionState -Json $json
$out=[ordered]@{ startIdentity=[string]$state.services.api.probation.startIdentity; pid=[int]$state.services.api.probation.processId }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
  const raw = JSON.parse(runPowerShell(script)) as { startIdentity: string; pid: number };
  assert.equal(raw.startIdentity, "2026-12-28T15:09:43.6641250Z");
  assert.equal(raw.pid, 101);
});

test("start check is read-only and reports ports, cooldown, missing files and dependencies", () => {
  const readyFixture = defaultFixture();
  const readyBody = `
$result=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; failures=@($result.Failures); stateWrites=[int]$state.stateWrites; manifestWrites=[int]$state.manifestWrites; ensureRuntimeCalls=[int]$state.ensureRuntimeCalls; actions=@($state.actions) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const ready = JSON.parse(runPowerShell(scenarioScript(readyFixture, readyBody))) as {
    status: string; failures: string[]; stateWrites: number; manifestWrites: number; ensureRuntimeCalls: number; actions: string[];
  };
  assert.equal(ready.status, "Ready", JSON.stringify(ready));
  assert.deepEqual(ready.failures, []);
  assert.equal(ready.stateWrites, 0);
  assert.equal(ready.manifestWrites, 0);
  assert.equal(ready.ensureRuntimeCalls, 0);
  assert.equal(ready.actions.some((action) => action.startsWith("start:") || action.startsWith("stop:")), false);

  const foreignPortFixture = defaultFixture({
    initialProcesses: [{ id: 200, path: "C:\\other\\node.exe", commandLine: '"C:\\other\\node.exe" --env-file="C:\\other\\.env" "C:\\other\\dist\\apps\\manager\\main.js" api' }],
    initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 200, localPort: 3210 }],
  });
  const foreignPort = JSON.parse(runPowerShell(scenarioScript(foreignPortFixture, readyBody))) as { status: string; failures: string[] };
  assert.equal(foreignPort.status, "Blocked");
  assert.ok(foreignPort.failures.some((line) => line.includes("service:api") && line.includes("owned by another process")), JSON.stringify(foreignPort.failures));

  const cooldownFixture = defaultFixture({
    initialStateRaw: JSON.stringify({
      schema: "media-manager-service-supervision-v3",
      updatedAtEpochSeconds: 100,
      services: { api: { failures: 1, nextAttemptEpochSeconds: 2_000_000, probation: null, outage: null, lastRecovery: null } },
      events: [],
    }),
  });
  const cooldown = JSON.parse(runPowerShell(scenarioScript(cooldownFixture, readyBody))) as { status: string; failures: string[] };
  assert.equal(cooldown.status, "Blocked");
  assert.ok(cooldown.failures.some((line) => line.includes("state:") && line.includes("api cooldown")), JSON.stringify(cooldown.failures));

  const missingFixture = defaultFixture({ files: { "dist/apps/manager/main.js": null } });
  const missing = JSON.parse(runPowerShell(scenarioScript(missingFixture, readyBody))) as { status: string; failures: string[] };
  assert.equal(missing.status, "Blocked");
  assert.ok(missing.failures.some((line) => line.includes("deployment:")), JSON.stringify(missing.failures));

  const dependencyFixture = defaultFixture({ dependencyFailures: ["postgres"] });
  const dependencyBody = `
$adapters['GetDependencies']={ param($rootPath) return @([pscustomobject]@{ Name='postgres'; Order=10; Required=$true }) }.GetNewClosure()
$result=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; failures=@($result.Failures) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const dependency = JSON.parse(runPowerShell(scenarioScript(dependencyFixture, dependencyBody))) as { status: string; failures: string[] };
  assert.equal(dependency.status, "Blocked");
  assert.ok(dependency.failures.some((line) => line.includes("dependency:postgres")), JSON.stringify(dependency.failures));
});

test("start check ignores the stopping deployment root only when explicitly named", () => {
  const oldRoot = `${memoryRoot}\\.data\\deploy-old`;
  const oldApiArgs = `--env-file=${oldRoot}\\.env ${oldRoot}\\dist\\apps\\manager\\main.js api`;
  const oldWorkerArgs = `--env-file=${oldRoot}\\.env ${oldRoot}\\dist\\apps\\manager\\main.js worker`;
  const fixture = defaultFixture({
    initialProcesses: [
      { id: 301, path: memoryNode, commandLine: `"${memoryNode}" ${oldApiArgs}` },
      { id: 302, path: memoryNode, commandLine: `"${memoryNode}" ${oldWorkerArgs}` },
    ],
    initialListeners: [{ localAddress: "127.0.0.1", owningProcess: 301, localPort: 3210 }],
  });
  const body = `
$without=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$with=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $root -StoppingDeploymentRoot ${psQuote(oldRoot)} -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ without=[string]$without.Status; withoutFailures=@($without.Failures); with=[string]$with.Status; withFailures=@($with.Failures) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    without: string; withoutFailures: string[]; with: string; withFailures: string[];
  };
  assert.equal(raw.without, "Blocked");
  assert.ok(raw.withoutFailures.some((line) => line.includes("service:api")), JSON.stringify(raw.withoutFailures));
  assert.equal(raw.with, "Ready", JSON.stringify(raw.withFailures));
});

test("new start failure followed immediately by old start clears cooldown through stop-managed", () => {
  const foreignRoot = "C:\\__mm_foreign_root__";
  const foreignWorkerArgs = `--env-file=${foreignRoot}\\.env ${foreignRoot}\\dist\\apps\\manager\\main.js worker`;
  const fixture = defaultFixture({
    initialProcesses: [{ id: 300, path: memoryNode, commandLine: `"${memoryNode}" ${foreignWorkerArgs}` }],
  });
  const body = `
function Get-RecoveryProcessEnvironment { param($ProcessId) if([int]$ProcessId -eq 300){ return @{ PGPASSWORD='live-pg'; REDIS_PASSWORD='live-redis' } }; return $null }
function Get-RecoveryDotEnvValue { param($Path,$Name) if($Name -eq 'PGPASSWORD'){ return 'live-pg' }; if($Name -eq 'REDIS_PASSWORD'){ return 'live-redis' }; return $null }
$first=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$firstApi=@($first.Services | Where-Object { $_.Name -eq 'api' })[0]
$firstWorker=@($first.Services | Where-Object { $_.Name -eq 'worker' })[0]
$state.paused=$true
$stop=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$state.paused=$false
$state.processes=@($state.processes | Where-Object { [int]$_.Id -ne 300 })
$second=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 0 -ProbationSeconds 30 -Adapters $adapters
$secondApi=@($second.Services | Where-Object { $_.Name -eq 'api' })[0]
$secondWorker=@($second.Services | Where-Object { $_.Name -eq 'worker' })[0]
$out=[ordered]@{
  firstStatus=[string]$first.Status; firstApi=[string]$firstApi.Status; firstWorker=[string]$firstWorker.Status
  stopStatus=[string]$stop.Status; stateCleared=[bool]$stop.StateCleared
  secondStatus=[string]$second.Status; secondApi=[string]$secondApi.Status; secondWorker=[string]$secondWorker.Status
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    firstStatus: string; firstApi: string; firstWorker: string; stopStatus: string; stateCleared: boolean; secondStatus: string; secondApi: string; secondWorker: string;
  };
  assert.equal(raw.firstStatus, "Degraded");
  assert.equal(raw.firstApi, "Probation");
  assert.equal(raw.firstWorker, "Failed");
  assert.equal(raw.stopStatus, "Stopped");
  assert.equal(raw.stateCleared, true);
  assert.equal(raw.secondStatus, "Probation", JSON.stringify(raw));
  assert.equal(raw.secondApi, "Probation");
  assert.equal(raw.secondWorker, "Probation");
});

test("stop-managed fails when start time cannot be verified and force-stops verified processes when graceful wait expires", () => {
  const missingStart = defaultFixture({
    pauseInitially: true,
    initialProcesses: [{ id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` }],
  });
  const missingBody = `
$adapters['GetProcessStartIdentity']={ param($id) return $null }.GetNewClosure()
$errorText=$null
try{ $null=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters }catch{ $errorText=[string]$_.Exception.Message }
$out=[ordered]@{ error=$errorText; processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const missingRaw = JSON.parse(runPowerShell(scenarioScript(missingStart, missingBody))) as {
    error: string | null;
    processes: number[];
  };
  assert.match(missingRaw.error ?? "", /Cannot verify start time/);
  assert.deepEqual(missingRaw.processes, [101]);

  const force = defaultFixture({
    pauseInitially: true,
    gracefulStopSucceeds: false,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}` },
      { id: 102, path: memoryNode, commandLine: `"${memoryNode}" ${workerArgs}` },
    ],
  });
  const forceBody = `
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -GracefulStopTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; actions=@($state.actions); processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const forceRaw = JSON.parse(runPowerShell(scenarioScript(force, forceBody))) as {
    status: string;
    actions: string[];
    processes: number[];
  };
  assert.equal(forceRaw.status, "Stopped");
  assert.deepEqual(forceRaw.actions, ["graceful:101", "stop:101", "graceful:102", "stop:102"]);
  assert.deepEqual(forceRaw.processes, []);
});

test("stop-managed stops only the verified process tree and preserves unrelated processes", () => {
  const fixture = defaultFixture({
    pauseInitially: true,
    gracefulStopSucceeds: false,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}`, startIdentity: "2026-01-01T00:00:00.0000000Z" },
      { id: 201, path: memoryNode, commandLine: `"${memoryNode}" child.js`, startIdentity: "2026-01-01T00:00:05.0000000Z" },
      { id: 202, path: memoryNode, commandLine: `"${memoryNode}" unrelated.js`, startIdentity: "2026-01-01T00:00:06.0000000Z" },
    ],
  });
  const body = `
$adapters['GetProcessTree']={ param($processId)
  if([int]$processId -eq 101){ return @([pscustomobject]@{ Id=101; ParentId=0; StartIdentity='2026-01-01T00:00:00.0000000Z' }, [pscustomobject]@{ Id=201; ParentId=101; StartIdentity='2026-01-01T00:00:05.0000000Z' }) }
  return @()
}.GetNewClosure()
$adapters['RequestGracefulStop']={ param($processId)
  [void]$state.actions.Add('graceful:'+[int]$processId)
  if([int]$processId -eq 101){ $state.processes=@($state.processes | Where-Object { [int]$_.Id -ne 101 }) }
}.GetNewClosure()
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -GracefulStopTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; actions=@($state.actions); processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    status: string;
    actions: string[];
    processes: number[];
  };
  assert.equal(raw.status, "Stopped");
  assert.deepEqual(raw.actions, ["graceful:101", "stop:201"]);
  assert.deepEqual(raw.processes, [202]);
});

test("stop-managed preserves a process whose recorded parent PID was reused before it started", () => {
  const fixture = defaultFixture({
    pauseInitially: true,
    gracefulStopSucceeds: false,
    initialProcesses: [
      { id: 101, path: memoryNode, commandLine: `"${memoryNode}" ${apiArgs}`, startIdentity: "2026-01-01T00:00:10.0000000Z" },
      { id: 201, path: memoryNode, commandLine: `"${memoryNode}" stale-child.js`, startIdentity: "2026-01-01T00:00:00.0000000Z" },
    ],
  });
  const body = `
$adapters['GetProcessTree']={ param($processId)
  if([int]$processId -eq 101){ return @([pscustomobject]@{ Id=101; ParentId=0; StartIdentity='2026-01-01T00:00:10.0000000Z' }, [pscustomobject]@{ Id=201; ParentId=101; StartIdentity='2026-01-01T00:00:00.0000000Z' }) }
  return @()
}.GetNewClosure()
$adapters['RequestGracefulStop']={ param($processId)
  [void]$state.actions.Add('graceful:'+[int]$processId)
  if([int]$processId -eq 101){ $state.processes=@($state.processes | Where-Object { [int]$_.Id -ne 101 }) }
}.GetNewClosure()
$result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -GracefulStopTimeoutMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; actions=@($state.actions); processes=@($state.processes | ForEach-Object { [int]$_.Id }) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 10))
`;
  const raw = JSON.parse(runPowerShell(scenarioScript(fixture, body))) as {
    status: string;
    actions: string[];
    processes: number[];
  };
  assert.equal(raw.status, "Stopped");
  assert.deepEqual(raw.actions, ["graceful:101"]);
  assert.deepEqual(raw.processes, [201]);
});

test("explicit snapshot root without a pinned manifest fails closed", () => {
  const fixture = createDisposableRepo("", false);
  try {
    const script = `${driverPrefix()}
$deploy=${psQuote(fixture.deploy)}
$errorText=$null
try{ $null=Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $deploy }catch{ $errorText=[string]$_.Exception.Message }
Write-Output ('RESULT:' + (ConvertTo-Json @{ error=$errorText } -Compress))
`;
    const raw = JSON.parse(runPowerShell(script)) as { error: string | null };
    assert.match(raw.error ?? "", /Deployment manifest missing for snapshot root/);
  } finally {
    fixture.cleanup();
  }
});

test("startup retries a transient empty process path instead of declaring the new process gone", () => {
  const script = `${driverPrefix()}
${inMemoryPidPrefix()}
$expected='C:\\tools\\node.exe'
$state=@{ calls=0 }
$adapters=@{
  EnterLock={ param($name,$timeout) return [pscustomobject]@{ Name=$name } }.GetNewClosure()
  ExitLock={ param($mutex) }.GetNewClosure()
  GetListeners={ param($port) return @() }.GetNewClosure()
  FindProcesses={ param($expectedPath) return @() }.GetNewClosure()
  GetProcessStartIdentity={ param($processId) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
  GetProcess={ param($processId)
    $state.calls++
    if($state.calls -eq 1){ return [pscustomobject]@{ Id=123; Path=''; CommandLine=('"'+$expected+'" main.js api') } }
    return [pscustomobject]@{ Id=123; Path=$expected; CommandLine=('"'+$expected+'" main.js api') }
  }.GetNewClosure()
  StopProcess={ param($id) }.GetNewClosure()
  Sleep={ param($ms) }.GetNewClosure()
}
$result=Start-RecoveryService -Name 'api' -ExpectedPath $expected -PidFile 'C:\\runtime\\api.pid' -Start { return [pscustomobject]@{ Id=123 } } -StartupAttempts 3 -StartupDelayMilliseconds 0 -Adapters $adapters
$out=[ordered]@{ status=[string]$result.Status; attempts=[int]$result.Attempts; calls=[int]$state.calls }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
  const result = JSON.parse(runPowerShell(script)) as {
    status: string;
    attempts: number;
    calls: number;
  };
  assert.equal(result.status, "Started");
  assert.equal(result.attempts, 2);
  assert.equal(result.calls, 2);
});

test("real disposable worker survives supervisor launcher with exact pwsh from minimal PATH and pinned cwd", { skip: !isWindows }, async () => {
  const toolsRoot = findRealToolsRoot();
  assert.ok(toolsRoot, "Real bundled tools (.tools node and pwsh) are required for this focused test");
  const fixture = createDisposableRepo(toolsRoot, true);
  const recorded = new Map<number, RecordedProcess>();
  const recordProcesses = () => {
    for (const item of findProcessesByMarker(fixture.base)) recorded.set(item.pid, item);
  };
  let failure: unknown = null;
  const unregisterExitCleanup = registerExitCleanup(() => {
    cleanupProcessesByMarker(fixture.base, [...recorded.values()]);
  });
  try {
    const launcherFile = join(fixture.base, "launcher.ps1");
    const launcherResultFile = join(fixture.outDir, "launcher-result.json");
    const launcher = `${driverPrefix()}
$deploy=${psQuote(fixture.deploy)}
$outDir=${psQuote(fixture.outDir)}
$launcherResultFile=${psQuote(launcherResultFile)}
$secret='do-not-log-this-value'
$env:MM_SUPERVISION_PROBE_OUT=$outDir
$env:Path="$env:SystemRoot\\System32;$env:SystemRoot"
try{
$root=Get-RecoveryCanonicalPath -Path $deploy
$pin=Register-ServiceSupervisionDeployment -DeploymentRoot $root
$lockState=@{ held=@{} }
$adapters=@{
  GetDependencies={ param($rootPath) return @() }.GetNewClosure()
  EnterLock={ param($name,$timeout) $key=[string]$name; if($lockState.held.ContainsKey($key) -and [bool]$lockState.held[$key]){ return $null }; $lockState.held[$key]=$true; return [pscustomobject]@{ Name=$key } }.GetNewClosure()
  ExitLock={ param($mutex) if($null -ne $mutex){ $lockState.held[[string]$mutex.Name]=$false } }.GetNewClosure()
  VerifyVolume={ param($rootPath) return $true }.GetNewClosure()
  TestPause={ param($path) return (Test-Path -LiteralPath $path -PathType Leaf) }.GetNewClosure()
  TestApi={ param($url) return $true }.GetNewClosure()
  GetListeners={ param($port)
    $result=@()
    if([int]$port -eq 3210){
      $pidFile=Join-Path (Join-Path $root '.runtime') 'api.pid'
      $info=Read-RecoveryPidFile -Path $pidFile
      if($info.Exists -and $info.Valid){
        $result += [pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=3210; OwningProcess=[int]$info.Value }
      }
    }
    return $result
  }.GetNewClosure()
  FindProcesses={ param($expectedPath)
    $result=@()
    foreach($process in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)){
      $commandLine=[string]$process.CommandLine
      if($null -eq $process.CommandLine -or -not $commandLine.Contains($root)){ continue }
      $result += [pscustomobject]@{ Id=[int]$process.ProcessId; Path=[string]$process.ExecutablePath; CommandLine=$commandLine }
    }
    return $result
  }.GetNewClosure()
  GetProcess={ param($processId)
    foreach($process in @(Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$processId) -ErrorAction SilentlyContinue)){
      $commandLine=[string]$process.CommandLine
      if($null -eq $process.CommandLine -or -not $commandLine.Contains($root)){ continue }
      return [pscustomobject]@{ Id=[int]$process.ProcessId; Path=[string]$process.ExecutablePath; CommandLine=$commandLine }
    }
    return $null
  }.GetNewClosure()
}
$result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 1000 -ProbationSeconds 30 -Adapters $adapters
$config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
$services=@()
foreach($service in @($result.Services)){
  $services += [ordered]@{ name=[string]$service.Name; status=[string]$service.Status; processId=$service.ProcessId; started=[bool]$service.Started; healthy=[bool]$service.Healthy; attempts=[int]$service.Attempts; error=$service.Error }
}
$out=[ordered]@{
  status=[string]$result.Status
  services=@($services)
  nodePath=[string]$config.NodePath
  pwshPath=[string]$config.PowerShellPath
  manifestFile=[string]$config.DeploymentManifestFile
  nodePathCanonical=[string](Get-RecoveryCanonicalPath -Path (Join-Path (Join-Path $root '.tools') 'node-v24.24.0-win-x64\\node.exe'))
  pwshPathCanonical=[string](Get-RecoveryCanonicalPath -Path (Join-Path (Join-Path $root '.tools') 'pwsh\\pwsh.exe'))
}
[IO.File]::WriteAllText($launcherResultFile, (ConvertTo-Json $out -Compress -Depth 10))
}catch{
[IO.File]::WriteAllText($launcherResultFile, (ConvertTo-Json @{ error=[string]$_.Exception.Message } -Compress))
throw
}
`;
    writeFileSync(launcherFile, launcher);
    const launched = spawnSync(
      shell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", launcherFile],
      { stdio: "ignore", timeout: 60000, windowsHide: true },
    );
    recordProcesses();
    const launcherResultText = existsSync(launcherResultFile)
      ? readFileSync(launcherResultFile, "utf8")
      : "";
    assert.equal(launched.error, undefined, String(launched.error));
    assert.equal(
      launched.status,
      0,
      `launcher exited with status ${launched.status}: ${launcherResultText}`,
    );
    const output = JSON.parse(launcherResultText) as {
      status: string;
      services: { name: string; status: string; processId: number | null; started: boolean; healthy: boolean; attempts: number; error: string | null }[];
      nodePath: string;
      pwshPath: string;
      manifestFile: string;
      nodePathCanonical: string;
      pwshPathCanonical: string;
    };
    assert.equal(output.status, "Probation", JSON.stringify(output));
    const api = output.services.find((service) => service.name === "api");
    const worker = output.services.find((service) => service.name === "worker");
    assert.ok(api && worker, JSON.stringify(output.services));
    assert.equal(api.status, "Probation");
    assert.equal(worker.status, "Probation");

    type WorkerProbeRecord = {
      role: string;
      pid: number;
      cwd: string;
      execPath: string;
      pwshPath: string;
      pwshError: boolean;
      envLoaded: boolean;
      pathEntries: string[];
    };
    let workerRecord: WorkerProbeRecord | null = null;
    const workerFile = join(fixture.outDir, "worker.json");
    for (let attempt = 0; attempt < 50 && !workerRecord; attempt++) {
      if (existsSync(workerFile)) {
        workerRecord = JSON.parse(readFileSync(workerFile, "utf8")) as WorkerProbeRecord;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
    assert.ok(workerRecord, "worker child did not write its probe record");
    assert.equal(workerRecord.role, "worker");
    assert.equal(workerRecord.envLoaded, true);
    assert.equal(workerRecord.pwshError, false, workerRecord.pwshPath);
    assert.equal(
      workerRecord.pwshPath.toLowerCase(),
      realpathSync.native(join(toolsRoot, "pwsh", "pwsh.exe")).toLowerCase(),
    );
    assert.equal(workerRecord.pwshPath.toLowerCase(), output.pwshPathCanonical.toLowerCase());
    assert.equal(workerRecord.cwd.toLowerCase(), realpathSync.native(fixture.deploy).toLowerCase());
    assert.equal(
      realpathSync.native(workerRecord.execPath).toLowerCase(),
      output.nodePathCanonical.toLowerCase(),
    );
    const expectedPathEntries = [
      dirname(output.nodePathCanonical),
      join(toolsRoot, "node_modules", ".bin"),
      join(toolsRoot, "pgsql", "bin"),
      dirname(output.pwshPathCanonical),
    ]
      .filter((entry) => existsSync(entry))
      .map((entry) => realpathSync.native(entry).toLowerCase());
    assert.deepEqual(
      workerRecord.pathEntries.slice(0, expectedPathEntries.length).map((entry) => entry.toLowerCase()),
      expectedPathEntries,
    );
    assert.ok(process.kill(workerRecord.pid, 0), "worker should survive after the launcher exits");
    recordProcesses();
    const apiFile = join(fixture.outDir, "api.json");
    for (let attempt = 0; attempt < 20 && !existsSync(apiFile); attempt++) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
    if (existsSync(apiFile)) {
      const apiRecord = JSON.parse(readFileSync(apiFile, "utf8")) as { pid: number };
      assert.ok(process.kill(apiRecord.pid, 0), "api child should survive after the launcher exits");
      recordProcesses();
    }
    const runtime = join(fixture.deploy, ".runtime");
    const combined = [
      readFileSync(join(runtime, "service-supervision.log"), "utf8"),
      readFileSync(join(runtime, "service-supervision.json"), "utf8"),
      readFileSync(output.manifestFile, "utf8"),
    ].join("\n");
    assert.equal(combined.includes("do-not-log-this-value"), false);
  } catch (error) {
    failure = error;
  }
  let survivors: RecordedProcess[] = [];
  try {
    recordProcesses();
    survivors = cleanupProcessesByMarker(fixture.base, [...recorded.values()]);
  } finally {
    unregisterExitCleanup();
    fixture.cleanup();
  }
  assert.deepEqual(survivors, [], `test processes survived cleanup: ${JSON.stringify(survivors)}`);
  if (failure) throw failure;
});

test("root mm.ps1 hands over to the pinned snapshot mm.ps1 with arguments, piped input and exit code", () => {
  const fixture = createDisposableRepo("", false);
  try {
    copyFileSync(join(projectRoot, "mm.ps1"), join(fixture.repo, "mm.ps1"));
    copyFileSync(join(projectRoot, "scripts", "env.ps1"), join(fixture.repo, "scripts", "env.ps1"));
    copyFileSync(join(projectRoot, "scripts", "env.ps1"), join(fixture.deploy, "scripts", "env.ps1"));
    const fakeSnapshotMm = `$ErrorActionPreference='Stop'
$stdin=''
if($MyInvocation.ExpectingInput){$stdin=((@($input)) -join "\`n")}
$out=[ordered]@{ args=@($args | ForEach-Object { [string]$_ }); stdin=$stdin }
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Write-Output ('CHILD:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $out -Compress))))
exit 7
`;
    writeFileSync(join(fixture.deploy, "mm.ps1"), fakeSnapshotMm);
    const pin = `${driverPrefix()}
$deploy=${psQuote(fixture.deploy)}
$null=Register-ServiceSupervisionDeployment -DeploymentRoot (Get-RecoveryCanonicalPath -Path $deploy)
Write-Output ('RESULT:' + (ConvertTo-Json @{ ok=$true } -Compress))
`;
    JSON.parse(runPowerShell(pin));
    const args = ["say", "caf\u00e9 \"quoted\" 'single'", "line two"];
    const result = spawnSync(
      shell,
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(fixture.repo, "mm.ps1"), ...args],
      { encoding: "utf8", input: "piped caf\u00e9\nsecond line\n", timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 7, `stdout=${result.stdout} stderr=${result.stderr}`);
    const marker = result.stdout.split(/\r?\n/).find((line) => line.startsWith("CHILD:"));
    assert.ok(marker, `Missing CHILD marker. stdout=${result.stdout} stderr=${result.stderr}`);
    const payload = JSON.parse(Buffer.from(marker.slice("CHILD:".length), "base64").toString("utf8")) as {
      args: string[];
      stdin: string;
    };
    assert.deepEqual(payload.args, args);
    assert.equal(payload.stdin.replace(/\r\n/g, "\n"), "piped caf\u00e9\nsecond line");

    copyFileSync(join(projectRoot, "mm.ps1"), join(fixture.deploy, "mm.ps1"));
    const direct = spawnSync(
      shell,
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(fixture.deploy, "mm.ps1"), "diag", "health"],
      { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(direct.error, undefined);
    assert.notEqual(direct.status, 0);
    assert.match(`${direct.stdout}\n${direct.stderr}`, /node\.exe|Run scripts\/start\.ps1 first/);
    assert.doesNotMatch(`${direct.stdout}\n${direct.stderr}`, /CHILD:/);
  } finally {
    fixture.cleanup();
  }
});
