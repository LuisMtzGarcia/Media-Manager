import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = typeof __dirname === "string" ? resolve(__dirname, "../..") : process.cwd();
const libraryPath = resolve(projectRoot, "scripts/backup-recovery.ps1");
const cliPath = resolve(projectRoot, "scripts/backup.ps1");

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function findPowerShell(): string {
  const candidates = [
    process.env.BACKUP_TEST_SHELL,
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
  throw new Error("PowerShell is required for backup tests");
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
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `PowerShell failed (status ${result.status}): ${result.stderr}`);
  const marker = result.stdout.split(/\r?\n/).find((line) => line.startsWith("RESULT:"));
  assert.ok(marker, `Missing RESULT marker. stdout=${result.stdout} stderr=${result.stderr}`);
  return marker.slice("RESULT:".length);
}

function runDriver<T>(body: string): T {
  const script = `${driverPrefix()}\n${mockPrefix()}\n${body}`;
  return JSON.parse(runPowerShell(script)) as T;
}

function assertNoForcedOrTerminatingSql(
  calls: Array<{ Sql: string | null; Arguments: string[] }>,
): void {
  for (const call of calls) {
    const sql = call.Sql ?? "";
    assert.ok(!/\bFORCE\b/i.test(sql), `FORCE must never appear in issued SQL: ${sql}`);
    assert.ok(
      !/pg_terminate_backend|pg_cancel_backend/i.test(sql),
      `session termination SQL is forbidden: ${sql}`,
    );
    for (const argument of call.Arguments) {
      assert.ok(!/\bFORCE\b/i.test(argument), `FORCE must never appear in tool arguments`);
      assert.ok(
        !/pg_terminate_backend|pg_cancel_backend/i.test(argument),
        `session termination argument is forbidden`,
      );
    }
  }
}

function driverPrefix(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `. ${psQuote(libraryPath)}`,
  ].join("\n");
}

function mockPrefix(): string {
  return `
$global:__fs=@{}
$global:__pathOverrides=@{}
$global:__calls=New-Object System.Collections.ArrayList
$global:__sleeps=New-Object System.Collections.ArrayList
$global:__identifiers=New-Object System.Collections.Queue
$global:__secret='s3cr3t-Backup-Test-Value-123'
$global:__dumpText='PGDMP synthetic backup payload with no credentials'
$global:__repo='C:\\__mm_backup_memory__\\repo'
$global:__runtime=Join-Path $global:__repo '.runtime'
$global:__pg=Join-Path $global:__runtime 'pg'
$global:__backups=Join-Path $global:__runtime 'backups'
$global:__backupsExists=$true
$global:__directoriesCreated=0
$global:__removeFailures=0
$global:__dbTargets=@{}
$global:__createFails=$false
$global:__dropFails=0
$global:__dropAlwaysFails=$false
$global:__restoreFails=$false
$global:__restoreMutate=$false
$global:__dumpFails=$false
$global:__dumpTimeout=$false
$global:__queryFails=$false
$global:__activeSessions=0
$global:__targetTables=0
$global:__databaseBytes=[int64]1048576
$global:__tableNames=('migrations'+[char]10+'items')
$global:__identityOverride=@{}
$global:__targetIdentityOverride=@{}
$global:__targetQueryFails=$false
$global:__now=[DateTime]::Parse('2026-12-19T12:00:00Z').ToUniversalTime()
$global:__defaultIdentifier='0123456789abcdef0123456789abcdef'
$global:__restoredBytes=$null
$global:__restoredArgs=$null

function New-MockDriveState {
    return [pscustomobject]@{
        Root='C:\\'
        Volume=[pscustomobject]@{ DriveLetter='C'; DriveType='Fixed'; FileSystem='NTFS'; HealthStatus='Healthy'; UniqueId='volume-synthetic'; Size=[int64]100000000000; SizeRemaining=[int64]90000000000 }
        Disk=[pscustomobject]@{ BusType='NVMe'; MediaType='SSD'; SerialNumber='disk-synthetic'; HealthStatus='Healthy' }
    }
}
$global:__driveState=New-MockDriveState

function Find-MockFileKey {
    param([string]$Path)
    foreach($key in @($global:__fs.Keys)){
        if([string]::Equals([string]$key,[string]$Path,[StringComparison]::OrdinalIgnoreCase)){return [string]$key}
    }
    return $null
}
function Find-MockPathOverride {
    param([string]$Path)
    foreach($key in @($global:__pathOverrides.Keys)){
        if([string]::Equals([string]$key,[string]$Path,[StringComparison]::OrdinalIgnoreCase)){return [string]$key}
    }
    return $null
}
function Set-MockBytes {
    param([string]$Path,[byte[]]$Bytes)
    $ms=New-Object System.IO.MemoryStream
    $ms.Write($Bytes,0,$Bytes.Length)
    $ms.Position=0
    $existing=Find-MockFileKey $Path
    if($null -ne $existing){[void]$global:__fs.Remove($existing)}
    $global:__fs[$Path]=$ms
}
function Set-MockFile {
    param([string]$Path,[string]$Text)
    $bytes=(New-Object System.Text.UTF8Encoding -ArgumentList @($false)).GetBytes($Text)
    Set-MockBytes -Path $Path -Bytes $bytes
}
function Get-MockBytes {
    param([string]$Path)
    $key=Find-MockFileKey $Path
    if($null -eq $key){return $null}
    return $global:__fs[$key].ToArray()
}
function Get-MockText {
    param([string]$Path)
    $bytes=Get-MockBytes -Path $Path
    if($null -eq $bytes){return $null}
    return [Text.Encoding]::UTF8.GetString($bytes)
}
function Reset-MockEnvironment {
    $global:__fs.Clear()
    $global:__pathOverrides.Clear()
    $global:__calls.Clear()
    $global:__sleeps.Clear()
    $global:__identifiers.Clear()
    $global:__dbTargets.Clear()
    $global:__backupsExists=$true
    $global:__directoriesCreated=0
    $global:__removeFailures=0
    $global:__createFails=$false
    $global:__dropFails=0
    $global:__dropAlwaysFails=$false
    $global:__restoreFails=$false
    $global:__restoreMutate=$false
    $global:__dumpFails=$false
    $global:__dumpTimeout=$false
    $global:__queryFails=$false
    $global:__activeSessions=0
    $global:__targetTables=0
    $global:__databaseBytes=[int64]1048576
    $global:__tableNames=('migrations'+[char]10+'items')
    $global:__identityOverride=@{}
    $global:__targetIdentityOverride=@{}
    $global:__targetQueryFails=$false
    $global:__driveState=New-MockDriveState
    $global:__restoredBytes=$null
    $global:__restoredArgs=$null
}

function Get-RecoveryCanonicalPath {
    param([Parameter(Mandatory=$true)][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){throw 'Path is required'}
    $full=[IO.Path]::GetFullPath($Path)
    $root=[IO.Path]::GetPathRoot($full)
    if($full.Length -gt $root.Length){$full=$full.TrimEnd([char[]]@('\\','/'))}
    return $full
}
function Get-BackupUtcNow { return $global:__now }
function New-BackupIdentifier {
    if($global:__identifiers.Count -gt 0){return [string]$global:__identifiers.Dequeue()}
    return [string]$global:__defaultIdentifier
}
function Invoke-BackupSleep {
    param([int]$Milliseconds)
    [void]$global:__sleeps.Add($Milliseconds)
}
function Test-BackupFileExists {
    param([Parameter(Mandatory=$true)][string]$Path)
    return ($null -ne (Find-MockFileKey $Path))
}
function Open-BackupExclusiveFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    if($null -ne (Find-MockFileKey $Path)){throw 'Synthetic path already exists'}
    $ms=New-Object System.IO.MemoryStream
    $global:__fs[$Path]=$ms
    return $ms
}
function Open-BackupReadFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    $key=Find-MockFileKey $Path
    if($null -eq $key){throw 'Synthetic file not found'}
    $bytes=$global:__fs[$key].ToArray()
    $copy=New-Object System.IO.MemoryStream
    $copy.Write($bytes,0,$bytes.Length)
    $copy.Position=0
    return $copy
}
function Remove-BackupFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    if($global:__removeFailures -gt 0){
        $global:__removeFailures--
        throw 'Synthetic remove failure'
    }
    $key=Find-MockFileKey $Path
    if($null -ne $key){[void]$global:__fs.Remove($key)}
}
function New-BackupDirectory {
    param([Parameter(Mandatory=$true)][string]$Path)
    $global:__directoriesCreated++
    if([string]::Equals([string]$Path,$global:__backups,[StringComparison]::OrdinalIgnoreCase)){$global:__backupsExists=$true}
}
function Get-BackupPathItem {
    param([Parameter(Mandatory=$true)][string]$Path)
    $key=Find-MockPathOverride ([string]$Path)
    if($null -ne $key){return $global:__pathOverrides[$key]}
    $normalized=([string]$Path).Replace('/','\\')
    if([string]::Equals($normalized,$global:__repo,[StringComparison]::OrdinalIgnoreCase)){return [pscustomobject]@{Exists=$true;FullName=$global:__repo;Container=$true;LinkType=$null;Reparse=$false}}
    if([string]::Equals($normalized,$global:__runtime,[StringComparison]::OrdinalIgnoreCase)){return [pscustomobject]@{Exists=$true;FullName=$global:__runtime;Container=$true;LinkType=$null;Reparse=$false}}
    if([string]::Equals($normalized,$global:__pg,[StringComparison]::OrdinalIgnoreCase)){return [pscustomobject]@{Exists=$true;FullName=$global:__pg;Container=$true;LinkType=$null;Reparse=$false}}
    if([string]::Equals($normalized,$global:__backups,[StringComparison]::OrdinalIgnoreCase)){
        if($global:__backupsExists){return [pscustomobject]@{Exists=$true;FullName=$global:__backups;Container=$true;LinkType=$null;Reparse=$false}}
        return [pscustomobject]@{Exists=$false;FullName=$null;Container=$false;LinkType=$null;Reparse=$false}
    }
    $fileKey=Find-MockFileKey $normalized
    if($null -ne $fileKey){return [pscustomobject]@{Exists=$true;FullName=$fileKey;Container=$false;LinkType=$null;Reparse=$false}}
    return [pscustomobject]@{Exists=$false;FullName=$null;Container=$false;LinkType=$null;Reparse=$false}
}
function Get-BackupDriveState {
    param([Parameter(Mandatory=$true)][string]$Path)
    return $global:__driveState
}
function New-MockResult {
    param([int]$ExitCode=0,[bool]$TimedOut=$false,[string]$StdOut='',[string]$StdErr='')
    return [pscustomobject]@{ExitCode=$ExitCode;TimedOut=$TimedOut;StdOut=$StdOut;StdErr=$StdErr}
}
function Invoke-BackupTool {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Tool,
        [Parameter(Mandatory=$true)][string[]]$Arguments,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000,
        [AllowNull()][System.IO.Stream]$InputStream=$null,
        [AllowNull()][System.IO.Stream]$OutputStream=$null
    )
    $database=$null
    $sql=$null
    for($index=0;$index -lt $Arguments.Length;$index++){
        if($Arguments[$index] -eq '-d' -and ($index+1) -lt $Arguments.Length){$database=[string]$Arguments[$index+1]}
        if($Arguments[$index] -eq '-c' -and ($index+1) -lt $Arguments.Length){$sql=[string]$Arguments[$index+1]}
    }
    $entry=[pscustomobject]@{Tool=$Tool;Arguments=@($Arguments);Database=$database;Sql=$sql;PasswordSupplied=($Password -ceq $global:__secret);OutputBytes=0;InputBytes=0}
    [void]$global:__calls.Add($entry)
    if($Tool -eq 'pg_dump'){
        if($global:__dumpTimeout){return New-MockResult -ExitCode -1 -TimedOut $true}
        if($global:__dumpFails){
            return New-MockResult -ExitCode 1 -StdErr ('pg_dump failed PGPASSWORD='+$global:__secret+' postgresql://manager:'+$global:__secret+'@127.0.0.1:15432/postgres')
        }
        $bytes=[Text.Encoding]::UTF8.GetBytes([string]$global:__dumpText)
        $OutputStream.Write($bytes,0,$bytes.Length)
        $OutputStream.Flush()
        $entry.OutputBytes=$bytes.Length
        return New-MockResult
    }
    if($Tool -eq 'pg_restore'){
        $memory=New-Object System.IO.MemoryStream
        if($null -ne $InputStream){
            $InputStream.Position=0
            $InputStream.CopyTo($memory)
        }
        $global:__restoredBytes=$memory.ToArray()
        $global:__restoredArgs=@($Arguments)
        $entry.InputBytes=$memory.Length
        if($global:__restoreFails){
            return New-MockResult -ExitCode 1 -StdErr ('pg_restore failed password: '+$global:__secret+' postgresql://manager:'+$global:__secret+'@127.0.0.1/postgres')
        }
        return New-MockResult
    }
    if($Tool -eq 'psql'){
        if($global:__queryFails){
            return New-MockResult -ExitCode 1 -StdErr ('query failed PGPASSWORD='+$global:__secret+' postgresql://manager:'+$global:__secret+'@127.0.0.1:15432/postgres')
        }
        if($global:__targetQueryFails -and $database -like 'mm_restore_verify_*'){
            return New-MockResult -ExitCode 1 -StdErr ('target query failed PGPASSWORD='+$global:__secret)
        }
        if($sql -match 'CREATE DATABASE "([^"]+)" TEMPLATE template0'){
            $name=$Matches[1]
            if($global:__createFails){
                return New-MockResult -ExitCode 1 -StdErr ('create failed PGPASSWORD='+$global:__secret)
            }
            $global:__dbTargets[$name]=$true
            return New-MockResult
        }
        if($sql -match 'DROP DATABASE'){
            if($sql -cnotmatch '^DROP DATABASE IF EXISTS "([^"]+)"$'){
                return New-MockResult -ExitCode 1 -StdErr 'unsupported drop statement synthetic'
            }
            $name=$Matches[1]
            if($global:__dropAlwaysFails){return New-MockResult -ExitCode 1 -StdErr 'drop failed synthetic'}
            if($global:__dropFails -gt 0){
                $global:__dropFails--
                return New-MockResult -ExitCode 1 -StdErr 'drop failed synthetic'
            }
            [void]$global:__dbTargets.Remove($name)
            return New-MockResult
        }
        if($sql -match "FROM pg_database WHERE datname = '([^']+)'"){
            $name=$Matches[1]
            if($global:__dbTargets.ContainsKey($name)){return New-MockResult -StdOut '1'}
            return New-MockResult -StdOut '0'
        }
        if($sql -match 'pg_database_size'){
            return New-MockResult -StdOut ([string]$global:__databaseBytes)
        }
        if($sql -match 'inet_server_addr'){
            $actualDatabase=$database
            $actualUser='manager'
            $actualHost='127.0.0.1'
            $actualPort='15432'
            $actualData=$global:__pg
            $actualRecovery='false'
            if($global:__identityOverride.ContainsKey('database')){$actualDatabase=[string]$global:__identityOverride['database']}
            if($global:__identityOverride.ContainsKey('user')){$actualUser=[string]$global:__identityOverride['user']}
            if($global:__identityOverride.ContainsKey('host')){$actualHost=[string]$global:__identityOverride['host']}
            if($global:__identityOverride.ContainsKey('port')){$actualPort=[string]$global:__identityOverride['port']}
            if($global:__identityOverride.ContainsKey('data')){$actualData=[string]$global:__identityOverride['data']}
            if($global:__identityOverride.ContainsKey('recovery')){$actualRecovery=[string]$global:__identityOverride['recovery']}
            if($database -like 'mm_restore_verify_*' -and $global:__targetIdentityOverride.ContainsKey('database')){$actualDatabase=[string]$global:__targetIdentityOverride['database']}
            return New-MockResult -StdOut ($actualDatabase+'|'+$actualUser+'|'+$actualHost+'|'+$actualPort+'|'+$actualData+'|'+$actualRecovery)
        }
        if($sql -match 'FROM pg_stat_activity WHERE datname = current_database'){
            return New-MockResult -StdOut ([string]$global:__activeSessions)
        }
        if($sql -match "SELECT count\\(\\*\\)::text FROM pg_tables WHERE schemaname = 'public'"){
            return New-MockResult -StdOut ([string]$global:__targetTables)
        }
        if($sql -match 'SELECT tablename FROM pg_tables'){
            return New-MockResult -StdOut ([string]$global:__tableNames)
        }
        if($sql -match 'FROM public\\."migrations" AS t'){
            return New-MockResult -StdOut '2|11111111111111111111111111111111'
        }
        if($sql -match 'FROM public\\."items" AS t'){
            if($database -like 'mm_restore_verify_*' -and $global:__restoreMutate){
                return New-MockResult -StdOut '1|22222222222222222222222222222222'
            }
            return New-MockResult -StdOut '1|33333333333333333333333333333333'
        }
        return New-MockResult -StdOut ''
    }
    return New-MockResult -ExitCode 1 -StdErr 'unexpected tool'
}
`;
}

test("pure helpers redact credentials, reject overrides and fingerprint deterministic targets", () => {
  const result = runDriver<{
    redacted: string;
    envAccepted: string;
    overrides: Record<string, string>;
    missing: string;
    conflict: string;
    targetValid: boolean;
    targetInvalid: string[];
    arg: string;
    fingerprintAlone: string;
    fingerprintSorted: string;
    fingerprintChanged: boolean;
  }>(`
$result=[ordered]@{}
$secret='s3cr3t-Backup-Test-Value-123'
$result.redacted=ConvertTo-BackupRedactedText -Text ('PGPASSWORD='+$secret+' postgresql://manager:'+$secret+'@127.0.0.1:15432/postgres password: '+$secret+' password authentication failed') -Secrets @($secret)
$result.envAccepted=Get-BackupConnectionCredential -Environment @{PGPASSWORD=$secret;PATH='C:\\Windows';USERNAME='operator'}
$result.overrides=@{}
foreach($name in @('PGHOST','PGPORT','PGDATABASE','PGUSER','PGSERVICE','PGOPTIONS','PGSSLMODE','PGPASSFILE','PGHOSTADDR','PGCHANNELBINDING')){
    $environment=@{PGPASSWORD=$secret}
    $environment[$name]='override-value-should-not-leak'
    try{ $null=Get-BackupConnectionCredential -Environment $environment; $result.overrides[$name]='ACCEPTED' }catch{ $result.overrides[$name]=[string]$_.Exception.Message }
}
try{ $null=Get-BackupConnectionCredential -Environment @{}; $result.missing='ACCEPTED' }catch{ $result.missing=[string]$_.Exception.Message }
try{ $null=Get-BackupConnectionCredential -Environment @{PGPASSWORD=$secret} -FallbackPassword 'different-secret-value'; $result.conflict='ACCEPTED' }catch{ $result.conflict=[string]$_.Exception.Message }
$result.targetValid=(Test-BackupRestoreTargetName -TargetDatabase ('mm_restore_verify_'+('a'*32))) -and ((New-BackupRestoreTargetName) -cmatch '^mm_restore_verify_[a-f0-9]{32}$')
$result.targetInvalid=@()
$badTargets=@('postgres','template1','template0','mm_restore_verify_short',('mm_restore_verify_'+('A'*32)),('mm_restore_verify_'+('g'*32)))
foreach($candidate in $badTargets){
    try{ Assert-BackupRestoreTargetName -TargetDatabase $candidate; $result.targetInvalid+='ACCEPTED' }catch{ $result.targetInvalid+=[string]$_.Exception.Message }
}
$result.arg=ConvertTo-BackupWindowsArgument 'a b"c\\d'
$tables=@(
    [pscustomobject][ordered]@{name='items';rows=1;digest='33333333333333333333333333333333'},
    [pscustomobject][ordered]@{name='migrations';rows=2;digest='11111111111111111111111111111111'}
)
$result.fingerprintAlone=Get-BackupInventoryFingerprint -Tables @($tables[0],$tables[1])
$sorted=Sort-BackupStringsOrdinal -Values @('items','migrations')
$result.fingerprintSorted=Get-BackupInventoryFingerprint -Tables @(
    ($tables | Where-Object { $_.name -ceq $sorted[0] }),
    ($tables | Where-Object { $_.name -ceq $sorted[1] })
)
$result.fingerprintChanged=($result.fingerprintAlone -cne (Get-BackupInventoryFingerprint -Tables @($tables[0], [pscustomobject][ordered]@{name='migrations';rows=3;digest='11111111111111111111111111111111'})))
$global:__fs.Clear()
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $result -Compress -Depth 8))
`);
  assert.ok(!result.redacted.includes("s3cr3t-Backup-Test-Value-123"));
  assert.ok(result.redacted.includes("PGPASSWORD=<redacted>"));
  assert.ok(result.redacted.includes("postgresql://manager:<redacted>@"));
  assert.equal(result.envAccepted, "s3cr3t-Backup-Test-Value-123");
  for (const [name, message] of Object.entries(result.overrides)) {
    assert.equal(message, `Connection override rejected: ${name}`, name);
    assert.ok(!message.includes("override-value-should-not-leak"));
  }
  assert.equal(result.missing, "Missing database credential");
  assert.equal(result.conflict, "Database credential conflict");
  assert.equal(result.targetValid, true);
  for (const message of result.targetInvalid) assert.equal(message, "Invalid restore target name");
  assert.equal(result.targetInvalid.length, 6);
  assert.equal(result.arg, '"a b\\"c\\d"');
  assert.equal(result.fingerprintAlone, result.fingerprintSorted);
  assert.equal(result.fingerprintChanged, true);
});

test("backup success writes exclusive dump and manifest with identity and inventory", () => {
  const result = runDriver<{
    error: string | null;
    summary: {
      Action: string;
      DumpPath: string;
      ManifestPath: string;
      DumpBytes: number;
      DumpSha256: string;
      InventoryFingerprint: string;
      Tables: Array<{ name: string; rows: number }>;
    } | null;
    manifestText: string | null;
    dumpText: string | null;
    fileCount: number;
    calls: Array<{
      Tool: string;
      Database: string | null;
      Sql: string | null;
      Arguments: string[];
      PasswordSupplied: boolean;
      OutputBytes: number;
      InputBytes: number;
    }>;
  }>(`
$errorMessage=$null
$summary=$null
try{
    $summary=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
}catch{
    $errorMessage=[string]$_.Exception.Message
}
$manifestText=$null
$dumpText=$null
if($null -ne $summary){
    $manifestText=Get-MockText -Path $summary.ManifestPath
    $dumpText=Get-MockText -Path $summary.DumpPath
}
$out=[ordered]@{
    error=$errorMessage
    summary=$summary
    manifestText=$manifestText
    dumpText=$dumpText
    fileCount=$global:__fs.Count
    calls=@($global:__calls | ForEach-Object { [pscustomobject]@{Tool=$_.Tool;Database=$_.Database;Sql=$_.Sql;Arguments=@($_.Arguments);PasswordSupplied=$_.PasswordSupplied;OutputBytes=$_.OutputBytes;InputBytes=$_.InputBytes} })
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 10))
`);
  assert.equal(result.error, null);
  assert.ok(result.summary);
  assert.ok(!JSON.stringify(result.summary).includes("s3cr3t-Backup-Test-Value-123"));
  assert.equal(result.summary.Action, "Backup");
  assert.equal(
    result.summary.DumpBytes,
    Buffer.byteLength("PGDMP synthetic backup payload with no credentials"),
  );
  assert.match(
    result.summary.DumpPath,
    /media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef\.dump$/,
  );
  assert.match(
    result.summary.ManifestPath,
    /media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef\.manifest\.json$/,
  );
  assert.equal(result.fileCount, 2);
  assert.equal(result.dumpText, "PGDMP synthetic backup payload with no credentials");
  assert.ok(result.manifestText);
  assert.ok(!result.manifestText.includes("s3cr3t-Backup-Test-Value-123"));
  const manifest = JSON.parse(result.manifestText) as {
    schema: string;
    format: string;
    dumpFile: string;
    dumpBytes: number;
    dumpSha256: string;
    databaseBytes: number;
    source: { host: string; port: number; user: string; database: string; dataDirectory: string };
    inventory: { tables: Array<{ name: string; rows: number; digest: string }>; fingerprint: string };
  };
  assert.equal(manifest.schema, "media-manager-backup-v1");
  assert.equal(manifest.format, "pg_dump-custom");
  assert.equal(
    manifest.dumpFile,
    "media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef.dump",
  );
  assert.equal(manifest.dumpBytes, result.summary.DumpBytes);
  assert.equal(
    manifest.dumpSha256,
    createHash("sha256")
      .update("PGDMP synthetic backup payload with no credentials", "utf8")
      .digest("hex"),
  );
  assert.equal(manifest.databaseBytes, 1048576);
  assert.deepEqual(manifest.source, {
    host: "127.0.0.1",
    port: 15432,
    user: "manager",
    database: "postgres",
    dataDirectory: "C:\\__mm_backup_memory__\\repo\\.runtime\\pg",
  });
  assert.deepEqual(
    manifest.inventory.tables.map((table) => ({
      name: table.name,
      rows: table.rows,
      digest: table.digest,
    })),
    [
      { name: "items", rows: 1, digest: "33333333333333333333333333333333" },
      { name: "migrations", rows: 2, digest: "11111111111111111111111111111111" },
    ],
  );
  assert.equal(manifest.inventory.fingerprint, result.summary.InventoryFingerprint);
  const dumpCall = result.calls.find((call) => call.Tool === "pg_dump");
  assert.ok(dumpCall);
  assert.equal(dumpCall.PasswordSupplied, true);
  assert.equal(dumpCall.OutputBytes, result.summary.DumpBytes);
  for (const expected of ["-Fc", "-w", "--no-owner", "--no-privileges", "--lock-wait-timeout=15000"]) {
    assert.ok(dumpCall.Arguments.includes(expected), expected);
  }
  assert.ok(dumpCall.Arguments.includes("127.0.0.1"));
  assert.ok(dumpCall.Arguments.includes("15432"));
  assert.ok(dumpCall.Arguments.includes("manager"));
  assert.ok(dumpCall.Arguments.includes("postgres"));
  assert.ok(!dumpCall.Arguments.some((argument) => argument.includes("s3cr3t-Backup-Test-Value-123")));
  assert.ok(!dumpCall.Arguments.some((argument) => argument.includes("postgresql://")));
  assert.ok(result.calls.every((call) => call.PasswordSupplied));
  const identityCall = result.calls.find((call) => call.Sql?.includes("inet_server_addr"));
  assert.ok(identityCall);
  assert.ok(identityCall.Arguments.includes("-X"));
  assert.ok(identityCall.Arguments.includes("-w"));
  assert.ok(identityCall.Arguments.includes("ON_ERROR_STOP=1"));
});

test("backup refuses overwrite and uses unique exclusive paths", () => {
  const result = runDriver<{
    first: string | null;
    collision: string | null;
    second: string | null;
    firstDumpUnchanged: boolean;
    firstManifestUnchanged: boolean;
    fileCount: number;
    dumpCalls: number;
    files: string[];
  }>(`
$first=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
$firstDump=Get-MockText -Path $first.DumpPath
$firstManifest=Get-MockText -Path $first.ManifestPath
$collision=$null
try{ $null=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret} }catch{ $collision=[string]$_.Exception.Message }
[void]$global:__identifiers.Enqueue('fedcba9876543210fedcba9876543210')
$second=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
$out=[ordered]@{
    first=$first.DumpPath
    collision=$collision
    second=$second.DumpPath
    firstDumpUnchanged=($firstDump -ceq (Get-MockText -Path $first.DumpPath))
    firstManifestUnchanged=($firstManifest -ceq (Get-MockText -Path $first.ManifestPath))
    fileCount=$global:__fs.Count
    dumpCalls=@($global:__calls | Where-Object { $_.Tool -eq 'pg_dump' }).Count
    files=@($global:__fs.Keys | Sort-Object)
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 8))
`);
  assert.ok(result.first);
  assert.ok(result.collision);
  assert.ok(result.collision.includes("refusing to overwrite"));
  assert.ok(!result.collision.includes("s3cr3t-Backup-Test-Value-123"));
  assert.ok(result.second);
  assert.notEqual(result.second, result.first);
  assert.equal(result.firstDumpUnchanged, true);
  assert.equal(result.firstManifestUnchanged, true);
  assert.equal(result.fileCount, 4);
  assert.equal(result.dumpCalls, 2);
});

test("backup preflight fails closed on volume, capacity, path and identity before writes", () => {
  const result = runDriver<{
    errors: string[];
    fileCount: number;
    dumpCalls: number;
    directoriesCreated: number;
  }>(`
$errors=New-Object System.Collections.ArrayList
function Invoke-ExpectedFailure {
    param([string]$Name,[scriptblock]$Call)
    try{ $null=& $Call; [void]$errors.Add($Name+':ACCEPTED') }catch{ [void]$errors.Add($Name+':'+[string]$_.Exception.Message) }
}
$environment=@{PGPASSWORD=$global:__secret}
$global:__driveState.Disk.BusType='USB'
Invoke-ExpectedFailure 'usb' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__driveState=New-MockDriveState
$global:__driveState.Volume.FileSystem='exFAT'
Invoke-ExpectedFailure 'filesystem' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__driveState=New-MockDriveState
$global:__driveState.Disk.MediaType='HDD'
Invoke-ExpectedFailure 'media' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__driveState=New-MockDriveState
$global:__driveState.Volume.DriveType='Removable'
Invoke-ExpectedFailure 'drive' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__driveState=New-MockDriveState
$global:__driveState.Volume.SizeRemaining=[int64]100
Invoke-ExpectedFailure 'capacity' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__driveState=New-MockDriveState
$global:__pathOverrides[$global:__runtime]=[pscustomobject]@{Exists=$true;FullName=$global:__runtime;Container=$true;LinkType='Junction';Reparse=$true}
Invoke-ExpectedFailure 'reparse' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__pathOverrides.Clear()
$global:__identityOverride['port']='15433'
Invoke-ExpectedFailure 'identity' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__identityOverride=@{}
$global:__queryFails=$true
Invoke-ExpectedFailure 'query' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__queryFails=$false
$global:__tableNames=('migrations'+[char]10+'bad-name')
Invoke-ExpectedFailure 'table' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $environment }
$global:__tableNames=('migrations'+[char]10+'items')
Invoke-ExpectedFailure 'override' { Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret;PGHOST='10.0.0.9'} }
$out=[ordered]@{
    errors=@($errors)
    fileCount=$global:__fs.Count
    dumpCalls=@($global:__calls | Where-Object { $_.Tool -eq 'pg_dump' }).Count
    directoriesCreated=$global:__directoriesCreated
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 8))
`);
  assert.equal(result.fileCount, 0);
  assert.equal(result.dumpCalls, 0);
  assert.equal(result.directoriesCreated, 0);
  assert.equal(result.errors.length, 10);
  const expected = [
    "usb:Backup disk is not internal",
    "filesystem:Backup volume is not NTFS",
    "media:Backup disk is not SSD",
    "drive:Backup volume is not fixed",
    "capacity:Insufficient backup free space",
    "reparse:Runtime directory unavailable or unsafe",
    "identity:Database identity mismatch: port",
    "query:Database query failed:",
    "table:Unsupported table name in inventory",
    "override:Connection override rejected: PGHOST",
  ];
  for (const [index, prefix] of expected.entries()) {
    assert.ok(result.errors[index]?.startsWith(prefix), `${index}: ${result.errors[index]}`);
  }
  assert.ok(!result.errors.join("\n").includes("s3cr3t-Backup-Test-Value-123"));
  assert.ok(!result.errors.join("\n").includes("override-value"));
  assert.ok(result.errors[6]?.includes("10.0.0.9") === false);
  assert.ok(result.errors[7]?.includes("<redacted>"));
});

test("dump failures, timeouts and cleanup failures redact credentials and clean partial files boundedly", () => {
  const result = runDriver<{
    dumpFail: string;
    timeoutFail: string;
    removeRetry: { error: string; fileCount: number; removedSleeps: number };
    removeAlways: { error: string; fileCount: number; sleeps: number };
    manifestExists: { error: string; fileCount: number; preserved: boolean; dumpClean: boolean };
  }>(`
function Backup-Fail {
    param([hashtable]$Environment)
    try{ $null=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment $Environment; return 'ACCEPTED' }catch{ return [string]$_.Exception.Message }
}
$environment=@{PGPASSWORD=$global:__secret}
$global:__dumpFails=$true
$dumpFail=Backup-Fail $environment
Reset-MockEnvironment
$global:__dumpTimeout=$true
$timeoutFail=Backup-Fail $environment
Reset-MockEnvironment
$global:__dumpFails=$true
$global:__removeFailures=1
$errorRetry=Backup-Fail $environment
$retry=[ordered]@{ error=$errorRetry; fileCount=$global:__fs.Count; removedSleeps=$global:__sleeps.Count }
Reset-MockEnvironment
$global:__dumpFails=$true
$global:__removeFailures=999
$errorAlways=Backup-Fail $environment
$always=[ordered]@{ error=$errorAlways; fileCount=$global:__fs.Count; sleeps=$global:__sleeps.Count }
Reset-MockEnvironment
$conflictPath='C:\\__mm_backup_memory__\\repo\\.runtime\\backups\\media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef.manifest.json'
Set-MockFile -Path $conflictPath -Text 'preexisting manifest bytes'
$errorManifest=Backup-Fail $environment
$out=[ordered]@{
    dumpFail=$dumpFail
    timeoutFail=$timeoutFail
    removeRetry=$retry
    removeAlways=$always
    manifestExists=[ordered]@{ error=$errorManifest; fileCount=$global:__fs.Count; preserved=((Get-MockText -Path $conflictPath) -ceq 'preexisting manifest bytes'); dumpClean=($null -eq (Get-MockText -Path 'C:\\__mm_backup_memory__\\repo\\.runtime\\backups\\media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef.dump')) }
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 10))
`);
  for (const message of [
    result.dumpFail,
    result.timeoutFail,
    result.removeRetry.error,
    result.removeAlways.error,
    result.manifestExists.error,
  ]) {
    assert.ok(!message.includes("s3cr3t-Backup-Test-Value-123"));
  }
  assert.ok(result.dumpFail.startsWith("Backup dump failed:"));
  assert.ok(result.dumpFail.includes("<redacted>"));
  assert.equal(result.timeoutFail, "Backup dump timed out");
  assert.equal(result.removeRetry.fileCount, 0);
  assert.equal(result.removeRetry.removedSleeps, 1);
  assert.equal(result.removeAlways.fileCount, 2);
  assert.equal(result.removeAlways.sleeps, 8);
  assert.ok(result.removeAlways.error.includes("cleanup pending for"));
  assert.ok(result.manifestExists.error.includes("refusing to overwrite"));
  assert.equal(result.manifestExists.fileCount, 1);
  assert.equal(result.manifestExists.preserved, true);
  assert.equal(result.manifestExists.dumpClean, true);
});

const targetDatabase = `mm_restore_verify_${"a".repeat(32)}`;

test("restore verification creates a fresh disposable target, verifies bytes and inventory, then drops it", () => {
  const result = runDriver<{
    error: string | null;
    verified: {
      Action: string;
      Verified: boolean;
      Cleaned: boolean;
      TargetDatabase: string;
      DumpSha256: string;
      InventoryFingerprint: string;
      Tables: Array<{ name: string; rows: number }>;
      ManifestPath: string;
    } | null;
    dumpText: string;
    restoredText: string;
    targetExists: boolean;
    calls: Array<{
      Tool: string;
      Database: string | null;
      Sql: string | null;
      Arguments: string[];
      PasswordSupplied: boolean;
      OutputBytes: number;
      InputBytes: number;
    }>;
    restoredArgs: string[];
    sleeps: number;
  }>(`
$backup=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
$global:__calls.Clear()
$global:__sleeps.Clear()
$errorMessage=$null
$verified=$null
try{
    $verified=Invoke-BackupRestoreVerification -RepositoryRoot $global:__repo -ManifestPath $backup.ManifestPath -Environment @{PGPASSWORD=$global:__secret} -TargetDatabase '${targetDatabase}'
}catch{
    $errorMessage=[string]$_.Exception.Message
}
$restoredText=$null
if($null -ne $global:__restoredBytes){$restoredText=[Text.Encoding]::UTF8.GetString($global:__restoredBytes)}
$out=[ordered]@{
    error=$errorMessage
    verified=$verified
    dumpText=(Get-MockText -Path $backup.DumpPath)
    restoredText=$restoredText
    targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}')
    calls=@($global:__calls | ForEach-Object { [pscustomobject]@{Tool=$_.Tool;Database=$_.Database;Sql=$_.Sql;Arguments=@($_.Arguments);PasswordSupplied=$_.PasswordSupplied;OutputBytes=$_.OutputBytes;InputBytes=$_.InputBytes} })
    restoredArgs=@($global:__restoredArgs)
    sleeps=@($global:__sleeps).Count
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 10))
`);
  assert.equal(result.error, null);
  assert.ok(result.verified);
  assert.ok(!JSON.stringify(result.verified).includes("s3cr3t-Backup-Test-Value-123"));
  assert.equal(result.verified.Action, "VerifyRestore");
  assert.equal(result.verified.Verified, true);
  assert.equal(result.verified.Cleaned, true);
  assert.equal(result.verified.TargetDatabase, targetDatabase);
  assert.equal(result.restoredText, result.dumpText);
  assert.equal(result.targetExists, false);
  assert.deepEqual(result.verified.Tables, [
    { name: "items", rows: 1 },
    { name: "migrations", rows: 2 },
  ]);
  const createIndex = result.calls.findIndex((call) =>
    call.Sql?.startsWith(`CREATE DATABASE "${targetDatabase}" TEMPLATE template0`),
  );
  const restoreIndex = result.calls.findIndex((call) => call.Tool === "pg_restore");
  const dropIndex = result.calls.findIndex(
    (call) => call.Sql === `DROP DATABASE IF EXISTS "${targetDatabase}"`,
  );
  assert.ok(createIndex >= 0);
  assert.ok(restoreIndex > createIndex);
  assert.ok(dropIndex > restoreIndex);
  assert.equal(
    result.calls.filter((call) => call.Sql?.includes("DROP DATABASE")).length,
    1,
  );
  assertNoForcedOrTerminatingSql(result.calls);
  const existsIndex = result.calls.findIndex((call) =>
    call.Sql?.includes(`FROM pg_database WHERE datname = '${targetDatabase}'`),
  );
  assert.ok(existsIndex >= 0);
  assert.ok(existsIndex < createIndex);
  const freshChecks = result.calls.filter(
    (call) =>
      call.Database === targetDatabase &&
      (call.Sql?.includes("pg_stat_activity") ||
        call.Sql?.includes("SELECT count(*)::text FROM pg_tables WHERE schemaname = 'public'")),
  );
  assert.equal(freshChecks.length, 2);
  for (const call of freshChecks) {
    assert.ok(result.calls.indexOf(call) < restoreIndex);
  }
  const restoreCall = result.calls[restoreIndex];
  assert.ok(restoreCall);
  assert.equal(restoreCall.Database, targetDatabase);
  assert.equal(restoreCall.PasswordSupplied, true);
  assert.ok(restoreCall.InputBytes > 0);
  for (const expected of [
    "-w",
    "--exit-on-error",
    "--single-transaction",
    "--no-owner",
    "--no-privileges",
    "127.0.0.1",
    "15432",
    "manager",
  ]) {
    assert.ok(restoreCall.Arguments.includes(expected), expected);
  }
  assert.ok(!restoreCall.Arguments.includes("s3cr3t-Backup-Test-Value-123"));
  assert.ok(!restoreCall.Arguments.some((argument) => argument.includes("postgresql://")));
  assert.ok(result.calls.filter((call) => call.Tool === "psql").every((call) => call.PasswordSupplied));
  assert.equal(result.sleeps, 0);
});

test("restore refuses pre-existing, active, malformed and failed-create targets before restoring", () => {
  const result = runDriver<{
    errors: Record<string, string>;
    targetStillPresent: boolean;
    existingPreserved: boolean;
    createTargetExists: boolean;
    existingDropCalls: number;
    invalidDropCalls: number;
    createDropCalls: number;
    noRestoreCalls: boolean;
    noCreateForInvalid: boolean;
    calls: Array<{ Sql: string | null; Arguments: string[] }>;
  }>(`
function Restore-Fail {
    param([string]$Target)
    $arguments=@{RepositoryRoot=$global:__repo;ManifestPath=$global:__manifest;Environment=@{PGPASSWORD=$global:__secret}}
    if($null -ne $Target){$arguments['TargetDatabase']=$Target}
    try{ $null=Invoke-BackupRestoreVerification @arguments; return 'ACCEPTED' }catch{ return [string]$_.Exception.Message }
}
$backup=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
$global:__manifest=$backup.ManifestPath
$global:__calls.Clear()
$global:__dbTargets['${targetDatabase}']=$true
$errors=[ordered]@{}
$allIssued=New-Object System.Collections.ArrayList
function Record-Calls {
    foreach($call in @($global:__calls)){
        [void]$allIssued.Add([pscustomobject]@{Tool=$call.Tool;Database=$call.Database;Sql=$call.Sql;Arguments=@($call.Arguments)})
    }
}
$errors.existing=Restore-Fail '${targetDatabase}'
$existingPreserved=$global:__dbTargets.ContainsKey('${targetDatabase}')
$existingDropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count
$existingCalls=@($global:__calls | ForEach-Object { $_.Tool+':'+[string]$_.Sql })
Record-Calls
$global:__dbTargets.Clear()
$global:__calls.Clear()
$errors.active=Restore-Fail 'postgres'
$errors.malformed=Restore-Fail 'mm_restore_verify_bad'
$errors.short=Restore-Fail ('mm_restore_verify_'+('a'*31))
$invalidDropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count
$invalidCalls=@($global:__calls | ForEach-Object { $_.Tool+':'+[string]$_.Sql })
Record-Calls
$global:__calls.Clear()
$global:__createFails=$true
$errors.create=Restore-Fail '${targetDatabase}'
$createTargetExists=$global:__dbTargets.ContainsKey('${targetDatabase}')
$createDropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count
$createCalls=@($global:__calls | ForEach-Object { $_.Tool+':'+[string]$_.Sql })
Record-Calls
$allCalls=@($existingCalls+$invalidCalls+$createCalls)
$out=[ordered]@{
    errors=$errors
    targetStillPresent=$global:__dbTargets.ContainsKey('${targetDatabase}')
    existingPreserved=$existingPreserved
    createTargetExists=$createTargetExists
    existingDropCalls=$existingDropCalls
    invalidDropCalls=$invalidDropCalls
    createDropCalls=$createDropCalls
    noRestoreCalls=(@($allCalls | Where-Object { $_ -like 'pg_restore:*' }).Count -eq 0)
    noCreateForInvalid=(@($invalidCalls | Where-Object { $_ -like '*CREATE DATABASE*' }).Count -eq 0 -and @($existingCalls | Where-Object { $_ -like '*CREATE DATABASE*' }).Count -eq 0)
    createAttempted=(@($createCalls | Where-Object { $_ -like '*CREATE DATABASE*' }).Count -eq 1)
    calls=@($allIssued | ForEach-Object { [pscustomobject]@{Tool=$_.Tool;Database=$_.Database;Sql=$_.Sql;Arguments=@($_.Arguments)} })
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 10))
`);
  assert.ok(result.errors.existing?.includes("already exists"));
  assert.ok(result.errors.active?.includes("Invalid restore target name"));
  assert.ok(result.errors.malformed?.includes("Invalid restore target name"));
  assert.ok(result.errors.short?.includes("Invalid restore target name"));
  assert.ok(result.errors.create?.startsWith("Restore target creation failed"));
  assert.ok(result.errors.create?.includes("<redacted>"));
  assert.ok(!Object.values(result.errors).join("\n").includes("s3cr3t-Backup-Test-Value-123"));
  assert.equal(result.noRestoreCalls, true);
  assert.equal(result.noCreateForInvalid, true);
  assert.equal(result.targetStillPresent, false);
  assert.equal(result.existingPreserved, true);
  assert.equal(result.createTargetExists, false);
  assert.equal(result.existingDropCalls, 0);
  assert.equal(result.invalidDropCalls, 0);
  assert.equal(result.createDropCalls, 0);
  assertNoForcedOrTerminatingSql(result.calls);
});

test("restore preserves created targets when post-create preflight fails or identity is unknown", () => {
  const result = runDriver<
    Record<
      "sessions" | "tables" | "identity" | "error",
      {
        error: string;
        targetExists: boolean;
        dropCalls: number;
        restoreCalls: number;
        calls: Array<{ Sql: string | null; Arguments: string[] }>;
      }
    >
  >(`
function Run-Refusal {
    $backup=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
    $global:__calls.Clear()
    $errorMessage=$null
    try{
        $null=Invoke-BackupRestoreVerification -RepositoryRoot $global:__repo -ManifestPath $backup.ManifestPath -Environment @{PGPASSWORD=$global:__secret} -TargetDatabase '${targetDatabase}'
    }catch{
        $errorMessage=[string]$_.Exception.Message
    }
    return [ordered]@{
        error=$errorMessage
        targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}')
        dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count
        restoreCalls=@($global:__calls | Where-Object { $_.Tool -eq 'pg_restore' }).Count
        calls=@($global:__calls | ForEach-Object { [pscustomobject]@{Tool=$_.Tool;Database=$_.Database;Sql=$_.Sql;Arguments=@($_.Arguments)} })
    }
}
$cases=[ordered]@{}
$global:__activeSessions=1
$cases.sessions=Run-Refusal
Reset-MockEnvironment
$global:__targetTables=1
$cases.tables=Run-Refusal
Reset-MockEnvironment
$global:__targetIdentityOverride['database']=('mm_restore_verify_'+('b'*32))
$cases.identity=Run-Refusal
Reset-MockEnvironment
$global:__targetQueryFails=$true
$cases.error=Run-Refusal
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $cases -Compress -Depth 12))
`);
  assert.ok(result.sessions.error.includes("Restore target has other sessions; refusing to restore"));
  assert.ok(result.tables.error.includes("Restore target is not empty; refusing to restore"));
  assert.ok(result.identity.error.includes("Database identity mismatch: name"));
  assert.ok(result.error.error.startsWith("Database query failed:"));
  assert.ok(result.error.error.includes("<redacted>"));
  for (const [name, refusal] of Object.entries(result)) {
    assert.ok(
      refusal.error.includes(`cleanup needed for ${targetDatabase}`),
      `${name}: ${refusal.error}`,
    );
    assert.ok(refusal.error.includes("preserved"), name);
    assert.ok(!refusal.error.includes("s3cr3t-Backup-Test-Value-123"), name);
    assert.equal(refusal.targetExists, true, name);
    assert.equal(refusal.dropCalls, 0, name);
    assert.equal(refusal.restoreCalls, 0, name);
    assertNoForcedOrTerminatingSql(refusal.calls);
  }
});

test("restore rejects tampered manifests, checksum, size and path escapes before target creation", () => {
  const result = runDriver<{
    manifestTamper: string;
    checksum: string;
    size: string;
    pathEscape: string;
    wrongLeaf: string;
    schema: string;
    createCalls: number;
    restoreCalls: number;
    dropCalls: number;
    calls: Array<{ Sql: string | null; Arguments: string[] }>;
  }>(`
function Restore-Fail {
    param([string]$ManifestPath)
    try{ $null=Invoke-BackupRestoreVerification -RepositoryRoot $global:__repo -ManifestPath $ManifestPath -Environment @{PGPASSWORD=$global:__secret} -TargetDatabase '${targetDatabase}'; return 'ACCEPTED' }catch{ return [string]$_.Exception.Message }
}
$backup=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
$manifestText=Get-MockText -Path $backup.ManifestPath
$dumpBytes=Get-MockBytes -Path $backup.DumpPath
$global:__calls.Clear()
$parseParameters=@{InputObject=$manifestText;ErrorAction='Stop'}
if((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')){$parseParameters['DateKind']='String'}
$manifest=ConvertFrom-Json @parseParameters
$manifest.inventory.tables[0].rows=999
Set-MockFile -Path $backup.ManifestPath -Text (ConvertTo-Json -InputObject $manifest -Depth 10 -Compress)
$manifestTamper=Restore-Fail $backup.ManifestPath
Set-MockFile -Path $backup.ManifestPath -Text $manifestText
$tamperedDump=[byte[]]$dumpBytes.Clone()
$tamperedDump[0]=($tamperedDump[0] -bxor 1)
Set-MockBytes -Path $backup.DumpPath -Bytes $tamperedDump
$checksum=Restore-Fail $backup.ManifestPath
Set-MockBytes -Path $backup.DumpPath -Bytes ([byte[]]$dumpBytes[0..($dumpBytes.Length-2)])
$size=Restore-Fail $backup.ManifestPath
Set-MockBytes -Path $backup.DumpPath -Bytes $dumpBytes
$pathEscape=Restore-Fail 'C:\\__mm_backup_memory__\\repo\\.runtime\\other\\media-manager-20261219T120000000Z-0123456789abcdef0123456789abcdef.manifest.json'
$wrongLeaf=Restore-Fail 'C:\\__mm_backup_memory__\\repo\\.runtime\\backups\\other.manifest.json'
$schemaManifest=ConvertFrom-Json @parseParameters
$schemaManifest.schema='other-schema'
Set-MockFile -Path $backup.ManifestPath -Text (ConvertTo-Json -InputObject $schemaManifest -Depth 10 -Compress)
$schema=Restore-Fail $backup.ManifestPath
$createCalls=@($global:__calls | Where-Object { $_.Sql -like 'CREATE DATABASE*' }).Count
$restoreCalls=@($global:__calls | Where-Object { $_.Tool -eq 'pg_restore' }).Count
$dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count
$calls=@($global:__calls | ForEach-Object { [pscustomobject]@{Sql=$_.Sql;Arguments=@($_.Arguments)} })
$out=[ordered]@{manifestTamper=$manifestTamper;checksum=$checksum;size=$size;pathEscape=$pathEscape;wrongLeaf=$wrongLeaf;schema=$schema;createCalls=$createCalls;restoreCalls=$restoreCalls;dropCalls=$dropCalls;calls=$calls}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 8))
`);
  assert.equal(result.manifestTamper, "Backup manifest inventory fingerprint mismatch");
  assert.equal(result.checksum, "Backup dump checksum mismatch");
  assert.equal(result.size, "Backup dump size mismatch");
  assert.equal(result.pathEscape, "Manifest path must be inside backup directory");
  assert.equal(result.wrongLeaf, "Invalid manifest filename");
  assert.equal(result.schema, "Unsupported backup manifest schema");
  assert.equal(result.createCalls, 0);
  assert.equal(result.restoreCalls, 0);
  assert.equal(result.dropCalls, 0);
  assertNoForcedOrTerminatingSql(result.calls);
});

test("restore failures and content mismatches fail closed, redact credentials and clean targets boundedly", () => {
  const result = runDriver<{
    restoreFail: { error: string; targetExists: boolean; dropCalls: number };
    contentMismatch: { error: string; targetExists: boolean; dropCalls: number };
    dropRetry: {
      error: string | null;
      verified: boolean | null;
      cleaned: boolean | null;
      targetExists: boolean;
      sleeps: number[];
    };
    dropAlways: { error: string; targetExists: boolean; dropCalls: number; sleeps: number[] };
    bothFail: { error: string; targetExists: boolean; dropCalls: number };
    dropSql: string[];
    calls: Array<{ Sql: string | null; Arguments: string[] }>;
  }>(`
$allIssued=New-Object System.Collections.ArrayList
function Record-Calls {
    foreach($call in @($global:__calls)){
        [void]$allIssued.Add([pscustomobject]@{Tool=$call.Tool;Database=$call.Database;Sql=$call.Sql;Arguments=@($call.Arguments)})
    }
}
function Run-RestoreCase {
    param([string]$Target)
    $backup=Invoke-BackupCreate -RepositoryRoot $global:__repo -Environment @{PGPASSWORD=$global:__secret}
    $global:__calls.Clear()
    $global:__sleeps.Clear()
    try{
        $result=Invoke-BackupRestoreVerification -RepositoryRoot $global:__repo -ManifestPath $backup.ManifestPath -Environment @{PGPASSWORD=$global:__secret} -TargetDatabase $Target
        return @{ error=$null; result=$result }
    }catch{
        return @{ error=[string]$_.Exception.Message; result=$null }
    }
}
$environment=@{PGPASSWORD=$global:__secret}
$global:__restoreFails=$true
$case=Run-RestoreCase '${targetDatabase}'
$restoreFail=[ordered]@{ error=$case.error; targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}'); dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count }
Record-Calls
Reset-MockEnvironment
$global:__restoreMutate=$true
$case=Run-RestoreCase '${targetDatabase}'
$contentMismatch=[ordered]@{ error=$case.error; targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}'); dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count }
Record-Calls
Reset-MockEnvironment
$global:__dropFails=1
$case=Run-RestoreCase '${targetDatabase}'
$retryVerified=$null
$retryCleaned=$null
if($null -ne $case.result){$retryVerified=$case.result.Verified;$retryCleaned=$case.result.Cleaned}
$dropRetry=[ordered]@{ error=$case.error; verified=$retryVerified; cleaned=$retryCleaned; targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}'); sleeps=@($global:__sleeps) }
Record-Calls
Reset-MockEnvironment
$global:__dropAlwaysFails=$true
$case=Run-RestoreCase '${targetDatabase}'
$dropAlways=[ordered]@{ error=$case.error; targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}'); dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count; sleeps=@($global:__sleeps) }
Record-Calls
Reset-MockEnvironment
$global:__restoreFails=$true
$global:__dropAlwaysFails=$true
$case=Run-RestoreCase '${targetDatabase}'
$bothFail=[ordered]@{ error=$case.error; targetExists=$global:__dbTargets.ContainsKey('${targetDatabase}'); dropCalls=@($global:__calls | Where-Object { $_.Sql -like 'DROP DATABASE*' }).Count }
Record-Calls
$dropSql=@($allIssued | Where-Object { $_.Sql -like 'DROP DATABASE*' } | ForEach-Object { $_.Sql } | Sort-Object -Unique)
$calls=@($allIssued | ForEach-Object { [pscustomobject]@{Tool=$_.Tool;Database=$_.Database;Sql=$_.Sql;Arguments=@($_.Arguments)} })
$out=[ordered]@{
    restoreFail=$restoreFail
    contentMismatch=$contentMismatch
    dropRetry=$dropRetry
    dropAlways=$dropAlways
    bothFail=$bothFail
    dropSql=$dropSql
    calls=$calls
}
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 10))
`);
  for (const message of [
    result.restoreFail.error,
    result.contentMismatch.error,
    result.dropAlways.error,
    result.bothFail.error,
  ]) {
    assert.ok(!message.includes("s3cr3t-Backup-Test-Value-123"));
  }
  assert.ok(result.restoreFail.error.startsWith("Restore failed:"));
  assert.ok(result.restoreFail.error.includes("<redacted>"));
  assert.equal(result.restoreFail.targetExists, false);
  assert.equal(result.restoreFail.dropCalls, 1);
  assert.ok(result.contentMismatch.error.includes("Restored content verification failed"));
  assert.ok(result.contentMismatch.error.includes("content digest differs for items"));
  assert.ok(!result.contentMismatch.error.includes("33333333333333333333333333333333"));
  assert.equal(result.contentMismatch.targetExists, false);
  assert.equal(result.contentMismatch.dropCalls, 1);
  assert.equal(result.dropRetry.error, null);
  assert.equal(result.dropRetry.verified, true);
  assert.equal(result.dropRetry.cleaned, true);
  assert.equal(result.dropRetry.targetExists, false);
  assert.deepEqual(result.dropRetry.sleeps, [200]);
  assert.ok(
    result.dropAlways.error.includes(
      `Restore verified but cleanup needed for ${targetDatabase}`,
    ),
  );
  assert.equal(result.dropAlways.targetExists, true);
  assert.equal(result.dropAlways.dropCalls, 5);
  assert.deepEqual(result.dropAlways.sleeps, [200, 200, 200, 200]);
  assert.ok(result.bothFail.error.includes("Restore failed:"));
  assert.ok(result.bothFail.error.includes(`cleanup needed for ${targetDatabase}`));
  assert.ok(result.bothFail.error.includes("bounded cleanup attempts exhausted"));
  assert.equal(result.bothFail.targetExists, true);
  assert.equal(result.bothFail.dropCalls, 5);
  assert.deepEqual(result.dropSql, [`DROP DATABASE IF EXISTS "${targetDatabase}"`]);
  assertNoForcedOrTerminatingSql(result.calls);
});

test("backup and CLI scripts parse cleanly under the selected PowerShell", () => {
  const script = `${driverPrefix()}
$errors=@()
foreach($path in @(${psQuote(libraryPath)},${psQuote(cliPath)})){
    $tokens=$null
    $parseErrors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$parseErrors)
    foreach($item in @($parseErrors)){ $errors+=([IO.Path]::GetFileName($path)+': '+$item.Message) }
}
$out=[ordered]@{ errors=@($errors); libraryExists=(Test-Path -LiteralPath ${psQuote(libraryPath)} -PathType Leaf); cliExists=(Test-Path -LiteralPath ${psQuote(cliPath)} -PathType Leaf) }
Write-Output ('RESULT:'+(ConvertTo-Json -InputObject $out -Compress -Depth 5))
`;
  const output = JSON.parse(runPowerShell(script)) as {
    errors: string[];
    libraryExists: boolean;
    cliExists: boolean;
  };
  assert.deepEqual(output.errors, []);
  assert.equal(output.libraryExists, true);
  assert.equal(output.cliExists, true);
});

test("backups resolve shared snapshot runtime and snapshot PostgreSQL data directories without weakening link checks", () => {
  const base = mkdtempSync(join(tmpdir(), "mm-backup-links-"));
  const live = join(base, "live with spaces");
  const snapshot = join(live, ".data", "deploy-838f032");
  const wrongSnapshot = join(live, ".data", "deploy-wrong");
  const otherRuntime = join(base, "other runtime");
  const junctions: string[] = [];
  const addJunction = (target: string, link: string): void => {
    symlinkSync(target, link, "junction");
    junctions.push(link);
  };
  try {
    mkdirSync(join(live, ".runtime", "pg"), { recursive: true });
    mkdirSync(join(live, ".runtime", "backups"), { recursive: true });
    mkdirSync(join(otherRuntime, "pg"), { recursive: true });
    mkdirSync(join(otherRuntime, "backups"), { recursive: true });
    mkdirSync(snapshot, { recursive: true });
    mkdirSync(wrongSnapshot, { recursive: true });
    addJunction(join(live, ".runtime"), join(snapshot, ".runtime"));
    addJunction(otherRuntime, join(wrongSnapshot, ".runtime"));
    const realLive = realpathSync.native(live);
    const expectedBackups = join(realLive, ".runtime", "backups");
    const script = `${driverPrefix()}
$live=${psQuote(live)}
$snapshot=${psQuote(snapshot)}
$wrongSnapshot=${psQuote(wrongSnapshot)}
$otherRuntime=${psQuote(otherRuntime)}
$realLive=(Get-RecoveryCanonicalPath -Path $live)
$expectedBackups=Join-Path (Join-Path $realLive '.runtime') 'backups'
function Get-BackupDriveState {
    param([Parameter(Mandatory=$true)][string]$Path)
    $root=[IO.Path]::GetPathRoot($Path)
    return [pscustomobject]@{
        Root=$root
        Volume=[pscustomobject]@{ DriveLetter=$root.TrimEnd('\\').TrimEnd(':'); DriveType='Fixed'; FileSystem='NTFS'; HealthStatus='Healthy'; UniqueId='volume-synthetic'; Size=[int64]100000000000; SizeRemaining=[int64]90000000000 }
        Disk=[pscustomobject]@{ BusType='NVMe'; MediaType='SSD'; SerialNumber='disk-synthetic'; HealthStatus='Healthy' }
    }
}
$global:__actualData=Join-Path (Join-Path $realLive '.runtime') 'pg'
function Invoke-BackupTool {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Tool,
        [Parameter(Mandatory=$true)][string[]]$Arguments,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000,
        [AllowNull()][System.IO.Stream]$InputStream=$null,
        [AllowNull()][System.IO.Stream]$OutputStream=$null
    )
    if($Tool -eq 'psql'){
        $sql=''
        for($index=0;$index -lt $Arguments.Length;$index++){
            if($Arguments[$index] -eq '-c' -and ($index+1) -lt $Arguments.Length){$sql=[string]$Arguments[$index+1]}
        }
        if($sql -match 'inet_server_addr'){return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut=('postgres|manager|127.0.0.1|15432|'+$global:__actualData+'|false');StdErr=''} }
        if($sql -match 'pg_database_size'){return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut='1048576';StdErr=''} }
        if($sql -match 'SELECT tablename FROM pg_tables'){return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut=('migrations'+[char]10+'items');StdErr=''} }
        if($sql -match 'migrations" AS t'){return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut='2|11111111111111111111111111111111';StdErr=''} }
        if($sql -match 'items" AS t'){return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut='1|33333333333333333333333333333333';StdErr=''} }
        return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut='';StdErr=''}
    }
    if($Tool -eq 'pg_dump'){
        $bytes=[Text.Encoding]::UTF8.GetBytes('PGDMP synthetic backup payload')
        $OutputStream.Write($bytes,0,$bytes.Length)
        $OutputStream.Flush()
        return [pscustomobject]@{ExitCode=0;TimedOut=$false;StdOut='';StdErr=''}
    }
    return [pscustomobject]@{ExitCode=1;TimedOut=$false;StdOut='';StdErr='unexpected tool'}
}
$out=[ordered]@{}
$destSnapshot=Assert-BackupDestination -RepositoryRoot $snapshot
$out.snapshotBackupRoot=[string]$destSnapshot.BackupRoot
$out.expectedBackups=$expectedBackups
$destLive=Assert-BackupDestination -RepositoryRoot $live
$out.liveBackupRoot=[string]$destLive.BackupRoot
$global:__actualData=Join-Path $snapshot '.runtime\\pg'
$out.identityOldSnapshotData=$null
try{ $id=Assert-BackupServerIdentity -RepositoryRoot $live -Database 'postgres' -Password 'x'; $out.identityOldSnapshotData=[string]$id.DataDirectory }catch{ $out.identityOldSnapshotData='ERR:'+[string]$_.Exception.Message }
$out.identitySnapshot=$null
try{ $id=Assert-BackupServerIdentity -RepositoryRoot $snapshot -Database 'postgres' -Password 'x'; $out.identitySnapshot=[string]$id.DataDirectory }catch{ $out.identitySnapshot='ERR:'+[string]$_.Exception.Message }
$global:__actualData=Join-Path $otherRuntime 'pg'
$out.identityWrongData=$null
try{ $null=Assert-BackupServerIdentity -RepositoryRoot $live -Database 'postgres' -Password 'x'; $out.identityWrongData='ACCEPTED' }catch{ $out.identityWrongData=[string]$_.Exception.Message }
$global:__actualData=Join-Path $otherRuntime 'missing-pg'
$out.identityMissingData=$null
try{ $null=Assert-BackupServerIdentity -RepositoryRoot $live -Database 'postgres' -Password 'x'; $out.identityMissingData='ACCEPTED' }catch{ $out.identityMissingData=[string]$_.Exception.Message }
$out.wrongJunction=$null
try{ $null=Assert-BackupDestination -RepositoryRoot $wrongSnapshot; $out.wrongJunction='ACCEPTED' }catch{ $out.wrongJunction=[string]$_.Exception.Message }
$global:__actualData=Join-Path $snapshot '.runtime\\pg'
$summary=$null
$createError=$null
try{ $summary=Invoke-BackupCreate -RepositoryRoot $snapshot -Environment @{PGPASSWORD='x'} }catch{ $createError=[string]$_.Exception.Message }
$out.createError=$createError
$out.dumpPath=if($null -ne $summary){[string]$summary.DumpPath}else{$null}
$out.manifestPath=if($null -ne $summary){[string]$summary.ManifestPath}else{$null}
$out.realBackupFiles=if($null -ne $summary){@(Get-ChildItem -LiteralPath $expectedBackups -File | ForEach-Object { $_.Name } | Sort-Object)}else{@()}
$manifestText=if($null -ne $summary){[IO.File]::ReadAllText([string]$summary.ManifestPath)}else{''}
$out.manifestDataDir=if($manifestText.Length -gt 0){[string](ConvertFrom-Json $manifestText).source.dataDirectory}else{$null}
Write-Output ('RESULT:'+(ConvertTo-Json $out -Compress -Depth 8))
`;
    const result = JSON.parse(runPowerShell(script)) as {
      snapshotBackupRoot: string;
      expectedBackups: string;
      liveBackupRoot: string;
      identityOldSnapshotData: string;
      identitySnapshot: string;
      identityWrongData: string;
      identityMissingData: string;
      wrongJunction: string;
      createError: string | null;
      dumpPath: string | null;
      manifestPath: string | null;
      realBackupFiles: string[];
      manifestDataDir: string | null;
    };
    const expectedBackupsReal = join(realLive, ".runtime", "backups");
    assert.equal(result.snapshotBackupRoot.toLowerCase(), expectedBackupsReal.toLowerCase());
    assert.equal(result.liveBackupRoot.toLowerCase(), expectedBackupsReal.toLowerCase());
    assert.equal(result.identityOldSnapshotData.toLowerCase(), join(realLive, ".runtime", "pg").toLowerCase());
    assert.equal(result.identitySnapshot.toLowerCase(), join(realLive, ".runtime", "pg").toLowerCase());
    assert.match(result.identityWrongData, /data directory/);
    assert.match(result.identityMissingData, /data directory/);
    assert.match(result.wrongJunction, /Runtime directory unavailable or unsafe/);
    assert.equal(result.createError, null);
    assert.ok(result.dumpPath?.toLowerCase().startsWith(expectedBackupsReal.toLowerCase()));
    assert.ok(result.manifestPath?.toLowerCase().startsWith(expectedBackupsReal.toLowerCase()));
    assert.equal(result.manifestDataDir?.toLowerCase(), join(realLive, ".runtime", "pg").toLowerCase());
    assert.equal(result.realBackupFiles.length, 2);
    assert.deepEqual(readdirSync(expectedBackups).sort(), result.realBackupFiles);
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
