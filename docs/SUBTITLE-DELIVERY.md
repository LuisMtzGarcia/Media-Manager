# Subtitle delivery without downgrading the movie

**Implementation update, December 19.** The selection and fallback findings below describe the earlier audit. Commit 3ad0ba5 now compares movie quality before grant availability, checks discovery even with an existing movie grant, and holds the selected movie on SUBTITLE_REVIEW or STALE_EVIDENCE. Repair the evidence and retry, or explicitly reject the release to consider another. This does not automate subtitle sourcing or establish device playback. The staging command keeps newly acquired files in Downloads/Incomplete until verified.

Research and operating guide for movie subtitle delivery in this repository. Verified on 2026-12-19 on branch `mm/pipeline-qa`, commit `533a0633df255677633e35b4659534f9b326e4f0`, working tree clean before this document was added. This was a read-only source investigation plus public HTTPS document research; no credentials, runtime services, media, private data, live authenticated APIs, or application code were used or changed.

## Policy

1. Choose the best movie edition and quality first, independently of subtitle availability. Subtitle presence must never promote a worse edition or lower-quality release, and a missing subtitle must never cause a silent downgrade to a worse file.
2. Inspect the acquired MKV's embedded tracks and then find missing subtitles from legitimate sources: owned or embedded tracks, the OpenSubtitles REST API with an owner account, or the optional Jellyfin OpenSubtitles plugin.
3. Prefer full Latin American Spanish (`es-419`, including `es-MX`) and full English. Generic Spanish (`es`, `es-ES`, `spa`) is an allowed fallback, not an equivalent to Latin American Spanish.
4. Align timing to the exact acquired release (edition/cut, runtime, frame timing, and the exact video bytes). Preserve every original subtitle file and the original MKV.
5. Hold missing, forced-only, stale, or unreliable subtitles for repair or the owner's explicit approval. Never mark them ready silently.
6. Serve the verified movie through Jellyfin over the trusted private LAN to Infuse on Apple TV 4K. Claim HDR, Dolby Vision, Atmos, bitrate suitability, or playback only after physical device observation.

Requirements source: `docs/REQUIREMENTS.md` §12 (streaming, English and Latin American Spanish subtitles, original audio, LG G5 OLED, Infuse Pro on Apple TV 4K) and §13 (subtitle pipeline, release matching, ALASS/ffsubsync, preservation, hold on missing or unreliable sync). Milestone status at this commit: M13 subtitle work is `[x]` for match/preserve/hold but `[!]` for live OpenSubtitles download and release matching against an authorized live account; M14 Jellyfin is `[x]` for isolated server/scan but `[!]` for Infuse on target devices ([MILESTONES.md](MILESTONES.md)).

## Current implementation versus intended policy

### Movie edition and quality ranking (source evidence)

`packages/core/selection.ts` is the ranking authority. `Hit` has no subtitle field ([selection.ts](../packages/core/selection.ts), lines 12-31). `queries()` builds movie searches from title/year and tokens `year`, `""`, `year Remux`, `2160p`, `1080p`, plus optional edition queries when `Target.edition` is set (lines 48, 65-73). `quality()` scores only the release name and size ([selection.ts](../packages/core/selection.ts), lines 119-160):

```ts
// packages/core/selection.ts:133-159 (excerpt)
const criterion = /(?:^|[^a-z0-9])criterion(?:[^a-z0-9]|$)/i.test(n);
const uhd =
  /2160p/.test(n) ||
  (/\b4k\b/.test(n) && !/\b4k\b[\s._-]*(?:restor|remaster)/.test(n));
const sub =
  videoRes * 100 +
  Number(remux) * 50 +
  Number(/\b(dv|dovi|dolby vision)\b/.test(n)) * 10 +
  Number(/atmos/.test(n));
const bytes =
  typeof h.bytes === "number" && Number.isFinite(h.bytes) ? Math.max(0, h.bytes) : 0;
const tech = hdr
  ? 2_000_000_000 + sub
  : Math.min(Math.floor(bytes / 2 ** 20), 1_000_000) * 1000 + sub;
const band = criterion
  ? uhd
    ? 15_000_000_000
    : 12_000_000_000
  : edition
    ? matchesEdition(h.name, edition)
      ? 9_000_000_000
      : 6_000_000_000
    : 0;
return band + tech;
```

The effective movie bands are: Criterion 4K (`15e9`) > Criterion non-4K (`12e9`) > edition-matching (`9e9`) > non-matching when an edition override is set (`6e9`) > no-edition technical band. Within a band, HDR-tagged releases get `2e9 + sub`; non-HDR releases get capped file size in MiB × 1000 + `sub`. This matches [EDITIONS.md](EDITIONS.md): Criterion is the pinnacle, an explicit edition token match outranks other editions, and sub-4K-HDR uses file size as a bitrate proxy.

`inspect()` adds the reason `"verify audio, video and both subtitles"` for every video hit (line 219), but never inspects subtitles and never rejects for subtitle absence. `decide()` sorts by outcome (`eligible` then `review` then `reject`), requested-unit coverage, confirmed seeders, quality descending, priority, size, and key ([selection.ts](../packages/core/selection.ts), lines 257-273). Subtitle presence is absent from both `quality()` and `decide()`.

Offline tests confirm this ranking and the subtitle-agnostic review result:

- [pipeline.test.ts](../tests/pipeline.test.ts), lines 454-480: with edition `Final Cut`, order is `Criterion 4K HDR10`, `Criterion 1080p`, `Final Cut 2160p HDR10`, `Final Cut 2160p SDR`, `Final Cut 1080p`, then non-matching releases.
- [pipeline.test.ts](../tests/pipeline.test.ts), lines 482-581: edition override flows from `queries()` into `decide()`, and Criterion 1080p still outranks a Final Cut 4K release.
- [discovery.test.ts](../tests/discovery.test.ts), lines 195-263: Criterion tiers dominate, and Criterion 4K beats Criterion 4K Restored 1080p.
- [movie-discovery.test.ts](../tests/movie-discovery.test.ts), lines 411-571: `Ray Gunn 2026 2160p HDR10` is the top `review` hit; its decision includes `verify audio, video and both subtitles` only as a reason, and the top HDR candidate outranks `2160p SDR`, `1080p WEB-DL`, and `720p` regardless of subtitle metadata.

### Acquisition: where subtitles do and do not affect selection

- **Discovery**: `Discovery.collect()` uses `queries(target)` and ranks provider rows with `decide()` for detail enrichment and Prowlarr magnet-hash resolution (top 8 candidates), without any subtitle lookup ([discovery.ts](../packages/core/discovery.ts), lines 190-423, especially 250-271 and 303-343). Prowlarr results map only title, indexer, info hash, size, and seeders ([listings.ts](../packages/core/listings.ts), lines 186-210).
- **Persistence and choice**: `Searches.save()` saves `decide(s, hits).slice(0, 300)` in priority order ([search.ts](../packages/core/search.ts), lines 80-99). `Searches.choose()` reads non-rejected discoveries ordered by `priority,key` (lines 101-107). With no authorized manifest, it stops at `review` and shows the top-ranked hit to the owner. If any lower-ranked discovery has an eligible authorized manifest, however, `eligible.find(...) ?? eligible[0] ?? top` chooses that eligible manifest over a higher-ranked un-granted hit (lines 142-151). That is a real exception to "best edition/quality first": having an authorized, subtitle-complete lower-quality file can pre-empt the best-ranked release.
- **Failure fallback**: after a manifest is chosen, `Acquisition.transfer()` calls `bind()`, which runs `prepare()` and the subtitle gate ([acquire.ts](../packages/core/acquire.ts), lines 159-231, especially 223). In `Searches.choose()`, a `SUBTITLE_REVIEW` or `STALE_EVIDENCE` failure is caught, the transfer is stopped, the step is marked failed, and the discovery is set `rejected=true` with the journal message `"Release ... held. Evaluating alternatives."`; the next lower-priority discovery is then eligible to be acquired ([search.ts](../packages/core/search.ts), lines 251-292). Because `prepare()` enforces subtitle evidence before publication, a well-ranked granted release with missing or bad subtitle evidence can be rejected in favor of a lower-ranked release that happens to have valid subtitle proof. This violates the stated policy.
- **Natural-language subtitle phrase is display-only**: `movieRequest()` parses `"with Spanish subs"` or `"with English subtitles"` into `subtitles: "Spanish subtitles required"` or `"English subtitles required"` ([requests.ts](../packages/core/requests.ts), lines 27-52). The text is appended only to the confirmation choice line (line 316); `accept()` stores title, season, and units but not a subtitle preference ([requests.ts](../packages/core/requests.ts), lines 329-348). The publication gate still always requires both English and Spanish. Tests assert the prompt text only ([movie-request.test.ts](../tests/movie-request.test.ts), lines 216-305; [movie-discovery.test.ts](../tests/movie-discovery.test.ts), lines 430-440).

### Defects and gaps in ranking and acquisition

1. **No automatic best-edition research.** `Target.edition` exists as an optional in-memory field ([selection.ts](../packages/core/selection.ts), line 8), and tests set it directly. The database `searches` table has no edition column ([004.sql](../migrations/004.sql), lines 2-7; [006.sql](../migrations/006.sql); [007.sql](../migrations/007.sql)), `Searches.current()` returns no edition field ([search.ts](../packages/core/search.ts), lines 51-57), and no request/chat path sets it. [EDITIONS.md](EDITIONS.md) itself labels automatic best-edition research a future, unimplemented feature. Only the Criterion-name shortcut works automatically today; Director's Cut, Final Cut, Extended, Theatrical, and similar cuts are not researched or selected by policy.
2. **Alternate cuts are not safely resolved.** A release name matching `colored|colour|director.s cut|extended|alternate cut|omnibus|tpb` only adds the reason `"alternate edition"` ([selection.ts](../packages/core/selection.ts), lines 193-194); it is not rejected. Without a persisted edition preference, a larger or HDR-tagged alternate cut can rank first for a request for a different cut.
3. **"Best quality" is name-token and size heuristics, not inspected quality.** HDR/DV/remux/Atmos are detected only from the release name; HDR releases ignore file size and bitrate once the HDR token is present (`hdr ? 2e9 + sub : ...`, lines 147-149). A small 4K HDR release can outrank a much larger 4K HDR remux only if the remux token differs (remux adds 50), and among same-token HDR releases size does not break the tie. The real codec, resolution, HDR format, bitrate, audio, and runtime are only inspected after transfer by ffprobe/MediaInfo/mkvmerge. [EDITIONS.md](EDITIONS.md) records that 1337x bitrate can be in the description rather than the title and is not parsed.
4. **Edition matching is token substring matching on the release name**, not edition-ID or runtime equivalence ([selection.ts](../packages/core/selection.ts), lines 100-118). Aliases must contain every edition token with word boundaries; a release with an unlisted cut name or punctuation variation can miss, and a token can match an unrelated phrase.
5. **Subtitle availability can still steer acquisition indirectly** through the two acquisition exceptions above (preference for any eligible manifest over a higher-ranked un-granted hit, and rejecting/falling back after a subtitle gate failure). Publication gates must be fixed to hold the selected best candidate rather than demoting the movie.
6. **Subtitle wording in chat is misleading.** Asking for "Spanish subs" or "English subs" displays a "required" suffix, but the system always publishes only with both English and Spanish and does not persist the requested variant. Either persist real preferences or label the requirement accurately.

## Publication gates (current behavior)

Subtitles are a publication gate, not a ranking input. There are three enforcement layers:

### 1. Intake/preparation gate: `prepare()` and `verifiedTracks()`

[Intake.ts](../packages/core/intake.ts) lines 79-125 and 164-206:

- MKV source bytes and SHA-256 must match the manifest/source row (line 167). Only `.mkv` video is accepted for non-generated video (line 187).
- `inspectVideo(path, [])` must return `action: "preserve"`; Dolby Vision profile 7 is held for enhancement-layer review and unsupported profiles are held (lines 188-189; [video.ts](../packages/core/video.ts), lines 26-77).
- The JSON sidecar parsed by `evidence` is strict: `{ verifiedFor: <64-hex video hash>, tracks: [2..4] }`; each track has `.srt` name, lowercase SHA-256 hash, language, `full: true`, `forced: false`, and `verifiedDriftMs` within -500..500 ms (lines 10-24).
- `verifiedFor` must equal the video release hash (line 86). Per track: normalized language must not be `unknown`; duplicate language tags and duplicate file hashes are rejected; file names matching `forced|signs.only` are rejected; each SRT must be ≤1 MiB, exist in `Downloads/Complete`, match its SHA-256, decode as strict UTF-8, parse with `cues()` (non-overlapping ordered cues, valid start/end, end within runtime + 0.25 s), have at least `max(2, duration / 90)` cues, begin within the first 35% of runtime, and end after 65% of runtime (lines 87-123; [subtitles.ts](../packages/core/subtitles.ts), lines 38-56).
- Tracks are rebuilt as `Track` objects with `confidence: 1`, `release: <video hash>`, full/forced/drift values from the sidecar. `inspectVideo(path, tracks, hash)` calls `checkSubtitles`: a track is reliable only if not forced, full, finite drift ≤500 ms, confidence 0.9-1, and release equals the video hash. It finds `en` and `es-419` preferred, else `es`; `ready` requires both ([subtitles.ts](../packages/core/subtitles.ts), lines 16-37; [video.ts](../packages/core/video.ts), lines 58-77).
- `prepare()` throws `DV_REVIEW` for non-preserved video, `SUBTITLE_REVIEW` when `report.ready` is false, and `AUDIO_REVIEW` when an anime release lacks Japanese audio (lines 188-198). On publish it writes `stem.<tag>.srt` for every supplied subtitle track, then the MKV `stem.mkv` (lines 199-204).

Language normalization in [subtitles.ts](../packages/core/subtitles.ts) lines 9-15: `eng`, `en`, `English`, `en-US` → `en`; `es-419`, `es-MX`, `es-AR`, `es-CL`, `es-CO`, `es-PE`, `es_mx`, `spa-MX`, `latino`, `latin american` → `es-419`; generic `es`, `spa`, `Spanish`, `es-ES`, `spa-ES` → `es`; everything else → `unknown`. Evidence with `language: "es-MX"` therefore publishes `stem.es-419.srt`; `language: "spa"` or `"es"` publishes `stem.es.srt`.

### 2. Embedded track inspection is report-only for supplied media

`inspectVideo()` runs ffprobe, MediaInfo, and `mkvmerge -J`, checks that video exists in all three, and compares the embedded subtitle stream count from ffprobe with mkvmerge ([video.ts](../packages/core/video.ts), lines 94-137). `compatibility()` lists embedded subtitle streams with language, `forced` from the disposition or a `forced|signs only` title, and codec (lines 51-57). Those embedded streams are stored in `report.embedded` but are **not** converted into `Track`s, are not language-normalized for readiness, and do not satisfy `subtitles.ready`. Supplied MKVs therefore need the separate external SRT proof even if they already contain full English and Spanish tracks. This is a gap against a "inspect embedded and companion tracks, use what is needed" workflow and can cause duplicate embedded + sidecar tracks in Jellyfin/Infuse.

The generated fixture path is the exception: `sampleClip()` muxes two embedded SRT tracks with `language=eng` and `language=spa` and title `Español Latino`, then passes explicit `eng`/`es-MX` tracks to `inspectVideo()` and requires `embedded.length === 2` ([video.ts](../packages/core/video.ts), lines 138-236). Its readiness does not prove the external-evidence path works for real supplied media.

### 3. Recovery, scan, and notification rechecks

- After publishing, the worker calls `verifyPublishedTracks()` before and after `Jellyfin.verify()`, then marks the asset `available` ([worker.ts](../packages/core/worker.ts), lines 132-162). Before a delayed notification, `deliver()` rechecks published video hash and subtitle sidecars again for non-generated video (lines 208-219).
- `verifyPublishedTracks()` requires `verifiedFor === hash`, `source.hash === hash`, the expected library path, each sidecar as a regular single-link file ≤1 MiB with matching SHA-256, no duplicate language tags/hashes, and languages including `en` and (`es` or `es-419`) ([intake.ts](../packages/core/intake.ts), lines 128-163). It rechecks path/hash/language presence, not cue timing/coverage or drift; those were checked by `prepare()` at bind time. Original evidence is retained in `sources.evidence` in PostgreSQL.
- `Jellyfin.verify()` requires the four configured libraries with single expected directories and no realtime watchers, triggers `Library/Refresh`, polls up to 30×800 ms for the exact item path in the latest 100 movies/episodes, and checks the file hash ([video.ts](../packages/core/video.ts), lines 246-293). It does not verify that Jellyfin actually exposed both subtitle streams, so it is not a subtitle device test.
- Hold behavior: `SUBTITLE_REVIEW`, `STALE_EVIDENCE`, `DV_REVIEW`, `AUDIO_REVIEW`, and related codes are in the worker's hold list; the asset moves to `held` and is not auto-retried after four attempts ([worker.ts](../packages/core/worker.ts), lines 163-182). Retry allowlist does not include `SUBTITLE_REVIEW` ([main.ts](../apps/manager/main.ts), lines 60-65). Manual repair/re-offer is required. Existing tests cover missing/forced/drift/unknown confidence/different release holds in [video.test.ts](../tests/video.test.ts), lines 24-68, and release-bound handoff in [subtitle-handoff.test.ts](../tests/subtitle-handoff.test.ts), lines 130-267.

## Provider API and synchronization tools

### OpenSubtitles REST API as implemented

Source: `packages/core/sync.ts` lines 62-149; CLI wiring in [main.ts](../apps/manager/main.ts), lines 48-52; documented commands in [OPERATIONS.md](OPERATIONS.md), lines 81-83.

- Configuration: `OPENSUBTITLES_KEY` is required; `OPENSUBTITLES_TOKEN` is optional and sent as `Authorization: Bearer`. The adapter base URL is `https://api.opensubtitles.com/api/v1/`; headers are `Api-Key`, `User-Agent: MediaManager v1.0`, and `Content-Type: application/json`; redirects are disabled; requests time out at 10 s; search response body is bounded to 2 MiB.
- `./mm.ps1 subtitles <tmdb-id> <release>` calls `OpenSubtitles.search(tmdb, release)`:
  - validates numeric TMDB ID and non-empty release string;
  - issues `GET subtitles?tmdb_id=<tmdb_id>&languages=en,es,es-419&foreign_parts_only=exclude`;
  - parses each row's `attributes.language`, `attributes.release`, `attributes.foreign_parts_only`, and `attributes.files[].file_id/file_name`;
  - drops rows with `foreign_parts_only === true` and files whose name matches `forced|signs.only`; drops unknown languages;
  - sorts exact case-insensitive release matches first, then `es-419` ahead of generic `es`; returns at most 15 results.
- `./mm.ps1 sub-get <file-id> <runtime-seconds>` calls `POST download` with `{ file_id, sub_format: "srt" }`. It accepts only an HTTPS link on `opensubtitles.com`/`opensubtitles.org` or subdomains, with no port or userinfo, fetches with redirects disabled, bounds the body to 1 MiB, requires strict UTF-8, validates cues against `runtime + 90`, computes SHA-256, and saves a new `Downloads/Complete/opensubtitles-<id>-<hash>.srt`. It returns `{ status: "review" }`; it does not bind, create evidence, or publish. Repeated identical downloads reuse the deterministic path; changed content creates a new hash-named file and preserves the old one ([subtitle-handoff.test.ts](../tests/subtitle-handoff.test.ts), lines 269-317). [OPERATIONS.md](OPERATIONS.md) notes that `sub-get` uses provider quota.
- Official reference: [OpenSubtitles REST API Docs - Getting started](https://opensubtitles.stoplight.io/docs/opensubtitles-api/e3750fd63a100-getting-started) (verified HTTP 200, page title "Getting started | Opensubtitles REST API Docs" on 2026-12-19; the Stoplight page renders its article client-side, so this guide cites the repository adapter/tests for exact request shape). A public unauthenticated probe of [GET subtitles for tmdb_id 603, languages=en](https://api.opensubtitles.com/api/v1/subtitles?tmdb_id=603&languages=en) returned HTTP 200 JSON with `language`, `release`, `foreign_parts_only`, and `files` attributes on 2026-12-19; probes with `es`, `es-419`, `es-MX`, `spa`, or `languages=en,es,es-419` returned HTTP 403 `"You cannot consume this service"` without a valid key. This is not a substitute for the owner's live credentialed verification.

Implementation gaps/caveats:

- No pagination: the adapter parses only the returned `data` array and does not request later pages, although the public probe showed `total_pages` > 1 for a common movie. Good candidates can be omitted.
- Release ranking is only exact string equality against `attributes.release`; wrong episode/edition rows are retained with `exact: false` rather than rejected (tests verify this in [subtitle-handoff.test.ts](../tests/subtitle-handoff.test.ts), lines 54-115). No season/episode parameters, runtime, moviehash/moviebytesize, frame-rate, edition, or tag-vs-release distinction are sent or checked. `release` is a free-text string supplied by the operator, not derived from the selected video hash or file metadata.
- No filtering on hearing-impaired (`sdh`), machine/AI translation, ratings, votes, download count, or trusted uploader fields, even though provider rows include some of them; language/full-dialogue/translation quality remains an operator review step.
- The adapter does not implement login, logout, user quota, or explicit 429/403 mapping; errors from bounded HTTP or provider JSON may surface as generic failures. No live OpenSubtitles account is configured; [BLOCKERS.md](BLOCKERS.md) says `OPENSUBTITLES_KEY` (and optional `OPENSUBTITLES_TOKEN`) are needed and live retrieval is unverified. [MILESTONES.md](MILESTONES.md) M13 remains open for live account verification.
- Originals are preserved, but no automatic evidence JSON is generated from `sub-get`; the operator must measure/certify it.

### ALASS synchronization as implemented

- `./mm.ps1 sync <reference.srt> <candidate.srt> <runtime-seconds>` calls `align()` ([sync.ts](../packages/core/sync.ts), lines 10-61). Both files must already be leaf `.srt` files in `Downloads/Complete`, each ≤1 MiB, and the runtime must be finite and between 0 and 86400 s.
- It runs the bundled `.tools/alass/alass-windows64/bin/alass-cli.exe` (pinned ALASS 2.0.0 download and SHA-256 in [media-tools.ps1](../scripts/media-tools.ps1), line 24) as `alass-cli.exe --disable-fps-guessing <reference.srt> <candidate.srt> <output.srt>`, timeout 60 s, temporary output in `Processing`.
- It validates output cues against runtime, requires the same cue count as the candidate, computes the 95th-percentile absolute start-time delta against the reference, and publishes `Downloads/Complete/aligned-<hash>.srt`. It returns `p95StartDeltaMs`, `cues`, `originalHash`, `referenceHash`, and review text: `"timing unreliable"` if cue counts differ or p95 > 500 ms, otherwise `"check language and full dialogue coverage before binding"`. Both input files are preserved. The synthetic live test corrected a 2 s offset across 42 cues with p95 < 100 ms ([sync.live.ts](../tests/sync.live.ts); [PROGRESS.md](PROGRESS.md), 2026-12-12).
- Official ALASS documentation: [kaegi/alass](https://github.com/kaegi/alass) and [README](https://raw.githubusercontent.com/kaegi/alass/master/README.md) (verified HTTP 200 on 2026-12-19). ALASS supports `.srt`, `.ssa`/`.ass`, and `.idx` subtitle inputs; its reference can be a video/audio file (`alass movie.mp4 incorrect_subtitle.srt output.srt`, using ffmpeg/ffprobe) or a reference subtitle, and it corrects constant offsets, splits (e.g., director's cut/ad breaks), and frame-rate differences. The repository wrapper only performs subtitle-to-subtitle SRT alignment and disables FPS guessing; it does not use the video/audio reference path, does not accept ASS/SSA/IDX, and does not prove language, dialogue completeness, or release identity.
- ffsubsync is not implemented. [BLOCKERS.md](BLOCKERS.md) records that the ffsubsync wheel install failed for `srt` and `auditok` and the project switched to ALASS 2.0.0. Official ffsubsync description is language-agnostic subtitle-to-video synchronization ([smacke/ffsubsync](https://github.com/smacke/ffsubsync), verified HTTP 200), but it is not an available repository command.
- The app does not generate `proof.json` or a `verifiedDriftMs` value from `sync`; the operator must inspect aligned output, measure drift, and attest values in the evidence file. A small p95 cue delta alone cannot certify dialogue completeness or release provenance ([DECISIONS.md](DECISIONS.md), line 27).

## How to acquire, align, and publish a movie safely

This is the practical runbook; the current source has the gaps listed above, so until fixed, the operator must prevent downgrades manually.

### Step 1: Select and acquire the best edition and quality first

1. Establish the movie identity (title, year, TMDB/Wikidata ID where available) and decide the intended edition/cut explicitly before searching. Current ranking treats Criterion as the pinnacle automatically; for other cuts, note the exact desired edition (theatrical, director's cut, final cut, extended) and verify it against runtime and release notes. Do not let subtitle availability change this decision.
2. Run the normal request/search flow. Review the `/results` and `/why` ranking, approve only the intended authorized source, and inspect `.runtime/sources.json`/evidence requirements before enabling `/acquire`. Never copy an uploader claim into trust without verifying it ([ACQUISITION.md](ACQUISITION.md)).
3. Watch for the downgrade defect: if the top-ranked edition has no manifest yet while a lower-ranked manifest is already eligible, or if the top release fails `SUBTITLE_REVIEW`/`STALE_EVIDENCE`, do not accept the automatic fallback to a worse file. Reject/cancel the lower-quality acquisition and repair the best candidate's subtitle evidence instead. The original MKV and any staged files remain on disk.
4. After acquisition, the file is staged under `Downloads/Complete/<sha256>.mkv` and moved into the library only after gates pass. A verified same-volume import is an atomic rename with a durable intent; held items and failed validations stay in staging untouched. Never delete or replace library or held media to make a retry pass ([ACQUISITION.md](ACQUISITION.md), [OPERATIONS.md](OPERATIONS.md)).

### Step 2: Inspect embedded tracks and companion files

Use the already available tools (`ffprobe`, MediaInfo, `mkvmerge`) read-only against the authorized staging file:

- Check container, video codec/resolution/HDR/Dolby Vision profile, audio languages/codecs/Atmos indicators, runtime, and all subtitle streams: language tag, title, forced disposition, codec (SRT/ASS/PGS/VobSub), and whether the track is full dialogue or signs/forced only.
- Repository inspection already runs these three tools and records `embedded` tracks in the asset report ([video.ts](../packages/core/video.ts), lines 94-137), but its publication gate ignores embedded tracks for supplied media. Do not assume embedded English/Spanish means publication-ready in this build.
- Identify what is missing, forced-only, or unusable (e.g., bitmap-only PGS/VobSub cannot be aligned as SRT without extraction/OCR; ASS styling may be lost in conversion). Keep the original MKV untouched.

### Step 3: Obtain missing subtitles from legitimate sources

- First use full tracks already present in the authorized media (embedded or owned companion subtitles) and verify their language, completeness, and timing against the exact release. For this repository's current gate, external UTF-8 SRT evidence with sidecars is still required for non-generated media, so extract/convert only from media you are authorized to use. Held items and failed validations stay in staging untouched; verified MKVs are moved into the Library, and library or held files are never deleted.
- OpenSubtitles REST API: configure `OPENSUBTITLES_KEY` (and `OPENSUBTITLES_TOKEN` if required by the account) privately in ignored `.env`; never paste keys into chat or docs. Search with the movie's TMDB ID and the exact release string: `./mm.ps1 subtitles <tmdb-id> "<release>"`. Review language (`es-419`/`es-MX` preferred; generic `es` fallback), release, edition, episode/part, forced/signs exclusion, and dialogue quality. Download with `./mm.ps1 sub-get <file-id> <runtime-seconds>` only within the account's quota/terms; the command saves an original `.srt` under `Downloads/Complete` for review. Live retrieval against the owner account is still unverified (M13) and the key is currently missing ([BLOCKERS.md](BLOCKERS.md)).
- Optional Jellyfin route: the official [Jellyfin Open Subtitles plugin](https://jellyfin.org/docs/general/server/plugins/open-subtitles) (verified HTTP 200) lets Jellyfin download subtitles from OpenSubtitles.com for server videos and requires entering account info in plugin configuration. This repository does not install or configure it and changing Jellyfin configuration requires owner approval and privacy review; it is not a substitute for the repository publication evidence gate.
- Do not scrape unauthorized subtitle sites or bypass provider restrictions. Verify licensing/terms for any source; subtitles for a specific release may not exist in Latin American Spanish, in which case use a verified generic Spanish fallback or hold for owner decision.

### Step 4: Align timing to the exact release

1. Choose a timing reference that is known to be correct for the exact video (for example a trusted English SRT for the same edition, or an extracted subtitle track from the same authorized file). The repository wrapper requires a reference SRT plus candidate SRT, both in `Downloads/Complete`.
2. Run `./mm.ps1 sync <reference.srt> <candidate.srt> <runtime-seconds>`. Inspect the returned `p95StartDeltaMs`, `cues`, and review status. The command saves `aligned-<hash>.srt` and leaves both inputs untouched. A `timing unreliable` result (different cue count or p95 > 500 ms) must not be published; investigate the wrong edition/frame rate/cut or use the official ALASS CLI with a video/audio reference if authorized and manually verified, or hold for owner review.
3. Check sync visually and numerically at the opening, a middle dialogue-dense section, and the ending; verify no missing or duplicated lines at scene changes and that the edition/cut runtime matches. Do not edit the original subtitle file in place. Remember that a reference SRT from a different release/cut can be wrong even if the cue count looks plausible.
4. Latin American Spanish preference: choose a full `es-419`/`es-MX` track when available and verified; if only generic Spanish exists, mark it as generic fallback and do not describe it as Latin American. Forced/signs-only tracks never satisfy the full-dialogue requirement.

### Step 5: Create evidence and bind/publish

1. Compute lowercase SHA-256 for the exact staging MKV and each chosen UTF-8 SRT. Measure drift for each track; use only measured values you actually verified. The evidence schema is strict ([OPERATIONS.md](OPERATIONS.md), lines 41-53; [intake.ts](../packages/core/intake.ts), lines 10-24):

```json
{
  "verifiedFor": "<sha256 of the exact video bytes>",
  "tracks": [
    {"name":"english.srt","hash":"<english-sha256>","language":"en","full":true,"forced":false,"verifiedDriftMs":80},
    {"name":"latino.srt","hash":"<spanish-sha256>","language":"es-MX","full":true,"forced":false,"verifiedDriftMs":110}
  ]
}
```

2. Place the MKV, both SRTs, and the JSON sidecar directly in the enrolled volume's `Downloads/Complete` using leaf filenames, then submit `./mm.ps1 offer <request-id> 1 '<film>.mkv' proof.json` for the pending request (or the direct `bind` workflow with the asset ID and verified hashes). `offer` validates and prepares before registering; `bind`/worker preparation rechecks hashes, runtime bounds, cue coverage, language, drift, and release hash binding ([local-offers.ts](../packages/core/local-offers.ts), lines 43-110; [intake.ts](../packages/core/intake.ts), lines 164-206).
3. The gate publishes sidecars `stem.en.srt` and `stem.es-419.srt` (for `es-MX`/`es-419`) or `stem.es.srt` (for generic `es`/`spa`), then moves the verified `stem.mkv` under the library path by atomic rename. The verified MKV source is moved, not copied; small SRT/evidence sidecars remain in `Downloads/Complete` for review. Conflicting files are preserved. If held, inspect `last_error`/`/status` and repair the evidence; do not change media in place.

## Jellyfin naming and Infuse behavior

### Repository library naming

`videoPath()` maps movie kind to `Library/Movies/<slug>/` with slug `<Title> (<Year>)` (invalid characters replaced; year from catalog) and movie stem equal to the slug; TV/anime use `Season NN` and `S01E01` stems ([intake.ts](../packages/core/intake.ts), lines 34-46). For Dune (2021), published paths are:

```text
D:/MediaManager/Library/Movies/Dune (2021)/Dune (2021).mkv
D:/MediaManager/Library/Movies/Dune (2021)/Dune (2021).en.srt
D:/MediaManager/Library/Movies/Dune (2021)/Dune (2021).es-419.srt   # if evidence language is es-MX/es-419
# or Dune (2021).es.srt                                          # if evidence language is generic es/spa
```

This aligns with official Jellyfin naming guidance: one folder per movie, folder `Movie Name (year) [metadata provider id]` (year and provider ID optional but recommended), video file with the same base name, and external subtitles/audio with suffixes ([Jellyfin Movies documentation](https://jellyfin.org/docs/general/server/media/movies/), verified HTTP 200; source page includes examples `Best_Movie_Ever (2019).en_us.srt`, `Film.default.srt`, `Film.default.en.forced.ass`, `Film.forced.en.dts`, `Film.en.sdh.srt`). Jellyfin says each title/flag field can be generic text or a special flag: `default`, `forced`/`foreign`, `sdh`/`cc`/`hi`; flags are ignored on containers with more than one stream; arbitrary text not parsed as language or flag becomes the stream title. A provider ID can be added to both folder and file for better matching, using `[tmdbid-<id>]`, `[tmdb-<id>]`, `[imdbid-tt...]`, and similar syntax ([Jellyfin Metadata Provider Identifiers](https://jellyfin.org/docs/general/server/metadata/identifiers/), verified HTTP 200). The repository does not currently add a TMDB/provider ID to folder or file names; if Jellyfin matches a remake or wrong year, that is a metadata/naming gap to address carefully without renaming existing files destructively.

Caveat to verify on the live server: the repository emits `stem.es-419.srt` for Latin American Spanish evidence, while the public Jellyfin docs examples show two- and three-letter language tags and `en_us`; the docs page shows suffix parsing generally but does not explicitly confirm that the hyphenated `es-419` tag is recognized as Spanish (Latin America). Treat Jellyfin/Infuse recognition of `.es-419.srt` as an acceptance-test item. If it is not recognized or is mislabeled, choose a validated Jellyfin/Infuse convention only after testing on the target devices and record the result.

### Infuse on Apple TV

Official Firecore documentation verified HTTP 200 on 2026-12-19:

- [Streaming from Plex, Emby, and Jellyfin](https://support.firecore.com/hc/en-us/articles/360006462093-Streaming-from-Plex-Emby-and-Jellyfin): Infuse has native media-server integration with metadata/artwork from the server. There are Direct Mode (fetched as needed, faster updates, limited offline browsing) and Library Mode (combines sources, stronger offline browsing; InfuseSync plugin recommended for Emby/Jellyfin Library Mode). Jellyfin requires a direct server login. On Apple TV, add a server under Settings > Shares > Add Media Server, then sign in. For Plex "Play Version" is supported; the article's troubleshooting notes Infuse attempts to direct stream content and can show connection/indexing errors.
- [InfuseSync for Emby and Jellyfin](https://support.firecore.com/hc/en-us/articles/23885208585367-InfuseSync-for-Emby-and-Jellyfin): plugin tracks media changes to reduce sync time in Library Mode; not used or needed in Direct Mode. Installing it on Jellyfin changes server plugins; do not install without owner approval.
- [Using Subtitles](https://support.firecore.com/hc/en-us/articles/215090967-Using-Subtitles): Infuse supports local, embedded, and OpenSubtitles-downloaded subtitles. For local subtitles, files are picked up automatically when named to match the video and placed in the same folder; Firecore's examples are `Inception-2010.mkv` + `Inception-2010.srt` and language variants `Inception-2010-en.srt`, `Inception-2010-de.srt`, `Inception-2010-fr.srt`. Local subtitles are not supported with UPnP/DLNA streaming connections. Additional subtitles can be fetched from OpenSubtitles via the playback Subtitles tab. This Firecore local-file naming is different from Jellyfin's `.en.srt` naming; when Infuse is connected to Jellyfin, Jellyfin is the server that parses external filenames and exposes streams, so verify the Jellyfin sidecar tracks appear in Infuse's subtitle list on the actual Apple TV. Do not rely on SMB/UPnP/DLNA workarounds for Jellyfin sidecars.
- [What is Infuse?](https://support.firecore.com/hc/en-us/articles/360045051934-What-is-Infuse): supported video list includes MKV, and subtitle list includes SRT, ASS/SSA, PGS, VTT, DVDSUB/VOBSUB, and others; Infuse is available on Apple TV (tvOS 18.5 and later per that page on 2026-12-19).
- [Audio Options & Capabilities](https://support.firecore.com/hc/en-us/articles/217735707-Audio-Options-Capabilities): Infuse supports Dolby Atmos with E-AC3 tracks; TrueHD and other formats fall back to multichannel spatial audio. Do not claim native Atmos, Dolby Vision, HDR, 4K, or physical playback performance from setup or file inspection alone; [DEVICE-SETUP.md](DEVICE-SETUP.md) and [BLOCKERS.md](BLOCKERS.md) state physical Infuse playback remains unverified. Apple TV is on Wi-Fi in another room and the PC Ethernet link was last 100 Mbps (§18 of `REQUIREMENTS.md`); measure the real path per [NETWORK.md](NETWORK.md) before claiming high-bitrate remux suitability.

Jellyfin defaults in this repository are loopback-only (`127.0.0.1:18096`), remote access/IPv6/UPnP/auto-discovery/watchers are off, and LAN access requires owner-approved private binding and a firewall rule scoped to the trusted devices ([DEVICE-SETUP.md](DEVICE-SETUP.md); [video.ts](../packages/core/video.ts), lines 259-279). Never expose Jellyfin to the public internet or use admin credentials on the Apple TV.

## Release matching and validation rules

- **Exact release**: the evidence binds to the exact SHA-256 of the video bytes (`verifiedFor` equals source hash; each track's internal release equals that hash). A different encode, remux, cut, or even re-encode with a different hash requires fresh timing verification and a fresh evidence file. The filename may stay the same for the same catalog title/year, but the proof must follow the bytes.
- **Edition/cut**: match runtime, frame rate, and cut names. A subtitle timed to a theatrical cut may drift or miss scenes with an extended/director's/final cut even if the title/year match. Use the exact release string when querying OpenSubtitles, then verify edition/runtime and prefer exact matches; never accept a wrong edition because the release string is missing.
- **Language and completeness**: full dialogue tracks only. Reject forced/signs-only, unknown language, duplicate tag/hash, and non-UTF-8/overflowing SRTs at the gate. Prefer `es-419`/`es-MX` when reliable; fall back to generic `es` only as marked fallback. Inspect dialogue coverage, not only timing.
- **Timing**: drift within ±500 ms per gate; cue count and cue bounds must pass; aligned output with cue-count mismatch or p95 > 500 ms is flagged unreliable. For the manual proof, record the actual measured drift per track; do not invent a number. Check beginning, middle, and end on the device; a small statistical delta is not proof of dialogue completeness or release provenance.
- **Preservation**: the verified MKV is moved into the Library by atomic rename after a durable intent; held items and failed validations stay in staging untouched. Original downloaded/aligned SRTs, both alignment inputs, and the JSON evidence sidecar remain in `Downloads/Complete`. Library files and held files are never deleted; conflicting files are preserved. Deterministic names + hash suffixes preserve changed originals. Do not run destructive conversions or delete library or held files.

## Prioritized recommendations

### P0 - Correctness of policy (must fix before trusting automatic acquisition)

1. **Prevent subtitle availability from downgrading video selection.** In `Searches.choose()` and its error path ([search.ts](../packages/core/search.ts), lines 142-151 and 251-292), do not choose a lower-priority eligible manifest merely because the top-ranked release has no manifest yet, and do not mark a top candidate `rejected`/fall back to a lower-ranked candidate when failure is `SUBTITLE_REVIEW`/`STALE_EVIDENCE`. Hold the request/asset at the selected best edition/quality, surface the missing/bad subtitle evidence, and require repair or explicit owner decision. Add tests: best 4K HDR granted release with missing/bad subtitle proof must hold and must not acquire lower-ranked 1080p valid-proof release; after evidence repair, the best release proceeds.
2. **Implement and persist best-edition research/override.** Add a durable edition choice to requests/searches (migration plus request parsing or catalog metadata), populate `Target.edition`, and define cut equivalence by edition ID/runtime rather than only name-token substring matching. Criterion can remain the owner's pinnacle rule per [EDITIONS.md](EDITIONS.md), but confirm that policy with the owner; the "always choose best movie edition" requirement is not implemented automatically today. Do not treat alternate cuts as equivalent.
3. **Make quality ranking reflect real quality.** Parse verified bitrate/source metadata (or at minimum use size as a tie-breaker within the HDR band), inspect actual codec/resolution/HDR/DV/audio/runtime after transfer, and hold/re-rank mislabeled releases instead of trusting release-name tokens. Update [EDITIONS.md](EDITIONS.md) with the owner's explicit quality order and tests for ties, remux vs encode, and HDR/SDR tradeoffs.
4. **Persist or correct subtitle wording.** Either persist requested subtitle variant/edition preferences through request confirmation, or remove the misleading "required" language and show that both full English and Spanish (Latin American preferred, other Spanish fallback) are publication requirements regardless of the phrasing.

### P1 - Subtitle pipeline robustness

5. **Treat verified embedded tracks as first-class input.** Inspect normalized language/full-vs-forced/coverage for embedded subtitle streams and either accept verified embedded tracks at the gate (hash-bound to the video bytes) or extract/preserve them with an explicit verified path; avoid unconditional duplicate sidecars when embedded equivalents are already served. Keep sidecar fallback for players/servers that need it, and test embedded-only, sidecar-only, and both-present cases.
6. **Improve OpenSubtitles search and matching.** Add pagination, season/episode/moviehash/bytesize/runtime/fps parameters where supported, filter or expose hearing-impaired/machine-translated/untrusted candidates, surface provider metadata for review, and validate exact release/edition/runtime before accepting. Handle 429/403/quota errors explicitly and keep retries bounded. Complete owner-key live verification for M13; never store keys in Git.
7. **Make sync evidence auditable.** Extend the wrapper to accept ASS/SSA or a video/audio reference if needed (using official ALASS behavior and explicit ffmpeg paths), or document the manual CLI path, while preserving originals. Record measured drift, word/dialogue coverage checks, first/last cue bounds, and an operator-approved confidence value; never auto-assert language/completeness. ffsubsync remains an uninstalled alternative; do not promise it works.
8. **Validate Jellyfin/Infuse naming on target devices.** Confirm that `stem.en.srt`, `stem.es-419.srt`/`stem.es.srt` are exposed as distinct selectable tracks with correct language labels through Jellyfin to Infuse Apple TV; test provider-ID naming (`[tmdbid-<id>]`) for remake-prone titles and decide whether to add it without rewriting existing files. Decide whether to install InfuseSync (Library Mode only, owner approval) and test Direct Mode first.
9. **Expand verification gates.** `Jellyfin.verify()` should optionally assert subtitle streams/counts from the server item (read-only) and distinguish embedded vs external tracks; add automated tests for embedded-only, sidecar recognition, duplicate tracks, and retry recovery.

### P2 - Operations polish

10. Add a read-only diagnostic view of subtitle readiness (missing languages, drift, evidence hash match, embedded tracks, sidecar paths) without exposing secrets or raw files. Keep original evidence and media untouched; require explicit owner action for any conversion, deletion, or server plugin/firewall change.

## Device acceptance test (Apple TV + Infuse via Jellyfin)

Preconditions: ExtHDD verified and connected; PC services healthy; Jellyfin reachable on the trusted private LAN at `http://<PC-LAN-IP>:18096` with an owner-approved private bind and firewall rule; dedicated non-admin Jellyfin viewer account; no admin credentials on Apple TV; test movie is a verified authorized publication with both subtitle sidecars and known hashes. If LAN binding/firewall is not yet approved, this test is blocked rather than faked.

| Step | Action | Pass criterion / record |
| --- | --- | --- |
| 1. Server preflight | On PC, verify published paths and hashes for `Library/Movies/<Title> (<Year>)/` (`.mkv`, `.en.srt`, `.es-419.srt` or `.es.srt`), source evidence, and asset state `available`. Use read-only diagnostics/API where possible. | Exact files exist, hashes match evidence, no held/error state; record title, year, video SHA-256, sidecar hashes/languages, and whether embedded tracks also exist. |
| 2. Jellyfin check | In Jellyfin UI/API, open the movie item and read its media sources/subtitle streams (read-only). Do not rescan/delete/rename. | Movie identified with correct title/year; embedded tracks present as expected; external English and Spanish tracks appear with expected language labels/forced flag (specifically check whether `.es-419.srt` shows as Spanish/Latin American). |
| 3. Infuse connection | On Apple TV, open Infuse: Settings > Shares > Add Media Server > Jellyfin; enter `http://<PC-LAN-IP>:18096` and sign in with the non-admin viewer account. Prefer Direct Mode first; do not install InfuseSync or alter server config without approval. | Login succeeds; expected Jellyfin movie library appears; metadata/artwork comes from Jellyfin; record Infuse/tvOS versions. |
| 4. Playback and audio | Open the movie and play; during playback swipe down on Apple TV to the audio/subtitle controls. Select the original-language audio track required by the title (English or Japanese for anime). | Movie starts and seeks; selected audio matches expected language; note actual video/audio badges shown by TV/Infuse; do not claim DV/HDR/Atmos/4K unless observed on the physical display/receiver. |
| 5. English subtitles | Select the full English subtitle track. Check dialogue at the opening, a middle scene, and near the end; seek backward/forward briefly. | English appears, matches spoken dialogue, no forced-only/signs-only substitution, no visible drift or missing cues at checked points; record observed result. |
| 6. Spanish subtitles | Select full Spanish (prefer `Español (Latinoamérica)`/`es-419`/`es-MX`). If absent, test the verified generic Spanish fallback and record that it is fallback. Repeat opening/middle/end checks. | Spanish appears as a distinct selectable track, is complete dialogue with correct timing; label/variant is recorded accurately; forced/SDH tracks are not mistaken for full. |
| 7. Preservation and cleanup | Confirm the verified MKV was moved to the Library (no second copy), held items stayed in staging untouched, and original SRT/evidence files remain in staging/Complete unchanged; do not modify or delete media from Infuse. Stop and revert any temporary test-only change. | Library file hash matches; no duplicate MKV; held files untouched; record any server/device changes (none expected). |
| 8. Failure triage | If sidecar tracks do not appear: verify Jellyfin sees them first; confirm LAN bind/firewall and account; use Infuse "Scan for Changes"/reconnect only as documented; if `.es-419.srt` is unrecognized, test validated naming after approval; if drift, re-align and re-bind with fresh measured evidence, do not edit in place. | Diagnosis recorded with exact error text (secrets removed); if unresolved, entry remains `[!]` blocked, not passed. |

Acceptance record must include PC/Apple TV host details, refreshed `<PC-LAN-IP>`, Jellyfin account type (non-admin), exact asset/paths/hashes, Infuse/tvOS versions, tracks shown, observed sync/quality, network path/measured throughput evidence if claiming high-bitrate remux suitability, and any failures. Do not mark M13 (live OpenSubtitles), M14 (Infuse target devices), or physical playback complete from server-side or synthetic checks alone ([DEVICE-SETUP.md](DEVICE-SETUP.md), §5; [BLOCKERS.md](BLOCKERS.md)). The repository's existing Jellyfin/HTTP 206 and generated sample tests are server-side checks, not Apple TV playback verification.

## Blockers, limits, and recovery notes

- **Blocked now**: no live OpenSubtitles key/account supplied (`OPENSUBTITLES_KEY`, optional `OPENSUBTITLES_TOKEN`); M13 OpenSubtitles live download/release matching is unverified ([BLOCKERS.md](BLOCKERS.md); [MILESTONES.md](MILESTONES.md)); M14 Infuse on physical devices is unverified; no physical playback, HDR/DV/Atmos verification, or LAN path measurement; Jellyfin is loopback-only by default and LAN exposure needs owner approval; ffsubsync wheel failed, only ALASS 2.0.0 subtitle-to-subtitle alignment is available.
- **Unknown until device test**: whether Jellyfin and Infuse recognize `.es-419.srt` with the desired label; whether Infuse over Jellyfin exposes external sidecars and embedded tracks distinctly; actual Apple TV direct-play behavior for MKV/remux/HDR/Dolby Vision and audio; Wi-Fi throughput from the PC's 100 Mbps Ethernet path.
- **What this research changed**: only `docs/SUBTITLE-DELIVERY.md` was added and committed locally. No code, migrations, runtime state, services, media, credentials, or private logs were touched; no authenticated API calls were made. The initial working tree was clean on `mm/pipeline-qa` at commit `533a0633df255677633e35b4659534f9b326e4f0` (merge-base with local `master` is that same commit; merge-base with `origin/master` is `f15b2a16c8b60841ed9a56b515655608fc3ab773`).
- **Recovery**: if an acquisition or subtitle test is interrupted, held items stay in staging untouched and verified moves reconcile from their durable intent; use `./mm.ps1 pending`, `/status`, `/results`, `/why`, and read-only diagnostics to inspect state. Do not delete library or held media or edit published files in place. If a hold is due to subtitles, repair the missing/unreliable track and create new measured evidence bound to the exact video hash, then re-offer/rebind through the normal request flow. This document commit is isolated and can be reverted independently; no media or runtime rollback is needed.
