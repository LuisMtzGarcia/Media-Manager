# Service recovery and NAS preparation

This change hardens local startup and restart for the project scripts. It is offline-verified only: no real scheduled task was registered, no real service was started, restarted, stopped, downloaded, or exposed, and no media, drive, host setting, autostart entry, firewall rule, or After Hours file was changed. Jellyfin (`scripts/jellyfin.ps1`) and After Hours scripts remain outside this change; master has pending Jellyfin edits.

## Production behavior

`scripts/service-recovery.ps1` is a shared PowerShell library. Startup is idempotent per service:

- A per-service named mutex prevents two launchers from racing to create duplicate processes. `start.ps1` also takes a top-level `startup` mutex (bounded wait, default 120 s) so two full startup runs serialize instead of racing builds, migrations or setup calls.
- Listener services verify that every listener is on an allowed fixed address (default `127.0.0.1` or `::1`), has one owning process, and that the owner matches the expected executable path, required command-line tokens, and optional strict process matcher before adopting it. `AllowedListenerAddresses` only accepts fixed loopback or RFC1918 IPv4/`::1` addresses; wildcard, public and malformed addresses are rejected. The default remains loopback-only.
- A healthy managed service is preserved. A missing, corrupt, or stale PID file that points at a reused unrelated PID is repaired atomically to the verified owner. The unrelated process is never stopped.
- A listener owned by a foreign process, an exposed listener (`0.0.0.0`, etc.), or duplicate managed processes fail safely before any start or stop. Existing processes are preserved.
- When no listener exists, an existing managed process that is still starting is waited on until healthy and then adopted. If it exits, normal startup continues. If it stays unhealthy past the bounded wait, only that verified managed process is stopped and one fresh start is attempted.
- A launched process is checked for both identity and readiness on every bounded attempt. Ready means: allowed listener owned by that process, plus an optional service probe (HTTP status, API check, or configuration check). Process-only services (`worker`) require several consecutive live checks.
- If a newly launched process exits, times out, reports a fatal probe failure, or a foreign listener wins the port, only the newly launched process is stopped if its identity still matches, its PID file is removed only when it still points to that PID, and startup fails with the reason.
- Existing healthy processes are never killed when a later probe/configuration check fails. `qbittorrent.ps1`, `flaresolverr.ps1`, and `prowlarr.ps1` clean up a newly launched process only.
- Stops verify process identity before calling `Stop-Process`, so a reused PID is preserved.
- PID writes use a temporary file and atomic replace/move in the PID file's directory.
- `Wait-RecoveryVolume` performs a bounded read-only volume verification loop (`WaitSeconds` with a fixed interval, exact attempt cap, injected sleep for tests) before startup writes.

Startup order in `scripts/start.ps1`: environment load, top-level startup mutex, **volume verification before build, migrations, or service writes** (single check by default; bounded wait with `-WaitForVolumeSeconds`), build if requested, infrastructure, optional Prowlarr (which starts FlareSolverr when `.runtime/indexer/config.xml` exists), migrations, studies, API, Komga, Komga setup, Jellyfin (unchanged script) with bounded health wait, Jellyfin setup if needed, qBittorrent, optional Komga LAN relay only when `-IncludeKomgaRelay` is explicitly passed, worker, diagnostics health.

| Service | Script | Port | Identity tokens | Readiness / recovery |
| --- | --- | --- | --- | --- |
| Volume | `volume.ps1` | n/a | D: label `ExtHDD`, `exFAT`, USB, `TOSHIBA*`, serial, UniqueId, Healthy, enrollment hash and `.volume` marker, non-link root | Explicitly rejects missing drive/disk, bad shape, missing enrollment, marker mismatch, and links before any write or `-Enroll` creation. `start.ps1` waits boundedly when requested and never builds or starts services before verification. |
| PostgreSQL | `infra.ps1` | 15432 | `pg_ctl` data directory `.runtime/pg` | Bounded `psql` verification after `pg_ctl -w start`. Stop skips a stopped cluster. |
| Memurai/Redis | `infra.ps1` | 16379 | `.tools/redis/Memurai/memurai.exe`, `local.conf` | Bounded authenticated `memurai-cli ping`; `local.conf` written only inside the start adapter; stop verifies managed identity and shuts down with save, then falls back to verified stop. |
| FlareSolverr | `flaresolverr.ps1` | 8191 | `.tools/FlareSolverr/.../flaresolverr.exe` | Bounded `sessions.list` probe; final version check cleans up only a process started by this run. |
| Prowlarr | `prowlarr.ps1` | 9696 | `.tools/Prowlarr/Prowlarr.Console.exe`, `-nobrowser`, profile folder | Bounded `/api/v1/system/status` probe and `appData` profile check. |
| Studies | `start.ps1` | 4173 | bundled node, vite preview arguments | Bounded HTTP 200 check on loopback. |
| API | `start.ps1` | 3210 | bundled node, `dist/apps/manager/main.js api` | Bounded listener plus HTTP 200/401 probe on `/v1/diagnostics`. |
| Worker | `start.ps1` | none | bundled node, `dist/apps/manager/main.js worker` | Bounded three-consecutive live identity checks after start or adoption. |
| Komga | `komga.ps1` | 25601 | `.tools/java/bin/java.exe`, `komga.jar`, `--server.port=25601`, `--server.address=127.0.0.1` | Bounded HTTP 200 claim endpoint probe. `setup-komga.ps1` re-asserts loopback owner, identity, and matching PID before API writes. |
| Komga LAN relay | `komga-relay.ps1` | 25601 | fixed `192.168.1.108`, `.tools/node-v24.24.0-win-x64/node.exe`, exact `scripts\komga-relay.mjs` command line | **Opt-in only** (`start.ps1 -IncludeKomgaRelay`, `unattended-startup.ps1 -IncludeKomgaRelay`, or running `komga-relay.ps1` directly). Verifies volume and the loopback Komga claim target, ignores only the loopback Komga listener on the shared port, adopts/recovers only the exact managed relay listener, rejects wildcard/foreign/duplicate listeners, cleans up only a newly launched partial relay, and `-Stop` stops only the verified managed relay. No firewall, router, Komga or Jellyfin setting is changed. |
| qBittorrent | `qbittorrent.ps1` | 8081 | `C:\Program Files\qBittorrent\qbittorrent.exe`, `--profile=`, profile folder, `--confirm-legal-notice` | Bounded probe checks WebUI login, loopback, and expected preferences; fatal preference errors preserve an existing instance and clean a new launch. `.env` session refresh happens only after validation. |
| Jellyfin | `jellyfin.ps1` | 18096 | excluded; master pending | `start.ps1` keeps a bounded `/health` wait. `setup-jellyfin.ps1` now asserts loopback managed executable/tokens through the shared listener check before API writes. Existing `jellyfin.ps1` PID/listener startup hardening is deferred until its pending master edits settle. No Jellyfin LAN relay exists in this repository; LAN access still requires owner-approved private binding and firewall review. |

## Unattended Windows sign-in startup (opt-in)

Nothing registers itself. Default behavior and private loopback defaults are unchanged. `scripts/unattended-startup.ps1` is a non-interactive wrapper that registers one per-user Windows Scheduled Task **only** when the owner explicitly runs `-Install`. The registration, state transitions and run loop were exercised only with in-memory mocked adapters; no real task was created on this host and no reboot was performed.

### Exact opt-in and rollback

Run from the repository root in PowerShell 7 (`pwsh.exe`, or bundled `.tools\pwsh\pwsh.exe`). `-Install` resolves the bundled PowerShell when present and otherwise requires `pwsh.exe` on `PATH`; it stores the resolved absolute path, repository root and settings in the task action. Re-run `-Install` after moving the repository or changing options.

```powershell
# Dry/read-only: show whether the task is registered and its exact action. Never changes anything.
pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Status

# Explicit opt-in (private defaults; no LAN relay):
pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Install
# Optional bounded settings (defaults shown):
pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Install -WaitForVolumeSeconds 180 -StartupAttempts 2 -RetryDelaySeconds 20

# Explicit LAN relay consent (persisted in the task arguments; off without this flag):
pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Install -IncludeKomgaRelay

# Manual foreground-equivalent run without registering a task:
pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\unattended-startup.ps1 -Run
pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\unattended-startup.ps1 -Run -IncludeKomgaRelay

# Rollback: removes only the task owned by this repository; absent or foreign same-name tasks are preserved.
pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Uninstall

# Stop the optional managed relay only (no-op when absent; foreign owners preserved):
pwsh.exe -NoLogo -NoProfile -File .\scripts\komga-relay.ps1 -Stop
```

The task name is `MediaManager.UnattendedStartup` (override with `-TaskName`). Registration creates an `AtLogOn` trigger for the current user (`-User` override possible in the task helper functions), `Interactive` logon, `Limited` run level, hidden/non-interactive `pwsh.exe` action with `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<repo>\scripts\unattended-startup.ps1" -Run ...`, working directory at the repository root, and `MultipleInstances IgnoreNew`. It stores no password and does not configure Windows autologon. Depending on host policy, registering a Scheduled Task may require an elevated PowerShell session; this was not tested live. `-Install` is idempotent: an identical existing task returns `Unchanged` without re-registering; changing options updates only a task whose arguments reference this repository's script; a same-name task owned by something else is rejected and preserved. `-Uninstall` refuses to remove a non-owned task and returns `Absent` when already removed.

### Run order and bounded recovery behavior

`-Run` (and the scheduled task action) holds the `UnattendedStartup` mutex, so a concurrent manual run fails safely with `Unattended startup is already in progress` without spawning anything. It then:

1. Runs read-only `volume.ps1` verification in a bounded loop (`WaitForVolumeSeconds`, 5 s interval, exact attempt cap). If verification never succeeds it exits non-zero **without invoking `start.ps1`, creating a log directory, building, migrating, or starting any service**. No log file is written before the drive is verified.
2. Logs to ignored `.runtime\unattended-startup.log` (timestamped status lines only; no credentials) and calls `start.ps1`. `start.ps1` re-verifies the volume before any build/migration/service write, holds its own top-level startup mutex, and starts or adopts queues (PostgreSQL, Memurai), the configured indexer (Prowlarr + FlareSolverr only when `.runtime/indexer/config.xml` exists), migrations, studies, API, Komga + setup, Jellyfin + bounded health wait/setup, qBittorrent, optional relay only when explicitly opted in, worker, and diagnostics health.
3. Retries `start.ps1` boundedly (`StartupAttempts` total attempts, optional `RetryDelaySeconds` wait between attempts). A retry is safe because every service uses the shared mutexes, listener/process identity checks, adoption and PID repair; already healthy services are reused, only verified unhealthy orphans are replaced, and no second worker or scheduler job is created. The relay flag is passed through unchanged and never enables the relay implicitly.
4. Exits non-zero with the last error if all attempts fail; the log and Windows Task Scheduler last result expose the failure without printing secrets. `-Status` remains read-only.

## Periodic API and worker supervision (opt-in, separate task)

The sign-in startup above runs only at logon, so an API or worker crash later in the session stays down until the next manual start or logon. `scripts/service-supervisor.ps1` adds a separate, strictly opt-in periodic Windows task that checks and recovers **only** the managed API and worker. It does not change `MediaManager.UnattendedStartup`, the relay opt-in, Jellyfin, or any other service; both tasks can coexist, and installing or removing supervision never edits the existing sign-in task or relay arguments.

At supervision time it never invokes `start.ps1`, builds, migrations, `infra.ps1`, Prowlarr/FlareSolverr, studies, Komga, Jellyfin, qBittorrent, or the LAN relay. If supporting infrastructure is down, API/worker recovery fails safely and backs off; use normal startup in a maintenance window when infrastructure needs recovery. Nothing registers itself, and this change was offline-verified only: no real task was registered and no real service was started, stopped, or restarted.

### Commands (PowerShell 7 from the repository root)

```powershell
# Read-only: task state, exact action, ownership and durable pause flag.
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Status

# Explicit opt-in (defaults shown; separate task name: MediaManager.ServiceSupervision):
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Install
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Install -IntervalMinutes 2 -WaitForVolumeSeconds 0 -CooldownSeconds 120 -MaxCooldownSeconds 1800 -StartupLockTimeoutMilliseconds 1000

# One foreground-equivalent cycle without registering a task:
pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\service-supervisor.ps1 -Run

# Maintenance / manual stop: pause first, resume when finished.
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Pause -PauseReason "maintenance window"
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Resume

# Rollback: removes only the task owned by this repository.
pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Uninstall
```

The default task name is `MediaManager.ServiceSupervision` (distinct from `MediaManager.UnattendedStartup`; override with `-TaskName`). Like the sign-in wrapper, `-Install` resolves the bundled `.tools\pwsh\pwsh.exe` when present and otherwise requires `pwsh.exe` on `PATH`; it stores the resolved path, repository root and settings in the task action. Re-run `-Install` after moving the repository or changing options. The action runs hidden/non-interactive `pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<repo>\scripts\service-supervisor.ps1" -Run ...` with working directory at the repository root, `Interactive` logon, `Limited` run level, `StartWhenAvailable`, battery-friendly settings and `MultipleInstances IgnoreNew`. The trigger is `Once` about one minute after install, repeating every `IntervalMinutes` (default 2, range 1 to 1440) for a 3650-day repetition duration. It stores no password and does not configure autologon or an elevated service.

Registration is idempotent: an identical task returns `Unchanged`; changed settings update only a task whose arguments reference this repository's `scripts\service-supervisor.ps1`; a same-name task owned by something else is rejected and preserved. `-Uninstall` refuses to remove a non-owned task, returns `Absent` when absent, and removes only the owned task. It does not delete the pause marker, cooldown state or log.

### Durable pause, maintenance and manual stop

The explicit durable pause marker is the ignored local file `.runtime\service-supervision.pause` (JSON timestamp/reason is informational; file existence is authoritative). `-Pause` acquires the same `ServiceSupervision` mutex as a running cycle (bounded 30 s wait), waits for any in-flight cycle to finish, then writes the marker atomically; if supervision stays busy it fails without recording the pause. `-Pause` is idempotent (`Paused` then `AlreadyPaused`), and `-Resume` is idempotent (`Resumed` then `NotPaused`).

Every cycle checks the marker before acquiring the startup lock, after acquiring locks, after volume verification, and before each service. When paused, a cycle returns `Paused` without verifying the volume, creating runtime files, starting, stopping or modifying any process. This is what makes maintenance and manual stops safe from automatic restarts:

1. Run `service-supervisor.ps1 -Pause` and wait for it to report `Paused` or `AlreadyPaused`.
2. If a manual stop is intended, stop only the verified managed API/worker processes (verify executable and command line; never stop by PID file alone, and never touch Plex, desktop qBittorrent, other project services or unrelated processes).
3. Keep the marker for the maintenance window. Run `-Resume` when finished; the next cycle adopts healthy API/worker processes or starts missing ones within bounds.

Pausing only prevents supervisor actions; it does not stop running services. The existing sign-in startup task and other scripts do not read this marker. If maintenance spans a sign-out/logon or reboot, also avoid or disable sign-in startup separately. `-Uninstall` leaves the pause marker in place until `-Resume` or manual removal, so reinstalling does not silently undo a deliberate pause.

### Cycle order, bounded recovery and cooldown

`-Run` (and the scheduled action) executes one bounded cycle:

1. Acquires `ServiceSupervision` with a zero wait; a concurrent cycle returns `Busy` and exits without changes. Checks pause.
2. Acquires the same `startup` mutex as `start.ps1` with a bounded wait (`StartupLockTimeoutMilliseconds`, default 1000, range 0 to 60000). If a full startup is running, returns `StartupBusy` and exits without changes. Lock order matches startup (startup then per-service) and all locks are released in `finally`. `Start-RecoveryService` then uses the existing per-service `api`/`worker` mutexes, so manual startup and multiple supervisors cannot create duplicates.
3. Checks pause, then verifies the original ExtHDD through read-only `scripts/volume.ps1` with bounded `Wait-RecoveryVolume` (`WaitForVolumeSeconds` default 0 means one check; interval 5 s). If verification fails, the cycle throws the unchanged `Storage volume not verified after ... seconds: <detail>` error, exits non-zero, and does not create `.runtime`, log, state, or touch any process.
4. Resolves the bundled Node executable and ensures `.runtime`, then supervises services in order **API, then worker** using `Start-RecoveryService` with the same expected path (`node.exe`) and exact command-line tokens as `start.ps1` (`--env-file=.env dist/apps/manager/main.js api` or `... worker`). API readiness requires a loopback-only listener on port 3210 owned by that verified process plus HTTP 200/401 on `http://127.0.0.1:3210/v1/diagnostics`; worker readiness requires live identity checks. A healthy managed process is adopted without restart and a stale/corrupt/reused PID file is repaired atomically. A foreign, exposed, non-loopback, or duplicate listener/process is rejected while preserving existing processes and reported as a failure. An absent or unhealthy verified managed service gets one bounded launch (API up to 40 attempts at 500 ms; worker 5 attempts at 600 ms with 3 consecutive live checks). Failed launches clean up only the newly launched verified process and its PID file if it still matches; existing healthy processes are never killed.
5. Only failures or recoveries are logged; no credentials, `.env` values, command lines or media content are written. `-Run` exits non-zero when the overall status is `Degraded` (including an active cooldown), and zero for `Ready`, `Recovered`, `Paused`, `Busy` or `StartupBusy`.

Per-service cooldown state is durable in the ignored local file `.runtime\service-supervision.json` (`schema: media-manager-service-supervision-v1`; per-service `failures` and `nextAttemptEpochSeconds`). After a failed cycle, `failures` increments and the next attempt is delayed by `min(MaxCooldownSeconds, CooldownSeconds * 2^(failures-1))` (defaults 120 s, 240 s, 480 s, 960 s, capped at 1800 s). During cooldown that service reports `Cooldown` with `CooldownUntilEpochSeconds` and no start/stop is attempted, while the other service is still checked and can recover independently. Adopting or starting a healthy service resets its `failures` and cooldown to zero. Missing, invalid or corrupt state falls back to a fresh state. A partial outage therefore recovers only the affected service; an API conflict does not block worker recovery, and a worker failure does not roll back an API recovery. `service-supervision.log` is appended only after volume verification and is not rotated automatically.

### Limitations

- **API and worker only.** PostgreSQL, Memurai/Redis, Prowlarr, FlareSolverr, studies, Komga, Jellyfin, qBittorrent and the optional LAN relay are never started, stopped or checked by supervision. There is no build, migration, setup call or full startup. Recover infrastructure with the normal documented startup path.
- **Not a replacement for sign-in startup.** After reboot, use the sign-in task or manual `start.ps1` as before. The supervision task uses an `Interactive` logon principal without a stored password: the user must be logged in and the PC awake for scheduled cycles to run. No autologon, wake timer, service account, or background session is configured.
- **Periodic granularity.** Outages are observed only on the next cycle (default every 2 minutes), and failed launches plus cooldown delays extend detection/recovery. The repetition trigger is written for 3650 days; re-run `-Install` to refresh after that or after moving the repository/changing options. Depending on host policy, task registration may require an elevated PowerShell session (untested live).
- **Pause scope.** The durable pause marker is respected only by `service-supervisor.ps1`. The existing sign-in task, manual `start.ps1` and other scripts do not read it.
- **Safe skipping.** If another cycle holds `ServiceSupervision`, or full startup holds `startup` longer than the configured bounded wait, the cycle skips with `Busy`/`StartupBusy` and does nothing. Volume failures fail closed before any service action or runtime write.
- **Offline-only validation.** Task registration, cycle state transitions, pause, cooldown and recovery were exercised with in-memory/synthetic adapters only. No live crash, scheduled run, task registration, reboot, firewall or network exposure was tested here.

## Windows recovery

Use the normal entry point `./scripts/start.ps1` from the repository root with the bundled tools available (`. ./scripts/env.ps1` loads the local Node/PowerShell path). Re-running startup is safe and repairs stale PID files for verified services. For sign-in recovery, enable the opt-in task above only after the manual path works.

1. **Missing or wrong drive.** `start.ps1`, `komga.ps1`, `setup-komga.ps1`, `qbittorrent.ps1`, and `komga-relay.ps1` run `volume.ps1` before service or media writes. If it reports `Storage drive D: unavailable`, `Storage disk for D: unavailable`, `Unexpected volume`, `Volume not enrolled`, or `Volume mismatch`, reconnect the original Toshiba ExtHDD and re-run `./scripts/volume.ps1` (or wait for the bounded `-WaitForVolumeSeconds` window). Do not edit `.runtime/volume.json`, replace `D:\MediaManager\.volume`, or enroll a different drive; enrollment still requires the unchanged physical identity and a missing managed root. `-Enroll` verifies tools before creating the root/marker.
2. **Stale or reused PID.** If `.runtime/<service>.pid` or a service PID file is missing, corrupt, or points at another process, rerun the owning script. Verified listeners are adopted and the PID is repaired; unrelated PIDs are preserved. Never kill a PID based only on the file contents; use the listener owner plus executable path and command line.
3. **Partial launch or concurrent startup.** If a script reports a bounded health failure, the newly launched process is stopped only if its identity matches and its PID file is removed if it points to that PID. If it reports that a partial process could not be stopped safely, inspect the reported service and PID with `Get-CimInstance Win32_Process -Filter "ProcessId=<PID>"` and `Get-NetTCPConnection -State Listen -LocalPort <port>`, then stop only the verified managed process. A remaining PID file is intentional when the process was not stopped. If another startup run owns the startup/unattended mutex, wait for it to finish and rerun; no duplicate is started.
4. **Foreign or exposed listener.** `port ... is owned by another process`, `listener ... is not loopback`, `Allowed listener address ...`, or `Wrong listener`/`Unexpected server` means startup preserved the existing listener. Identify its owner from `Get-NetTCPConnection -State Listen -LocalPort <port>` and its process path/command line before deciding whether to stop it manually. Do not stop Plex, desktop qBittorrent, or other unrelated processes. `komga-relay.ps1 -Stop` and the relay start path refuse to stop or adopt a listener not owned by the exact bundled-Node `scripts\komga-relay.mjs` process on `192.168.1.108:25601`.
5. **Duplicate managed processes.** `duplicate managed processes` means more than one process matches the managed executable and command line. Startup stops neither process and starts nothing. Inspect the listed PIDs and stop only the verified duplicate for this project's profile/command line, then rerun the owning script.
6. **Unhealthy managed orphan.** If a verified managed process exists without its listener, startup waits up to the bounded attempts, then stops only that verified process and attempts one fresh start. If the stop cannot be verified, startup fails preserving the process.
7. **qBittorrent / FlareSolverr / Prowlarr / Komga / relay diagnostics.** Check the service's `.runtime` log (`<name>.log` and `<name>-error.log` or the profile logs) after a failure. qBittorrent login/preferences and Prowlarr/FlareSolverr probes are bounded; an existing healthy instance failing a configuration probe is preserved and reported. `komga-relay.ps1` writes `.runtime\komga-relay.log` / `komga-relay-error.log`; it refuses to start when the loopback Komga claim target is not ready, so restart Komga/services first.
8. **Redis stop.** `./scripts/infra.ps1 -Stop` stops PostgreSQL if running and shuts down only a verified managed Memurai process (tracked PID or verified listener owner) with `shutdown save`, waiting boundedly, then falling back to verified stop.
9. **Unattended rollback and partial checks.** Remove only the owned task with `unattended-startup.ps1 -Uninstall`; remove the relay opt-in by reinstalling without `-IncludeKomgaRelay` and/or `komga-relay.ps1 -Stop`. Hidden service processes remain local; stop only verified project processes after checking their executable and command line, or use Windows shutdown. No firewall, router, Plex or shared media state is modified by rollback. If the task is disabled or removed, sign-in startup stops; manual `start.ps1` still works.
10. **Periodic API/worker supervision.** Use `service-supervisor.ps1 -Status` (read-only) to confirm the separate `MediaManager.ServiceSupervision` task, its exact action, ownership and pause state. If it reports `Paused`, confirm maintenance is finished and run `-Resume`; supervision alone never stops running services. If `-Run` reports `Degraded` or a service is in `Cooldown`, fix the cause first: reconnect the original ExtHDD (volume errors create no log), identify any foreign/exposed/duplicate listener or managed process without killing by PID alone, or recover missing infrastructure with the normal startup path. Then inspect only the bounded ignored log `.runtime\service-supervision.log` and local cooldown state `.runtime\service-supervision.json` (no secrets), wait for the cooldown or run one `-Run` cycle after the cause is fixed. Do not edit cooldown state unless intentionally clearing local backoff to retry sooner; a successful adopt/start clears it automatically. `-Uninstall` removes only the owned periodic task and leaves the durable pause marker, cooldown state and log intact; `-Pause` before a manual stop and `-Resume` after maintenance as described above.

## Bounded restart and live verification checklist (not performed here)

No live action, service restart, task registration or reboot was executed by this change. After owner approval and during a maintenance window, verify on the host with ExtHDD connected:

1. **Drive gate and read-only task status.** Run `pwsh.exe -NoLogo -NoProfile -File .\scripts\volume.ps1` (expect no error; do not print enrollment state or secrets). Run `pwsh.exe -NoLogo -NoProfile -File .\scripts\unattended-startup.ps1 -Status` (expect not registered until you explicitly install; after install, action must show only the intended flags, with no `-IncludeKomgaRelay` unless explicitly consented).
2. **Manual idempotent startup.** From the repository root run `pwsh.exe -NoLogo -NoProfile -File .\scripts\start.ps1`, then `./mm.ps1 diag health`, record project PIDs from `.runtime\*.pid` and `Get-CimInstance Win32_Process`. Run `start.ps1` a second time immediately: all healthy project services must be adopted with unchanged PIDs, one worker/API/studies/Komga/Jellyfin/qBittorrent/Prowlarr/FlareSolverr process each, zero duplicate listeners or failed queues. Recheck after any bounded retry failure that the log shows only verified cleanup/retry.
3. **Private listeners by default.** Run `Get-NetTCPConnection -State Listen -LocalPort 15432,16379,18096,25601,3210,4173,8081,8191,9696 | Select-Object LocalAddress,LocalPort,OwningProcess`. Expect loopback only (`127.0.0.1`/`::1`); no `0.0.0.0` or LAN address. Check qBittorrent remains the dedicated profile under `.runtime\qbittorrent` bound to `127.0.0.1:8081` with refreshed `QBIT_SID` in ignored `.env` (never print `.env` or cookies). Confirm Plex and desktop qBittorrent are untouched.
4. **Opt-in relay only with explicit consent.** Without `-IncludeKomgaRelay`, confirm `192.168.1.108:25601` is not listening. If the owner explicitly opts in, run `pwsh.exe -NoLogo -NoProfile -File .\scripts\komga-relay.ps1`; confirm the only non-loopback listener is `192.168.1.108:25601` owned by the bundled node executable running `scripts\komga-relay.mjs` via `Get-CimInstance Win32_Process -Filter "ProcessId=<PID>"`; from the PC or allowed iPad on `192.168.1.0/24` probe `http://192.168.1.108:25601/api/v1/claim`; verify peers outside the `/24`, IPv6 peers and unauthorized clients are rejected and no firewall/router changes appear; stop with `komga-relay.ps1 -Stop` and confirm the listener closes. Re-run `start.ps1` without the flag and confirm the relay is not started or adopted by default.
5. **Bounded restart recovery (maintenance only).** Stop only one verified project process, for example the worker whose executable is the bundled node and command line matches `dist/apps/manager/main.js worker` (verify count is one first). Rerun `start.ps1`; expect one fresh worker, other PIDs unchanged, `diag health` healthy and no duplicate jobs. Optionally repeat for one verified managed listener service (for example the dedicated qBittorrent profile) and observe adoption or one bounded fresh start with cleanup of only the newly launched/verified process. Never stop by PID file alone; never touch Plex, desktop qBittorrent, firewall or media.
6. **Sign-in registration and reboot (only after explicit owner opt-in).** Run `unattended-startup.ps1 -Install` (with `-IncludeKomgaRelay` only if explicitly approved), confirm `-Status`, sign out/in or reboot during a maintenance window, then inspect `.runtime\unattended-startup.log`, `diag health`, process/listener ownership and `unattended-startup.ps1 -Status`. Confirm no duplicate services/jobs, relay off unless opted in, and that removing the task with `-Uninstall` stops future sign-in starts. Actual registration, sign-in, reboot, physical iPad/LAN path and firewall behavior remain unverified here.

## Interrupted job resume source review (core unchanged)

This change made no core edits. Source review of the existing worker/queue/storage paths found:

- `packages/core/worker.ts`: `Pipeline.dispatch()` selects `queued,running,published,retry` assets with due `retry_at` and adds jobs with `jobId: id` and `removeOnComplete/removeOnFail: true`. `Pipeline.run()` upserts the hourly `monitor` scheduler idempotently and adds due search jobs with `jobId: request`. `Pipeline.process()` takes `pg_try_advisory_lock(hashtextextended($1,0))` per asset, re-reads state, verifies an already `published` asset by expected path and SHA-256 before reusing it, persists `published`, verifies the library, then marks `available` in a transaction. Search and process advisory locks are released by destroying the dedicated pooled connection (or returning it if not acquired).
- `packages/core/search.ts`: `due()`/`current()` include `waiting,searching,transferring,review` with due/expiry; `run()` takes `pg_try_advisory_lock(hashtextextended($1,55))`, skips if active staging steps exist, upserts discoveries with `on conflict(request,key) do update`, and creates `acquisition_steps` under row/transaction locks with an `infoHash` advisory lock so one active step is selected per asset/request.
- `packages/core/storage.ts`: `publish()` returns an existing identical target and rejects different bytes with `CONFLICT`; `publishLarge()` resumes a `.copy.part` by byte offset, verifies SHA-256 and refuses non-replacing moves over conflicting bytes. `packages/core/acquire.ts` and `staging.ts` look up an existing managed qBittorrent torrent before adding one and persist progress/selection state before advancing.
- `packages/core/post-transfer.ts`: persists measured hash/evidence before handoff, resets stale selections, and uses per-asset advisory locks in `reconcile()`.

Core gaps to report to the lead (not changed here):

1. **Notification delivery is at-least-once.** `Pipeline.deliver()` calls `notify()` before inserting `notices`/updating `requests.notified`; a crash in that window can repeat one notice (already documented elsewhere). Job and file duplication is guarded, but a notice is not exactly-once.
2. **Stalled-job recovery latency depends on BullMQ defaults.** With `stalledInterval: 10000` and default `lockDuration`/`maxStalledCount`, a worker killed mid-job may wait about 30 s before BullMQ marks the job stalled/failed; the DB state (`running`) then lets `dispatch()` re-add the same `jobId` once due. No duplicate is expected, but live worker-crash/stall recovery and queue draining after restart are unverified here (offline synthetic tests only).
3. **Repeated library verification work on retry.** `Komga.verify()` posts a deep scan and `Jellyfin.verify()` posts `Library/Refresh` for a `published`-but-not-`available` asset; retrying after interruption repeats the scan/refresh (content publication is hash-guarded and not duplicated). This is safe but can take time after a crash.
4. **Offline tests do not exercise live PostgreSQL/Redis/BullMQ behavior.** The new tests use in-memory PowerShell adapters and source review only; real migration replay, live queue deduplication, worker interruption and notification duplicate behavior still need owner-approved live verification.

## Linux NAS dependency gaps

The startup scripts and library are Windows-specific today. Moving to a Linux NAS is not supported by this change and was not validated; it requires replacing or wrapping these dependencies:

- **Shell and OS queries:** Windows PowerShell 5.1/7 syntax and `-File` behavior, `Get-CimInstance Win32_Process` (process path/command line), `Get-NetTCPConnection` (listener owner/address), `Get-Process .Path`, `Stop-Process`, `Start-Process -WindowStyle Hidden`, Scheduled Tasks (`Register-ScheduledTask`/`Get-ScheduledTask`/`Unregister-ScheduledTask`, `AtLogOn`), and Windows paths (`C:\...`, `D:\...`, backslash directory separators, drive letters). A Linux implementation needs `/proc/<pid>/exe` and `/proc/<pid>/cmdline` or `ps`/`systemd` metadata, `ss`/`ss -ltnp` or netlink listener ownership, and a systemd user unit/timer instead of a Scheduled Task.
- **Storage identity:** `volume.ps1` depends on `Get-Volume`, `Get-Partition`, `Get-Disk`, Windows USB bus type, `UniqueId`, serial number, exFAT mount by drive letter, `LinkType` reparse/junction checks, and `D:\MediaManager`. A NAS needs a mount point and device/filesystem identity (for example UUID/serial/udev/blkid and mount source), symlink checks, and a verified mount path; the Node device check (`statSync().dev`) exists but is not wired to a NAS mount policy.
- **Process discovery and supervision:** Candidate discovery filters `Win32_Process` by executable leaf name. Linux needs an equivalent discovery mechanism, and named .NET mutexes are not a substitute for systemd/container supervision or cross-host locking. The opt-in periodic API/worker supervision uses Windows Task Scheduler repetition, `Get-ScheduledTask`/`Register-ScheduledTask` and Windows process/listener cmdlets; Linux would need a systemd user unit/timer (or equivalent) plus durable pause/cooldown files and equivalent identity checks. No systemd units, Docker Compose services, cron, or NAS package definitions are included.
- **Installed binaries and layout:** `.tools/node-v24.24.0-win-x64`, `.tools/pgsql/bin/postgres.exe` / `pg_ctl` / `psql`, Memurai Developer Windows MSI and `memurai-cli`, hard-coded `C:\Program Files\qBittorrent\qbittorrent.exe` v5.0.3, Temurin Java `.tools/java/bin/java.exe`, `Prowlarr.Console.exe`, `flaresolverr.exe`, and Jellyfin Windows binaries are Windows artifacts. Linux needs native packages/containers, distinct paths, service users/permissions, and NAS-specific version checks.
- **Path, lock, and log semantics:** `.runtime` PID/log layout uses backslashes and Windows file replacement semantics; Linux case-sensitive path comparisons exist in the library, but the scripts still pass Windows paths and use Windows-only cmdlets. Log rotation, permissions, exFAT versus NAS filesystems, SMB/NFS mount drops, read-only remounts, and restart-on-boot are unverified.
- **Excluded Jellyfin and After Hours:** `scripts/jellyfin.ps1` remains on the old startup logic pending master edits, and After Hours launchers are out of scope. Jellyfin's `Processing/JellyfinCache` path also assumes the Windows drive layout. No Jellyfin LAN relay exists.
- **Network/NAS access:** Private loopback binding checks are preserved, but no firewall, router, Tailscale, reverse proxy, or LAN exposure configuration is added. No NAS service, mount, backup, or media migration was performed.

## Offline verification

New and extended tests live in `tests/service-recovery.test.ts`, `tests/unattended-startup.test.ts` and `tests/service-supervision.test.ts`. Each scenario sends a PowerShell driver script to the chosen shell over stdin, dot-sources the production scripts and injects in-memory process, listener, probe, stop, sleep, task-registry, log, pause, cooldown-state and volume adapters. PID reads, writes, and removals are overridden with in-memory mocks keyed by a synthetic path, so no temporary or real PID files, Scheduled Tasks, logs, services, ports, drives, media, network, or host settings are touched. No temporary fixtures are written; no secret or `.runtime` content is read.

Covered cases include malformed/stale/reused PID parsing, executable/command-line identity, loopback/allowed-address/multiple-owner listener checks, strict process matcher, healthy adoption with PID repair, foreign/exposed/duplicate preservation, orphan adoption/exit/recovery, early launch exit, bounded retry success/failure and exact attempt caps, fatal probe behavior for existing versus new processes, foreign listener cleanup of only the partial launch, stuck partial cleanup failure, non-listener stable checks, listener assertion, volume shape/hash/enrollment negatives, bounded volume wait (success, failure, exact attempt/sleep caps, invalid settings), fixed-address relay listener filtering and adoption/rejection/stop with foreign-owner preservation, opt-in task definition/validation and PowerShell resolution, idempotent registration/update/uninstall with foreign-task preservation, unattended run volume-before-start ordering, bounded startup retry and lock-busy behavior, explicit relay-consent propagation, start-order source invariants, and PowerShell parser checks for every changed script under both Windows PowerShell 5.1 and PowerShell 7.

For periodic supervision, `tests/service-supervision.test.ts` covers separate periodic task definition/validation and PowerShell resolution, mocked idempotent install/unchanged/update with the existing sign-in task and foreign same-name task preserved, uninstall owned/absent/foreign behavior, durable pause idempotence and mutex serialization, pre-paused and mid-cycle pause skipping (no volume or process action), volume errors with no runtime writes and bounded attempt/sleep caps, healthy adoption/idempotence and stale PID repair, foreign/exposed/duplicate/identity rejection with preservation, persistent exponential cooldown across cycles with exact caps and reset on recovery, partial API/worker outages including conflict-plus-worker-recovery and worker failure after API recovery, supervisor/startup lock-busy skipping, and source/parser invariants proving supervision stays API/worker-only with no startup/build/migration/other-service calls.

Run with Node 24 directly (no build output written):

```powershell
# Package scripts are optional; set shell paths when pwsh is not on PATH.
node --test tests/service-recovery.test.ts tests/unattended-startup.test.ts tests/service-supervision.test.ts

# Explicitly verify both Windows PowerShell 5.1 and PowerShell 7 (paths shown separately):
$env:SERVICE_RECOVERY_SHELL = 'powershell.exe'
$env:UNATTENDED_STARTUP_SHELL = 'powershell.exe'
$env:SERVICE_SUPERVISION_SHELL = 'powershell.exe'
node --test tests/service-recovery.test.ts tests/unattended-startup.test.ts tests/service-supervision.test.ts
$env:SERVICE_RECOVERY_SHELL = 'C:\path\to\pwsh.exe'
$env:UNATTENDED_STARTUP_SHELL = 'C:\path\to\pwsh.exe'
$env:SERVICE_SUPERVISION_SHELL = 'C:\path\to\pwsh.exe'
node --test tests/service-recovery.test.ts tests/unattended-startup.test.ts tests/service-supervision.test.ts

# Existing device setup tests with both shells (unmodified scripts must still pass):
$env:DEVICE_SETUP_SHELLS = 'powershell.exe;C:\path\to\pwsh.exe'
node --test tests/device-setup.test.ts

# No-emit type checking and lint:
pnpm.cmd check
pnpm.cmd lint --diagnostic-level=warn
```

Under PowerShell 7 set `SERVICE_RECOVERY_SHELL`/`UNATTENDED_STARTUP_SHELL`/`SERVICE_SUPERVISION_SHELL` to the `pwsh.exe` path if it is not on `PATH`; tests otherwise use `pwsh` when available and fall back to Windows PowerShell. The normal repository suite can also run compiled tests with `pnpm test` once the lead builds. Observed on this branch: `tests/service-supervision.test.ts` passed 8/8 under Windows PowerShell 5.1 and 8/8 under PowerShell 7.7.1; existing `tests/service-recovery.test.ts` + `tests/unattended-startup.test.ts` passed 25/25 under each shell; focused `tsc --noEmit` and Biome check on the new test passed. No live registration, reboot, service action, network exposure or core change was performed.
