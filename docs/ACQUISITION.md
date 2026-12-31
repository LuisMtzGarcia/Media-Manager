# Finding and approving releases

## Download a real film from local chat

Connect the enrolled ExtHDD and open **Media Manager.cmd**. The launcher checks the drive and starts the private services. It can use a local PowerShell 7 installation at `.tools/pwsh/pwsh.exe` or a system installation.

Enter `/download-bunny` to fetch the full 320x180 edition of Big Buck Bunny from [Blender](https://download.blender.org/peach/bigbuckbunny_movies/). Allow up to five minutes for the network transfer. Wait for the staged file message before closing chat.

The command checks both SHA-256 digests and saves `D:/MediaManager/Downloads/Complete/Big Buck Bunny (2008).mp4`. An identical file can be reused. Conflicting files are preserved. This local-only command stages a single film and does not import it into Jellyfin or enable automatic transfers for other titles.

(c) copyright 2008, Blender Foundation / www.bigbuckbunny.org. [CC BY 3.0 and attribution](https://peach.blender.org/about/).

For comics, enter `Download Superior Spider-Man 2013 issue 1`, review the offered issue and confirm with `yes`. Check `/status` and open Komga when available.

## Try a search

Open **Media Manager.cmd** or use the paired private bot. Type `Download Superior Spider-Man 2013 issue 1`. Check the title, year and scope, then confirm the offer. Use `/searches` for the request ID, then `/results ID` and `/why ID KEY`. The first eight characters of a request and first twelve of a release key work when unique. Search results can take several minutes because the worker spaces requests to each site. Use `/cancel ID` to stop a test. Plain `cancel` clears an unconfirmed offer.

For a title outside the catalog, use a lookup below. A lookup offers choices. Reply with the number to confirm the displayed scope, or cancel and request a particular unit by name. Local chat and Telegram have separate requests and trust decisions. The installed library is shared.

| Media | Find the title | Release search and checks |
| --- | --- | --- |
| Comic | Built-in examples or `/lookup metron Title` | [GetComics](https://getcomics.org/find-comic/) RSS, then HTML. Search run year, issue number, aliases and collections. Inspect detail links. Intermediate buttons are held for review. |
| Manga | `/lookup manga One Piece` via MangaBaka | [Nyaa](https://nyaa.si/help) English literature, chapters, volumes, digital releases and packs. Volume numbers alone cannot establish chapter coverage or translation. |
| Movie | `/lookup movie Big Buck Bunny` via [Wikidata](https://www.wikidata.org/wiki/Wikidata:Data_access) or `/lookup tmdb Title` | Enabled torrent indexers via [Prowlarr](https://prowlarr.com/docs/api/) plus [Internet Archive](https://archive.org/developers/md-read.html) title and year metadata. Check year, edition, resolution, remux, audio and subtitles. |
| TV | `/lookup tmdb Title` verifies aired episodes for the first season before showing choices. Ask for `the next season` to fetch the next one. | Search season, episode, aliases and complete packs through enabled indexers. Archive title and collection hits need episode mapping. For manual refresh use `./mm.ps1 refresh tmdb-tv:123 1` with the actual series ID and season. |
| Anime | `/lookup anime Frieren` | [AniList](https://docs.anilist.co/guide/terms-of-use) separates movies and series. Nyaa English anime search covers SxxExx, batches and BD. Each AniList series has its own ID. Absolute numbering beyond season one requires a verified catalog offset. |

After a confirmed continuation, the hourly monitor batches up to 30 followed [AniList entries](https://anilist.gitbook.io/anilist-apiv2-docs/docs/guide/rate-limiting) by ID. It skips finished entries, ignores a different year, rejects declining counts and never follows linked sequels automatically. A valid new episode creates a discovery request with transfers disabled. Use `Stop following this series` in the same chat. TV follow-up uses [TMDB season details](https://developer.themoviedb.org/reference/tv-season-details) when configured. If verification fails, the existing catalog may still have a previous season snapshot.

The default sample is three issues or chapters, or up to six episodes based on available season metadata. Built-in catalog titles resolve without a source manifest. New confirmed requests for missing ordinary units create durable searches. Older pending imports remain available for manual binding.

Movie lookup checks up to eight search results for a recognized [film type](https://www.wikidata.org/wiki/Q11424) and a [publication date](https://www.wikidata.org/wiki/Property:P577) precise to at least the year. It uses the earliest qualifying year. Check the displayed title and year, especially for festival releases and remakes. All three public lookups send the title to the relevant catalog. They require no private catalog keys.

## Try the running libraries

Open [Komga](http://127.0.0.1:25601) for imported comics and manga. Open [Jellyfin](http://127.0.0.1:18096) for imported movies and shows. The retired generated samples are not offered on a normal database.

For a fresh request, type `Download Superior Spider-Man 2013 issue 1` in local chat. Confirm issue 1, then run `/searches`. Substitute the displayed request ID and release key into these commands, in order.

```text
/results ID
/why ID KEY
/approve ID KEY
/acquire ID
/status
```

Approve only the expected release. Check `/results ID` again for progress.

## Offer an authorized local file

After confirming a real title, place your own verified files in `D:\MediaManager\Downloads\Complete`. Use the request ID from `/searches` and a chapter or episode number. Use 1 for a movie. In PowerShell, choose the appropriate form.

```powershell
./mm.ps1 offer ID 1 'chapter.cbz'
./mm.ps1 offer ID 1 'episode.mkv' 'proof.json'
./mm.ps1 offer ID 1 'film.mkv' 'proof.json'
```

Use leaf filenames only. The [intake requirements](OPERATIONS.md#approved-files) cover English CBZ metadata and the hash-bound subtitle evidence for video. Verify the actual title, year, edition and rights yourself. Offering a file declares you have permission to use it. The command validates and hashes it, then refreshes just that request. Repeat for each requested unit. Once refreshed, use the review commands above for each key, then enable acquisition once. The same offer can be submitted twice without creating another retry. A short ID must be unique across all searches. Use a full request UUID if ambiguous.

The `offer` command accepts individual units. For collected manga volumes use the source manifest below with `sidecar` set to `volume-<edition-id>` from the verified English edition feed. A request for chapter 2 can match a volume covering chapters 1–3. If only chapter 2 was requested, review the full size and authorize the extra chapters with `/pack ID KEY` before proceeding.

## Review a request

- `/results ID 2` shows the second page. `/history ID` shows attempts, limits and decisions. `/providers` lists observed provider health. A disabled connector will not appear as a successful source.
- `/template ID KEY UNIT` returns an **unauthorized draft** for one unit. It may include a discovered torrent hash or direct PixelDrain ID. Verify the actual release and permissions before editing the local file described below. A raw web result or indexer label never grants trust. For 1337x listings, discovery resolves up to eight top candidates through Prowlarr's loopback download redirect to obtain the lowercase v1 info hash. The transient Prowlarr URL, API key and raw GUID are not persisted.
- `/retry ID` reruns discovery after editing sources. Listings are cached for one hour. Use the **new** key from `/results` for the verified entry. Use `/approve ID KEY` for one release or `/trust ID KEY` for that named issuer, transport and media type. Unknown issuers require one-time approval. `/revoke ID KEY` removes standing trust. Use `/reject ID KEY` to exclude a specific release, including any prior one-time approval.
- For comics and manga, `/approve ID KEY` accepts one exact supported single book discovery without a local sources-manifest entry and enables acquisition for that request in the same confirmation. This is one-time, request-scoped consent only: it creates no standing trust, and `/trust` still requires a verified manifest entry. Direct GetComics PixelDrain issues and single-file Nyaa CBZ releases with a strong title, exact issue or chapter, and permitted language qualify. A Nyaa English `3_1` mixed volume/chapter pack also qualifies when its detail file list contains exactly one unambiguous individual `.cbz` for the requested chapter: only that exact file path is selected, and volume files, title/volume ranges, unrelated files, duplicate chapter files, missing files and indivisible archives remain on hold. Multi-file torrents without one exact chapter file, extras, packs, intermediate-only links and unsafe sources remain on hold. Other media kinds still require a verified manifest entry. Use `/acquire ID` only when enabling a request that already has approved or trusted candidates.
- Followed manga chapters come from standalone Nyaa `3_1` listings plus exact individual chapter files on eligible mixed packs. The feed prioritizes bounded mixed-pack detail requests ahead of alias HTML fallbacks and rotates a persisted pack cursor when more than three packs are eligible, so every scan makes bounded progress. Migration 0104 stores per-monitor `pack_state`: the first scan records the complete eligible pack inventory (including rotating or incomplete packs), a persisted baseline mode and a deterministic historical cutoff for pack-only evidence. A new follow (`mode: follow`) baselines its initial inventory per pack once, including retries after incomplete details, and raises its cutoff only from that initial inventory. Active upgrades with validated prior seen use the highest prior seen unit as their cutoff. Later pack-only evidence above the cutoff is scheduled; historical pack-only evidence at or below it is suppressed without being added to `seen`, so no gaps are inferred and a late standalone chapter inside the suppressed range is still discovered. This prevents both historical floods and missing new units across ref/hash replacement, failed-detail recovery, replay and restart; standalone and mixed copies are deduplicated. The normal `/approve` or authorized-issuer gate still applies and following never creates trust.
- Mixed-pack transfer uses the 128 MiB chapter limit only on the selected actual file; the pack total is bounded separately for safe metadata and may differ from the metadata sum. qBittorrent metadata must match the exact flat file path or one uniform two-level layout whose common root exactly equals the verified managed torrent `t.name` for the exact hash (never the Nyaa listing title) and whose leaf is unique; mixed roots, root/list title mismatch, traversal, duplicate leaves/paths/indices, conflicts and arbitrary suffix matches are rejected without mutating torrent metadata. Only the selected file index is enabled, previously completed pack files stay on disk, and an acquisition step is the durable owner for a managed hash across ticks and restarts. A second request waits without stopping, reprioritizing or failing the active owner; cancelling/reconciling the waiting step leaves the owner untouched.
- Book downloads are checked before normalization. GetComics PixelDrain requires the `/info` `hash_sha256` to match the downloaded original bytes; a missing or mismatched digest is refused and mismatched bytes are quarantined. The original download remains on disk, while the normalized CBZ (ordered image pages plus validated `ComicInfo.xml`) is published and its new SHA-256 and byte count are used for binding and intake. Manga CBZ files without `ComicInfo.xml` are accepted only with explicit external English evidence, such as a Nyaa RSS `3_1` English-translated listing carrying `language: "en"` (or `english: true`), never from an untagged archive alone. An exact issue published after the confirmed start year of an ongoing run is supported when no separate cataloged run matches that year, for example `Absolute Batman 025 (2026) (Digital) (Shan-Empire).cbz` for the 2024 run; wrong titles, ranges, other runs and wrong units still remain on hold.
- `/pack ID KEY` permits an indivisible archive after the entire byte count is shown. This is separate from source approval. For selectable torrents only the requested index is enabled and checked. Units sharing one hash run serially. The worker checks the client’s stopped state, waits for the new priorities and checks permission again before starting each selection. Files can share torrent pieces at boundaries. The isolated test uses piece-aligned files to verify that no unrelated pieces are requested.
- `/acquire ID` enables transfer **for this request**. Once enabled, exact approved files can proceed automatically. Missing permission, wrong identity, unverified subtitles and ambiguous coverage remain on hold. A failed candidate can fall back to another approved compliant file. No automatic downgrade of requirements.
- `/cancel ID` stops discovery and requests a stop for managed transfers. Existing media, partial files and queued library processing are retained. `/retry ID` explicitly reopens cancelled or expired searches. Check the enabled flag when reopening.

The initial search tries alternative names, pack patterns and configured services within daily budgets. A miss or unresolved review runs again after 24 hours until the 30-day deadline. The process must be running. Overdue work resumes on restart. The per-host budget is 30 requests per search per day. [Nyaa access](https://nyaa.si/robots.txt) is spaced at least 5.5 seconds apart in discovery. Rate limits and access challenges trigger a cooldown. Three parser failures pause the adapter for an hour. Other providers continue. Inspect the alert and compare current metadata against parser fixtures before changing selectors.

## Supply verified sources

Keep a UTF-8 JSON array in the private, ignored `.runtime/sources.json`. The file is global to this installation. Each entry binds a title ID, year, type, season and requested unit to exact permitted bytes. The issuer is an owner-verified publisher, uploader or curated feed identifier. Include the indexer or domain in that identifier when names can collide. Omit it for an unknown issuer. Never copy an uploader claim into a trusted entry without checking it.

The following **incomplete** draft deliberately fails validation. Replace the example values with the real identity, byte count, lowercase SHA-256 and permitted source. Set authorized to true only after verification. Keep drafts outside the active file until complete. A malformed file pauses selection.

```json
[
  {
    "title": "superior-2013",
    "kind": "comic",
    "year": 2013,
    "season": 1,
    "unit": 1,
    "name": "Owner copy issue 1",
    "authorized": false,
    "bytes": null,
    "sha256": "",
    "via": { "type": "local", "file": "owned.cbz" }
  }
]
```

Use `./mm.ps1 intake owned.cbz` for a local file under the enrolled volume's Downloads/Complete. See [Operations](OPERATIONS.md) for evidence and file preparation. Source variants are defined in [grants.ts](../packages/core/grants.ts).

| Transport | Required via fields |
| --- | --- |
| local | file is a single leaf in Downloads/Complete |
| pixeldrain | ids is an array of one to three authorized IDs for identical book bytes |
| mega | path is a permitted absolute CBZ path in an existing signed-in MEGAcmd account |
| torrent | hash is the 40-character lowercase v1 info hash, index is the zero-based wanted file, path is its exact torrent-relative path. Optional file names a matching .torrent in Complete. Without it a hash-only magnet is used. Bytes and SHA-256 describe the selected file. |

Books are capped at 128 MiB; an explicitly sidecar-backed English manga volume may use up to 320 MiB. For a ZIP or RAR pack add an archive object with format, exact CBZ member name and member sha256. The outer entry must specify the whole archive size and hash. For a flat CBR of pages use `"archive":{"format":"cbr"}`. After validation the verified staging file is moved into the Library by atomic rename; files held for owner review and quarantined invalid bytes stay untouched, and library files are never deleted. Content-rejected non-Nyaa book downloads (`CONTENT_*`) are removed from Downloads rather than held before alternatives are evaluated. Manga volumes require independently verified English chapter coverage. Videos require a local MKV or selected torrent file and a sidecar leaf naming the hash-bound subtitle evidence. The [intake guide](OPERATIONS.md) documents the full English and Latin American Spanish tracks. A title match alone cannot establish these conditions.

## Local setup and limits

- For a fresh checkout after bootstrap, run `./scripts/archives.ps1` for the pinned 7-Zip tool. For optional private Prowlarr run `./scripts/prowlarr-tools.ps1` and `./scripts/indexer-setup.ps1` before starting the worker. `indexer-setup.ps1` installs the pinned FlareSolverr 3.5.2 package with `./scripts/flaresolverr-tools.ps1` when needed, starts it privately on 127.0.0.1:8191, configures the separate Prowlarr profile with the FlareSolverr proxy and 1337x (raising its Prowlarr query limit to 1000 per day because 1337x requests several listing pages per query) and tests Nyaa and 1337x. Normal launch reuses the profile, starts FlareSolverr and lets Prowlarr refresh the Cloudflare clearance cookie as needed.
- Optional `BRAVE_SEARCH_KEY` in .env enables [broader web discovery](https://api-dashboard.search.brave.com/documentation/quickstart). Search terms leave the PC. Results retain a title, domain and fingerprint. Review new sources manually. TMDB and Metron also need credentials. No keys are required for the built-in catalog examples.
- Production torrents require a dedicated [qBittorrent v5 Web API](https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-%28qBittorrent-5.0%29) session on 127.0.0.1 port 8081, with `QBIT_SID` supplied privately to the worker. Disable external programs. A session can expire. `./scripts/qbittorrent.ps1` starts the dedicated loopback profile under ignored `.runtime/qbittorrent` (password file kept private), verifies safe settings and save path, and refreshes `QBIT_SID` in ignored `.env`; `./scripts/start.ps1` runs it before the worker. The normal desktop client profile is untouched. A separate loopback-only test with generated bytes and local peers is available through `./scripts/test-torrent.ps1` when qBittorrent is closed. The test leaves the normal profile alone.
- Operator API on 127.0.0.1 port 3210 accepts POST /v1/searches with bearer OPERATOR_TOKEN, JSON fields id (a fresh UUID for each command, reused on retry) and command (a review command such as /searches). It acts as local chat. Diagnostics and MCP remain read-only. Never send local keys through Telegram.
- Run `./scripts/start.ps1` after reboot. Restart the affected processes after changing their environment. No public ports, automatic transfers from scraped listings or automatic Windows startup are enabled.
