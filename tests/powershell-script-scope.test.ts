import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const scriptsRoot = resolve(projectRoot, "scripts");

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function scriptPath(name: string): string {
  return psQuote(join(scriptsRoot, name));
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

function inMemoryPidOverride(): string {
  return `$pidStore=@{}
function Read-RecoveryPidFile {
  param([Parameter(Mandatory=$true)][string]$Path)
  if(-not $pidStore.ContainsKey($Path)){
    return [pscustomobject]@{ Exists=$false; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$null }
  }
  $lines=@(([string]$pidStore[$Path]) -split "\r?\n")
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
  $pidStore[$Path]=$content
}
function Remove-RecoveryPidFileIfMatch {
  param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
  $info=Read-RecoveryPidFile -Path $Path
  if($info.Exists -and $info.Valid -and $info.Value -eq $ProcessId){
    [void]$pidStore.Remove($Path)
  }
}`;
}

function resultScript(body: string): string {
  return `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$result=[ordered]@{ ok=$false; error=$null }
try {
${body}
  $result.ok=$true
} catch {
  $result.error=$_.Exception.Message
}
Write-Output ('RESULT:'+(ConvertTo-Json $result -Compress -Depth 10))
`;
}

test("nested production script scopes resolve captured helpers for adapters, waits and process stops", () => {
  const script = resultScript(`  & {
    . ${scriptPath("service-recovery.ps1")}
    . ${scriptPath("device-setup.ps1")}
    . ${scriptPath("komga-relay.ps1")}
    $listeners=@(
      @{ LocalAddress='127.0.0.1'; LocalPort=25601; OwningProcess=4242 },
      @{ LocalAddress='192.168.1.108'; LocalPort=25601; OwningProcess=4242 }
    )
    $relayProcess=[pscustomobject]@{ Id=4242; Path='C:/synthetic/node.exe'; CommandLine='C:/synthetic/node.exe scripts/komga-relay.mjs' }
    $foreignProcess=[pscustomobject]@{ Id=55; Path='C:/synthetic/node.exe'; CommandLine='C:/synthetic/node.exe scripts/other.mjs' }
    $getAll={ param($port) return $listeners }.GetNewClosure()
    $getProcess={ param($id) if([int]$id -eq 4242){ return $relayProcess }; return $null }.GetNewClosure()
    $komgaAdapters=New-KomgaListenerAdapters -GetAllListeners $getAll -GetProcess $getProcess -ExpectedNodePath 'C:/synthetic/node.exe'
    $compatible=@(& $komgaAdapters['GetListeners'] 25601)
    $relayAdapters=New-KomgaRelayListenerAdapters -GetAllListeners $getAll
    $relayListeners=@(& $relayAdapters['GetListeners'] 25601)
    $matcher=New-KomgaRelayProcessMatcher -NodePath 'C:/synthetic/node.exe'
    $matcherMatch=[bool](& $matcher $relayProcess)
    $matcherReject=[bool](& $matcher $foreignProcess)
    function Test-RecoveryHttpStatus {
      param([string]$Url,[int[]]$AllowedStatusCodes=@(200),[int]$TimeoutSeconds=3)
      return $true
    }
    $httpWait=Wait-RecoveryHttp -Url 'http://127.0.0.1:25601/api/v1/claim' -AllowedStatusCodes @(200) -Attempts 2 -DelayMilliseconds 0 -TimeoutSeconds 1 -Sleep { param($ms) }
    $processState=@{ current=[pscustomobject]@{ Id=707; Path='C:/synthetic/worker.exe'; CommandLine='C:/synthetic/worker.exe --unit' } }
    $stopAdapters=@{
      GetProcess={ param($id) if([int]$id -eq 707){ return $processState.current }; return $null }.GetNewClosure()
      GetProcessStartIdentity={ param($id) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
      StopProcess={ param($id) $processState.current=$null }.GetNewClosure()
      Sleep={ param($ms) }.GetNewClosure()
    }
    $stopped=Stop-RecoveryVerifiedProcess -ProcessId 707 -ExpectedPath 'C:/synthetic/worker.exe' -RequiredTokens @('--unit') -Adapters $stopAdapters -WaitAttempts 2 -WaitDelayMilliseconds 0
    $result.compatible=[ordered]@{ count=@($compatible).Count; address=[string]$compatible[0]['LocalAddress'] }
    $result.relay=[ordered]@{ count=@($relayListeners).Count; address=[string]$relayListeners[0]['LocalAddress']; match=$matcherMatch; reject=$matcherReject }
    $result.httpWait=[ordered]@{ ready=[bool]$httpWait.Ready; attempts=[int]$httpWait.Attempts }
    $result.stop=[ordered]@{ gone=[bool]$stopped.Gone; stopped=[bool]$stopped.Stopped; preserved=[bool]$stopped.Preserved }
  }`);
  const output = JSON.parse(runPowerShell(script)) as {
    ok: boolean;
    error: string | null;
    compatible: { count: number; address: string };
    relay: { count: number; address: string; match: boolean; reject: boolean };
    httpWait: { ready: boolean; attempts: number };
    stop: { gone: boolean; stopped: boolean; preserved: boolean };
  };
  assert.equal(output.error, null);
  assert.equal(output.ok, true);
  assert.deepEqual(output.compatible, { count: 1, address: "127.0.0.1" });
  assert.deepEqual(output.relay, {
    count: 1,
    address: "192.168.1.108",
    match: true,
    reject: false,
  });
  assert.deepEqual(output.httpWait, { ready: true, attempts: 1 });
  assert.deepEqual(output.stop, { gone: true, stopped: true, preserved: false });
});

test("nested production script scopes run recovery adopt, orphan and launch checks with synthetic adapters", () => {
  const script = resultScript(`  & {
    . ${scriptPath("service-recovery.ps1")}
    . ${scriptPath("device-setup.ps1")}
${inMemoryPidOverride()}
    function Test-RecoveryHttpStatus {
      param([string]$Url,[int[]]$AllowedStatusCodes=@(200),[int]$TimeoutSeconds=3)
      return $true
    }
    $expectedJava='C:/synthetic/java.exe'
    $expectedNode='C:/synthetic/node.exe'
    $pidFile='C:/__mm_scope_memory__/komga.pid'
    $state=@{
      listeners=@()
      processes=@()
      nextPid=9000
      listenerCalls=0
      sleepCalls=0
      startCalls=0
      pendingOwner=0
      addListenerAfter=0
    }
    $getListeners={
      param($port)
      $state.listenerCalls++
      if($state.addListenerAfter -gt 0 -and $state.listenerCalls -ge $state.addListenerAfter -and @($state.listeners).Count -eq 0 -and $state.pendingOwner -gt 0){
        $state.listeners=@(@{ LocalAddress='127.0.0.1'; OwningProcess=[int]$state.pendingOwner })
        $state.addListenerAfter=0
      }
      return @($state.listeners)
    }.GetNewClosure()
    $getProcess={
      param($id)
      foreach($item in @($state.processes)){
        if([int]$item.Id -eq [int]$id){ return $item }
      }
      return $null
    }.GetNewClosure()
    $getStartIdentity={ param($id) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
    $findProcesses={
      param($path)
      return @($state.processes)
    }.GetNewClosure()
    $stopProcess={
      param($id)
      $keptProcesses=@()
      foreach($item in @($state.processes)){
        if([int]$item.Id -ne [int]$id){ $keptProcesses+=$item }
      }
      $state.processes=$keptProcesses
      $keptListeners=@()
      foreach($item in @($state.listeners)){
        if([int]$item['OwningProcess'] -ne [int]$id){ $keptListeners+=$item }
      }
      $state.listeners=$keptListeners
    }.GetNewClosure()
    $sleep={ param($ms) $state.sleepCalls++ }.GetNewClosure()
    $listenerAdapters=New-KomgaListenerAdapters -GetAllListeners $getListeners -GetProcess $getProcess -ExpectedNodePath $expectedNode
    $probe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:25601/api/v1/claim' -AllowedStatusCodes @(200) -TimeoutSeconds 1 }
    $start={
      $state.startCalls++
      $state.nextPid++
      $newId=[int]$state.nextPid
      $state.processes += [pscustomobject]@{ Id=$newId; Path=$expectedJava; CommandLine='C:/synthetic/java.exe -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601' }
      $state.listeners += @{ LocalAddress='127.0.0.1'; OwningProcess=$newId }
      return [pscustomobject]@{ Id=$newId }
    }.GetNewClosure()
    $adapters=@{
      GetListeners=$listenerAdapters['GetListeners']
      GetProcess=$getProcess
      GetProcessStartIdentity=$getStartIdentity
      FindProcesses=$findProcesses
      StopProcess=$stopProcess
      Sleep=$sleep
    }
    $params=@{
      Name='komga-unit'
      Port=25601
      ExpectedPath=$expectedJava
      RequiredTokens=@('komga.jar','--server.port=25601')
      PidFile=$pidFile
      Start=$start
      Probe=$probe
      StartupAttempts=2
      StartupDelayMilliseconds=0
      Adapters=$adapters
    }
    $state.processes=@([pscustomobject]@{ Id=100; Path=$expectedJava; CommandLine='C:/synthetic/java.exe -jar ../../.tools/komga.jar --server.port=25601' })
    $state.listeners=@(@{ LocalAddress='127.0.0.1'; OwningProcess=100 })
    $pidStore[$pidFile]='100'
    $adopted=Start-RecoveryService @params
    $asserted=[int](Assert-RecoveryServiceListener -Name 'Komga' -Port 25601 -PidFile $pidFile -ExpectedPath $expectedJava -RequiredTokens @('komga.jar','--server.port=25601') -Adapters $adapters -RequirePidMatch)
    $result.adopted=[ordered]@{ status=[string]$adopted.Status; processId=[int]$adopted.ProcessId; started=[bool]$adopted.Started; pidRepaired=[bool]$adopted.PidRepaired; asserted=$asserted; startCalls=[int]$state.startCalls }
    $state.processes=@([pscustomobject]@{ Id=200; Path=$expectedJava; CommandLine='C:/synthetic/java.exe -jar ../../.tools/komga.jar --server.port=25601' })
    $state.listeners=@()
    $state.listenerCalls=0
    $state.startCalls=0
    $state.pendingOwner=200
    $state.addListenerAfter=2
    $pidStore[$pidFile]='200'
    $params['Name']='komga-orphan'
    $orphaned=Start-RecoveryService @params
    $result.orphaned=[ordered]@{ status=[string]$orphaned.Status; processId=[int]$orphaned.ProcessId; started=[bool]$orphaned.Started; recovered=[bool]$orphaned.Recovered; startCalls=[int]$state.startCalls }
    $state.processes=@()
    $state.listeners=@()
    $state.listenerCalls=0
    $state.startCalls=0
    $state.pendingOwner=0
    $state.addListenerAfter=0
    [void]$pidStore.Remove($pidFile)
    $params['Name']='komga-launch'
    $launched=Start-RecoveryService @params
    $result.launched=[ordered]@{ status=[string]$launched.Status; processId=[int]$launched.ProcessId; started=[bool]$launched.Started; startCalls=[int]$state.startCalls }
  }`);
  const output = JSON.parse(runPowerShell(script)) as {
    ok: boolean;
    error: string | null;
    adopted: {
      status: string;
      processId: number;
      started: boolean;
      pidRepaired: boolean;
      asserted: number;
      startCalls: number;
    };
    orphaned: {
      status: string;
      processId: number;
      started: boolean;
      recovered: boolean;
      startCalls: number;
    };
    launched: { status: string; processId: number; started: boolean; startCalls: number };
  };
  assert.equal(output.error, null);
  assert.equal(output.ok, true);
  assert.deepEqual(output.adopted, {
    status: "Adopted",
    processId: 100,
    started: false,
    pidRepaired: true,
    asserted: 100,
    startCalls: 0,
  });
  assert.deepEqual(output.orphaned, {
    status: "Adopted",
    processId: 200,
    started: false,
    recovered: false,
    startCalls: 0,
  });
  assert.deepEqual(output.launched, {
    status: "Started",
    processId: 9001,
    started: true,
    startCalls: 1,
  });
});

test("nested production relay scope starts and stops only the verified synthetic relay", () => {
  const script = resultScript(`  & {
    . ${scriptPath("service-recovery.ps1")}
    . ${scriptPath("device-setup.ps1")}
    . ${scriptPath("komga-relay.ps1")}
${inMemoryPidOverride()}
    function Test-RecoveryHttpStatus {
      param([string]$Url,[int[]]$AllowedStatusCodes=@(200),[int]$TimeoutSeconds=3)
      return $true
    }
    $repositoryRoot='C:/__mm_scope_memory__/repo'
    $pidFile=(Get-KomgaRelayConfiguration -RepositoryRoot $repositoryRoot).PidFile
    $state=@{
      listeners=@(
        @{ LocalAddress='127.0.0.1'; LocalPort=25601; OwningProcess=4242 },
        @{ LocalAddress='192.168.1.108'; LocalPort=25601; OwningProcess=4242 }
      )
      processes=@([pscustomobject]@{ Id=4242; Path='C:/synthetic/node.exe'; CommandLine='C:/synthetic/node.exe scripts/komga-relay.mjs' })
      volumeChecks=0
      runtimeChecks=0
      sleepCalls=0
      stopCalls=0
    }
    $getListeners={ param($port) return @($state.listeners) }.GetNewClosure()
    $getProcess={
      param($id)
      foreach($item in @($state.processes)){
        if([int]$item.Id -eq [int]$id){ return $item }
      }
      return $null
    }.GetNewClosure()
    $getStartIdentity={ param($id) return '2026-01-01T00:00:00.0000000Z' }.GetNewClosure()
    $findProcesses={ param($path) return @($state.processes) }.GetNewClosure()
    $stopProcess={
      param($id)
      $state.stopCalls++
      $kept=@()
      foreach($item in @($state.processes)){
        if([int]$item.Id -ne [int]$id){ $kept+=$item }
      }
      $state.processes=$kept
      $keptListeners=@()
      foreach($item in @($state.listeners)){
        if([int]$item['OwningProcess'] -ne [int]$id){ $keptListeners+=$item }
      }
      $state.listeners=$keptListeners
    }.GetNewClosure()
    $sleep={ param($ms) $state.sleepCalls++ }.GetNewClosure()
    $adapters=@{
      Exists={ param($path) return $true }.GetNewClosure()
      ResolvePath={ param($path) if([string]$path -like '*komga-relay.mjs'){ return 'C:/synthetic/scripts/komga-relay.mjs' }; return 'C:/synthetic/node.exe' }.GetNewClosure()
      VerifyVolume={ param($root) $state.volumeChecks++ }.GetNewClosure()
      EnsureRuntime={ param($directory) $state.runtimeChecks++ }.GetNewClosure()
      GetListeners=$getListeners
      GetProcess=$getProcess
      GetProcessStartIdentity=$getStartIdentity
      FindProcesses=$findProcesses
      StopProcess=$stopProcess
      Sleep=$sleep
    }
    $pidStore[$pidFile]='4242'+[Environment]::NewLine+'2026-01-01T00:00:00.0000000Z'
    $started=Start-KomgaRelay -RepositoryRoot $repositoryRoot -Adapters $adapters
    $result.started=[ordered]@{ status=[string]$started.Status; processId=[int]$started.ProcessId; started=[bool]$started.Started; volumeChecks=[int]$state.volumeChecks; runtimeChecks=[int]$state.runtimeChecks; stopCalls=[int]$state.stopCalls }
    $pidBefore=Read-RecoveryPidFile -Path $pidFile
    $result.pidBefore=[ordered]@{ valid=[bool]$pidBefore.Valid; value=$pidBefore.Value }
    $stopped=Stop-KomgaRelay -RepositoryRoot $repositoryRoot -Adapters $adapters
    $result.stopped=[ordered]@{ status=[string]$stopped.Status; stopped=[bool]$stopped.Stopped; processId=[int]$stopped.ProcessId; stopCalls=[int]$state.stopCalls; pidExistsAfter=[bool](Read-RecoveryPidFile -Path $pidFile).Exists }
  }`);
  const output = JSON.parse(runPowerShell(script)) as {
    ok: boolean;
    error: string | null;
    started: {
      status: string;
      processId: number;
      started: boolean;
      volumeChecks: number;
      runtimeChecks: number;
      stopCalls: number;
    };
    pidBefore: { valid: boolean; value: number | null };
    stopped: {
      status: string;
      stopped: boolean;
      processId: number;
      stopCalls: number;
      pidExistsAfter: boolean;
    };
  };
  assert.equal(output.error, null);
  assert.equal(output.ok, true);
  assert.deepEqual(output.started, {
    status: "Adopted",
    processId: 4242,
    started: false,
    volumeChecks: 1,
    runtimeChecks: 1,
    stopCalls: 0,
  });
  assert.deepEqual(output.pidBefore, { valid: true, value: 4242 });
  assert.deepEqual(output.stopped, {
    status: "Stopped",
    stopped: true,
    processId: 4242,
    stopCalls: 1,
    pidExistsAfter: false,
  });
});

test("telegram launcher rejects conflicting paired-after configuration from two sources", () => {
  const scratch = mkdtempSync(join(tmpdir(), "telegram-script-"));
  try {
    mkdirSync(join(scratch, "scripts"), { recursive: true });
    mkdirSync(join(scratch, ".runtime"), { recursive: true });
    mkdirSync(join(scratch, "dist", "apps", "manager"), { recursive: true });
    mkdirSync(join(scratch, ".tools", "node-v24.24.0-win-x64"), { recursive: true });
    copyFileSync(join(scriptsRoot, "telegram.ps1"), join(scratch, "scripts", "telegram.ps1"));
    copyFileSync(join(scriptsRoot, "env.ps1"), join(scratch, "scripts", "env.ps1"));
    const node = join(scratch, ".tools", "node-v24.24.0-win-x64", "node.exe");
    try {
      linkSync(process.execPath, node);
    } catch {
      copyFileSync(process.execPath, node);
    }
    writeFileSync(join(scratch, ".env"), "TELEGRAM_PAIRED_AFTER=1\n");
    writeFileSync(
      join(scratch, ".runtime", "telegram.env"),
      "TELEGRAM_TOKEN=123456:" +
        "a".repeat(35) +
        "\nTELEGRAM_USERS=42\nTELEGRAM_PAIRED_AFTER=2\n",
    );
    writeFileSync(join(scratch, "dist", "apps", "manager", "pair.js"), "");
    writeFileSync(join(scratch, "dist", "apps", "manager", "main.js"), "process.exit(0);\n");
    const result = spawnSync(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(scratch, "scripts", "telegram.ps1"),
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /Conflicting Telegram configuration/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
