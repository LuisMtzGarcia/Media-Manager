# Media Manager

A local-first media acquisition and library workflow for Windows. Media Manager accepts requests from local chat or Telegram, searches configured providers, verifies and organizes downloads, and delivers finished comics, manga, anime, movies and TV to Komga and Jellyfin. Existing media and Plex libraries are never modified.

## Features

- **Request intake:** local interactive chat, a loopback web chat, Telegram and a CLI.
- **Discovery:** GetComics, Nyaa, Prowlarr and related providers with daily request limits.
- **Verified acquisition:** archive safety checks, content checks, one-copy imports and replacement copies when a chosen download fails.
- **Library delivery:** organized files on a verified external drive, with one stored copy and Komga/Jellyfin availability checks.
- **Request messages:** started, ready and setback notices, plus review questions when the work itself is unclear.
- **Operations:** diagnostics, structured logs, backups with restore verification, and optional service recovery.

## Architecture

- `apps/manager` — NestJS HTTP API, queue worker, command-line entry points, web chat and read-only MCP server.
- `packages/core` — domain logic for catalog, requests, discovery, intake, archive verification, storage, messaging and library sync.
- PostgreSQL — durable catalog, requests, assets and settings.
- Redis/BullMQ — disposable delivery and search jobs.
- `web/` and `guide/` — optional offline visual studies and field-guide content.
- External services — Komga, Jellyfin, Prowlarr, FlareSolverr and a dedicated qBittorrent profile when configured.

## Requirements

- Windows x64 with PowerShell 7.
- Node.js 24+ and pnpm 10.
- PostgreSQL and Redis/Memurai for the local data services.
- An enrolled external drive for managed media.
- Komga and/or Jellyfin for reading and playback.
- Optional provider credentials in `.env` for the features you enable.

## Quick Start

For an existing installation on this PC, connect the external drive and run:

```powershell
./scripts/start.ps1
./mm.ps1
```

You can also double-click `Media Manager.cmd`.

For a fresh machine, follow the full preparation steps in [Operations](docs/OPERATIONS.md#fresh-installation). In short:

1. Install dependencies with `pnpm install --frozen-lockfile --ignore-scripts`.
2. Configure the private `.env` file and connect the enrolled external drive.
3. Start the local services and build with `./scripts/start.ps1 -Build`.
4. Open Media Manager with `./mm.ps1`.

## After Hours

After Hours is the offline visual side of the project: interactive mock studies and art tools that have no access to your live library or requests. Connect the external drive before opening the launchers.

- **After Hours Store.cmd** — walkable sample media store with shelves, a Staff Picks spinner and inspectable mock covers.
- **After Hours Guide.cmd** — offline art-direction field guide with finishes, plates and lighting controls.
- **After Hours Motion.cmd** — standalone first-person movement and camera test space.

The studies are development/demo tools; they do not read, play or change your managed media.

## Common Commands

```powershell
./mm.ps1                         # local interactive chat
./mm.ps1 help                    # command reference
./mm.ps1 library                 # installed media
./mm.ps1 pending                 # work awaiting review or held
./mm.ps1 diag health             # service and queue health
./mm.ps1 diag summary            # diagnostics summary
./mm.ps1 say status              # request status
```

Inside chat, use `/lookup manga One Piece`, `/lookup anime Frieren` or `/lookup movie Big Buck Bunny` to find a title before requesting it. Use `/searches`, `/results`, `/why`, `/cancel` and `/retry` to inspect and manage requests.

## Safety and Configuration

- Keep `.env`, `.runtime/`, downloaded media and private logs out of Git.
- Media is written only after the external drive and library locations are verified.
- Never format or delete user data. Plex and unrelated services are left untouched.
- Provider limits, approvals and source permissions are enforced; do not bypass them.
- Create and verify backups with:

```powershell
./scripts/backup.ps1 -Action Backup
./scripts/backup.ps1 -Action VerifyRestore -ManifestPath "<manifest-path>"
```

- Local services listen on loopback only unless a feature is explicitly configured for private network access.

## Development

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm check          # TypeScript type checking
pnpm build          # compile manager and packages
pnpm test           # unit and integration tests
pnpm lint           # Biome lint
pnpm integration    # opt-in live integration tests (requires .env and network)
```

## Project Layout

- `apps/manager/` — API, worker, CLI, web chat and MCP entry points.
- `packages/core/` — core domain logic.
- `migrations/` — versioned PostgreSQL migrations.
- `scripts/` — setup, service, backup, deployment and diagnostics scripts.
- `tests/` — unit, isolated and live tests.
- `docs/` — operating, acquisition, testing and recovery documentation.
- `web/`, `guide/` — optional visual studies and guides.

## Documentation

- [Acquisition guide](docs/ACQUISITION.md)
- [Operations guide](docs/OPERATIONS.md)
- [Service recovery](docs/SERVICE-RECOVERY.md)
- [Testing](docs/TESTING.md)
- [Status and recovery notes](docs/RESUME.md)
- [Known blockers](docs/BLOCKERS.md)
- [Private networking](docs/NETWORK.md)

## Status

Personal local-first project under active development; interfaces and behavior may change. Not affiliated with Komga, Jellyfin, Plex or any content provider.
