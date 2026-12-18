# Media Manager

A private Windows media workflow with local chat, explicit confirmation, a PostgreSQL catalog, a BullMQ worker and two dedicated media servers. The visual studies use mock data and have no access to the catalog.

## After Hours • playable store

Connect ExtHDD and open **After Hours Store.cmd**. Walk forward to the endcap posters and turn right before entering the video aisle to reach Comics. Walk between the long boxes and the spinner for the new issue wall. Manga is on the oak shelves to the right.

To see the rainy street, walk a few steps forward, press V or choose **Face the windows** in Controls, then move sideways with A and D. R returns you to the entrance. The outside is scenery. Enabling reduced motion in the operating system freezes the rain and removes the moving cab.

Sound starts on interaction. Listen for the rain near the windows, passing tires, ventilation and footsteps on carpet and tile. M or the speaker button toggles sound. Controls has a volume slider and a separate switch for the counter radio, which starts on. The browser synthesizes all sounds locally, including the original electric piano loop. No library media is played.

Click to capture the mouse. Use WASD to move, Shift for a faster walk, C for controls and R to return to the entrance. Approach a cover until the dot becomes a gold ring, then click or press E. Mouse capture stays active during inspection. Move the mouse to rotate the item, press F to flip, Q for the spine or Z to zoom. Press E again to return to the shelf and resume looking around. Escape releases capture or closes the dialog, depending on the browser. If capture is unavailable, drag to rotate and use the buttons. On touch screens, one thumb walks and the other looks. Tap a cover on the look side, then drag to rotate. The Controls dialog can swap hands.

Face the **Staff Picks** spinner from a few steps away. Turn the rack one column with Q or F, the mouse wheel, or the two on-screen buttons. Aim between the wires to pick up a comic. The base and header stay still while the pockets rotate.

This offline two-department sample uses 36 published display images. Repeated copies are for evaluating the density of the shelves. The sample has no access to your live media or requests. It contains no generated cover art. The older art guide is preserved separately and includes the original preproduction concept images.

## After Hours art review

Double-click **After Hours Guide.cmd** with ExtHDD connected to open the offline field guide. Open **Finishes → Live 3D** to compare ten Blender samples under adjustable light. Compare the three original concepts, inspect the 48 archival plates and try the packaging, foil and floor-plan controls. Copy any notes before closing. This is the first art-direction review. The earlier interactive studies are still separate.

Try **After Hours Motion.cmd** separately for an offline movement test. Click inside the course and use WASD to walk, Shift to move faster, E to inspect a ring, C for controls, R to reset and Escape to release the mouse. Adjust sensitivity, horizontal field of view and smoothing in Controls. The test space uses plain geometry to isolate camera feel. It has no connection to the library.

## Try it now

Double-click **Media Manager.cmd** in this folder or run `./mm.ps1` in PowerShell 7. If the PC has restarted, connect ExtHDD and run `./scripts/start.ps1` first. Nothing starts automatically at Windows sign-in.

The [guide for manga, anime and movies](docs/ACQUISITION.md#try-the-running-libraries) walks through a fresh episode request, approving a release and supplying your own files. To find a title, enter `/lookup manga One Piece`, `/lookup anime Frieren` or `/lookup movie Big Buck Bunny`. Confirm only the intended title, year and units.

For a quick chat demo, enter these messages one at a time.

```text
What is downloading?
Download Superior Spidermna
cancel
Download Harbor Lights episode 2
yes
```

The misspelling should produce three runs. The episode request creates a six-second original audio/video test pattern with English and Spanish captions. The worker will notify the open chat when Jellyfin discovers the file. Use `/exit` to leave chat. To try a series continuation, select Signal Harbor again, confirm, then ask for the rest. Reconfirm the proposed units. Confirmation of the sample is idempotent.

| Open on this PC | What to expect |
| --- | --- |
| [After Hours](http://127.0.0.1:4173) | Eight mock studies under the Studies menu. Swipe the reel or try [the 3D store](http://127.0.0.1:4173/#walk). |
| [Komga](http://127.0.0.1:25601) | Sign in as `manager@localhost.invalid` with KOMGA_PASSWORD from the local ignored .env. Comics and Manga libraries contain generated examples. |
| [Jellyfin](http://127.0.0.1:18096) | Sign in as `manager` with JELLY_PASSWORD from .env. Look under TV Shows for Harbor Lights. |
| Local diagnostics | Run `./mm.ps1 diag summary` or `./mm.ps1 diag failures`. HTTP requires a bearer token. |

Keep .env private. Never paste the file into chat. These are development services. Access from another device requires separate private networking and non-admin accounts.

## Search for a release

Open **Media Manager.cmd** and enter `Download Superior Spider-Man 2013 issue 1` or `/lookup anilist Frieren`. Confirm the intended choice, then use `/searches`, `/results ID` and `/why ID KEY`. Ordinary requests start in discovery mode. Use `/cancel ID` to stop a test. Read the [acquisition guide](docs/ACQUISITION.md) for the five workflows, permission checks and how to enable an approved transfer. The xkcd example below works without a source manifest.

## Connect Telegram and try a real download

1. In [@BotFather](https://t.me/BotFather) send `/newbot`. Choose a display name and a unique username ending in `bot`. Use a new dedicated bot. See [Telegram's guide](https://core.telegram.org/bots/features#creating-a-new-bot).
2. Double-click **Telegram.cmd** on the PC. Enter the token only at the masked prompt. Open the bot username shown by the launcher and tap Start. In that private chat send the exact `/pair ...` line from the PC within five minutes. Keep the token out of messages and screenshots.
3. Wait for the PC to display Connected. Keep the window open. Send `/help` and then `Download xkcd` to your bot. Check that it offers issues 1–3 and reply `yes`. Use `/status` or wait for the availability notice, then open Comics in [Komga](http://127.0.0.1:25601) on this PC. The bot downloads onto the PC. It does not stream or send files to your phone.
4. For a video test send `Download Harbor Lights episode 2` and confirm the generated sample. Telegram's request list is separate from local chat. Both see the same installed files.

After a reboot run scripts/start.ps1 then reopen Telegram.cmd. Only one listener can run. No inbound ports are required. The launcher saves the token and the authorized account in plaintext in the private, Git-ignored .runtime/telegram.env. Keep this file private. See [operations](docs/OPERATIONS.md#telegram) for recovery.

## Useful commands

```powershell
./mm.ps1 help
./mm.ps1 library
./mm.ps1 pending
./mm.ps1 say 'Download Signal Harbor'
./mm.ps1 say yes
./mm.ps1 diag trace 0cbf038c-3246-4e32-84c6-aff43f22cce3
./mm.ps1 suggest 'Superior Spidermna'
./mm.ps1 lookup mangabaka 'One Piece'
```

The trace UUID is from this host's verified manga run. Use the UUID returned by a new request for another trace. Metadata lookup enables a title search. Generated fixtures and the four-issue noncommercial [xkcd sampler](https://xkcd.com/license.html) have built-in sources. Other requests wait for a permitted file or an explicitly approved transfer. The [operations guide](docs/OPERATIONS.md) explains importing an owned CBZ or MKV, adding verified subtitles, polling Telegram and configuring providers.

## Project guide

- [Status and owner actions](docs/REPORT.md), [recovery](docs/RESUME.md), [testing](docs/TESTING.md) and [remaining work](docs/BLOCKERS.md)
- [Requirements](docs/REQUIREMENTS.md), [acceptance criteria](docs/MILESTONES.md), [progress](docs/PROGRESS.md) and [decisions](docs/DECISIONS.md)
- [Private networking](docs/NETWORK.md) and [collector shop study](docs/RETAIL.md)

No Git remote was used. Plex and existing media were left alone.
