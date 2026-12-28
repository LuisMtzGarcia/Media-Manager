# Local video evidence

All observations below are synthetic. They used a disposable PostgreSQL cluster through the guarded library launcher, a private Jellyfin with an empty profile, generated clips only, and a fake qBittorrent and provider HTTP at the network boundary. No live provider, transfer service, import service, media, or playback was contacted.

## Command

```powershell
$master = Join-Path $HOME 'Documents\ChatGPT\Media Manager'
. "$master/scripts/env.ps1"
pnpm.cmd run build
node.exe --test tests/readiness-runner.test.cjs tests/readiness-library-guard.test.cjs tests/readiness-worker.test.cjs
& "$master/.tools/pwsh/pwsh.exe" -NoProfile -NonInteractive -File ./scripts/readiness-libraries.ps1 -BundleRoot $master -Library Jellyfin -Suite Video
```

Latest runs: 28 December 2026 on branch `t3/track-explicit-pack-selections` based on `ad251e1` plus acceptance suite `8cdb391`, after the season-pack selection fix. Guards passed 9/9 with exit 0. Two suite runs each applied migrations twice and produced the same result: F1 pass, F2 pass, T1 pass, T2 pass (4 passed, 0 failed). The launcher exited 0 and reported `Jellyfin child stopped and owned sandbox removed` both times. The parent inventory ran with 7 items (2 movies, 5 episodes, 7 unique IDs, same IDs on rescan).

## F1

Production `Requests.handle`, confirmation, `Searches.run`, `Discovery`, `Acquisition`, `Pipeline.process`, `prepare`, `verifyPublishedTracks` and `Jellyfin.verify` ran against a controlled 1337x Prowlarr response and a fake qBittorrent. The matching release and wrong-year decoy persisted. A wrong actor could not approve the grant key. The owner approved, enabled acquisition, transferred exactly one file, published it, and Jellyfin returned one movie item.

Observed on both runs: one request, one transfer, one asset, one Jellyfin movie. The movie imported with `report.ready=false`, `pendingSubtitles.status=pending`, `languages=["en"]` and `verifiedFor` equal to the published hash; the source evidence retained the same pending subtitle work. Replay, State reopen and a Jellyfin rescan caused no second transfer or import and kept the same Jellyfin ID.

## F2

Production discovery queried 1337x first (`prowlarrAt=1`), rejected the wrong-year 1337x release, then fell back to Nyaa (`nyaaAt=6`). The Nyaa release persisted for review. After approval and acquisition, the Japanese-audio clip transferred once, published and appeared as one anime movie in Jellyfin. Replay, State reopen and rescan kept the same ID with no second transfer or import.

A second anime film with an English-audio clip and valid subtitle evidence was approved and transferred, then refused by production `prepare` with `AUDIO_REVIEW`. Its acquisition step ended `failed`, the asset stayed `needs_source`, no source row was bound, and Jellyfin contained no item for it.

## T1 and fixed finding

Episodes 1 and 3 were requested explicitly, approved, acquired, transferred and imported. The whole-season request scheduled only `[2, 4]`. The fake qBittorrent recorded transfers for E01 and E03 first, then only E02 and E04; E01 and E03 asset IDs, hashes and Jellyfin IDs stayed unchanged, and no season 2 request, asset or follow was created.

The baseline reproduced the production failure: after E04 was selected, the fake client showed all four files with priority 1. On the next poll for E02, `explicitPackSelection` treated the all-priority-1 state as the qBittorrent default and returned `[]`, so `accumulatePack` returned only `[1]` and `Acquisition.torrent` threw `SELECTION_NOT_CONFIRMED` after the E02 bytes had already transferred. E02 stayed `needs_source`; E04 bound and imported.

The fix records the app's own episode selections in `season_pack_selections` and treats them as authoritative in `Acquisition.torrent`, serializes selection per torrent hash with an advisory lock, and keeps a priority fallback only for legacy torrents with no stored selection. On both final runs T1 passed: all four episodes imported, E01/E03 IDs and hashes stayed unchanged, and season 2 stayed empty. Transfer order is not fixed by the suite (observed E01, E03, E04, E02).

## T2

The weekly `tmdb-tv:424242` follow used synthetic TMDb responses. Initial sample requested `[1, 2]`, continuation requested `[3]`, and after a missed interval and State reopen `Releases.check()` plus two overlapping `Requests.reconcile()` calls returned `[0, 1]` and created exactly one request for `[4]` with its search disabled.

Production 1337x discovery persisted the new release in review with zero transfers. After adding the verified manifest grant and retrying, the search stayed in review with zero transfers until `/trust` created `torrent/Synthetic 1337x` and `/acquire` enabled the request. Then exactly one transfer and one Jellyfin episode import occurred. Replay, State reopen, repeated reconcile (`[0, 0]`) and a Jellyfin rescan caused no second request, transfer or import and kept the same ID.

## Cleanup and limits

Each run stopped its private Jellyfin child, removed its owned sandbox, stopped the disposable PostgreSQL cluster and removed its temporary directory. No live service, database, queue, provider, download or Telegram was used. Physical playback, Dolby Vision, real 1337x/Nyaa/qBittorrent/Jellyfin behavior, speech recognition and translation quality remain unproven; the T1 fix is verified only in the isolated suite.
