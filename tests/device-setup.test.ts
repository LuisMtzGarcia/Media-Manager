import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const deviceSetupPath = resolve(projectRoot, "scripts/device-setup.ps1");
const recoveryPath = resolve(projectRoot, "scripts/service-recovery.ps1");
const detachedLaunchPath = resolve(projectRoot, "scripts/detached-launch.ps1");
const komgaPath = resolve(projectRoot, "scripts/komga.ps1");
const setupKomgaPath = resolve(projectRoot, "scripts/setup-komga.ps1");
const setupJellyfinPath = resolve(projectRoot, "scripts/setup-jellyfin.ps1");
const jellyfinPath = resolve(projectRoot, "scripts/jellyfin.ps1");
const jellyfinNetworkPath = resolve(projectRoot, "scripts/jellyfin-network.ps1");
const startPath = resolve(projectRoot, "scripts/start.ps1");
const cmdPath = resolve(projectRoot, "Device Setup.cmd");

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

interface Shell {
  path: string;
  major: number;
}

function findPowerShells(): Shell[] {
  const configured = (process.env.DEVICE_SETUP_SHELLS ?? "")
    .split(process.platform === "win32" ? ";" : ":")
    .map((value) => value.trim())
    .filter(Boolean);
  const candidates = [
    ...configured,
    process.env.DEVICE_SETUP_SHELL,
    join(projectRoot, ".tools", "pwsh", "pwsh.exe"),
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
  const shells: Shell[] = [];
  const seenMajors = new Set<number>();
  for (const candidate of candidates) {
    const result = spawnSync(
      candidate,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::Write([string]$PSVersionTable.PSVersion.Major)",
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    if (result.error || result.status !== 0) continue;
    const major = Number.parseInt(result.stdout.trim(), 10);
    if (!Number.isFinite(major) || seenMajors.has(major)) continue;
    seenMajors.add(major);
    shells.push({ path: candidate, major });
  }
  if (shells.length === 0) {
    throw new Error("PowerShell is required for device setup tests");
  }
  return shells;
}

const shells = findPowerShells();

function runPowerShell(shell: Shell, script: string): string {
  const args = ["-NoProfile", "-NonInteractive"];
  if (process.platform === "win32") args.push("-ExecutionPolicy", "Bypass");
  args.push(
    "-Command",
    "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))",
  );
  const result = spawnSync(shell.path, args, {
    encoding: "utf8",
    input: script,
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `PowerShell ${shell.major} failed (status ${result.status}): ${result.stderr}`,
  );
  const marker = result.stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
  assert.ok(marker, `Missing RESULT marker. stdout=${result.stdout} stderr=${result.stderr}`);
  return marker.slice("RESULT:".length);
}

function runDriver<T>(shell: Shell, body: string): T {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `. ${psQuote(deviceSetupPath)}`,
    body,
  ].join("\n");
  return JSON.parse(runPowerShell(shell, script)) as T;
}

const inMemoryPidPrefix = `
$global:__mmPidStore=@{}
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

const syntheticPidPath =
  process.platform === "win32"
    ? "C:\\__mm_device_setup_memory__\\komga.pid"
    : "/__mm_device_setup_memory__/komga.pid";

test("setup scripts canonicalize tool paths through a junction", () => {
  const setupKomga = readFileSync(setupKomgaPath, "utf8");
  const setupJellyfin = readFileSync(setupJellyfinPath, "utf8");
  assert.match(setupKomga, /Get-RecoveryCanonicalPathOrFull \$javaPath/);
  assert.match(setupKomga, /Get-RecoveryCanonicalPathOrFull \$relayNode/);
  assert.match(setupJellyfin, /Get-RecoveryCanonicalPathOrFull \$jellyfinPath/);
  assert.doesNotMatch(setupKomga, /Resolve-Path/);
  assert.doesNotMatch(setupJellyfin, /Resolve-Path/);

  const base = mkdtempSync(join(tmpdir(), "mm-setup-junction-"));
  try {
    const realTools = join(base, "real-tools");
    const realJava = join(realTools, "java", "bin", "java.exe");
    mkdirSync(join(realTools, "java", "bin"), { recursive: true });
    writeFileSync(realJava, "");
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    symlinkSync(realTools, join(repo, ".tools"), "junction");
    const junctionJava = join(repo, ".tools", "java", "bin", "java.exe");
    const script = [
      "$ErrorActionPreference='Stop'",
      `. ${psQuote(recoveryPath)}`,
      `$junctionJava=${psQuote(junctionJava)}`,
      "$canonical=Get-RecoveryCanonicalPathOrFull $junctionJava",
      "$resolved=(Resolve-Path -LiteralPath $junctionJava).Path",
      "$out=[ordered]@{ canonical=$canonical; resolved=$resolved }",
      "Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))",
    ].join("\n");
    const output = JSON.parse(runPowerShell(shells[0], script)) as {
      canonical: string;
      resolved: string;
    };
    assert.equal(output.canonical.toLowerCase(), realpathSync.native(realJava).toLowerCase());
    assert.notEqual(output.resolved.toLowerCase(), output.canonical.toLowerCase());
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("launcher files exist and production scripts stay wired to the shared relay filter", () => {
  assert.equal(existsSync(cmdPath), true);
  assert.equal(existsSync(deviceSetupPath), true);
  const cmd = readFileSync(cmdPath, "utf8");
  assert.match(cmd, /pwsh\.exe/);
  assert.match(cmd, /scripts\\device-setup\.ps1/);
  assert.match(cmd, /\.tools\\pwsh/);
  const komga = readFileSync(komgaPath, "utf8");
  assert.match(komga, /New-KomgaListenerAdapters/);
  assert.match(komga, /-Adapters \$adapters/);
  const setupKomga = readFileSync(setupKomgaPath, "utf8");
  assert.match(setupKomga, /New-KomgaListenerAdapters/);
  assert.match(setupKomga, /-Adapters \$adapters/);
  const source = readFileSync(deviceSetupPath, "utf8");
  assert.ok(!/Get-Content|ReadAllText|ReadAllLines|Import-Csv/i.test(source));
  assert.ok(!/Start-Process\s+[^\r\n]*Telegram\.cmd/i.test(source));
});

for (const shell of shells) {
  const label = `PowerShell ${shell.major}`;

  test(`${label}: production scripts parse and pure helpers validate relay inputs`, () => {
    const result = runDriver<{
      errors: string[];
      filesExist: boolean;
      privateAddresses: Record<string, boolean>;
      timeoutRejected: boolean;
      timeoutCalls: number[];
    }>(
      shell,
      `
$errors=@()
foreach($path in @(${psQuote(deviceSetupPath)},${psQuote(recoveryPath)},${psQuote(komgaPath)},${psQuote(setupKomgaPath)},${psQuote(startPath)})){
  $tokens=$null
  $parseErrors=$null
  [void][System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$parseErrors)
  foreach($item in @($parseErrors)){ $errors+=([IO.Path]::GetFileName($path)+': '+$item.Message) }
}
$global:__probeCalls=New-Object System.Collections.ArrayList
function Test-RecoveryHttpStatus {
  param([Parameter(Mandatory=$true)][string]$Url,[int[]]$AllowedStatusCodes=@(200),[int]$TimeoutSeconds=3)
  [void]$global:__probeCalls.Add($TimeoutSeconds)
  return $true
}
$timeoutRejected=Test-DeviceSetupHttpReachable -Url 'http://127.0.0.1:18096/health' -TimeoutSeconds 11
$timeoutOk=Test-DeviceSetupHttpReachable -Url 'http://127.0.0.1:18096/health' -TimeoutSeconds 2
$timeoutZero=Test-DeviceSetupHttpReachable -Url 'http://127.0.0.1:18096/health' -TimeoutSeconds 0
$out=[ordered]@{
  errors=@($errors)
  filesExist=(Test-Path -LiteralPath ${psQuote(deviceSetupPath)} -PathType Leaf)
  privateAddresses=[ordered]@{
    ten=(Test-DeviceSetupPrivateIPv4 '10.1.2.3')
    lower172=(Test-DeviceSetupPrivateIPv4 '172.15.255.255')
    sixteen172=(Test-DeviceSetupPrivateIPv4 '172.16.0.1')
    thirtyOne172=(Test-DeviceSetupPrivateIPv4 '172.31.255.254')
    high172=(Test-DeviceSetupPrivateIPv4 '172.32.0.1')
    home=(Test-DeviceSetupPrivateIPv4 '192.168.1.108')
    loopback=(Test-DeviceSetupPrivateIPv4 '127.0.0.1')
    linkLocal=(Test-DeviceSetupPrivateIPv4 '169.254.1.1')
    public=(Test-DeviceSetupPrivateIPv4 '8.8.8.8')
    malformed=(Test-DeviceSetupPrivateIPv4 '192.168.1')
    leadingZero=(Test-DeviceSetupPrivateIPv4 '192.168.01.1')
    overflow=(Test-DeviceSetupPrivateIPv4 '192.168.1.256')
    empty=(Test-DeviceSetupPrivateIPv4 '')
  }
  timeoutRejected=(-not $timeoutRejected -and -not $timeoutZero -and $timeoutOk)
  timeoutCalls=@($global:__probeCalls)
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    assert.deepEqual(result.errors, []);
    assert.equal(result.filesExist, true);
    assert.deepEqual(result.privateAddresses, {
      ten: true,
      lower172: false,
      sixteen172: true,
      thirtyOne172: true,
      high172: false,
      home: true,
      loopback: false,
      linkLocal: false,
      public: false,
      malformed: false,
      leadingZero: false,
      overflow: false,
      empty: false,
    });
    assert.equal(result.timeoutRejected, true);
    assert.deepEqual(result.timeoutCalls, [2]);
  });

  test(`${label}: relay coexistence filter accepts only the exact managed relay listener`, () => {
    const result = runDriver<{
      scenarios: Record<string, string[]>;
    }>(
      shell,
      `
$relayNode='C:\\__mm_device_setup__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$java='C:\\__mm_device_setup__\\repo\\.tools\\java\\bin\\java.exe'
$processes=@{
  [int]100=[pscustomobject]@{Id=100;Path=$java;CommandLine='java.exe -Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601'}
  [int]200=[pscustomobject]@{Id=200;Path='C:\\Program Files\\nodejs\\node.exe';CommandLine='"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\scripts\\komga-relay.mjs"'}
  [int]300=[pscustomobject]@{Id=300;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\__mm_device_setup__\\repo\\scripts\\komga-relay.mjs"'}
  [int]301=[pscustomobject]@{Id=301;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\other\\komga-relay.mjs"'}
  [int]302=[pscustomobject]@{Id=302;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\scripts\\other.mjs"'}
  [int]303=[pscustomobject]@{Id=303;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\scripts\\komga-relay.mjs.bak"'}
  [int]304=[pscustomobject]@{Id=304;Path=$relayNode;CommandLine='node.exe scripts/komga-relay.mjs'}
  [int]305=[pscustomobject]@{Id=305;Path=$relayNode;CommandLine='node.exe scripts\\komga-relay.mjs'}
  [int]306=[pscustomobject]@{Id=306;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\other.mjs" "C:\\repo\\scripts\\komga-relay.mjs"'}
  [int]307=[pscustomobject]@{Id=307;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\scripts\\komga-relay.mjs" --bad'}
}
$getProcess={ param($id) if($processes.ContainsKey([int]$id)){ return $processes[[int]$id] } return $null }
function New-L([string]$address,[int]$port,[int]$owner){ return [pscustomobject]@{LocalAddress=$address;LocalPort=$port;OwningProcess=$owner} }
function Summarize($listeners){
  return @($listeners | ForEach-Object { [string]$_.LocalAddress+':'+[string]$_.LocalPort+'@'+[string]$_.OwningProcess })
}
function Run-Filter($listeners){
  $filtered=@(Get-KomgaCompatibleListeners -Listeners $listeners -GetProcess $getProcess -ExpectedNodePath $relayNode)
  return Summarize $filtered
}
$loopback=New-L '127.0.0.1' 25601 100
$relay=New-L '192.168.1.108' 25601 300
$out=[ordered]@{
  scenarios=[ordered]@{
    loopbackOnly=@(Run-Filter @($loopback))
    relayOnly=@(Run-Filter @($relay))
    loopbackWithRelay=@(Run-Filter @($loopback,$relay))
    loopbackWithForwardSlashRelay=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 304)))
    relayDocRelative=@(Run-Filter @((New-L '192.168.1.108' 25601 305)))
    foreignPath=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 200)))
    wrongDirectory=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 301)))
    wrongScript=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 302)))
    wrongSuffix=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 303)))
    foreignScriptWithRelayArgument=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 306)))
    relayWithExtraArgument=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 307)))
    wildcard=@(Run-Filter @($loopback,(New-L '0.0.0.0' 25601 300)))
    otherPrivate=@(Run-Filter @($loopback,(New-L '192.168.1.50' 25601 300)))
    wrongPort=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25602 300)))
    missingPort=@(Run-Filter @($loopback,[pscustomobject]@{LocalAddress='192.168.1.108';OwningProcess=300}))
    malformedOwner=@(Run-Filter @($loopback,(New-L '192.168.1.108' 25601 999)))
    duplicateRelay=@(Run-Filter @($loopback,$relay,(New-L '192.168.1.108' 25601 305)))
    relayWithWildcard=@(Run-Filter @($loopback,$relay,(New-L '0.0.0.0' 25601 200)))
    relayWithForeignLoopback=@(Run-Filter @($loopback,$relay,(New-L '127.0.0.1' 25601 200)))
  }
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const s = result.scenarios;
    assert.deepEqual(s.loopbackOnly, ["127.0.0.1:25601@100"]);
    assert.deepEqual(s.relayOnly, []);
    assert.deepEqual(s.loopbackWithRelay, ["127.0.0.1:25601@100"]);
    assert.deepEqual(s.loopbackWithForwardSlashRelay, ["127.0.0.1:25601@100"]);
    assert.deepEqual(s.relayDocRelative, []);
    assert.deepEqual(s.foreignPath, ["127.0.0.1:25601@100", "192.168.1.108:25601@200"]);
    assert.deepEqual(s.wrongDirectory, ["127.0.0.1:25601@100", "192.168.1.108:25601@301"]);
    assert.deepEqual(s.wrongScript, ["127.0.0.1:25601@100", "192.168.1.108:25601@302"]);
    assert.deepEqual(s.wrongSuffix, ["127.0.0.1:25601@100", "192.168.1.108:25601@303"]);
    assert.deepEqual(s.foreignScriptWithRelayArgument, [
      "127.0.0.1:25601@100",
      "192.168.1.108:25601@306",
    ]);
    assert.deepEqual(s.relayWithExtraArgument, ["127.0.0.1:25601@100", "192.168.1.108:25601@307"]);
    assert.deepEqual(s.wildcard, ["127.0.0.1:25601@100", "0.0.0.0:25601@300"]);
    assert.deepEqual(s.otherPrivate, ["127.0.0.1:25601@100", "192.168.1.50:25601@300"]);
    assert.deepEqual(s.wrongPort, ["127.0.0.1:25601@100", "192.168.1.108:25602@300"]);
    assert.deepEqual(s.missingPort, ["127.0.0.1:25601@100", "192.168.1.108:@300"]);
    assert.deepEqual(s.malformedOwner, ["127.0.0.1:25601@100", "192.168.1.108:25601@999"]);
    assert.deepEqual(s.duplicateRelay, [
      "127.0.0.1:25601@100",
      "192.168.1.108:25601@300",
      "192.168.1.108:25601@305",
    ]);
    assert.deepEqual(s.relayWithWildcard, ["127.0.0.1:25601@100", "0.0.0.0:25601@200"]);
    assert.deepEqual(s.relayWithForeignLoopback, ["127.0.0.1:25601@100", "127.0.0.1:25601@200"]);
  });

  test(`${label}: komga startup preserves verified relay and rejects foreign listeners`, () => {
    const result = runDriver<{
      scenarios: Record<
        string,
        {
          ok: boolean;
          status: string | null;
          processId: number | null;
          started: boolean | null;
          pidRepaired: boolean | null;
          error: string | null;
          actions: string[];
          listeners: string[];
          processes: number[];
          pid: number | null;
        }
      >;
    }>(
      shell,
      `
${inMemoryPidPrefix}
$relayNode='C:\\__mm_device_setup__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$java='C:\\__mm_device_setup__\\repo\\.tools\\java\\bin\\java.exe'
$javaCommand='java.exe -Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601 --komga.check-new-version=false'
$relayCommand='"'+$relayNode+'" "C:\\__mm_device_setup__\\repo\\scripts\\komga-relay.mjs"'
function New-State {
  param($listeners,$processes,$pidText,[bool]$probeOk)
  $global:__state=[pscustomobject]@{
    Listeners=@($listeners)
    Processes=@($processes)
    Actions=New-Object System.Collections.ArrayList
    NextPid=9001
    ProbeOk=$probeOk
    NewListenerAddress='127.0.0.1'
  }
  $global:__mmPidStore=@{}
  if($null -ne $pidText){ $global:__mmPidStore[${psQuote(syntheticPidPath)}]=[string]$pidText }
}
function New-P([int]$id,[string]$path,[string]$command){ return [pscustomobject]@{Id=$id;Path=$path;CommandLine=$command} }
function New-L([string]$address,[int]$owner){ return [pscustomobject]@{LocalAddress=$address;LocalPort=25601;OwningProcess=$owner} }
function Get-StateProcess([int]$id){
  foreach($p in @($global:__state.Processes)){ if([int]$p.Id -eq $id){ return $p } }
  return $null
}
$getListeners={ param($port) @($global:__state.Listeners | Where-Object { [int]$_.LocalPort -eq [int]$port }) }
$getProcess={ param($id) Get-StateProcess ([int]$id) }
$getStartIdentity={ param($id) return '2026-01-01T00:00:00.0000000Z' }
$findProcesses={ param($expectedPath) @($global:__state.Processes) }
$stopProcess={ param($id) [void]$global:__state.Actions.Add('stop:'+[string]$id); $global:__state.Processes=@($global:__state.Processes | Where-Object { [int]$_.Id -ne [int]$id }); $global:__state.Listeners=@($global:__state.Listeners | Where-Object { [int]$_.OwningProcess -ne [int]$id }) }
$sleep={ param($ms) [void]$global:__state.Actions.Add('sleep:'+[string]$ms) }
$start={ [void]$global:__state.Actions.Add('start'); $id=[int]$global:__state.NextPid; $new=New-P $id $java $javaCommand; $global:__state.Processes+=@($new); $global:__state.Listeners+=@((New-L $global:__state.NewListenerAddress $id)); return $new }
$probe={ return [bool]$global:__state.ProbeOk }
function Run-Start($initialListeners,$initialProcesses,$initialPid,[bool]$probeOk){
  New-State -listeners $initialListeners -processes $initialProcesses -pidText $initialPid -probeOk $probeOk
  $listenerAdapters=New-KomgaListenerAdapters -GetAllListeners $getListeners -GetProcess $getProcess -ExpectedNodePath $relayNode
  $adapters=@{
    GetListeners=$listenerAdapters.GetListeners
    GetProcess=$getProcess
    GetProcessStartIdentity=$getStartIdentity
    FindProcesses=$findProcesses
    StopProcess=$stopProcess
    Sleep=$sleep
  }
  try{
    $started=Start-RecoveryService -Name 'komga-device-test' -Port 25601 -ExpectedPath $java -RequiredTokens @('komga.jar','--server.port=25601','--server.address=127.0.0.1') -PidFile ${psQuote(syntheticPidPath)} -Start $start -Probe $probe -StartupAttempts 2 -StartupDelayMilliseconds 0 -ConsecutiveSuccesses 1 -StopAttempts 2 -StopDelayMilliseconds 0 -Adapters $adapters
    $outcome=[ordered]@{ ok=$true; status=[string]$started.Status; processId=[int]$started.ProcessId; started=[bool]$started.Started; pidRepaired=[bool]$started.PidRepaired; error=$null }
  }catch{
    $outcome=[ordered]@{ ok=$false; status=$null; processId=$null; started=$null; pidRepaired=$null; error=[string]$_.Exception.Message }
  }
  $pidValue=$null
  $pidInfo=Read-RecoveryPidFile -Path ${psQuote(syntheticPidPath)}
  if($pidInfo.Valid){ $pidValue=[int]$pidInfo.Value }
  $outcome.listeners=@($global:__state.Listeners | ForEach-Object { [string]$_.LocalAddress+':25601@'+[string]$_.OwningProcess })
  $outcome.processes=@($global:__state.Processes | ForEach-Object { [int]$_.Id })
  $outcome.actions=@($global:__state.Actions | ForEach-Object { [string]$_ })
  $outcome.pid=$pidValue
  return $outcome
}
$javaProcess=New-P 100 $java $javaCommand
$relayProcess=New-P 300 $relayNode $relayCommand
$foreignProcess=New-P 200 'C:\\Program Files\\nodejs\\node.exe' '"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\scripts\\komga-relay.mjs"'
$wrongRelayProcess=New-P 301 $relayNode '"'+$relayNode+'" "C:\\repo\\scripts\\other.mjs"'
$javaLoopback=New-L '127.0.0.1' 100
$relayListener=New-L '192.168.1.108' 300
$out=[ordered]@{
  scenarios=[ordered]@{
    adoptWithRelay=(Run-Start @($javaLoopback,$relayListener) @($javaProcess,$relayProcess) '100' $true)
    startWithRelay=(Run-Start @($relayListener) @($relayProcess) $null $true)
    foreignFixedRelay=(Run-Start @($javaLoopback,(New-L '192.168.1.108' 200)) @($javaProcess,$foreignProcess) '100' $true)
    wrongRelayScript=(Run-Start @((New-L '192.168.1.108' 301)) @($wrongRelayProcess) $null $true)
    relayWithWildcard=(Run-Start @($javaLoopback,$relayListener,(New-L '0.0.0.0' 200)) @($javaProcess,$relayProcess,$foreignProcess) '100' $true)
    relayWithForeignLoopback=(Run-Start @((New-L '127.0.0.1' 200),$relayListener) @($foreignProcess,$relayProcess) '200' $true)
    unhealthyWithRelay=(Run-Start @($javaLoopback,$relayListener) @($javaProcess,$relayProcess) '100' $false)
  }
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 10))
`,
    );
    const s = result.scenarios;
    assert.equal(s.adoptWithRelay.ok, true, s.adoptWithRelay.error ?? "");
    assert.equal(s.adoptWithRelay.status, "Adopted");
    assert.equal(s.adoptWithRelay.processId, 100);
    assert.equal(s.adoptWithRelay.started, false);
    assert.equal(s.adoptWithRelay.pidRepaired, true);
    assert.deepEqual(s.adoptWithRelay.actions, []);
    assert.deepEqual(s.adoptWithRelay.listeners, ["127.0.0.1:25601@100", "192.168.1.108:25601@300"]);
    assert.deepEqual(s.adoptWithRelay.processes, [100, 300]);
    assert.equal(s.adoptWithRelay.pid, 100);

    assert.equal(s.startWithRelay.ok, true, s.startWithRelay.error ?? "");
    assert.equal(s.startWithRelay.status, "Started");
    assert.equal(s.startWithRelay.processId, 9001);
    assert.equal(s.startWithRelay.started, true);
    assert.deepEqual(s.startWithRelay.actions, ["start"]);
    assert.deepEqual(s.startWithRelay.listeners, ["192.168.1.108:25601@300", "127.0.0.1:25601@9001"]);
    assert.deepEqual(s.startWithRelay.processes, [300, 9001]);
    assert.equal(s.startWithRelay.pid, 9001);

    assert.equal(s.foreignFixedRelay.ok, false);
    assert.match(s.foreignFixedRelay.error ?? "", /not loopback; preserving existing listener/i);
    assert.deepEqual(s.foreignFixedRelay.actions, []);
    assert.deepEqual(s.foreignFixedRelay.processes, [100, 200]);

    assert.equal(s.wrongRelayScript.ok, false);
    assert.match(s.wrongRelayScript.error ?? "", /not loopback; preserving existing listener/i);
    assert.deepEqual(s.wrongRelayScript.actions, []);
    assert.deepEqual(s.wrongRelayScript.processes, [301]);

    assert.equal(s.relayWithWildcard.ok, false);
    assert.match(s.relayWithWildcard.error ?? "", /not loopback; preserving existing listener/i);
    assert.deepEqual(s.relayWithWildcard.actions, []);
    assert.deepEqual(s.relayWithWildcard.processes, [100, 300, 200]);

    assert.equal(s.relayWithForeignLoopback.ok, false);
    assert.match(
      s.relayWithForeignLoopback.error ?? "",
      /owned by another process; preserving existing listener/i,
    );
    assert.deepEqual(s.relayWithForeignLoopback.actions, []);
    assert.deepEqual(s.relayWithForeignLoopback.processes, [200, 300]);

    assert.equal(s.unhealthyWithRelay.ok, false);
    assert.match(s.unhealthyWithRelay.error ?? "", /failed health check|not ready/i);
    assert.deepEqual(s.unhealthyWithRelay.actions, []);
    assert.deepEqual(s.unhealthyWithRelay.processes, [100, 300]);
  });

  test(`${label}: setup-komga assertion follows relay coexistence without relaxing ownership checks`, () => {
    const result = runDriver<{
      scenarios: Record<string, { ok: boolean; pid: number | null; error: string | null }>;
    }>(
      shell,
      `
${inMemoryPidPrefix}
$relayNode='C:\\__mm_device_setup__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$java='C:\\__mm_device_setup__\\repo\\.tools\\java\\bin\\java.exe'
$javaCommand='java.exe -Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601'
$relayCommand='"'+$relayNode+'" "C:\\__mm_device_setup__\\repo\\scripts\\komga-relay.mjs"'
function New-P([int]$id,[string]$path,[string]$command){ return [pscustomobject]@{Id=$id;Path=$path;CommandLine=$command} }
function New-L([string]$address,[int]$port,[int]$owner){ return [pscustomobject]@{LocalAddress=$address;LocalPort=$port;OwningProcess=$owner} }
function Run-Assert($listeners,$processes,[AllowNull()][string]$pidText){
  $global:__mmPidStore=@{}
  if($null -ne $pidText){ $global:__mmPidStore[${psQuote(syntheticPidPath)}]=[string]$pidText }
  $allListeners=@($listeners)
  $allProcesses=@($processes)
  $getAll={ param($port) $allListeners | Where-Object { [int]$_.LocalPort -eq [int]$port } }.GetNewClosure()
  $getProcess={ param($id) foreach($p in $allProcesses){ if([int]$p.Id -eq [int]$id){ return $p } }; return $null }.GetNewClosure()
  $listenerAdapters=New-KomgaListenerAdapters -GetAllListeners $getAll -GetProcess $getProcess -ExpectedNodePath $relayNode
  $adapters=@{ GetListeners=$listenerAdapters.GetListeners; GetProcess=$getProcess }
  try{
    $ownerPid=Assert-RecoveryServiceListener -Name 'Komga' -Port 25601 -PidFile ${psQuote(syntheticPidPath)} -ExpectedPath $java -RequiredTokens @('komga.jar','--server.port=25601') -Adapters $adapters -RequirePidMatch
    return [ordered]@{ ok=$true; pid=[int]$ownerPid; error=$null }
  }catch{
    return [ordered]@{ ok=$false; pid=$null; error=[string]$_.Exception.Message }
  }
}
$javaProcess=New-P 100 $java $javaCommand
$wrongJava=New-P 101 $java 'java.exe -jar other.jar --server.port=25601'
$relayProcess=New-P 300 $relayNode $relayCommand
$foreignRelay=New-P 200 'C:\\Program Files\\nodejs\\node.exe' '"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\scripts\\komga-relay.mjs"'
$loopback=New-L '127.0.0.1' 25601 100
$relay=New-L '192.168.1.108' 25601 300
$out=[ordered]@{
  scenarios=[ordered]@{
    relayAndManaged=(Run-Assert @($loopback,$relay) @($javaProcess,$relayProcess) '100')
    relayOnly=(Run-Assert @($relay) @($relayProcess) '100')
    foreignLoopback=(Run-Assert @((New-L '127.0.0.1' 25601 200),$relay) @($foreignRelay,$relayProcess) '200')
    wrongPid=(Run-Assert @($loopback,$relay) @($javaProcess,$relayProcess) '55')
    missingPid=(Run-Assert @($loopback,$relay) @($javaProcess,$relayProcess) $null)
    wrongJavaTokens=(Run-Assert @((New-L '127.0.0.1' 25601 101),$relay) @($wrongJava,$relayProcess) '101')
    wildcard=(Run-Assert @($loopback,$relay,(New-L '0.0.0.0' 25601 200)) @($javaProcess,$relayProcess,$foreignRelay) '100')
    foreignFixedRelay=(Run-Assert @($loopback,(New-L '192.168.1.108' 25601 200)) @($javaProcess,$foreignRelay) '100')
    duplicateRelay=(Run-Assert @($loopback,$relay,(New-L '192.168.1.108' 25601 300)) @($javaProcess,$relayProcess) '100')
  }
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 8))
`,
    );
    const s = result.scenarios;
    assert.deepEqual(s.relayAndManaged, { ok: true, pid: 100, error: null });
    assert.equal(s.relayOnly.ok, false);
    assert.match(s.relayOnly.error ?? "", /not running/i);
    assert.equal(s.foreignLoopback.ok, false);
    assert.match(s.foreignLoopback.error ?? "", /not the managed process/i);
    assert.equal(s.wrongPid.ok, false);
    assert.match(s.wrongPid.error ?? "", /pid file does not match/i);
    assert.equal(s.missingPid.ok, false);
    assert.match(s.missingPid.error ?? "", /pid file does not match/i);
    assert.equal(s.wrongJavaTokens.ok, false);
    assert.match(s.wrongJavaTokens.error ?? "", /not the managed process/i);
    assert.equal(s.wildcard.ok, false);
    assert.match(s.wildcard.error ?? "", /not loopback/i);
    assert.equal(s.foreignFixedRelay.ok, false);
    assert.match(s.foreignFixedRelay.error ?? "", /not loopback/i);
    assert.equal(s.duplicateRelay.ok, false);
    assert.match(s.duplicateRelay.error ?? "", /not loopback/i);
  });

  test(`${label}: jellyfin.ps1 defaults to loopback, accepts explicit private opt-in and writes only configured addresses`, () => {
    const scenarios = [
      {
        name: "default loopback",
        env: "",
        listeners: [{ address: "127.0.0.1", port: 18096 }],
        accepted: true,
        errorPattern: null as RegExp | null,
      },
      {
        name: "default rejects LAN",
        env: "",
        listeners: [{ address: "192.168.1.108", port: 18096 }],
        accepted: false,
        errorPattern: /Unexpected Jellyfin listener/i,
      },
      {
        name: "default rejects loopback and LAN",
        env: "",
        listeners: [
          { address: "127.0.0.1", port: 18096 },
          { address: "192.168.1.108", port: 18096 },
        ],
        accepted: false,
        errorPattern: /Unexpected Jellyfin listener/i,
      },
      {
        name: "opt-in loopback and LAN",
        env: "192.168.1.108",
        listeners: [
          { address: "127.0.0.1", port: 18096 },
          { address: "192.168.1.108", port: 18096 },
        ],
        accepted: true,
        errorPattern: null as RegExp | null,
      },
      {
        name: "opt-in missing LAN binding",
        env: "192.168.1.108",
        listeners: [{ address: "127.0.0.1", port: 18096 }],
        accepted: false,
        errorPattern: /did not bind all configured addresses/i,
      },
      {
        name: "opt-in rejects other LAN",
        env: "192.168.1.108",
        listeners: [
          { address: "127.0.0.1", port: 18096 },
          { address: "192.168.1.50", port: 18096 },
        ],
        accepted: false,
        errorPattern: /Unexpected Jellyfin listener/i,
      },
      {
        name: "wildcard",
        env: "",
        listeners: [{ address: "0.0.0.0", port: 18096 }],
        accepted: false,
        errorPattern: /Unexpected Jellyfin listener/i,
      },
      {
        name: "other port",
        env: "",
        listeners: [{ address: "127.0.0.1", port: 18097 }],
        accepted: false,
        errorPattern: /Unexpected Jellyfin listener/i,
      },
    ];
    for (const scenario of scenarios) {
      const base = mkdtempSync(join(tmpdir(), "mm-jellyfin-binding-"));
      try {
        const scriptsDir = join(base, "scripts");
        mkdirSync(scriptsDir, { recursive: true });
        copyFileSync(recoveryPath, join(scriptsDir, "service-recovery.ps1"));
        copyFileSync(detachedLaunchPath, join(scriptsDir, "detached-launch.ps1"));
        copyFileSync(jellyfinPath, join(scriptsDir, "jellyfin.ps1"));
        copyFileSync(jellyfinNetworkPath, join(scriptsDir, "jellyfin-network.ps1"));
        writeFileSync(join(scriptsDir, "volume.ps1"), "Write-Output 'OK'\n");
        const listeners = scenario.listeners
          .map(
            (listener) =>
              `[pscustomobject]@{LocalAddress=${psQuote(listener.address)};LocalPort=${listener.port}}`,
          )
          .join(",");
        const expectedAddresses = scenario.env
          ? "<LocalNetworkAddresses><string>127.0.0.1</string><string>192.168.1.108</string></LocalNetworkAddresses>"
          : "<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses>";
        const script = `$ErrorActionPreference='Stop'
$env:JELLYFIN_LAN_ADDRESS=${psQuote(scenario.env)}
$global:__jellyfinListeners=@(${listeners})
$global:__jellyfinStopped=$false
$global:__jellyfinStarted=$false
function Get-NetTCPConnection {
  [CmdletBinding()] param([int]$LocalPort=0,[string]$State,[int]$OwningProcess=0)
  if($global:__jellyfinStarted -or $OwningProcess -gt 0){ return @($global:__jellyfinListeners | ForEach-Object { [pscustomobject]@{LocalAddress=$_.LocalAddress;LocalPort=$_.LocalPort;OwningProcess=999} }) }
  return @()
}
function Start-Process {
  [CmdletBinding()] param([string]$FilePath,[string]$WorkingDirectory,[string]$ArgumentList,[string]$WindowStyle,[string]$RedirectStandardOutput,[string]$RedirectStandardError,[switch]$PassThru)
  $global:__jellyfinStarted=$true
  return [pscustomobject]@{Id=999;HasExited=$false}
}
function Stop-Process { [CmdletBinding()] param($InputObject,[switch]$Force) $global:__jellyfinStopped=$true }
function Start-Sleep { param($Milliseconds,$Seconds) }
$errorMessage=$null
try { . ${psQuote(join(scriptsDir, "jellyfin.ps1"))} } catch { $errorMessage=[string]$_.Exception.Message }
$xmlPath=Join-Path (Get-Location) '.runtime/jellyfin/config/network.xml'
$out=[ordered]@{ error=$errorMessage; stopped=[bool]$global:__jellyfinStopped; started=[bool]$global:__jellyfinStarted; xml=[IO.File]::ReadAllText($xmlPath) }
Write-Output ('RESULT:' + (ConvertTo-Json $out -Compress))`;
        const output = JSON.parse(runPowerShell(shell, script)) as {
          error: string | null;
          stopped: boolean;
          started: boolean;
          xml: string;
        };
        assert.equal(output.started, true, scenario.name);
        assert.ok(output.xml.includes(expectedAddresses), scenario.name);
        assert.doesNotMatch(output.xml, /0\.0\.0\.0/, scenario.name);
        if (scenario.accepted) {
          assert.equal(output.error, null, scenario.name);
          assert.equal(output.stopped, false, scenario.name);
        } else {
          assert.match(output.error ?? "", scenario.errorPattern ?? /Unexpected Jellyfin listener/i, scenario.name);
          assert.equal(output.stopped, true, scenario.name);
        }
      } finally {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  test(`${label}: Device Setup shows bounded status, URLs, pairing instructions and explicit actions only`, () => {
    const result = runDriver<{
      output: string;
      probeCalls: { Url: string; Timeout: number }[];
      starts: { Target: string; WorkingDirectory: string | null }[];
      fileChecks: string[];
      prompts: string[];
    }>(
      shell,
      `
$global:__output=New-Object System.Collections.ArrayList
$global:__probeCalls=New-Object System.Collections.ArrayList
$global:__starts=New-Object System.Collections.ArrayList
$global:__fileChecks=New-Object System.Collections.ArrayList
$global:__prompts=New-Object System.Collections.ArrayList
$global:__inputs=New-Object System.Collections.Queue
foreach($value in @('1','2','3','4','x','','r','q')){ $global:__inputs.Enqueue($value) }
$global:__available=@{
  'http://127.0.0.1:18096/health'=$true
  'http://127.0.0.1:25601/api/v1/claim'=$false
  'http://192.168.1.108:25601/api/v1/claim'=$true
  'http://192.168.1.50:18096/health'=$true
  'http://192.168.1.50:25601/api/v1/claim'=$false
}
$global:__lan=@('192.168.1.50')
$relayNode='C:\\__mm_device_setup__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$global:__processes=@{
  [int]300=[pscustomobject]@{Id=300;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\__mm_device_setup__\\repo\\scripts\\komga-relay.mjs"'}
}
function Get-DeviceSetupListenerSnapshot {
  param([Parameter(Mandatory=$true)][int]$Port)
  if($Port -eq 18096){
    return [pscustomobject]@{ Inspected=$true; Listeners=@([pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=18096;OwningProcess=100}) }
  }
  if($Port -eq 25601){
    return [pscustomobject]@{ Inspected=$true; Listeners=@([pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=25601;OwningProcess=200},[pscustomobject]@{LocalAddress='192.168.1.108';LocalPort=25601;OwningProcess=300}) }
  }
  return [pscustomobject]@{ Inspected=$true; Listeners=@() }
}
function Get-DeviceSetupProcessInfo { param([Parameter(Mandatory=$true)][int]$ProcessId) if($global:__processes.ContainsKey([int]$ProcessId)){ return $global:__processes[[int]$ProcessId] }; return $null }
function Write-DeviceSetupMessage { param([AllowEmptyString()][string]$Message='') [void]$global:__output.Add([string]$Message) }
function Read-DeviceSetupInput { param([Parameter(Mandatory=$true)][string]$Prompt) [void]$global:__prompts.Add([string]$Prompt); if($global:__inputs.Count -eq 0){ return $null }; return [string]$global:__inputs.Dequeue() }
function Test-DeviceSetupHttpReachable { param([Parameter(Mandatory=$true)][string]$Url,[int]$TimeoutSeconds=2) [void]$global:__probeCalls.Add([ordered]@{Url=$Url;Timeout=[int]$TimeoutSeconds}); if($global:__available.ContainsKey($Url)){ return [bool]$global:__available[$Url] }; return $false }
function Get-DeviceSetupPrivateLanAddresses { return @($global:__lan) }
function Test-DeviceSetupFile { param([Parameter(Mandatory=$true)][string]$Path) [void]$global:__fileChecks.Add([string]$Path); return $true }
function Start-DeviceSetupProcess { param([Parameter(Mandatory=$true)][string]$Target,[AllowNull()][AllowEmptyString()][string]$WorkingDirectory=$null) $wd=$null; if(-not [string]::IsNullOrWhiteSpace($WorkingDirectory)){$wd=[string]$WorkingDirectory}; [void]$global:__starts.Add([ordered]@{Target=[string]$Target;WorkingDirectory=$wd}) }
$env:KOMGA_PASSWORD='sentinel-komga-secret-1'
$env:JELLYFIN_PASSWORD='sentinel-jellyfin-secret-2'
$env:TELEGRAM_TOKEN='sentinel-telegram-secret-3'
Invoke-DeviceSetup -RepositoryRoot 'C:\\__mm_device_setup__\\repo'
$startsOut=@()
foreach($item in @($global:__starts)){
  $wd=$null
  if($null -ne $item.WorkingDirectory){$wd=[string]$item.WorkingDirectory}
  $startsOut+=@([ordered]@{Target=[string]$item.Target;WorkingDirectory=$wd})
}
$out=[ordered]@{
  output=(@($global:__output) -join [Environment]::NewLine)
  probeCalls=@($global:__probeCalls | ForEach-Object { [ordered]@{Url=[string]$_.Url;Timeout=[int]$_.Timeout} })
  starts=@($startsOut)
  fileChecks=@($global:__fileChecks | ForEach-Object { [string]$_ })
  prompts=@($global:__prompts | ForEach-Object { [string]$_ })
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 10))
`,
    );
    const output = result.output;
    assert.equal(result.prompts.length, 8);
    assert.equal(result.probeCalls.length, 40);
    assert.ok(result.probeCalls.every((call) => call.Timeout === 2));
    assert.deepEqual(
      new Set(result.probeCalls.map((call) => call.Url)),
      new Set([
        "http://127.0.0.1:18096/health",
        "http://127.0.0.1:25601/api/v1/claim",
        "http://192.168.1.108:25601/api/v1/claim",
        "http://192.168.1.50:18096/health",
        "http://192.168.1.50:25601/api/v1/claim",
      ]),
    );
    assert.deepEqual(result.starts, [
      {
        Target: "C:\\__mm_device_setup__\\repo\\Telegram.cmd",
        WorkingDirectory: "C:\\__mm_device_setup__\\repo",
      },
      {
        Target: "C:\\__mm_device_setup__\\repo\\Komga LAN Relay.cmd",
        WorkingDirectory: "C:\\__mm_device_setup__\\repo",
      },
      { Target: "http://127.0.0.1:18096/", WorkingDirectory: null },
      { Target: "http://127.0.0.1:25601/", WorkingDirectory: null },
    ]);
    assert.deepEqual(result.fileChecks, [
      "C:\\__mm_device_setup__\\repo\\Telegram.cmd",
      "C:\\__mm_device_setup__\\repo\\Komga LAN Relay.cmd",
    ]);
    assert.match(output, /PC loopback probe\s+Jellyfin\s+http:\/\/127\.0\.0\.1:18096\/\s+\[Available\]/);
    assert.match(output, /PC loopback probe\s+Komga\s+http:\/\/127\.0\.0\.1:25601\/\s+\[Not reachable\]/);
    assert.match(
      output,
      /LAN listener \(PC\)\s+Jellyfin\s+Loopback only \(127\.0\.0\.1:18096\) - Apple TV\/Infuse cannot connect until a private LAN listener exists/,
    );
    assert.match(
      output,
      /LAN listener \(PC\)\s+Komga\s+Loopback \(127\.0\.0\.1:25601\); Fixed LAN relay 192\.168\.1\.108:25601 \(verified managed relay\)/,
    );
    assert.match(
      output,
      /PC probe to LAN IP\s+Jellyfin\s+http:\/\/192\.168\.1\.50:18096\/\s+\[Available\]\s+\(from this PC only\)/,
    );
    assert.match(
      output,
      /PC probe to LAN IP\s+Komga\s+http:\/\/192\.168\.1\.50:25601\/\s+\[Not reachable\]\s+\(from this PC only\)/,
    );
    assert.match(
      output,
      /PC probe fixed relay\s+Komga\s+http:\/\/192\.168\.1\.108:25601\/\s+\[Available\]\s+\(from this PC only\)/,
    );
    assert.match(output, /Another device -> PC\s+\[NOT VERIFIED here/);
    assert.match(output, /Library presence\s+\[NOT CHECKED by these unauthenticated probes/);
    assert.match(
      output,
      /Client acceptance\s+Infuse playback \[NOT VERIFIED on Apple TV\] \| Tachimanga reading \[NOT VERIFIED on iPad\]/,
    );
    assert.match(output, /http:\/\/192\.168\.1\.50:18096\//);
    assert.match(output, /http:\/\/192\.168\.1\.50:25601\//);
    assert.match(output, /http:\/\/192\.168\.1\.108:25601\//);
    assert.match(output, /\/pair <code>/);
    assert.match(output, /five minutes/);
    assert.match(output, /\[1\] Open Telegram\.cmd/);
    assert.match(output, /\[2\] Open Komga LAN Relay\.cmd/);
    assert.match(output, /\[3\] Open Jellyfin web UI/);
    assert.match(output, /\[4\] Open Komga web UI/);
    assert.match(
      output,
      /Apple TV - Infuse \(Jellyfin\):.*confirm expected libraries\/items appear \(presence only, not playback\).*confirm it plays on the Apple TV/,
    );
    assert.match(
      output,
      /iPad Mini - Tachimanga \(Komga\):.*confirm Comics\/Manga items appear \(presence only, not reading\).*confirm it reads on the iPad/,
    );
    assert.match(output, /nothing opens until you choose/i);
    assert.match(output, /Unknown choice: x/);
    assert.ok(!output.includes("sentinel-komga-secret-1"));
    assert.ok(!output.includes("sentinel-jellyfin-secret-2"));
    assert.ok(!output.includes("sentinel-telegram-secret-3"));
  });

  test(`${label}: Device Setup never auto-opens, reports missing launchers and exits on closed input`, () => {
    const result = runDriver<{
      output: string;
      probeCalls: { Url: string; Timeout: number }[];
      starts: { Target: string; WorkingDirectory: string | null }[];
      fileChecks: string[];
      prompts: number;
    }>(
      shell,
      `
$global:__output=New-Object System.Collections.ArrayList
$global:__probeCalls=New-Object System.Collections.ArrayList
$global:__starts=New-Object System.Collections.ArrayList
$global:__fileChecks=New-Object System.Collections.ArrayList
$global:__inputs=New-Object System.Collections.Queue
foreach($value in @('1','bogus')){ $global:__inputs.Enqueue($value) }
function Get-DeviceSetupListenerSnapshot {
  param([Parameter(Mandatory=$true)][int]$Port)
  return [pscustomobject]@{ Inspected=$true; Listeners=@([pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=$Port;OwningProcess=100}) }
}
function Get-DeviceSetupProcessInfo { param([Parameter(Mandatory=$true)][int]$ProcessId) return $null }
function Write-DeviceSetupMessage { param([AllowEmptyString()][string]$Message='') [void]$global:__output.Add([string]$Message) }
function Read-DeviceSetupInput { param([Parameter(Mandatory=$true)][string]$Prompt) if($global:__inputs.Count -eq 0){ return $null }; return [string]$global:__inputs.Dequeue() }
function Test-DeviceSetupHttpReachable { param([Parameter(Mandatory=$true)][string]$Url,[int]$TimeoutSeconds=2) [void]$global:__probeCalls.Add([ordered]@{Url=[string]$Url;Timeout=[int]$TimeoutSeconds}); return $false }
function Get-DeviceSetupPrivateLanAddresses { return @() }
function Test-DeviceSetupFile { param([Parameter(Mandatory=$true)][string]$Path) [void]$global:__fileChecks.Add([string]$Path); return $false }
function Start-DeviceSetupProcess { param([Parameter(Mandatory=$true)][string]$Target,[AllowNull()][AllowEmptyString()][string]$WorkingDirectory=$null) [void]$global:__starts.Add([ordered]@{Target=[string]$Target;WorkingDirectory=[string]$WorkingDirectory}) }
Invoke-DeviceSetup -RepositoryRoot 'C:\\__mm_device_setup__\\repo'
$out=[ordered]@{
  output=(@($global:__output) -join [Environment]::NewLine)
  probeCalls=@($global:__probeCalls | ForEach-Object { [ordered]@{Url=[string]$_.Url;Timeout=[int]$_.Timeout} })
  starts=@($global:__starts | ForEach-Object { [ordered]@{Target=[string]$_.Target;WorkingDirectory=[string]$_.WorkingDirectory} })
  fileChecks=@($global:__fileChecks | ForEach-Object { [string]$_ })
  prompts=3
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 10))
`,
    );
    assert.deepEqual(result.starts, []);
    assert.equal(result.probeCalls.length, 9);
    assert.ok(result.probeCalls.every((call) => call.Timeout === 2));
    assert.deepEqual(result.fileChecks, ["C:\\__mm_device_setup__\\repo\\Telegram.cmd"]);
    assert.match(result.output, /none detected/);
    assert.match(result.output, /Launcher not found: C:\\__mm_device_setup__\\repo\\Telegram\.cmd/);
    assert.match(result.output, /Action failed:/);
    assert.match(result.output, /Unknown choice: bogus/);
    assert.match(result.output, /Input closed; exiting without opening anything\./);
    assert.match(result.output, /\[Not reachable\]/);
    assert.match(result.output, /Loopback only \(127\.0\.0\.1:18096\) - Apple TV\/Infuse cannot connect/);
    assert.match(result.output, /Loopback only \(127\.0\.0\.1:25601\) - iPad\/Tachimanga cannot connect/);
    assert.match(result.output, /Another device -> PC\s+\[NOT VERIFIED here/);
    assert.match(result.output, /Infuse playback \[NOT VERIFIED on Apple TV\] \| Tachimanga reading \[NOT VERIFIED on iPad\]/);
    assert.ok(!/PC probe to LAN IP/.test(result.output));
  });

  test(`${label}: Device Setup listener readiness distinguishes loopback, private LAN, verified relay and wildcard`, () => {
    const result = runDriver<{
      scenarios: Record<
        string,
        {
          loopback: string[];
          privateLan: string[];
          verifiedRelay: string[];
          otherLan: string[];
          wildcard: string[];
          other: string[];
          text: string;
        }
      >;
    }>(
      shell,
      `
$relayNode='C:\\__mm_device_setup__\\repo\\.tools\\node-v24.24.0-win-x64\\node.exe'
$foreignNode='C:\\Program Files\\nodejs\\node.exe'
$processes=@{
  [int]300=[pscustomobject]@{Id=300;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\__mm_device_setup__\\repo\\scripts\\komga-relay.mjs"'}
  [int]200=[pscustomobject]@{Id=200;Path=$foreignNode;CommandLine='"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\scripts\\komga-relay.mjs"'}
  [int]301=[pscustomobject]@{Id=301;Path=$relayNode;CommandLine='"'+$relayNode+'" "C:\\repo\\scripts\\other.mjs"'}
}
$getProcess={ param($id) if($processes.ContainsKey([int]$id)){ return $processes[[int]$id] }; return $null }
function New-L([string]$address,[int]$port,[int]$owner){ return [pscustomobject]@{LocalAddress=$address;LocalPort=$port;OwningProcess=$owner} }
function Describe([string]$service,[int]$port,$listeners,[bool]$inspected=$true){
  $r=Get-DeviceSetupListenerReadiness -Listeners $listeners -Inspected $inspected -Port $port -GetProcess $getProcess -ExpectedRelayNodePath $relayNode
  return [ordered]@{
    loopback=@($r.Loopback)
    privateLan=@($r.PrivateLan)
    verifiedRelay=@($r.VerifiedRelay)
    otherLan=@($r.OtherLan)
    wildcard=@($r.Wildcard)
    other=@($r.Other)
    text=[string](Format-DeviceSetupListenerStatus -Readiness $r -Service $service)
  }
}
$out=[ordered]@{
  scenarios=[ordered]@{
    jellyfinLoopback=Describe 'Jellyfin' 18096 @((New-L '127.0.0.1' 18096 100))
    jellyfinLan=Describe 'Jellyfin' 18096 @((New-L '127.0.0.1' 18096 100),(New-L '192.168.1.50' 18096 100))
    jellyfinLanOnly=Describe 'Jellyfin' 18096 @((New-L '192.168.1.50' 18096 100))
    jellyfinWildcard=Describe 'Jellyfin' 18096 @((New-L '0.0.0.0' 18096 100))
    jellyfinOther=Describe 'Jellyfin' 18096 @((New-L '8.8.8.8' 18096 100))
    jellyfinNone=Describe 'Jellyfin' 18096 @()
    jellyfinUninspected=Describe 'Jellyfin' 18096 @() $false
    komgaLoopback=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100))
    komgaRelayWithLoopback=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100),(New-L '192.168.1.108' 25601 300))
    komgaRelayOnly=Describe 'Komga' 25601 @((New-L '192.168.1.108' 25601 300))
    komgaForeignRelay=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100),(New-L '192.168.1.108' 25601 200))
    komgaWrongRelayScript=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100),(New-L '192.168.1.108' 25601 301))
    komgaOtherPrivate=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100),(New-L '192.168.1.50' 25601 100))
    komgaWildcard=Describe 'Komga' 25601 @((New-L '127.0.0.1' 25601 100),(New-L '0.0.0.0' 25601 100))
    komgaNone=Describe 'Komga' 25601 @()
    komgaUninspected=Describe 'Komga' 25601 @() $false
  }
}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 10))
`,
    );
    const s = result.scenarios;
    assert.deepEqual(s.jellyfinLoopback.loopback, ["127.0.0.1:18096"]);
    assert.deepEqual(s.jellyfinLoopback.privateLan, []);
    assert.equal(
      s.jellyfinLoopback.text,
      "Loopback only (127.0.0.1:18096) - Apple TV/Infuse cannot connect until a private LAN listener exists",
    );
    assert.deepEqual(s.jellyfinLan.loopback, ["127.0.0.1:18096"]);
    assert.deepEqual(s.jellyfinLan.privateLan, ["192.168.1.50:18096"]);
    assert.equal(s.jellyfinLan.text, "Loopback (127.0.0.1:18096); LAN listener on 192.168.1.50:18096");
    assert.deepEqual(s.jellyfinLanOnly.privateLan, ["192.168.1.50:18096"]);
    assert.equal(s.jellyfinLanOnly.text, "LAN listener on 192.168.1.50:18096");
    assert.deepEqual(s.jellyfinWildcard.wildcard, ["0.0.0.0:18096"]);
    assert.equal(s.jellyfinWildcard.text, "Wildcard listener 0.0.0.0:18096 (review private binding)");
    assert.deepEqual(s.jellyfinOther.other, ["8.8.8.8:18096"]);
    assert.equal(s.jellyfinOther.text, "Other non-private listener 8.8.8.8:18096 (review)");
    assert.equal(s.jellyfinNone.text, "Not listening on port 18096");
    assert.equal(s.jellyfinUninspected.text, "Listener check unavailable");

    assert.deepEqual(s.komgaLoopback.loopback, ["127.0.0.1:25601"]);
    assert.equal(
      s.komgaLoopback.text,
      "Loopback only (127.0.0.1:25601) - iPad/Tachimanga cannot connect until a private LAN listener or fixed relay exists",
    );
    assert.deepEqual(s.komgaRelayWithLoopback.loopback, ["127.0.0.1:25601"]);
    assert.deepEqual(s.komgaRelayWithLoopback.verifiedRelay, ["192.168.1.108:25601"]);
    assert.deepEqual(s.komgaRelayWithLoopback.otherLan, []);
    assert.equal(
      s.komgaRelayWithLoopback.text,
      "Loopback (127.0.0.1:25601); Fixed LAN relay 192.168.1.108:25601 (verified managed relay)",
    );
    assert.deepEqual(s.komgaRelayOnly.verifiedRelay, ["192.168.1.108:25601"]);
    assert.equal(
      s.komgaRelayOnly.text,
      "Fixed LAN relay 192.168.1.108:25601 (verified managed relay; loopback Komga not listening)",
    );
    assert.deepEqual(s.komgaForeignRelay.verifiedRelay, []);
    assert.deepEqual(s.komgaForeignRelay.otherLan, ["192.168.1.108:25601"]);
    assert.equal(
      s.komgaForeignRelay.text,
      "Loopback (127.0.0.1:25601); Private LAN listener 192.168.1.108:25601 (not verified as the managed fixed relay; review)",
    );
    assert.deepEqual(s.komgaWrongRelayScript.verifiedRelay, []);
    assert.deepEqual(s.komgaWrongRelayScript.otherLan, ["192.168.1.108:25601"]);
    assert.equal(s.komgaWrongRelayScript.text, s.komgaForeignRelay.text);
    assert.deepEqual(s.komgaOtherPrivate.otherLan, ["192.168.1.50:25601"]);
    assert.equal(
      s.komgaOtherPrivate.text,
      "Loopback (127.0.0.1:25601); Private LAN listener 192.168.1.50:25601 (not verified as the managed fixed relay; review)",
    );
    assert.deepEqual(s.komgaWildcard.wildcard, ["0.0.0.0:25601"]);
    assert.equal(
      s.komgaWildcard.text,
      "Loopback (127.0.0.1:25601); Wildcard listener 0.0.0.0:25601 (review; keep Komga loopback-only or use the fixed relay)",
    );
    assert.equal(s.komgaNone.text, "Not listening on port 25601");
    assert.equal(s.komgaUninspected.text, "Listener check unavailable");
  });
}

