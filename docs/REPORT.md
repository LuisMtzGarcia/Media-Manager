# Media Manager on 14 December 2026

**After Hours art review is ready.** Open **After Hours Guide.cmd** with ExtHDD connected. M38–39 provide 48 attributed research plates, three original concept images, surface and type direction, inspection designs, a floor plan, storyboards and a live material test. Blender 5.2.5 LTS and KTX Software 4.4.2 are installed locally. Ten technical samples passed export and browser checks. The next decision is approval of the art direction. No production model, store integration or physical iPad test has been completed.

**Release discovery is running.** See [Acquisition](ACQUISITION.md) for the workflows and [Telegram setup](../README.md#connect-telegram-and-try-a-real-download) for the owner test. Use `/lookup anime Frieren` or `Download Superior Spider-Man 2013 issue 1` in local chat, confirm the intended scope and check `/searches`. The live metadata test reached review for all five categories. The full transfer and library tests used generated files. A real xkcd issue passed with simulated messaging. Live Telegram is unpaired.

**The local workflow is usable.** Open **Media Manager.cmd** from the [project folder](../). Enter `What is downloading?` to see twelve generated units. To run a fresh test, enter `Download Harbor Lights episode 2` and then `yes`. Leave chat open until it announces discovery in Jellyfin. The [quick start](../README.md) has sign-in instructions. After Windows restarts, connect ExtHDD and run `./scripts/start.ps1` first.

## Evidence on this PC

| Local service | What worked |
| --- | --- |
| [Komga](http://127.0.0.1:25601) | Signal Harbor issues 1–3, Paper Comet chapters 1–3 and Signal Pages chapters 1–3 became available. The server delivered a 1200-pixel page for each Signal Pages chapter. A separate Proof Pages volume is a test fixture. |
| [Jellyfin](http://127.0.0.1:18096) | Harbor Lights S01E01, Meteor Transmission S01E01 and Midnight Test Pattern are generated clips. Both new clips served the MKV header with HTTP 206. Their audio uses test tones. |
| [After Hours](http://127.0.0.1:4173) | Eight independent mock studies including three 3D scenes. Walk the store and On the shelf were selected. The field guide runs separately. |
| Diagnostics on port 3210 | Authenticated, bounded reports. Run `./mm.ps1 diag summary`. A local 30-request sample for five jobs gave a 95th percentile of 1.83 ms. This is a small idle-host measurement. |
| PostgreSQL 17.12 on 15432 and Memurai Developer on 16379 | Restarted both and recovered queued work. The continuous BullMQ worker was idle with one delayed monitor and zero failed jobs at the last check. |
| Prowlarr on 9696 | Private profile with Nyaa and 1337x through loopback FlareSolverr. Live metadata parsed and 1337x detail magnet hashes resolved. |
| qBittorrent on 8081 | Dedicated loopback profile. QBIT_SID refreshed at launch; live 1337x torrent downloaded with the app's managed selection. |
| LocalAI-Lab on 8080 | Verified fast with a 16,384-token context. Used for bounded code and documentation reviews and test design. Discovery and decisions work independently. |

All eight checked listeners used 127.0.0.1. Chat and the read-only MCP tool start on demand. Telegram is off. Plex and its library were left alone. No Windows sign-in task, firewall change, purchase or Git push.

**The regression suite passed 43 unit tests and 28 integration tests** with simulated Telegram and real xkcd. The running worker also completed and replayed three sample requests, each with a single notice. Earlier separate checks include three Edge browser runs, one five-category remote discovery test and two isolated qBittorrent tests. The latest pack test followed a confirmed two-issue request through an approved generated three-issue torrent, two local peers, integrity verification and Komga scans. Both requested Tidal Charts issues were published. The third issue was skipped and one notification was recorded. TypeScript, lint and dependency audit passed. See [verification](TESTING.md) for commands and [progress](PROGRESS.md) for earlier runs.

## Scope and remaining work

| Milestones | Result |
| --- | --- |
| M00–02, M04–05, M07–08 | Verified local project recovery, runtime, logging, storage controls, title matching, conversation and replay. A typo in Superior Spider-Man prompted three distinct runs. |
| M03 | PostgreSQL and a Redis-compatible queue work on Windows. Memurai Developer has a ten-day uptime limit. Docker and WSL are absent. Validate the included Compose option with Redis OSS before relying on it. |
| M06, M09–11 | MangaBaka search and a cover download worked. Approved CBZ intake, edition coverage, chapter progress and Komga work. Live credentialed providers, physical edition replacement and Tachimanga progress remain open. |
| M12–14 | Video inspection, subtitle timing and Jellyfin were exercised. Dolby profiles and Atmos classification used synthetic metadata. No real Profile 7 conversion, device playback or physical AirPods verification. External MKVs require measured full English and Spanish SRT evidence. |
| M15 | Private allowlisting, polling, duplicate updates and retries tested with simulated transport. Live delivery awaits the bot and owner chat. |
| M16–17 | Verified sampling, continuation, hourly reconciliation, interrupted jobs, discovery and notification recovery. Monitoring uses known releases, the local edition feed, exact AniList IDs and configured TMDB seasons. |
| M18 | [Network procedure](NETWORK.md) ready. Ethernet negotiated 100 Mbps. Check the cable and gigabit port before buying mesh. Measure the actual player path and peak bitrate. Private remote access requires owner enrollment. |
| M19–21 | Authenticated diagnostics, interactive studies, [retail guide](RETAIL.md), adversarial fixes and recovery notes delivered. The separate future library remains deferred. |
| M22–31 | Persistent searches, alternate queries, drift checks, read-only listings, ranking, operator and chat controls, authorization, selective transfer, archive conversion and library scans verified within the limits below. |
| M32–34 | Verified serial torrent pack selection, cancellation before start, exact-ID anime monitoring, simulated TV season lookup, search queue health, paged discovery and transfer reports and redacted request traces. |
| M35–36 | Verified extra chapter consent and reuse, request-scoped owned file offers and real worker publication of five generated units. See the [sample walkthrough](ACQUISITION.md#try-the-running-libraries). |
| M37 | Public lookups through chat confirmation and full discovery reached 96 manga, 17 anime and 54 movie listings for review. No authorization was inferred from these results. |

[Milestones](MILESTONES.md) maps the [original requirements](REQUIREMENTS.md) to checks. The [operations guide](OPERATIONS.md) covers owner-approved files. Generated titles and the four licensed xkcd sampler issues have built-in sources. Other transfers require exact owner-authorized source entries, scoped consent and acquisition enabled for the request. Manual binding is also supported. Provider search alone cannot authorize a download.

## Decisions and known limits

- Strict NestJS modules share PostgreSQL state. BullMQ schedules and delivers work. The worker rechecks durable state and published hashes on recovery. Deterministic matching works offline. See [decisions](DECISIONS.md).
- State is on the SSD. Managed media, copies, covers and quarantine are under D:/MediaManager on the verified Toshiba USB volume. Free space was about 1.919 TB. A real unplug during writing was not attempted. No automatic media deletion. Conflicting partials can require manual review.
- Library scan verification is bounded to 2,000 books per collection and the newest 100 video items. An older item can remain pending. Telegram can repeat a notice if interrupted after sending and before committing. Generated archives, staging and failure fixtures remain for inspection.
- Keep credentials private in the ignored .env and project runtime files. See [blockers](BLOCKERS.md) for TMDB, Metron, OpenSubtitles, Prowlarr, qBittorrent, PixelDrain, MEGA, Tailscale and device prerequisites. No third-party accounts were connected.

**Next task — M15.** Pair using Telegram.cmd and test Download xkcd from the owner's private chat. No token should be pasted into this conversation.

## Acquisition commits

```text
91ddeed Licensed xkcd sampler
0956f17 Telegram pairing
5a33ec0 Persistent search state
5905936 Discovery and deterministic classification
be9f10c Scheduling and review gates
7f827b3 Verified transfers and archive handling
f61d5be Prowlarr, AniList and isolated torrent selection
f222f31 Archive fallback, drafts and CBR conversion
9dfac5b Chat lookup and fallback after approved releases fail
209cb79 Serial pack selection and Komga integration
a9dd122 Anime monitoring and TV season refresh
```

## Earlier local work record

Ten metered local reviews and suggestions used 7,251 prompt and 1,366 completion tokens, 8,617 total. This excludes an incomplete call and unmetered application tests. Suggestions were reviewed against code and tests. No estimate of subscription savings.

Local implementation history through the tested worker follows. Run `git log --oneline` for this handoff and any newer commits.

```text
6a6353a chore: establish project memory and traceable acceptance criteria
74d9f5b build: bootstrap verified standalone Node and pnpm on Windows
6412879 feat: scaffold strict Nest workspace with title matching and sampling tests
e2c802d feat: persist catalog and work state with PostgreSQL migrations and BullMQ
8e1529f feat: persist confirmed requests with idempotent continuation and drive enrollment
7f5aae1 feat: deliver validated generated comics through the live Komga queue
da3552a feat: inspect bilingual video fixtures and verify Jellyfin publication
4752934 feat: add authenticated health, MCP traces and optional local inference
bdcf39b feat: authorize Telegram polling and retry notifications independently
4a4b16f feat: enrich the catalog from metadata providers and store verified cover art
cf304b7 feat: validate resumable authorized transfers and test crash recovery
4210b62 feat: add eight independent media browser studies and touch checks
6dfd5dd fix: correct catalog identities and isolate request context across titles
24e0237 feat: bind approved media and subtitle evidence to pending requests
30f938b feat: align external subtitles and enforce bounded log retention
9f52954 feat: reconcile releases and retain chapter progress across volume editions
169a68f fix: resume scans from published hashes and patch image handling
f09b2b4 feat: launch private services and chat with the persistent worker
b0164bb fix: recheck approved subtitles on scan and notification retries
```
