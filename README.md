<div align="center">

<img src="docs/images/after-hours/store-entrance.png" alt="After Hours Store entrance with New Arrivals shelves, genre aisles, and the Comics department on the right" width="100%">

<h1>Media Manager</h1>

<p><strong>Local-first media acquisition, library management, and After Hours visual studies for Windows.</strong></p>

</div>

Media Manager is a private Windows workflow for requesting, discovering, verifying, organizing, and delivering comics, manga, anime, movies, and TV to Komga and Jellyfin. Requests arrive through local chat, loopback web chat, Telegram, or the CLI; PostgreSQL owns the catalog and request state, and a BullMQ worker handles delivery and search jobs. Existing library files and Plex are never modified.

Every screenshot in this README is a **real capture from the running After Hours apps**. The three concept tabs inside the field guide are explicitly labeled AI-generated studies; the Store, Guide, Motion, and Studies UIs themselves are offline mock experiences.

## What it does

- **Request intake:** local interactive chat, loopback web chat, Telegram pairing, and a command-line interface, with review controls for approval, trust, rejection, retry, cancellation, and unacquiring.
- **Discovery:** GetComics, Nyaa, Prowlarr, Archive, and web search with per-request daily budgets and shared provider limits.
- **Verified acquisition:** archive safety checks, content verification, one-copy atomic imports, and replacement candidates when a chosen download fails.
- **Library delivery:** organized files on a verified external drive with one stored copy, Komga and Jellyfin availability checks, and annual reading-order support.
- **Request messages:** started, ready, and setback notices, plus review questions when a request is ambiguous.
- **Operations:** diagnostics, structured logs, backups with restore verification, optional service recovery, and loopback-only defaults.
- **After Hours:** an offline 1990s media store, an art-direction field guide, a first-person movement lab, and an eight-part Studies hub.

### Architecture

- `apps/manager` — NestJS HTTP API, queue worker, command-line entry points, web chat, and read-only MCP server.
- `packages/core` — domain logic for catalog, requests, discovery, intake, archive verification, storage, messaging, and library sync.
- **PostgreSQL** — durable catalog, requests, assets, and settings.
- **Redis/BullMQ** — disposable delivery and search jobs.
- `web/` and `guide/` — After Hours studies, store build scripts, motion course, and field-guide content.
- **External services** — Komga, Jellyfin, Prowlarr, FlareSolverr, and a dedicated qBittorrent profile when configured.

## Quick start

For an existing installation on this PC, connect the external drive and run:

```powershell
./scripts/start.ps1
./mm.ps1
```

You can also double-click **Media Manager.cmd**.

For a fresh machine, follow the full preparation steps in [Operations](docs/OPERATIONS.md#fresh-installation). In short:

1. Install dependencies with `pnpm install --frozen-lockfile --ignore-scripts`.
2. Configure the private `.env` file and connect the enrolled external drive.
3. Start the local services and build with `./scripts/start.ps1 -Build`.
4. Open Media Manager with `./mm.ps1`.

### Common commands

```powershell
./mm.ps1                         # local interactive chat
./mm.ps1 help                    # command reference
./mm.ps1 library                 # installed media
./mm.ps1 pending                 # work awaiting review or held
./mm.ps1 diag health             # service and queue health
./mm.ps1 diag summary            # diagnostics summary
./mm.ps1 say status              # request status
```

Inside chat, use `/lookup manga One Piece`, `/lookup anime Frieren`, or `/lookup movie Big Buck Bunny` to find a title before requesting it. Use `/searches`, `/results`, `/why`, `/cancel`, `/retry`, and `/unacquire` to inspect and manage requests.

## After Hours

After Hours is the offline visual side of Media Manager: a rainy late-1990s media store, a material and lighting field guide, a first-person movement lab, and an eight-part **Studies** hub. Every experience is a mock — the launchers and studies never read, play, transfer, or modify your live library, requests, or media, and they contain no generated cover art for your collection.

### Launchers and access

| Entry | What it opens | Requirements |
| --- | --- | --- |
| `After Hours Store.cmd` | Walkable two-department store with the rainy street, synthesized soundtrack, Staff Picks spinner, and close inspection | External drive connected |
| `After Hours Guide.cmd` | Offline art-direction field guide with live lighting comparisons, archive plates, packaging studies, and floor-plan controls | External drive connected |
| `After Hours Motion.cmd` | Standalone movement and camera calibration course | External drive connected |
| `http://127.0.0.1:4173` (run `pnpm studies:build` once, then `pnpm studies`) | Eight-part Studies hub: 2D browsing, 3D scenes, and simulated systems | Local build only; no drive needed |

### After Hours Store

The hero image above is the Store entrance. Launch the full walkable scene with `After Hours Store.cmd` (external drive connected). It is a two-department preview of an evening on a rainy late-1990s commercial street, with **Video** and **Comics/Manga** departments, practical lights, a counter radio, a front window onto the street, and 36 published display images repeated only to evaluate shelf density.

| Video aisle | Rainy street through the front windows |
| --- | --- |
| ![Video aisle with genre signs and New Arrivals wall](docs/images/after-hours/store-video-aisle.png) | ![Rainy street seen through the front store windows](docs/images/after-hours/store-rain-windows.png) |
| **Passing traffic** | **Comics wall and new issues** |
| ![Passing traffic in the rain outside the store](docs/images/after-hours/store-rain-windows-taxi.png) | ![Comics wall with new issues and shelves](docs/images/after-hours/store-comics-wall.png) |
| **Manga shelves** | **Staff Picks spinner** |
| ![Manga wall on oak shelves](docs/images/after-hours/store-manga-wall.png) | ![Staff Picks spinner with comics on display](docs/images/after-hours/store-staff-picks.png) |
| **Inspecting a comic: front** | **Inspecting a comic: flip** |
| ![Comic close view showing the front cover](docs/images/after-hours/store-inspect-comic-front.png) | ![Comic close view after flipping to the back](docs/images/after-hours/store-inspect-comic-flip.png) |
| **Inspecting a comic: spine** | **Inspecting a comic: zoom** |
| ![Comic close view showing the spine](docs/images/after-hours/store-inspect-comic-spine.png) | ![Comic close view zoomed in](docs/images/after-hours/store-inspect-comic-zoom.png) |
| **Staff Picks rotated** | **Controls** |
| ![Staff Picks spinner turned to the next column](docs/images/after-hours/store-staff-picks-rotated.png) | ![Store Controls panel with volume, radio, and motion settings](docs/images/after-hours/store-controls.png) |
| **Muted store** | |
| ![Store after sound is muted](docs/images/after-hours/store-controls-muted.png) | |

#### Walking and layout

- Walk forward from the entrance to the endcap posters and turn right before the video aisle to reach **Comics**. Manga sits on the oak shelves to the right.
- On desktop, click inside the view to capture the mouse. Use `WASD` to move, hold `Shift` for a faster walk, `C` for Controls, and `R` to return to the entrance.
- If pointer capture is unavailable, drag to look. `Escape` releases capture or closes the open dialog.
- On a touch screen, one thumb walks and the other looks. Tap a cover on the look side, drag to rotate it, and swap hands from Controls if you prefer.
- The street stays visible through the front windows. Press `V` or choose **Face the windows** to look out; `A` and `D` move sideways. Reduced-motion mode freezes the rain and removes the moving cab.

#### Close view: inspecting a display copy

- Approach a cover until the centre dot becomes a **gold ring**, then click or press `E` to open the close view.
- While inspecting, mouse capture stays active: move the mouse to rotate the item, press `F` to flip it, `Q` for the spine, and `Z` to zoom in or fit. Press `E` again to return to the shelf and resume walking.
- On touch screens, tap a cover on the look side, drag to rotate, and use the on-screen tools if capture is unavailable.
- Copies are display-only; inspecting them never starts a download or changes your live media.

#### The rotating Staff Picks spinner

- Face the **Staff Picks** spinner from a few steps away. Turn one column at a time with `Q`/`F`, the mouse wheel, or the two on-screen buttons.
- The base and header remain still while the pockets rotate. Aim between the wires to pick up a comic and open its close view.
- The sample repeats cover facings so you can judge shelf density; the covers are not additional releases.

#### Sound and controls

- Sound begins after your first interaction. Near the front windows you hear rain and passing traffic; inside you hear ventilation and footsteps that change between carpet and tile.
- `M` or the speaker button toggles sound. Controls has a **Store volume** slider and a separate **Counter radio** switch; the radio is on by default and plays an original locally synthesized electric-piano loop.
- In the baked-lighting build, press `L` or use the lighting button to switch between **Baked** and **Original** lighting for comparison.
- The same Controls dialog includes the shared motion tuning fields: mouse and touch sensitivity, look smoothing, horizontal view, stick radius, inverted vertical look, left/right thumb swap, and `Defaults`. The settings persist locally.
- All sound is synthesized in the browser. No microphone, external stream, or library media is played.

### After Hours Guide

The **After Hours Guide** is an offline art-direction field guide opened from `After Hours Guide.cmd` with the external drive connected. It combines the earlier research and art reviews in one place: **Interiors**, **Archive**, **Finishes**, **Packaging**, **Floor plan**, and **Review**.

| Guide cover: After Hours, three rooms, one collection | Interiors concept 01: Video, "A long view" |
| --- | --- |
| ![Guide cover with After Hours title over the store interior](docs/images/after-hours/guide-hero.png) | ![Interiors concept 01: Video](docs/images/after-hours/guide-concept-video.png) |
| **Interiors concept 02: Comics, "Two distances"** | **Interiors concept 03: Staff only, "One green screen"** |
| ![Interiors concept 02: Comics](docs/images/after-hours/guide-concept-comics.png) | ![Interiors concept 03: Staff only](docs/images/after-hours/guide-concept-staff.png) |
| **Archive: video plates** | **Archive: comics plates** |
| ![Archive video plates](docs/images/after-hours/guide-archive-video.png) | ![Archive comics plates](docs/images/after-hours/guide-archive-comics.png) |
| **Expanded archival plate C01** | **Finishes to Live 3D** |
| ![Expanded archival plate C01, One sign over brick](docs/images/after-hours/guide-archive-plate-viewer.png) | ![Finishes Live 3D with ten material samples and Silver foil selected](docs/images/after-hours/guide-finishes-live3d.png) |
| **Finishes to Cycles** | **Foil study** |
| ![Finishes Cycles material comparison](docs/images/after-hours/guide-finishes-cycles.png) | ![Foil study with catch-the-light heading](docs/images/after-hours/guide-foil.png) |
| **Packaging: DVD case** | **Packaging: manga volume** |
| ![DVD case packaging study](docs/images/after-hours/guide-packaging-dvd.png) | ![Manga volume packaging study](docs/images/after-hours/guide-packaging-manga.png) |
| **Packaging: comic single** | **Floor plan: Aisle 04 route** |
| ![Comic single packaging study](docs/images/after-hours/guide-packaging-comic.png) | ![Floor plan showing the Aisle 04 route and four test storyboards](docs/images/after-hours/guide-floor-plan.png) |
| **Floor plan: expansion bay** | |
| ![Floor plan showing the expansion bay at 85 percent usable capacity](docs/images/after-hours/guide-floor-expansion.png) | |

- **Interiors:** compare the three original concept studies — Video, Comics, and Staff only. These are explicitly labeled AI-generated studies of proportion, lighting, and atmosphere; the guide notes that final geometry and signs were rebuilt independently.
- **Archive:** inspect 48 archival reference plates split between video and comics, open a plate in the viewer, and read its note and source link.
- **Finishes:** open **Finishes → Live 3D** to compare ten Blender material samples — carpet, laminate, poster, VCT, box board, wire coat, alloy, silver foil, printed stock, and CRT housing — under an adjustable light angle, with a Cycles comparison view.
- **Packaging:** compare print layouts for a DVD case, a manga volume, and a comic single, including dimensions and face order.
- **Foil and floor plan:** test the foil seal's tilt response, follow floor-plan routes with movement clearances, and review the four test moments (PC, iPad, shelf, counter); an expansion option shows the next bay at 85% usable capacity.
- Copy any review notes before closing. The guide is separate from the walkable store and from live library operations.

### After Hours Motion

The **After Hours Motion** test is a standalone, offline first-person course opened from `After Hours Motion.cmd`. It isolates movement and camera feel from the store scene using a one-metre grid, blue and yellow measurement blocks, white target rings, and a live position readout.

| Course start | Aiming at a target ring |
| --- | --- |
| ![Motion course start with grid, blocks, and target ring](docs/images/after-hours/motion-course.png) | ![Motion course aiming at a white target ring](docs/images/after-hours/motion-target-ring.png) |
| **Target acquired** | **Resumed at the same position** |
| ![Target acquired inspection card frozen on a target](docs/images/after-hours/motion-target-inspect.png) | ![Motion course resumed after closing the inspection card](docs/images/after-hours/motion-resumed.png) |
| **Movement controls** | |
| ![Movement controls panel with sensitivity, smoothing, field of view, and stick radius](docs/images/after-hours/motion-controls.png) | |

- **Movement:** `WASD` to walk, `Shift` for a faster pace, mouse or drag to look, `R` or `Reset` to return to the start, `Escape` to release the mouse, and `C` for Controls.
- **Pause and inspect:** aim at a white ring and press `E` or click to pause on a target card. Closing the card keeps the same eye position and heading; click the view again to recapture the mouse and resume.
- **Tuning:** sliders for mouse sensitivity, touch sensitivity, look smoothing, horizontal field of view, and stick radius, plus inverted vertical look, right-thumb movement, and a reset-to-defaults button.
- The motion course is separate from the store design and has no connection to your library.

### Studies hub

The Studies hub opens on the **Poster reel** and keeps a persistent header with the After Hours mark, the `Studies` menu (showing `01 / 08` on wider screens), a `♡ Saved` counter, and a responsive layout. The Poster reel takes a glow colour from each film palette; other studies use fixed palettes. Arrow-key and horizontal drag navigation apply to the 2D browsing studies, and each study sits behind the Studies menu and its dialog.

| # | Study | Type | What is inside |
| --- | --- | --- | --- |
| 01 | **Poster reel** | 2D | Five visible cards from an eight-film fictional catalogue in a curved carousel. Use the arrow buttons, keyboard arrows, or a horizontal drag; the centre card and metadata change with a colour glow sampled from the film palette. `View title` opens the close-view card. |
| 02 | **The monthly edit** | 2D | A magazine-style feature spread with cover art, genre label, title, blurb, and next/previous browsing. |
| 03 | **Back-issue wall** | 2D | A collector's wall of eight comic-style covers on a shelf, each with a price box and barcode; clicking a cover opens the same close view. |
| 04 | **Long box** | 2D | A numbered collector's box with sleeves for the eight films, a range slider, arrow controls, and a front `AFTER HOURS 001–008` divider. Sleeves stack behind the selected sleeve, and opening the selected sleeve shows its close view. |
| 05 | **Walk the store** | 3D | First-person mock store with warm ceiling strips, backlit wall sign, side/back shelves, low display tables, browsing bins, and a wooden floor. Walk with `WASD` or the on-screen arrow pad, drag to look, choose `Reset`, and tap a cover to open its detail view. |
| 06 | **After closing** | 3D | The same store with preset camera moves: `New arrivals`, `Long boxes`, and `Wall`. Click a cover to inspect it. |
| 07 | **On the shelf** | 3D | An oversized collectible on a lit pedestal above the store. Drag to rotate and tilt it, use the previous/next buttons to change title, or tap its label to open the featured title. Reduced-motion preferences are respected. |
| 08 | **Server room** | Data | Four simulated racks — `Storage`, `Services`, `Queue`, and `Failures` — with status lights. Selecting a rack reveals a short simulated readout, clearly labelled as mock data. |

| Poster reel | Title close view |
| --- | --- |
| ![Poster reel carousel showing Signal Harbor](docs/images/after-hours/poster-reel.png) | ![Signal Harbor title close view with Save button](docs/images/after-hours/title-detail.png) |
| **Back-issue wall** | **Long box** |
| ![Back-issue wall of comics on a shelf](docs/images/after-hours/back-issue-wall.png) | ![Long box collector sleeves](docs/images/after-hours/long-box.png) |
| **Walk the store** | **After closing** |
| ![First-person Studies store scene](docs/images/after-hours/walk-the-store.png) | ![After closing 3D store view](docs/images/after-hours/after-closing.png) |
| **On the shelf** | **Server room** |
| ![Collectible on a lit pedestal](docs/images/after-hours/on-the-shelf.png) | ![Server room simulation with four racks](docs/images/after-hours/server-room.png) |

#### Close view and saved titles

The title-browsing studies can open the same **close view** for a title: a cover image, year, genre, short blurb, a `Save`/`Saved` toggle, and a close button. Saved titles persist locally in the browser through `localStorage` and can be reopened from the `♡` counter in the header. The saved list is shared across the Studies hub only; it is not your Media Manager library.

## Safety and configuration

- Keep `.env`, `.runtime/`, downloaded media, and private logs out of Git.
- Media is written only after the external drive and library locations are verified.
- Never format or delete user data. Plex and unrelated services are left untouched.
- Provider limits, approvals, and source permissions are enforced; do not bypass them.
- Create and verify backups with:

```powershell
./scripts/backup.ps1 -Action Backup
./scripts/backup.ps1 -Action VerifyRestore -ManifestPath "<manifest-path>"
```

- Local services listen on loopback only unless a feature is explicitly configured for private network access. Jellyfin LAN access is opt-in through `JELLYFIN_LAN_ADDRESS` in the ignored `.env` and remains loopback-only by default.

## Development

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm check          # TypeScript type checking
pnpm build          # compile manager and packages
pnpm test           # unit and integration tests
pnpm lint           # Biome lint
pnpm integration    # opt-in live integration tests (requires .env and network)
```

## Project layout

- `apps/manager/` — API, worker, CLI, web chat, and MCP entry points.
- `packages/core/` — core domain logic.
- `migrations/` — versioned PostgreSQL migrations.
- `scripts/` — setup, service, backup, deployment, and diagnostics scripts.
- `tests/` — unit, isolated, and live tests.
- `docs/` — operating, acquisition, testing, and recovery documentation.
- `docs/images/after-hours/` — verified Store, Guide, Motion, and Studies captures (the older concept banners remain archived in the folder but are not used in this README).
- `web/`, `guide/` — After Hours studies, store build scripts, motion course, and field-guide material.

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

Personal local-first project under active development; interfaces and behavior may change. Not affiliated with Komga, Jellyfin, Plex, or any content provider.
