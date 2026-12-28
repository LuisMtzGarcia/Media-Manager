# Local setup acceptance

## Scope and evidence rules

This audit starts from the committed tree `838f03239a35809e1be0279a58924b61b1c8e4af`. Both running manager processes had a `deploy-838f032` entry path at preflight. All 72 expected compiled application files and all 27 SQL migration files in that directory matched the fresh build byte for byte. This comparison does not establish which migrations the running database has applied. The audit branch excludes the canonical checkout's uncommitted changes. The intake owner retains all live cases.

References below point to [requirements](REQUIREMENTS.md) and [milestones](MILESTONES.md). A pass requires an observed assertion at the stated boundary on the final candidate. Report isolated fixtures, actual local library scans and live metadata queries separately. A historical result, a prepared row, a classifier or an available HTTP endpoint alone cannot establish the whole request path. Count the actual transferred file set, persisted requests and library records after replay.

| Case | Reference | Required observation | Status |
|---|---|---|---|
| SET | §§2,5–7,20 M00–05 | Clean start with documented bundled versions, installed dependencies, isolated PG migrations twice, build/check/lint/offline suite, local health and stop/cleanup | Partial (isolated setup, offline suite, PG x2 and cleanup recorded; final candidate not rerun) |
| F1 | §§8,10,12–13 M22,25,26,28,30–32 | Conventional movie on 1337x, request through selection, rights, review, transfer, verified video, publish and scan. Preserve pending subtitle work. | Pass (isolated video suite) |
| F2 | §§8,10,12–13 M24–26,28,29 | Anime movie, 1337x miss followed by Nyaa. No unrelated or duplicate transfer. Japanese audio required. | Pass (isolated video suite) |
| T1 | §§8–10,12–13 M16,25,28,32–33 | Explicit few episodes, then whole season. Stable IDs/bytes, reused existing episodes, missing-only transfer set. No next season. | Pass (isolated video suite) |
| T2 | §§5,9–10,12 M16,29,33 | Weekly 1337x title, new release after follow, missed interval and repeated overlapping polls, one effective acquisition/import, gated without standing authorization. | Pass (isolated video suite) |
| C1 | §§8–11 M10–11,23,27–28 | Complete series. Correct issue set, run and distinct books, verify availability. | Partial (isolated flow test present; no recorded pass) |
| C2 | §§5,8–11 M16,23,29 | Ongoing series, initial sample/continuation, one new issue and no duplicate on replay. | Partial (simulated one-issue acquisition and standing-source check recorded; no complete ongoing-series library flow) |
| C3 | §§8,10–11 M10–11,23,28 | One-shot exactly one book without invented follow-up. | Partial (one-shot normalization and classifier recorded; no scanned book) |
| C4 | §§8–11 M10–11,23,27–28 | Authorized fan compendium covers range, one physical CBZ under correct Komga series and year. | Pass (isolated, 28 December at 69b6523) |
| C5 | §§8–11 M10–11,23,27–28 | Several compendiums, unique books, same series and proper numeric reading order, covered issues not reacquired. | Pass (isolated, 28 December at 69b6523) |
| G1 | §§9–11 M10–11,24,35 | English chapters/volume incl. sample, overlap, progress and duplicate coverage after upgrade. | Partial (43-source selection and coverage checks recorded; no library scan or progress after upgrade) |
| G2 | §§9–11 M24,25,32,35 | Partial and complete packs. Missing-only selective files, consent for indivisible extra coverage and no false completion. | Partial (missing-only pack selection and consent checks recorded; no complete pack scan) |
| G3 | §§5,9–11 M16,24,29 | Ongoing chapter release after restart, English only, once per new unit. | Partial (monitor chapter/restart/expiry tests recorded; no verified library entry) |
| I1 | §§5,8,10,20 M08,15,22 | Explicit Telegram comic catalog miss with Metron unavailable. Durable discovery before confirmed grant, persisted title and scope. | Pass (isolated) |
| I2 | §§5,8,10,20 M08,15–17,22,29 | Duplicate updates, crash/restart between intake and discovery, retry failure, one persisted effective search/notification/transfer. | Partial (isolated replay/recovery recorded; ready intake not consumed, no authorized transfer) |
| I3 | §§8–10,20–21 M06–09,15,26,30 | Ambiguous title/run asks for clarification, wrong actor, unverified source, revoked consent, insufficient issue coverage remain gated. | Partial (range endpoint resolved; title-only intake can match a single issue) |
| LIVE | §§10,20 M09,23–25,31 | Separate read-only metadata probes for 1337x, Nyaa and GetComics where permitted. Record counts, coverage and limits, no payload acquisition or new live requests. | Blocked (1337x access and positive Nyaa control) |

## Partial evidence by case

These observations explain which parts can already be reproduced on the earlier snapshots. An untested end-to-end row remains open even when its components pass. Run the complete [offline procedure](LOCAL-SETUP.md#offline-tests-with-generated-media) from `21bbc02` to reproduce the component tests below. Use the TAP test names because ordinal numbers restart in the second group.

| Cases | Observable check | Unverified boundary |
|---|---|---|
| SET | Frozen public install and separate offline install both resolved 214 dependencies. The clean export passed 80 media tests and 506 other tests. | Final candidate and local service startup |
| F1, F2 | Both controlled anime searches reached review. When 1337x already had an eligible release, Nyaa was still queried first. The conventional movie persisted a decoy and denied approval by a different actor. | Actual selected file, approval, inspection and library identity |
| T1, T2 | `season pack acquisition requests only the mapped episode and accumulates episodes on the same hash` passed. The PostgreSQL pilot-season and exact-series opt-in checks also passed with injected metadata. | A few explicit episodes followed by completion, and an authorized weekly release through 1337x |
| C1, C2 | A simulated one-issue acquisition through approval and PixelDrain succeeded. A separate standing-source check acquired one new issue and granted no additional trust. | Complete series inventory and exactly-once library updates |
| C3 | Both GetComics one-shot normalizations passed. The single-book classifier also passed for a one-shot without a catalog entry. | Exactly one scanned book and no future acquisition |
| C4, C5 | `binding a verified comic TPB sidecar covers the verified issue range and rejects unknown editions` passed. | Authorized fan collections, physical file count, Komga grouping and numeric order |
| G1, G2 | The additional manga checks demonstrated 43 selected sources and excluded installed and missing chapters from acquisition. | Complete pack, progress after upgrade, scan and physical book count |
| G3 | The book monitor tests verified a single English chapter, a replacement pack after restart and a late chapter after expiration. | Full actor-initiated follow and one new verified library entry |
| I1–I3 | One update replayed through the Telegram consumer produced one budget debit and zero download requests. Owner-only controls, multi-row failure recovery and revocation after measurement passed. | Integrated recovery and correct handling of a fractional end to a range |
| LIVE | [Metadata-only checks](#live-metadata-only) exercised the Nyaa and GetComics RSS parsers. | Eligible Nyaa hit, 1337x access and live-to-library flow |

## Video flow acceptance

On 28 December 2026 the isolated `Video` library suite ran twice through `scripts/readiness-libraries.ps1 -Library Jellyfin -Suite Video` on branch `t3/track-explicit-pack-selections` based on `ad251e1` plus acceptance suite `8cdb391`, after the season-pack selection fix. Each run used a private Jellyfin with an empty profile, disposable PostgreSQL with migrations applied twice, generated clips, and fake qBittorrent and provider HTTP at the network boundary. Both runs passed F1, F2, T1 and T2 (4 passed, 0 failed, exit 0), and the parent Jellyfin inventory ran with 7 items (2 movies, 5 episodes, 7 unique IDs, same IDs on rescan). The T1 fix stores the app's own episode selections in `season_pack_selections` instead of inferring them from qBittorrent priorities, serializes selection per torrent hash, and keeps a legacy priority fallback for torrents with no stored selection. See [local video evidence](LOCAL-VIDEO-EVIDENCE.md) for IDs, counts, transfers and the T1 finding.

## Live metadata only

The first network check used the production URL builder and RSS parsers from the compiled `838f032` snapshot. The calls were single anonymous GETs with redirects disabled, a size limit and no page, mirror, magnet, torrent, download or acquisition requests. No private messages or active cases were used. Run the [public checks](LOCAL-SETUP.md#public-metadata-checks) separately. Counts can change.

| Provider | Control | Observed 26 December 2026 | Result |
|---|---|---|---|
| 1337x | Access check | The local indexer directory listed one enabled 1337x instance with no reported cooldown. A challenge proxy matched its routing tags. The API supplied no separate activation flag. Direct HTTPS on the public host returned a challenge with 403 for `/robots.txt`. No search was sent through the proxy. | Blocked until ordinary permitted access is available |
| Nyaa | Anime category `1_2`, Sintel and Big Buck Bunny | Two HTTP 200 RSS responses. The parser accepted both, with zero rows each. | Pass for empty responses. Blocked for a positive live match |
| Nyaa | English literature category `3_1`, Pepper & Carrot | HTTP 200 and zero rows. | Pass for the empty response. Blocked for a positive live match |
| GetComics | Little Nemo | HTTP 200, three parsed results, three containing the query. | Pass for listing discovery only |

The Nyaa controls check the provider interface. They do not establish Japanese audio, prove that the test cartoons are anime or authorize any matching result. GetComics title matches do not establish exact run, pack contents or rights. All transfer and file inspection evidence must come from controlled material.

## Real library scans with controlled media

Reproduce the scan assertions with [disposable library scans](LOCAL-SETUP.md#disposable-library-scans).
The independent replay on a clean export of `21bbc02` plus the new verification
scripts used the real storage publisher. The first run exposed a missing
Processing subdirectory in the empty sandbox. The next run passed Komga
and stopped before Jellyfin health when the process path was not available
at launch. Verifying the path at the first owned listener, before HTTP,
passed the Jellyfin run. Neither profile was retained.

These were newly started instances of the provisioned tools, each bound to a separate temporary loopback port. Each used a new unclaimed profile, temporary credentials and an owned folder in Processing on the verified external drive. The test redirected the production library client's local URL to the matching test process. It did not contact an existing library to scan or change its contents. The library smoke checks and full scans stopped their own child processes, reverified the drive and removed their test trees.

* Komga started unclaimed in 23 seconds. The production book builder and inspector supplied six three-page CBZ files. Komga returned six ready books, 18 pages and four series. Two runs of the same name with different years had separate series IDs. Files created in order 10, 2, 1 were returned in reading order 1, 2, 10. A deep rescan preserved all six IDs.
* Jellyfin started with an empty profile. The production clip helper and media probes produced two films with English and Japanese audio tags respectively, plus TV episodes 1 and 3. The first attempt checked episode numbers as soon as four paths existed and failed. On the fresh run a bounded check waited for both the paths and the mapped episode numbers. When episodes 2 and 4 appeared, the first API response already contained their paths but lacked their episode numbers. The next check found both numbers in season 1. All four original IDs and file digests stayed unchanged through the addition and a rescan. The six files had six distinct IDs.

These checks supplied the generated files at the library boundary. The clips use a tagged test tone. They do not demonstrate speech recognition, translation quality or playback on a physical client. The books do not exercise fan-compendium acquisition. Keep the discovery, approval and transfer requirements open until they lead to the scanned files in the same test.

## Preflight and comparison

The initial audit checkout was a clean ancestor 332 commits behind the local canonical branch. It was advanced to the local canonical commit without a merge. No live service, media, transfer or other checkout was changed. The prior independent comparison recorded 571/586 offline passes at baseline and 575/590 with six local changes. Those figures are historical and need a matched rerun. The prior isolated search suite failed at `ok(a.request)` during request creation.

In the clean audit worktree with the canonical bundled tools on PATH, `pnpm.cmd install --frozen-lockfile --offline --ignore-scripts`, `pnpm.cmd run check`, `pnpm.cmd run build` and `pnpm.cmd run lint` each exited 0. The tools reported Node v24.24.0, pnpm 10.34.10, PowerShell 7.7.1 and PostgreSQL 17.12. Biome checked 179 files and emitted 444 warnings and 1,109 informational diagnostics. No automatic fixes were applied.

## Verified isolated database group

Run the [disposable database procedure](LOCAL-SETUP.md#disposable-request-and-telegram-checks). Five tests passed on each of three fresh runs after the fixes, including one invocation outside the checkout. Each applied migrations twice. The runner refused an unlisted test. A copy deliberately missing the compiled application failed during migration. No disposable cluster remained after any of the five runs.

The tests exercise simultaneous replay, isolation between actors, delayed replies, crash recovery, failed volume verification and notification retry. The search test selects the numbered 2013 comic choice after indicating the media kind. It confirms two searches sharing three missing assets. Test IDs replace retired demo IDs. Existing TV availability and a source row for the retry test are synthetic setup. This group does not demonstrate a real acquisition, a catalog miss, or a Redis restart.

## Intake outage and replay

Use the [disposable database runner](LOCAL-SETUP.md#disposable-request-and-telegram-checks). Only the simulated private Telegram channel and synthetic actor are used. Do not resubmit any real message.

```powershell
./scripts/readiness.ps1 -ToolsRoot $tools -Tests dist/tests/comic-intake.isolated.js
```

At `1149ac5`, sending the same update twice for “Download Harbor Signal comic issue 1” through the Telegram consumer produced one no-match reply, zero intakes and zero requests. The first implementation replied once and stored the issue, but with Metron still unavailable one worker pass produced one pending row, zero source discoveries and zero requests. Two worker polls overlapping a held callback both invoked it. The initial three tests missed these failures because they also submitted a direct request and allowed the metadata provider to recover. The acceptance check must use the Telegram input alone, keep Metron down, observe the source search and hold an active claim across a second worker poll.

On the second attempt all eight database tests passed using supplied search results. With only HTTP replaced by a controlled RSS response, the production reservation raised PostgreSQL `22P02` before a single HTTP call. The normal acquisition budget references a confirmed search by UUID. A catalog miss has no such search. A separate interleaving let the expired callback finish while the replacement worker was still waiting. One stale result was saved, the owner returned `DUPLICATE` and the intake stayed pending. Both checks produced zero requests. The revised acceptance requires a dedicated budget for intake, the real RSS parser, both callback orderings, and one atomic evidence and state update. Include single issues and ranges expressed with `#`, which the second attempt dropped.

The first build after reassessment lost the bare word “comic” while retaining “comic book” and “comicbook”. A direct scope check passed, but the two Telegram tests failed and a subsequent lease test waited for a missing callback until the 60-second limit. The guarded runner exited 1 and retained no cluster. A separate stalled diagnostic launcher was stopped before its unguarded test step. Both temporary diagnostic directories were removed after confirming their identities, stopped state and absence of clients. Require the wrapper even for single-file reproductions.

The next revision restored the grammar but lost the queue and HTTP blocks in the runner preload. An offline check with inert substitutes observed one unblocked queue import and one unblocked fetch despite the active marker. Discard the reported pass from that revision. A connection to an installed service during that run cannot be excluded. The request fixture constructs a queue, and the client can connect before the test asks to submit a job. There is no evidence of a live transfer change. Prove the guard with inert substitutes before starting any further database tests.

With the adapter restored in `21bbc02`, the two preflight tests passed. A separate inert probe counted zero calls to the original HTTP function or queue loader. The database group with the intake changes passed 13/13. An independent run replayed a Telegram update twice, closed the first pool and verified that it had ended, then held a simulated GetComics RSS response while a second worker polled. With Metron still unavailable the result was one reply, one intake, one GetComics HTTP call, one budget debit, one saved candidate and zero download requests. Repeating the poll had no effect. No external provider was contacted. The same check found that a single issue (#2) marked a request for #2–4 ready for review. There was no grant or transfer.

Two new range regressions first failed, then passed after the range check was tightened. The focused intake group passed 10/10 and the four guarded database files passed 15/15. A repeat of the independent replay left the #2–4 request pending when only #2 was found. Exact #2–4 coverage produced one review candidate. The wider #1–4, partial #2–3 and wrong-year alternatives stayed gated. No test created an authorized acquisition from an intake. The scope failure is resolved.

In a separate worker test, a held discovery pass allowed ordinary dispatch and notification delivery to proceed. A rejected pass then produced one unhandled rejection in continuous mode. The fixture recorded one dispatch, one queued search and zero sockets. This is an additional recovery failure introduced by the change to run discovery concurrently.

After attaching the worker's error handler when the pass starts, the independent test observed one search queued during the held pass, one delivery, four closes, a sanitized failure signal, zero unhandled rejections and zero sockets. A separate two-row test then held the first claim and caused the second claim to fail. The outer handler caught the failure, but Node reported one unhandled rejection before the first claim returned. The worker must handle every claim as soon as it starts.

Processing the five-row batch sequentially eliminated the detached promise. The three worker regressions and both isolation checks passed. The independent two-claim check observed a caller-visible failure, zero unhandled rejections and zero outstanding claims. A different check found that a request for #2–4 treated a listing for #2–4.5 as ready for review. The request count remained zero.

## Additional database checks

The earlier five database tests excluded the opt-in suites for post-transfer recovery, books, collection controls and acquisition permissions. In a disposable copy of the `1149ac5` build with the reviewed `21bbc02` adapter, all five post-transfer checks passed. They covered a stale authorization, replay after restart, revocation after measurement and owner-scoped alerts with synthetic storage, qBittorrent and video inspection. One acquisition-undo test, one movie-preference test, one budget test and three source-rejection tests also passed. Each PostgreSQL cluster applied migrations twice and stopped with no retained test directory.

The first collection-command run passed three of four checks. The fixture for a rejected discovery omitted the rejection source. PostgreSQL correctly refused it with SQLSTATE `23514` on `discoveries_reject_source_consistent`. The original 60-second per-file limit interrupted two longer book suites. No timed-out suite is counted as passed. Keep these results separate from the 586 offline tests.

With a 360-second per-file limit the three manga collection tests passed in 283 seconds. One case selected 43 files from two packs through production acquisition and processing. Another confirmed 43 granted local sources, including nine volumes, retained the installed chapter 120 digest and left chapters 121–143 missing. The remote alternative stayed unapproved. The tests use memory-backed files and a simulated library verifier. They prove selection, recorded coverage and reuse through the pipeline. An actual library scan still needs separate evidence.

The book monitoring group finished with 12 passes and one failure. Its two-feed assertion omitted the four observed anthology lookups. The acquisition review group passed three of four, including owner checks, revocation and separate consent for a full pack. The fourth test tried to parse an empty template body after retry. A fresh database rerun of all three failed names against the compiled `838f032` baseline reproduced all three failures. None is included in the original 15 offline failures.

## Book regressions and first complete offline repeat

Run the [offline test commands](LOCAL-SETUP.md#offline-tests-with-generated-media) after the build. The focused group covers only `book-acquisition` and `book-monitor`. The full run also executes `comic-collection`.

The baseline failed three GetComics acquisitions and two monitoring cases. The first revision passed the focused 62 tests using revised release names, but two original one-shots still failed. The accepted revision restores all four original strings as Unicode escapes. It handles the misdecoded en dash (U+00E2 U+20AC U+201C) in listing, selection and acquisition. The monitoring double now answers edition lookups. No production permission, content or checksum check was removed.

The four original compiled examples from `838f032` passed unchanged against the rebuilt packages. These cover the issue range, two one-shots and the redirected TPB. The expanded collection assertions passed for a clean dash, the malformed dash, a conflicting series and an unexpected issue number. The focused group passed 62/62. These are controlled inputs. They establish no live download or Komga import.

The full repeat covered all 64 compiled test files and all 586 original names. Both groups passed (80 + 506), with 15 failures resolved, zero regressions, missing names, skips, cancellations or pending tests. Type checking, build and lint exited 0. Biome reported 444 warnings and 1,112 informational diagnostics. The separate PostgreSQL group passed 5/5 again and left no new cluster. Recheck both groups after further changes.

## Movie and episode regression group

The independent provider-order probe reproduced an additional baseline gap in both `838f032` and `1149ac5`. It called `Discovery.collect` with a synthetic anime movie, a 1337x-only indexer directory and no results from either provider. The first requested provider was Nyaa, followed by 1337x. The trace recorded 11 Nyaa listing calls and 5 requests routed to the synthetic 1337x indexer. The page function was a controlled fixture, so the external HTTP count was zero. This is separate from the 15 historical failures. Require a fallback regression with a matching Nyaa result and a control where 1337x already has an eligible movie.

A second baseline probe supplied a 1337x and Nyaa indexer directory, real release and RSS parsing and an eligible Japanese-language anime film on Nyaa. On `838f032`, Nyaa preceded 1337x in all five configured scenarios. These were a matching 1337x result, a wrong year, an empty response, a provider error and a result without a usable hash. With Prowlarr disabled only Nyaa ran. On `21bbc02`, a confirmed request with HTTP fixtures reached the Nyaa listing at call index zero and the first 1337x search at index seven. The wrong year was rejected and the Nyaa result stayed unapproved. There were no transfer calls.

Run from the isolated checkout with the tools on PATH as described in the [runbook](LOCAL-SETUP.md).

```powershell
pnpm.cmd run build
if ($LASTEXITCODE) { throw 'Build failed' }
node --test --test-concurrency=1 dist/tests/acquire.test.js dist/tests/quality-first.test.js dist/tests/post-transfer.test.js dist/tests/pipeline-manga-anime.test.js
```

Baseline had 41 passes and 9 failures. After correcting the in-memory SQL handlers, the independent run passed all 50 original test names with zero skips. The doubles now model missing subtitle preferences, distinguish automatic rejection from operator rejection, clear only automatic rejections on retry and retain file indices per season-pack hash. The season-pack check covers selective reuse. These tests do not query a live provider or exercise weekly polling against an actual indexer. No production behavior or acquisition check changed.

## Reproduced baseline failures

This is the initial comparison, before fixes. The original PowerShell harness failed twice after its initialization banner, even though the standalone setup and two migrations succeeded. The two attempts exceeded 120 and 180 seconds. No leftover disposable cluster or listener was found after cleanup. The replacement uses bounded child processes without inherited database startup pipes and checks the role, port and data directory through the database client before any migration.

The first independent run with `pwsh.exe -NoProfile -File scripts/readiness.ps1 -ToolsRoot "$HOME/Documents/ChatGPT/Media Manager/.tools" -Keep` took 9.7 seconds and applied migrations twice. The permanent-send failure check passed. Both Telegram replay checks observed zero requests instead of one. The request suite returned no match for the retired TV fixture. Search creation returned no request ID after confirmation of a comic, including with inference disabled. These four failures are outside the offline total. The retained cluster was removed only after checking `pg_ctl status` returned 3 and its PID file was absent.

A fresh `git archive` of `838f032` was expanded into a separate directory without `.env`, `.tools` or `.runtime`. The read-only tool path came from the canonical checkout. A second frozen offline install and build succeeded. The split run covered all 64 compiled `*.test.js` files once. Its 586 unique test names comprise 571 passes and 15 failures, with no skipped or cancelled tests. The earlier 175-test subset overlaps this count. Do not add it to the total.

The six files that write generated media to the operating system temporary directory ran with `TEMP` and `TMP` set to a newly created directory under the enrolled volume's Processing folder. The identity check used `scripts/volume.ps1` without enrollment. After the run, the directory contained zero entries. These tests gave 77 passes and three failures. The remaining 58 files gave 494 passes and 12 failures. No opt-in live suite was included.

| Baseline file in `dist/tests` | Failed assertion or behavior |
|---|---|
| `book-acquisition.test.js` | GetComics one-shot graphic novel CBR with benign extras normalizes as its volume edition |
| `book-acquisition.test.js` | GetComics one-shot graphic novel CBZ without ComicInfo allows page-numbered scans |
| `book-acquisition.test.js` | mirrorless GetComics TPB resolves provider auth failures and pixeldrain redirects |
| `acquire.test.js` | restart from qBittorrent checking completes checksum bind with approval and sidecar, and repeated delivery is idempotent |
| `book-monitor.test.js` | trusted auto-enabled follow acquires without /acquire while untrusted needs approval |
| `book-monitor.test.js` | ordinary and legacy requests never auto-enable acquisition |
| `pipeline-manga-anime.test.js` | synthetic anime season publishes ordered episodes, continues a missing episode and ignores duplicates |
| `post-transfer.test.js` | stage authorization denies changed hash, revision, identity and pack without bypass |
| `post-transfer.test.js` | season pack approval stages only requested episodes, publishes each, and later episode reuses the same hash without deselection |
| `quality-first.test.js` | movie QUALITY_REVIEW failures stop the candidate and evaluate the next approved release |
| `quality-first.test.js` | movie CHECKSUM failures stop the candidate and evaluate the next approved release |
| `quality-first.test.js` | explicit rejection of the preferred movie release allows the next approved candidate |
| `quality-first.test.js` | quality-first movie selection prompts approval for the best release without using a lower approval |
| `quality-first.test.js` | staged movie selection cannot be changed or bypassed by refresh, approval or retry |
| `service-supervision.test.js` | real disposable worker survives supervisor launcher with exact pwsh from minimal PATH and pinned cwd |

Compare by full test name, including the cases that already passed. Report any renamed, removed, skipped or cancelled case separately. The distinct isolated database failure in `search.live.js` is outside the 586-test total.

## Clean setup cross-check

The second isolated export of the same commit used the repository's `scripts/bootstrap.ps1`, `scripts/archives.ps1`, `scripts/media-tools.ps1` and `scripts/services.ps1`. All four exited 0 without creating `.env` or starting application services. PowerShell 7.7.1 came from an existing bundle. Java, Komga, Jellyfin, MediaInfo and MKVToolNix used previously downloaded tool archives with the script's digest checks. The other downloads used the setup scripts. The application dependencies came from the existing pnpm cache. This is a bundled-tool install check. It does not establish a complete first install on a machine with no caches.

Node 24.24.0, pnpm 10.34.10, PostgreSQL 17.12, Memurai Developer 4.1.2, Java 21.0.13.1, Jellyfin 12.4, FFmpeg and ffprobe 8.1.3-Jellyfin, MKVToolNix 104, MediaInfo 26.10 and 7-Zip 26.06 were present. The setup scripts above do not provide PowerShell 7, Git, Python or the qBittorrent installation. The operator must supply those prerequisites as appropriate.

The second export repeated all 586 offline cases with zero changed names or outcomes. A separate experiment reproduced the supervisor failure alone, then passed 1/1 by specifying the tool root. The tool folder must contain both `pwsh/pwsh.exe` and `node-v24.24.0-win-x64/node.exe`. Having PowerShell on PATH alone was insufficient.

```powershell
# Run after building an isolated checkout. Replace the example root with your local tool bundle.
$env:MM_SUPERVISION_TOOLS = (Resolve-Path "$HOME/Documents/ChatGPT/Media Manager/.tools").Path
node --test --test-reporter=tap --test-name-pattern='real disposable worker survives supervisor launcher' dist/tests/service-supervision.test.js
```

The test launches a synthetic child in a disposable repository. It does not exercise live restart or change service configuration.

An independent export of `1149ac5` then used the freshly provisioned Node and pnpm tools with empty package configuration, a new store and no installed dependencies. The [public-registry install](LOCAL-SETUP.md#start-from-the-committed-snapshot) downloaded all 214 packages, reused zero and left the lockfile unchanged. Check, build and lint exited 0. The build produced 64 offline test files without creating `.env` or `.runtime`. All 96 unchanged application and migration outputs matched the original snapshot byte for byte. This addresses the package-cache dependency separately from provisioning the tool bundle.

A separate `1149ac5` export repeated [bundle provisioning](LOCAL-SETUP.md#provisioning-a-bundle) with no initial `.tools` or npm cache. The four script exits were 0, including tool downloads previously supplied by cached archives. The check limited curl to 2 MiB/s. All 19 selected installed files matched the earlier bundle by SHA-256. The version commands for Node, pnpm, initdb, psql, Java, ffprobe, FFmpeg, mkvmerge, MediaInfo and dovi_tool exited 0. No private application state was created and no services were launched. PowerShell 7 was provided separately. These checks do not verify first enrollment, a full service start or library ingestion.

The [offline install](LOCAL-SETUP.md#disposable-request-and-telegram-checks) was also tested in a `21bbc02` export under the Windows temporary directory, outside either checkout. It used the store from the public-registry run and the newly provisioned bundle. All 214 packages were reused with zero downloads. Node resolved pg, BullMQ, Sharp, TypeScript, Nest and the XML parser inside the export. The 168 JavaScript outputs matched the earlier build byte for byte. Type checking, build, lint, both adapter checks and the five database tests committed at that point passed. PostgreSQL applied migrations twice and left no temporary cluster. All 586 [offline cases](LOCAL-SETUP.md#offline-tests-with-generated-media) passed, with no names missing, skipped or cancelled. The later intake tests were absent from this snapshot. The temporary export was removed after verification.

## Serial verification of the 15 failures

With the explicit tool root above, the provisioned snapshot reran each of the 15 failed test names once with `--test-concurrency=1`. All 15 names were present. Only the supervisor case changed to Pass. The other 14 still failed, including both one-shot tests, the redirect test, five movie selection tests and six tracking, approval or recovery tests. No case was skipped. This comparison isolates the tool-root requirement from application behavior.

Five failures report unhandled SQL in the test harness, including reads of `subtitle_preference` and writes to `discoveries`. Preserve the permission, identity and selection assertions when updating a database double. A test that accepts every unexpected query cannot establish which state transition occurred.

The following checks define what a fix must prove.

| Scope | Minimum evidence for closing the failure |
|---|---|
| Movies and TV | Rechecking permission, release identity and coverage after selection still rejects an unapproved or changed source. Resume and replay preserve the original selection and skip previously acquired files. |
| Monitoring | A new eligible item under an already authorized follow uses its permitted scope once. A legacy, ordinary, ambiguous or untrusted request stays gated. |
| Books | The original approved bytes match their digest. The normalized book has the correct run, number, pages and reading order. Extra issues in an indivisible pack require separate consent. |
| Intake | A durable discovery record survives replay and a new process without depending on a Metron response. No speculative title or issue range authorizes transfer. |
| Isolation | A disposable PostgreSQL server must report its exact generated data directory and port. Request tests must not connect to the installation's Redis, Telegram, library or inference services. |

The split offline baseline also verified existing component tests for preserving manga reading progress, detecting new mixed-pack files across restart, rejecting unverified collection coverage and resolving Prowlarr metadata without persisting credentials. These observations leave the corresponding full request and library paths open.

## Read-only local service checks

The existing servers returned HTTP 200 to both project health probes. The checks discard response bodies, send no credentials and request no scan. A service answering a probe does not prove an import. The database, queue, metadata proxy and indexer had loopback listeners on the four ports below. Do not run isolated tests on these ports.

```powershell
curl.exe --noproxy '*' --silent --max-time 6 --connect-timeout 3 -o NUL -w '%{http_code}' http://127.0.0.1:25601/api/v1/claim
curl.exe --noproxy '*' --silent --max-time 6 --connect-timeout 3 -o NUL -w '%{http_code}' http://127.0.0.1:18096/health
Get-NetTCPConnection -State Listen | Where-Object {
    $_.LocalPort -in 15432,16379,8191,9696 -and $_.LocalAddress -in '127.0.0.1','::1'
} | Select-Object -ExpandProperty LocalPort -Unique
```

The clean build generated three comic issues and three manga chapters in memory. All six archives had three pages, a cover, the expected series, year and sequence number, and byte-identical repeat output. English and Japanese audio-tagged generated clips had 640×360 H.264 video, a duration of 6.023 seconds, four tracks and two embedded subtitles. The video inspector accepted both with their generated synchronization evidence and withheld readiness on reinspection without it. Temporary clips were confined to an identity-verified Processing subdirectory and removed after verification. Neither test used a live acquisition or established playback.
