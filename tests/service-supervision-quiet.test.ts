import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const scriptsRoot = resolve(projectRoot, "scripts");
const recoveryPath = resolve(scriptsRoot, "service-recovery.ps1");
const supervisorPath = resolve(scriptsRoot, "service-supervisor.ps1");
const isWindows = process.platform === "win32";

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
      timeout: 30000,
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("PowerShell is required for service supervision tests");
}

const shell = findPowerShell();

function runPowerShell(script: string, timeout = 120000): string {
  const args = ["-NoProfile", "-NonInteractive"];
  if (isWindows) args.push("-ExecutionPolicy", "Bypass");
  args.push(
    "-Command",
    "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))",
  );
  const result = spawnSync(shell, args, {
    encoding: "utf8",
    input: script,
    timeout,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `PowerShell failed (status ${result.status}): ${result.stderr}\n${result.stdout}`,
  );
  return result.stdout.trim();
}

function runPowerShellJson<T>(script: string, timeout = 120000): T {
  const stdout = runPowerShell(script, timeout);
  const index = stdout.lastIndexOf("RESULT:");
  assert.ok(index >= 0, `Missing RESULT marker. stdout=${stdout}`);
  const line = stdout.slice(index + "RESULT:".length).split(/\r?\n/)[0];
  return JSON.parse(line) as T;
}

function findToolsRoot(): string | null {
  const candidates = [process.env.MM_SUPERVISION_TOOLS, join(projectRoot, ".tools")].filter(
    (value): value is string => Boolean(value),
  );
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

interface QuietFixture {
  base: string;
  repo: string;
  deploy: string;
  toolsRoot: string;
  junctions: string[];
  cleanup(): void;
}

function removeJunction(path: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) rmdirSync(path);
}

function createQuietFixture(
  realToolsRoot: string,
  extraFiles = 12,
  options: { realTools?: boolean; realPwsh?: boolean; jellyfin?: boolean; allDeps?: boolean } = {},
): QuietFixture {
  const base = mkdtempSync(join(tmpdir(), "mm-service-supervision-quiet-"));
  const repo = join(base, "repo with spaces");
  const deploy = join(repo, ".data", "deploy-quiet");
  const junctions: string[] = [];
  let toolsRoot = realToolsRoot;
  if (!options.realTools) {
    toolsRoot = join(base, "fixture tools");
    mkdirSync(join(toolsRoot, "node-v24.24.0-win-x64"), { recursive: true });
    writeFileSync(join(toolsRoot, "node-v24.24.0-win-x64", "node.exe"), "fixture node\n");
    if (options.realPwsh) {
      symlinkSync(join(realToolsRoot, "pwsh"), join(toolsRoot, "pwsh"), "junction");
      junctions.push(join(toolsRoot, "pwsh"));
    } else {
      mkdirSync(join(toolsRoot, "pwsh"), { recursive: true });
      writeFileSync(join(toolsRoot, "pwsh", "pwsh.exe"), "fixture pwsh\n");
    }
    if (options.jellyfin) {
      mkdirSync(join(toolsRoot, "jellyfin"), { recursive: true });
      writeFileSync(join(toolsRoot, "jellyfin", "jellyfin.exe"), "fixture jellyfin\n");
    }
    if (options.allDeps) {
      for (const dir of [
        join(toolsRoot, "pgsql", "bin"),
        join(toolsRoot, "redis", "Memurai"),
        join(toolsRoot, "FlareSolverr", "flaresolverr"),
        join(toolsRoot, "Prowlarr"),
        join(toolsRoot, "java", "bin"),
      ]) {
        mkdirSync(dir, { recursive: true });
      }
      for (const file of [
        join(toolsRoot, "pgsql", "bin", "pg_ctl.exe"),
        join(toolsRoot, "pgsql", "bin", "psql.exe"),
        join(toolsRoot, "pgsql", "bin", "postgres.exe"),
        join(toolsRoot, "redis", "Memurai", "memurai.exe"),
        join(toolsRoot, "redis", "Memurai", "memurai-cli.exe"),
        join(toolsRoot, "FlareSolverr", "flaresolverr", "flaresolverr.exe"),
        join(toolsRoot, "Prowlarr", "Prowlarr.Console.exe"),
        join(toolsRoot, "java", "bin", "java.exe"),
        join(toolsRoot, "komga.jar"),
        join(toolsRoot, "qbittorrent.exe"),
      ]) {
        writeFileSync(file, "fixture tool\n");
      }
    }
  }
  const addJunction = (target: string, link: string): void => {
    symlinkSync(target, link, "junction");
    junctions.push(link);
  };
  for (const dir of [
    join(repo, ".runtime"),
    join(repo, "migrations"),
    join(repo, "scripts"),
    join(repo, "dist", "apps", "manager"),
    join(repo, "dist", "packages", "core"),
    join(deploy, "scripts"),
    join(deploy, "migrations"),
    join(deploy, "dist", "apps", "manager"),
    join(deploy, "dist", "packages", "core"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const script of [
    "service-recovery.ps1",
    "service-supervisor.ps1",
    "volume.ps1",
    "detached-launch.ps1",
  ]) {
    copyFileSync(join(scriptsRoot, script), join(repo, "scripts", script));
    copyFileSync(join(scriptsRoot, script), join(deploy, "scripts", script));
  }
  for (const target of [repo, deploy]) {
    writeFileSync(join(target, "dist", "apps", "manager", "main.js"), "console.log('fixture');\n");
    writeFileSync(join(target, "dist", "packages", "core", "index.js"), "module.exports = 1;\n");
    for (let index = 0; index < extraFiles; index += 1) {
      writeFileSync(
        join(target, "dist", "packages", "core", `f${index}.js`),
        `module.exports = ${index};\n`,
      );
    }
  }
  writeFileSync(join(repo, ".env"), "SECRET_SENTINEL=do-not-log-this-value\nDUMMY_SETTING=1\n");
  linkSync(join(repo, ".env"), join(deploy, ".env"));
  addJunction(toolsRoot, join(repo, ".tools"));
  addJunction(toolsRoot, join(deploy, ".tools"));
  addJunction(join(repo, ".runtime"), join(deploy, ".runtime"));
  const fixture: QuietFixture = {
    base,
    repo,
    deploy,
    toolsRoot,
    junctions,
    cleanup(): void {
      for (const junction of [...fixture.junctions].reverse()) removeJunction(junction);
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {}
    },
  };
  return fixture;
}

function pinDeployment(fixture: QuietFixture): string {
  const script = `$ErrorActionPreference='Stop'; . ${psQuote(recoveryPath)}; . ${psQuote(supervisorPath)}; $r=Register-ServiceSupervisionDeployment -DeploymentRoot ${psQuote(fixture.deploy)}; [Console]::Out.Write($r.DeploymentRoot)`;
  return runPowerShell(script, 120000);
}

function driverPrefix(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `. ${psQuote(recoveryPath)}`,
    `. ${psQuote(supervisorPath)}`,
  ].join("\n");
}

function cycleScript(fixture: QuietFixture, root: string, body: string): string {
  const startId = "2026-01-01T00:00:00.0000000Z";
  return `${driverPrefix()}
$root=${psQuote(root)}
$repo=${psQuote(fixture.repo)}
$runtime=Join-Path $repo '.runtime'
$startId=${psQuote(startId)}
$config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
$nodePath=[string]$config.NodePath
$state=@{
  processes=(New-Object System.Collections.ArrayList)
  listeners=(New-Object System.Collections.ArrayList)
  actions=(New-Object System.Collections.ArrayList)
  hashCalls=(New-Object System.Collections.ArrayList)
  hashCountAtStart=(New-Object System.Collections.ArrayList)
  ticks=@{}
  depPids=@{ postgres=2001; redis=2002; flaresolverr=2003; prowlarr=2004; komga=2005; qbittorrent=2006 }
  depCalls=(New-Object System.Collections.ArrayList)
  logs=(New-Object System.Collections.ArrayList)
  startCalls=0
  stopCalls=0
  volumeCalls=0
  volumeFastCalls=0
  stateWrites=0
  nextPid=9100
  now=[int64][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  volumeFail=$false
  volumeFast=$true
  apiProbe=$true
  webChatSupported=$false
  failDependencies=@()
  failCheckOnly=@()
  failStarts=@()
  failFastProbes=@()
  fastProbeCalls=(New-Object System.Collections.ArrayList)
  identityOverrides=@{}
  processOwners=@{}
  bootUptimeMs=[int64][Environment]::TickCount64
}
function Add-FakeProcess {
  param($state,[int]$id,[string]$path,[string]$commandLine,[string]$tick)
  [void]$state.processes.Add([pscustomobject]@{ Id=[int]$id; Path=[string]$path; CommandLine=[string]$commandLine })
  $state.ticks[[string]$id]=[string]$tick
}
function Add-FakeListener {
  param($state,[int]$port,[int]$owner,[string]$address='127.0.0.1')
  if($port -gt 0){[void]$state.listeners.Add([pscustomobject]@{ LocalAddress=$address; LocalPort=[int]$port; OwningProcess=[int]$owner })}
}
function Add-FakeService {
  param($state,[string]$name,[int]$id,[int]$port)
  $launch=''
  if($name -eq 'api'){$launch=[string]$config.ApiArguments}
  elseif($name -eq 'worker'){$launch=[string]$config.WorkerArguments}
  elseif($name -eq 'web-chat'){$launch=[string]$config.WebChatArguments}
  Add-FakeProcess $state $id $nodePath ($nodePath+' '+$launch) ([string]$id)
  Add-FakeListener $state $port $id
}
Add-FakeService $state 'api' 9001 ([int]$config.ApiPort)
Add-FakeService $state 'worker' 9002 0
[IO.File]::WriteAllText($config.ApiPidFile,("9001\`n$startId\`n"))
[IO.File]::WriteAllText($config.WorkerPidFile,("9002\`n$startId\`n"))
foreach($depName in @($state.depPids.Keys)){
  $depId=[int]$state.depPids[$depName]
  $endpoint=Get-ServiceSupervisionDependencyEndpoint -Name $depName
  Add-FakeProcess $state $depId 'C:\\fake\\dependency.exe' ('dependency '+$depName) ([string]$depId)
  Add-FakeListener $state ([int]$endpoint.Port) $depId
}
$adapters=@{
  EnterLock=({ param($name,$timeout) return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure())
  ExitLock=({ param($mutex) }.GetNewClosure())
  CurrentUserId=({ return 'TEST\\owner' }.GetNewClosure())
  GetProcessOwner=({ param($processId)
    $key=[string][int]$processId
    if($state.processOwners.ContainsKey($key)){return [string]$state.processOwners[$key]}
    return 'TEST\\owner'
  }.GetNewClosure())
  ResolveDeploymentRoot=({ param($path) return $root }.GetNewClosure())
  GetDeploymentPathState=({ param($rootPath,$relativePath,$isFile,$hash)
    if($hash){[void]$state.hashCalls.Add([string]$relativePath)}
    return (Get-ServiceSupervisionNativePathState -DeploymentRoot $rootPath -RelativePath $relativePath -IsFile ([bool]$isFile) -Hash ([bool]$hash))
  }.GetNewClosure())
  VerifyVolume=({ param($rootPath)
    $state.volumeCalls++
    if($state.volumeFail){throw 'Storage drive D: unavailable'}
    return $true
  }.GetNewClosure())
  VerifyVolumeFast=({ param($rootPath)
    $state.volumeFastCalls++
    return [bool]$state.volumeFast
  }.GetNewClosure())
  EnsureRuntime=({ param($directory) }.GetNewClosure())
  WriteState=({ param($path,$content)
    $state.stateWrites++
    Write-ServiceSupervisionTextFile -Path $path -Text $content
  }.GetNewClosure())
  Log=({ param($message) [void]$state.logs.Add([string]$message) }.GetNewClosure())
  NowUnixSeconds=({ return [int64]$state.now }.GetNewClosure())
  GetBootUptimeMilliseconds=({ return [int64]$state.bootUptimeMs }.GetNewClosure())
  Sleep=({ param($milliseconds) }.GetNewClosure())
  TestApi=({ param($url) return [bool]$state.apiProbe }.GetNewClosure())
  TestFastProbe=({ param($probeName,$probeConfig)
    [void]$state.fastProbeCalls.Add([string]$probeName)
    if(@($state.failFastProbes) -contains [string]$probeName){return $false}
    return $true
  }.GetNewClosure())
  TestWebChatSupported=({ param($path) return [bool]$state.webChatSupported }.GetNewClosure())
  GetProcessStartIdentity=({ param($processId)
    if(@($state.processes | Where-Object { [int]$_.Id -eq [int]$processId }).Count -gt 0){
      $key=[string][int]$processId
      if($state.identityOverrides.ContainsKey($key)){return [string]$state.identityOverrides[$key]}
      return $startId
    }
    return $null
  }.GetNewClosure())
  GetFastProcessStartTicks=({ param($processId)
    $key=[string][int]$processId
    if($state.ticks.ContainsKey($key)){return [string]$state.ticks[$key]}
    return $null
  }.GetNewClosure())
  GetListeners=({ param($port)
    $result=@()
    foreach($listener in @($state.listeners)){ if([int]$listener.LocalPort -eq [int]$port){ $result+=$listener } }
    return $result
  }.GetNewClosure())
  GetFastListeners=({ return @($state.listeners) }.GetNewClosure())
  GetProcessListeners=({ param($processId)
    $result=@()
    foreach($listener in @($state.listeners)){ if([int]$listener.OwningProcess -eq [int]$processId){ $result+=$listener } }
    return $result
  }.GetNewClosure())
  GetProcess=({ param($processId)
    foreach($process in @($state.processes)){ if([int]$process.Id -eq [int]$processId){ return $process } }
    return $null
  }.GetNewClosure())
  FindProcesses=({ param($expectedPath) return @($state.processes) }.GetNewClosure())
  StopProcess=({ param($processId)
    $state.stopCalls++
    [void]$state.actions.Add('stop:'+[int]$processId)
    $kept=@(); foreach($process in @($state.processes)){ if([int]$process.Id -ne [int]$processId){ $kept+=$process } }
    $state.processes=@($kept)
    $keptListeners=@(); foreach($listener in @($state.listeners)){ if([int]$listener.OwningProcess -ne [int]$processId){ $keptListeners+=$listener } }
    $state.listeners=@($keptListeners)
    $state.ticks.Remove([string][int]$processId)
  }.GetNewClosure())
  StartProcess=({ param($service)
    [void]$state.hashCountAtStart.Add([int]$state.hashCalls.Count)
    $state.startCalls++
    if(@($state.failStarts) -contains [string]$service.Name){throw ("simulated start failure: "+[string]$service.Name)}
    $state.nextPid++
    $newId=[int]$state.nextPid
    [void]$state.actions.Add('start:'+[string]$service.Name)
    $launch=[string]$service.LaunchArguments
    $expectedPath=[string](Get-RecoveryField $service 'ExpectedPath')
    if([string]::IsNullOrWhiteSpace($expectedPath)){$expectedPath=$nodePath}
    Add-FakeProcess $state $newId $expectedPath ($expectedPath+' '+$launch) ([string]$newId)
    $servicePort=0
    if($null -ne (Get-RecoveryField $service 'Port')){$servicePort=[int](Get-RecoveryField $service 'Port')}
    if($servicePort -gt 0){Add-FakeListener $state $servicePort $newId}
    return [pscustomobject]@{ Id=$newId }
  }.GetNewClosure())
  GetDependencies=({ param($rootPath)
    return @(
      [pscustomobject]@{Name='postgres';Order=10;Required=$true},
      [pscustomobject]@{Name='redis';Order=20;Required=$true},
      [pscustomobject]@{Name='flaresolverr';Order=30;Required=$true},
      [pscustomobject]@{Name='prowlarr';Order=40;Required=$true},
      [pscustomobject]@{Name='komga';Order=50;Required=$true},
      [pscustomobject]@{Name='qbittorrent';Order=60;Required=$true}
    )
  }.GetNewClosure())
  InvokeDependency=({ param($definition,$rootPath,$checkOnly=$false)
    $name=[string]$definition.Name
    [void]$state.depCalls.Add($name)
    [void]$state.actions.Add('dependency:'+$name)
    if($checkOnly -and (@($state.failCheckOnly) -contains $name)){throw ("dependency unavailable: "+$name)}
    if(@($state.failDependencies) -contains $name){throw ("simulated dependency failure: "+$name)}
    return [pscustomobject]@{ Name=$name; Status='Adopted'; ProcessId=[int]$state.depPids[$name]; Started=$false; Healthy=$true; PidRepaired=$false; Recovered=$false; Attempts=0 }
  }.GetNewClosure())
}
function Run-Cycle {
  $sw=[Diagnostics.Stopwatch]::StartNew()
  $cpu0=[Diagnostics.Process]::GetCurrentProcess().TotalProcessorTime.TotalMilliseconds
  $outcome=[ordered]@{ ok=$false; error=$null; status=$null; fast=$false; services=@(); wallMs=0; cpuMs=0 }
  try{
    $result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 1000 -ProbationSeconds 60 -Adapters $adapters
    $outcome.ok=$true
    $outcome.status=[string]$result.Status
    $outcome.fast=[bool](Get-RecoveryField $result 'Fast')
    $services=@()
    foreach($svc in @($result.Services)){
      $services+=[ordered]@{ name=[string]$svc.Name; status=[string]$svc.Status; pid=$svc.ProcessId; started=[bool]$svc.Started; healthy=[bool]$svc.Healthy; cooldownUntil=$svc.CooldownUntilEpochSeconds; error=$(if($null -eq $svc.Error){$null}else{[string]$svc.Error}) }
    }
    $outcome.services=$services
  }catch{
    $outcome.error=[string]$_.Exception.Message
  }
  $sw.Stop()
  $cpu1=[Diagnostics.Process]::GetCurrentProcess().TotalProcessorTime.TotalMilliseconds
  $outcome.wallMs=[math]::Round($sw.Elapsed.TotalMilliseconds)
  $outcome.cpuMs=[math]::Round($cpu1-$cpu0)
  return $outcome
}
function Get-StateSummary {
  return [ordered]@{
    hashCalls=@($state.hashCalls)
    hashCountAtStart=@($state.hashCountAtStart)
    depCalls=@($state.depCalls)
    actions=@($state.actions)
    logs=@($state.logs)
    startCalls=[int]$state.startCalls
    stopCalls=[int]$state.stopCalls
    volumeCalls=[int]$state.volumeCalls
    volumeFastCalls=[int]$state.volumeFastCalls
    stateWrites=[int]$state.stateWrites
    fastExists=(Test-Path -LiteralPath $config.FastStateFile -PathType Leaf)
    pauseExists=(Test-Path -LiteralPath $config.PauseFile -PathType Leaf)
    fastProbeCalls=@($state.fastProbeCalls)
  }
}
${body}
`;
}

test("task definition uses a windowless conhost headless host, 5 minute interval, 10 minute limit and below-normal priority", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const root = pinDeployment(fixture);
    const script = `${driverPrefix()}
$root=${psQuote(root)}
$d=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $root -UserId 'TEST\\owner'
$legacy=[pscustomobject]@{
  Actions=@([pscustomobject]@{ Execute=[string]$d.PowerShellPath; Arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$d.ScriptPath+'" -DeploymentRoot "'+$root+'" -Run'; WorkingDirectory=$root })
  Principal=[pscustomobject]@{ UserId='TEST\\owner'; LogonType='Interactive'; RunLevel='Limited' }
}
$spoofHost=[pscustomobject]@{
  Actions=@([pscustomobject]@{ Execute='C:\\Windows\\System32\\cmd.exe'; Arguments=$d.Arguments; WorkingDirectory=$root })
  Principal=$legacy.Principal
}
$spoofPwsh=[pscustomobject]@{
  Actions=@([pscustomobject]@{ Execute='C:\\Windows\\System32\\conhost.exe'; Arguments=('--headless "C:\\other\\pwsh.exe" -NoLogo -File "'+$d.ScriptPath+'" -Run'); WorkingDirectory=$root })
  Principal=$legacy.Principal
}
$spoofCommand=[pscustomobject]@{
  Actions=@([pscustomobject]@{ Execute='C:\\Windows\\System32\\conhost.exe'; Arguments=('--headless "'+$d.PowerShellPath+'" -NoLogo -Command "echo '+$d.ScriptPath+'"'); WorkingDirectory=$root })
  Principal=$legacy.Principal
}
$spoofNoHeadless=[pscustomobject]@{
  Actions=@([pscustomobject]@{ Execute='C:\\Windows\\System32\\conhost.exe'; Arguments=('-NoLogo -File "'+$d.ScriptPath+'" -Run'); WorkingDirectory=$root })
  Principal=$legacy.Principal
}
$out=[ordered]@{
  executable=[string]$d.Executable
  arguments=[string]$d.Arguments
  scriptPath=[string]$d.ScriptPath
  powershellPath=[string]$d.PowerShellPath
  workingDirectory=[string]$d.WorkingDirectory
  interval=[int]$d.IntervalMinutes
  repetition=[int64]$d.RepetitionIntervalSeconds
  duration=[int64]$d.RepetitionDurationSeconds
  limit=[int]$d.ExecutionTimeLimitSeconds
  priority=[int]$d.Priority
  settingsLimit=[int64]$d.Settings.ExecutionTimeLimitSeconds
  settingsPriority=[int]$d.Settings.Priority
  settingsEnabled=[bool]$d.Settings.Enabled
  multipleInstances=[string]$d.MultipleInstances
  startWhenAvailable=[bool]$d.Settings.StartWhenAvailable
  allowBatteries=[bool]$d.Settings.AllowStartIfOnBatteries
  dontStopBatteries=[bool]$d.Settings.DontStopIfGoingOnBatteries
  principalLogon=[string]$d.Principal.LogonType
  principalRunLevel=[string]$d.Principal.RunLevel
  ownedNew=(Test-ServiceSupervisionTaskOwned -Existing ([pscustomobject]@{ Actions=@([pscustomobject]@{ Execute=$d.Executable; Arguments=$d.Arguments; WorkingDirectory=$d.WorkingDirectory }); Principal=[pscustomobject]@{ UserId='TEST\\owner'; LogonType='Interactive'; RunLevel='Limited' } }) -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
  ownedLegacy=(Test-ServiceSupervisionTaskOwned -Existing $legacy -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
  ownedSpoofHost=(Test-ServiceSupervisionTaskOwned -Existing $spoofHost -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
  ownedSpoofPwsh=(Test-ServiceSupervisionTaskOwned -Existing $spoofPwsh -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
  ownedSpoofCommand=(Test-ServiceSupervisionTaskOwned -Existing $spoofCommand -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
  ownedSpoofNoHeadless=(Test-ServiceSupervisionTaskOwned -Existing $spoofNoHeadless -DeploymentRoot $root -ExpectedUserId 'TEST\\owner')
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
    const raw = runPowerShellJson<{
      executable: string;
      arguments: string;
      scriptPath: string;
      powershellPath: string;
      workingDirectory: string;
      interval: number;
      repetition: number;
      duration: number;
      limit: number;
      priority: number;
      settingsLimit: number;
      settingsPriority: number;
      settingsEnabled: boolean;
      multipleInstances: string;
      startWhenAvailable: boolean;
      allowBatteries: boolean;
      dontStopBatteries: boolean;
      principalLogon: string;
      principalRunLevel: string;
      ownedNew: boolean;
      ownedLegacy: boolean;
      ownedSpoofHost: boolean;
      ownedSpoofPwsh: boolean;
      ownedSpoofCommand: boolean;
      ownedSpoofNoHeadless: boolean;
    }>(script);
    const conhost = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\conhost.exe`;
    assert.equal(realpathSync.native(raw.executable).toLowerCase(), realpathSync.native(conhost).toLowerCase());
    assert.equal(raw.workingDirectory.toLowerCase(), realpathSync.native(root).toLowerCase());
    assert.equal(raw.interval, 5);
    assert.equal(raw.repetition, 300);
    assert.equal(raw.duration, 3650 * 86400);
    assert.equal(raw.limit, 600);
    assert.equal(raw.settingsLimit, 600);
    assert.equal(raw.priority, 8);
    assert.equal(raw.settingsPriority, 8);
    assert.equal(raw.settingsEnabled, true);
    assert.equal(raw.multipleInstances, "IgnoreNew");
    assert.equal(raw.startWhenAvailable, true);
    assert.equal(raw.allowBatteries, true);
    assert.equal(raw.dontStopBatteries, true);
    assert.equal(raw.principalLogon, "Interactive");
    assert.equal(raw.principalRunLevel, "Limited");
    assert.ok(raw.arguments.startsWith(`--headless "${raw.powershellPath}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `));
    assert.ok(raw.arguments.includes(`-DeploymentRoot "${root}" -Run -IntervalMinutes 5`));
    assert.ok(raw.arguments.includes(`-File "${raw.scriptPath}"`));
    assert.equal(raw.arguments.includes("-Command"), false);
    assert.equal(raw.ownedNew, true);
    assert.equal(raw.ownedLegacy, true);
    assert.equal(raw.ownedSpoofHost, false);
    assert.equal(raw.ownedSpoofPwsh, false);
    assert.equal(raw.ownedSpoofCommand, false);
    assert.equal(raw.ownedSpoofNoHeadless, false);
    const supervisorSource = readFileSync(supervisorPath, "utf8");
    assert.match(supervisorSource, /-ExecutionTimeLimit \(New-TimeSpan -Seconds/);
    assert.match(supervisorSource, /-Priority \(\[int\]\$Definition\.Priority\)/);
    assert.match(supervisorSource, /--headless/);
    const unattendedSource = readFileSync(resolve(scriptsRoot, "unattended-startup.ps1"), "utf8");
    assert.match(unattendedSource, /-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File/);
  } finally {
    fixture.cleanup();
  }
});

test("pause and resume command files work from folders with spaces and act on the shared pause marker", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 1, { realTools: true });
  try {
    const pauseSource = readFileSync(join(projectRoot, "Pause Service Supervision.cmd"), "utf8");
    const resumeSource = readFileSync(join(projectRoot, "Resume Service Supervision.cmd"), "utf8");
    for (const [name, content, flag] of [
      ["pause", pauseSource, "-Pause"],
      ["resume", resumeSource, "-Resume"],
    ] as const) {
      assert.match(content, /%~dp0\.tools\\pwsh\\pwsh\.exe/);
      assert.match(content, /-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass/);
      assert.match(content, /scripts\\service-supervisor\.ps1/);
      assert.ok(content.includes(`${flag} -DeploymentRoot "%~dp0."`), name);
      assert.match(content, /"%~dp0/);
    }
    assert.ok(pauseSource.includes("-PauseReason"));
    assert.match(resumeSource, /Service supervision is resumed/);
    const root = pinDeployment(fixture);
    writeFileSync(join(fixture.repo, "Pause Service Supervision.cmd"), pauseSource);
    writeFileSync(join(fixture.repo, "Resume Service Supervision.cmd"), resumeSource);
    writeFileSync(join(fixture.deploy, "Pause Service Supervision.cmd"), pauseSource);
    writeFileSync(join(fixture.deploy, "Resume Service Supervision.cmd"), resumeSource);
    const wrapper = `param([switch]$Pause,[switch]$Resume,[string]$DeploymentRoot,[string]$PauseReason='')
$ErrorActionPreference='Stop'
$doPause=[bool]$Pause
$doResume=[bool]$Resume
$targetRoot=$DeploymentRoot
$reason=$PauseReason
. ${psQuote(recoveryPath)}
. ${psQuote(supervisorPath)}
$lockAdapters=@{
  EnterLock={ param($name,$timeout) return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) }.GetNewClosure()
}
if($doPause){ $r=Set-ServiceSupervisionPause -DeploymentRoot $targetRoot -Reason $reason -Adapters $lockAdapters; Write-Output ('Service supervision pause: '+$r.Status); exit 0 }
if($doResume){ $r=Clear-ServiceSupervisionPause -DeploymentRoot $targetRoot -Adapters $lockAdapters; Write-Output ('Service supervision resume: '+$r.Status); exit 0 }
exit 1
`;
    writeFileSync(join(fixture.repo, "scripts", "service-supervisor.ps1"), wrapper);
    writeFileSync(join(fixture.deploy, "scripts", "service-supervisor.ps1"), wrapper);
    const pauseFile = join(fixture.repo, ".runtime", "service-supervision.pause");
    const runCmd = (directory: string, file: string) =>
      spawnSync("cmd.exe", ["/d", "/c", join(directory, file)], {
        cwd: directory,
        input: "\r\n",
        encoding: "utf8",
        timeout: 60000,
        windowsHide: true,
      });
    const firstPause = runCmd(fixture.repo, "Pause Service Supervision.cmd");
    assert.equal(firstPause.status, 0, firstPause.stdout + firstPause.stderr);
    assert.equal(existsSync(pauseFile), true, "pause cmd must create the shared pause marker");
    const secondPause = runCmd(fixture.deploy, "Pause Service Supervision.cmd");
    assert.equal(secondPause.status, 0, secondPause.stdout + secondPause.stderr);
    assert.equal(existsSync(pauseFile), true);
    const pausedScript = `${driverPrefix()}
$root=${psQuote(root)}
$result=Invoke-ServiceSupervision -DeploymentRoot $root -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 1000 -ProbationSeconds 60 -Adapters @{
  EnterLock={ param($name,$timeout) return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) }.GetNewClosure()
  ResolveDeploymentRoot={ param($p) return $root }.GetNewClosure()
  VerifyVolume={ param($p) throw 'volume must not run while paused' }.GetNewClosure()
  InvokeDependency={ param($d,$p) throw 'dependency must not run while paused' }.GetNewClosure()
  StartProcess={ param($s) throw 'start must not run while paused' }.GetNewClosure()
}
Write-Output ('RESULT:' + (ConvertTo-Json ([ordered]@{ status=[string]$result.Status; paused=[bool]$result.Paused; services=@($result.Services).Count }) -Compress))
`;
    const paused = runPowerShellJson<{ status: string; paused: boolean; services: number }>(pausedScript);
    assert.equal(paused.status, "Paused");
    assert.equal(paused.paused, true);
    assert.equal(paused.services, 0);
    const firstResume = runCmd(fixture.repo, "Resume Service Supervision.cmd");
    assert.equal(firstResume.status, 0, firstResume.stdout + firstResume.stderr);
    assert.equal(existsSync(pauseFile), false, "resume cmd must remove the shared pause marker");
    const secondResume = runCmd(fixture.deploy, "Resume Service Supervision.cmd");
    assert.equal(secondResume.status, 0, secondResume.stdout + secondResume.stderr);
    assert.equal(existsSync(pauseFile), false);
  } finally {
    fixture.cleanup();
  }
});

test("a manual stop stays stopped across scheduled passes until the user starts again", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 1);
  try {
    const root = pinDeployment(fixture);
    const stoppedFile = join(fixture.repo, ".runtime", "service-supervision.stopped");
    const script = cycleScript(
      fixture,
      root,
      `
$null=Set-ServiceSupervisionPause -DeploymentRoot $root -Reason 'manual stop test'
$stopResult=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $root -StartupLockTimeoutMilliseconds 0 -Adapters $adapters
$null=Clear-ServiceSupervisionPause -DeploymentRoot $root
$stoppedExistsAfterStop=(Test-Path -LiteralPath $config.StoppedFile -PathType Leaf)
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.hashCalls.Clear()
$scheduledRun=Run-Cycle
$scheduledSummary=Get-StateSummary
$out=[ordered]@{ stopStatus=[string]$stopResult.Status; stoppedExistsAfterStop=$stoppedExistsAfterStop; scheduled=$scheduledRun; scheduledSummary=$scheduledSummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      stopStatus: string;
      stoppedExistsAfterStop: boolean;
      scheduled: { ok: boolean; status: string | null; fast: boolean; services: { name: string; status: string }[] };
      scheduledSummary: { actions: string[]; depCalls: string[]; startCalls: number; hashCalls: string[]; pauseExists: boolean };
    }>(script);
    assert.equal(raw.stoppedExistsAfterStop, true);
    assert.equal(raw.scheduled.ok, true);
    assert.equal(raw.scheduled.status, "Stopped");
    assert.equal(raw.scheduled.fast, false);
    assert.deepEqual(raw.scheduled.services, []);
    assert.deepEqual(raw.scheduledSummary.actions, []);
    assert.deepEqual(raw.scheduledSummary.depCalls, []);
    assert.equal(raw.scheduledSummary.startCalls, 0);
    assert.equal(raw.scheduledSummary.hashCalls.length, 0);
    assert.equal(raw.scheduledSummary.pauseExists, false);
    assert.equal(existsSync(stoppedFile), true);
    // A scheduled pass on a stopped deployment returns Stopped without reading or acting.
    const probeDeploy = join(fixture.base, "stopped probe deploy");
    mkdirSync(join(probeDeploy, ".runtime"), { recursive: true });
    const probeStopped = join(probeDeploy, ".runtime", "service-supervision.stopped");
    writeFileSync(probeStopped, "{}");
    const pwsh = join(toolsRoot, "pwsh", "pwsh.exe");
    const scheduled = spawnSync(
      pwsh,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        supervisorPath,
        "-Run",
        "-Scheduled",
        "-DeploymentRoot",
        probeDeploy,
      ],
      { encoding: "utf8", timeout: 60000, windowsHide: true },
    );
    assert.equal(scheduled.status, 0, scheduled.stdout + scheduled.stderr);
    assert.match(scheduled.stdout, /Service supervision Stopped:/);
    assert.equal(existsSync(probeStopped), true, "scheduled pass must honor the stop marker");
    // Manual (non-scheduled) -Run is the user starting the app again and clears the stop marker.
    const manual = spawnSync(
      pwsh,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        supervisorPath,
        "-Run",
        "-DeploymentRoot",
        probeDeploy,
      ],
      { encoding: "utf8", timeout: 60000, windowsHide: true },
    );
    assert.equal(manual.status, 1, "invalid deployment still fails after clearing the stop marker");
    assert.equal(existsSync(probeStopped), false, "manual start must clear the durable stop marker");
  } finally {
    fixture.cleanup();
  }
});

test("healthy full pass verifies every pinned file and seeds a cheap fast healthy pass with no hashing or actions", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 30);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$first=Run-Cycle
$summary1=Get-StateSummary
$state.hashCalls.Clear()
$state.depCalls.Clear()
$state.actions.Clear()
$state.fastProbeCalls.Clear()
$state.volumeCalls=0
$state.volumeFastCalls=0
$state.stateWrites=0
$state.startCalls=0
$state.stopCalls=0
$second=Run-Cycle
$summary2=Get-StateSummary
$out=[ordered]@{ first=$first; second=$second; summary1=$summary1; summary2=$summary2 }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; error: string | null; status: string | null; fast: boolean; wallMs: number; cpuMs: number };
      second: { ok: boolean; error: string | null; status: string | null; fast: boolean; wallMs: number; cpuMs: number; services: { name: string; status: string; started: boolean; healthy: boolean }[] };
      summary1: { hashCalls: string[]; fastExists: boolean };
      summary2: { hashCalls: string[]; depCalls: string[]; actions: string[]; startCalls: number; stopCalls: number; volumeCalls: number; volumeFastCalls: number; stateWrites: number; logs: string[]; fastExists: boolean; fastProbeCalls: string[] };
    }>(script);
    assert.equal(raw.first.ok, true, String(raw.first.error ?? ""));
    assert.equal(raw.first.status, "Ready");
    assert.equal(raw.first.fast, false);
    assert.ok(raw.summary1.hashCalls.length >= 38, `expected full hashing, got ${raw.summary1.hashCalls.length}`);
    assert.ok(raw.summary1.hashCalls.includes("dist/apps/manager/main.js"));
    assert.ok(raw.summary1.hashCalls.includes(".tools/node-v24.24.0-win-x64/node.exe"));
    assert.equal(raw.summary1.fastExists, true);
    assert.equal(raw.second.ok, true, String(raw.second.error ?? ""));
    assert.equal(raw.second.status, "Ready");
    assert.equal(raw.second.fast, true);
    assert.equal(raw.summary2.hashCalls.length, 0, "fast healthy pass must not re-hash pinned files");
    assert.deepEqual(raw.summary2.depCalls, []);
    assert.deepEqual(raw.summary2.actions, []);
    assert.equal(raw.summary2.startCalls, 0);
    assert.equal(raw.summary2.stopCalls, 0);
    assert.equal(raw.summary2.volumeCalls, 0);
    assert.equal(raw.summary2.volumeFastCalls, 1);
    assert.equal(raw.summary2.stateWrites, 0);
    assert.deepEqual(raw.summary2.logs, []);
    for (const probe of ["postgres", "redis", "flaresolverr", "prowlarr", "komga", "qbittorrent"]) {
      assert.ok(raw.summary2.fastProbeCalls.includes(probe), `fast pass must run ${probe} health probe`);
    }
    assert.ok(raw.second.services.length >= 8);
    assert.equal(
      raw.second.services.some((service) => service.name === "web-chat"),
      false,
      "web chat must stay absent when WEB_CHAT_ORIGIN is not configured",
    );
    for (const service of raw.second.services) {
      assert.equal(service.status, "Healthy");
      assert.equal(service.started, false);
      assert.equal(service.healthy, true);
    }
    assert.ok(raw.second.cpuMs < 5000, `fast healthy pass CPU ${raw.second.cpuMs} ms exceeded 5000 ms`);
    assert.ok(
      raw.second.cpuMs <= raw.first.cpuMs,
      `fast pass CPU ${raw.second.cpuMs} ms should not exceed full pass CPU ${raw.first.cpuMs} ms`,
    );
  } finally {
    fixture.cleanup();
  }
});

test("dead API falls back to full verification and restarts on probation; pause blocks the fast path", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 8);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$first=Run-Cycle
$state.processes=[System.Collections.ArrayList]@($state.processes | Where-Object { [int]$_.Id -ne 9001 })
$state.listeners=[System.Collections.ArrayList]@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9001 })
$state.ticks.Remove('9001')
$state.hashCalls.Clear()
$state.hashCountAtStart.Clear()
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.stateWrites=0
$second=Run-Cycle
$summary2=Get-StateSummary
$state.hashCalls.Clear()
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.volumeFastCalls=0
$state.volumeCalls=0
$state.stateWrites=0
$null=Set-ServiceSupervisionPause -DeploymentRoot $root -Reason 'test pause'
$paused=Run-Cycle
$pauseSummary=Get-StateSummary
$null=Clear-ServiceSupervisionPause -DeploymentRoot $root
$state.hashCalls.Clear()
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.volumeFastCalls=0
$state.stateWrites=0
$resumed=Run-Cycle
$resumedSummary=Get-StateSummary
$out=[ordered]@{ first=$first; second=$second; summary2=$summary2; paused=$paused; pauseSummary=$pauseSummary; resumed=$resumed; resumedSummary=$resumedSummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null };
      second: {
        ok: boolean;
        error: string | null;
        status: string | null;
        fast: boolean;
        services: {
          name: string;
          status: string;
          started: boolean;
          pid: number | null;
          error: string | null;
        }[];
      };
      summary2: { hashCalls: string[]; hashCountAtStart: number[]; startCalls: number; stateWrites: number };
      paused: { ok: boolean; status: string | null; fast: boolean };
      pauseSummary: { hashCalls: string[]; actions: string[]; depCalls: string[]; startCalls: number; pauseExists: boolean; volumeFastCalls: number };
      resumed: { ok: boolean; error: string | null; status: string | null; fast: boolean };
      resumedSummary: { hashCalls: string[]; actions: string[]; depCalls: string[]; startCalls: number; volumeFastCalls: number };
    }>(script);
    assert.equal(raw.first.ok, true);
    assert.equal(raw.first.status, "Ready");
    assert.equal(raw.second.ok, true, String(raw.second.error ?? ""));
    assert.equal(raw.second.fast, false);
    assert.equal(raw.second.status, "Probation", JSON.stringify(raw.second));
    assert.ok(raw.summary2.hashCalls.length >= 15, `expected full verification before restart, got ${raw.summary2.hashCalls.length}`);
    assert.ok(raw.summary2.startCalls >= 1);
    for (const count of raw.summary2.hashCountAtStart) {
      assert.ok(count >= raw.summary2.hashCalls.length, `start happened after ${count}/${raw.summary2.hashCalls.length} hashes`);
    }
    const api = raw.second.services.find((service) => service.name === "api");
    assert.equal(api?.status, "Probation");
    assert.equal(api?.started, true);
    assert.ok((api?.pid ?? 0) > 9002);
    assert.equal(raw.paused.ok, true);
    assert.equal(raw.paused.status, "Paused");
    assert.equal(raw.paused.fast, false);
    assert.equal(raw.pauseSummary.pauseExists, true);
    assert.deepEqual(raw.pauseSummary.actions, []);
    assert.deepEqual(raw.pauseSummary.depCalls, []);
    assert.equal(raw.pauseSummary.startCalls, 0);
    assert.equal(raw.pauseSummary.hashCalls.length, 0);
    assert.equal(raw.pauseSummary.volumeFastCalls, 0);
    // Resume after probation state exists falls back to full handling, not the fast path.
    assert.equal(raw.resumed.ok, true, String(raw.resumed.error ?? ""));
    assert.equal(raw.resumed.fast, false);
  } finally {
    fixture.cleanup();
  }
});

test("a pass resolves the currently pinned snapshot and hands over only after verifying it", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4);
  try {
    const rootA = pinDeployment(fixture);
    const deployB = join(fixture.repo, ".data", "deploy-next");
    mkdirSync(deployB, { recursive: true });
    cpSync(join(fixture.deploy, "scripts"), join(deployB, "scripts"), { recursive: true });
    cpSync(join(fixture.deploy, "dist"), join(deployB, "dist"), { recursive: true });
    mkdirSync(join(deployB, "migrations"), { recursive: true });
    linkSync(join(fixture.repo, ".env"), join(deployB, ".env"));
    symlinkSync(fixture.toolsRoot, join(deployB, ".tools"), "junction");
    fixture.junctions.push(join(deployB, ".tools"));
    symlinkSync(join(fixture.repo, ".runtime"), join(deployB, ".runtime"), "junction");
    fixture.junctions.push(join(deployB, ".runtime"));
    const atomics = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(atomics, 0, 0, 1100);
    const rootB = pinDeployment({ ...fixture, deploy: deployB });
    assert.notEqual(rootA.toLowerCase(), rootB.toLowerCase());
    const script = `${driverPrefix()}
$rootA=${psQuote(rootA)}
$rootB=${psQuote(rootB)}
$resolved=Resolve-ServiceSupervisionPinnedRoot -DeploymentRoot $rootA
$captured=[ordered]@{ called=$false; pwsh=$null; script=$null; target=$null; args=@() }
$handover=Invoke-ServiceSupervisionHandover -RequestedRoot $rootA -PinnedRoot $rootB -Options @{ IntervalMinutes=5; WaitForVolumeSeconds=0; CooldownSeconds=120; MaxCooldownSeconds=1800; StartupLockTimeoutMilliseconds=1000; ProbationSeconds=60; Scheduled=$true } -Adapters @{
  InvokePinnedSupervisor={ param($pwshPath,$scriptPath,$targetRoot,$argumentList)
    $captured.called=$true; $captured.pwsh=$pwshPath; $captured.script=$scriptPath; $captured.target=$targetRoot; $captured.args=@($argumentList)
    return 0
  }.GetNewClosure()
}
$refused=$null; $refusedCalled=$false; $resolverRefused=$null
[IO.File]::AppendAllText((Join-Path $rootB 'dist\\packages\\core\\f0.js'), "// tampered\`n")
try{
  $null=Resolve-ServiceSupervisionPinnedRoot -DeploymentRoot $rootA
}catch{ $resolverRefused=[string]$_.Exception.Message }
try{
  $null=Invoke-ServiceSupervisionHandover -RequestedRoot $rootA -PinnedRoot $rootB -Adapters @{
    InvokePinnedSupervisor={ param($pwshPath,$scriptPath,$targetRoot,$argumentList) $script:refusedCalled=$true; return 0 }.GetNewClosure()
  }
}catch{ $refused=[string]$_.Exception.Message }
$out=[ordered]@{
  resolved=$resolved
  handed=[bool]$handover.HandedOver
  exitCode=[int]$handover.ExitCode
  target=[string]$handover.TargetRoot
  script=[string]$handover.ScriptPath
  called=[bool]$captured.called
  args=@($captured.args)
  refused=$refused
  refusedCalled=$refusedCalled
  resolverRefused=$resolverRefused
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
    const raw = runPowerShellJson<{
      resolved: string;
      handed: boolean;
      exitCode: number;
      target: string;
      script: string;
      called: boolean;
      args: string[];
      refused: string | null;
      refusedCalled: boolean;
      resolverRefused: string | null;
    }>(script);
    assert.equal(raw.resolved.toLowerCase(), rootB.toLowerCase());
    assert.equal(raw.handed, true);
    assert.equal(raw.exitCode, 0);
    assert.equal(raw.target.toLowerCase(), rootB.toLowerCase());
    assert.equal(raw.script.toLowerCase(), join(rootB, "scripts", "service-supervisor.ps1").toLowerCase());
    assert.equal(raw.called, true);
    assert.ok(raw.args.includes("-DeploymentRoot"));
    assert.ok(raw.args.includes(rootB));
    assert.ok(raw.args.includes("-Run"));
    assert.ok(raw.args.includes("-Scheduled"), "scheduled handover must preserve -Scheduled");
    assert.ok(raw.args.includes("-IntervalMinutes"));
    assert.ok(raw.args.includes("-WaitForVolumeSeconds"));
    assert.ok(raw.args.includes("-CooldownSeconds"));
    assert.ok(raw.args.includes("-MaxCooldownSeconds"));
    assert.ok(raw.args.includes("-StartupLockTimeoutMilliseconds"));
    assert.ok(raw.args.includes("-ProbationSeconds"));
    assert.match(String(raw.refused ?? ""), /checksum changed|size changed/i);
    assert.equal(raw.refusedCalled, false);
    assert.match(String(raw.resolverRefused ?? ""), /not verified/i);
  } finally {
    fixture.cleanup();
  }
});

test("relay, studies and Jellyfin are optional and recorded/retried without blocking the core app", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4, { jellyfin: true });
  try {
    mkdirSync(join(fixture.deploy, "dist", "studies"), { recursive: true });
    writeFileSync(join(fixture.deploy, "dist", "studies", "index.html"), "<html>studies</html>\n");
    mkdirSync(join(fixture.repo, ".runtime", "jellyfin", "config"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "jellyfin", "config", "network.xml"), "<NetworkConfiguration />\n");
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$adapters['GetDependencies']={ param($rootPath)
  return @(
    [pscustomobject]@{Name='postgres';Order=10;Required=$true},
    [pscustomobject]@{Name='redis';Order=20;Required=$true},
    [pscustomobject]@{Name='flaresolverr';Order=30;Required=$true},
    [pscustomobject]@{Name='prowlarr';Order=40;Required=$true},
    [pscustomobject]@{Name='komga';Order=50;Required=$true},
    [pscustomobject]@{Name='qbittorrent';Order=60;Required=$true},
    [pscustomobject]@{Name='komga-relay';Order=70;Required=$true}
  )
}.GetNewClosure()
$state.depPids['komga-relay']=2007
$state.failDependencies=@('komga-relay')
$state.failStarts=@('studies','jellyfin')
$first=Run-Cycle
$summary1=Get-StateSummary
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$second=Run-Cycle
$summary2=Get-StateSummary
$state.now=[int64]$state.now+130
$state.failDependencies=@()
$state.failStarts=@()
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$third=Run-Cycle
$summary3=Get-StateSummary
$out=[ordered]@{ first=$first; summary1=$summary1; second=$second; summary2=$summary2; third=$third; summary3=$summary3 }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null; services: { name: string; status: string; started: boolean; error: string | null }[] };
      summary1: { logs: string[]; actions: string[] };
      second: { ok: boolean; status: string | null; services: { name: string; status: string }[] };
      summary2: { startCalls: number };
      third: { ok: boolean; status: string | null; services: { name: string; status: string; started: boolean }[] };
      summary3: { actions: string[]; startCalls: number };
    }>(script);
    assert.equal(raw.first.ok, true, JSON.stringify(raw.first));
    assert.equal(raw.first.status, "Ready");
    const byName1 = new Map(raw.first.services.map((service) => [service.name, service]));
    assert.equal(byName1.get("api")?.status, "Adopted");
    assert.equal(byName1.get("worker")?.status, "Adopted");
    assert.equal(byName1.get("komga-relay")?.status, "Failed");
    assert.equal(byName1.get("studies")?.status, "Failed");
    assert.equal(byName1.get("jellyfin")?.status, "Failed");
    assert.ok(raw.summary1.logs.some((line) => line.includes("komga-relay supervision failed")));
    assert.ok(raw.summary1.logs.some((line) => line.includes("studies supervision failed")));
    assert.ok(raw.summary1.logs.some((line) => line.includes("jellyfin supervision failed")));
    assert.equal(raw.second.ok, true);
    assert.equal(raw.second.status, "Ready");
    assert.equal(raw.summary2.startCalls, 0, "cooldown must skip retries until the interval elapses");
    const byName2 = new Map(raw.second.services.map((service) => [service.name, service]));
    assert.equal(byName2.get("api")?.status, "Adopted");
    assert.equal(byName2.get("komga-relay")?.status, "Cooldown");
    assert.equal(byName2.get("studies")?.status, "Cooldown");
    assert.equal(byName2.get("jellyfin")?.status, "Cooldown");
    assert.equal(raw.third.ok, true, JSON.stringify(raw.third));
    const byName3 = new Map(raw.third.services.map((service) => [service.name, service]));
    assert.equal(byName3.get("api")?.status, "Adopted");
    assert.equal(byName3.get("worker")?.status, "Adopted");
    assert.equal(byName3.get("komga-relay")?.status, "Recovered");
    assert.equal(byName3.get("studies")?.status, "Probation");
    assert.equal(byName3.get("studies")?.started, true);
    assert.equal(byName3.get("jellyfin")?.status, "Probation");
    assert.equal(byName3.get("jellyfin")?.started, true);
    assert.ok(raw.summary3.actions.includes("start:studies"));
    assert.ok(raw.summary3.actions.includes("start:jellyfin"));
    assert.equal(raw.summary3.actions.includes("start:api"), false);
    assert.equal(raw.summary3.actions.includes("start:worker"), false);
  } finally {
    fixture.cleanup();
  }
});

test("web chat is supervised only when WEB_CHAT_ORIGIN is set and a dead web chat restarts after full verification", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4);
  const previousOrigin = process.env.WEB_CHAT_ORIGIN;
  process.env.WEB_CHAT_ORIGIN = "https://chat.example.invalid";
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$state.webChatSupported=$true
Add-FakeService $state 'web-chat' 9003 ([int]$config.WebChatPort)
[IO.File]::WriteAllText($config.WebChatPidFile,("9003\`n$startId\`n"))
$first=Run-Cycle
$state.hashCalls.Clear()
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.stateWrites=0
$second=Run-Cycle
$secondSummary=Get-StateSummary
$state.processes=[System.Collections.ArrayList]@($state.processes | Where-Object { [int]$_.Id -ne 9003 })
$state.listeners=[System.Collections.ArrayList]@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9003 })
$state.ticks.Remove('9003')
$state.hashCalls.Clear()
$state.actions.Clear()
$state.startCalls=0
$third=Run-Cycle
$thirdSummary=Get-StateSummary
$out=[ordered]@{ first=$first; second=$second; secondSummary=$secondSummary; third=$third; thirdSummary=$thirdSummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null };
      second: { ok: boolean; status: string | null; fast: boolean; services: { name: string; status: string }[] };
      secondSummary: { hashCalls: string[]; actions: string[]; depCalls: string[]; volumeFastCalls: number };
      third: {
        ok: boolean;
        status: string | null;
        fast: boolean;
        services: { name: string; status: string; started: boolean }[];
      };
      thirdSummary: { hashCalls: string[]; actions: string[]; startCalls: number };
    }>(script);
    assert.equal(raw.first.ok, true);
    assert.equal(raw.first.status, "Ready");
    assert.equal(raw.second.ok, true);
    assert.equal(raw.second.status, "Ready");
    assert.equal(raw.second.fast, true);
    assert.equal(raw.second.services.some((service) => service.name === "web-chat" && service.status === "Healthy"), true);
    assert.equal(raw.secondSummary.hashCalls.length, 0);
    assert.deepEqual(raw.secondSummary.actions, []);
    assert.deepEqual(raw.secondSummary.depCalls, []);
    assert.equal(raw.secondSummary.volumeFastCalls, 1);
    assert.equal(raw.third.ok, true);
    assert.equal(raw.third.fast, false);
    assert.equal(raw.third.status, "Probation");
    const webChat = raw.third.services.find((service) => service.name === "web-chat");
    assert.equal(webChat?.status, "Probation");
    assert.equal(webChat?.started, true);
    assert.ok(raw.thirdSummary.hashCalls.length >= 10);
    assert.ok(raw.thirdSummary.actions.includes("start:web-chat"));
    assert.equal(raw.thirdSummary.actions.includes("start:api"), false);
    assert.equal(raw.thirdSummary.actions.includes("start:worker"), false);
  } finally {
    if (previousOrigin === undefined) delete process.env.WEB_CHAT_ORIGIN;
    else process.env.WEB_CHAT_ORIGIN = previousOrigin;
    fixture.cleanup();
  }
});

test("a failed fast probe falls back to full verification and a full pass runs at least hourly", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$first=Run-Cycle
$state.failFastProbes=@('postgres')
$state.hashCalls.Clear()
$state.depCalls.Clear()
$state.actions.Clear()
$state.startCalls=0
$probeFail=Run-Cycle
$probeFailSummary=Get-StateSummary
$state.failFastProbes=@()
$fastState=Get-Content -Raw -LiteralPath $config.FastStateFile | ConvertFrom-Json
$fastState.verifiedAtEpochSeconds=[int64][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()-3601
[IO.File]::WriteAllText($config.FastStateFile,(ConvertTo-Json -InputObject $fastState -Depth 8 -Compress))
$state.hashCalls.Clear()
$state.depCalls.Clear()
$state.actions.Clear()
$state.fastProbeCalls.Clear()
$hourly=Run-Cycle
$hourlySummary=Get-StateSummary
$state.hashCalls.Clear()
$state.depCalls.Clear()
$state.actions.Clear()
$state.fastProbeCalls.Clear()
$afterHourly=Run-Cycle
$afterHourlySummary=Get-StateSummary
$out=[ordered]@{ first=$first; probeFail=$probeFail; probeFailSummary=$probeFailSummary; hourly=$hourly; hourlySummary=$hourlySummary; afterHourly=$afterHourly; afterHourlySummary=$afterHourlySummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null };
      probeFail: { ok: boolean; status: string | null; fast: boolean };
      probeFailSummary: { hashCalls: string[]; depCalls: string[]; fastProbeCalls: string[] };
      hourly: { ok: boolean; status: string | null; fast: boolean };
      hourlySummary: { hashCalls: string[]; depCalls: string[] };
      afterHourly: { ok: boolean; status: string | null; fast: boolean };
      afterHourlySummary: { hashCalls: string[]; fastProbeCalls: string[] };
    }>(script);
    assert.equal(raw.first.ok, true);
    assert.equal(raw.probeFail.ok, true);
    assert.equal(raw.probeFail.fast, false);
    assert.ok(raw.probeFailSummary.fastProbeCalls.includes("postgres"));
    assert.ok(raw.probeFailSummary.hashCalls.length >= 10, "failed fast probe must fall back to full hashing");
    assert.ok(raw.probeFailSummary.depCalls.includes("postgres"));
    assert.equal(raw.hourly.ok, true);
    assert.equal(raw.hourly.fast, false, "fast state older than one hour must force a full pass");
    assert.ok(raw.hourlySummary.hashCalls.length >= 10);
    assert.ok(raw.hourlySummary.depCalls.length >= 6);
    assert.equal(raw.afterHourly.ok, true);
    assert.equal(raw.afterHourly.fast, true, "a fresh full pass seeds the fast path again");
    assert.equal(raw.afterHourlySummary.hashCalls.length, 0);
    assert.ok(raw.afterHourlySummary.fastProbeCalls.includes("postgres"));
  } finally {
    fixture.cleanup();
  }
});

test("an interrupted launch is recovered only with exact identity and attempt-time proof, otherwise reported", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
Remove-Item -LiteralPath $config.ApiPidFile -Force -ErrorAction SilentlyContinue
$attemptTicks=[DateTime]::UtcNow.Ticks
$state.identityOverrides['9001']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
$attemptPath=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name 'api'
$attemptDoc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name='api'; expectedPath=[string]$config.NodePath; launchArguments=[string]$config.ApiArguments; legacyArguments=[string]$config.ApiLegacyArguments; attemptedAtUtcTicks=[string]$attemptTicks }
Write-ServiceSupervisionTextFile -Path $attemptPath -Text (ConvertTo-Json -InputObject $attemptDoc -Compress)
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.stopCalls=0
$state.logs.Clear()
$recovered=Run-Cycle
$recoveredSummary=Get-StateSummary
$attemptRemovedAfterRecovery=(-not (Test-Path -LiteralPath $attemptPath -PathType Leaf))
$pidInfo=Read-RecoveryPidFile -Path $config.ApiPidFile
Remove-Item -LiteralPath $config.ApiPidFile -Force -ErrorAction SilentlyContinue
$state.identityOverrides['9001']='2026-01-01T00:00:00.0000000Z'
$oldAttemptDoc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name='api'; expectedPath=[string]$config.NodePath; launchArguments=[string]$config.ApiArguments; legacyArguments=[string]$config.ApiLegacyArguments; attemptedAtUtcTicks=[string][DateTime]::UtcNow.Ticks }
Write-ServiceSupervisionTextFile -Path $attemptPath -Text (ConvertTo-Json -InputObject $oldAttemptDoc -Compress)
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$state.stopCalls=0
$state.logs.Clear()
$rejected=Run-Cycle
$rejectedSummary=Get-StateSummary
$rejectedPid=Read-RecoveryPidFile -Path $config.ApiPidFile
$out=[ordered]@{
  recovered=$recovered
  recoveredSummary=$recoveredSummary
  pidValid=[bool]$pidInfo.Valid
  pidValue=$pidInfo.Value
  pidStart=[string]$pidInfo.StartIdentity
  attemptRemoved=$attemptRemovedAfterRecovery
  rejected=$rejected
  rejectedSummary=$rejectedSummary
  rejectedPidExists=[bool]$rejectedPid.Exists
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      recovered: { ok: boolean; status: string | null; services: { name: string; status: string; pid: number | null }[] };
      recoveredSummary: { actions: string[]; startCalls: number; stopCalls: number; logs: string[] };
      pidValid: boolean;
      pidValue: number | null;
      pidStart: string;
      attemptRemoved: boolean;
      rejected: { ok: boolean; status: string | null; services: { name: string; status: string; error: string | null }[] };
      rejectedSummary: { actions: string[]; startCalls: number; stopCalls: number };
      rejectedPidExists: boolean;
    }>(script);
    assert.equal(raw.recovered.ok, true, JSON.stringify(raw.recovered));
    assert.equal(raw.recovered.status, "Ready");
    const recoveredApi = raw.recovered.services.find((service) => service.name === "api");
    assert.equal(recoveredApi?.status, "Adopted");
    assert.equal(recoveredApi?.pid, 9001);
    assert.equal(raw.pidValid, true);
    assert.equal(raw.pidValue, 9001);
    assert.ok(raw.pidStart.startsWith("20"));
    assert.equal(raw.attemptRemoved, true);
    assert.equal(raw.recoveredSummary.startCalls, 0);
    assert.equal(raw.recoveredSummary.stopCalls, 0);
    assert.ok(raw.recoveredSummary.logs.some((line) => line.includes("recovered unrecorded launch attempt")));
    assert.equal(raw.rejected.ok, true);
    assert.equal(raw.rejected.status, "Degraded");
    const rejectedApi = raw.rejected.services.find((service) => service.name === "api");
    assert.equal(rejectedApi?.status, "Failed");
    assert.match(String(rejectedApi?.error ?? ""), /not owned|preserving existing/i);
    assert.equal(raw.rejectedPidExists, false);
    assert.equal(raw.rejectedSummary.startCalls, 0);
    assert.equal(raw.rejectedSummary.stopCalls, 0);
    assert.equal(
      raw.rejectedSummary.actions.some((action) => action.startsWith("stop:") || action.startsWith("start:")),
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("early-boot failures keep the base retry interval instead of backing off to 30 minutes", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$adapters['GetDependencies']={ param($rootPath) return @([pscustomobject]@{Name='postgres';Order=10;Required=$true}) }.GetNewClosure()
$state.failDependencies=@('postgres')
$state.bootUptimeMs=60000
$state.now=1000
$first=Run-Cycle
$state.now=1120
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$second=Run-Cycle
$state.now=1240
$state.bootUptimeMs=700000
$state.actions.Clear()
$state.depCalls.Clear()
$state.startCalls=0
$third=Run-Cycle
$out=[ordered]@{ first=$first; second=$second; third=$third }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null; services: { name: string; status: string; cooldownUntil: number | null }[] };
      second: { ok: boolean; services: { name: string; status: string; cooldownUntil: number | null }[] };
      third: { ok: boolean; services: { name: string; status: string; cooldownUntil: number | null }[] };
    }>(script);
    const firstPg = raw.first.services.find((service) => service.name === "postgres");
    assert.equal(firstPg?.status, "Failed");
    assert.equal(firstPg?.cooldownUntil, 1120, "first failure at boot waits one base interval");
    const secondPg = raw.second.services.find((service) => service.name === "postgres");
    assert.equal(secondPg?.status, "Failed");
    assert.equal(secondPg?.cooldownUntil, 1240, "second early-boot retry still waits one base interval");
    const thirdPg = raw.third.services.find((service) => service.name === "postgres");
    assert.equal(thirdPg?.status, "Failed");
    assert.equal(thirdPg?.cooldownUntil, 1720, "after the 10-minute boot window normal backoff resumes");
  } finally {
    fixture.cleanup();
  }
});

test("interrupted dependency launches use the same attempt record, strict match and current-user check", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    mkdirSync(join(fixture.repo, ".runtime", "pg"), { recursive: true });
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$redisMeta=Get-ServiceSupervisionDependencyLaunchMetadata -Name 'redis' -Config $config
$redisProcess=@($state.processes | Where-Object { [int]$_.Id -eq 2002 })[0]
$redisProcess.Path=[string]$redisMeta.ExpectedPath
$redisProcess.CommandLine=([string]$redisMeta.ExpectedPath+' local.conf')
$state.identityOverrides['2002']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
$attemptTicks=[DateTime]::UtcNow.Ticks
$attemptPath=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name 'redis'
$doc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name='redis'; expectedPath=[string]$redisMeta.ExpectedPath; launchArguments=[string]$redisMeta.LaunchArguments; legacyArguments=''; attemptedAtUtcTicks=[string]$attemptTicks }
Write-ServiceSupervisionTextFile -Path $attemptPath -Text (ConvertTo-Json -InputObject $doc -Compress)
$state.actions.Clear(); $state.depCalls.Clear(); $state.startCalls=0; $state.logs.Clear()
$recovered=Run-Cycle
$recoveredSummary=Get-StateSummary
$redisPidPath=Join-Path $config.RuntimeDirectory 'redis.pid'
$redisPid=Read-RecoveryPidFile -Path $redisPidPath
$attemptRemovedAfterRecovery=(-not (Test-Path -LiteralPath $attemptPath -PathType Leaf))
Remove-Item -LiteralPath $config.FastStateFile -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $redisPidPath -Force -ErrorAction SilentlyContinue
$state.processOwners['2002']='OTHER\\user'
$state.identityOverrides['2002']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
$wrongDoc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name='redis'; expectedPath=[string]$redisMeta.ExpectedPath; launchArguments=[string]$redisMeta.LaunchArguments; legacyArguments=''; attemptedAtUtcTicks=[string][DateTime]::UtcNow.Ticks }
Write-ServiceSupervisionTextFile -Path $attemptPath -Text (ConvertTo-Json -InputObject $wrongDoc -Compress)
$state.actions.Clear(); $state.depCalls.Clear(); $state.startCalls=0; $state.logs.Clear()
$wrongUser=Run-Cycle
$wrongUserSummary=Get-StateSummary
$wrongPid=Read-RecoveryPidFile -Path $redisPidPath
$wrongAttemptExists=(Test-Path -LiteralPath $attemptPath -PathType Leaf)
Remove-Item -LiteralPath $config.FastStateFile -Force -ErrorAction SilentlyContinue
$pgMeta=Get-ServiceSupervisionDependencyLaunchMetadata -Name 'postgres' -Config $config
$pgProcess=@($state.processes | Where-Object { [int]$_.Id -eq 2001 })[0]
$pgProcess.Path=[string]$pgMeta.ExpectedPath
$pgProcess.CommandLine=([string]$pgMeta.ExpectedPath+' '+[string]$pgMeta.LaunchArguments)
$state.identityOverrides['2001']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
$pgAttemptPath=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name 'postgres'
$pgDoc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name='postgres'; expectedPath=[string]$pgMeta.ExpectedPath; launchArguments=[string]$pgMeta.LaunchArguments; legacyArguments=''; attemptedAtUtcTicks=[string][DateTime]::UtcNow.Ticks }
Write-ServiceSupervisionTextFile -Path $pgAttemptPath -Text (ConvertTo-Json -InputObject $pgDoc -Compress)
$state.failCheckOnly=@('postgres')
$state.actions.Clear(); $state.depCalls.Clear(); $state.startCalls=0; $state.logs.Clear()
$pgResult=Run-Cycle
$statusLines=@(Get-ServiceSupervisionAttemptStatusLines -Config $config)
$out=[ordered]@{
  recovered=$recovered
  recoveredSummary=$recoveredSummary
  redisPidValid=[bool]$redisPid.Valid
  redisPidValue=$redisPid.Value
  redisPidStart=[string]$redisPid.StartIdentity
  attemptRemoved=$attemptRemovedAfterRecovery
  wrongUser=$wrongUser
  wrongUserSummary=$wrongUserSummary
  wrongPidExists=[bool]$wrongPid.Exists
  wrongAttemptExists=$wrongAttemptExists
  pgResult=$pgResult
  statusLines=@($statusLines)
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      recovered: { ok: boolean; status: string | null; services: { name: string; status: string }[] };
      recoveredSummary: { startCalls: number; stopCalls: number; actions: string[]; logs: string[] };
      redisPidValid: boolean;
      redisPidValue: number | null;
      redisPidStart: string;
      attemptRemoved: boolean;
      wrongUser: { ok: boolean; status: string | null; services: { name: string; status: string; error: string | null }[] };
      wrongUserSummary: { startCalls: number; stopCalls: number; actions: string[] };
      wrongPidExists: boolean;
      wrongAttemptExists: boolean;
      pgResult: { ok: boolean; status: string | null; services: { name: string; status: string; error: string | null }[] };
      statusLines: string[];
    }>(script);
    assert.equal(raw.recovered.ok, true, JSON.stringify(raw.recovered));
    assert.equal(raw.recovered.status, "Ready");
    assert.equal(raw.recovered.services.find((service) => service.name === "redis")?.status, "Adopted");
    assert.equal(raw.redisPidValid, true);
    assert.equal(raw.redisPidValue, 2002);
    assert.ok(raw.redisPidStart.startsWith("20"));
    assert.equal(raw.attemptRemoved, true);
    assert.equal(raw.recoveredSummary.startCalls, 0);
    assert.ok(raw.recoveredSummary.logs.some((line) => line.includes("recovered unrecorded launch attempt")));
    assert.equal(raw.wrongUser.ok, true);
    assert.equal(raw.wrongUser.status, "Degraded", JSON.stringify(raw.wrongUser));
    const wrongRedis = raw.wrongUser.services.find((service) => service.name === "redis");
    assert.equal(wrongRedis?.status, "Failed");
    assert.match(String(wrongRedis?.error ?? ""), /another user|ownership cannot be verified|preserving/i);
    assert.equal(raw.wrongPidExists, false);
    assert.equal(raw.wrongAttemptExists, true);
    assert.equal(raw.wrongUserSummary.startCalls, 0);
    assert.equal(raw.wrongUserSummary.actions.some((action) => action.startsWith("stop:") || action.startsWith("start:")), false);
    assert.equal(raw.pgResult.ok, true);
    assert.equal(raw.pgResult.status, "Degraded");
    const pg = raw.pgResult.services.find((service) => service.name === "postgres");
    assert.equal(pg?.status, "Failed");
    assert.match(String(pg?.error ?? ""), /pg_ctl|postmaster\.pid/i);
    assert.ok(raw.statusLines.some((line) => line.includes("LaunchAttempt: postgres")));
    assert.ok(raw.statusLines.some((line) => /pg_ctl.*postmaster\.pid/i.test(line)));
    assert.ok(raw.statusLines.some((line) => /stop only the verified managed postgres process/i.test(line)));
  } finally {
    fixture.cleanup();
  }
});

test("all managed dependency attempt records adopt verified processes, clear/relaunch missing ones, and refuse unverifiable ones", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2, { allDeps: true });
  try {
    writeFileSync(
      join(fixture.repo, ".env"),
      "SECRET_SENTINEL=do-not-log-this-value\nDUMMY_SETTING=1\nPGPASSWORD=" +
        "a".repeat(64) +
        "\nREDIS_PASSWORD=" +
        "b".repeat(64) +
        "\n",
    );
    mkdirSync(join(fixture.repo, ".runtime", "pg"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "pg", "PG_VERSION"), "17\n");
    mkdirSync(join(fixture.repo, ".runtime", "queue"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "queue", "local.conf"), "bind 127.0.0.1\nport 16379\n");
    mkdirSync(join(fixture.repo, ".runtime", "indexer"), { recursive: true });
    writeFileSync(
      join(fixture.repo, ".runtime", "indexer", "config.xml"),
      "<Config><BindAddress>127.0.0.1</BindAddress><Port>9696</Port><ApiKey>0123456789abcdef0123456789abcdef</ApiKey><AuthenticationMethod>Forms</AuthenticationMethod><AuthenticationRequired>Enabled</AuthenticationRequired></Config>",
    );
    mkdirSync(join(fixture.repo, ".runtime", "qbittorrent", "qBittorrent", "config"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "qbittorrent", "qBittorrent", "config", "qBittorrent.ini"), "[LegalNotice]\nAccepted=true\n");
    writeFileSync(join(fixture.repo, ".runtime", "qbittorrent", "password"), "fixture-password\n");
    mkdirSync(join(fixture.repo, ".runtime", "komga"), { recursive: true });
    mkdirSync(join(fixture.repo, ".runtime", "flaresolverr"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "komga-relay.pid"), "");
    writeFileSync(join(fixture.deploy, "scripts", "komga-relay.mjs"), "// fixture relay\n");
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$toolsRootPath=${psQuote(fixture.toolsRoot)}
$names=@('postgres','redis','flaresolverr','prowlarr','komga','qbittorrent','komga-relay')
$ports=@{postgres=15432;redis=16379;flaresolverr=8191;prowlarr=9696;komga=25601;qbittorrent=8081;'komga-relay'=25601}
$depPids=@{postgres=2001;redis=2002;flaresolverr=2003;prowlarr=2004;komga=2005;qbittorrent=2006;'komga-relay'=2007}
$state.depPids=$depPids
$state.postgresReady=$false
$state.postgresStartMakesReady=$false
$state.startPostgresCalls=0
$state.fakeDependencyMode=@{}
$adapters['ResolveQbittorrentExecutable']={ return (Join-Path $toolsRootPath 'qbittorrent.exe') }.GetNewClosure()
$adapters['GetDependencies']={ param($rootPath)
  return @(
    [pscustomobject]@{Name='postgres';Order=10;Required=$true},
    [pscustomobject]@{Name='redis';Order=20;Required=$true},
    [pscustomobject]@{Name='flaresolverr';Order=30;Required=$true},
    [pscustomobject]@{Name='prowlarr';Order=40;Required=$true},
    [pscustomobject]@{Name='komga';Order=50;Required=$true},
    [pscustomobject]@{Name='qbittorrent';Order=60;Required=$true},
    [pscustomobject]@{Name='komga-relay';Order=70;Required=$true}
  )
}.GetNewClosure()
$adapters['TestPostgresReady']={ param($ctx) return [bool]$state.postgresReady }.GetNewClosure()
$adapters['StartPostgres']={ param($ctx)
  $state.startPostgresCalls++
  if($state.postgresStartMakesReady){$state.postgresReady=$true}
  return $true
}.GetNewClosure()
$adapters['InvokeDependency']={ param($definition,$rootPath,$checkOnly=$false)
  $name=[string]$definition.Name
  if($name -eq 'postgres'){
    return (Invoke-RecoveryPostgresDependency -RepositoryRoot $rootPath -Adapters $adapters -CheckOnly:$checkOnly)
  }
  if($checkOnly){throw ('unexpected check-only for '+$name)}
  $mode=[string]$state.fakeDependencyMode[$name]
  if($mode -eq 'adopt'){
    $meta=Get-ServiceSupervisionDependencyLaunchMetadata -Name $name -Config $config -Adapters $adapters
    $pidInfo=Read-RecoveryPidFile -Path $meta.PidFile
    if(-not ($pidInfo.Valid -and [int]$pidInfo.Value -eq [int]$depPids[$name])){throw ('missing verified pid record for '+$name)}
    return [pscustomobject]@{ Name=$name; Status='Adopted'; ProcessId=[int]$depPids[$name]; Started=$false; Healthy=$true; PidRepaired=$false; Recovered=$false; Attempts=0 }
  }
  if($mode -eq 'start'){
    return [pscustomobject]@{ Name=$name; Status='Started'; ProcessId=3000; Started=$true; Healthy=$true; PidRepaired=$false; Recovered=$false; Attempts=1 }
  }
  return [pscustomobject]@{ Name=$name; Status='Adopted'; ProcessId=[int]$depPids[$name]; Started=$false; Healthy=$true; PidRepaired=$false; Recovered=$false; Attempts=0 }
}.GetNewClosure()
function Write-Attempt {
  param([string]$Name,[string]$ExpectedPath,[string]$LaunchArguments)
  $path=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name $Name
  $doc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name=$Name; expectedPath=$ExpectedPath; launchArguments=$LaunchArguments; legacyArguments=''; attemptedAtUtcTicks=[string][DateTime]::UtcNow.Ticks }
  Write-ServiceSupervisionTextFile -Path $path -Text (ConvertTo-Json -InputObject $doc -Compress)
  return $path
}
function Reset-Case {
  param([string]$Mode,[string]$Target)
  foreach($file in @($config.StateFile,$config.FastStateFile,$config.LogFile)){ Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
  Get-ChildItem -LiteralPath $config.RuntimeDirectory -Filter 'service-supervision.attempt.*.json' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  foreach($name in $names){
    $meta=Get-ServiceSupervisionDependencyLaunchMetadata -Name $name -Config $config -Adapters $adapters
    if($null -ne $meta -and -not [string]::IsNullOrWhiteSpace([string]$meta.PidFile)){ Remove-Item -LiteralPath $meta.PidFile -Force -ErrorAction SilentlyContinue }
    if($Mode -eq 'a' -and $name -eq $Target){$state.fakeDependencyMode[$name]='adopt'}
    elseif($Mode -eq 'b' -and $name -eq $Target){$state.fakeDependencyMode[$name]='start'}
    else{$state.fakeDependencyMode[$name]='healthy'}
  }
  Remove-Item -LiteralPath (Join-Path $config.RuntimeDirectory 'pg\\postmaster.pid') -Force -ErrorAction SilentlyContinue
  $state.processes=New-Object System.Collections.ArrayList
  $state.listeners=New-Object System.Collections.ArrayList
  $state.ticks=@{}
  $state.identityOverrides=@{}
  $state.processOwners=@{}
  $state.actions.Clear(); $state.depCalls.Clear(); $state.startCalls=0; $state.stopCalls=0; $state.logs.Clear()
  $state.postgresReady=$false; $state.postgresStartMakesReady=$false; $state.startPostgresCalls=0
  Add-FakeService $state 'api' 9001 ([int]$config.ApiPort)
  Add-FakeService $state 'worker' 9002 0
  [IO.File]::WriteAllText($config.ApiPidFile,("9001\`n$startId\`n"))
  [IO.File]::WriteAllText($config.WorkerPidFile,("9002\`n$startId\`n"))
  if($Target -ne 'postgres'){
    $pgMeta=Get-ServiceSupervisionDependencyLaunchMetadata -Name 'postgres' -Config $config -Adapters $adapters
    $pgData=Get-RecoveryCanonicalPathOrFull (Join-Path $config.RuntimeDirectory 'pg')
    Add-FakeProcess $state 2001 ([string]$pgMeta.ExpectedPath) ([string]$pgMeta.ExpectedPath+' '+[string]$pgMeta.LaunchArguments) '2001'
    Add-FakeListener $state 15432 2001
    [IO.File]::WriteAllLines((Join-Path (Join-Path $config.RuntimeDirectory 'pg') 'postmaster.pid'), @('2001',$pgData,'','15432'))
    $state.postgresReady=$true
  }
}
$cases=@()
foreach($name in $names){
  $meta=Get-ServiceSupervisionDependencyLaunchMetadata -Name $name -Config $config -Adapters $adapters
  $depPid=[int]$depPids[$name]
  # (a) leftover attempt + healthy verified process
  Reset-Case 'a' $name
  $startAfter=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
  $state.identityOverrides[[string]$depPid]=$startAfter
  $state.processOwners[[string]$depPid]='TEST\\owner'
  if($name -eq 'postgres'){
    $pgData=Get-RecoveryCanonicalPathOrFull (Join-Path $config.RuntimeDirectory 'pg')
    Add-FakeProcess $state 2001 ([string]$meta.ExpectedPath) ([string]$meta.ExpectedPath+' '+[string]$meta.LaunchArguments) '2001'
    Add-FakeProcess $state 2101 ([string]$meta.ExpectedPath) 'postgres: checkpointer process' '2101'
    $state.identityOverrides['2101']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
    $state.processOwners['2101']='TEST\\owner'
    Add-FakeListener $state 15432 2001
    [IO.File]::WriteAllLines((Join-Path (Join-Path $config.RuntimeDirectory 'pg') 'postmaster.pid'), @('2001',$pgData,'','15432'))
    $state.postgresReady=$true
  }else{
    $cmdline=[string]$meta.ExpectedPath
    if($name -eq 'komga-relay'){$cmdline='"'+[string]$meta.ExpectedPath+'" '+[string]$meta.LaunchArguments}
    elseif(-not [string]::IsNullOrWhiteSpace([string]$meta.LaunchArguments)){$cmdline=[string]$meta.ExpectedPath+' '+[string]$meta.LaunchArguments}
    Add-FakeProcess $state $depPid ([string]$meta.ExpectedPath) $cmdline ([string]$depPid)
    $address= if($name -eq 'komga-relay'){'192.168.1.108'}else{'127.0.0.1'}
    Add-FakeListener $state ([int]$ports[$name]) $depPid $address
  }
  $attemptPath=Write-Attempt $name ([string]$meta.ExpectedPath) ([string]$meta.LaunchArguments)
  $a=Run-Cycle
  $aGone=(-not (Test-Path -LiteralPath $attemptPath -PathType Leaf))
  $aDep=@($a.services | Where-Object { $_.name -eq $name })[0]
  $cases+=[ordered]@{ name=$name; mode='a'; ok=[bool]$a.ok; status=[string]$a.status; depStatus=[string]$aDep.status; error=$a.error; attemptGone=$aGone; startPostgresCalls=[int]$state.startPostgresCalls }
  # (b) leftover attempt + no process
  Reset-Case 'b' $name
  if($name -eq 'postgres'){$state.postgresStartMakesReady=$true}
  $attemptPath=Write-Attempt $name ([string]$meta.ExpectedPath) ([string]$meta.LaunchArguments)
  $b=Run-Cycle
  $bGone=(-not (Test-Path -LiteralPath $attemptPath -PathType Leaf))
  $bDep=@($b.services | Where-Object { $_.name -eq $name })[0]
  $cases+=[ordered]@{ name=$name; mode='b'; ok=[bool]$b.ok; status=[string]$b.status; depStatus=[string]$bDep.status; error=$b.error; attemptGone=$bGone; startPostgresCalls=[int]$state.startPostgresCalls }
  # (c) leftover attempt + unverifiable process (wrong owner)
  Reset-Case 'c' $name
  $state.identityOverrides[[string]$depPid]=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
  $state.processOwners[[string]$depPid]='OTHER\\user'
  if($name -eq 'postgres'){
    $pgData=Get-RecoveryCanonicalPathOrFull (Join-Path $config.RuntimeDirectory 'pg')
    Add-FakeProcess $state 2001 ([string]$meta.ExpectedPath) ([string]$meta.ExpectedPath+' '+[string]$meta.LaunchArguments) '2001'
    Add-FakeListener $state 15432 2001
    [IO.File]::WriteAllLines((Join-Path (Join-Path $config.RuntimeDirectory 'pg') 'postmaster.pid'), @('2001',$pgData,'','15432'))
    $state.postgresReady=$true
  }else{
    $cmdline=[string]$meta.ExpectedPath
    if($name -eq 'komga-relay'){$cmdline='"'+[string]$meta.ExpectedPath+'" '+[string]$meta.LaunchArguments}
    elseif(-not [string]::IsNullOrWhiteSpace([string]$meta.LaunchArguments)){$cmdline=[string]$meta.ExpectedPath+' '+[string]$meta.LaunchArguments}
    Add-FakeProcess $state $depPid ([string]$meta.ExpectedPath) $cmdline ([string]$depPid)
    $address= if($name -eq 'komga-relay'){'192.168.1.108'}else{'127.0.0.1'}
    Add-FakeListener $state ([int]$ports[$name]) $depPid $address
  }
  $attemptPath=Write-Attempt $name ([string]$meta.ExpectedPath) ([string]$meta.LaunchArguments)
  $c=Run-Cycle
  $cExists=(Test-Path -LiteralPath $attemptPath -PathType Leaf)
  $cDep=@($c.services | Where-Object { $_.name -eq $name })[0]
  $cases+=[ordered]@{ name=$name; mode='c'; ok=[bool]$c.ok; status=[string]$c.status; depStatus=[string]$cDep.status; error=$cDep.error; attemptExists=$cExists; startPostgresCalls=[int]$state.startPostgresCalls }
}
# postgres data-folder mismatch with verified owner must still refuse, keep attempt, never start a second postgres
$pgMeta=Get-ServiceSupervisionDependencyLaunchMetadata -Name 'postgres' -Config $config -Adapters $adapters
Reset-Case 'c' 'postgres'
$state.identityOverrides['2001']=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
$state.processOwners['2001']='TEST\\owner'
Add-FakeProcess $state 2001 ([string]$pgMeta.ExpectedPath) ([string]$pgMeta.ExpectedPath+' '+[string]$pgMeta.LaunchArguments) '2001'
Add-FakeListener $state 15432 2001
[IO.File]::WriteAllLines((Join-Path (Join-Path $config.RuntimeDirectory 'pg') 'postmaster.pid'), @('2001','C:\\other\\pg','','15432'))
$state.postgresReady=$true
$pgAttempt=Write-Attempt 'postgres' ([string]$pgMeta.ExpectedPath) ([string]$pgMeta.LaunchArguments)
$mismatch=Run-Cycle
$mismatchDep=@($mismatch.services | Where-Object { $_.name -eq 'postgres' })[0]
$out=[ordered]@{ cases=@($cases); mismatch=[ordered]@{ ok=[bool]$mismatch.ok; status=[string]$mismatch.status; depStatus=[string]$mismatchDep.status; error=$mismatchDep.error; attemptExists=(Test-Path -LiteralPath $pgAttempt -PathType Leaf); startPostgresCalls=[int]$state.startPostgresCalls } }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      cases: {
        name: string;
        mode: string;
        ok: boolean;
        status: string | null;
        depStatus: string | null;
        error: string | null;
        attemptGone?: boolean;
        attemptExists?: boolean;
        startPostgresCalls: number;
      }[];
      mismatch: {
        ok: boolean;
        status: string | null;
        depStatus: string | null;
        error: string | null;
        attemptExists: boolean;
        startPostgresCalls: number;
      };
    }>(script);
    const names = ["postgres", "redis", "flaresolverr", "prowlarr", "komga", "qbittorrent", "komga-relay"];
    for (const name of names) {
      for (const mode of ["a", "b", "c"]) {
        const item = raw.cases.find((entry) => entry.name === name && entry.mode === mode);
        assert.ok(item, `missing case ${name}/${mode}`);
        if (mode === "a" || mode === "b") {
          assert.equal(item.ok, true, `${name}/${mode}: ${item.error}`);
          assert.ok(
            ["Adopted", "Started", "Recovered", "Healthy"].includes(String(item.depStatus)),
            `${name}/${mode} dependency status ${item.depStatus}`,
          );
          assert.ok(["Ready", "Recovered"].includes(String(item.status)), `${name}/${mode} status ${item.status}`);
          assert.equal(item.attemptGone, true, `${name}/${mode} attempt file must be cleared`);
        } else {
          assert.equal(item.ok, true, `${name}/c: ${item.error}`);
          assert.equal(item.depStatus, "Failed", `${name}/c must refuse`);
          assert.match(String(item.error ?? ""), /another user|ownership cannot be verified|pg_ctl|postmaster\.pid|preserving/i);
          assert.equal(item.attemptExists, true, `${name}/c attempt file must remain`);
          assert.equal(item.startPostgresCalls, 0, `${name}/c must not start a second postgres`);
        }
      }
      const postgresB = raw.cases.find((entry) => entry.name === "postgres" && entry.mode === "b");
      assert.equal(postgresB?.startPostgresCalls, 1, "postgres/b starts exactly once");
    }
    assert.equal(raw.mismatch.ok, true);
    assert.equal(raw.mismatch.depStatus, "Failed");
    assert.match(String(raw.mismatch.error ?? ""), /pg_ctl|postmaster\.pid/i);
    assert.equal(raw.mismatch.attemptExists, true);
    assert.equal(raw.mismatch.startPostgresCalls, 0);
  } finally {
    fixture.cleanup();
  }
});

test("leftover app attempts never block recovery, bad or old records are set aside, and verified processes are adopted", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2, { jellyfin: true });
  const previousOrigin = process.env.WEB_CHAT_ORIGIN;
  process.env.WEB_CHAT_ORIGIN = "https://chat.example.invalid";
  try {
    mkdirSync(join(fixture.deploy, "dist", "studies"), { recursive: true });
    writeFileSync(join(fixture.deploy, "dist", "studies", "index.html"), "<html>studies</html>\n");
    mkdirSync(join(fixture.repo, ".runtime", "jellyfin", "config"), { recursive: true });
    writeFileSync(join(fixture.repo, ".runtime", "jellyfin", "config", "network.xml"), "<NetworkConfiguration />\n");
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$state.webChatSupported=$true
$opt=@(Get-ServiceSupervisionOptionalServiceDefinitions -Config $config)
$studiesDef=@($opt | Where-Object { $_.Name -eq 'studies' })[0]
$jellyDef=@($opt | Where-Object { $_.Name -eq 'jellyfin' })[0]
$services=@(
  [pscustomobject]@{ Name='api'; Id=9001; Port=[int]$config.ApiPort; Launch=[string]$config.ApiArguments; Expected=$nodePath; PidFile=[string]$config.ApiPidFile }
  [pscustomobject]@{ Name='worker'; Id=9002; Port=0; Launch=[string]$config.WorkerArguments; Expected=$nodePath; PidFile=[string]$config.WorkerPidFile }
  [pscustomobject]@{ Name='web-chat'; Id=9003; Port=[int]$config.WebChatPort; Launch=[string]$config.WebChatArguments; Expected=$nodePath; PidFile=[string]$config.WebChatPidFile }
  [pscustomobject]@{ Name='studies'; Id=9004; Port=4173; Launch=[string]$studiesDef.LaunchArguments; Expected=[string]$studiesDef.ExpectedPath; PidFile=[string]$studiesDef.PidFile }
  [pscustomobject]@{ Name='jellyfin'; Id=9005; Port=18096; Launch=[string]$jellyDef.LaunchArguments; Expected=[string]$jellyDef.ExpectedPath; PidFile=[string]$jellyDef.PidFile }
)
function Reset-Case {
  foreach($file in @($config.StateFile,$config.FastStateFile,$config.LogFile)){ Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
  Get-ChildItem -LiteralPath $config.RuntimeDirectory -Filter 'service-supervision.attempt.*' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  foreach($svc in $services){ Remove-Item -LiteralPath $svc.PidFile -Force -ErrorAction SilentlyContinue }
  $state.processes=New-Object System.Collections.ArrayList
  $state.listeners=New-Object System.Collections.ArrayList
  $state.ticks=@{}
  $state.identityOverrides=@{}
  $state.processOwners=@{}
  $state.actions.Clear(); $state.depCalls.Clear(); $state.logs.Clear()
  $state.startCalls=0; $state.stopCalls=0; $state.failStarts=@(); $state.apiProbe=$true
  foreach($svc in $services){
    Add-FakeProcess $state ([int]$svc.Id) ([string]$svc.Expected) ([string]$svc.Expected+' '+[string]$svc.Launch) ([string]$svc.Id)
    if([int]$svc.Port -gt 0){ Add-FakeListener $state ([int]$svc.Port) ([int]$svc.Id) }
    [IO.File]::WriteAllText([string]$svc.PidFile,([string]$svc.Id+[Environment]::NewLine+$startId+[Environment]::NewLine))
  }
  foreach($depName in @($state.depPids.Keys)){
    $depId=[int]$state.depPids[$depName]
    $endpoint=Get-ServiceSupervisionDependencyEndpoint -Name $depName
    Add-FakeProcess $state $depId 'C:\\fake\\dependency.exe' ('dependency '+$depName) ([string]$depId)
    Add-FakeListener $state ([int]$endpoint.Port) $depId
  }
}
function Write-Attempt {
  param([string]$Name,[string]$ExpectedPath,[string]$LaunchArguments,[int64]$Ticks,[string]$Text=$null)
  $path=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name $Name
  if(-not [string]::IsNullOrWhiteSpace($Text)){ Write-ServiceSupervisionTextFile -Path $path -Text $Text; return $path }
  $doc=[pscustomobject][ordered]@{ schema='media-manager-service-supervision-attempt-v1'; deploymentRoot=[string]$config.DeploymentRoot; name=$Name; expectedPath=$ExpectedPath; launchArguments=$LaunchArguments; legacyArguments=''; attemptedAtUtcTicks=[string]$Ticks }
  Write-ServiceSupervisionTextFile -Path $path -Text (ConvertTo-Json -InputObject $doc -Compress)
  return $path
}
function Get-ServiceResult {
  param($Outcome,[string]$Name)
  return @($Outcome.services | Where-Object { [string]$_.name -eq $Name })[0]
}
function Run-Case {
  param([string]$Name,[string]$Mode)
  $svc=@($services | Where-Object { $_.Name -eq $Name })[0]
  $id=[int]$svc.Id
  $recent=[int64][DateTime]::UtcNow.Ticks
  $old=[int64][DateTime]::UtcNow.AddHours(-2).Ticks
  $attempt=$null
  if($Mode -eq 'unreadableHealthy'){
    $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $recent '{not json'
  }elseif($Mode -eq 'oldHealthy'){
    $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $old $null
  }elseif($Mode -eq 'oldNoProcess' -or $Mode -eq 'unreadableNoProcess'){
    $state.processes=[System.Collections.ArrayList]@($state.processes | Where-Object { [int]$_.Id -ne $id })
    $state.listeners=[System.Collections.ArrayList]@($state.listeners | Where-Object { [int]$_.OwningProcess -ne $id })
    $state.ticks.Remove([string]$id)
    Remove-Item -LiteralPath ([string]$svc.PidFile) -Force -ErrorAction SilentlyContinue
    if($Mode -eq 'unreadableNoProcess'){
      $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $recent '{not json'
    }else{
      $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $old $null
    }
  }elseif($Mode -eq 'unverifiable'){
    Remove-Item -LiteralPath ([string]$svc.PidFile) -Force -ErrorAction SilentlyContinue
    $state.processOwners[[string]$id]='OTHER\\user'
    $state.identityOverrides[[string]$id]=[DateTimeOffset]::UtcNow.AddSeconds(1).ToString('o')
    $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $recent $null
  }elseif($Mode -eq 'multipleMatches'){
    Remove-Item -LiteralPath ([string]$svc.PidFile) -Force -ErrorAction SilentlyContinue
    $dupId=$id+1000
    Add-FakeProcess $state $dupId ([string]$svc.Expected) ([string]$svc.Expected+' '+[string]$svc.Launch) ([string]$dupId)
    if([int]$svc.Port -gt 0){ Add-FakeListener $state ([int]$svc.Port) $dupId }
    $attempt=Write-Attempt $Name ([string]$svc.Expected) ([string]$svc.Launch) $recent $null
  }
  $r=Run-Cycle
  $svcResult=Get-ServiceResult $r $Name
  return [ordered]@{
    name=$Name; mode=$Mode; ok=[bool]$r.ok; status=[string]$r.status; fast=[bool]$r.fast
    svcStatus=$(if($null -eq $svcResult){$null}else{[string]$svcResult.status})
    error=$(if($null -eq $svcResult){$null}else{[string]$svcResult.error})
    cycleError=$r.error
    startCalls=[int]$state.startCalls; stopCalls=[int]$state.stopCalls
    startActions=@($state.actions | Where-Object { [string]$_ -like 'start:*' })
    attemptActive=(Test-Path -LiteralPath $attempt -PathType Leaf)
    attemptStale=(Test-Path -LiteralPath ($attempt+'.stale') -PathType Leaf)
    pidExists=(Test-Path -LiteralPath ([string]$svc.PidFile) -PathType Leaf)
    processCount=@($state.processes | Where-Object { [int]$_.Id -eq $id }).Count
    serviceProcessCount=@($state.processes | Where-Object { ([string]$_.CommandLine).EndsWith([string]$svc.Launch) }).Count
    dupExists=@($state.processes | Where-Object { [int]$_.Id -eq ($id+1000) }).Count
    logs=@($state.logs | Where-Object { $_ -match 'attempt|set aside|adopted|recovered' })
  }
}
$modes=@('unreadableHealthy','oldHealthy','oldNoProcess','unreadableNoProcess','unverifiable','multipleMatches')
$cases=@()
foreach($svc in $services){
  foreach($mode in $modes){
    Reset-Case
    $cases+=,(Run-Case ([string]$svc.Name) $mode)
  }
}
Write-Output ('RESULT:' + (ConvertTo-Json ([ordered]@{ cases=@($cases) }) -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      cases: {
        name: string;
        mode: string;
        ok: boolean;
        status: string | null;
        fast: boolean;
        svcStatus: string | null;
        error: string | null;
        cycleError: string | null;
        startCalls: number;
        stopCalls: number;
        startActions: string[];
        attemptActive: boolean;
        attemptStale: boolean;
        pidExists: boolean;
        processCount: number;
        serviceProcessCount: number;
        dupExists: number;
        logs: string[];
      }[];
    }>(script);
    const names = ["api", "worker", "web-chat", "studies", "jellyfin"];
    for (const name of names) {
      for (const mode of ["unreadableHealthy", "oldHealthy"] as const) {
        const item = raw.cases.find((entry) => entry.name === name && entry.mode === mode);
        assert.ok(item, `missing case ${name}/${mode}`);
        assert.equal(item.ok, true, `${name}/${mode}: ${item.cycleError}`);
        assert.equal(item.status, "Ready", `${name}/${mode} status`);
        assert.equal(item.svcStatus, "Adopted", `${name}/${mode} service status ${item.error}`);
        assert.equal(item.startCalls, 0, `${name}/${mode} must not start`);
        assert.equal(item.stopCalls, 0, `${name}/${mode} must not stop`);
        assert.deepEqual(item.startActions, [], `${name}/${mode} start actions`);
        assert.equal(item.attemptActive, false, `${name}/${mode} attempt must not stay active`);
        assert.equal(item.attemptStale, true, `${name}/${mode} attempt must be set aside`);
        assert.equal(item.pidExists, true, `${name}/${mode} verified pid record must remain`);
        assert.equal(item.processCount, 1, `${name}/${mode} original process must remain`);
        assert.ok(item.logs.some((line) => /set aside|attempt/i.test(line)), `${name}/${mode} log ${JSON.stringify(item.logs)}`);
      }
      for (const mode of ["oldNoProcess", "unreadableNoProcess"] as const) {
        const item = raw.cases.find((entry) => entry.name === name && entry.mode === mode);
        assert.ok(item, `missing case ${name}/${mode}`);
        assert.equal(item.ok, true, `${name}/${mode}: ${item.cycleError}`);
        assert.ok(["Ready", "Probation"].includes(String(item.status)), `${name}/${mode} status ${item.status}`);
        assert.equal(item.svcStatus, "Probation", `${name}/${mode} service status ${item.error}`);
        assert.equal(item.startCalls, 1, `${name}/${mode} must start exactly once`);
        assert.equal(item.stopCalls, 0, `${name}/${mode} must not stop`);
        assert.deepEqual(item.startActions, [`start:${name}`], `${name}/${mode} start actions`);
        assert.equal(item.attemptActive, false, `${name}/${mode} attempt must not stay active`);
        assert.equal(item.attemptStale, true, `${name}/${mode} attempt must be set aside`);
        assert.equal(item.pidExists, true, `${name}/${mode} new pid record`);
        assert.equal(item.serviceProcessCount, 1, `${name}/${mode} one process after start`);
        assert.ok(item.logs.some((line) => /set aside|attempt/i.test(line)), `${name}/${mode} log ${JSON.stringify(item.logs)}`);
      }
      const unverifiable = raw.cases.find((entry) => entry.name === name && entry.mode === "unverifiable");
      assert.ok(unverifiable, `missing case ${name}/unverifiable`);
      assert.equal(unverifiable.ok, true, `${name}/unverifiable: ${unverifiable.cycleError}`);
      assert.equal(unverifiable.svcStatus, "Failed", `${name}/unverifiable status`);
      assert.match(String(unverifiable.error ?? ""), /another user|ownership cannot be verified|preserving/i);
      assert.equal(unverifiable.startCalls, 0, `${name}/unverifiable must not start a second process`);
      assert.equal(unverifiable.stopCalls, 0, `${name}/unverifiable must not kill the process`);
      assert.deepEqual(unverifiable.startActions, []);
      assert.equal(unverifiable.attemptActive, true, `${name}/unverifiable attempt must remain for diagnosis`);
      assert.equal(unverifiable.pidExists, false, `${name}/unverifiable must not write a pid record`);
      assert.equal(unverifiable.processCount, 1, `${name}/unverifiable original process must remain`);
      const multiple = raw.cases.find((entry) => entry.name === name && entry.mode === "multipleMatches");
      assert.ok(multiple, `missing case ${name}/multipleMatches`);
      assert.equal(multiple.ok, true, `${name}/multipleMatches: ${multiple.cycleError}`);
      assert.equal(multiple.svcStatus, "Failed", `${name}/multipleMatches status`);
      assert.match(String(multiple.error ?? ""), /duplicate managed processes|multiple|preserving/i);
      assert.equal(multiple.startCalls, 0, `${name}/multipleMatches must not start a second process`);
      assert.equal(multiple.stopCalls, 0, `${name}/multipleMatches must not kill processes`);
      assert.deepEqual(multiple.startActions, []);
      assert.equal(multiple.attemptActive, false, `${name}/multipleMatches attempt must be set aside`);
      assert.equal(multiple.attemptStale, true, `${name}/multipleMatches attempt must be set aside`);
      assert.ok(multiple.logs.some((line) => /set aside|attempt/i.test(line)), `${name}/multipleMatches log ${JSON.stringify(multiple.logs)}`);
      assert.equal(multiple.pidExists, false, `${name}/multipleMatches must not write a pid record`);
      assert.equal(multiple.processCount, 1, `${name}/multipleMatches first process must remain`);
      assert.equal(multiple.dupExists, 1, `${name}/multipleMatches duplicate process must remain`);
    }
  } finally {
    if (previousOrigin === undefined) delete process.env.WEB_CHAT_ORIGIN;
    else process.env.WEB_CHAT_ORIGIN = previousOrigin;
    fixture.cleanup();
  }
});

test("install and scheduled handover refuse older supervisors without -Scheduled while manual handover stays available", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const oldScript = "param([switch]$Run)\n# older supervisor without -Scheduled or manual-stop support\n";
  const manualStopOnlyScript = "param([switch]$Run)\n# older supervisor with service-supervision.stopped manual-stop support but no -Scheduled parameter\n";
  const makeDeploy = (fixture: QuietFixture, name: string, scriptText: string): string => {
    const deploy = join(fixture.repo, ".data", name);
    mkdirSync(deploy, { recursive: true });
    cpSync(join(fixture.deploy, "scripts"), join(deploy, "scripts"), { recursive: true });
    cpSync(join(fixture.deploy, "dist"), join(deploy, "dist"), { recursive: true });
    mkdirSync(join(deploy, "migrations"), { recursive: true });
    linkSync(join(fixture.repo, ".env"), join(deploy, ".env"));
    symlinkSync(fixture.toolsRoot, join(deploy, ".tools"), "junction");
    fixture.junctions.push(join(deploy, ".tools"));
    symlinkSync(join(fixture.repo, ".runtime"), join(deploy, ".runtime"), "junction");
    fixture.junctions.push(join(deploy, ".runtime"));
    writeFileSync(join(deploy, "scripts", "service-supervisor.ps1"), scriptText);
    return pinDeployment({ ...fixture, deploy });
  };
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const rootNew = pinDeployment(fixture);
    const rootOld = makeDeploy(fixture, "deploy-old", oldScript);
    const rootManualStop = makeDeploy(fixture, "deploy-manual-stop", manualStopOnlyScript);
    const script = `${driverPrefix()}
$options=@{ Scheduled=$true; IntervalMinutes=5; WaitForVolumeSeconds=0; CooldownSeconds=120; MaxCooldownSeconds=1800; StartupLockTimeoutMilliseconds=1000; ProbationSeconds=60 }
$installError='none'
try{ $null=Get-ServiceSupervisionTaskDefinition -DeploymentRoot ${psQuote(rootOld)} -UserId 'TEST\\owner' }catch{ $installError=[string]$_.Exception.Message }
function Invoke-HandoverCase {
  param([string]$Target,[bool]$Scheduled)
  $captured=@{ called=$false; args=@() }; $errorText='none'
  $localOptions=@{ Scheduled=$Scheduled; IntervalMinutes=5; WaitForVolumeSeconds=0; CooldownSeconds=120; MaxCooldownSeconds=1800; StartupLockTimeoutMilliseconds=1000; ProbationSeconds=60 }
  try{
    $null=Invoke-ServiceSupervisionHandover -RequestedRoot ${psQuote(rootNew)} -PinnedRoot $Target -Options $localOptions -Adapters @{
      InvokePinnedSupervisor={ param($pwshPath,$scriptPath,$targetRoot,$argumentList) $captured.called=$true; $captured.args=@($argumentList); return 0 }.GetNewClosure()
    }
  }catch{ $errorText=[string]$_.Exception.Message }
  return [ordered]@{ called=[bool]$captured.called; args=@($captured.args); errorText=[string]$errorText }
}
$scheduledOld=Invoke-HandoverCase -Target ${psQuote(rootOld)} -Scheduled $true
$manualOld=Invoke-HandoverCase -Target ${psQuote(rootOld)} -Scheduled $false
$scheduledManualStop=Invoke-HandoverCase -Target ${psQuote(rootManualStop)} -Scheduled $true
$out=[ordered]@{
  installError=$installError
  scheduledOld=$scheduledOld
  manualOld=$manualOld
  scheduledManualStop=$scheduledManualStop
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
    const raw = runPowerShellJson<{
      installError: string;
      scheduledOld: { called: boolean; args: string[]; errorText: string };
      manualOld: { called: boolean; args: string[]; errorText: string };
      scheduledManualStop: { called: boolean; args: string[]; errorText: string };
    }>(script);
    assert.notEqual(raw.installError, "none");
    assert.match(raw.installError, /Scheduled|scheduled|older|support/i);
    assert.equal(raw.scheduledOld.called, false);
    assert.notEqual(raw.scheduledOld.errorText, "none");
    assert.match(raw.scheduledOld.errorText, /Scheduled|scheduled|older|manual.stop|support/i);
    assert.equal(raw.manualOld.called, true, raw.manualOld.errorText);
    assert.equal(raw.manualOld.errorText, "none");
    assert.equal(raw.manualOld.args.includes("-Run"), true);
    assert.equal(raw.manualOld.args.includes("-Scheduled"), false, "manual handover must omit -Scheduled");
    assert.equal(raw.scheduledManualStop.called, true, raw.scheduledManualStop.errorText);
    assert.equal(raw.scheduledManualStop.errorText, "none");
    assert.equal(raw.scheduledManualStop.args.includes("-Run"), true);
    assert.equal(raw.scheduledManualStop.args.includes("-Scheduled"), false, "target without -Scheduled must not receive it");
  } finally {
    fixture.cleanup();
  }
});

test("unattended startup respects pause and manual stop and defers to the periodic task", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 1);
  try {
    const root = pinDeployment(fixture);
    const script = `${driverPrefix()}
. ${psQuote(resolve(scriptsRoot, "unattended-startup.ps1"))}
$root=${psQuote(root)}
$runtime=Join-Path $root '.runtime'
$state=@{ starts=0; verifyCalls=0; periodic=$false; logs=(New-Object System.Collections.ArrayList) }
$adapters=@{
  ResolveDeploymentRoot={ param($path) return $root }.GetNewClosure()
  EnterLock={ param($name) return [pscustomobject]@{ Name=[string]$name } }.GetNewClosure()
  ExitLock={ param($mutex) }.GetNewClosure()
  VerifyVolume={ param($path) $state.verifyCalls++; return $true }.GetNewClosure()
  StartServices={ param($path,$options) $state.starts++; return $true }.GetNewClosure()
  Sleep={ param($ms) }.GetNewClosure()
  Log={ param($message) [void]$state.logs.Add([string]$message) }.GetNewClosure()
  TestPeriodicSupervisionTask={ return [bool]$state.periodic }.GetNewClosure()
}
function Reset-Case {
  $state.starts=0; $state.verifyCalls=0; $state.logs.Clear()
  Remove-Item -LiteralPath (Join-Path $runtime 'service-supervision.pause') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $runtime 'service-supervision.stopped') -Force -ErrorAction SilentlyContinue
}
function Invoke-Case {
  $r=Invoke-UnattendedStartup -RepositoryRoot $root -WaitForVolumeSeconds 0 -StartupAttempts 1 -RetryDelaySeconds 0 -Adapters $adapters
  return [ordered]@{ status=[string]$r.Status; attempts=[int]$r.Attempts; starts=[int]$state.starts; verifyCalls=[int]$state.verifyCalls; logs=@($state.logs) }
}
Reset-Case
[IO.File]::WriteAllText((Join-Path $runtime 'service-supervision.pause'),'{}')
$paused=Invoke-Case
Reset-Case
[IO.File]::WriteAllText((Join-Path $runtime 'service-supervision.stopped'),'{}')
$stopped=Invoke-Case
Reset-Case
$state.periodic=$true
$periodic=Invoke-Case
Reset-Case
$state.periodic=$false
$normal=Invoke-Case
$out=[ordered]@{ paused=$paused; stopped=$stopped; periodic=$periodic; normal=$normal }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
    const raw = runPowerShellJson<{
      paused: { status: string; attempts: number; starts: number; verifyCalls: number; logs: string[] };
      stopped: { status: string; attempts: number; starts: number; verifyCalls: number; logs: string[] };
      periodic: { status: string; attempts: number; starts: number; verifyCalls: number; logs: string[] };
      normal: { status: string; attempts: number; starts: number; verifyCalls: number; logs: string[] };
    }>(script);
    assert.equal(raw.paused.starts, 0, "paused unattended startup must not start services");
    assert.equal(raw.paused.verifyCalls, 0, "paused unattended startup must skip volume verification");
    assert.ok(["Paused", "Skipped"].includes(raw.paused.status), raw.paused.status);
    assert.ok(raw.paused.logs.some((line) => /paused/i.test(line)), JSON.stringify(raw.paused.logs));
    assert.equal(raw.stopped.starts, 0, "stopped unattended startup must not start services");
    assert.equal(raw.stopped.verifyCalls, 0, "stopped unattended startup must skip volume verification");
    assert.ok(["Stopped", "Skipped"].includes(raw.stopped.status), raw.stopped.status);
    assert.ok(raw.stopped.logs.some((line) => /stopped|manual stop/i.test(line)), JSON.stringify(raw.stopped.logs));
    assert.equal(raw.periodic.starts, 0, "periodic task must prevent double start");
    assert.equal(raw.periodic.verifyCalls, 0, "periodic task must skip volume verification");
    assert.equal(raw.periodic.status, "Skipped");
    assert.ok(raw.periodic.logs.some((line) => /periodic|double|ServiceSupervision/i.test(line)), JSON.stringify(raw.periodic.logs));
    assert.equal(raw.normal.starts, 1, "normal unattended startup still starts services");
    assert.equal(raw.normal.verifyCalls, 1);
    assert.equal(raw.normal.status, "Ready");
    assert.ok(raw.normal.logs.some((line) => /starting services/i.test(line)), JSON.stringify(raw.normal.logs));
    const startSource = readFileSync(resolve(scriptsRoot, "start.ps1"), "utf8");
    assert.match(startSource, /service-supervision\.stopped/);
    assert.equal(startSource.includes("service-supervision.pause"), false, "manual start.ps1 must not be blocked by the pause marker");
  } finally {
    fixture.cleanup();
  }
});

test("pause is checked before pinned resolution and the resolver hashes nothing", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4);
  try {
    const root = pinDeployment(fixture);
    const resolverScript = `${driverPrefix()}
$hashed=$false
$adapters=@{ GetDeploymentPathState={ param($rootPath,$relativePath,$isFile,$hash)
  if($hash){ $script:hashed=$true; throw 'hashed pinned file' }
  return (Get-ServiceSupervisionNativePathState -DeploymentRoot $rootPath -RelativePath $relativePath -IsFile ([bool]$isFile) -Hash ([bool]$hash))
}.GetNewClosure() }
$resolved=''; $errorText='none'
try{ $resolved=Resolve-ServiceSupervisionPinnedRoot -DeploymentRoot ${psQuote(root)} -Adapters $adapters }catch{ $errorText=[string]$_.Exception.Message }
$out=[ordered]@{ resolved=$resolved; errorText=$errorText; hashed=[bool]$script:hashed }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))
`;
    const resolver = runPowerShellJson<{ resolved: string; errorText: string; hashed: boolean }>(resolverScript);
    assert.equal(resolver.errorText, "none", resolver.errorText);
    assert.equal(resolver.resolved.toLowerCase(), root.toLowerCase());
    assert.equal(resolver.hashed, false, "pinned root resolution must not hash pinned files");

    writeFileSync(join(fixture.repo, ".runtime", "service-supervision.pause"), "{}");
    writeFileSync(
      join(fixture.deploy, "dist", "packages", "core", "f0.js"),
      "module.exports = 'tampered after pin';\n",
    );
    const pwsh = join(toolsRoot, "pwsh", "pwsh.exe");
    const run = spawnSync(
      pwsh,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        supervisorPath,
        "-Run",
        "-DeploymentRoot",
        fixture.deploy,
      ],
      { encoding: "utf8", timeout: 60000, windowsHide: true },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Service supervision Paused:/);
    const lastRun = JSON.parse(readFileSync(join(fixture.repo, ".runtime", "service-supervision.last-run.json"), "utf8")) as {
      status: string;
      exitCode: number;
    };
    assert.equal(lastRun.status, "Paused");
    assert.equal(lastRun.exitCode, 0);
  } finally {
    fixture.cleanup();
  }
});

test("changed pinned file is fully re-verified and a dead service is not started", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 4);
  try {
    const root = pinDeployment(fixture);
    const changedFile = join(fixture.deploy, "dist", "packages", "core", "f0.js");
    const script = cycleScript(
      fixture,
      root,
      `
$first=Run-Cycle
$state.processes=[System.Collections.ArrayList]@($state.processes | Where-Object { [int]$_.Id -ne 9001 })
$state.listeners=[System.Collections.ArrayList]@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9001 })
$state.ticks.Remove('9001')
$state.hashCalls.Clear()
$state.actions.Clear()
$state.startCalls=0
[IO.File]::AppendAllText(${psQuote(changedFile)}, "// changed after pin\`n")
$second=Run-Cycle
$summary=Get-StateSummary
$out=[ordered]@{ first=$first; second=$second; summary=$summary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null };
      second: { ok: boolean; error: string | null; status: string | null; fast: boolean };
      summary: { hashCalls: string[]; startCalls: number; actions: string[] };
    }>(script);
    assert.equal(raw.first.ok, true);
    assert.equal(raw.second.ok, false);
    assert.equal(raw.second.fast, false);
    assert.match(String(raw.second.error ?? ""), /checksum changed|size changed/i);
    assert.ok(raw.summary.hashCalls.length >= 1);
    assert.ok(raw.summary.hashCalls.includes("dist/packages/core/f0.js"));
    assert.equal(raw.summary.startCalls, 0);
    assert.deepEqual(raw.summary.actions, []);
  } finally {
    fixture.cleanup();
  }
});

test("missing ExtHDD fails closed before any start and the next pass recovers in dependency order", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$state.processes.Clear()
$state.listeners.Clear()
$state.ticks.Clear()
$state.volumeFail=$true
$state.volumeFast=$false
$first=Run-Cycle
$firstSummary=Get-StateSummary
$state.volumeFail=$false
$state.volumeFast=$true
$state.actions.Clear()
$state.depCalls.Clear()
$second=Run-Cycle
$secondSummary=Get-StateSummary
$out=[ordered]@{ first=$first; firstSummary=$firstSummary; second=$second; secondSummary=$secondSummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; error: string | null };
      firstSummary: { actions: string[]; depCalls: string[]; startCalls: number; fastExists: boolean };
      second: { ok: boolean; error: string | null; status: string | null; services: { name: string; status: string }[] };
      secondSummary: { actions: string[]; depCalls: string[]; startCalls: number; hashCalls: string[] };
    }>(script);
    assert.equal(raw.first.ok, false);
    assert.match(String(raw.first.error ?? ""), /Storage drive D: unavailable/);
    assert.deepEqual(raw.firstSummary.actions, []);
    assert.deepEqual(raw.firstSummary.depCalls, []);
    assert.equal(raw.firstSummary.startCalls, 0);
    assert.equal(raw.firstSummary.fastExists, false);
    assert.equal(raw.second.ok, true, String(raw.second.error ?? ""));
    assert.equal(raw.second.status, "Probation");
    assert.deepEqual(raw.secondSummary.depCalls, [
      "postgres",
      "redis",
      "flaresolverr",
      "prowlarr",
      "komga",
      "qbittorrent",
    ]);
    const dependencyIndexes = raw.secondSummary.actions
      .map((action, index) => ({ action, index }))
      .filter((entry) => entry.action.startsWith("dependency:"));
    const startIndexes = raw.secondSummary.actions
      .map((action, index) => ({ action, index }))
      .filter((entry) => entry.action.startsWith("start:"));
    assert.ok(dependencyIndexes.length === 6);
    assert.ok(startIndexes.length >= 2);
    assert.ok(
      Math.max(...dependencyIndexes.map((entry) => entry.index)) <
        Math.min(...startIndexes.map((entry) => entry.index)),
      "dependencies must be handled before API/worker starts",
    );
    assert.ok(raw.secondSummary.hashCalls.length >= 10);
  } finally {
    fixture.cleanup();
  }
});

test("fast path falls back to full volume verification and preserves a foreign process on our port", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 2);
  try {
    const root = pinDeployment(fixture);
    const script = cycleScript(
      fixture,
      root,
      `
$first=Run-Cycle
$state.volumeFast=$false
$state.volumeFail=$true
$state.hashCalls.Clear()
$state.actions.Clear()
$state.depCalls.Clear()
$volumeFail=Run-Cycle
$volumeFailSummary=Get-StateSummary
$state.volumeFast=$true
$state.volumeFail=$false
$state.processes=[System.Collections.ArrayList]@($state.processes | Where-Object { [int]$_.Id -ne 9001 })
$state.listeners=[System.Collections.ArrayList]@($state.listeners | Where-Object { [int]$_.OwningProcess -ne 9001 })
[void]$state.listeners.Add([pscustomobject]@{ LocalAddress='127.0.0.1'; LocalPort=[int]$config.ApiPort; OwningProcess=7777 })
$state.ticks.Remove('9001')
[void]$state.processes.Add([pscustomobject]@{ Id=7777; Path='C:\\other\\node.exe'; CommandLine='C:\\other\\node.exe other.js' })
$state.ticks['7777']='7777'
$state.hashCalls.Clear()
$state.actions.Clear()
$state.startCalls=0
$state.stopCalls=0
$foreign=Run-Cycle
$foreignSummary=Get-StateSummary
$out=[ordered]@{ first=$first; volumeFail=$volumeFail; volumeFailSummary=$volumeFailSummary; foreign=$foreign; foreignSummary=$foreignSummary }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const raw = runPowerShellJson<{
      first: { ok: boolean; status: string | null };
      volumeFail: { ok: boolean; error: string | null };
      volumeFailSummary: { actions: string[]; depCalls: string[]; startCalls: number };
      foreign: { ok: boolean; error: string | null; status: string | null; services: { name: string; error: string | null }[] };
      foreignSummary: { actions: string[]; startCalls: number; stopCalls: number; hashCalls: string[] };
    }>(script);
    assert.equal(raw.first.ok, true);
    assert.equal(raw.volumeFail.ok, false);
    assert.match(String(raw.volumeFail.error ?? ""), /Storage drive D: unavailable/);
    assert.deepEqual(raw.volumeFailSummary.actions, []);
    assert.deepEqual(raw.volumeFailSummary.depCalls, []);
    assert.equal(raw.volumeFailSummary.startCalls, 0);
    assert.equal(raw.foreign.ok, true);
    assert.equal(raw.foreign.status, "Degraded");
    const foreignApi = raw.foreign.services.find((service) => service.name === "api");
    assert.match(String(foreignApi?.error ?? ""), /owned by another process|preserving/i);
    assert.equal(raw.foreignSummary.startCalls, 0);
    assert.equal(raw.foreignSummary.stopCalls, 0);
    assert.ok(raw.foreignSummary.hashCalls.length >= 10);
    assert.equal(
      raw.foreignSummary.actions.some((action) => action.startsWith("stop:") || action.startsWith("start:")),
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("low priority helper and the last-run record keep errors and exit status", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 1);
  try {
    const priorityScript = `${driverPrefix()}
$before=[string][Diagnostics.Process]::GetCurrentProcess().PriorityClass
$ok=Set-ServiceSupervisionLowPriority
$after=[string][Diagnostics.Process]::GetCurrentProcess().PriorityClass
Write-Output ('RESULT:' + (ConvertTo-Json ([ordered]@{ ok=$ok; before=$before; after=$after }) -Compress))
`;
    const priority = runPowerShellJson<{ ok: boolean; before: string; after: string }>(priorityScript);
    assert.equal(priority.ok, true);
    assert.equal(priority.after, "BelowNormal");

    mkdirSync(join(fixture.repo, ".runtime"), { recursive: true });
    const pwsh = join(toolsRoot, "pwsh", "pwsh.exe");
    const lastRunPath = join(fixture.repo, ".runtime", "service-supervision.last-run.json");
    const direct = spawnSync(
      pwsh,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        supervisorPath,
        "-Run",
        "-DeploymentRoot",
        fixture.deploy,
      ],
      { encoding: "utf8", timeout: 60000, windowsHide: true },
    );
    assert.equal(direct.status, 1, "direct supervisor run keeps exit code 1");
    assert.equal(existsSync(lastRunPath), true, "last-run record must be written on failure");
    const lastRun = JSON.parse(readFileSync(lastRunPath, "utf8")) as {
      status: string;
      exitCode: number;
      error: string | null;
      durationMilliseconds: number;
    };
    assert.equal(lastRun.status, "Error");
    assert.equal(lastRun.exitCode, 1);
    assert.match(String(lastRun.error ?? ""), /Deployment manifest missing|unavailable/i);
    assert.equal(String(lastRun.error ?? "").includes("do-not-log-this-value"), false);
  } finally {
    fixture.cleanup();
  }
});

test("install, status and uninstall are single idempotent commands and uninstall does not touch running services", { skip: !isWindows }, () => {
  const toolsRoot = findToolsRoot();
  assert.ok(toolsRoot, "MM_SUPERVISION_TOOLS with node and pwsh is required");
  const fixture = createQuietFixture(toolsRoot, 1);
  try {
    const root = pinDeployment(fixture);
    const script = `${driverPrefix()}
$state=@{ tasks=@{}; registerCalls=0; unregisterCalls=0; processActions=0 }
$taskAdapters=@{
  CurrentUserId={ return 'TEST\\owner' }.GetNewClosure()
  GetTask={ param($name) if($state.tasks.ContainsKey([string]$name)){ return $state.tasks[[string]$name] }; return $null }.GetNewClosure()
  RegisterTask={ param($definition)
    $state.registerCalls++
    $state.tasks[[string]$definition.TaskName]=[pscustomobject]@{
      TaskName=[string]$definition.TaskName
      Actions=@([pscustomobject]@{ Execute=[string]$definition.Executable; Arguments=[string]$definition.Arguments; WorkingDirectory=[string]$definition.WorkingDirectory })
      Principal=[pscustomobject]@{ UserId=[string]$definition.Principal.UserId; LogonType='Interactive'; RunLevel='Limited' }
      Triggers=@([pscustomobject]@{ Kind='Once'; Enabled=$true; RepetitionIntervalSeconds=[int64]$definition.ExpectedTrigger.RepetitionIntervalSeconds; RepetitionDurationSeconds=[int64]$definition.ExpectedTrigger.RepetitionDurationSeconds })
      Settings=[pscustomobject]@{ Enabled=$true; MultipleInstances='IgnoreNew'; StartWhenAvailable=$true; AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true; ExecutionTimeLimitSeconds=[int64]$definition.ExecutionTimeLimitSeconds; Priority=[int]$definition.Priority }
      State='Ready'; Enabled=$true
    }
  }.GetNewClosure()
  UnregisterTask={ param($name) $state.unregisterCalls++; [void]$state.tasks.Remove([string]$name) }.GetNewClosure()
  StopProcess={ param($id) $state.processActions++ }.GetNewClosure()
  StartProcess={ param($service) $state.processActions++; return [pscustomobject]@{ Id=9999 } }.GetNewClosure()
}
$installed=Register-ServiceSupervisionTask -DeploymentRoot ${psQuote(root)} -UserId 'TEST\\owner' -Adapters $taskAdapters
$statusInstalled=Get-ServiceSupervisionStatus -DeploymentRoot ${psQuote(root)} -Adapters $taskAdapters
$again=Register-ServiceSupervisionTask -DeploymentRoot ${psQuote(root)} -UserId 'TEST\\owner' -Adapters $taskAdapters
$removed=Unregister-ServiceSupervisionTask -DeploymentRoot ${psQuote(root)} -Adapters $taskAdapters
$removedAgain=Unregister-ServiceSupervisionTask -DeploymentRoot ${psQuote(root)} -Adapters $taskAdapters
$statusAfter=Get-ServiceSupervisionStatus -DeploymentRoot ${psQuote(root)} -Adapters $taskAdapters
$out=[ordered]@{
  installed=[string]$installed.Status
  again=[string]$again.Status
  removed=[string]$removed.Status
  removedAgain=[string]$removedAgain.Status
  registerCalls=[int]$state.registerCalls
  unregisterCalls=[int]$state.unregisterCalls
  processActions=[int]$state.processActions
  statusInstalledExists=[bool]$statusInstalled.Exists
  statusInstalledOwned=[bool]$statusInstalled.Owned
  statusAfterExists=[bool]$statusAfter.Exists
  taskExecute=[string]$statusInstalled.Execute
  taskArguments=[string]$statusInstalled.Arguments
}
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress -Depth 8))
`;
    const raw = runPowerShellJson<{
      installed: string;
      again: string;
      removed: string;
      removedAgain: string;
      registerCalls: number;
      unregisterCalls: number;
      processActions: number;
      statusInstalledExists: boolean;
      statusInstalledOwned: boolean;
      statusAfterExists: boolean;
      taskExecute: string;
      taskArguments: string;
    }>(script);
    assert.equal(raw.installed, "Installed");
    assert.equal(raw.again, "Unchanged");
    assert.equal(raw.removed, "Removed");
    assert.equal(raw.removedAgain, "Absent");
    assert.equal(raw.registerCalls, 1);
    assert.equal(raw.unregisterCalls, 1);
    assert.equal(raw.processActions, 0);
    assert.equal(raw.statusInstalledExists, true);
    assert.equal(raw.statusInstalledOwned, true);
    assert.equal(raw.statusAfterExists, false);
    assert.match(raw.taskExecute, /conhost\.exe$/i);
    assert.ok(raw.taskArguments.startsWith("--headless "));
  } finally {
    fixture.cleanup();
  }
});
