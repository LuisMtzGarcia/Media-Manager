# Media Manager

A private Windows media workflow with local chat, explicit confirmation, a PostgreSQL catalog, a BullMQ worker and two dedicated media servers. The visual studies use mock data and have no access to the catalog.

## Try it now

Double-click **Media Manager.cmd** in this folder or run `./mm.ps1` in PowerShell 7. If the PC has restarted, connect ExtHDD and run `./scripts/start.ps1` first. Nothing starts automatically at Windows sign-in.

Enter these messages one at a time.

```text
What is downloading?
Download Superior Spidermna
cancel
Download Harbor Lights episode 2
yes
```

The misspelling should produce three runs. The episode request creates a six-second original audio/video test pattern with English and Spanish captions. The worker will notify the open chat when Jellyfin discovers the file. Use `/exit` to leave chat. To try a series continuation, select Signal Harbor again, confirm, then ask for the rest. Reconfirm the proposed units. Confirmation of the sample is idempotent.

| Open on this PC | What to expect |
| --- | --- |
| [After Hours](http://127.0.0.1:4173) | Eight mock studies under the Studies menu. Swipe the reel or try [the 3D store](http://127.0.0.1:4173/#walk). |
| [Komga](http://127.0.0.1:25601) | Sign in as `manager@localhost.invalid` with KOMGA_PASSWORD from the local ignored .env. Comics and Manga libraries contain generated examples. |
| [Jellyfin](http://127.0.0.1:18096) | Sign in as `manager` with JELLY_PASSWORD from .env. Look under TV Shows for Harbor Lights. |
| Local diagnostics | Run `./mm.ps1 diag summary` or `./mm.ps1 diag failures`. HTTP requires a bearer token. |

Keep .env private. Never paste the file into chat. These are development services. Access from another device requires separate private networking and non-admin accounts.

## Useful commands

```powershell
./mm.ps1 help
./mm.ps1 library
./mm.ps1 pending
./mm.ps1 say 'Download Signal Harbor'
./mm.ps1 say yes
./mm.ps1 diag trace 0cbf038c-3246-4e32-84c6-aff43f22cce3
./mm.ps1 suggest 'Superior Spidermna'
./mm.ps1 lookup mangabaka 'One Piece'
```

The trace UUID is from this host's verified manga run. Use the UUID returned by a new request for another trace. Metadata lookup enables a title search. Only generated fixtures have built-in sources. Real requests wait for a permitted file or an explicitly approved transfer. The [operations guide](docs/OPERATIONS.md) explains importing an owned CBZ or MKV, adding verified subtitles, polling Telegram and configuring providers.

## Project guide

- [Status and owner actions](docs/REPORT.md), [recovery](docs/RESUME.md), [testing](docs/TESTING.md) and [remaining work](docs/BLOCKERS.md)
- [Requirements](docs/REQUIREMENTS.md), [acceptance criteria](docs/MILESTONES.md), [progress](docs/PROGRESS.md) and [decisions](docs/DECISIONS.md)
- [Private networking](docs/NETWORK.md) and [collector shop study](docs/RETAIL.md)

No Git remote was used. Plex and existing media were left alone.
