# Decisions

Keep original goal as the acceptance baseline. Prefer a generated, deterministic comic for the first path. Use explicit source eligibility and independent library checks before any availability event. Never infer that an offline volume is empty.

Use portable tools on SSD with loopback nondefault ports and random local secrets. [EDB](https://www.enterprisedb.com/download-postgresql-binaries) and [Redis Windows options](https://redis.io/docs/latest/operate/oss_and_stack/install/install-redis/install-redis-on-windows/). Avoid system services and reboot. Initial local review suggested consumer crash and post-write corruption tests. PostgreSQL does not expose partial uncommitted writes, contrary to its race suggestion.

Use [pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html) to shortlist aliases and deterministic distance to reject unrelated matches. Asset rows are the outbox. A worker must recheck PostgreSQL even for a duplicate queue job. Use [BullMQ schedulers](https://docs.bullmq.io/guide/job-schedulers/) plus reconciliation. Fresh service setup uses scripts/services.ps1 then scripts/infra.ps1 in PowerShell 7.

Use actor-scoped message IDs and a locked conversation row. Confirmation always required. PostgreSQL tracks globally unique units and separate requested, downloaded and watched sets. Seeded non-fixture titles always wait for a source. Treat the season-zero edge from local review as out of scope for default sampling.

[Komga](https://komga.org/docs/installation/configuration/) 1.30.3 + Temurin 21 portable, scheduled scans, startup scans, trash and conversions disabled. Query exact URL and READY after deep scan. Initial name search missed ComicInfo titles, normal scan missed new files in an existing directory on exFAT. Retry preserved existing files. Publish via .NET File.Move with no replacement. SSD stores enrollment fingerprint, exFAT stores random marker.

[Jellyfin manual install](https://jellyfin.org/docs/general/installation/advanced/manual/) with configuration in .runtime, caches/artwork on D. Disabled remote access, discovery, scheduled scans and watchers. [Infuse audio](https://support.firecore.com/hc/en-us/articles/217735707-Audio-Options-Capabilities), [dovi_tool](https://github.com/quietvoid/dovi_tool) and [ffprobe](https://www.ffmpeg.org/ffprobe.html) inform conservative reports. No conversion. Verified import staging files are moved into the Library; held items stay untouched.

2026-12-28 Storage. Imports move files instead of copying. On the same verified volume, a fully verified download staging file is atomically renamed to its final Library path (possibly through a renamed Downloads/Complete staging name) after a durable intent recording source, target, size and SHA-256. No second full copy is kept. Cross-volume moves fail closed. Torrent files move only when stopped and not seeding, only the wanted file, and the client entry is removed without deleting files. Files held for owner review and quarantined invalid bytes stay untouched, and library files are never deleted; content-rejected non-Nyaa book downloads (`CONTENT_*`) are removed from Downloads rather than held. Small files published from memory end with one copy. Downloads/Complete source rows keep a moved_to pointer so cleanup of extra copies cannot look like a missing source. Free-space checks include remaining bytes for active and queued downloads plus the configurable safety reserve (MIN_FREE_GIB, default 20 GiB).

Only allow-listed codes, IDs, durations and known provider names enter Pino. Rotating 5 MB/daily logs under .runtime. [MCP stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio) uses a single bounded report tool. API binds to loopback and requires DASHBOARD_TOKEN. AI runs only on request with the verified slot free.

[Telegram Bot API](https://core.telegram.org/bots/api) getUpdates offset advances only after reply. Locks prevent concurrent pollers. Duplicate IDs reuse the stored reply. Notifications are separate from import.

First crash harness used a 30s stall interval and a 12s timeout, leaving an isolated paused test queue. Matched test-only intervals at 700ms, fixed teardown and reran all checks. [qBittorrent](https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-%28qBittorrent-5.0%29) 5.0.3 installed. Adapter submits stopped jobs for authorized files only. No qBittorrent settings changed. [PixelDrain](https://pixeldrain.com/api) caller must supply trusted size and SHA256. Only bounded CBZ staging available. Verified staging files are moved into the Library; held items remain untouched.

Keep mock interaction studies separate from private APIs and credentials. Vite serves the built dist/studies directory only. Three.js scenes dispose resources on route change. Mock covers are drawn from original canvas shapes.

Seed correction references [1986 film identity](https://cinegraph.org/movies/the-transformers-the-movie-1986) and [Marvel run listing](https://share.marvel.com/comics/series). Retire previous IDs without deleting requests. Initial M02 and M03 results used 2019, superseded by the verified 2018 publication year.

User binding uses an exact asset UUID, controlled leaf filename and media SHA256. Check it at intake and processing. Bilingual external SRT evidence requires file hashes and owner-measured drift bound to the exact video. Only trusted releases in Downloads/Complete are eligible. Retry transient failures with backoff, keep unsafe files held.

[OpenSubtitles API](https://ai.opensubtitles.com/api-docs) adapter stores fetched originals on D. [ALASS](https://github.com/kaegi/alass) aligns SRT against a reference. A small cue delta alone cannot certify language, dialogue completeness or release provenance. Publication still requires evidence.

Keep chapter progress in PostgreSQL independent of installed or preferred edition. Never remove superseded media. Owner release feed (.runtime/releases.json) is a source of English edition coverage. [TMDB season endpoint](https://developer.themoviedb.org/reference/tv-season-details) uses known air dates, excluding specials. A higher-quality preference does not automatically replace a file.

[sharp advisory](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) prompted a patch update. Check allowed magic bytes before image decoding. Reports are saved at publication before scans. Destroy connections carrying session locks after processing. Use startup search_path for isolated PostgreSQL tests to avoid overlapping queries. A local suggestion to add arbitrary lock-release delays was rejected.

CLI inputs are supplied directly to supported tools. MEGA fallback restricts remote to one account path, never a keyed link in arguments. qBittorrent changes only jobs tagged media-manager in the verified folder. The live client is untouched. New scheduler tests use a unique queue and dashboard tests use ephemeral ports.

External subtitle checks on recovery operate on the exact canonical published files and their original evidence. Hashing also detects content changes with unchanged lengths. A separate codec pass on identical video bytes is redundant.

Search by request with actor-scoped reviews and shared unit-level acquisition locks. Start in discovery-only mode. Auto-select exact authorized releases from preapproved publishers, uploaders or curated feeds per type. Ask before indivisible extras and weaker requirements. Exhaust aliases, packs, other indexers and broad web search, then retry daily for 30 days.

Use RSS with parse5 HTML fallback, verified origins and response limits. Avoid the initial cheerio dependency because of transitive css-what advisories. Keep provider labels untrusted. Never persist Prowlarr URLs or raw GUIDs. Persist only sanitized identifiers and decisions.

Use pinned 7-Zip 26.06 under ignored project tools and extract validated entries to bounded stdout. The older Windows copy remains untouched. Parsing a manifest does not enable transfer. Separate search activation, source consent and indivisible pack consent are required.

Use only enabled indexers in a separate private profile. 1337x is enabled through a private loopback FlareSolverr proxy (pinned 3.5.2 under ignored tools) so Prowlarr can clear the Cloudflare managed challenge and cache its clearance cookie. Prowlarr's query limit for 1337x is 1000 per day because a single search reads several listing pages. Prowlarr exposes the magnet only on the 1337x detail page, so discovery follows the loopback Prowlarr download redirect for a bounded set of top candidates to capture the lowercase v1 info hash without persisting URLs, keys or raw GUIDs. The production torrent session is a separate dedicated qBittorrent profile on 127.0.0.1:8081, with `QBIT_SID` refreshed in ignored `.env` at launch. Keep issuer trust scoped by actor, transport and media type. A torrent hash can be active on one asset at a time.

2026-12-14 After Hours. Preserve the eight live mock studies. Deliver the design review as an isolated offline HTML document with original concept art, low-resolution research plates with attribution, inline fonts and licenses. No catalog access, uploads, playback or reader. The source archive marks later comparisons distinctly. Do not reuse historical photos as production assets. Use project-local Blender and Khronos tools. Verify technical interoperability with calibration pieces before production modeling.

Edition selection and prioritization are documented in [EDITIONS.md](EDITIONS.md).
