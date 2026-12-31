# Operations

## Existing host

Run PowerShell 7 from the repository. Use `./scripts/start.ps1` after a reboot. It checks the development databases, applies versioned migrations, reuses tracked private processes and launches the worker only after verifying the managed volume and library servers. Run `./mm.ps1 diag health` to see current availability. Verify the external volume is connected before scanning. Do not point either server at the drive root.

`./mm.ps1` opens local chat. The current conversation is stored as local. Telegram actors have a separate conversation per numeric ID. The CLI is a trusted local operator surface. Select one result by number or use yes for a single choice. A new search supersedes pending choices. Say cancel to clear a choice. Cancellation of a choice leaves prior jobs unchanged. Ask for the first season, the rest or the next season after selecting a show. Monitoring only follows the confirmed season. Stop following this series disables monitors. Use `./mm.ps1 progress <asset-id> <position> [complete]` to store a page or playback position. Local progress does not overwrite reader or Infuse progress.

`./mm.ps1 library` lists up to 200 installed units. `./mm.ps1 pending` lists up to 50 pending or held units. `./mm.ps1 retry <asset-id>` accepts only predefined transient failure classes. A full queue drain handles due work only. Leave the continuous worker running for retry timers and hourly monitoring. The worker may have one delayed monitoring job when idle. If a scan is interrupted, the worker verifies its saved path and hash before trying again. A missing drive or insufficient space backs off. A mismatch stays held. Never delete a conflicting file to make a retry pass.

The worker, studies and API are hidden local processes with PID records in .runtime. Quitting chat does not stop them. Use Windows shutdown for normal session teardown. With other components already stopped, `./scripts/infra.ps1 -Stop` stops only these development data services. No scheduled task is registered by default. For foreground development launch `./mm.ps1 worker`, `./mm.ps1 api` or `pnpm studies` individually when their existing instances are stopped. Restart processes after changing environment variables or rebuilding.

Two separate opt-in per-user Windows tasks can be installed explicitly. Persistent service children now launch through the durable WMI/CIM detached broker `scripts/detached-launch.ps1` (explicit cwd/environment/logs, PID handshake, no credentials on command lines) so they survive closing the launching shell/console or launcher process tree; the user's modified Jellyfin script remains outside this change. `./scripts/unattended-startup.ps1 -Install` runs full startup at sign-in but does not catch process crashes later in the session. `./scripts/service-supervisor.ps1` adds a periodic supervisor (default every 2 minutes) that checks and recovers the managed dependencies and API/worker in order: PostgreSQL, Redis/Memurai, configured FlareSolverr/Prowlarr indexers, Komga, dedicated-profile qBittorrent (never the user's other instance), the existing explicitly opted-in Komga LAN relay (off unless prior sign-in task/PID opt-in exists), then API and worker. It reuses shared recovery identity checks, process/listener locks, ExtHDD volume gate, bounded per-dependency helpers and persistent cooldown/probation; a failed or paused dependency blocks API/worker launch rather than starting a worker against missing dependencies. It requires an explicit absolute `-DeploymentRoot` (contains `.env`, `dist`, `.tools`, `scripts`) and validates a per-root pinned manifest (`.runtime\service-supervision.deployment.<root-key>.json`, including `scripts/detached-launch.ps1`, so roots sharing a `.runtime` junction cannot overwrite pins) of compiled files, required scripts and bundled Node/PowerShell before every cycle; no ambient `PATH` tool or shared `dist` is used. The supported `.data\deploy-<id>` layout may use top-level `.tools`/`.runtime`/`migrations` junctions only when their canonical targets exactly match the owning repository's resources, and a `.env` hardlink only when its file identity matches the repository `.env`; retargeted or unexpected links fail closed. The supervisor executes canonical bundled tool paths, prepends validated bundled Node/PowerShell and needed tool directories to the child `PATH` under a minimal scheduler environment, canonicalizes qBittorrent `--profile` and Prowlarr `-data` only through the verified shared `.runtime` junction (rejecting retargeted/untrusted links), verifies PostgreSQL loopback/single-owner managed listener identity, and refuses to duplicate an API/worker already running from another deployment root or legacy relative-entry identity. Root sign-in startup and `start.ps1` resolve the same verified pinned snapshot root (preserving explicit root-task `-IncludeKomgaRelay` consent and failing closed on an invalid pinned snapshot), and only exact bundled-Node legacy relative-entry processes are transitionable; alternate-Node legacy arguments are preserved as foreign. Durable `.runtime\service-supervision.json` v3 records bounded per-service outage/recovery reasons and timestamps (20-event history, 200-character one-line reasons, v1/v2 compatible) and logs bounded transitions without secrets. Install explicitly with `-PinDeployment -DeploymentRoot "<root>"` (after a controlled verified build and again after any build/script/tool change) then `-Install -DeploymentRoot "<root>"`. It never runs a blanket startup, builds, migrations, `initdb`, profile/secret initialization or Jellyfin, and leaves the sign-in task and relay settings untouched. Inspect it read-only with `pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Status -DeploymentRoot "<root>"`; remove only its owned task with `-Uninstall -DeploymentRoot "<root>"`. Run one foreground-equivalent cycle with `-Run -DeploymentRoot "<root>"`. See [Service recovery](SERVICE-RECOVERY.md) for exact commands, deployment plan, task settings, recovery behavior and limitations.

For maintenance or a manual stop, pause supervision first with `pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Pause -DeploymentRoot "<root>" -PauseReason "maintenance"` and wait for the durable `.runtime\service-supervision.pause` marker (a paused cycle makes no manifest, volume or process changes). Stop only verified managed API/worker processes if intended; for exact legacy relative-entry processes from the previous launch format, the controlled maintenance option is `service-supervisor.ps1 -Transition -DeploymentRoot "<root>"`, which takes the startup/supervision locks and retires only verified legacy API/worker processes without starting anything. Run `pwsh.exe -NoLogo -NoProfile -File .\scripts\service-supervisor.ps1 -Resume -DeploymentRoot "<root>"` when finished; the next cycle adopts healthy absolute-identity processes or launches missing ones into probation within bounds. Updated `start.ps1` uses the same canonical deployment-root launch identity and shared conflict check and refuses legacy, alternate-Node, ambiguous or conflicting-root API/worker processes during startup. Pausing does not stop running services, and the existing sign-in task does not read the pause marker. If supervision reports `Degraded`, `Cooldown`, `Probation` failure, a deployment/manifest error or legacy/alternate process conflict, fix the cause first (re-pin after controlled verified build, missing drive, foreign/exposed listener, duplicate/legacy/alternate-Node process, or missing infrastructure), inspect only the bounded log `.runtime\service-supervision.log` and state `.runtime\service-supervision.json`, and see [Service recovery](SERVICE-RECOVERY.md#windows-recovery) before retrying.

## Fresh installation

The bootstrap is pinned to Windows x64, PowerShell 7, tar.exe and the Toshiba configuration in scripts/volume.ps1. Git is required. From a clean checkout on a new PC with an empty managed root only, run the following.

```powershell
./scripts/bootstrap.ps1
. ./scripts/env.ps1
pnpm install --frozen-lockfile --ignore-scripts
./scripts/services.ps1
./scripts/media-tools.ps1
./scripts/infra.ps1
./scripts/volume.ps1 -Enroll
./scripts/start.ps1 -Build
```

The existing machine is already enrolled. Enrollment refuses an existing unmanaged root. Preserve the original ignored .runtime/volume.json and D:/MediaManager/.volume as a pair. Preserve .env, the PostgreSQL cluster and library server state separately from Git. Keep backups private. A clone has neither keys nor state. Never initialize over an existing data directory. Restore the previous identity and database from a trusted backup before reconnecting a populated drive. An archive may disappear when its upstream latest alias changes. Recheck origin and checksum before updating a pin.

The SSD hosts code, .tools, .runtime, secrets and databases. D:/MediaManager contains the managed media. MIN_FREE_GIB defaults to 20. Unsupported volumes fail closed. Verified writes use exclusive creation or non-replacing moves on the same volume. exFAT is not journaled. Keep a separate backup and safely eject only when idle. Verified imports move download staging files into the Library by atomic rename after a durable intent; no second full copy is kept, and cross-volume moves fail closed. Held items and failed validations stay in staging untouched. Library files and held files are never deleted. Generated examples, extracted covers, aligned subtitles, quarantine test inputs and small sidecars remain on the external disk.

Compose is an alternative infrastructure definition. It uses the same loopback ports and a separate data store. Never start it alongside the native processes. Set PGPASSWORD and REDIS_PASSWORD to long unique secrets, use Docker-managed volumes on the internal disk, start `docker compose up -d`, then use `./mm.ps1 migrate` and individual processes. Do not use scripts/start.ps1 with Compose. Compose has not run on this host. Native Memurai Developer is for development and testing, with a ten-day uptime limit.

## Approved files

For normal review, use [offer](ACQUISITION.md#offer-an-authorized-local-file) with a **request** ID. The direct `bind` workflow below uses an **asset** ID and a separately verified digest.

1. Confirm a non-generated request. For example, use `./mm.ps1 lookup mangabaka 'One Piece'` to cache public title metadata, then `./mm.ps1 say 'Download One Piece manga chapter 1'`. Confirm only the intended run. Look up the specific pending **asset** UUID with `./mm.ps1 pending`. A request UUID groups units and is used for traces.
2. Place your authorized single file directly under D:/MediaManager/Downloads/Complete. Keep its original. Use a simple filename and `./mm.ps1 intake 'example.cbz'` to inspect it. Independently check identity, run, edition and digest. A local hash alone cannot prove authenticity or ownership.
3. For a comic or chapter, use `./mm.ps1 bind <asset-id> 'example.cbz' <sha256>`. The bounded CBZ reader supports flat archives up to 128 MiB with at most 500 entries, 16 MiB per entry and 192 MiB expanded. Include ComicInfo.xml with Series, Year, Number, PageCount and LanguageISO. Use the catalog series name and run year, numbered JPEG/PNG/WebP pages, and en for manga. Keep annuals and variants distinct. Invalid transfers are isolated. Manual intake errors leave the input untouched.

Automatic comic downloads check the downloaded archive before anything is marked as owned. A run or pack must contain every requested issue (nested archives and per-issue folders included); an omnibus or book set is judged by present volumes without gaps and a plausible page count and recorded as "complete by edition". A wrong work, missing issue/volume or tiny page count is not imported, the reason is kept, and the next complete option is tried automatically. Odd file names are accepted when number and title content are right. Extras and TPB copies inside a pack are not counted as issues and duplicated content is not kept; existing user files are never deleted or changed. Any complete form of the requested work is chosen without asking (edition year and "collection instead of issues" do not block an edition); the app asks only when the work itself is in doubt, and tells the user in one plain sentence only at the end. One download can satisfy several open requests for the same work: the others wait without asking or starting anything, share the one stored copy, and all move to the next option if the download fails.
4. For video use a trusted MKV and two separate UTF-8 SRTs. Check each with intake. Obtain synchronization evidence before binding. Save a JSON file such as proof.json beside the files using the following schema. Replace every placeholder and use measured values. The hashes are lowercase SHA-256. Full dialogue and synchronization are operator attestations checked against time bounds and hashes. Do not claim a value you did not verify.

```json
{
  "verifiedFor": "<video-hash>",
  "tracks": [
    {"name":"english.srt","hash":"<english-hash>","language":"en","full":true,"forced":false,"verifiedDriftMs":80},
    {"name":"latino.srt","hash":"<spanish-hash>","language":"es-MX","full":true,"forced":false,"verifiedDriftMs":110}
  ]
}
```

Run `./mm.ps1 bind <asset-id> 'film.mkv' <video-hash> proof.json`. The file is copied with checksum verification and its originals retained. Unknown synchronization, forced-only tracks, a missing language or drift above 500 ms block automatic publication. Embedded streams are inspected. For externally supplied media, separate evidence is required in this build. Profile 7 remains on hold. The conversion approval helper binds both hashes and verification status. There is no automatic conversion or deletion command.

## Telegram

Follow [the quick start](../README.md#connect-telegram-and-try-a-real-download). The launcher checks getMe and getWebhookInfo before polling. It refuses to replace an existing webhook. Use a new bot, since setup consumes pending updates through the pairing message. Pairing grants access only to the human account whose private chat supplies the random code. Never share that code. The launcher saves the token, user ID and initial update offset in .runtime/telegram.env using exclusive creation. Keep the file and any backups private. The PC must remain awake and online. Telegram carries request text and replies.

Close the Telegram window to stop the paired bot. Restart by opening Telegram.cmd. No worker restart is needed. When you see BOT_ACTIVE check for another open listener. If pairing expires, reopen the launcher and use a new code. For a leaked token revoke it in BotFather, close the launcher and replace only TELEGRAM_TOKEN in .runtime/telegram.env for the same bot. Using a different bot requires separate update offset and conversation handling. Avoid switching identities in place. Do not combine launcher credentials with manual .env configuration. The manual CLI below is an alternative for an existing installation.

The [Bot API](https://core.telegram.org/bots/api#getupdates) uses outbound HTTPS. No router forwarding, VPN or public server is needed for commands. Playback on another device is separate. If a transfer stalls, send /status. The reply to confirmation includes a UUID for ./mm.ps1 diag trace. A Telegram notice can repeat after an interruption between sending it and recording success.

The four [xkcd](https://xkcd.com/) issues by Randall Munroe are for personal use under [CC BY-NC 2.5](https://xkcd.com/license.html). The adapter checks a pinned SHA-256, includes attribution and source links in ComicInfo.xml, and retains the original JPEG. The default request covers 1–3. Issue 4 is the separate download test. Requesting the rest is limited to this sampler and does not enable monitoring.

## Provider commands and credentials

Add only your own credentials to .env, one KEY=value per line. Never put secrets in arguments. Confirmed searches can send title queries to the configured metadata and discovery services. Use sources you have permission to obtain. The requester must review provenance. Searches and metadata do not authorize transfers.

| Command after ./mm.ps1 | Behavior |
| --- | --- |
| lookup tmdb or lookup metron followed by a quoted title | Uses TMDB_TOKEN or METRON_TOKEN. Metadata is cached before chat search. |
| art <provider-id> | Saves approved provider artwork to the external Artwork tree. |
| refresh tmdb-tv:<series-id> <season> | Gets aired episodes for that season. Refresh each desired season before requesting it. |
| indexers <query> | Uses PROWLARR_KEY on loopback port 9696. Suggestions start unauthorized. |
| authorized-cbz <PixelDrain-id> <trusted-sha256> <bytes> | Requests a bounded CBZ, resumes an existing partial only on an exact range match. Ctrl+C cancels. Repeat to resume. |
| mega-cbz '/Books/File.cbz' <trusted-sha256> <bytes> | Requires the official Windows MEGAcmd client, signed-in account and an exact permitted remote path. Does not accept secret links. |
| torrent-add <leaf.torrent or magnet> | Uses the dedicated qBittorrent v5 Web API on 127.0.0.1 port 8081 with QBIT_SID. Accepts a plain v1 info-hash magnet or a trusted torrent in Complete. Submits stopped. Disable external programs and redirects in the dedicated client. `./scripts/qbittorrent.ps1` starts the dedicated loopback profile and refreshes QBIT_SID. |
| torrent-status <info-hash> | Lists progress and file indexes. Some stopped magnets lack metadata. Use a permitted torrent file in that case. |
| torrent-start <info-hash> 0,2 | Selects just the specified indexes and rechecks priorities before starting. Only use an authorized job tagged media-manager under Downloads/Incomplete. |
| torrent-stop <info-hash> | Stops the matching managed transfer without deleting data. Completed files are not automatically imported from packs. |
| subtitles <tmdb-id> <release> | Lists OpenSubtitles candidates. Requires OPENSUBTITLES_KEY and sometimes OPENSUBTITLES_TOKEN. |
| sub-get <file-id> <runtime-seconds> | Uses provider quota. Saves an original for review. Only use with a permitted file and available free quota. |
| sync reference.srt candidate.srt <runtime-seconds> | Runs ALASS against an already timed reference. Keeps inputs, reports 95th percentile start difference and saves a new file for review. |
| telegram | Start the optional long-poller with TELEGRAM_TOKEN and TELEGRAM_USERS set to comma-separated numeric IDs. Use one poller. Telegram.cmd loads the separate pairing file for the listener. |

See [Acquisition](ACQUISITION.md) for GetComics, Nyaa, AniList, Prowlarr, Internet Archive, optional Brave search, source manifests, review commands and the operator API. The private indexer profile supplies its own key to the launcher and worker. Prowlarr searches 1337x through the private loopback FlareSolverr proxy; `./scripts/indexer-setup.ps1` configures Nyaa and 1337x and verifies both. `./scripts/qbittorrent.ps1` refreshes `QBIT_SID` for the dedicated loopback profile.

## Releases and reading order

The optional ignored .runtime/releases.json is a local edition feed. An example for a cached title follows. Use actual licensed English edition metadata. Only enter an edition once per unique ID. Quality is an operator preference from 0 to 100.

```json
[{"title":"mangabaka:377","editions":[
  {"id":"example","format":"volume","volume":1,"language":"en","quality":95,"start":1,"end":8,"released":"2020-01-01"}
]}]
```

These values illustrate the file format only. Use `./mm.ps1 feed` then `./mm.ps1 reading <title-id>`. Formats are chapter, volume, issue, annual, collection and variant. Non-numbered editions are kept out of standard samples. Bind a volume with `./mm.ps1 bind <pending-unit-id> <file.cbz> <hash> volume-<edition-id>` once its coverage is requested. One file covers the corresponding units and the progress table remains keyed by chapter. Changes to the preferred edition never remove previous files. The hourly worker reconciles the feed and enabled TMDB TV seasons. Watch status is independent of request status.

## Annuals reading order

Linked annuals use additive `book_annuals` rows with explicit `after`/`before` anchors, fractional sort keys, and optional/required metadata (`required` is optional by default). Operator CLI verbs: `./mm.ps1 annual-add <parent-id> <annual-id> <annual-number> <year> <after|before> <issue> [required|optional] [edition-id]`, `./mm.ps1 annual-place <annual-id> <after|before> <issue> [rank]`, `./mm.ps1 annual-required <annual-id> <required|optional>`, `./mm.ps1 annual-state <annual-id> <active|cancelled|stopped>`, `./mm.ps1 annuals <parent-id>`, `./mm.ps1 annual-overview <parent-id> [complete] [selected-ids]`, `./mm.ps1 annual-plan <parent-id> [complete] [select=id,id]`, and `./mm.ps1 annual-sync <parent-id>`. `reading <parent-id>` includes active anchored annuals interleaved by fractional position; required annuals attach only to explicit complete-run plans. The HTTP API exposes authenticated `GET /v1/annuals?parent=<id>` and operator `POST /v1/annuals` actions `create`, `place`, and `required`. After a comic publication with annuals, the worker reconciles Komga fractional `numberSort` and the ordered read list; titles without annuals make no extra calls.

## Diagnostics

Use `./mm.ps1 diag summary`, health, jobs, failures, stalled, compatibility, providers, searches, transfers, repeated or `trace <request-id>`. Health includes both queues. `./mm.ps1 diag searches - 10 0` lists the first ten search records. Replace the dash with a full request UUID to filter searches or transfers. `./mm.ps1 diag transfers` flags active steps with no progress for 30 minutes, including steps waiting for configuration. Trace merges search and job events in time order. The operator chat retains the human-readable details. Read-only output excludes raw search text and release links. The private HTTP endpoint is GET /v1/diagnostics at 127.0.0.1 port 3210 with a Bearer DASHBOARD_TOKEN header and query fields view, trace, limit (1–50) and offset (0–10000). No CORS or external binding is needed.

For stdio MCP set the working directory to this repository, use .tools/node-v24.24.0-win-x64/node.exe and arguments `--env-file=.env dist/apps/manager/main.js mcp`. It exposes one read-only report tool. Run `./mm.ps1 explain` for an optional local hypothesis about sanitized historical error counts, or suggest followed by a quoted title for spelling ideas. Confirm with the catalog. No model output triggers a transfer.

See [NETWORK](NETWORK.md) for private access and measurements. See [TESTING](TESTING.md) for evidence and [BLOCKERS](BLOCKERS.md) for remaining verification.
