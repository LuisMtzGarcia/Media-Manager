# Private phone chat page

Media Manager can run a small private chat page on this PC. It listens only on
loopback (`127.0.0.1:3220` by default), is published only through Tailscale
Serve with HTTPS, and is off by default. Telegram is unchanged and keeps
working. Never use Tailscale Funnel and never bind the page to a LAN or public
address; the server refuses to start on a non-loopback address.

## 1. Tailscale on the PC and iPhone

1. Install Tailscale on the PC and sign in to your tailnet.
2. Install Tailscale from the App Store on the iPhone and sign in to the same
   tailnet. Confirm both devices show up with `tailscale status` on the PC.
3. Note the PC's Tailscale name or address from `tailscale status` (for example
   `pc.tailnet.ts.net`). The phone reaches the page only while Tailscale is on.

## 2. Start the page and publish it

Set the explicit public origin in `.env` (or the environment) before starting.
The server refuses to start without it and rejects foreign `Host` values.
Loopback origins (`http://127.0.0.1:3220`, `http://localhost:3220`) remain
allowed for local use only.

```dotenv
WEB_CHAT_ORIGIN=https://<pc-tailnet-name>
```

From PowerShell 7 in the Media Manager checkout (or deployed snapshot):

```powershell
.\mm.ps1 migrate
.\mm.ps1 web-chat start
```

Leave that window open, or run it as the optional supervised service described
below. In a second PowerShell 7 window, publish the loopback port with HTTPS:

```powershell
tailscale serve --bg 3220
tailscale serve status
```

Open `https://<pc-tailnet-name>/` on the iPhone. Do not use `tailscale funnel`.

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

Stop the `web-chat start` window (Ctrl+C), or stop the supervised service, then
remove the Tailscale Serve mapping:

```powershell
tailscale serve --https=443 off
# or remove every Serve mapping on this PC:
tailscale serve reset
```

Revoke devices with `.\mm.ps1 web-chat revoke --all` if you are retiring the
page. The additive migration `0128_web_chat.sql` can stay in place; older
snapshots keep working. VAPID keys live in `.runtime/web-push.json` (never in
Git); delete that file only if you intend to invalidate all push subscriptions.

## Optional service supervision

The page is not started by `scripts/start.ps1` and is off by default. This
branch does not modify `scripts/service-supervisor.ps1` (owned by another
workstream), so supervision currently manages only the API and worker. To run
the page continuously today, keep `.\mm.ps1 web-chat start` open in its own
window or start it from a separate user task. If the supervisor owner adds an
optional web-chat service later, it should be gated behind an explicit opt-in
flag and use the same loopback-only `web-chat` command and `/healthz` probe;
without that flag supervision must remain unchanged.
