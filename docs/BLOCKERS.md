# Open verification

No provider credentials supplied. Keep live messaging and accounts separate from fixtures. Owner needs to verify physical playback, reader and network path. Recheck host and local AI before relying on past findings.

WSL reports not installed. Docker absent from PATH. Use [Memurai Developer](https://www.memurai.com/get-memurai) for testing only (10-day runtime limit). Actual Redis via Compose needs a container runtime. LocalAI sandbox timeout resolved outside sandbox.

Komga reader and hardware unverified. Discovery bounded to 2000 books per collection. A disconnect mid-scan remains possible. No automatic deletion. Only generated samples can currently publish.

No physical playback tested. Video readiness checks currently applied to controlled fixtures. No real DV sample or enhancement-layer classification. Subtitle sync is fixed-offset only. Jellyfin verification examines latest 100 episodes. Admin manager uses JELLY_PASSWORD in ignored .env.

TELEGRAM_TOKEN and TELEGRAM_USERS (comma-separated numeric IDs) required in .env. Only private allowlisted conversations accepted. Delivery to Telegram is at-least-once on crash between successful send and local commit. Run pnpm mm telegram and pnpm mm worker separately.

TMDB_TOKEN and METRON_TOKEN required for corresponding live queries. Metadata is cached with pnpm mm lookup then searched by pnpm mm say. [MangaBaka v2](https://mangabaka.org/developers/guides/first-request) verified. [Metron](https://github.com/Metron-Project/metron/blob/master/api/README.md) and [TMDB](https://developer.themoviedb.org/docs/image-basics) adapters await credentials.

Live qBittorrent API (localhost 8081 SID), [Prowlarr](https://prowlarr.com/docs/api/) key, PixelDrain authorized manifest and [MEGAcmd](https://github.com/meganz/MEGAcmd/blob/master/contrib/docs/commands/get.md) unavailable. GetComics references must have a permitted direct provider and rights. Nyaa and 1337x are possible owner-configured discovery sources only where permitted. No bypass, scraping or automatic authorization. Qbit staging/selection mock-tested only. No real OSS Redis or LAN measurement. See NETWORK.

ffsubsync wheel install failed for srt and auditok. Switched to ALASS 2.0.0 with its bundled libraries, verified on paired generated SRTs. OPENSUBTITLES_KEY and optional OPENSUBTITLES_TOKEN needed for live subtitle retrieval.
