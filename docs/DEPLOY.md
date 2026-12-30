# Deployment runbook for this PC

This is the exact, owner-approved runbook for updating the live Media Manager
installation on `desktop` (`desktop.tail98308c.ts.net`) from `deploy-f6caf1a` to a new snapshot
`deploy-<shortsha>` without touching media, Plex, or the shared data services.

**Nothing in this runbook was executed against the live system while it was
written.** The live system was inspected read-only on 2026-12-28. Steps marked
`[OWNER]` need the owner's explicit approval or a decision. Steps marked
`[LIVE-ONLY]` cannot be proven by offline tests and must be observed during the
deployment.

## Current state observed read-only (2026-12-29)

- Live root: `C:\Users\Luis Martinez\Documents\ChatGPT\Media Manager` (`$Live`).
- Running API, worker and web chat:
  `$Live\.data\deploy-f6caf1a\dist\apps\manager\main.js api|worker|web-chat start`
  (web chat listens only on `127.0.0.1:3220`; `WEB_CHAT_ORIGIN` is configured).
- Running Komga relay: `$Live\.data\deploy-838f032\scripts\komga-relay.mjs`
  (bundled Node), not the live root script.
- Sign-in task `MediaManager.UnattendedStartup`: `Ready`, action runs
  `$Live\scripts\unattended-startup.ps1 -Run ...
  -IncludeKomgaRelay`, principal `Luis Martinez`, `Interactive`, `Limited`.
- Periodic supervision task `MediaManager.ServiceSupervision`: **absent**.
- Deployment manifests / supervisor pins in `$Live\.runtime`: present for
  several snapshots; newest pinned snapshot is `deploy-f6caf1a` (sign-in
  resolves that snapshot, not the live root). No pause marker is present.
- `deploy-f6caf1a` has regular `scripts`, `dist`, `migrations`, `node_modules`;
  `.tools` and `.runtime` are junctions to `$Live`; `.env` is a hardlink to
  `$Live\.env`.
- The live snapshot already has additive migrations through
  `0131_comic_finding.sql` (39 rows; the live database reports 39 migrations).
  This candidate adds only additive `0132_comic_choice_size.sql` (40 rows
  total). Rollback target is `deploy-f6caf1a`; `deploy-fc7d810` and
  `deploy-2f1b209` are older fallback snapshots covered by the notes in 7.1.
  Re-check the candidate diff before deploying.

## Variables and safety rules

Run every command in PowerShell 7 (`$Pwsh`). Set these variables once per shell:

```powershell
$Live = 'C:\Users\Luis Martinez\Documents\ChatGPT\Media Manager'
$OldDeploy = Join-Path $Live '.data\deploy-f6caf1a'
$CandidateWorktree = 'C:\path\to\candidate\worktree'   # set to the tested candidate checkout
$CandidateSha = (git -C $CandidateWorktree rev-parse HEAD).Trim()
$Short = $CandidateSha.Substring(0,7)
$NewDeploy = Join-Path $Live ".data\deploy-$Short"
$Supervisor = Join-Path $NewDeploy 'scripts\service-supervisor.ps1'  # candidate snapshot script
$Recovery = Join-Path $NewDeploy 'scripts\service-recovery.ps1'
$CandidateMigrations = Join-Path $CandidateWorktree 'migrations'
$NewMigrationFiles = @(Get-ChildItem -LiteralPath $CandidateMigrations -Filter '*.sql' | Where-Object { $_.Name -gt '0131_comic_finding.sql' } | Sort-Object Name)
$NewMigrationCount = $NewMigrationFiles.Count
$ExpectedMaxMigration = ($NewMigrationFiles | Select-Object -Last 1).Name
$Pwsh = Join-Path $Live '.tools\pwsh\pwsh.exe'
$Node = Join-Path $Live '.tools\node-v24.24.0-win-x64\node.exe'
$Psql = Join-Path $Live '.tools\pgsql\bin\psql.exe'
$PgRestore = Join-Path $Live '.tools\pgsql\bin\pg_restore.exe'
```

Safety rules:

- Never print `.env`, `PGPASSWORD`, `REDIS_PASSWORD`, `DASHBOARD_TOKEN`,
  `OPERATOR_TOKEN`, `QBIT_SID`, or API keys. Read them into variables silently.
- Never pass secrets as command-line arguments. Use `$env:PGPASSWORD` only in
  the current shell and remove it when finished.
- Do not edit `.runtime\volume.json` or `D:\MediaManager\.volume`.
- Do not delete, format, or write media on drive `D:`. Only read-only checks.
- Do not push, merge, or deploy from this document; the deployment worker runs
  the approved steps.
- Run one heavy command at a time; other workers may be testing on this PC.
- Keep the old snapshot `deploy-f6caf1a` intact until the owner accepts the new
  deployment (and keep `deploy-fc7d810`/`deploy-2f1b209` intact as older
  fallback snapshots).

## Start paths and settings (names only)

Only two supported start paths exist for API and worker:

- `scripts\start.ps1` (used by the sign-in task): sources `scripts\env.ps1`,
  calls `scripts\infra.ps1`, then `scripts\prowlarr.ps1` when
  `.runtime\indexer\config.xml` exists. `prowlarr.ps1` validates the config and
  sets `$env:PROWLARR_KEY` in the same PowerShell process;
  `Start-RecoveryDetachedProcess` copies the current process environment into
  the detached child, so the worker inherits it.
- `scripts\service-supervisor.ps1 -Run`: before dependencies/services it calls
  `Set-ServiceSupervisionProviderEnvironment`, which reads
  `.runtime\indexer\config.xml`, validates it, and sets `$env:PROWLARR_KEY`;
  `Start-RecoveryDetachedProcess` passes it to the API/worker children.

Never start API or worker with `node ... main.js api|worker` directly or with
`.runtime\reload-*.ps1`: those paths skip `PROWLARR_KEY` (the 23 Dec reload did
this and the worker logged `PROWLARR_CONFIG`). Never put `PROWLARR_KEY` in
`.env`, Git, a command line, or output.

Settings supplied by the runbook's start paths (names only):

| Setting | Source | Supplied to API/worker |
| --- | --- | --- |
| PGPASSWORD, REDIS_PASSWORD, DASHBOARD_TOKEN, OPERATOR_TOKEN, KOMGA_PASSWORD, JELLY_PASSWORD, JELLY_KEY, JELLY_VIEWER_PASSWORD, QBIT_SID, PIXELDRAIN_API_KEY, PIXELDRAIN_BUDGET_BYTES, PIXELDRAIN_BUDGET_HEADROOM_BYTES | `$Live\.env` (hardlinked as snapshot `.env`, loaded by `node --env-file`) | yes |
| PROWLARR_KEY | `$Live\.runtime\indexer\config.xml` via `prowlarr.ps1` or `Set-ServiceSupervisionProviderEnvironment` | yes |
| TELEGRAM_TOKEN, TELEGRAM_USERS, TELEGRAM_PAIRED_AFTER | not in live `.env`; `.runtime\telegram.env` absent; only the separate Telegram launcher loads it | no (unchanged from current live worker) |
| BRAVE_SEARCH_KEY, METRON_TOKEN, OPENSUBTITLES_KEY, OPENSUBTITLES_TOKEN, TMDB_TOKEN, ARCHIVE_7Z, MIN_FREE_GIB, LOG_LEVEL | not in live `.env`; optional/unset; defaults apply | no (unchanged) |

An earlier live worker was started by `reload-838f032.ps1` with only
`--env-file` (all `.env` names above) and no `PROWLARR_KEY`, which produced
`PROWLARR_CONFIG` rows. The cutover and rollback below use only
`$Supervisor -Run` (or `start.ps1` in recovery), which supplies `PROWLARR_KEY`.

## 1. Preflight

### 1.1 Candidate commit clean and tested `[OWNER]`

```powershell
git -C $CandidateWorktree status --porcelain
git -C $CandidateWorktree rev-parse HEAD
git -C $CandidateWorktree merge-base --is-ancestor f6caf1a HEAD; $LASTEXITCODE
git -C $CandidateWorktree diff --name-status f6caf1a $CandidateSha -- migrations/
```

Expected: empty status; `HEAD` equals the approved candidate SHA; ancestor exit
`0`; migrations diff shows only additive file:
`A migrations/0132_comic_choice_size.sql` (the live snapshot already has
migrations through `0131_comic_finding.sql`). If any existing migration is
modified or deleted, stop and reassess rollback before continuing.

```powershell
. (Join-Path $Live 'scripts\env.ps1')
Set-Location $CandidateWorktree
pnpm.cmd install --frozen-lockfile --offline --ignore-scripts
pnpm.cmd run build
pnpm.cmd run check
pnpm.cmd run lint
$env:MM_SUPERVISION_TOOLS = Join-Path $Live '.tools'
node --test tests/service-recovery.test.ts tests/service-supervision.test.ts tests/unattended-startup.test.ts tests/powershell-script-scope.test.ts tests/deploy-runbook.test.ts tests/detached-launch.test.ts
pnpm.cmd test
```

Expected: every command exits `0`; the focused recovery/script suite passes
and the full non-live suite passes with `MM_SUPERVISION_TOOLS` set (without it
the one bundled-tools supervision test fails closed). Record the counts for
this candidate. If any test fails, stop.

### 1.2 Live health (read-only)

```powershell
Set-Location $Live
. .\scripts\env.ps1
.\mm.ps1 diag health
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:3210/v1/diagnostics
Invoke-RestMethod http://127.0.0.1:18096/health
Invoke-RestMethod http://127.0.0.1:25601/api/v1/claim
Get-NetTCPConnection -State Listen -LocalPort 15432,16379,3210,25601,18096,9696,8191,8081 |
  Select-Object LocalAddress,LocalPort,OwningProcess | Sort-Object LocalPort
```

Expected: `diag health` JSON has `"db":true`, non-null `queue` and
`searchQueue`, a `disk` object with `free`/`total`, `"komga":"up"`,
`"jellyfin":"up"` (`ai` may be `"offline"`; local AI is not required). The API
returns `401` without a token. Jellyfin `/health` returns `Healthy`. Komga
`/api/v1/claim` returns an object with `"isClaimed":true`. Listeners exist on
all listed ports; the relay listens on `192.168.1.108:25601`. If any check
fails, stop and repair before deploying.

### 1.3 Disk space

```powershell
Get-PSDrive C,D | Select-Object Name,@{n='FreeGiB';e={[math]::Round($_.Free/1GB,1)}}
Get-Volume -DriveLetter C | Select-Object DriveLetter,DriveType,FileSystem,HealthStatus
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select pg_database_size(current_database())"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: `C:` is fixed NTFS Healthy with at least database size + 20 GiB free
(observed ~129.7 GiB free); `D:` has at least 20 GiB free (observed ~1501 GiB).
The backup tool enforces the 20 GiB reserve. If free space is insufficient,
stop and free space `[OWNER]`.

### 1.4 ExtHDD volume identity

```powershell
& $Pwsh -NoLogo -NoProfile -File (Join-Path $Live 'scripts\volume.ps1')
Get-Volume -DriveLetter D | Select-Object DriveLetter,FileSystemLabel,FileSystem,HealthStatus,Size,SizeRemaining
Get-Partition -DriveLetter D | Get-Disk | Select-Object FriendlyName,BusType,SerialNumber,HealthStatus
```

Expected: `volume.ps1` prints `OK`; `D:` is `ExtHDD`, `exFAT`, `Healthy`, size
~2000125165568 bytes; disk is `TOSHIBA EXTERNAL_USB`, `USB`, `Healthy`, with
the enrolled serial. `volume.ps1` verifies the enrollment hash and `.volume`
marker. If it fails, reconnect the original Toshiba ExtHDD and re-run; do not
edit enrollment files or enroll a different drive. Stop if it still fails.

### 1.5 What is in flight and when to wait `[OWNER]`

```powershell
Set-Location $Live
. .\scripts\env.ps1
.\mm.ps1 diag transfers - 50 0
.\mm.ps1 diag stalled - 50 0
.\mm.ps1 diag jobs - 50 0
.\mm.ps1 diag summary - 50 0
$sid = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^QBIT_SID=' } | Select-Object -First 1) -replace '^QBIT_SID=','')
if([string]::IsNullOrWhiteSpace($sid)){ throw 'QBIT_SID missing; run scripts\qbittorrent.ps1 first' }
$qbitHeaders = @{ Cookie = "SID=$sid"; Origin = 'http://127.0.0.1:8081'; Referer = 'http://127.0.0.1:8081/' }
(Invoke-RestMethod 'http://127.0.0.1:8081/api/v2/torrents/info?filter=active' -Headers $qbitHeaders -NoProxy).Count
Get-ChildItem -LiteralPath 'D:\MediaManager\Downloads\Incomplete' -Force -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -gt (Get-Date).AddMinutes(-5) } | Select-Object FullName,Length,LastWriteTime
```

Expected before cutover: `transfers` is `[]`; `stalled` is `[]`; `jobs` has no
rows in `running`, `published`, `queued`, or `retry`; `summary` `active` is
empty; qBittorrent active torrent count is `0`; no recent files in
`Downloads\Incomplete`. **Wait rule:** do not cut over while any transfer is in
`planned`/`downloading`/`checking`/`staging`, any job is in
`running`/`published`/`queued`/`retry`, any qBittorrent torrent is active, or
`Downloads\Incomplete` has recent writes. Wait for them to finish. If a
transfer is stalled over 30 minutes, the owner decides whether to stop it
without deleting data `[OWNER]`.

## 2. Record the current deployment and take a verified backup `[OWNER]`

### 2.1 Record deployment, start path, and baseline counts

```powershell
Set-Location $Live
$record = [ordered]@{
  recordedAt = (Get-Date).ToString('o')
  oldDeploy = $OldDeploy
  oldDeployExists = (Test-Path -LiteralPath $OldDeploy -PathType Container)
  signInTask = Get-ScheduledTask -TaskName 'MediaManager.UnattendedStartup' -ErrorAction SilentlyContinue |
    Select-Object TaskName,State,@{n='Execute';e={$_.Actions[0].Execute}},@{n='Arguments';e={$_.Actions[0].Arguments}},
      @{n='WorkingDirectory';e={$_.Actions[0].WorkingDirectory}},@{n='UserId';e={$_.Principal.UserId}},
      @{n='LogonType';e={$_.Principal.LogonType}},@{n='RunLevel';e={$_.Principal.RunLevel}}
  supervisorTask = Get-ScheduledTask -TaskName 'MediaManager.ServiceSupervision' -ErrorAction SilentlyContinue |
    Select-Object TaskName,State,@{n='Execute';e={$_.Actions[0].Execute}},@{n='Arguments';e={$_.Actions[0].Arguments}}
  processes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'main\.js|komga-relay\.mjs' } |
    Select-Object ProcessId,ExecutablePath,CommandLine)
}
$record | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $Live ".runtime\deploy-record-$Short.json") -Encoding utf8
$record | ConvertTo-Json -Depth 6
```

Expected: `oldDeployExists: true`; sign-in task `Ready`, bundled `pwsh.exe`,
arguments include `-IncludeKomgaRelay`, `Interactive`, `Limited`; supervisor
task `null` (current state); API/worker command lines point at
`deploy-f6caf1a`; relay points at `$Live\scripts\komga-relay.mjs`. Today the
sign-in task resolves the live root because no snapshot is pinned; after this
runbook it resolves the newest pinned snapshot. Record the baseline counts:

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
$countSql = @"
select 'titles' k, count(*)::text v from titles
union all select 'requests', count(*)::text from requests
union all select 'assets', count(*)::text from assets
union all select 'acquisition_steps', count(*)::text from acquisition_steps
union all select 'searches', count(*)::text from searches
union all select 'book_monitors_active', count(*)::text from book_monitors where state in ('pending','active')
union all select 'book_monitors_total', count(*)::text from book_monitors
union all select 'follows_enabled', count(*)::text from follows where enabled
union all select 'telegram_outbox', count(*)::text from telegram_outbox
union all select 'migrations', count(*)::text from migrations
order by 1;
"@
$beforeCounts = & $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c $countSql
$beforeCounts
$beforeCounts | Set-Content -LiteralPath (Join-Path $Live ".runtime\deploy-counts-before-$Short.txt") -Encoding utf8
$prowlarrBefore = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select coalesce(last_success::text,'') from discovery_health where provider='prowlarr'").Trim()
$prowlarrConfigBefore = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*) from search_log where detail like '%PROWLARR_CONFIG%'").Trim()
$indexer = ([xml](Get-Content -Raw -LiteralPath "$Live\.runtime\indexer\config.xml")).Config
$prowlarrHeaders = @{ 'X-Api-Key' = [string]$indexer.ApiKey }
$prowlarrHistoryBefore = (Invoke-RestMethod 'http://127.0.0.1:9696/api/v1/history?page=1&pageSize=1&sortKey=date&sortDirection=descending' -Headers $prowlarrHeaders -NoProxy -TimeoutSec 5).records[0].date
@("prowlarr_last_success=$prowlarrBefore","prowlarr_config_rows=$prowlarrConfigBefore","prowlarr_history_newest=$prowlarrHistoryBefore") |
  Set-Content -LiteralPath (Join-Path $Live ".runtime\deploy-prowlarr-before-$Short.txt") -Encoding utf8
.\mm.ps1 diag repeated - 50 0 | Set-Content -LiteralPath (Join-Path $Live ".runtime\deploy-repeated-before-$Short.json") -Encoding utf8
.\mm.ps1 diag failures - 50 0 | Set-Content -LiteralPath (Join-Path $Live ".runtime\deploy-failures-before-$Short.json") -Encoding utf8
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: one `key|count` line per row; `migrations` count matches the live
schema (39 rows, max migration `0131_comic_finding.sql` before cutover;
after this candidate it is 40 rows, max `0132_comic_choice_size.sql`). The Prowlarr baseline file records only
timestamps/counts, never the key. Keep these files for the after-cutover
comparison.

### 2.2 PostgreSQL dump and restore verification

```powershell
Set-Location $Live
. .\scripts\env.ps1
$backupJson = .\scripts\backup.ps1 -Action Backup
if([string]::IsNullOrWhiteSpace([string]$backupJson)){ throw 'Backup failed' }
$backup = $backupJson | ConvertFrom-Json
$dumpPath = [string]$backup.DumpPath
$manifestPath = [string]$backup.ManifestPath
$backup | ConvertTo-Json -Depth 6
$verifyJson = .\scripts\backup.ps1 -Action VerifyRestore -ManifestPath $manifestPath
if([string]::IsNullOrWhiteSpace([string]$verifyJson)){ throw 'Restore verification failed' }
$verifyJson
```

Expected: backup exits `0` and prints a JSON summary with `Action: "Backup"`,
`DumpPath`, `ManifestPath`, `DumpBytes`, `DumpSha256`, `InventoryFingerprint`,
and `Tables`. The dump and manifest are under `$Live\.runtime\backups\` and are
ignored by Git (`git -C $Live status --porcelain` must not list them). Restore
verification exits `0` with `"Verified":true` and `"Cleaned":true`; it creates
and drops a disposable `mm_restore_verify_<32hex>` database and never restores
into `postgres`. If either command fails, stop; do not cut over. Keep the dump
out of Git and copy it privately off-host if desired `[OWNER]`.
Backup and restore verification may be run from `$Live` or from a snapshot
root whose `.runtime` junction resolves to `$Live\.runtime`; the PostgreSQL
`data_directory` may report either the live path or an older snapshot's
junction path because both resolve to the same real `.runtime\pg`. The scripts
resolve paths to their real targets before comparing, still refuse a `.runtime`
link that leads anywhere other than `$Live\.runtime` (or is missing/unresolvable),
and write only under the real `$Live\.runtime\backups\`.

## 3. Migration rehearsal on a disposable copy `[OWNER]`

This creates a disposable database on the local cluster, restores the verified
dump into it, applies the candidate's new migrations with the same hash
algorithm as `State.migrate`, checks the schema, and drops the disposable
database. It never restores into `postgres`.

```powershell
Set-Location $Live
. .\scripts\env.ps1
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
if([string]::IsNullOrWhiteSpace($env:PGPASSWORD)){ throw 'PGPASSWORD missing' }
$rehearsal = 'mm_deploy_rehearsal_' + [guid]::NewGuid().ToString('N')
if($rehearsal -notmatch '^mm_deploy_rehearsal_[a-f0-9]{32}$'){ throw 'Invalid rehearsal name' }
& $Psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U manager -d postgres -c "CREATE DATABASE `"$rehearsal`" TEMPLATE template0"
if($LASTEXITCODE -ne 0){ throw 'Create rehearsal database failed' }
& $PgRestore -w --exit-on-error --single-transaction --no-owner --no-privileges -h 127.0.0.1 -p 15432 -U manager -d $rehearsal $dumpPath
if($LASTEXITCODE -ne 0){ throw 'Restore rehearsal database failed' }
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select count(*), max(name) from migrations"
```

Expected: create and restore exit `0`; the migration query matches the live
pre-cutover count and max name (`0117_retire_placeholders.sql`). If restore
fails, drop the rehearsal database and stop.

```powershell
$candidateMigrations = Join-Path $NewDeploy 'migrations'
if(-not (Test-Path -LiteralPath $candidateMigrations -PathType Container)){ $candidateMigrations = Join-Path $CandidateWorktree 'migrations' }
$alias = @{ '0108_movie_preferences.sql' = @{ name = '0107_movie_preferences.sql'; table = 'requests'; columns = @('audio_preference','subtitle_preference') } }
foreach($file in @(Get-ChildItem -LiteralPath $candidateMigrations -Filter '*.sql' | Sort-Object Name)){
  $name = $file.Name
  $escaped = $name.Replace("'","''")
  $sql = [IO.File]::ReadAllText($file.FullName)
  $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($sql.Replace("`r`n","`n")))).ToLowerInvariant()
  $existing = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select coalesce((select hash from migrations where name='$escaped'),'')").Trim()
  if($existing -ne ''){ if($existing -ne $hash){ throw "MIGRATION_DRIFT on rehearsal copy: $name" }; continue }
  if($alias.ContainsKey($name)){
    $aliasInfo = $alias[$name]
    $aliasName = $aliasInfo.name.Replace("'","''")
    $prior = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select coalesce((select hash from migrations where name='$aliasName'),'')").Trim()
    if($prior -ne ''){
      if($prior -ne $hash){ throw "MIGRATION_DRIFT on rehearsal copy: $name alias $aliasName" }
      $columnList = ($aliasInfo.columns | ForEach-Object { "'$_'" }) -join ','
      $present = @((& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select column_name from information_schema.columns where table_schema=current_schema() and table_name='$($aliasInfo.table)' and column_name in ($columnList) order by 1") | Where-Object { $_ })
      if($present.Count -ne $aliasInfo.columns.Count){ throw "MIGRATION_DRIFT on rehearsal copy: $name alias columns missing" }
      continue
    }
  }
  $tempSql = Join-Path $env:TEMP ("mm-rehearsal-" + $name + ".sql")
  $insert = "INSERT INTO migrations(name,hash) VALUES ('" + $escaped + "','" + $hash + "');"
  [IO.File]::WriteAllText($tempSql, "BEGIN;`n" + $sql + "`n" + $insert + "`nCOMMIT;`n", (New-Object System.Text.UTF8Encoding($false)))
  try{
    & $Psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -f $tempSql
    if($LASTEXITCODE -ne 0){ throw "Migration failed on rehearsal copy: $name" }
  } finally { Remove-Item -LiteralPath $tempSql -Force -ErrorAction SilentlyContinue }
}
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select count(*), max(name) from migrations"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select to_regclass('public.comic_intakes'), to_regclass('public.comic_intake_budget'), to_regclass('public.comic_intake_discoveries')"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select column_name from information_schema.columns where table_schema='public' and table_name='post_transfers' and column_name in ('next_attempt_at','subtitle_probe') order by 1"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select indexname from pg_indexes where schemaname='public' and tablename='post_transfers' and indexname='post_transfer_due'"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select to_regclass('public.actor_notices'), to_regclass('public.actor_display'), to_regclass('public.telegram_state'), to_regclass('public.item_notices'), to_regclass('public.book_feed_budget'), to_regclass('public.import_moves')"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select column_name from information_schema.columns where table_schema='public' and table_name='requests' and column_name in ('auto_approve','comic_intake','auto_approve_basis') order by 1"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d $rehearsal -c "select column_name from information_schema.columns where table_schema='public' and table_name='sources' and column_name in ('moved_to','moved_at') order by 1"
```

Expected: only the candidate's new migration applies
(`0132_comic_choice_size.sql`);
max migration becomes `0132_comic_choice_size.sql`; the checked tables,
columns and indexes are present. Run the migration
loop a second time: every row must be skipped and the command must exit `0`
(idempotence). **Migration ordering:** `State.migrate` sorts filenames and
applies any missing row, so a lower-numbered migration added after a higher one
is applied on the next run; higher numbers apply normally. Migrations need not
all ship together or be renumbered unless a migration's SQL depends on a
higher-numbered migration having run first. **Old `2f1b209` compatibility:**
yes for all additive migrations through `0132` (including `0128`, `0130`, `0131` and `0132`); old `State.migrate()` ignores
extra rows in `migrations` and old queries name explicit columns and never
reference the new tables or columns. In the rehearsal both old `2f1b209` and
old `838f032` were run against a restored copy in a disposable cluster with an
isolated preload retargeting the private port (`migrate` returned `Ready`,
normal reads/writes succeeded). Do not run old code against the live database.
If the candidate changes an existing table or verified edition boundary (for
example `0122_saviour_collection_boundary.sql`), old code raises
`EDITION_CONFLICT`; use the rollback SQL in 7.1.1 before starting old code.

```powershell
& $Psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U manager -d postgres -c "DROP DATABASE `"$rehearsal`""
if($LASTEXITCODE -ne 0){ throw 'Drop rehearsal database failed; inspect sessions and drop manually' }
& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*) from pg_database where datname='$rehearsal'"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: drop exits `0`; count is `0`. If drop fails, do not force or terminate
sessions; inspect and retry after sessions close.

## 4. Build the new snapshot `deploy-<shortsha>` `[OWNER]`

A snapshot such as `deploy-838f032` is a frozen copy of the tracked tree at a
commit, with shared tools/runtime/secrets linked from the live root:

- tracked files exported from Git (regular `scripts`, `dist`, `migrations`);
- `.tools` and `.runtime` junctions to `$Live\.tools` and `$Live\.runtime`;
- `.env` hardlink to `$Live\.env` (same file identity, never copied);
- `node_modules` installed offline inside the snapshot and `dist` built inside
  the snapshot.

```powershell
if(Test-Path -LiteralPath $NewDeploy){ throw "Snapshot already exists: $NewDeploy" }
New-Item -ItemType Directory -Path $NewDeploy | Out-Null
$archive = Join-Path $env:TEMP ("mm-deploy-" + $Short + ".tar")
git -C $CandidateWorktree archive --format=tar --output=$archive $CandidateSha
if($LASTEXITCODE -ne 0){ throw 'git archive failed' }
tar.exe -xf $archive -C $NewDeploy
if($LASTEXITCODE -ne 0){ throw 'tar extract failed' }
Remove-Item -LiteralPath $archive -Force
New-Item -ItemType Junction -Path (Join-Path $NewDeploy '.tools') -Target (Join-Path $Live '.tools') | Out-Null
New-Item -ItemType Junction -Path (Join-Path $NewDeploy '.runtime') -Target (Join-Path $Live '.runtime') | Out-Null
New-Item -ItemType HardLink -Path (Join-Path $NewDeploy '.env') -Target (Join-Path $Live '.env') | Out-Null
Get-Item -LiteralPath (Join-Path $NewDeploy '.tools'),(Join-Path $NewDeploy '.runtime'),(Join-Path $NewDeploy '.env') -Force |
  Select-Object Name,LinkType,Target
```

Expected: `.tools` and `.runtime` are `Junction` to `$Live\.tools` and
`$Live\.runtime`; `.env` is `HardLink` to `$Live\.env`; `migrations` is a
regular directory (no link). Do not copy `.env`.

```powershell
Push-Location $NewDeploy
try{
  . (Join-Path $Live 'scripts\env.ps1')
  pnpm.cmd install --frozen-lockfile --offline --ignore-scripts
  if($LASTEXITCODE -ne 0){ throw 'Snapshot install failed' }
  pnpm.cmd run build
  if($LASTEXITCODE -ne 0){ throw 'Snapshot build failed' }
  pnpm.cmd run studies:build
  if($LASTEXITCODE -ne 0){ throw 'Snapshot studies build failed' }
} finally { Pop-Location }
Test-Path -LiteralPath (Join-Path $NewDeploy 'dist\apps\manager\main.js')
Test-Path -LiteralPath (Join-Path $NewDeploy 'dist\studies\index.html')
(Get-Item -LiteralPath (Join-Path $NewDeploy 'migrations') -Force).LinkType
```

Expected: all commands exit `0`; both `Test-Path` return `True`; `migrations`
`LinkType` is empty. Do not modify the snapshot after pinning it in step 5.5.
If the build fails, delete only the new snapshot directory you created and
stop `[OWNER]`.

## 5. Cutover `[OWNER]`

Preconditions: sections 1-4 passed; all in-flight work drained; backup verified;
rehearsal passed; new snapshot built; 5.0 read-only start preflight passed for
both snapshots; owner approved the cutover window. This
section stops and starts only Media Manager's own API and worker. PostgreSQL,
Redis, Komga, Jellyfin, Prowlarr, FlareSolverr, qBittorrent, the relay, and Plex
stay running. The periodic supervision task is **not required** for cutover;
installing it is optional in 5.6 after the owner agrees.

### 5.0 Read-only start preflight for both snapshots (before stopping old)

Pin the new snapshot so its manifest and files can be validated, then run the
read-only `-CheckStart` counterpart of `-Run` for both the old (rollback) and
new snapshots. `-CheckStart` never starts, stops, repairs, or writes state,
logs, PID files or manifests. It reports conflicts, ports, cooldown/outage
state, missing files and dependencies. Cutover may not begin unless both exit
`0` and print `Service supervision start check: Ready`.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -PinDeployment -DeploymentRoot $NewDeploy
& $Pwsh -NoLogo -NoProfile -File $Supervisor -CheckStart -DeploymentRoot $OldDeploy
& $Pwsh -NoLogo -NoProfile -File $Supervisor -CheckStart -DeploymentRoot $NewDeploy -StoppingDeploymentRoot $OldDeploy
```

The old check proves the old snapshot can be adopted or rolled back to now.
The new check names `$OldDeploy` as `-StoppingDeploymentRoot`: the old
snapshot's own API/worker and its API-port listener are expected to be stopped
by `-StopManaged` in 5.2, so they are reported as ignored; every other
conflict, foreign listener, cooldown/outage, missing file or unhealthy
dependency still blocks. If either check fails, stop and fix it before
stopping the old version. Pinning the new snapshot here is temporary: 5.1
re-pins the old snapshot so sign-in still resolves the old deployment until
5.4.

### 5.1 Pause supervision and pin the old deployment

Use `$Supervisor` (the candidate snapshot's script), not
`$Live\scripts\service-supervisor.ps1`: the live root script may lag the
candidate snapshot and not recognize tasks owned by another snapshot. The
candidate script still accepts `-DeploymentRoot $OldDeploy`.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Pause -DeploymentRoot $OldDeploy -PauseReason "deploy $Short"
```
Pass condition: exit `0` and output `Service supervision pause: Paused` or
`AlreadyPaused`. If it fails, stop; do not cut over.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -PinDeployment -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` and output `Service supervision deployment pinned:
<OldDeploy> (<N> files, <M> compiled; <manifest path>)`. Pinning the old
deployment fixes the current missing pin, makes it newest again so sign-in
resolves the old snapshot until 5.4, and lets the supervisor manage it safely.
If pinning fails, stop; do not cut over.

### 5.2 Stop only the old API and worker

Record the old API/worker PIDs first, then stop them with the paused supervisor:

```powershell
$oldPids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*$OldDeploy*" -and $_.CommandLine -match 'main\.js"?\s+(api|worker)\s*$' } |
  Select-Object -ExpandProperty ProcessId)
if($oldPids.Count -ne 2){ throw "Expected 2 old API/worker processes, found $($oldPids.Count)" }
& $Pwsh -NoLogo -NoProfile -File $Supervisor -StopManaged -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` and output `Service supervision stop: Stopped
(api:<pid>, worker:<pid>)` (with `web-chat:<pid>` appended when configured web
chat was running) or `Service supervision stop: NotRunning ()`.
`-StopManaged` requires the pause marker from 5.1, validates the pinned old
manifest, and stops only API/worker/web-chat processes proven by exact bundled
Node executable, exact absolute command line for `$OldDeploy`, and process
start time. If ownership PID files are missing or stale (for example after a
custom restart), it identifies the processes safely by exact deployment path
and still stops only those; if a conflicting or unidentifiable process remains
it exits nonzero and preserves it. It never stops dependencies, the relay,
Plex, another deployment, or unrelated Node processes.

Prove the old PIDs are gone and the API and web-chat ports are free before
migration starts:

```powershell
$aliveOld = @($oldPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if($aliveOld.Count -ne 0){ throw "Old PIDs still alive: $($aliveOld -join ', ')" }
$oldRemaining = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*$OldDeploy*" -and $_.CommandLine -match 'main\.js"?\s+(api|worker|web-chat)\s*' })
if($oldRemaining.Count -ne 0){ throw 'Old deployment API/worker/web-chat still running' }
$apiListeners = @(Get-NetTCPConnection -State Listen -LocalPort 3210 -ErrorAction SilentlyContinue)
if($apiListeners.Count -ne 0){ throw 'API port 3210 is not free' }
$oursOn3220 = @(Get-NetTCPConnection -State Listen -LocalPort 3220 -ErrorAction SilentlyContinue | Where-Object {
  $owner = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$_.OwningProcess) -ErrorAction SilentlyContinue
  $owner -and $owner.CommandLine -match 'main\.js"?\s+web-chat\s+start'
})
if($oursOn3220.Count -ne 0){ throw 'A Media Manager web chat process still listens on 3220' }
```
Pass condition: exit `0` with no output; every recorded old PID is gone, no
`$OldDeploy` API/worker/web-chat process remains, and ports `3210`/`3220` have
no Media Manager listener. If any check fails, stop and investigate; do not
start the new snapshot or run migrations. Never start API/worker with `node`
directly or with `.runtime\reload-*.ps1`; those skip `PROWLARR_KEY`.

### 5.3 Apply candidate migrations above the live version to the live database

```powershell
Push-Location $NewDeploy
try{
  & $Node --env-file=.env dist\apps\manager\main.js migrate
  if($LASTEXITCODE -ne 0){ throw 'Live migration failed' }
} finally { Pop-Location }
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*), max(name) from migrations"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Pass condition: `migrate` exits `0` and prints `Ready`; migration count is the
pre-cutover count + `$NewMigrationCount` (39 + 1 = 40 from the live snapshot)
and max name is `$ExpectedMaxMigration` (`0132_comic_choice_size.sql`). `State.migrate` runs
in one transaction, so a failure rolls back the migration; stop and roll back
to old API/worker (section 7) without a database restore. `migrate` does not
start services and does not need `PROWLARR_KEY`.

### 5.4 Pin the new snapshot

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -PinDeployment -DeploymentRoot $NewDeploy
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Status -DeploymentRoot $NewDeploy
& $Pwsh -NoLogo -NoProfile -Command ". '$Recovery'; Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot '$Live'"
# If the owner approved periodic supervision, update the one task to the new
# snapshot NOW, while supervision is still paused and BEFORE -Resume:
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Install -DeploymentRoot $NewDeploy
```
Pass condition after each command: pin exits `0` and prints `Service
supervision deployment pinned: <NewDeploy> (<N> files, <M> compiled; <manifest
path>)`; `-Status` exits `0` and shows `Paused: True`; resolver exits `0` and
prints `$NewDeploy`; when approved, `-Install` exits `0` and prints `Installed`
or `Updated` (existing task from the old snapshot is recognized as owned and
re-pointed to `$NewDeploy` while paused). Do not resume until the task points
at `$NewDeploy`; a task still pointing at an old snapshot hands over only to
the verified currently pinned snapshot or refuses and records why, never
starting the old version.

### 5.5 Resume and start the new API and worker

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Resume -DeploymentRoot $NewDeploy
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Run -DeploymentRoot $NewDeploy
```
Pass condition after each command: resume exits `0` and prints `Service
supervision resume: Resumed` (or `NotPaused` if already resumed); `-Run` exits
`0` and prints `Service supervision Probation: postgres=Adopted, redis=Adopted,
flaresolverr=Adopted, prowlarr=Adopted, komga=Adopted, qbittorrent=Adopted,
komga-relay=Adopted, api=Probation (PID <new>), worker=Probation (PID <new>)`
(relay appears only when opted in; studies/Jellyfin appear as optional
`studies=...`/`jellyfin=...` entries when present and never block core).
When `WEB_CHAT_ORIGIN` is configured and the pinned snapshot includes the web
chat server, `web-chat=Probation (PID <new>)` also appears and the process
listens only on `127.0.0.1:3220` with health `http://127.0.0.1:3220/healthz`
and `.runtime\web-chat.pid`.

If `WEB_CHAT_ORIGIN` is **not configured**, `-Run` does not start web chat and
does not print a `web-chat=` entry (unless a verified leftover web-chat process
was stopped, in which case it prints `web-chat=Stopped (PID <old>)`); the
command still prints `Service supervision Probation: ... api=Probation (PID
<new>), worker=Probation (PID <new>)` (or `Ready` once probation clears) and
returns exit code `0`.

If web chat **fails to start** (or fails probation) while configured, API and
worker still start and run, but the cycle result is `Degraded`: `-Run` prints
`Service supervision Degraded: ... api=Probation (PID <new>), worker=Probation
(PID <new>), web-chat=Failed: <reason>` and **exits 1**. Inspect
`.runtime\service-supervision.log` / `.runtime\web-chat-error.log`; the
supervisor backs off the web-chat restart without taking down API or worker. If
the snapshot has no web chat support (old rollback snapshot), web chat is
skipped and logged without a `web-chat=` entry.

The page address is `https://desktop.tail98308c.ts.net`. After the app is up,
the Tailscale Serve mapping is a one-time step that publishes HTTPS port 443 to
loopback 3220: `tailscale serve --bg 3220`. Never use `tailscale funnel` and
never run `tailscale serve reset`; another project owns Tailscale ports 8080
and 8090 through 8099 on this PC.
`-Run` calls `Set-ServiceSupervisionProviderEnvironment` before starting
dependencies/services, so the new worker inherits `PROWLARR_KEY` from
`.runtime\indexer\config.xml`; never substitute a direct `node` launch.
Prowlarr and qBittorrent processes started from an older snapshot are adopted
when their executable and command-line profile/data paths resolve to the same
real files as the new snapshot's `.tools` and `.runtime` targets (path tokens
are compared by fully resolved real path, not text); a different, missing or
unresolvable profile/data folder is still refused. If any
dependency is not `Adopted` or API/worker is not `Probation`, inspect
`.runtime\service-supervision.log` and `.runtime\service-supervision.json` and
roll back using 7.0/7.1 (including `-StopManaged` to clear cooldown state so
the old snapshot starts immediately).

Wait for healthy (bounded, no secrets printed):

```powershell
$deadline = (Get-Date).AddSeconds(60)
$healthy = $false
do {
  $apiCode = & curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:3210/v1/diagnostics
  $apiPid = 0; $workerPid = 0
  [void][int]::TryParse((Get-Content -LiteralPath "$Live\.runtime\api.pid" -ErrorAction SilentlyContinue | Select-Object -First 1), [ref]$apiPid)
  [void][int]::TryParse((Get-Content -LiteralPath "$Live\.runtime\worker.pid" -ErrorAction SilentlyContinue | Select-Object -First 1), [ref]$workerPid)
  $apiAlive = $apiPid -gt 0 -and [bool](Get-Process -Id $apiPid -ErrorAction SilentlyContinue)
  $workerAlive = $workerPid -gt 0 -and [bool](Get-Process -Id $workerPid -ErrorAction SilentlyContinue)
  if($apiCode -eq '401' -and $apiAlive -and $workerAlive){ $healthy = $true; break }
  Start-Sleep -Seconds 2
} while((Get-Date) -lt $deadline)
if(-not $healthy){ throw 'New API/worker did not become healthy' }
```
Pass condition: exit `0`; API returns `401` without a token on
`/v1/diagnostics`, and the recorded API/worker PIDs are alive. Then run section
6 checks. The sign-in task remains `Ready`, `Owned: True`, with
`-IncludeKomgaRelay`; it resolves the newest pinned snapshot (`$NewDeploy`).
Running `.\mm.ps1` from `$Live` now hands over to the pinned snapshot's
`mm.ps1`, forwarding arguments, piped input and the exit code; running it from
inside that snapshot does not hand over again. Use the live root as usual even
when the live `node_modules` is incomplete.

**PID record compatibility on the first deploy from `2f1b209`.** Old
`2f1b209` PID files contain only the PID number. New verified stop paths that
require a recorded start time (`infra.ps1 -Stop` for Memurai,
`komga-relay.ps1 -Stop`, `-Transition`, and `Stop-RecoveryService` callers)
refuse a bare-number PID file with `recorded start time is missing or
unparseable; preserved process` until a start/adopt pass rewrites it. Run the
`-Run` start/adopt pass in 5.5 before any new stop command; it adopts healthy
services and rewrites each verified PID file as two lines (PID plus process
start identity). `-CheckStart` is read-only and does not rewrite PID files.
`-StopManaged` identifies API/worker by exact deployment path and start time
and does not require the PID file. A healthy service whose PID file is missing
or corrupt is now refused on purpose (`... is not owned by this root's PID
record; preserving existing ...`) instead of adopted: verify the listener
owner plus exact executable path, command line and start time, then either
write the two-line record with `Write-RecoveryPidFile -Path <pidfile>
-ProcessId <pid> -StartIdentity <start>` (from the new `service-recovery.ps1`)
or stop only that verified managed process and rerun the owning script/startup.
Never write a PID file from an unverified PID.

### 5.6 Optional: install periodic supervision task (only after owner agrees)

The cutover above does not require the scheduled task. Without it, API/worker
(and configured web chat) are not restarted automatically after a crash.
Owner design decision: the one periodic task does everything, including the
start after sign-in; the separate sign-in task `MediaManager.UnattendedStartup`
is not installed (leave `scripts/unattended-startup.ps1` working for manual
use only). If that legacy sign-in task still exists, remove it with
`pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Uninstall`
or leave it: `unattended-startup.ps1` skips with a clear log line when the
pause or manual-stop marker is set, and when the periodic
`MediaManager.ServiceSupervision` task is installed, so the two tasks do not
double-start. Manual `start.ps1` still starts services. The supervisor manages web chat only when `WEB_CHAT_ORIGIN` is
configured and the pinned snapshot includes the web chat server; a web-chat
crash loop backs off without blocking API/worker. The periodic task must be
installed/updated in 5.4 before `-Resume`; do not resume cutover with a task
pointing at the old snapshot. The task action is
windowless (`conhost.exe --headless "<pwsh>" ... -File "<script>" -Run`), runs
every 5 minutes with a 10-minute execution limit, per-user `Interactive`/
`Limited` principal (not elevated), `MultipleInstances: IgnoreNew` and Task
Scheduler priority 8 (below normal). A healthy cycle uses a cheap read-only
fast path (metadata/identity + live process/listener/HTTP checks, no re-hash,
no actions); any dead service, changed pinned file, missing/wrong ExtHDD,
pause or pending state falls back to full verification of every pinned file
and the volume before any start/stop. `conhost --headless` returns `0` to Task
Scheduler even on failure, so each `-Run` records bounded
`.runtime\service-supervision.last-run.json` and `-Status` prints `LastRun`.

Single commands (no elevation if host policy allows; use the candidate snapshot
script `$Supervisor`):

```powershell
# Install (or update an owned old task) once the owner approves:
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Install -DeploymentRoot $NewDeploy
# Read-only status, including durable Paused flag and last-run result:
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Status -DeploymentRoot $NewDeploy
# Rollback/uninstall: removes only the owned task; running app is untouched:
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Uninstall -DeploymentRoot $NewDeploy
```

Pass condition after each command: `-Install` exits `0` and prints `Service
supervision task 'MediaManager.ServiceSupervision': Installed` (first time) or
`Updated` (existing task from another snapshot is recognized as owned by this
repository); `-Status` exits `0` and shows `Ready`, `Owned: True`, windowless
`conhost.exe` action with `--headless "<NewDeploy>\.tools\pwsh\pwsh.exe"` and
`-DeploymentRoot "$NewDeploy" -Run -IntervalMinutes 5`, working directory
`$NewDeploy`, `Paused: False`, and any `LastRun` record; `-Uninstall` exits `0`
and prints `Removed` (or `Absent`) without stopping API/worker/dependencies.
Task registration may require an elevated shell depending on host policy
`[OWNER]`.

Pause/resume for the owner are the two root files `Pause Service Supervision.cmd`
and `Resume Service Supervision.cmd`; they write/remove the durable shared
`.runtime\service-supervision.pause` marker and are serialized with a running
pass by the `ServiceSupervision` mutex. Unattended sign-in startup respects the
same pause marker and the durable manual-stop marker, and it defers when the
periodic supervision task is installed. Remove the legacy sign-in task with
`pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Uninstall`
if it is no longer wanted; do not refresh it with `-IncludeKomgaRelay` while the
periodic task is active.

## 6. Proof it works `[LIVE-ONLY]`

### 6.1 Health endpoints and process identity

```powershell
Set-Location $Live
. .\scripts\env.ps1
.\mm.ps1 diag health
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:3210/v1/diagnostics
curl.exe -s http://127.0.0.1:3220/healthz
Invoke-RestMethod http://127.0.0.1:18096/health
Invoke-RestMethod http://127.0.0.1:25601/api/v1/claim
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'main\.js|komga-relay\.mjs' } |
  Select-Object ProcessId,ExecutablePath,CommandLine | Format-List
Get-Content -LiteralPath "$Live\.runtime\api.pid","$Live\.runtime\worker.pid"
```

Expected: `diag health` has `db:true`, non-null queues, `disk` object,
`komga:"up"`, `jellyfin:"up"`; API returns `401`; Jellyfin `Healthy`; Komga
`isClaimed:true`; API/worker command lines point at
`$NewDeploy\dist\apps\manager\main.js api|worker`; PID files match the running
API/worker PIDs; relay and dependencies still running. When web chat is
configured, `/healthz` returns `{"ok":true}`, the process command line ends
`main.js web-chat start`, it listens only on `127.0.0.1:3220`, and
`.runtime\web-chat.pid` matches it; otherwise web chat is clearly reported as
not configured/skipped without affecting API/worker.

### 6.2 Migration version

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*), max(name) from migrations"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select to_regclass('public.comic_intakes'), to_regclass('public.comic_intake_budget'), to_regclass('public.comic_intake_discoveries'), to_regclass('public.book_feed_budget'), to_regclass('public.import_moves')"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: max migration `$ExpectedMaxMigration`
(`0132_comic_choice_size.sql`); count = before + `$NewMigrationCount`
(39 + 1 = 40 from the live snapshot); existing tables non-null and
`comic_intake_choices.size_bytes` present. Verify the `0120` columns and index
too:

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select column_name from information_schema.columns where table_schema='public' and table_name='post_transfers' and column_name in ('next_attempt_at','subtitle_probe') order by 1"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select indexname from pg_indexes where schemaname='public' and tablename='post_transfers' and indexname='post_transfer_due'"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: `next_attempt_at` and `subtitle_probe`, then `post_transfer_due`.

### 6.3 Worker consuming jobs, monitors, and counts

```powershell
Set-Location $Live
. .\scripts\env.ps1
.\mm.ps1 diag health
.\mm.ps1 diag jobs - 50 0
.\mm.ps1 diag stalled - 50 0
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
$countSql = @"
select 'titles' k, count(*)::text v from titles
union all select 'requests', count(*)::text from requests
union all select 'assets', count(*)::text from assets
union all select 'acquisition_steps', count(*)::text from acquisition_steps
union all select 'searches', count(*)::text from searches
union all select 'book_monitors_active', count(*)::text from book_monitors where state in ('pending','active')
union all select 'book_monitors_total', count(*)::text from book_monitors
union all select 'follows_enabled', count(*)::text from follows where enabled
union all select 'telegram_outbox', count(*)::text from telegram_outbox
union all select 'migrations', count(*)::text from migrations
order by 1;
"@
$afterCounts = & $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c $countSql
$afterCounts
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: queue object reachable and worker PID alive; no stalled jobs; if jobs
were waiting before cutover, their counts decrease and states advance (if the
queue is empty, record "worker alive, no job available to observe"). Compare
`$afterCounts` with `$beforeCounts`: `book_monitors_active`,
`book_monitors_total`, and `follows_enabled` must be equal (no monitor loss);
`titles`, `requests`, `assets`, `acquisition_steps`, `searches`, and
`telegram_outbox` must be equal or greater; `migrations` must be before + 1
(39 -> 40 from the live snapshot). Any monitor loss is a rollback trigger.

Held post-transfer rows from before the upgrade have `next_attempt_at` null and
are eligible on the first worker loop after cutover; later holds use growing
backoff (30 s up to 1 h) stored in `post_transfers.next_attempt_at`, and an
explicit `/retry` or new subtitle sidecar releases the row promptly. Verify
counts only (never print titles or row contents):

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select state,coalesce(error,''),count(*) from post_transfers group by 1,2 order by 1,2"
& $Psql -X -q -w -A -t -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*) from post_transfers where state='held' and next_attempt_at is not null and next_attempt_at > now() + interval '61 minutes'"
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: state/error counts only; the second query returns `0` (no held row is
scheduled more than one hour out). A pre-existing `animeMovie` row held at
`SUBTITLE_REVIEW` should hand off with durable pending subtitle work instead of
holding again, unless it hits another gate such as `AUDIO_REVIEW` (Japanese
audio required) or `DV_REVIEW`.

### 6.4 Worker has the Prowlarr key (no secret printed)

Do not start a search just for this check; wait for a due search to run. Read
the baseline file from step 2.1 and compare after at least one due search has
run:

```powershell
Set-Location $Live
. .\scripts\env.ps1
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
$prowlarrAfter = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select coalesce(last_success::text,'') from discovery_health where provider='prowlarr'").Trim()
$prowlarrConfigAfter = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*) from search_log where detail like '%PROWLARR_CONFIG%'").Trim()
$prowlarrConfigRecent = (& $Psql -X -q -w -A -t -h 127.0.0.1 -p 15432 -U manager -d postgres -c "select count(*) from search_log where detail like '%PROWLARR_CONFIG%' and happened > now() - interval '15 minutes'").Trim()
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
$indexer = ([xml](Get-Content -Raw -LiteralPath "$Live\.runtime\indexer\config.xml")).Config
$prowlarrHeaders = @{ 'X-Api-Key' = [string]$indexer.ApiKey }
$prowlarrHistoryAfter = (Invoke-RestMethod 'http://127.0.0.1:9696/api/v1/history?page=1&pageSize=1&sortKey=date&sortDirection=descending' -Headers $prowlarrHeaders -NoProxy -TimeoutSec 5).records[0].date
"last_success=$prowlarrAfter config_rows=$prowlarrConfigAfter recent_config=$prowlarrConfigRecent history=$prowlarrHistoryAfter"
Get-Content -LiteralPath "$Live\.runtime\deploy-prowlarr-before-$Short.txt"
```

Expected: after a due search runs, `last_success` moves forward past the
baseline, Prowlarr history newest date moves forward past the baseline, and no
new `PROWLARR_CONFIG` rows appear (`config_rows` equals baseline and
`recent_config` is `0`). If no due search runs in the observation window,
record "no due search observed" and re-check later; do not start a search just
for this. Never print `$prowlarrHeaders` or the key.

### 6.5 No new error pattern for at least 10 minutes

```powershell
Set-Location $Live
. .\scripts\env.ps1
Start-Sleep -Seconds 600
.\mm.ps1 diag repeated - 50 0
.\mm.ps1 diag failures - 50 0
.\mm.ps1 diag health
Get-Content -LiteralPath "$Live\.runtime\service-supervision.log" -Tail 40 -ErrorAction SilentlyContinue
```

Expected: no new `code`/`provider` pair in `repeated` compared with
`deploy-repeated-before-$Short.json`; no new failure codes or increased
occurrences compared with `deploy-failures-before-$Short.json`; health still
healthy; supervision log shows no repeated failures. Any new error pattern is a
rollback trigger.

### 6.6 One harmless read-only request through local chat

```powershell
Set-Location $Live
. .\scripts\env.ps1
.\mm.ps1 say "library"
.\mm.ps1 diag transfers - 50 0
```

Expected: chat prints the library list (up to 200 available assets, or an empty
list) and exits `0`; `diag transfers` remains `[]`; no download or transfer is
created. This writes only conversation state.

### 6.7 Optional periodic supervision proof (only if the task was installed in 5.6)

If the optional periodic task was not installed, record that no periodic task
exists and that API/worker are **not** restarted automatically after a crash;
the sign-in task only runs at logon. If the owner approved 5.6, run:

```powershell
Get-ScheduledTaskInfo -TaskName 'MediaManager.ServiceSupervision' |
  Select-Object LastRunTime,LastTaskResult,NextRunTime,NumberOfMissedRuns
Get-Content -LiteralPath "$Live\.runtime\service-supervision.last-run.json" -Raw
Get-Content -LiteralPath "$Live\.runtime\service-supervision.json" -Raw
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Status -DeploymentRoot $NewDeploy
```

Pass condition after at least one scheduled cycle: `LastTaskResult` is `0`
(headless `conhost` always reports `0`; the real result is in
`service-supervision.last-run.json`, expected `status: Ready`, `exitCode: 0`,
no `error`), `LastRunTime` is recent, `NextRunTime` is within ~5 minutes;
state shows api/worker `Stable` after probation (or `Probation` briefly), no
active outage or cooldown. Verify no console window/focus change is observed
during a cycle. This is the live proof that periodic supervision runs after
sign-in.

## 7. Rollback `[OWNER]`

Triggers (any one): API/worker fail to start or crash-loop; `diag health` shows
`db:false`, missing `disk`, `komga`/`jellyfin` not `up`; migration failure or
unexpected schema; new error pattern during the 10-minute observation; new
`PROWLARR_CONFIG` rows or Prowlarr `last_success` not moving forward; monitor or
count loss; owner decision.

### 7.0 Rollback after a failed new start (cooldown behavior)

If the new `-Run` fails (for example a conflict, missing dependency or failed
launch), it records failures, an active outage and a cooldown
(`nextAttemptEpochSeconds`) in the shared `.runtime\service-supervision.json`.
A plain `-Run -DeploymentRoot $OldDeploy` immediately afterwards would report
`Cooldown` and refuse to start API/worker until the backoff expires. The
rollback below avoids that: `-StopManaged -DeploymentRoot $NewDeploy` clears
the managed cooldown, outage and probation state for every service (API,
worker, configured web chat and dependencies) even when no new process is
running, so the old
snapshot can start immediately. Run `-StopManaged` before `-Resume`/`-Run`
even when the new start failed before launching anything. After
`-StopManaged`, run `-CheckStart -DeploymentRoot $OldDeploy` (read-only) and
require `Service supervision start check: Ready` before `-Run`.

### 7.1 Code rollback to `deploy-f6caf1a` (no database restore; 0122 needs 7.1.1)

Use `$Supervisor` (the new snapshot's script) for every step: the live root
script lacks `-StopManaged` and cannot update a task owned by another snapshot.
The rollback target is `deploy-f6caf1a`; `deploy-fc7d810` and `deploy-2f1b209`
are older fallback snapshots covered by the same steps below. Older rollback
snapshots (`f6caf1a`, `fc7d810`, `2f1b209`) lack `-Scheduled` and the
manual-stop marker, so `-Install -DeploymentRoot $OldDeploy` and scheduled
handover refuse clearly: uninstall the periodic task with the NEW snapshot's
`$Supervisor -Uninstall -DeploymentRoot $NewDeploy` while supervision is
paused and before `-Resume` (do not leave a task pointing at the old
snapshot). Older rollback snapshot notes: old `2f1b209` scripts predate web
chat and **cannot stop a web-chat process**; you must stop it with the NEW snapshot's `$Supervisor -StopManaged`
while supervision is paused, before
pinning the old deployment. That command includes the verified web-chat role
for every target, then the check below proves nothing of ours still listens
on port 3220 before pinning `$OldDeploy` with `-PinDeployment` runs. Anything
foreign on 3220 is preserved, never killed.
Resume **before** `-Run`; while the shared pause file exists, `-Run` returns
`Paused` without starting anything. The periodic supervision task is **not
required** for rollback. If the optional task was installed in 5.6, remove it
with the NEW snapshot's `$Supervisor -Uninstall -DeploymentRoot $NewDeploy`
only after the owner agrees, while supervision is still paused and before
`-Resume`; do not update it to an older snapshot (install refuses targets
without `-Scheduled`/manual-stop support). The required rollback below does
not depend on the task. `-StopManaged` records the durable manual-stop marker,
so any scheduled pass that runs between `-Resume` and the manual `-Run` stays
`Stopped` (a scheduled handover preserves `-Scheduled`) and cannot start old or
new code; only the explicit manual `-Run` below clears the stop marker. When
supervision is removed, the old snapshot runs only through the explicit manual
`-Run` (using the new `$Supervisor` with `-DeploymentRoot $OldDeploy`) and the
old snapshot's own `start.ps1`; do not re-register the periodic task until a
newer snapshot with `-Scheduled` and manual-stop support is pinned.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Pause -DeploymentRoot $NewDeploy -PauseReason "rollback to f6caf1a"
```
Pass condition: exit `0` and output `Service supervision pause: Paused` or
`AlreadyPaused`.

```powershell
$newPids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*$NewDeploy*" -and $_.CommandLine -match 'main\.js"?\s+(api|worker)\s*$' } |
  Select-Object -ExpandProperty ProcessId)
if($newPids.Count -ne 2){ throw "Expected 2 new API/worker processes, found $($newPids.Count)" }
& $Pwsh -NoLogo -NoProfile -File $Supervisor -StopManaged -DeploymentRoot $NewDeploy
```
Pass condition: exit `0` and output `Service supervision stop: Stopped
(api:<pid>, worker:<pid>)` (with `web-chat:<pid>` appended when configured web
chat was running) or `Service supervision stop: NotRunning ()`. `-StopManaged`
always includes the verified web-chat role, so rolling back to an older
snapshot without web chat cannot leave an orphan page process.

```powershell
$aliveNew = @($newPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if($aliveNew.Count -ne 0){ throw "New PIDs still alive: $($aliveNew -join ', ')" }
$newRemaining = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*$NewDeploy*" -and $_.CommandLine -match 'main\.js"?\s+(api|worker|web-chat)\s*' })
if($newRemaining.Count -ne 0){ throw 'New deployment API/worker/web-chat still running' }
$apiListeners = @(Get-NetTCPConnection -State Listen -LocalPort 3210 -ErrorAction SilentlyContinue)
if($apiListeners.Count -ne 0){ throw 'API port 3210 is not free' }
$oursOn3220 = @(Get-NetTCPConnection -State Listen -LocalPort 3220 -ErrorAction SilentlyContinue | Where-Object {
  $owner = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$_.OwningProcess) -ErrorAction SilentlyContinue
  $owner -and $owner.CommandLine -match 'main\.js"?\s+web-chat\s+start'
})
if($oursOn3220.Count -ne 0){ throw 'A Media Manager web chat process still listens on 3220' }
```
Pass condition: exit `0` with no output; every recorded new PID is gone, no
`$NewDeploy` API/worker/web-chat process remains, no Media Manager web-chat
process of any snapshot listens on port `3220`, and port `3210` has no
listener from the new deployment. Only after this check passes, pin the old
deployment (the old scripts cannot stop web chat):

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -PinDeployment -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` and output `Service supervision deployment pinned:
<OldDeploy> ...`; its `pinnedAtEpochSeconds` becomes newest, so sign-in
resolves it.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Resume -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` and output `Service supervision resume: Resumed` (or
`NotPaused` if already resumed).

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -CheckStart -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` and output `Service supervision start check: Ready`.
This read-only check runs after `-StopManaged` cleared cooldown/outage state
and before the old snapshot starts; if it fails, stop and fix the reported
conflict, port, dependency or missing file.

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
$rollbackMarkers = @"
BEGIN;
UPDATE acquisition_steps SET state='prestopped',changed=now()
WHERE state IN ('preparing','predownloading') AND error IN ('OWNER_PAUSED','APP_STOPPED');
UPDATE acquisition_steps SET state='failed',changed=now()
WHERE state IN ('planned','downloading','checking','staging') AND error IN ('OWNER_PAUSED','APP_STOPPED');
UPDATE searches SET phase='searching',due=now(),changed=now()
WHERE phase='processing' AND enabled;
COMMIT;
"@
& $Psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U manager -d postgres -c $rollbackMarkers
if($LASTEXITCODE -ne 0){ throw 'Rollback marker SQL failed' }
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```
Pass condition: exit `0`. This neutralizes new `OWNER_PAUSED`/`APP_STOPPED`
active steps so old `2f1b209` cannot restart a stopped torrent, and returns
`processing` searches to `searching` so old `due()` processes them.

```powershell
& $Pwsh -NoLogo -NoProfile -File $Supervisor -Run -DeploymentRoot $OldDeploy
```
Pass condition: exit `0` with dependencies `Adopted` and old api/worker
`Probation` (PID values printed). `-Run` uses the new supervisor script with
`-DeploymentRoot $OldDeploy`, so it loads `PROWLARR_KEY` from the shared
`.runtime\indexer\config.xml` before starting the old worker. Because the old
snapshot has no web chat server, the new supervisor skips web chat even if
`WEB_CHAT_ORIGIN` remains in the shared `.env`, and reports the skip; no
orphan web-chat process is left behind.

**PID record format after rollback.** Old `2f1b209` scripts read the new
two-line PID files as invalid. After the rollback `-Run` above (which uses the
new supervisor and writes two-line PID files), run the old snapshot's
`scripts\start.ps1` once. Alternatively run old
`scripts\service-supervisor.ps1 -Run -DeploymentRoot $OldDeploy` (add
`-IncludeKomgaRelay` if the relay is opted in). For each running service whose
listener/process identity is verified, old
`Start-RecoveryService` treats the new-format PID file as invalid and rewrites
it as a bare number (`PidRepaired: true`). Do not hand-edit PID files.

```powershell
& $Pwsh -NoLogo -NoProfile -Command ". '$Recovery'; Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot '$Live'"
```
Pass condition: exit `0` and prints `$OldDeploy`. Then verify health with the
bounded wait in 5.5 and section 6.1, migration max (for this candidate
`0132_comic_choice_size.sql`; after 7.1.1 it is the highest
remaining applied migration, not `0122`), counts/monitors intact, no new
errors, and the Prowlarr check in 6.4. Old `2f1b209` code runs against additive
migrations (`0118`, `0119`, `0120`, `0121`, `0123`, `0125`, `0126`, `0127`, `0128`, `0129`, `0130`, `0131`, `0132`)
because old `State.migrate()` ignores extra rows/columns and old queries name
explicit columns; do not drop the new tables, columns or index. No database
restore is needed for this candidate. If a later candidate includes
`0122_saviour_collection_boundary.sql` (or any migration that changes an
existing verified edition boundary), run 7.1.1 before starting old code;
otherwise old `main.js migrate`/`syncAllVerifiedEditions` throws
`EDITION_CONFLICT`. The new snapshot directory stays intact for inspection;
remove it only after owner acceptance `[OWNER]`.

### 7.1.1 Rollback SQL for verified-edition boundary migrations (e.g., 0122)

`0122_saviour_collection_boundary.sql` changes existing edition
`saviour-collection-v01` from `last_unit=6` to `5`. Old `838f032` bundles data
that still says `6`, so `syncVerifiedEditions`/`syncAllVerifiedEditions` raises
`EDITION_CONFLICT` on `comic:saviour-1989` (old `main.js migrate` exits `1`;
old `State.put` for that title fails; old worker startup itself stays alive
until a Saviour update). Extra Saga/Berserk editions do not conflict because
old bundled data has no series entry for them. Before starting old code, run
this exact rollback SQL on the live database (after stopping new API/worker):

```powershell
$env:PGPASSWORD = ((Get-Content -LiteralPath "$Live\.env" | Where-Object { $_ -match '^PGPASSWORD=' } | Select-Object -First 1) -replace '^PGPASSWORD=','')
$rollbackSql = @"
BEGIN;
UPDATE editions SET last_unit = 6 WHERE title='comic:saviour-1989' AND id='saviour-collection-v01' AND first_unit=1 AND last_unit=5;
DELETE FROM migrations WHERE name='0122_saviour_collection_boundary.sql';
COMMIT;
"@
& $Psql -X -q -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U manager -d postgres -c $rollbackSql
if($LASTEXITCODE -ne 0){ throw 'Rollback SQL failed' }
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Expected: exit `0`; `saviour-collection-v01` is back to `last_unit=6`; the
`0122` ledger row is removed so a later re-upgrade re-applies `0122` (new code
`migrate` then sets `last_unit=5` again and syncs Saga/Berserk without
conflict). No other data is deleted; extra Saga/Berserk editions remain and old
code ignores them. Do not edit `0122` or `data/verified-editions.json`. Verify
old `main.js migrate` prints `Ready` and old `State.put` for Saviour/Saga/
Berserk succeeds before starting old services.

### 7.1.2 Rollback notes for 0129_book_feed_budget.sql

`0129_book_feed_budget.sql` is additive: it only creates the
`book_feed_budget` table and its window index. Old code ignores the table, so
normal code rollback needs no SQL and no database restore. If the owner wants
to remove it after rolling back, stop API/worker and run
`DROP TABLE IF EXISTS book_feed_budget;` and
`DELETE FROM migrations WHERE name='0129_book_feed_budget.sql';` in one
transaction; this only discards monitor request-budget counters and never
touches media, requests, follows or monitors.

### 7.1.3 Rollback after import moves (0130)

Old `2f1b209` ignores `import_moves` and `moved_to` and expects a
pre-publication source in `Downloads/Complete`; a moved-but-unpublished item
therefore fails with `ENOENT`. Before starting old code, stop the new API/worker
(and configured web chat; `-StopManaged` covers all of them) in 7.1 and drain
or finish moves first. Check for any still-open intents:

```powershell
$openSql = @"
SELECT id,asset,source,target,state,error,leftover_source,updated
FROM import_moves WHERE state<>'done' ORDER BY updated;
"@
& $Psql -X -q -w -A -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c $openSql
```

Expected: no rows. If rows remain, do not start old code yet; let the new
worker finish them, or for each row apply the recovery below. Also list
moved-but-unpublished assets:

```powershell
$movedSql = @"
SELECT a.id,a.state,a.filename,s.source_name,s.moved_to,im.state AS move_state
FROM assets a JOIN sources s ON s.asset=a.id
LEFT JOIN import_moves im ON im.asset=a.id
WHERE s.moved_to IS NOT NULL AND a.state NOT IN ('available','published') AND a.filename IS NULL;
"@
& $Psql -X -q -w -A -F '|' -h 127.0.0.1 -p 15432 -U manager -d postgres -c $movedSql
```

The `a.filename IS NULL` filter excludes items already published to the
Library: `worker.ts` sets `filename` when it publishes an asset (around line
266), and a later verification failure only changes the state to `retry` or
`held` (around line 345) while leaving `filename` set. Those Library files must
never be moved back; only unpublished moved sources may be returned to
`Downloads/Complete`.

For each returned row, verify the target SHA-256 equals the recorded
`sources.hash`/`import_moves.sha256`. If the target exists and the source is
missing, move the target back to its `import_moves.source` path (same-volume
atomic rename), then clear the pointer:

```sql
UPDATE sources SET moved_to=NULL,moved_at=NULL WHERE asset='<asset-id>';
UPDATE post_transfers SET moved_to=NULL WHERE asset='<asset-id>';
UPDATE acquisition_steps SET moved_to=NULL WHERE asset='<asset-id>';
UPDATE import_moves SET state='rolled_back',updated=now() WHERE asset='<asset-id>';
```

If both source and target exist, leave both and use the source. If neither
exists, restore the source from backup before starting old code. Never delete
Library files for `available`/`published` assets; old code serves them from
`assets.filename`. Re-upgrading later ignores `rolled_back` rows and reconciles
only open intents.

### 7.2 When a database restore is needed

A database restore is **not** needed for the normal code rollback above when
schema changes are additive (`0118`, `0119`, `0120`, `0121`, `0123`, `0125`,
`0126`, `0127`, `0128`, `0129`, `0130`, and any later additive migrations) or an edition boundary
change is reverted with the exact rollback SQL in 7.1.1 (`0122`). It **is**
needed only if:

- a candidate migration modified or deleted existing tables/columns or corrupted
  existing data (check `git diff 2f1b209 <candidate> -- migrations/`);
- new code wrote bad data into existing tables, or the owner chooses to discard
  all data written since the backup;
- a migration failed and left the schema inconsistent (verify with `psql`; the
  normal `State.migrate` transaction should roll back).

If a restore is required: stop API/worker with `-StopManaged`, then stop the
managed development data services with `.\scripts\infra.ps1 -Stop` (only after
API/worker are stopped; this leaves media and Plex untouched). Follow
`docs/BACKUP-RECOVERY.md` "Manual recovery procedure" exactly: preserve the
current `.runtime\pg` cluster privately, create a fresh cluster, restore the
verified dump with `pg_restore -w --exit-on-error --single-transaction
--no-owner --no-privileges -h 127.0.0.1 -p 15432 -U manager -d <fresh-database>
<dump-file>` (backup verification may be run from `$Live` or the pinned
snapshot root; only a `.runtime` junction resolving to `$Live\.runtime` is
accepted, and backups are written only into the real `.runtime\backups`),
verify the inventory against the manifest, cut over, then start
with `.\scripts\start.ps1` (or `$Supervisor -Run`; both load `PROWLARR_KEY` from
`.runtime\indexer\config.xml`; never start API/worker with `node` directly or
with `.runtime\reload-*.ps1`) and check `.\mm.ps1 diag health`. **Data written
since the backup is lost** (assets, steps, searches, requests, progress,
monitors, comic intakes, and any other database rows); media files on `D:` are
not part of the database backup and are not deleted. Restore requires owner
approval `[OWNER]`.

## 8. What only a real reboot or crash test can prove

The following were **not** verified live in this change and must be observed
during/after the deployment:

- If the optional task was installed in 5.6: Task Scheduler actually runs
  `MediaManager.ServiceSupervision` every 5 minutes under the
  `Interactive`/`Limited` principal with the windowless
  `conhost.exe --headless` action, 10-minute execution limit, below-normal
  priority, no visible window/focus change, and registration works without
  elevation (or needs an elevated shell). Because headless conhost reports
  `LastTaskResult` `0`, verify the real outcome in
  `.runtime\service-supervision.last-run.json`/`-Status`; a healthy cycle must
  leave `.runtime\service-supervision.fast.json` and not re-hash pinned files.
- WMI/CIM detached launch works under the Task Scheduler principal.
- If the optional task was installed: killing the API, worker, PostgreSQL,
  Memurai, Komga, qBittorrent, Prowlarr, FlareSolverr, or the relay is detected
  on a later cycle and recovered within cooldown/probation bounds. **Without
  the optional periodic task, a crashed API or worker is not restarted
  automatically**; the sign-in task only runs at logon, so recovery requires a
  manual `-Run` or `start.ps1`.
- Reboot **with sign-in**: sign-in task resolves the newest pinned snapshot and
  starts services; periodic supervision then runs only if the optional task was
  installed.
- Reboot **without sign-in**: nothing starts automatically because the task
  principal is `Interactive` and no autologon/service account is configured.
- Drive `D:` absent at sign-in/reboot: startup waits boundedly and fails without
  starting services; supervision fails closed before any action; existing
  API/worker media writes fail with `VOLUME_OFFLINE`.
- Jellyfin is **not** in periodic supervision (documented residual; the
  user-modified `jellyfin.ps1` is untouched). If Jellyfin dies after sign-in it
  stays down until the next sign-in or manual `start.ps1`/`jellyfin.ps1`.
- Plex is external and not managed by these scripts.
- The 10-minute error observation, live backup/restore verification, migration
  rehearsal on the live cluster, the Prowlarr key check (6.4), and the harmless
  chat request are live-only.

