# Local setup acceptance

## Scope and evidence rules

This audit starts from the committed tree `838f03239a35809e1be0279a58924b61b1c8e4af`. Both running manager processes had a `deploy-838f032` entry path at preflight. All 72 expected compiled application files and all 27 SQL migration files in that directory matched the fresh build byte for byte. This comparison does not establish which migrations the running database has applied. The audit branch excludes the canonical checkout's uncommitted changes. The intake owner retains all live cases.

References below point to [requirements](REQUIREMENTS.md) and [milestones](MILESTONES.md). A pass requires an observed assertion at the stated boundary on the final candidate. Report isolated fixtures, actual local library scans and live metadata queries separately. A historical result, a prepared row, a classifier or an available HTTP endpoint alone cannot establish the whole request path. Count the actual transferred file set, persisted requests and library records after replay.

| Case | Reference | Required observation | Status |
|---|---|---|---|
| SET | §§2,5–7,20 M00–05 | Clean start with documented bundled versions, installed dependencies, isolated PG migrations twice, build/check/lint/offline suite, local health and stop/cleanup | Untested |
| F1 | §§8,10,12–13 M22,25,26,28,30–32 | Conventional movie on 1337x, request through selection, rights, review, transfer, verified video, publish and scan. Preserve pending subtitle work. | Untested |
| F2 | §§8,10,12–13 M24–26,28,29 | Anime movie, 1337x miss followed by Nyaa. No unrelated or duplicate transfer. Japanese audio required. | Untested |
| T1 | §§8–10,12–13 M16,25,28,32–33 | Explicit few episodes, then whole season. Stable IDs/bytes, reused existing episodes, missing-only transfer set. No next season. | Untested |
| T2 | §§5,9–10,12 M16,29,33 | Weekly 1337x title, new release after follow, missed interval and repeated overlapping polls, one effective acquisition/import, gated without standing authorization. | Untested |
| C1 | §§8–11 M10–11,23,27–28 | Complete series. Correct issue set, run and distinct books, verify availability. | Untested |
| C2 | §§5,8–11 M16,23,29 | Ongoing series, initial sample/continuation, one new issue and no duplicate on replay. | Untested |
| C3 | §§8,10–11 M10–11,23,28 | One-shot exactly one book without invented follow-up. | Untested |
| C4 | §§8–11 M10–11,23,27–28 | Authorized fan compendium covers range, one physical CBZ under correct Komga series and year. | Untested |
| C5 | §§8–11 M10–11,23,27–28 | Several compendiums, unique books, same series and proper numeric reading order, covered issues not reacquired. | Untested |
| G1 | §§9–11 M10–11,24,35 | English chapters/volume incl. sample, overlap, progress and duplicate coverage after upgrade. | Untested |
| G2 | §§9–11 M24,25,32,35 | Partial and complete packs. Missing-only selective files, consent for indivisible extra coverage and no false completion. | Untested |
| G3 | §§5,9–11 M16,24,29 | Ongoing chapter release after restart, English only, once per new unit. | Untested |
| I1 | §§5,8,10,20 M08,15,22 | Explicit Telegram comic catalog miss with Metron unavailable. Durable discovery before confirmed grant, persisted title and scope. | Untested |
| I2 | §§5,8,10,20 M08,15–17,22,29 | Duplicate updates, crash/restart between intake and discovery, retry failure, one persisted effective search/notification/transfer. | Untested |
| I3 | §§8–10,20–21 M06–09,15,26,30 | Ambiguous title/run asks for clarification, wrong actor, unverified source, revoked consent, insufficient issue coverage remain gated. | Untested |
| LIVE | §§10,20 M09,23–25,31 | Separate read-only metadata probes for 1337x, Nyaa and GetComics where permitted. Record counts, coverage and limits, no payload acquisition or new live requests. | Untested |

## Preflight and comparison

The initial audit checkout was a clean ancestor 332 commits behind the local canonical branch. It was advanced to the local canonical commit without a merge. No live service, media, transfer or other checkout was changed. The prior independent comparison recorded 571/586 offline passes at baseline and 575/590 with six local changes. Those figures are historical and need a matched rerun. The prior isolated search suite failed at `ok(a.request)` during request creation.

In the clean audit worktree with the canonical bundled tools on PATH, `pnpm.cmd install --frozen-lockfile --offline --ignore-scripts`, `pnpm.cmd run check`, `pnpm.cmd run build` and `pnpm.cmd run lint` each exited 0. The tools reported Node v24.24.0, pnpm 10.34.10, PowerShell 7.7.1 and PostgreSQL 17.12. Biome checked 179 files and emitted 444 warnings and 1,109 informational diagnostics. No automatic fixes were applied.

## Verified isolated database group

Run the [disposable database procedure](LOCAL-SETUP.md#disposable-request-and-telegram-checks). Five tests passed on each of three fresh runs after the fixes, including one invocation outside the checkout. Each applied migrations twice. The runner refused an unlisted test. A copy deliberately missing the compiled application failed during migration. No disposable cluster remained after any of the five runs.

The tests exercise simultaneous replay, isolation between actors, delayed replies, crash recovery, failed volume verification and notification retry. The search test selects the numbered 2013 comic choice after indicating the media kind. It confirms two searches sharing three missing assets. Test IDs replace retired demo IDs. Existing TV availability and a source row for the retry test are synthetic setup. This group does not demonstrate a real acquisition, a catalog miss, or a Redis restart.

## Book regressions and first complete offline repeat

Run the [offline test commands](LOCAL-SETUP.md#offline-tests-with-generated-media) after the build. The focused group covers only `book-acquisition` and `book-monitor`. The full run also executes `comic-collection`.

The baseline failed three GetComics acquisitions and two monitoring cases. The first revision passed the focused 62 tests using revised release names, but two original one-shots still failed. The accepted revision restores all four original strings as Unicode escapes. It handles the misdecoded en dash (U+00E2 U+20AC U+201C) in listing, selection and acquisition. The monitoring double now answers edition lookups. No production permission, content or checksum check was removed.

The four original compiled examples from `838f032` passed unchanged against the rebuilt packages. These cover the issue range, two one-shots and the redirected TPB. The expanded collection assertions passed for a clean dash, the malformed dash, a conflicting series and an unexpected issue number. The focused group passed 62/62. These are controlled inputs. They establish no live download or Komga import.

The full repeat covered all 64 compiled test files and all 586 original names. Both groups passed (80 + 506), with 15 failures resolved, zero regressions, missing names, skips, cancellations or pending tests. Type checking, build and lint exited 0. Biome reported 444 warnings and 1,112 informational diagnostics. The separate PostgreSQL group passed 5/5 again and left no new cluster. Recheck both groups after further changes.

## Movie and episode regression group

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
