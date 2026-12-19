# Device setup checklist

Use this on the Windows PC, Apple TV (Infuse) and iPad Mini (Tachimanga). Everything is on the trusted home LAN only. Replace `<PC-LAN-IP>` with the PC's current private IPv4 address (for example from `ipconfig`); it is dynamic, so recheck it after a reboot or network change. Never use `127.0.0.1` on another device.

Repository status: device playback, Tachimanga and LAN access are still unverified (M11, M14, M18). This checklist does not change services, firewall, router, media or credentials. Get owner approval before any private-binding or firewall change.

## Windows Device Setup launcher (`Device Setup.cmd`)

- [ ] Double-click **Device Setup.cmd** in the repo root on the Windows PC. Like the other launchers it uses `.tools\pwsh\pwsh.exe` when present or `pwsh.exe` from `PATH`. It shows read-only status and an explicit action menu; it does not start services, open a browser, open a relay or open Telegram until you choose an action.
- [ ] Status is probed live at runtime with bounded HTTP probes (`2s` timeout each): Jellyfin at `http://127.0.0.1:18096/health`, Komga at `http://127.0.0.1:25601/api/v1/claim`, and the optional fixed relay at `http://192.168.1.108:25601/api/v1/claim`. Each is shown as `Available` or `Not reachable`. These are local PC probes only; they do not prove firewall rules, Apple TV/iPad reachability, playback or reading.
- [ ] The screen shows the local and fixed app URLs, any detected private LAN IPv4 address (`10.x`, `172.16-31.x`, `192.168.x`), and the Telegram pairing instructions (new dedicated bot, masked token prompt in `Telegram.cmd`, exact `/pair <code>` line within five minutes, keep the window open, no inbound ports).
- [ ] Explicit actions: `[1]` opens the existing `Telegram.cmd`, `[2]` opens the existing `Komga LAN Relay.cmd`, `[3]` opens the Jellyfin web UI (`http://127.0.0.1:18096/`) in the default browser, `[R]` or Enter refreshes status, `[Q]` quits. Device Setup never reads or prints tokens, passwords, pairing codes or `.env`/`.runtime\telegram.env` contents; enter credentials only in the existing launcher prompts.
- [ ] Device Setup changes no service, firewall, router, media or credential state. If a service shows `Not reachable`, start the PC services first with `Media Manager.cmd` or `./scripts/start.ps1 -Build`. Relay and device acceptance still require the manual steps below.

## 1. Windows PC

- [ ] Connect ExtHDD and wait for the drive to settle, then start from the repo in PowerShell 7: `./scripts/start.ps1` (needed after a reboot). `./mm.ps1 diag health` should be healthy.
- [ ] Find the active private LAN address on the PC: `ipconfig` or `Get-NetIPAddress -AddressFamily IPv4`. Set `<PC-LAN-IP>` to that address for all device steps. Only RFC1918 private addresses are acceptable (`10.x`, `172.16-31.x`, `192.168.x`).
- [ ] Confirm the media listeners: `Get-NetTCPConnection -LocalPort 18096,25601 -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess`.
  - Jellyfin config is loopback-only by default (`127.0.0.1:18096`).
  - The Komga launcher (`scripts/komga.ps1`) binds loopback only (`127.0.0.1:25601`), matching `scripts/setup-komga.ps1`; the offline readiness check rejects wildcard bind and expects `127.0.0.1` or a private RFC1918 address. If the optional fixed relay is already listening at `192.168.1.108:25601`, `komga.ps1` and `setup-komga.ps1` filter out only that exact managed bundled-Node `scripts\komga-relay.mjs` listener after verifying its fixed address, port, executable and command line. They still require the managed loopback Komga owner, identity and matching PID; any wildcard, other non-loopback, foreign or duplicate listener is still rejected and preserved. This keeps `scripts/start.ps1` compatible when a verified relay is already open (offline mocked checks only; live restart while relayed remains unverified).
  - For LAN testing, use owner-approved private binding and a Windows Firewall rule for the trusted Private profile only, scoped to the specific devices and TCP ports `18096`/`25601`. Keep the firewall enabled. Do not use Public profile, UPnP, port forwarding or router exposure. The only repository-provided fixed exception is the optional explicit Komga LAN relay in section 4; it never starts automatically and makes no firewall or service changes.
- [ ] Create dedicated non-admin viewer accounts for Jellyfin and Komga. Keep admin/manager accounts and passwords on the PC only. Keep `.env` and `.runtime/telegram.env` private; never paste them into chat, notes or screenshots.

## 2. Telegram on the PC (`Telegram.cmd`)

- [ ] In `@BotFather`, send `/newbot` and create a **new dedicated bot** with a display name and a unique username ending in `bot`. Do not reuse an existing bot or one with an active webhook.
- [ ] Double-click **Telegram.cmd** in the repo root. If it reports missing setup, first run `./scripts/start.ps1 -Build`. Enter the token only at the masked prompt; never put it in a message or screenshot.
- [ ] Open the bot username printed by the launcher, tap **Start**, and in that private chat send the exact `/pair <code>` line shown on the PC **within five minutes**. Pairing accepts only the human account's private chat; never share the pairing code.
- [ ] Wait for the PC to show `Connected to @...` and keep the Telegram window open. Only one listener may run (`BOT_ACTIVE` means another is already open).
- [ ] Safe acceptance: send `/help` and confirm the bot replies. Do not send secrets or approve downloads unless the owner explicitly asks. A bot download goes to the PC's libraries; it does not stream files to the phone.
- [ ] Recovery: if pairing expires, reopen `Telegram.cmd` for a fresh code. If the token leaks, revoke it in BotFather, close the launcher, and replace only `TELEGRAM_TOKEN` in `.runtime/telegram.env` for the same bot. Do not mix manual `TELEGRAM_TOKEN`/`TELEGRAM_USERS` in `.env` or environment variables with the paired launcher; the launcher refuses conflicting configuration. After a reboot run `./scripts/start.ps1`, then reopen `Telegram.cmd`. No inbound ports or router forwarding are required.

## 3. Apple TV — Infuse

- [ ] Prerequisite: Jellyfin is reachable from the trusted LAN at `<PC-LAN-IP>:18096` with a dedicated non-admin viewer account. The PC must stay awake and online.
- [ ] On Apple TV open Infuse: **Settings > Shares > Jellyfin**. Add the server at `http://<PC-LAN-IP>:18096` and sign in with the **non-admin** Jellyfin viewer account, never `manager`.
- [ ] Safe acceptance: login succeeds; the expected Jellyfin libraries appear (including generated sample titles under Movies/TV Shows); open one known small sample (for example Harbor Lights S01E01) and seek briefly. Do not edit or delete media. Do not claim Dolby Vision, Atmos, 4K or HDR playback from setup alone; record what the actual Apple TV shows.
- [ ] If it fails: confirm Apple TV and PC are on the same trusted LAN/VLAN with client isolation off; recheck the DHCP `<PC-LAN-IP>`; confirm Jellyfin listens on the private LAN address (not only `127.0.0.1:18096`); confirm the firewall allows TCP `18096` from that Apple TV only; confirm the non-admin password. Buffering is not proof of speed: the PC Ethernet link was last 100 Mbps and Apple TV is on Wi-Fi in another room; measure the real path per `docs/NETWORK.md` before claiming high-bitrate suitability.

## 4. iPad Mini — Tachimanga and Komga

- [ ] Prerequisite: Komga is reachable from the trusted LAN at `<PC-LAN-IP>:25601` with a dedicated non-admin Komga viewer account. For the optional fixed relay, `<PC-LAN-IP>` must be `192.168.1.108` and the iPad must use an IPv4 address in `192.168.1.0/24`. Do not use `manager@localhost.invalid` or its `.env` password on the iPad.
- [ ] In Tachimanga add a Komga server at `http://<PC-LAN-IP>:25601` and sign in with the non-admin viewer account.
- [ ] Safe acceptance: sign-in succeeds; Comics and Manga libraries contain the generated examples (for example Signal Pages, Signal Harbor, Paper Comet); open one existing sample and turn a page. Reading is read-only from the device; do not upload, delete, rename, convert or trigger rescans. Tachimanga reading-progress sync is not verified; do not claim it.
- [ ] If it fails: confirm same trusted LAN/VLAN and client isolation off; recheck `<PC-LAN-IP>`; confirm TCP port `25601` is listening and reachable only on the private LAN; check the owner-approved firewall rule is scoped to this iPad; confirm the non-admin credentials. If the library is empty or stale, check `./mm.ps1 diag health` on the PC, ExtHDD connection and worker publication; do not point Komga at the drive root or run destructive library changes. Scans, startup scans, trash and conversions are disabled by design.

### Optional fixed Komga LAN relay (`Komga LAN Relay.cmd`)

This is the only fixed LAN exception in the repository. It is optional and explicit: nothing runs it automatically, including `Media Manager.cmd`, `scripts/start.ps1`, `scripts/komga.ps1` and `Telegram.cmd`. Owner approval and a firewall review are still required before using it on a device.

- [ ] Start the PC services and confirm Komga is loopback-only at `127.0.0.1:25601` (`./scripts/komga.ps1` binds `127.0.0.1`; the old wildcard listener or any other foreign port `25601` listener must not be running). When the relay is already open, re-running `scripts/start.ps1` or `scripts/setup-komga.ps1` recognizes only the exact managed bundled-Node relay listener at `192.168.1.108:25601` so loopback Komga setup can proceed; it never starts, adopts or stops the relay and still preserves and rejects any foreign listener.
- [ ] Double-click **Komga LAN Relay.cmd** in the repo root (or choose `[2]` in `Device Setup.cmd`) only while LAN Komga access is wanted. It runs `scripts/komga-relay.mjs` with the bundled `.tools\node-v24.24.0-win-x64\node.exe`; if that Node is missing or the script is missing it exits with an error and does not fall back to another Node install.
- [ ] Keep the relay window open. It prints the fixed settings and the stop instruction. Press **Ctrl+C** in that window to stop the relay and close its listener and active relayed connections. Closing the window also stops it. Reopen the launcher for each LAN session.
- [ ] Fixed policy: bind only `192.168.1.108:25601`; accept only IPv4 peers on `192.168.1.0/24`; forward only to `127.0.0.1:25601`. Command-line arguments, environment variables, alternate binds, alternate targets and fallback paths are not supported.
- [ ] Limitations: the relay is a fixed application-level source-IP check, not authentication, a firewall or an encryption layer. Peers outside `192.168.1.0/24`, IPv6 peers and IPv4-mapped IPv6 peers are rejected and disconnected without an upstream connection; other devices on the same `/24` are not distinguishable by this check, so keep Komga authentication and non-admin viewer accounts. The relay binds only while the PC actually owns `192.168.1.108`; if that address is absent, reassigned or already in use, it fails closed and exits. It does not fix a stale Komga bind, cannot work with a wildcard or non-loopback Komga, does not relay Jellyfin and does not change Windows Firewall, Komga or router settings. Windows Firewall may still block inbound LAN access until the owner approves a Private-profile rule scoped to the iPad; never add a Public-profile, UPnP, port-forwarding or broad rule. Live IP, firewall and iPad tests remain unverified.

## 5. Safety and acceptance limits

- [ ] Keep access private: trusted home LAN only. No public DNS, router port forwarding, UPnP, public tunnels, Tailscale Funnel, guest network or shared admin/database/diagnostics/qBittorrent/Prowlarr/bot ports. Never expose Jellyfin or Komga directly to the internet.
- [ ] `Device Setup.cmd` only performs bounded read-only probes and opens the target you explicitly choose; it changes no firewall, service or router setting and prints no credentials. It does not replace owner approval or the denial/device checks below.
- [ ] Jellyfin remains configured with remote access, IPv6, UPnP and auto-discovery off; keep admin users local. Komga must remain claimed and privately bound; the readiness script checks configuration only and does not prove reachability, firewall rules or live network exposure.
- [ ] Denial check: confirm a wrong password or unapproved client cannot reach either server, and both devices lose access when off the trusted LAN.
- [ ] Preserve existing media and Plex. Do not delete or convert files, change service configuration or leave firewall/router changes behind without owner approval. Stop and revert any network change that exposes a service more broadly than intended.
- [ ] Acceptance record: note only PC hostname/session, `<PC-LAN-IP>` refreshed, which account type and device were used, visible result, and any error text with secrets removed. Do not mark M11 (Tachimanga), M14 (Infuse) or M18 (LAN path) complete until the physical devices actually pass.

## 6. Quick troubleshooting

| Symptom | Check |
| --- | --- |
| Device Setup shows `Not reachable` | Start PC services with `Media Manager.cmd` or `./scripts/start.ps1 -Build`, confirm ExtHDD and worker health with `./mm.ps1 diag health`, then choose `[R]` in `Device Setup.cmd`. Local availability does not prove private LAN binding, firewall or device access. |
| Device cannot connect | Same trusted LAN/VLAN, client isolation off, current `<PC-LAN-IP>`, correct port, listener on private address (not only `127.0.0.1`), firewall scoped to Private profile and that device only. |
| Telegram says `BOT_ACTIVE` | Another `Telegram.cmd`/listener is open; close extra windows. |
| Telegram pairing expired/fails | Reopen `Telegram.cmd` for a fresh code; check token and connection; use a new bot if it has a webhook; confirm the private chat sent the exact `/pair` line from the human account. |
| Telegram config error | Remove conflicting manual `TELEGRAM_TOKEN`/`TELEGRAM_USERS` settings; use either the paired `.runtime/telegram.env` or one manual source, never both. |
| Infuse or Tachimanga login fails | Use the dedicated non-admin viewer account and exact `http://<PC-LAN-IP>:<port>` URL (`18096` Jellyfin, `25601` Komga). |
| Komga LAN Relay.cmd exits at once | Confirm the PC owns `192.168.1.108`, port `25601` is not already bound on that address by another listener, Komga is loopback-only on `127.0.0.1:25601`, and `scripts/start.ps1 -Build` / `scripts/bootstrap.ps1` provided the bundled tools; read the printed error without sharing secrets. If `scripts/start.ps1` or `scripts/setup-komga.ps1` reports `Unexpected server`/non-loopback while the relay is open, confirm the fixed-listener owner is the bundled `.tools\node-v24.24.0-win-x64\node.exe` running `scripts\komga-relay.mjs`; any other owner is intentionally rejected and preserved. |
| iPad still cannot reach relay | Relay window open, iPad on IPv4 `192.168.1.0/24`, `http://192.168.1.108:25601`, owner-approved Private-profile firewall rule scoped to that iPad, and non-admin viewer credentials. Stop the relay with Ctrl+C when done. |
| Empty library or stale item | PC awake, ExtHDD connected, `./mm.ps1 diag health` on PC, worker running and publication finished; do not run destructive scans/conversions from a device. |
| Service stops or errors | Stop the test, keep credentials private, inspect local diagnostics/logs on the PC only; never post `.env`, tokens or private logs in chat. |
