# Service recovery and NAS preparation

This change hardens local startup and restart for the project scripts. It is offline-verified only: no real service was started, restarted, stopped, downloaded, or exposed, and no media, drive, host setting, autostart entry, firewall rule, or After Hours file was changed. Jellyfin (`scripts/jellyfin.ps1`) and After Hours scripts remain outside this change; master has pending Jellyfin edits.

## Production behavior

`scripts/service-recovery.ps1` is a shared PowerShell library. Startup is idempotent per service:

- A per-service named mutex prevents two launchers from racing to create duplicate processes.
- Listener services verify that every listener is loopback (`127.0.0.1` or `::1`), has one owning process, and that the owner matches the expected executable path and required command-line tokens before adopting it.
- A healthy managed service is preserved. A missing, corrupt, or stale PID file that points at a reused unrelated PID is repaired atomically to the verified owner. The unrelated process is never stopped.
- A listener owned by a foreign process, an exposed listener (`0.0.0.0`, etc.), or duplicate managed processes fail safely before any start or stop. Existing processes are preserved.
- When no listener exists, an existing managed process that is still starting is waited on until healthy and then adopted. If it exits, normal startup continues. If it stays unhealthy past the bounded wait, only that verified managed process is stopped and one fresh start is attempted.
- A launched process is checked for both identity and readiness on every bounded attempt. Ready means: loopback listener owned by that process, plus an optional service probe (HTTP status, API check, or configuration check). Process-only services (`worker`) require several consecutive live checks.
- If a newly launched process exits, times out, reports a fatal probe failure, or a foreign listener wins the port, only the newly launched process is stopped if its identity still matches, its PID file is removed only when it still points to that PID, and startup fails with the reason.
- Existing healthy processes are never killed when a later probe/configuration check fails. `qbittorrent.ps1`, `flaresolverr.ps1`, and `prowlarr.ps1` clean up a newly launched process only.
- Stops verify process identity before calling `Stop-Process`, so a reused PID is preserved.
- PID writes use a temporary file and atomic replace/move in the PID file's directory.

Startup order in `scripts/start.ps1`: environment load, **volume verification before build, migrations, or service writes**, build if requested, infrastructure, optional Prowlarr (which starts FlareSolverr), migrations, studies, API, Komga, Komga setup, Jellyfin (unchanged script) with bounded health wait, Jellyfin setup if needed, qBittorrent, worker, diagnostics health.

| Service | Script | Port | Identity tokens | Readiness / recovery |
| --- | --- | --- | --- | --- |
| Volume | `volume.ps1` | n/a | D: label `ExtHDD`, `exFAT`, USB, `TOSHIBA*`, serial, UniqueId, Healthy, enrollment hash and `.volume` marker, non-link root | Explicitly rejects missing drive/disk, bad shape, missing enrollment, marker mismatch, and links before any write or `-Enroll` creation. |
| PostgreSQL | `infra.ps1` | 15432 | `pg_ctl` data directory `.runtime/pg` | Bounded `psql` verification after `pg_ctl -w start`. Stop skips a stopped cluster. |
| Memurai/Redis | `infra.ps1` | 16379 | `.tools/redis/Memurai/memurai.exe`, `local.conf` | Bounded authenticated `memurai-cli ping`; `local.conf` written only inside the start adapter; stop verifies managed identity and shuts down with save, then falls back to verified stop. |
| FlareSolverr | `flaresolverr.ps1` | 8191 | `.tools/FlareSolverr/.../flaresolverr.exe` | Bounded `sessions.list` probe; final version check cleans up only a process started by this run. |
| Prowlarr | `prowlarr.ps1` | 9696 | `.tools/Prowlarr/Prowlarr.Console.exe`, `-nobrowser`, profile folder | Bounded `/api/v1/system/status` probe and `appData` profile check. |
| Studies | `start.ps1` | 4173 | bundled node, vite preview arguments | Bounded HTTP 200 check on loopback. |
| API | `start.ps1` | 3210 | bundled node, `dist/apps/manager/main.js api` | Bounded listener plus HTTP 200/401 probe on `/v1/diagnostics`. |
| Worker | `start.ps1` | none | bundled node, `dist/apps/manager/main.js worker` | Bounded three-consecutive live identity checks after start or adoption. |
| Komga | `komga.ps1` | 25601 | `.tools/java/bin/java.exe`, `komga.jar`, `--server.port=25601`, `--server.address=127.0.0.1` | Bounded HTTP 200 claim endpoint probe. `setup-komga.ps1` re-asserts loopback owner, identity, and matching PID before API writes. |
| qBittorrent | `qbittorrent.ps1` | 8081 | `C:\Program Files\qBittorrent\qbittorrent.exe`, `--profile=`, profile folder, `--confirm-legal-notice` | Bounded probe checks WebUI login, loopback, and expected preferences; fatal preference errors preserve an existing instance and clean a new launch. `.env` session refresh happens only after validation. |
| Jellyfin | `jellyfin.ps1` | 18096 | excluded; master pending | `start.ps1` keeps a bounded `/health` wait. `setup-jellyfin.ps1` now asserts loopback managed executable/tokens through the shared listener check before API writes. Existing `jellyfin.ps1` PID/listener startup hardening is deferred until its pending master edits settle. |

## Windows recovery

Use the normal entry point `./scripts/start.ps1` from the repository root with the bundled tools available (`. ./scripts/env.ps1` loads the local Node/PowerShell path). Re-running startup is safe and repairs stale PID files for verified services.

1. **Missing or wrong drive.** `start.ps1`, `komga.ps1`, `setup-komga.ps1`, and `qbittorrent.ps1` run `volume.ps1` before service or media writes. If it reports `Storage drive D: unavailable`, `Storage disk for D: unavailable`, `Unexpected volume`, `Volume not enrolled`, or `Volume mismatch`, reconnect the original Toshiba ExtHDD and re-run `./scripts/volume.ps1`. Do not edit `.runtime/volume.json`, replace `D:\MediaManager\.volume`, or enroll a different drive; enrollment still requires the unchanged physical identity and a missing managed root. `-Enroll` verifies tools before creating the root/marker.
2. **Stale or reused PID.** If `.runtime/<service>.pid` or a service PID file is missing, corrupt, or points at another process, rerun the owning script. Verified listeners are adopted and the PID is repaired; unrelated PIDs are preserved. Never kill a PID based only on the file contents; use the listener owner plus executable path and command line.
3. **Partial launch.** If a script reports a bounded health failure, the newly launched process is stopped only if its identity matches and its PID file is removed if it points to that PID. If it reports that a partial process could not be stopped safely, inspect the reported service and PID with `Get-CimInstance Win32_Process -Filter "ProcessId=<PID>"` and `Get-NetTCPConnection -State Listen -LocalPort <port>`, then stop only the verified managed process. A remaining PID file is intentional when the process was not stopped.
4. **Foreign or exposed listener.** `port ... is owned by another process`, `listener ... is not loopback`, or `Wrong listener`/`Unexpected server` means startup preserved the existing listener. Identify its owner from `Get-NetTCPConnection -State Listen -LocalPort <port>` and its process path/command line before deciding whether to stop it manually. Do not stop Plex, desktop qBittorrent, or other unrelated processes.
5. **Duplicate managed processes.** `duplicate managed processes` means more than one process matches the managed executable and command line. Startup stops neither process and starts nothing. Inspect the listed PIDs and stop only the verified duplicate for this project's profile/command line, then rerun the owning script.
6. **Unhealthy managed orphan.** If a verified managed process exists without its listener, startup waits up to the bounded attempts, then stops only that verified process and attempts one fresh start. If the stop cannot be verified, startup fails preserving the process.
7. **qBittorrent / FlareSolverr / Prowlarr / Komga diagnostics.** Check the service's `.runtime` log (`<name>.log` and `<name>-error.log` or the profile logs) after a failure. qBittorrent login/preferences and Prowlarr/FlareSolverr probes are bounded; an existing healthy instance failing a configuration probe is preserved and reported.
8. **Redis stop.** `./scripts/infra.ps1 -Stop` stops PostgreSQL if running and shuts down only a verified managed Memurai process (tracked PID or verified listener owner) with `shutdown save`, waiting boundedly, then falling back to verified stop.

## Linux NAS dependency gaps

The startup scripts and library are Windows-specific today. Moving to a Linux NAS is not supported by this change and was not validated; it requires replacing or wrapping these dependencies:

- **Shell and OS queries:** Windows PowerShell 5.1/7 syntax and `-File` behavior, `Get-CimInstance Win32_Process` (process path/command line), `Get-NetTCPConnection` (listener owner/address), `Get-Process .Path`, `Stop-Process`, `Start-Process -WindowStyle Hidden`, and Windows paths (`C:\...`, `D:\...`, backslash directory separators, drive letters). A Linux implementation needs `/proc/<pid>/exe` and `/proc/<pid>/cmdline` or `ps`/`systemd` metadata, and `ss`/`ss -ltnp` or netlink listener ownership.
- **Storage identity:** `volume.ps1` depends on `Get-Volume`, `Get-Partition`, `Get-Disk`, Windows USB bus type, `UniqueId`, serial number, exFAT mount by drive letter, `LinkType` reparse/junction checks, and `D:\MediaManager`. A NAS needs a mount point and device/filesystem identity (for example UUID/serial/udev/blkid and mount source), symlink checks, and a verified mount path; the Node device check (`statSync().dev`) exists but is not wired to a NAS mount policy.
- **Process discovery and supervision:** Candidate discovery filters `Win32_Process` by executable leaf name. Linux needs an equivalent discovery mechanism, and named .NET mutexes are not a substitute for systemd/container supervision or cross-host locking. No systemd units, Docker Compose services, cron, or NAS package definitions are included.
- **Installed binaries and layout:** `.tools/node-v24.24.0-win-x64`, `.tools/pgsql/bin/postgres.exe` / `pg_ctl` / `psql`, Memurai Developer Windows MSI and `memurai-cli`, hard-coded `C:\Program Files\qBittorrent\qbittorrent.exe` v5.0.3, Temurin Java `.tools/java/bin/java.exe`, `Prowlarr.Console.exe`, `flaresolverr.exe`, and Jellyfin Windows binaries are Windows artifacts. Linux needs native packages/containers, distinct paths, service users/permissions, and NAS-specific version checks.
- **Path, lock, and log semantics:** `.runtime` PID/log layout uses backslashes and Windows file replacement semantics; Linux case-sensitive path comparisons exist in the library, but the scripts still pass Windows paths and use Windows-only cmdlets. Log rotation, permissions, exFAT versus NAS filesystems, SMB/NFS mount drops, read-only remounts, and restart-on-boot are unverified.
- **Excluded Jellyfin and After Hours:** `scripts/jellyfin.ps1` remains on the old startup logic pending master edits, and After Hours launchers are out of scope. Jellyfin's `Processing/JellyfinCache` path also assumes the Windows drive layout.
- **Network/NAS access:** Private loopback binding checks are preserved, but no firewall, router, Tailscale, reverse proxy, or LAN exposure configuration is added. No NAS service, mount, backup, or media migration was performed.

## Offline verification

New tests live in `tests/service-recovery.test.ts`. Each scenario sends a PowerShell driver script to the chosen shell over stdin, which dot-sources the production library and injects in-memory process, listener, probe, stop, and sleep adapters. PID reads, writes, and removals are overridden with in-memory mocks keyed by a synthetic path, so no temporary or real PID files are created; real disk I/O is not exercised or tested. No real service, port, drive, media, network, or host setting is touched.

Covered cases include malformed/stale/reused PID parsing, executable/command-line identity, loopback/multiple-owner listener checks, healthy adoption with PID repair, foreign/exposed/duplicate preservation, orphan adoption/exit/recovery, early launch exit, bounded retry success/failure and exact attempt caps, fatal probe behavior for existing versus new processes, foreign listener cleanup of only the partial launch, stuck partial cleanup failure, non-listener stable checks, listener assertion, volume shape/hash/enrollment negatives, and PowerShell parser checks for every changed script.

Run with Node 24 directly (no build output written):

```powershell
node --test tests/service-recovery.test.ts
```

Under PowerShell 7 set `SERVICE_RECOVERY_SHELL` to the `pwsh.exe` path if it is not on `PATH`; the tests otherwise use `pwsh` when available and fall back to Windows PowerShell. The normal repository suite can also run the compiled test with `pnpm test` once the lead builds.
