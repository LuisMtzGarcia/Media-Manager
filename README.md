<div align="center">

<img src="docs/images/after-hours/store-banner.jpg" alt="After Hours store interior banner" width="100%">

# Media Manager

**Local-first media acquisition, library management and interactive studies for Windows.**

</div>

Media Manager accepts requests from local chat or Telegram, searches configured providers, verifies and organizes downloads, and delivers finished comics, manga, anime, movies and TV to Komga and Jellyfin. Existing media and Plex libraries are never modified.

## Features

- **Request intake:** local interactive chat, loopback web chat, Telegram and a CLI.
- **Discovery:** GetComics, Nyaa, Prowlarr and related providers with daily request limits.
- **Verified acquisition:** archive safety checks, content checks, one-copy imports and replacement copies when a chosen download fails.
- **Library delivery:** organized files on a verified external drive, with one stored copy and Komga/Jellyfin availability checks.
- **Request messages:** started, ready and setback notices, plus review questions when the work itself is unclear.
- **Operations:** diagnostics, structured logs, backups with restore verification and optional service recovery.

## Architecture

- `apps/manager` — NestJS HTTP API, queue worker, command-line entry points, web chat and read-only MCP server.
- `packages/core` — domain logic for catalog, requests, discovery, intake, archive verification, storage, messaging and library sync.
- PostgreSQL — durable catalog, requests, assets and settings.
- Redis/BullMQ — disposable delivery and search jobs.
- `web/` and `guide/` — optional offline visual studies and field-guide content.
- External services — Komga, Jellyfin, Prowlarr, FlareSolverr and a dedicated qBittorrent profile when configured.

## Quick Start

For an existing installation on this PC, connect the external drive and run:

```powershell
./scripts/start.ps1
./mm.ps1
```

You can also double-click `Media Manager.cmd`.

For a fresh machine, follow the full preparation steps in [Operations](docs/OPERATIONS.md#fresh-installation). In short:

1. Install dependencies with `pnpm install --frozen-lockfile --ignore-scripts`.
2. Configure the private `.env` file and connect the enrolled external drive.
3. Start the local services and build with `./scripts/start.ps1 -Build`.
4. Open Media Manager with `./mm.ps1`.

## After Hours

After Hours is the offline visual side of Media Manager: a rainy late-1990s media store, a material and lighting field guide, a first-person movement lab and an eight-part **Studies** hub. Every experience is a mock: the studies and launchers never read, play, transfer or modify your live library, and they contain no generated cover art for the live collection.

> The banners below are **AI-generated concept artwork** created locally with FLUX.2 [klein]; they are not captures of the built Store, Guide or Motion pages. The Studies screenshots are real captures from the running After Hours app.

### Launchers and access

| Entry | What it opens | Requirements |
| --- | --- | --- |
| `After Hours Store.cmd` | Walkable two-department After Hours preview with the rainy street, soundtrack, spinner and close inspection | External drive connected |
| `After Hours Guide.cmd` | Offline art-direction field guide and live lighting comparisons | External drive connected |
| `After Hours Motion.cmd` | Standalone movement and camera calibration course | External drive connected |
| `http://127.0.0.1:4173` (run `pnpm studies:build` once, then `pnpm studies`) | Eight-part Studies hub: 2D browsing, 3D store scenes and simulated systems | Local build only; no drive needed |

### The Studies hub

The hub opens on the **Poster reel** and keeps a persistent header with the After Hours mark, the `Studies` menu (showing `01 / 08` on wider screens), a `♡ Saved` counter and a responsive layout. The Poster reel takes a glow colour from each film palette; other studies use fixed palettes. Arrow-key and horizontal drag navigation apply to the 2D browsing studies, and each study sits behind the Studies menu and its dialog.

| # | Study | Type | What is inside |
| --- | --- | --- | --- |
| 01 | **Poster reel** | 2D | Five visible cards from an eight-film fictional catalogue in a curved carousel. Use the arrow buttons, keyboard arrows or a horizontal drag; the centre card and metadata change with a colour glow sampled from the film palette. `View title` opens the close-view card. |
| 02 | **The monthly edit** | 2D | A magazine-style feature spread with cover art, genre label, title, blurb and next/previous browsing. |
| 03 | **Back-issue wall** | 2D | A collector's wall of eight comic-style covers on a shelf, each with a price box and barcode; clicking a cover opens the same close view. |
| 04 | **Long box** | 2D | A numbered collector's box with sleeves for the eight films, a range slider, arrow controls and a front `AFTER HOURS 001–008` divider. Sleeves stack behind the selected sleeve, and opening the selected sleeve shows its close view. |
| 05 | **Walk the store** | 3D | First-person mock store with warm ceiling strips, backlit wall sign, side/back shelves, low display tables, browsing bins and a wooden floor. Walk with `WASD` or the on-screen arrow pad, drag to look, choose `Reset`, and tap a cover to open its detail view. |
| 06 | **After closing** | 3D | The same store with preset camera moves: `New arrivals`, `Long boxes` and `Wall`. Click a cover to inspect it. |
| 07 | **On the shelf** | 3D | An oversized collectible on a lit pedestal above the store. Drag to rotate and tilt it, use the previous/next buttons to change title, or tap its label to open the featured title. Reduced-motion preferences are respected. |
| 08 | **Server room** | Data | Four simulated racks — `Storage`, `Services`, `Queue` and `Failures` — with status lights. Selecting a rack reveals a short simulated readout, clearly labelled as mock data. |

#### Close view and saved titles

The title-browsing studies can open the same **close view** for a title: a cover image, year, genre, short blurb, a `Save`/`Saved` toggle and a close button. Saved titles persist locally in the browser through `localStorage` and can be reopened from the `♡` counter in the header. The saved list is shared across the Studies hub only; it is not your Media Manager library.

### Gallery: real Studies captures

| Poster reel | Title close view |
| --- | --- |
| ![Poster reel carousel](docs/images/after-hours/poster-reel.png) | ![Title close view](docs/images/after-hours/title-detail.png) |
| **Back-issue wall** | **Long box** |
| ![Back-issue wall](docs/images/after-hours/back-issue-wall.png) | ![Long box](docs/images/after-hours/long-box.png) |
| **Walk the store** | **After closing** |
| ![Walk the store](docs/images/after-hours/walk-the-store.png) | ![After closing](docs/images/after-hours/after-closing.png) |
| **On the shelf** | **Server room** |
| ![On the shelf](docs/images/after-hours/on-the-shelf.png) | ![Server room](docs/images/after-hours/server-room.png) |

### After Hours Store

![After Hours Store AI-generated concept banner](docs/images/after-hours/store-banner.jpg)

The After Hours Store is a walkable **two-department preview** of an evening scene on a rainy late-1990s commercial street. It has **Video** and **Comics/Manga** departments with real shelf density, practical lights, a front window onto the street and a counter radio. Launch it from `After Hours Store.cmd` with the external drive connected.

#### Walking and layout

- Walk forward from the entrance to the endcap posters and turn right before the video aisle to reach **Comics**. Manga sits on the oak shelves to the right.
- On desktop, click inside the view to capture the mouse. Use `WASD` to move, hold `Shift` for a faster walk, `C` for Controls and `R` to return to the entrance.
- If pointer capture is unavailable, drag to look. `Escape` releases capture or closes the open dialog.
- On a touch screen, one thumb walks and the other looks. Tap a cover on the look side, drag to rotate it, and swap hands from Controls if you prefer.
- The street stays visible through the front windows. Press `V` or choose **Face the windows** to look out; `A` and `D` move sideways. Reduced-motion mode freezes the rain and removes the moving cab.

#### Close view: inspecting a display copy

- Approach a cover until the centre dot becomes a **gold ring**, then click or press `E` to open the close view.
- While inspecting, mouse capture stays active: move the mouse to rotate the item, press `F` to flip it, `Q` for the spine and `Z` to zoom in or fit. Press `E` again to return to the shelf and resume walking.
- On touch screens, tap a cover on the look side, drag to rotate and use the on-screen tools if capture is unavailable.
- Copies are display-only; inspecting them never starts a download or changes your live media.

#### The rotating Staff Picks spinner

- Face the **Staff Picks** spinner from a few steps away. Turn one column at a time with `Q`/`F`, the mouse wheel or the two on-screen buttons.
- The base and header remain still while the pockets rotate. Aim between the wires to pick up a comic and open its close view.
- The sample repeats cover facings so you can judge shelf density; the covers are not additional releases.

#### Sound and controls

- Sound begins after your first interaction. Near the front windows you hear rain and passing traffic; inside you hear ventilation and footsteps that change between carpet and tile.
- `M` or the speaker button toggles sound. Controls has a **Store volume** slider and a separate **Counter radio** switch; the radio is on by default and plays an original locally synthesized electric-piano loop.
- In the baked-lighting build, press `L` or use the lighting button to switch between **Baked** and **Original** lighting for comparison.
- The same Controls dialog includes the shared motion tuning fields: mouse and touch sensitivity, look smoothing, horizontal view, stick radius, inverted vertical look, left/right thumb swap and `Defaults`. The settings persist locally.
- All sound is synthesized in the browser. No microphone, external stream, or library media is played.
- The sample uses 36 published display images, repeated only to evaluate shelf density. It has no access to your live library, requests, playback or transfers.

### After Hours Guide

![After Hours Guide AI-generated concept banner](docs/images/after-hours/guide-banner.jpg)

The **After Hours Guide** is an offline art-direction field guide opened from `After Hours Guide.cmd`. It keeps the earlier research and art reviews in one place:

- **Finishes → Live 3D:** compare ten Blender material samples under adjustable lighting.
- **Original concepts:** review the three AI-generated room concept studies (Video, Comics and Staff).
- **Archival plates:** inspect 48 reference plates.
- **Packaging, foil and floor-plan controls:** test store graphics, metallic finishes and layout choices in the guide.
- Copy any review notes before closing. The guide is separate from the walkable store and from live library operations.

### After Hours Motion

![After Hours Motion AI-generated concept banner](docs/images/after-hours/motion-banner.jpg)

The **After Hours Motion** test is a standalone, offline first-person course opened from `After Hours Motion.cmd`. It isolates movement and camera feel from the store scene:

- **Space:** a one-metre grid, blue and yellow measurement blocks, white target rings, adjustable field of view and sensitivity, and a clear readout line.
- **Movement:** `WASD` to walk, `Shift` for a faster pace, mouse or drag to look, `R` or `Reset` to return to the start, `Escape` to release the mouse and `C` for Controls.
- **Pause and inspect:** aim at a white ring and press `E` or click to pause on a target card. Closing the card keeps the same eye position and heading; click the view again to recapture the mouse and resume.
- **Tuning:** sliders for sensitivity, horizontal field of view, smoothing and stick radius, plus inverted vertical look, left/right thumb swap and a reset-to-defaults button.

The motion course is separate from the store design and has no connection to your library.

## Common Commands

```powershell
./mm.ps1                         # local interactive chat
./mm.ps1 help                    # command reference
./mm.ps1 library                 # installed media
./mm.ps1 pending                 # work awaiting review or held
./mm.ps1 diag health             # service and queue health
./mm.ps1 diag summary            # diagnostics summary
./mm.ps1 say status              # request status
```

Inside chat, use `/lookup manga One Piece`, `/lookup anime Frieren` or `/lookup movie Big Buck Bunny` to find a title before requesting it. Use `/searches`, `/results`, `/why`, `/cancel` and `/retry` to inspect and manage requests.

## Safety and Configuration

- Keep `.env`, `.runtime/`, downloaded media and private logs out of Git.
- Media is written only after the external drive and library locations are verified.
- Never format or delete user data. Plex and unrelated services are left untouched.
- Provider limits, approvals and source permissions are enforced; do not bypass them.
- Create and verify backups with:

```powershell
./scripts/backup.ps1 -Action Backup
./scripts/backup.ps1 -Action VerifyRestore -ManifestPath "<manifest-path>"
```

- Local services listen on loopback only unless a feature is explicitly configured for private network access.

## Development

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm check          # TypeScript type checking
pnpm build          # compile manager and packages
pnpm test           # unit and integration tests
pnpm lint           # Biome lint
pnpm integration    # opt-in live integration tests (requires .env and network)
```

## Project Layout

- `apps/manager/` — API, worker, CLI, web chat and MCP entry points.
- `packages/core/` — core domain logic.
- `migrations/` — versioned PostgreSQL migrations.
- `scripts/` — setup, service, backup, deployment and diagnostics scripts.
- `tests/` — unit, isolated and live tests.
- `docs/` — operating, acquisition, testing and recovery documentation.
- `docs/images/after-hours/` — After Hours screenshots and generated banners.
- `web/`, `guide/` — After Hours studies, store build scripts, motion course and field-guide material.

## Documentation

- [Acquisition guide](docs/ACQUISITION.md)
- [Operations guide](docs/OPERATIONS.md)
- [Service recovery](docs/SERVICE-RECOVERY.md)
- [Testing](docs/TESTING.md)
- [Status and recovery notes](docs/RESUME.md)
- [Known blockers](docs/BLOCKERS.md)
- [Private networking](docs/NETWORK.md)
- [After Hours atmosphere notes](docs/ATMOSPHERE.md)
- [After Hours retail study](docs/RETAIL.md)

## Status

Personal local-first project under active development; interfaces and behavior may change. Not affiliated with Komga, Jellyfin, Plex or any content provider.
