# Requirements trace and acceptance

[ ] Pending, [~] in progress, [x] implemented and verified, [!] blocked, [-] intentionally deferred. Numbers in parentheses reference REQUIREMENTS.md. Follow numeric order unless prerequisites allow an earlier slice. Check marks apply to the stated tests. See the additional verification gates and REPORT for limits.

## M00 Memory and Git (1–4)
- [x] Verify identity and ignores
- [x] Recover from clean checkout and notes

## M01 Host (3,6)
- [x] Audit tools and hardware
- [x] Verify standalone Node and pnpm

## M02 Workspace (5,20)
- [x] Boot strict Nest CLI
- [x] Run lint, build and tests

## M03 State (5,9)
- [x] Apply PostgreSQL migrations twice
- [x] Replay queued work across PostgreSQL and Memurai Developer restarts
- [!] Repeat on Redis OSS in Compose once Docker or WSL is available

## M04 Diagnostics (15)
- [x] Redact and rotate structured logs
- [x] Query filtered bounded read-only traces and health

## M05 Storage (7)
- [x] Verify volume and reject insufficient space
- [x] Resume and publish without overwrite

## M06 Catalog (8,11,14)
- [x] Match by alias, run, year and provider ID
- [x] Fetch public MangaBaka metadata and cover art, verify local file
- [!] Verify TMDB and Metron lookup, posters and backdrops with licensed accounts

## M07 AI (3,8)
- [x] Verify inference and fallback
- [x] Reject ambiguous near matches

## M08 Requests (8)
- [x] Persist confirmation and context
- [x] Replay without duplicate effects

## M09 Transfers (10)
- [x] Rank and inspect authorized sources
- [x] Test resume, cancellation, integrity and quarantine
- [!] Exercise each live source against owner-approved files and configured services
- [~] Transfer adapters and verified intake work separately. Seamless matching from indexer results to an authorized transfer needs real provider samples.

## M10 Books (9,11)
- [x] Validate CBZ and ComicInfo
- [x] Verify order, artwork and upgrade coverage
- [~] Preserve PostgreSQL chapter progress and prefer higher-quality editions. Physical replacements and external reader progress transfer remain unverified.

## M11 Komga (11)
- [x] Run isolated server and scan
- [x] Confirm READY books and fetch a page from the live Komga API
- [!] Open the collection on Tachimanga on the owner's iPad

## M12 Video (12)
- [x] Inspect generated video
- [x] Check DV and audio reports and hash approvals with synthetic profiles
- [!] Inspect an authorized Profile 7 source and compare a specific proposed remux with full disclosure of any losses. Source deletion remains disabled.

## M13 Subtitles (13)
- [x] Match and preserve full tracks
- [x] Hold missing or drifting subtitles
- [!] Verify OpenSubtitles download and release matching against an authorized live account

## M14 Jellyfin (12)
- [x] Run isolated server and verify scan
- [!] Verify Infuse on target devices

## M15 Messaging (8)
- [x] Test authorized Telegram polling and replay
- [x] Test private pairing with a simulated API and verify a real xkcd download through Komga with simulated messaging
- [!] Verify live delivery with Telegram credentials and an authorized test chat

## M16 Monitoring (9)
- [x] Verify samples, explicit requests and continuation
- [x] Reconcile missed scheduler checks

## M17 Orchestration (5,19,20)
- [x] Demonstrate first vertical slice
- [x] Inject worker and notification failures

## M18 Network (18)
- [x] Document throughput and private access
- [!] Measure actual LAN path

## M19 Dashboard (15,16)
- [x] Query storage, health, jobs and errors
- [x] Check private access and performance

## M20 Experiments (16)
- [x] Exercise three 3D and four 2D studies
- [x] Check tablet layouts and retail guide

## M21 Review (20–22)
- [x] Verify fault matrix and remediate
- [x] Reconcile history, evidence and handoff

- [x] Final UI direction chosen on December 14. See M38–51.
- [-] Separate future library (§17) documented in PLAN only.

## Acquisition rollout
- [x] M22 Persist searches with confirmed requests and deduplicate work
- [x] M23 Verify GetComics feed, fallback and issue/run classification
- [x] M24 Verify Nyaa category, uploader and file inspection
- [x] M25 Exercise Prowlarr and selective qBittorrent transfers
- [x] M26 Verify deterministic release decisions and explanations
- [x] M27 Verify mirror checks, archive preparation and quarantine
- [x] M28 Route all five categories through the existing publication pipeline
- [x] M29 Verify drift, cooldown, alternate providers, daily search and expiry
- [x] M30 Expose review, approval and cancellation through chat, CLI and private API
- [x] M31 Validate controlled acquisitions and recovery, document live gaps
- [x] M32 Verify serial selections in the same torrent and the complete search-to-library transfer
- [x] M33 Monitor exact anime entries and fetch aired TV seasons for confirmed choices
- [x] M34 Expose bounded provider, search queue and transfer diagnostics
- [x] M35 Verify consent for indivisible manga volumes, match non-first chapters, track installed edition and prevent duplicate downloads
- [x] M36 Run manga, anime and film through the live search and publication workers
- [x] M37 Confirm title lookup and discovery for manga, anime and movies without private API keys

## After Hours • selected interface (December 14)

- [x] M38 Illustrated retail research. Verify at least 20 annotated images per department, dates, provenance and usage.
- [x] M39 Standalone guide with concepts, typography, materials, sticker and packaging studies, floor plan and interaction boards.
- [x] Owner checkpoint 1. Direction approved by owner, December 14. Build the two-department sample.
- [x] M40 Blender pipeline, source assets, measurements and PBR material library
  - [x] M40a Checksum-verified project-local Blender 5.2.5 LTS and KTX Software 4.4.2
  - [x] M40b Metric calibration, UV and normal checks, ten PBR test values, GLB and KTX2 validation, live interactive proof
  - [x] M40c Textured surface library, metric fixture and media sources and approved publisher-only print sheet for both aisles
- [~] M41 Modular architectural blockout and calibrated desktop and two-thumb controls
  - [x] M41a Standalone offline movement course, desktop mouse and emulated simultaneous touch, no store art
  - [~] M41b Integrate controls into the Blender blockout and test actual device feel
- [~] M42 Sample environment kit, fixtures, furniture and props complete. Working staff room and door remain for the full build.
- [x] M43 Cycles room references, baked floor lighting and sample dressing
- [~] M44 Blender models, metadata backs and inspection verified. Production quality seals need verified files.
- [~] M45 Playable video and comics aisles, working 32-pocket spinner and manga. PC and emulated landscape and portrait touch verified. Physical iPad review pending.
  - [x] Rainy storefront revision 2d8ecd45 with Blender street, reflections, layered audio and reduced motion. Owner review of the sample remains open.
  - [x] DVD rack revision a189b9f9 with tilted molded cases, matching spines and shelf tickets. Actual shelf pickup and collision checked. Halved all rear gaps in 0d7dc2fe, preserving the 17° lean.
  - [x] Stabilized distant shelf artwork in 9775b478. Added the repeatable Edge pan test.
  - [x] Owner verified the shimmer fix. Fast rotation sweep and optimized picking in c1e4393c. See TESTING for measured timings and startup cost.
- [ ] Owner checkpoint 2. Approve playable sample before full buildout.
- [ ] M46 Complete store interior
- [ ] M47 Live catalog, metadata and deterministic expansion
- [ ] M48 Physical directory and customer requests
- [ ] M49 Server room, CRT desktop and read-only diagnostics
- [ ] M50 Paired private LAN tablet access and optimization
- [ ] M51 Visual QA, 100 to 50,000 items, device acceptance, rollback and release
