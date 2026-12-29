# Private phone chat page

Media Manager can run a small private chat page on this PC. It listens only on
loopback (`127.0.0.1:3220` by default), is published only through Tailscale
Serve with HTTPS, and is off by default until `WEB_CHAT_ORIGIN` is set. Telegram
is unchanged and keeps working. Never use Tailscale Funnel and never bind the
page to a LAN or public address; the server refuses to start on a non-loopback
address. The page's address is `https://desktop.tail98308c.ts.net`.

## 1. Tailscale on the PC and iPhone

1. Install Tailscale on the PC and sign in to your tailnet.
2. Install Tailscale from the App Store on the iPhone and sign in to the same
   tailnet. Confirm both devices show up with `tailscale status` on the PC.
3. The PC's Tailscale name is `desktop.tail98308c.ts.net`. The phone reaches the
   page only while Tailscale is on.

## 2. Configure the page and publish it once

Set the explicit public origin in `.env` (or the environment) before starting.
The server refuses to start without it and rejects foreign `Host` values.
Loopback origins (`http://127.0.0.1:3220`, `http://localhost:3220`) remain
allowed for local use only.

```dotenv
WEB_CHAT_ORIGIN=https://desktop.tail98308c.ts.net
```

When `WEB_CHAT_ORIGIN` is set, `scripts/start.ps1`, sign-in unattended startup
and the periodic supervisor start the web chat process together with the API
and worker: detached and hidden, loopback-only on `127.0.0.1:3220`,
health-checked at `http://127.0.0.1:3220/healthz`, with
`.runtime\web-chat.pid` (PID plus start time) and `.runtime\web-chat.log`. An
already healthy process is adopted. If the page is not configured, or if it
fails to start (for example port 3220 belongs to another program), the rest of
the app still starts and reports why the page was skipped; a foreign listener is
preserved, never killed. No manual `web-chat start` window is needed.

Run the migration once, then make the one-time Tailscale Serve mapping. This
publishes HTTPS port **443** to loopback port **3220**:

```powershell
.\mm.ps1 migrate
tailscale serve --bg 3220
tailscale serve status
```

`tailscale serve --bg 3220` is a one-time step per PC/tailnet login. Never use
`tailscale funnel`, and never run `tailscale serve reset`: another project owns
Tailscale ports 8080 and 8090 through 8099 on this PC. If you need to check the
mapping, `tailscale serve status` is read-only.

Open `https://desktop.tail98308c.ts.net/` on the iPhone.

## 3. Pair the iPhone

On the PC, create a one-time code (shown only on the PC, expires in 10 minutes):

```powershell
.\mm.ps1 web-chat pair
```

Codes are 16 characters from a 32-symbol alphabet: `32^16 = 2^80 ≈ 1.2 × 10^24`.
Even 1,000 guesses per second for the 10-minute lifetime is 600,000 guesses,
a success chance of about `5 × 10^-19`. Wrong guesses do not burn other active
codes, and rate limiting is per caller without trusting forwarded headers; a
valid code still pairs while another caller is limited.

On the iPhone page, enter the code and a device name, then tap **Pair device**.
The session cookie is HttpOnly, Secure, SameSite=Strict, stored hashed in
PostgreSQL, and expires after 30 days. Tailscale identity headers are not used
as sign-in and cannot bypass pairing.

## 4. Add to Home Screen and enable notifications

1. In iPhone Safari, tap **Share** → **Add to Home Screen** → **Add**.
2. Open **Media Manager** from the Home Screen icon (iOS 16.4 or later is
   required for Home Screen web push).
3. Tap **Enable notifications** and allow notifications.
4. Notifications are generic by default ("Media Manager has an update") because
   push passes through Apple. Turn on **Show titles in notifications** only if
   you accept that. Push notifications never contain approval links that act
   without a signed-in page. Push endpoints are restricted to Apple
   `https://web.push.apple.com/...` on the default HTTPS port, with no
   credentials, IP literals or redirects, and are revalidated before every send.

## 5. Check and revoke a lost phone

```powershell
.\mm.ps1 web-chat status
.\mm.ps1 web-chat devices
.\mm.ps1 web-chat revoke <device-id>
.\mm.ps1 web-chat revoke --all
```

Revoking a device takes effect immediately, including from the CLI in a
separate process: all of its open live streams are closed, its push subscription
is removed, and further live or push delivery is blocked. Revoke-all and session
expiry also remove push subscriptions. The phone must pair again with a new
code. `status` shows active sessions, push subscriptions and pending delivery
counts without printing secrets or codes. No web rows are created until a device
has been paired; nothing is owed before the first pairing, so pre-pairing web
alerts are discarded rather than marked sent. Completion messages are not saved
up while no device is paired. Retention keeps the newest 200
delivered messages, never drops pending rows, open choices or open requests, and
bounds the rest by age (30 days). Revoked or expired sessions are pruned after
one day. If the database is unreachable, live streams fail closed and the
server reconnects its listener with bounded backoff.

## 6. Turn it off

1. Remove (or comment out) `WEB_CHAT_ORIGIN` in the shared `.env` (and remove
   it from the environment if it was set there).
2. Restart the app through its normal path: run `scripts/start.ps1` (or sign
   in again / restart the unattended task), or run the supervisor's `-Run`.
   With `WEB_CHAT_ORIGIN` unset, `start.ps1` and supervisor `-Run` stop a
   web-chat process only when it is verified as ours by executable path,
   exact launch arguments, PID file and recorded start time; they remove its
   PID file. Anything else listening on port 3220 is preserved, never killed.
   If the PID file or start time does not match, the process is preserved and
   the output says so. `-CheckStart` reports a web-chat process that is still
   running while `WEB_CHAT_ORIGIN` is unset instead of claiming it is skipped.
3. Confirm the page is off (port 3220 should have no listener from our
   process; `/healthz` should not answer from our web chat):

   ```powershell
   .\scripts\service-supervisor.ps1 -CheckStart -DeploymentRoot $PWD
   curl.exe -s http://127.0.0.1:3220/healthz
   ```

   `-CheckStart` should show `service:web-chat: OK` with the not-configured
   message (or `FAILED` if our process still runs); the curl command should
   fail when nothing is listening. A foreign program on 3220 is left alone.
4. Remove only this page's Tailscale Serve mapping with the HTTPS-port-specific
   command:

   ```powershell
   tailscale serve --https=443 off
   ```

   Never run `tailscale serve reset`; another project owns Tailscale ports 8080
   and 8090 through 8099. Never use `tailscale funnel`.
5. Revoke devices with `.\mm.ps1 web-chat revoke --all` if you are retiring the
   page. The additive migration `0128_web_chat.sql` can stay in place; older
   snapshots keep working. VAPID keys live in `.runtime/web-push.json` (never
   in Git); delete that file only if you intend to invalidate all push
   subscriptions.

## Service supervision and rollback

`scripts/start.ps1`, unattended sign-in startup and
`scripts/service-supervisor.ps1` manage web chat like the API and worker only
when `WEB_CHAT_ORIGIN` is configured and the pinned snapshot includes the web
chat server. The supervisor keeps per-service cooldown and probation for
web-chat; a crash loop backs off without blocking or restarting the API and
worker. `-StopManaged` and `-Transition` include the verified web-chat process,
`-CheckStart` reports its port and health (or that it is not configured or not
supported by the snapshot), and `-PinDeployment` pins the compiled
`dist/apps/manager/web-chat-server.js` with the rest of the snapshot. Rolling
back to an older snapshot without web chat stops the new snapshot's web-chat
process and skips starting web chat from the old snapshot even if
`WEB_CHAT_ORIGIN` remains in the shared `.env`.
