# Resume

**December 22 Store default.** Approved filtered lighting starts in Baked mode on fcbe73c4. Press L to compare Original. Inspection controls retained. Previous package 27c42a54 remains available for rollback.

**Movie acquisition.** Target Dune (2021), Wikidata Q60834962. The first eight unqualified results only identified the 1984 film. Result 15 uses a multilingual label. No verified source or matching intake file yet. Backend and QA integrated. Both year formats tested. Live lookup returned only Q60834962. 49 tests passed. Local discovery is in review with no verified feature or enabled transfer. Use /searches to resume.

**December 18 downloads.** Verified ExtHDD, private service startup, launcher chat, and the live xkcd 4 to Komga sampler. PowerShell 7 is available locally in ignored .tools/pwsh. The sampler used simulated messaging. Local chat /download-bunny saved the full 64,657,027-byte MP4 to Downloads/Complete. Verified SHA-256, H.264 320x180, AAC and 596.458 seconds via ffprobe. No playback or Jellyfin import claim. Backend and QA merged. All 47 unit tests passed. See ACQUISITION.md.

**T3 Code · December 18.** The orchestrator integrates on master. Reuse the three area chats by branch per AGENTS.md. Their clean worktrees started at 926b1da. They exclude the unfinished inspection changes in the root checkout. Verify the actual base before assigning dependent work. No remote or push.

**December 18 inspection handoff.** Store previously selected 27c42a54. Full headless Edge desktop and emulated touch passed on rerun after an intermittent manga rotation failure. Verified volume and full hash with launch suppressed using signed temporary PowerShell 7. Check pwsh availability before using the shortcut. Owner review pending.

**Agent setup (December 18).** Codex coordinates. DeepSeek Flash implemented the pending-cover E regression. Full staged desktop and touch checks passed in headless Edge on dd65ddc4. With pending mouse-look edits on 27c42a54, cancellation and DVD retry passed but the later manga rotation assertion failed. On this PC, local-ai status checks without starting. The delegation skill starts fast on demand. Verified cold inference, concurrent reuse, profile protection and idle shutdown. Host configuration lives outside Git.

## Active goal • After Hours • December 14

**Checkpoint 2 captured mouse inspection ready for owner review.** Step forward, press V and strafe to see the street. M toggles sound. See ATMOSPHERE for references. Owner approved the direction December 14. Open **After Hours Store.cmd** with ExtHDD connected. Offline sample D:/MediaManager/Design/After Hours/After Hours - Aisles fcbe73c4.html. Walk up to the posters at the ends of the two low video racks. Turn right just before the racks to cross into Comics. Walk between the video racks and look down the top row to see the tilted cases and printed spines. Press E to inspect a cover and E again to return it. Turn Staff Picks with Q/F, wheel or buttons. Get feedback and approval on the playable sample before full buildout. The eight prior studies and After Hours Guide.cmd (1aa276f4) remain independent. User correction on December 14. No AI artwork in the build. Use authentic published comic, manga and video covers. Keep generated concept sheets and Aisles-Art-01.png excluded. See PROGRESS for the latest build and verification.

M41a is ready to try in **After Hours Motion.cmd**. Offline build 78cb730f is separate from the artwork. Click inside, try WASD and mouse, C for settings, E on a ring, R to reset and Escape to release. Movement defaults to 20 ms smoothing half-life. Tablet inputs have passed emulation only. No approval needed to test controls.

M38–39 and independent M40a–b setup verified. M40c shop, lighting and print masters in Design/After Hours/Aisles/ee2565fe-eeae-4b10-b46c-088ba65ffe9e. Proof screenshots in Aisles/dd65ddc4-1797290879273. Desktop fast-turn timings in TESTING. Physical iPad performance still pending. TV, Anime, working counter, staff room, pairing and live library remain outside this two-aisle preview. Read the last section of PLAN for all confirmed preferences. All modeled assets throughout the store must use Blender. No playback, reading or player launch. Preserve Plex, existing media, service privacy and the separate studies.

PowerShell 7, . ./scripts/env.ps1. Verify the fast 16,384-token local model before delegation. Project-local .tools includes official Blender 5.2.5 LTS and KTX 4.4.2. All guide source imagery and generated project assets are on verified ExtHDD, outside Git. The calibration stage is b9c528b1-ef55-4e85-a9dd-1eec90075391. See TESTING for exact offline and validation commands. The private source list is in guide/source.ts. Review PROGRESS and git log -3 --oneline for checkpoints.

Before M44/M47 read the shelf data preflight at the end of TESTING. Use guide/inventory.ts for aggregate coverage. Genre and back-cover enrichment are still needed.

## Acquisition baseline

M35–37 verified. Running libraries contain the five new generated units. All three public lookups reached review with no third-party transfer. Passed 43 unit and 28 integration tests, strict checking, lint and the two opt-in live suites. The live worker and API have loaded migrations 008–009. Use git log -1 --oneline for HEAD.

Read PROGRESS, MILESTONES, REQUIREMENTS, DECISIONS and BLOCKERS. Generated sample requests are complete with one notice each. Use the opt-in samples.running test to recheck them. For a new sample follow ACQUISITION with Meteor Transmission episode 2. Owner-supplied files use the offer command. Live Telegram pairing and actual device playback remain unverified.

## Acquisition • 1337x • December 18

1337x is enabled in the private Prowlarr profile through a private loopback FlareSolverr 3.5.2 proxy (pinned under ignored `.tools/FlareSolverr`). `./scripts/indexer-setup.ps1` installs/checks FlareSolverr, starts it on 127.0.0.1:8191, configures the Prowlarr proxy, tag and 1337x indexer (1000 queries/day), and verifies Nyaa and 1337x. `./scripts/prowlarr.ps1` reuses these processes on launch. Prowlarr exposes 1337x magnets only on detail pages; discovery follows Prowlarr's loopback download redirect for up to eight top candidates to get lowercase v1 info hashes. `./scripts/qbittorrent.ps1` starts the dedicated loopback qBittorrent profile under `.runtime/qbittorrent` and refreshes `QBIT_SID` in ignored `.env`; `./scripts/start.ps1` calls it before the worker. Run `node --env-file=.env --test dist/tests/indexers.live.js` for the opt-in live 1337x check. No normal desktop qBittorrent settings were changed.
