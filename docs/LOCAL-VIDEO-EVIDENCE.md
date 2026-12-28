# Local video evidence

All observations below are synthetic and used a disposable PostgreSQL cluster through the approved guarded runner. No real provider, transfer service, import service, media, or playback was contacted.

## Command

```powershell
$master=Join-Path $HOME 'Documents\ChatGPT\Media Manager'
. "$master/scripts/env.ps1"
pnpm.cmd run build
node.exe --test tests/readiness-runner.test.cjs
node.exe scripts/readiness-video-verify.cjs --tools "$master/.tools" --tests dist/tests/readiness-video.isolated.js
```

Latest run: build passed; runner guards passed 2/2; migrations ran twice; isolated fixture results were 6 passed, 2 failed. The only failures are F2B suppression and the positive fallback-order requirement described below. The runner stopped and removed its disposable database.

## F1

Production `Requests.handle`, confirmation, `Searches.run`, and `Discovery` reached a controlled 1337x Prowlarr query. The matching release and wrong-year decoy persisted; review stayed gated, a wrong actor could not approve the real persisted candidate key, and transfer count stayed zero.

## F2

Production discovery used synthetic Nyaa RSS/detail and Prowlarr responses. The RSS fixture passed production `rss("nyaa", ..., "1_2")`; callbacks recorded and rethrew assertion errors, and no callback errors occurred. Both branches persisted observed candidates in review/reject states, with zero transfers.

- F2A: eligible Nyaa candidate had decision `review`; wrong-year 1337x candidate had decision `reject`. Nyaa was called at index 0; Prowlarr search at index 7. The expected order assertion (Prowlarr before Nyaa) fails on base `21bbc02`.
- F2B: eligible 1337x candidate had decision `review`, but Nyaa was still called at index 0 before Prowlarr at index 7. The expected suppression assertion fails on the same production ordering behavior.

## T1

Two distinct explicit requests for episodes 1 and 3 were each offered and confirmed. No available assets existed before those requests. A labeled synthetic delivery boundary marked only those two assets available and assigned deterministic digests. Whole-season confirmation scheduled exactly `[2, 4]`, retained IDs, states, and hashes for episodes 1 and 3, created no season 2 assets, and repeated whole-season input created no duplicate assets.

## T2 current evidence

The test uses `tmdb-tv:424242`, synthetic TMDb responses, and the normal initial sample then `continue`/`yes` flow. After making follow and release-check timestamps overdue and reopening State, it calls production `Releases.check()` and concurrently replays `Requests.reconcile()` twice. No user input occurs after restart. The expected one episode 4 request assertion currently fails (`0 !== 1`), so automatic missed-release pickup is not established. The inert Prowlarr key is scoped to the test, but the 1337x boundary is not reached because no new request exists. No transfer occurred. Do not claim T2 discovery or acquisition; automatic creation of the new video request remains blocked.
