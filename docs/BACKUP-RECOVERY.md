# Private PostgreSQL backup and restore verification

## Status and scope

This change adds opt-in private PostgreSQL backup and restore-verification tooling:

- `scripts/backup-recovery.ps1` — shared PowerShell library. Dot-sourcing it defines functions only; it touches no database, file, service or setting until an operator action calls it.
- `scripts/backup.ps1` — explicit operator CLI. It requires `-Action Backup` or `-Action VerifyRestore`; there is no default action and nothing calls it from startup, launchers, workers or tests.
- `tests/backup.test.ts` — offline synthetic checks. Every PowerShell scenario runs over stdin with in-memory streams, synthetic tool responses, synthetic paths, synthetic drive/disk data and no temporary files.

**Offline-verified only.** No actual backup, restore, database connection, runtime file, secret, private log, media, download, live service, host setting, After Hours file, launcher, Jellyfin change, merge or push was performed for this change. Live acceptance is still open and is listed as an operator checklist below. The tool never restores into the active database and never performs a production recovery.

## Safety behavior

### Database identity and connection overrides

The tool talks only to the workspace-local development cluster at fixed identity:

| Setting | Expected value |
| --- | --- |
| Host / port | `127.0.0.1` / `15432` |
| User | `manager` |
| Source database | `postgres` |
| Server data directory | `<repository>\.runtime\pg` |
| Recovery state | primary (`pg_is_in_recovery()` is `false`) |

Before a backup or restore write, a read-only `psql` identity query checks the server-reported database, user, address, port, data directory and primary state. Restore verification also checks the fresh target's identity after creating it.

Every `PG*` environment variable except `PGPASSWORD` is rejected by name before any tool call (`PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGSERVICE`, `PGSERVICEFILE`, `PGOPTIONS`, `PGSSLMODE`, `PGPASSFILE`, etc.). The error names the rejected variable and never prints its value. If both the process environment and `.env` supply `PGPASSWORD` with different values, the tool fails closed with `Database credential conflict`. Connection parameters are always passed as explicit `-h`, `-p`, `-U`, `-d` arguments; no connection URI or caller-supplied `--dbname` is accepted. The native process adapter also clears all `PG*` variables from the child environment and sets only `PGPASSWORD` there.

### Credentials and redaction

The password comes from the process `PGPASSWORD` or the local ignored `.env` entry matching `PGPASSWORD=<64 hex>`. There is no password CLI argument and no password in tool arguments, manifests, summaries, logs or process command lines. Every library and CLI error passes through `ConvertTo-BackupRedactedText`: it removes the literal secret and its URI-escaped form, `postgres://` and `postgresql://` userinfo passwords, `PGPASSWORD=`/`password=`/`sslpassword=`/`passfile=` assignments, and Bearer tokens, then bounds the message to 1,500 characters. Tests inject secrets into every tool error path and assert that neither the error nor the manifest/summary contains the secret.

### Disk and volume checks before writes

Before creating a backup file or a restore target database, the destination must pass all of these checks:

- Repository root, `.runtime`, `.runtime\pg` and (when present) `.runtime\backups` exist as containers, are not reparse points/junctions/symlinks, have no link type, and match their canonical paths.
- The drive/volume state reports the same root as the repository, `DriveType=Fixed`, `HealthStatus=Healthy`, `FileSystem=NTFS`, a non-empty `UniqueId`, and a positive size.
- The disk is internal and solid-state: `MediaType=SSD`, `BusType` in `NVMe, SATA, RAID, SCSI, SAS`, a non-empty serial number and `HealthStatus=Healthy`.
- Free space is at least the read-only `pg_database_size()` estimate (or manifest `databaseBytes` for restore verification) plus the 20 GiB default reserve (`MinimumFreeBytes` overridable only in library calls/tests).

Failures occur before directory creation, file opening, `pg_dump` or `CREATE DATABASE`. Backup artifacts stay under `<repository>\.runtime\backups`, which is ignored by `.gitignore` (`/.runtime/` and `*.dump`), on the internal SSD. Private file permissions ultimately inherit the user profile ACL; verify them during live acceptance.

### Unique exclusive backup paths and no overwrite

A backup is two sibling files:

- `media-manager-<UTC yyyyMMddTHHmmssfffZ>-<32 lowercase hex random>.dump`
- `media-manager-<same stamp and id>.manifest.json`

Both paths are opened with `FileMode.CreateNew`, `FileShare.None`. An existing path or collision fails closed with `refusing to overwrite`; existing bytes are preserved. The dump is streamed from `pg_dump` stdout into the already-exclusively-created stream, so the tool never lets `pg_dump` replace a file. On any failure the tool closes streams and removes only files it created in that invocation, with five bounded attempts and 100 ms between attempts. If removal cannot be confirmed, the error lists the pending partial paths; pre-existing files are never removed.

### Bounded waits and native tool invocation

- PostgreSQL tools are resolved only from `<repository>\.tools\pgsql\bin\{psql,pg_dump,pg_restore}.exe`; missing tools fail closed.
- `psql` runs with `-X -q -w -v ON_ERROR_STOP=1` plus explicit connection flags, `-A -t -F | -c`. Identity and existence queries set `statement_timeout=5000`; table inventory sets `statement_timeout=30000`. `-X` ignores `.psqlrc` and `-w` never prompts.
- `pg_dump` runs `-Fc -w --no-owner --no-privileges --lock-wait-timeout=<LockTimeoutMilliseconds>`, default lock wait 15,000 ms, writing custom format to stdout.
- `pg_restore` runs `-w --exit-on-error --single-transaction --no-owner --no-privileges` reading the verified dump stream from stdin.
- Every tool call has a process timeout (`-TimeoutSeconds`, default 900, CLI range 1–3,600). On timeout the native adapter kills the client process, waits at most five seconds, returns `TimedOut=true`, and the library fails closed. The library also treats any non-zero exit code as a failure with redacted stderr.
- Restore target cleanup uses an ordinary `DROP DATABASE IF EXISTS "<target>"` with bounded retries (default five attempts, 200 ms apart) and confirms the target is absent before reporting `Cleaned=true`. It never forces removal and never terminates sessions; if a session or error blocks the drop, the target is preserved and reported as cleanup needed with its validated name.

### Restore verification: fresh disposable targets only

`Invoke-BackupRestoreVerification` (`-Action VerifyRestore`) never restores into the active database or any pre-existing database:

1. The manifest must be a direct child of `<repository>\.runtime\backups`, match the strict manifest leaf name, be a non-reparse leaf, be at most 1 MiB, and be valid UTF-8 JSON. Its filename must match its `dumpFile`. The manifest schema, format, creation time, dump name/size/SHA-256, database size, fixed source identity/data directory, table list, row counts, per-table digests and inventory fingerprint are all validated.
2. The dump must exist as a non-reparse leaf beside the manifest; its actual byte length and SHA-256 must equal the manifest values before any database write. The same open read stream is reset to position zero and passed to `pg_restore`, avoiding a check/use gap.
3. The disk/volume checks above run again, then the active source server identity is checked.
4. The target name must match `^mm_restore_verify_[a-f0-9]{32}$` (random 128-bit default) and must differ from `postgres` and the manifest source database. The CLI always generates this name; the library accepts an explicit target only in the same strict format.
5. A read-only `pg_database` query must report the target absent. If it exists, the tool refuses before creating or restoring anything.
6. The tool creates `CREATE DATABASE "<target>" TEMPLATE template0` (no other statements in that `psql -c` call), records that this run issued the create, then verifies **target** server identity, zero other sessions on the target, and zero tables in schema `public` before restore. A pre-existing, non-empty, shared or unidentified target fails closed. Creation alone never authorizes cleanup: if the target identity is unknown or any post-create preflight check or query fails, the target is preserved and the error reports cleanup needed with the validated target name.
7. `pg_restore` restores with `--exit-on-error --single-transaction`; any error rolls back and fails closed.
8. The restored database's `public` table list, row counts and per-table content digests are recomputed and compared with the manifest inventory and fingerprint. Differences fail closed with only structural details (for example `content digest differs for items`), never row contents.
9. In `finally`, cleanup runs only if this run created the target **and** positively established it as a fresh safe disposable target (matching target identity, zero other sessions, zero tables in `public`). Cleanup issues only an ordinary `DROP DATABASE IF EXISTS "<target>"` with bounded retries (default five attempts, 200 ms apart) and verifies that it is gone. It never forces removal and never terminates sessions, and it never drops pre-existing or failed-create targets. If the ordinary drop is blocked or unconfirmed, the verified result is not returned as success: the tool preserves the target and reports cleanup needed with the safe target name. If the original restore failed and cleanup also failed, the error reports both. The active `postgres` database and any pre-existing target are never dropped.

### Restored content inventory

For every table in schema `public` (sorted by ordinal name, required to include `migrations`), the tool records:

- `name`, `rows` from `count(*)`, and `digest` from `coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '')`, i.e. a deterministic content digest of each row's full text representation. Empty tables have `digest: ""`; non-empty tables have a 32-character lowercase MD5 hex digest.
- A SHA-256 `fingerprint` over the canonical `name|rows|digest` lines joined by `\n`.

Table names are limited to `^[A-Za-z_][A-Za-z0-9_]{0,62}$`; unsupported names fail closed before writes.

## Manifest (`media-manager-backup-v1`)

```json
{
  "schema": "media-manager-backup-v1",
  "createdAt": "2026-12-19T12:00:00.000Z",
  "format": "pg_dump-custom",
  "dumpFile": "media-manager-20261219T120000000Z-<32hex>.dump",
  "dumpBytes": 12345,
  "dumpSha256": "<64 lowercase hex>",
  "databaseBytes": 67890,
  "source": {
    "host": "127.0.0.1",
    "port": 15432,
    "user": "manager",
    "database": "postgres",
    "dataDirectory": "<repository>\\.runtime\\pg"
  },
  "inventory": {
    "tables": [{ "name": "migrations", "rows": 2, "digest": "<32 lowercase hex or empty>" }],
    "fingerprint": "<64 lowercase hex>"
  }
}
```

The manifest contains no credentials, environment dump, connection URI or row data. It is integrity-checked by its own schema/inventory fingerprint and by verifying the dump SHA-256, but it is not digitally signed: keep it with the dump in private trusted storage.

## Commands

Run from the repository root with the bundled tools present under `.tools` (see `scripts/bootstrap.ps1` / `. ./scripts/env.ps1`). These commands are opt-in and were **not** executed during this change.

```powershell
./scripts/backup.ps1 -Action Backup
./scripts/backup.ps1 -Action VerifyRestore -ManifestPath .runtime\backups\media-manager-<stamp>-<id>.manifest.json
```

Optional: `-TimeoutSeconds` (1–3600, default 900) and `-LockTimeoutMilliseconds` (1000–300000, default 15000). The CLI prints a JSON summary on success and exits 1 with a redacted error on failure. `-Action Backup` rejects `-ManifestPath`; `-Action VerifyRestore` requires it.

## Manual recovery procedure (documented, not automated)

The tool intentionally has no command that restores into production. Recovery is a manual, owner-approved maintenance procedure that preserves existing data:

1. Confirm the chosen manifest and `.dump` are from a trusted private location. Recompute the dump SHA-256 externally and compare it with `dumpSha256`; confirm the manifest fingerprint/schema. Keep the only good copy unchanged; work from copies for any failure drill.
2. Stop workers, API and anything writing PostgreSQL. Stop the development data services with the existing documented command only after confirming no writers (`./scripts/infra.ps1 -Stop`). Do not delete, format or overwrite the existing `.runtime/pg` cluster. Preserve it by making an owner-approved private copy/hold on the internal SSD before any cutover. Leave ExtHDD media, Plex and unrelated services untouched.
3. Verify the internal SSD and free space. Never place backup/restore files on unexpected removable or network volumes.
4. Prepare a **fresh** isolated PostgreSQL cluster in a new private path using the portable tools, with the same loopback port `15432`, user `manager` and local credential from `.env`. Never restore over the old live cluster, and never run `pg_restore` into an existing active database.
5. Restore the custom dump into the fresh cluster with `pg_restore -w --exit-on-error --single-transaction --no-owner --no-privileges -h 127.0.0.1 -p 15432 -U manager -d <fresh-database> <dump-file>`. The dump omits ownership and privileges by design; grants are the operator's responsibility if the deployment changes.
6. Verify the fresh cluster's public table list, `migrations` rows/hashes, row counts and inventory digest/fingerprint against the manifest and the source backup. Only after independent verification and with the old cluster preserved, perform the approved cutover to the new cluster, start services with `./scripts/start.ps1` and check `./mm.ps1 diag health`. After cutover, `./scripts/backup.ps1 -Action VerifyRestore` can verify a backup against the replacement workspace cluster because the identity assumes `<repository>\.runtime\pg` on loopback `15432`.
7. Keep the old cluster and a private off-host copy until owner acceptance. Redis/BullMQ state is disposable delivery and is not restored; media is not part of this backup.

## Limitations

- Windows PowerShell 5.1/7 only; depends on Windows paths, `Get-Volume`, `Get-Partition`, `Get-Disk`, bundled Windows `pgsql` executables, and the workspace `.runtime` layout. Linux/NAS, Docker Compose and external clusters are unsupported and untested.
- Backups live only under `<repository>\.runtime\backups`. There is no scheduling, retention/pruning, encryption at rest, compression tuning beyond `pg_dump -Fc`, off-host replication, WAL archiving/PITR, incremental/differential backup, or automatic integrity scrubbing. Operators must copy backups privately and manage retention.
- Only the `postgres` database of the local cluster is backed up. Roles/global objects, tablespaces, ownership and privileges are not captured (`--no-owner --no-privileges`); Redis/BullMQ queues, media files, ExtHDD/Plex state, Komga/Jellyfin/qBittorrent/Prowlarr state are out of scope.
- The inventory and `pg_dump` run as separate read connections without exported snapshots. The tool does not quiesce writers. Concurrent writes between inventory and dump can make restore verification fail closed; stop or quiesce writers for deterministic backup acceptance. A failed verification is safe but costs another backup attempt.
- Per-table inventory uses an MD5 aggregate over full row text in PostgreSQL. It is bounded by the 30-second statement timeout and can time out or consume memory on very large tables; there is no progress streaming or partial inventory.
- Cleanup uses an ordinary `DROP DATABASE IF EXISTS` (never forced, no session termination) only for the random disposable `mm_restore_verify_<32hex>` target that this run created and positively established through preflight. A killed client can leave a server backend briefly; bounded retries then confirm absence or preserve the target. If cleanup is unconfirmed, the target is reported as cleanup needed with its safe target name for manual inspection and removal.
- The manifest is not signed or authenticated and the dump is not encrypted by this tool; an attacker with write access to the private backup directory could replace both dump and manifest. Protect `.runtime/backups` and off-host copies.
- The native process adapter (`Invoke-BackupTool`) and Windows drive adapter (`Get-BackupDriveState`) are offline-parser-tested and not live-exercised in this change; all behavior tests mock them to prove library guards, branching, redaction and bounded cleanup. Live acceptance must confirm actual `pg_dump`/`pg_restore`/`psql` flags and Windows Storage output on this host.
- Timeouts kill the local client process, not necessarily a remote server backend; `pg_restore --single-transaction` and target cleanup handle the rest. Tool timeouts are bounded but a large database can legitimately exceed the default 900 seconds; choose the timeout deliberately during acceptance.
- The CLI reads `.env` for the local `PGPASSWORD` (`64` hex) only. Other credential stores, password files and service files are intentionally rejected.

## Live acceptance checklist (not executed here)

Do not run live acceptance without owner approval and a maintenance window. Use only the local development cluster with verified backup copies; never delete old data.

- [ ] Confirm clean worktree/commit contains only `scripts/backup*.ps1`, `tests/backup*.test.ts`, `docs/BACKUP-RECOVERY.md`; confirm no runtime, credentials, media or private logs are staged.
- [ ] Verify `.tools\pgsql\bin\psql.exe`, `pg_dump.exe`, `pg_restore.exe` exist and `pg_dump --version` is compatible with the server.
- [ ] Verify the workspace volume is the internal fixed healthy NTFS SSD with expected identity and at least DB size + 20 GiB free. Confirm `.runtime\backups` is absent or private (only owner/System/Administrators via `icacls`), is not a reparse point, and is ignored by Git.
- [ ] Confirm only `PGPASSWORD` is present among `PG*` environment variables and `.env`; confirm no `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGOPTIONS`/`PGSERVICE` overrides and no credential conflict.
- [ ] For deterministic verification, stop or quiesce worker/API writers, or accept that concurrent writes cause a safe verification failure. Record current active database migration list/counts and health before starting.
- [ ] Run `./scripts/backup.ps1 -Action Backup` (on PowerShell 7 and, if approved, Windows PowerShell 5.1). Confirm exit 0, JSON summary, exactly one new `.dump` and one new `.manifest.json` in `.runtime/backups`, and no earlier file changed.
- [ ] Independently verify `dumpBytes` and `dumpSha256` against the files; inspect the manifest source identity/dataDirectory, inventory fingerprint and table list; confirm no password/URI secret appears in stdout, stderr, manifest or process arguments; confirm the backup directory ACL is private.
- [ ] Confirm the active `postgres` database identity, migration rows and counts are unchanged; resume writers only when satisfied.
- [ ] Run `./scripts/backup.ps1 -Action VerifyRestore -ManifestPath <that manifest>`. Confirm exit 0, `"Verified":true`, `"Cleaned":true`, target name matches `mm_restore_verify_<32hex>`, and no secret appears in output.
- [ ] Before/after target queries: `SELECT datname FROM pg_database WHERE datname LIKE 'mm_restore_verify_%'` returns no target; active `postgres` migration/content counts are unchanged; `./mm.ps1 diag health` remains healthy; free space returns to expected level.
- [ ] On a disposable copied backup only (never the only good copy), confirm tampered checksum/manifest fails before `CREATE DATABASE`/`pg_restore`; confirm a pre-existing target name is refused and preserved with zero `DROP`; confirm post-create unexpected sessions/tables, unknown identity or query errors preserve the target and report cleanup needed with the safe target name with zero `DROP`; confirm `PGHOST` override is rejected before writes and error text is redacted; confirm ordinary bounded cleanup never forces removal or terminates sessions and reports the residual target rather than claiming success when blocked.
- [ ] Test both shells' parser/format path and confirm one backup plus restore-verification cycle works under each approved shell; record timings and whether the default timeout/lock timeout needed adjustment.
- [ ] Keep the manifest, dump, hashes, timings, cleanup query output and acceptance outcome in the private operator record; update shared recovery notes only through the lead. Keep a private off-host copy and never commit backup contents.

## Offline verification

Tests run each scenario through the selected shell's stdin; every file, stream, tool result, volume/disk, clock, GUID and sleep is synthetic and in-memory. No temporary files, real backups/restores, connections, services or host settings are used.

```powershell
# Windows PowerShell 5.1
$env:BACKUP_TEST_SHELL='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
node --test tests/backup.test.ts

# PowerShell 7 (bundled path if available)
$env:BACKUP_TEST_SHELL='<repo>\.tools\pwsh\pwsh.exe'
node --test tests/backup.test.ts
```

Covered offline cases: credential redaction and URI/password patterns; every connection-override rejection, missing/conflicting credentials; deterministic inventory fingerprint and target-name validation; backup success with explicit flags, identity query, inventory, exclusive dump/manifest and no secret; collision/overwrite refusal preserving existing bytes and unique second path; preflight failures for USB, exFAT, HDD, removable, free-space, reparse, identity, query redaction, table name and override before any file/directory/`pg_dump`; dump failure/timeout/permission cleanup, bounded retry exhaustion and pre-existing manifest preservation; restore success with fresh-target creation order, fresh session/table checks, byte-identical stream restore, inventory verification and ordinary target drop; refusal of pre-existing, active, malformed, short and failed-create targets with zero `DROP`; post-create session/table/identity/query preflight refusals preserving the target with zero `DROP` and cleanup-needed reporting with the safe target name; tampered manifest, checksum, size, path escape, wrong leaf and schema rejection before target creation with zero `DROP`; restore failure/content mismatch redaction with ordinary target drop; bounded ordinary drop retry success, drop exhaustion, and restore-failure-plus-cleanup-failure reporting; assertions that issued SQL never contains `FORCE` or session termination; PowerShell parser checks for both scripts.

Scoped checks run for this change and results are reported in the handoff: `tests/backup.test.ts` succeeded under PowerShell 7.7.1 and Windows PowerShell 5.1; scoped `tsc --noEmit --strict` and `biome lint tests/backup.test.ts` succeeded.
