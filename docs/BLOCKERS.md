# Open verification

No provider credentials supplied. Keep live messaging and accounts separate from fixtures. Owner needs to verify physical playback, reader and network path. Recheck host and local AI before relying on past findings.

WSL reports not installed. Docker absent from PATH. Use [Memurai Developer](https://www.memurai.com/get-memurai) for testing only (10-day runtime limit). Actual Redis via Compose needs a container runtime. LocalAI sandbox timeout resolved outside sandbox.

Komga reader and hardware unverified. Discovery bounded to 2000 books per collection. A disconnect mid-scan remains possible. No automatic deletion. Generated samples and explicitly bound owner files can publish.

No physical playback tested. Video readiness checks currently applied to controlled fixtures. No real DV sample or enhancement-layer classification. ALASS subtitle-to-subtitle alignment passed a synthetic test. External subtitles require measured verification. Jellyfin verification examines latest 100 episodes and movies. Admin manager uses JELLY_PASSWORD in ignored .env.

Live Telegram pairing needs a dedicated BotFather token and a private message from the owner. Use Telegram.cmd, which saves credentials in ignored .runtime/telegram.env and handles notifications without a worker restart. Only private allowlisted conversations are accepted. A crash between successful send and local commit can repeat a notice. See README and OPERATIONS.

TMDB_TOKEN and METRON_TOKEN required for corresponding live queries. Metadata is cached with pnpm mm lookup then searched by pnpm mm say. [MangaBaka v2](https://mangabaka.org/developers/guides/first-request) verified. [Metron](https://github.com/Metron-Project/metron/blob/master/api/README.md) and [TMDB](https://developer.themoviedb.org/docs/image-basics) adapters await credentials.

December 18 update. [Prowlarr](https://prowlarr.com/docs/api/) is running privately with Nyaa and 1337x. 1337x is reached through a private loopback FlareSolverr 3.5.2 proxy on 127.0.0.1:8191; the Cloudflare managed challenge cleared in live searches and discovery resolved 1337x detail-page magnet hashes. The dedicated loopback qBittorrent profile is scripted on 127.0.0.1:8081 with a refreshed `QBIT_SID`, and a live 1337x torrent downloaded through the app's managed stopped-then-selected transfer. Public swarm performance and long-term connectivity remain unverified. Brave needs BRAVE_SEARCH_KEY. The real client changed file priorities correctly. The local outbound-only peer stalled reconnecting for issue two. The full multi-issue test passed with inbound loopback peers. Live permitted PixelDrain files and signed-in [MEGAcmd](https://github.com/meganz/MEGAcmd/blob/master/contrib/docs/commands/get.md) are still required for those transport checks. Direct GetComics and Nyaa metadata and Internet Archive searches passed earlier. No live redistribution or automatic permission inference. See [Acquisition](ACQUISITION.md). Redis OSS and LAN measurement remain open.

ffsubsync wheel install failed for srt and auditok. Switched to ALASS 2.0.0 with its bundled libraries, verified on paired generated SRTs. OPENSUBTITLES_KEY and optional OPENSUBTITLES_TOKEN needed for live subtitle retrieval.

## Scope of this development build

- The exact loopback services and successful tests are in REPORT.md. No owner secrets were supplied. Keep .env private. Avoid connecting a production torrent client with external programs enabled. Torrent adapters cannot ensure third-party clients retain safe settings after a transfer is started.
- A mismatch stays held until reviewed. Retrying an unchanged corrupt partial does not fix the bytes. Files held for owner review and quarantined invalid bytes stay untouched, and library files are never deleted; content-rejected non-Nyaa book downloads (`CONTENT_*`) are removed from Downloads rather than held. Verified imports move staging files into the Library by atomic rename. Real unplug during a write and power-loss behavior have not been physically tested. The media servers can cache thumbnails and internal database artifacts on SSD even though managed source artwork is on D.
- The scheduler checks cached editions, an optional local release feed, exact AniList series IDs and configured TMDB seasons. MangaBaka metadata alone does not certify an English release. Replacing existing publications and synchronizing device reading history have no automatic destructive path.
- Server-side page and stream reads passed. Client login, device-level direct play, wired throughput, Tailscale and the physical iPad walkthrough remain manual. No public endpoints, automatic Windows login startup, TikTok work or Git push.
- The first timed-out worker test could leave a paused, isolated mm-crash test queue in Memurai. It cannot dispatch to the application queue. No shared Redis keys were purged. A failed ffsubsync virtual environment remains under ignored .tools. It is unused.

After Hours, December 14. The owner selected Walk the store and On the shelf with a full Blender environment and no media playback. Checkpoint 1 is the owner’s review of the offline field guide. Obtain the decision before building the actual store. The technical calibration kit is ready. Physical iPad testing, LAN pairing and the second review of playable aisles remain ahead.
