# Verification ledger

M00. git var GIT_AUTHOR_IDENT confirmed requested local identity after sandbox denied .git/config. Run git check-ignore .env .runtime/state app.log sample.cbz and inspect git status --short before commits.
All four ignore checks passed. LocalAI-Lab rediscovery outside sandbox succeeded at 127.0.0.1:8080/v1, fast, 16384, idle.

M01 verified Windows 11 Pro, Ryzen 7 5800X3D, RTX 3080 Ti, 32 GiB, internal NVMe and healthy Toshiba USB ExtHDD exFAT (1,919,238,406,144 bytes free). Ethernet 2 at 100 Mbps. Plex running and qBittorrent installed. Node 24.24.0 and pnpm 10.34.10 loaded from .tools. PostgreSQL 17.12 version checked.

M02. Nest standalone CLI matched the typo to three Superior runs. Strict build, lint and 3 tests passed for ambiguity, aliases and sampling. Local databases answered SELECT and PING.

M03. PostgreSQL migration applied twice with matching hashes. 2 live tests passed for title matching and BullMQ deduplication and scheduler on Memurai. Portable JRE 21 and Komga jar verified by SHA256.

M08 and M16. 3 live tests passed including concurrent message replay, sampling, confirmation, continuation, next-season limits and actor isolation. The original single-transaction harness masked row locking, so tests now use a fresh schema and independent connections. M05 Toshiba enrollment created new managed folders. Komga loopback listener verified.

Run pnpm mm migrate, pnpm mm say 'Download Signal Harbor', pnpm mm say yes, pnpm mm drain, pnpm mm say status. All three were available after retry, one NOTIFIED. Replays dedupe. pnpm test passed 7. Local review raised ZIP size and XML entities. Verified per-entry cap precedes extraction and kept DTD rejection and entity processing off.

pnpm mm say 'Download Harbor Lights episode 1', confirm using pnpm mm say yes, then pnpm mm drain. Verified Jellyfin 127.0.0.1:18096 library ID and notification. All 4 libraries have watchers off. ffprobe 8.1.3, MediaInfo 26.10 and mkvmerge 104 agree on four streams. dovi_tool 2.3.4 version only. Portable archives rechecked via scripts/media-tools.ps1.

pnpm mm diag health, pnpm mm diag trace 2106c135-28d2-4674-836d-51e893f0bec3 2, pnpm mm suggest 'Download Superior Spidermna' and pnpm mm explain exercised. Local summary misread historical errors as current. Clarified prompt. Counts and status are authoritative. Dashboard and MCP live test completed in 218 ms and 2.6 s including startup.

M15/M16/M17. 17 unit and 6 live checks passed. Injected replayed Telegram updates into an isolated PostgreSQL schema with fake transport, volume loss, failed notification, retry and missed monitoring. One notice and one request survived duplicate delivery. No external messages sent.

pnpm mm lookup mangabaka 'One Piece' returned primary ID mangabaka:377 (1997). pnpm mm art mangabaka:377 verified signed-origin image format and published cover-134f657ecfa3.jpg. No chapters obtained. Redis OSS restart still unverified.

M09/M17/M18. 22 unit and 8 live tests passed. Real worker crash recovered after lock expiration. Generated transfer on exFAT verified fallback, duplicate publication and quarantine. Added NETWORK and RETAIL references.

pnpm studies:build and pnpm studies:test passed 3 Playwright Edge runs at 1440x900, 744x1133 and 1133x744. Tested swipe, saving, paging, collection detail, 3D transitions and mock rack metrics. Run pnpm studies to restart on loopback. The current machine has not been tested from an actual iPad.

M21 review. Fixed stale season carryover on cross-title requests, wrong item kinds, seeded metadata overwrite and cross-actor duplicate detection. Corrected 1986 Transformers provider ID and 2018 Superior run. Migration 002 applied twice. 22 unit and 8 integration tests passed.

pnpm integration passed all 10 tests. New tests use a disposable SQL schema and small generated files under D:/MediaManager. A changed source hash held the asset, restoring the manifest allowed an independent scan and notice. Video copy resumed at byte 1024. Missing or swapped subtitle evidence cannot authorize it.

M04/M13. Isolated 1 KiB rotation test retained only the two configured archives. OpenSubtitles mock rejected forced tracks and untrusted download links. Real ALASS corrected a 2 s offset across 42 cues, 95th percentile error under 100 ms, both original files unchanged. CLI diag summary works.

node --env-file=.env --test dist/tests/releases*.js. Verified future/special filtering, air-date gaps, edition exclusions, volume sample and progress. The Proof Pages fixture persists in Komga, SQL test schema was disposed.

M21. 26 unit and 13 live tests passed, lint clean. Verified Komga serves a 1200px generated page and Jellyfin returns HTTP 206 with the requested MKV header. After a failed scan, a second worker verified the published hash without accessing the original. Upgraded sharp to 0.35.5 and reran pnpm audit clean.

Chat first hit a closed stdin in a pipeline. Moved readline initialization after DB connection and passed pipeline input into Node. Piped status, typo, cancel and exit worked. Worker request 0cbf038c-3246-4e32-84c6-aff43f22cce3 completed. Seven available units (3 comics, 3 manga and 1 episode).

28 unit and 14 integration tests passed. The new test uses an isolated SQL schema and simulated publication under Processing. Missing tracks prevented a scan. Both missing and changed tracks suppressed delayed notices. Restoring matching evidence permitted exactly one notice. Lint passed. The generated sample still has embedded tracks.

## Current regression procedure, 2026-12-12

Run in PowerShell 7 from this checkout. The live suite requires the enrolled ExtHDD, PostgreSQL, Memurai, Komga, Jellyfin, local media tools and the completed Signal Harbor issue 1 and Harbor Lights episode 1 workflows above. Use the normal worker and wait for availability. The integration suite writes controlled samples on the external drive, creates and drops dedicated test schemas and uses separate crash queues. It leaves samples in place. Do not point it at production libraries.

```powershell
./scripts/start.ps1
. ./scripts/env.ps1
pnpm.cmd check
pnpm.cmd lint --diagnostic-level=warn
pnpm.cmd test
pnpm.cmd integration
pnpm.cmd studies:build
pnpm.cmd studies:test
pnpm.cmd audit
./mm.ps1 diag health
@('What is downloading?', '/exit') | .\'Media Manager.cmd'
```

On this host the final counts were 28 unit, 14 integration and 3 Playwright Edge runs. All 45 passed with no skips. Type checks, warning-level lint, builds and audit passed. Logs in ignored .runtime include unit-results.log, live-results.log and ui-results.log. A clean git archive of b0164bb in a new ignored directory had no .env, installed from the local store with pnpm install --offline --frozen-lockfile --ignore-scripts and passed pnpm test plus pnpm studies:build. No second database, fresh full machine installation or new disk enrollment was attempted.

Repeated startup reused the tracked worker. After explicitly reloading the idle worker for the recovery fix, the launcher listed seven units. Get-NetTCPConnection showed 127.0.0.1 on ports 3210, 4173, 8080, 15432, 16379, 18096 and 25601. Diagnostics returned 401 without a token. For a local performance check time 30 authenticated GET requests to /v1/diagnostics?view=jobs&limit=5 with Invoke-RestMethod, sort elapsed times and inspect the 29th. Observed 1.83 ms. Keep the token in memory.

Hardware evidence ends at the PC, USB drive and loopback servers. Neither emulated tablets nor range reads establish device playback or LAN throughput. See [NETWORK](NETWORK.md) and [BLOCKERS](BLOCKERS.md).

2026-12-12. 29 unit tests and a separate opt-in test passed. After pnpm build, node --env-file=.env --test dist/tests/telegram.sampler.js downloads xkcd #4, scans Komga, verifies the returned page hash and checks one simulated notice. The disposable SQL schema is dropped. The comic stays in Komga. Source metadata via the [official JSON feed](https://xkcd.com/json.html) and copying under the [xkcd license](https://xkcd.com/license.html).

2026-12-12 Telegram launcher. 31 unit, 14 standard integration and one opt-in publisher download passed. Lint and strict build passed. A simulated update requested xkcd #4. The local delivery channel did not claim the notice. Two Telegram delivery passes produced one simulated notice. Komga served the original JPEG. Interactive Telegram.cmd masked an invalid test token and created no configuration. Pairing tests covered stale codes, groups, bots, wrong identities, wrong codes and active webhooks. Live Telegram remains unverified. The prior three browser results are separate. The After Hours process was reused.

M22. Applied migration 004 twice. Isolated search transaction test passed for duplicate confirmations, shared assets and actor isolation. Fixed pending SQL alias, verified empty queue.

M23/M24/M26. Live metadata only. GetComics RSS and HTML found six results for Superior Spider-Man 2013. Buttons led to intermediate pages. Nyaa English literature RSS and HTML returned seven for a volume query. Found submitter and two files on detail. Four unit checks and search integration passed. Build, lint and dependency audit clean.

M29/M30 in progress. Verified owner-scoped reviews, source revocation, explicit extras, disabled-by-default acquisition, concurrent idempotency, alert delivery, daily expiry, retry and provider cooldown. Five integration checks passed. Added operator API with a distinct token.

M27/M28. Confirmed comic from a ZIP pack, manga, movie, TV, anime and anime movie in isolated SQL through review, binding, preparation, real Komga or Jellyfin scans and exactly one notice each. Files are generated samples on ExtHDD. Six checks passed including cancellation, stall criteria and expiry. Type check and lint clean.

December 21 manga pack regression. Synthetic only: RSS + detail HTTP mixed-pack fixtures (including a 64-file Kagurabachi-style pack, missing/duplicate/unrelated files and title ranges), pack-detail priority over alias fallbacks with many aliases, persisted rotation across more than three packs, per-pack partial baseline/restart coverage, immutable pack ref/hash change inventories, one-time approval without new trust, fake qBittorrent exact flat/rooted path against managed `t.name` distinct from RSS with index-56 7642180-byte stoppedUP real-shape metadata and real-size pack total, durable two-session two-tick serialization with waiting cancellation/restart and prior completed files. Run `pnpm build && node --test dist/tests/book-feed.test.js dist/tests/book-acquisition.test.js dist/tests/book-monitor.test.js`. Full offline suite passed 341/341; isolated generated-schema PostgreSQL suite `dist/tests/book-monitor.live.js` passed 10/10 using only process-local PGPASSWORD, including old-pack-to-new-hash inventory scheduling, pre-0104 legacy upgrade recovery, and deterministic persisted historical-cutoff scenarios (prior seen 1-3,120; max 80; failed/recovered 1-121, 30-81, 66-121; fresh follow baseline and late standalone gap discovery). No live media, network, secrets, merges or pushes.

M25/M29. Private Prowlarr 3.1.0.5799 verified on loopback with Nyaa. App parsed 75 results. Isolated qBittorrent 5.0.3 transferred a generated file from a local peer with the second file skipped, then shut down. Nine focused checks passed including operator authentication, retry expiry and AniList absolute mapping. Live AniList returned 28 episodes for 154587.

M27/M30. Private operator controls tested with separate authorization. Source drafts remain unauthorized. Live Archive searches returned 20 Big Buck Bunny year matches and 50 Computer Chronicles title hits, subject to review. Fixed trailing empty RAR listing field, verified original checksums, conversion, hostile member rejection and mirror fallback. 39 unit checks passed.

## December 13 acquisition regression

From PowerShell 7 in this checkout with the enrolled drive, project services and the archive tool ready, run the following. Integration tests create authorized generated material on the managed drive. The sampler contacts xkcd and uses simulated private messages. No Telegram token is necessary.

```powershell
. ./scripts/env.ps1
pnpm.cmd test
node --env-file=.env --test --test-concurrency=2 dist/tests/*.live.js dist/tests/telegram.sampler.js
pnpm.cmd check
pnpm.cmd lint --diagnostic-level=warn
pnpm.cmd audit
pnpm.cmd studies:test
```

39 unit, 22 integration and 3 headless Edge tests passed. Lint and strict TypeScript passed. Audit found no known vulnerabilities. Faults include exhausted higher-quality candidates, rejection persistence, missing credentials, changed markup, alternate indexers and broader search with a simulated provider. Local and Telegram-style lookups require confirmation and replaying a message reuses its result.

Two additional opt-in tests passed. `node --env-file=.env --test dist/tests/discovery.remote.js` takes one metadata sample per category in an isolated schema and runs it through ranking, review, denied approval and cancellation. GetComics comic 6 listings / 1 review, Nyaa manga 7 / 4, Nyaa anime 11 / 7, Internet Archive film 20 / 17 and TV 50 / 50. Counts can change. Review does not imply a verified match. Zero acquisition steps. `./scripts/test-torrent.ps1` runs the isolated qBittorrent test with one local peer and generated bytes only. The second file was skipped. It requires the tested version and the normal client closed.

The reloaded API returned 401 for a dashboard token at POST /v1/searches and 201 for a separate operator token. One search consumer was registered. The search queue had zero waiting, active or failed jobs. The normal queue retained its hourly monitor. Loopback verified for 3210, 4173, 9696, 15432, 16379, 18096 and 25601. Studies PID 25092 unchanged. Pairing and physical client playback remain open.

M32. Fixed paused-complete qBittorrent packs and added an authorization recheck immediately before start. Both loopback tests passed. All 33 requested pieces matched, zero pieces of the third issue were requested, both SHA-256 hashes matched after real Komga publication of Tidal Charts, and exactly one notice was recorded. Test peers initiated connections to the isolated profile for the pack after outbound reconnects stalled. Nine focused checks and lint passed.

M33. Verified AniList batch lookup for 154587 and 182255, with 28 and 10 episodes respectively. Five focused tests passed including synthetic refresh, replay, wrong-year and sequel exclusions and TMDB season selection. Live TMDB still needs credentials.

M34. Passed 40 unit and 24 integration checks, TypeScript and lint. Six more separate checks (three Edge, one metadata and two qBittorrent) bring the recorded total to 70. Reloaded only idle project API and worker. GET diagnostics for providers, searches, transfers and summary all returned HTTP 200. Zero failed jobs in both queues. No change to After Hours PID 25092. Local AI was offline.

M35. Rebuilt and ran dist/tests/releases.live.js and dist/tests/hunt.live.js with the project .env. Eight passed and lint passed. PixelDrain HTTP responses were simulated, PostgreSQL and Komga were real. Existing staged media were preserved. The operator command reading now distinguishes installed_edition from id and reports upgrade_available where edition quality can be compared. Previously bound volumes lack a recorded edition ID.

M36. On December 13 the final build passed 43 unit tests, 28 integration tests with the Telegram simulator, strict TypeScript checking and lint. The focused tests in offers.live rejected missing evidence, a mismatched video digest and an anime clip without Japanese audio. They also exercised the documented Meteor Transmission episode 2 conversation, using the short ID and release key displayed in chat. The conversation test stops before a transfer in its own schema.

```powershell
. ./scripts/env.ps1
pnpm.cmd test
node --env-file=.env --test --test-concurrency=2 dist/tests/*.live.js dist/tests/telegram.sampler.js
pnpm.cmd check
pnpm.cmd lint --diagnostic-level=warn
```

The opt-in `node --env-file=.env --test dist/tests/samples.running.js` writes live sample requests to the local installation. Run only with verified storage, both servers and the project worker running. It generates six authorized inputs, requests five and approves only matching sample grants with no extras. Replays reuse requests. This test checked published SHA-256, three Komga page widths, two Jellyfin HTTP 206 MKV headers and a single notice per request after worker reload. It does not test device playback, spoken audio or real dialogue timing.

M37. Run `node --env-file=.env --test dist/tests/catalog.remote.js` after building for the opt-in public test. It uses a disposable schema, the chat confirmation command and the normal public discovery adapters. It disables private indexers and web search in the test process and supplies no authorized sources. Big Buck Bunny (2008) reached 54 review entries, One Piece (1997) reached 96, Frieren (2023) reached 17. The three cases and the parent check passed in 290 seconds. Counts vary. Each attempt to approve a raw listing stayed blocked. No sources, transfer steps or trusted issuers were recorded.

M38–39, December 14. With verified ExtHDD connected, run After Hours Guide.cmd or open D:/MediaManager/Design/After Hours/After Hours - Field Guide 1aa276f4.html. This file contains all assets and runs offline. No browser service required. The guide is a private study. A review note remains only in the open document.

After . ./scripts/env.ps1, run pnpm.cmd exec tsc -p guide then node --env-file=.env dist/guide/check.js 1aa276f4. Passed in Edge with network disabled at 1440×900, 1158×756 touch, 756×1158 touch with reduced motion, 390×844 touch. Verified fonts, all 48 research images and source labels, three rooms, viewer navigation and escape, foil, packaging and route switching, 12 storyboard panels, no external requests and no page errors. Physical tablet untested.

Reassembly on this machine uses node --env-file=.env dist/guide/build.js after compiling the guide. Uses local source artwork video.png, comics.png and staff.png, anton.ttf and dmsans.ttf with their -OFL.txt files, and References/*.webp in D:/MediaManager/Design/After Hours. These files are deliberately outside Git. For research re-extraction only, the PDF files bill.pdf, report.pdf, next.pdf and last.pdf correspond to sources in guide/source.ts. Run dist/guide/prepare.js with pdftoppm on PATH and the online Rocket archive available. The file publisher refuses to overwrite different bytes. Each new guide receives a content-derived filename. Verify it then update the launcher hash. The older 0bec2195 and 1d6131b4 files are drafts.

M40 technical proof. Run scripts/blender-tools.ps1, scripts/archives.ps1 and scripts/texture-tools.ps1 in PowerShell 7 for the project-local tools. Use the pinned workspace lock and pnpm. With the environment loaded and guide compiled as above, create a fresh calibration stage with node --env-file=.env dist/guide/calibration.js. This uses a fresh UUID on verified ExtHDD and does not replace any previous test or model. Replay the validation alone by appending b9c528b1-ef55-4e85-a9dd-1eec90075391. Pass a new stage UUID to dist/guide/build.js to substitute updated calibration assets. The default stage is the one verified here.

Actual results on December 14. Cycles CPU, 1600×900. Khronos GLB zero errors and warnings, KTX2 validated, ten Three.js meshes at 112 mm with positions converted to Y up within 0.1 mm. PBR roughness and metalness within 0.001, normals and UVs present. Checked 128 px chart with eight mips and sRGB rendered samples within 10 code values. Earlier guide 6d04b5fb, 5,519,061 bytes, runs offline including WebGL. All four Edge checks passed again after adding the switchable Cycles and live views, ten finishes, and a screenshot comparison before and after changing light angle. Tests use software WebGL and are functional evidence only. Browser captures stay in memory. Fallback shows the static proof when WebGL is unavailable. Lint gate for the guide is pnpm.cmd exec biome lint guide --diagnostic-level=error. CSS specificity recommendations are informational for this handoff.

Final regression. pnpm.cmd test passed 43, pnpm.cmd check and pnpm.cmd lint --diagnostic-level=warn passed, pnpm.cmd exec tsc -p guide --noEmit and guide error-level lint passed. The separate guide stylesheet still has Biome selector ordering warnings. Existing study server returned 200 and the new launcher's checksum and path were checked without popping a window on the sleeping user's desktop.

Review handoff regression. Current guide 1aa276f4, 5,519,444 bytes. The previous guide 6d04b5fb fails the edit-after-copy assertion and is preserved as a reference. All four Edge viewports passed with the updated guide. A clipboard stub checks empty focus, exact multiline copy, subsequent edits, editing during a pending write and selection for manual copy if the browser declines. These checks never write to the OS clipboard. The temporary form does not persist, send or authorize anything.

## M41a • offline movement calibration

With verified ExtHDD connected, open **After Hours Motion.cmd**. The self-contained file is D:/MediaManager/Design/After Hours/After Hours - Motion 78cb730f.html. The launcher checks volume identity and full SHA-256. Settings use browser-local storage where available. There are no network or library dependencies in the course.

Run from the repository root in PowerShell 7. Rebuild only when the course changes. Preserve earlier builds on ExtHDD and pass the new eight-character digest to check.js before updating the launcher's pinned file and hash.

```powershell
. ./scripts/env.ps1
pnpm.cmd exec tsc -p guide
pnpm.cmd exec biome lint guide/motion --diagnostic-level=warn
node --test dist/guide/motion/rig.test.js
# Optional fresh build when source changes
# node --env-file=.env dist/guide/motion/build.js
node --env-file=.env dist/guide/motion/check.js 78cb730f
node --env-file=.env dist/guide/check.js 1aa276f4
```

December 14. Five motion tests passed including 30 through 144 simulated frames per second. Desktop Edge at 1280×800 passed pointer lock, 120 input counts to 14.4 degrees, inspection stopping held movement, release, settings reload, defaults and drag fallback. Emulated 1158×756 and 756×1158 passed simultaneous two-finger input, cancellation, reset, tap inspection and swapping hands. All four field guide checks passed. These are functional checks in software WebGL. Measure real touch response, frame times and comfort on the owner’s devices in the Blender sample.

## Shelf data preflight for M44 and M47

Run `node --env-file=.env dist/guide/inventory.js` after compiling the guide. The local database transaction is read-only with a four-second statement timeout. Output groups by media type and omits names, paths and identifiers. A file means one parent asset row. This checks stored evidence only. It does not reopen media, check disk presence or prove playback.

On December 14 the available sample contained 12 units and 12 parent records. All had filename, hash and report fields. One movie, one TV episode and one anime episode had technical reports. Both seasons had a total. No report showed PQ or a full 3840/4096 × 2160 frame. Three comics and six manga units had page counts. No available title had genre fields or a provider artwork reference. Local extracted covers can still exist separately.

| Shelf decision | Evidence and acceptance tests for the sample |
| --- | --- |
| Available items | Only available units with an available parent in the same title and season. Hide pending requests. Exercise an unavailable parent and a previously covered chapter. Never expose filesystem paths in the store. |
| Video cases | Group TV and anime by title and season. Compare episode sets with the catalog including gaps. Test a missing middle episode and an unknown final total. Show owned numbers and use a partial label when gaps are known. Avoid claiming completion for an open season. |
| Foil | Use verified resolution and dynamic range from the same file. Mixed seasons get per-episode detail. Test a 4K SDR file, an HD HDR file and an unknown report. No combined sticker on those or the current samples. The two aggregate diagnostic columns cannot certify a sticker. |
| Comics and manga | Count one installed volume once via covered_by. Match its installed source edition. Keep loose chapters distinct and avoid inventing volume boundaries. Show page counts from the parent report. |
| Genre and backs | Extend the catalog with attributed genre and synopsis data. Keep unknown genres in a marked general section. Prefer verified local artwork. Use a typographic fallback if absent and omit unavailable ratings, awards and review excerpts. |

Source checks are in packages/core/catalog.ts, providers.ts, worker.ts, video.ts and migrations/003.sql. The worker publishes extracted covers separately. A provider artwork reference alone does not guarantee a usable local image.

## M40c to M45 • playable preview

Use PowerShell 7 from this checkout with verified ExtHDD attached. **After Hours Store.cmd** checks the volume and SHA-256 before opening the self-contained file. Original publisher art, press records and factual credits live in D:/MediaManager/Design/After Hours/Press. Never commit these. The preview sheet uses only the 36 explicit keys in guide/store/stock.ts. See Prints.json for exact sources, dimensions and SHA-256 and Press/Facts02.json for available film metadata, comic dates and page counts and manga credits. The live library and first design study are independent of this build.

```powershell
. ./scripts/env.ps1
pnpm.cmd exec tsc -p guide
pnpm.cmd exec biome lint guide/store guide/motion --diagnostic-level=warn
node --test dist/guide/motion/rig.test.js dist/guide/store/bot.test.js dist/guide/store/snapshot.test.js dist/guide/store/picking.test.js
node --env-file=.env dist/guide/motion/check.js 802c5d59
node --env-file=.env dist/guide/store/stage.js inspect ee2565fe-eeae-4b10-b46c-088ba65ffe9e
node --env-file=.env dist/guide/store/check.js 7f263341 snap
node --env-file=.env dist/guide/store/check.js 7f263341
node --env-file=.env dist/guide/store/check.js 7f263341 pan
```

`snap` writes immutable snapshot baselines under `Aisles/Snapshots` (currently from packed build `7f263341`); the old unpacked set is archived at `Aisles/Snapshots-unpacked-36d33173`. The normal check compares the five masked poses at 0.12 channel threshold / 450 px tolerance and runs the `#diag` seeded bot and telemetry. Use `proof` in place of `pan` in the last command to write screenshots to a unique verified folder. For new geometry use `node --env-file=.env dist/guide/store/stage.js model` to create a fresh stage, including procedurally textured fixtures, publisher sheet, GLBs, Blender source, Cycles views and lighting. To rebuild the baked lighting atlas, run `node --env-file=.env dist/guide/store/stage.js bake-store <original stage>` (Blender required; CPU 64-sample AO pass included), then package with `ee2565fe-eeae-4b10-b46c-088ba65ffe9e`. The approved default lighting stage is `760f4504-5d17-4bda-8894-153ba14f8688` (AO accepted); the pre-AO stage `4a40376d-f3c9-4c4d-84cf-0f9cc694553c` and `--original` remain valid overrides. For runtime changes use `node --env-file=.env dist/guide/store/package.js ee2565fe-eeae-4b10-b46c-088ba65ffe9e`; packaging runs gltfpack 0.24.0 (`-kn -km -kv -vpf -vtf`) automatically and prints an `AH size` breakdown. Retest the resulting digest and pin its filename and full SHA-256 in the launcher. Avoid overwriting a previous stage.

December 14. Blender generated 122 shop nodes. The four GLBs had zero Khronos errors or warnings. Measured width, height and depth in mm including the outermost surfaces and staples were 135.05 × 190 × 14.04 for the DVD, 168.8 × 260.4 × 2.04 for the single and 127.35 × 190.5 × 18.06 for manga. The volume is a representative paperback, including when an omnibus jacket is shown. Cycles produced two 1280 × 720 proofs and two 384 × 576 floor light maps. The browser uses those floor bakes with approximate overhead lighting.

Offline Edge at 1060 × 670 walked through both spaces with real pointer capture and keyboard events. Collected The Mask of Zorro, Spawn #5 and Hikaru no Go Vol. 1, flipped each, used the spine and zoom controls and checked position and heading on return. Emulated two-finger input at 1158 × 756 covered move, look, cancel, controls, inspection and return. No HTTP requests or page errors. Evidence under Design/After Hours/Aisles/eca7ad91-1797262646613. This is functional coverage in software WebGL. Physical iPad Safari, LAN pairing, sustained performance and comfort need separate validation. The checkout and long boxes are fixtures. The spinner turns on a separate Blender pivot. Only visible cover faces can be picked up. No playback, live requests, credentials, ratings or unverified 4K HDR badges.

Spinner update eca7ad91. The same test route also walks to the fixed axle. The upper pocket initially presents Savage Dragon #1, then #2 after a 45° step, and #1 after reversing. Rotation tests wait for the actual stop and assert the printed item after pickup. The emulated tablet changes from 1158 × 756 to 756 × 1158 during inspection. It checks the rotated viewport, uses keyboard positioning for the second approach, taps the rack control, then taps the newly presented issue. The press source files are unchanged. Physical iPad performance is still unverified.

Storefront revision 2d8ecd45. Use the current commands above for the rainy street. The previous offline samples still exist. The new stage has 199 shop nodes, three 1280 × 720 Cycles stills including Street.png and four GLBs with zero validation errors or warnings. All 36 covers were checked against their source hashes and converted again in memory to compare with the packaged WebPs.

Proof folder Aisles/2d8ecd45-1797280608729 contains Windows.jpg and Counter.jpg at different lateral positions. Compare the hanging sign against the diner across the street. The desktop test samples the page's compressor output, checks that sound starts on interaction, measures the muted signal, restores audio, simulates visibility events and verifies suspension and resumption. It compares frames with reduced motion on and off, checks volume and radio persistence, then runs the regular pickup and spinner route. Emulated touch covers walking, inspection and rack controls. The audio measurement verifies signal levels in Edge. Listening on physical speakers and testing on a real iPad are still pending.

DVD shelf revision a189b9f9. Stage verification checks the insert and label counts for the three types of rack. In proof folder Aisles/a189b9f9-1797282501243 compare DVD shelf.jpg and DVD spines.jpg. The desktop route approaches the right gondola, checks the collision limit, aims along the top row in both directions and picks up Hook. It uses relative mouse events for these two angles to avoid pointer recentering. The separate Zorro pickup checks the endcap. The offline build contains 1,520 angled video facings and weighs 57,462,949 bytes. Older builds predate this route.

Shelf depth revision 0d7dc2fe. Measure the minimum horizontal distance from each DVDshell to the face of the 65 mm central panel, perpendicular to the panel. Check against half the corresponding distance from a189b9f9. For both faces of the freestanding racks this is 86.45 mm. For New Arrivals and the side wall it is 41.95 mm. With the 17° lean preserved, the right gondola now stops the camera at X 0.97245 m. The top-row test aims at X 1.2901 m.

Distant covers, 9775b478. Run the pan command separately from the regular walkthrough. An isolated Edge page at 1060 × 670 uses the default 85° field of view and calibrated mouse steps with smoothing disabled for this test only. At the entrance it tracks a 180 × 92 patch of New Arrivals over ten successive one-pixel movements and excludes the reticle. The test checks mean brightness to catch empty frames. It allows a mean frame difference below 2 grayscale levels and fewer than 1.5% of samples changing by more than 32 levels. Some edge motion from perspective remains. The earlier 0d7dc2fe build fails with 6.80 levels and 7.46%. The revised build measured 0.81 and 0.49% twice on software WebGL. The entire embedded asset payload matched the previous one.

The dd65ddc4 walkthrough tests pressing E again from zoomed DVD, comic and manga inspections. It checks that key repeat cannot reopen the item, zoom is cleared and the camera readout is unchanged. The top-row pickup checks that holding E leaves the item open until a fresh press. The spinner and tablet routes continue to exercise Escape and the return button.

**Accepted default 7f263341.** All ten recommendations and the follow-up decisions except physical device testing were accepted on December 31. Launcher `scripts/open-guide.ps1 -Store` pins `After Hours - Aisles 7f263341.html` (`7F263341C58BF70FBDF1C0B44C7A5C856BAD3B1822C315A36129525FEA42AD6C`, 50,189,908 bytes); default lighting stage is `760f4504-5d17-4bda-8894-153ba14f8688` with the AO pass; packaging applies gltfpack 0.24.0 with node/material/attribute/float-pose/float-UV preservation; irradiance and AO atlases are WebP; payload dropped from 66,495,968 to 50,189,908 bytes. Full check with seeded bot, telemetry and five masked snapshots passed at zero differing pixels against the new packed baselines. Physical iPad/Safari/Firefox testing is deferred by the owner and remains unverified.

**Approved default fcbe73c4 (historical).** Packaging scene ee2565fe-eeae-4b10-b46c-088ba65ffe9e uses filtered 256-sample bake 4a40376d-f3c9-4c4d-84cf-0f9cc694553c by default. Pass --original or another lighting stage to override. Store agent verified TypeScript, lint, six tests, desktop, emulated touch and pan. Offline Edge started Baked on fresh load and reload. L switched to Original. Scene payload matched acfb16d5. Physical iPad untested.

Previous build 27c42a54. The full offline Edge walkthrough passed for desktop and emulated touch, on rerun after an intermittent manga rotation assertion failure. The rerun did not generate proof images. Mouse capture remains active during inspection: real mouse movement without holding a button rotates the DVD, comic and manga while the camera readout stays unchanged, and F, Q and Z operate the tools. The desktop route also holds the first DVD print load, cancels the pending inspection with E, releases the load and verifies that the closed dialog does not reopen, the hand stays hidden and the camera readout is unchanged before the DVD pickup succeeds. Pressing E again returns the item, clears zoom and resumes looking around; key repeat and Escape remain guarded. Earlier builds and proofs remain preserved.

### Fast camera turns

Run each preview with the same hardware and no competing benchmarks. The profiler runs only in an isolated offline browser. It disables mouse smoothing for the test and uses 7.5° steps over three full rotations. The first 48 frames include first-use work. The next 96 measure steady rotation. The 1080p route walks into the aisle and prints its starting position, which varies slightly with the last movement frame.

```powershell
foreach ($build in '9775b478','c1e4393c') {
    node --env-file=.env dist/guide/store/profile.js $build
    node --env-file=.env dist/guide/store/profile.js $build aisle
}
```

Observed in headless Edge using ANGLE D3D11 on the RTX 3080 Ti. Values are milliseconds between animation callbacks. The CPU and after-draw fields include JavaScript and browser overhead. Display presentation and physical tablet results require separate measurements.

| Route | Previous first lap max | Revised first lap max | Previous warm p95 | Revised warm p95 |
| --- | ---: | ---: | ---: | ---: |
| 1280 × 720 entrance | 419.5 | 5.6 | 8.4 | 2.9 |
| 1920 × 1080 aisle | 150.0 | 2.9 | 8.4 | 2.9 |

The street passes are prepared during opening. Time to the first entrance readout in the 1080p comparison increased from 1.53 s to 2.00 s. The picker bounds contiguous triangle runs and retains the original raycast for the small number of runs in reach. The comparison used the same embedded artwork and geometry. Keep the pan test for shimmer separate from these frame timings.

## 1337x integration • December 18

Run from PowerShell 7 after bootstrap:

```powershell
./scripts/flaresolverr-tools.ps1   # pinned FlareSolverr 3.5.2 zip + SHA-256
./scripts/indexer-setup.ps1       # proxy, tag, 1337x (1000/day), Nyaa and search checks
./scripts/prowlarr.ps1            # normal launch reuses the profile and starts FlareSolverr
./scripts/qbittorrent.ps1         # dedicated loopback profile + QBIT_SID in .env
node --env-file=.env --test dist/tests/indexers.live.js
```

Actual results: `.tools/pwsh/pwsh.exe -NoProfile -File scripts/indexer-setup.ps1` reported Private FlareSolverr 3.5.2, Private Prowlarr 3.1.0.5799, Search results 127, 1337x results 6, and updated the 1337x query limit to 1000/day. `pnpm.cmd test` passed 50 unit tests (including bounded Prowlarr magnet-hash resolution without credential persistence). `pnpm.cmd check` and `pnpm.cmd lint` passed. The opt-in live test passed in 51.4 s and resolved 1337x hashes through Prowlarr while asserting the key is not persisted. A live managed download selected the video index from 1337x hash 50b7dafb7137cbecf045f78e8efbe4ac1a90d139 (Night of the Living Dead (1968) 720p YTS, 58 seeders): 828,760,756 bytes, SHA-256 8dab3f319f6658d82d3749b449edf2bc2107a3e2f2c2cce93c87ce63f778953d, stopped complete in D:\MediaManager\Downloads\Incomplete. The torrent remains after stopping; no media was deleted. Cloudflare clearance cookie is refreshed by Prowlarr through the private FlareSolverr proxy. Recheck the live adapter if 1337x changes its search layout or Cloudflare challenge. After the merge, `./scripts/start.ps1` started FlareSolverr, Prowlarr, the dedicated qBittorrent profile, the API and worker, and `diag health` reported db, komga, jellyfin and ai up. The launcher accepts tool paths reached through a shared worktree junction. An adversarial review by `refuseless/glm-5.3-flash-abliterated` was run over the diff; its findings for partial state, timeout cleanup, corrupt zip retry, bounded hash deadline, magnet parsing and idempotent normalization were fixed and the unit, check, lint, script and live checks re-passed.

## 1337x seam verification (December 18)

`tests/indexers.live.ts` also covers TV now: `The Dick Van Dyke Show` S01E01 resolves a 1337x episodic hash. Both live indexer tests passed (movie ~65 s, TV ~30 s). A one-off seam check used the already-downloaded Night of the Living Dead (1968) file: `/lookup movie` → confirm (wikidata:Q623051) → real 1337x discovery matched hash `50b7dafb7137cbecf045f78e8efbe4ac1a90d139` → verified grant → `/approve` → `/acquire` → the worker selected, verified and staged the exact bytes to Downloads/Complete (`8dab3f…`), then held at the subtitle-evidence gate as expected. Video publication still needs a real `.json` sidecar with measured English + Spanish subtitle evidence (OpenSubtitles key or owner SRTs + ALASS); that is the next owner/credential step.

## Master integration checks (December 31, C: only)

```powershell
pnpm check
pnpm build
node --test dist/tests/diagnostics.test.js
node --env-file=.env --test dist/tests/telegram.persistence.isolated.js
node --env-file=.env --test dist/tests/search.live.js
```

LocalAI diagnostics use mocked fetch only (13/13; no live `:8080` call). Telegram listener shutdown/restart uses a synthetic bot, isolated PostgreSQL schema and local Redis (5/5; no external Telegram traffic). `search.live` passes the 20 reconcile/race/expiry/evidence tests; its "search creation" test fails identically on base `5433323` because `Download Superior Spider-Man 2013` is classified as a movie (unrelated pre-existing failure). `pipeline-manga-anime` SQL mocks were updated; its remaining "synthetic anime season" failure also reproduces on base. D:/ExtHDD tests and live Komga/LocalAI checks were not run while the drive was disconnected and supervision paused.
