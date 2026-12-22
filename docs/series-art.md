# Series posters for Komga clients

Komga 1.30.3 exposes posters as series **thumbnails**:

- `GET /api/v1/series/{seriesId}/thumbnail` returns the selected series poster.
- `GET /api/v1/series/{seriesId}/thumbnails` lists uploaded/sidecar posters; an empty list means Komga is using the generated book fallback.
- `POST /api/v1/series/{seriesId}/thumbnails?selected=true` uploads a selected `USER_UPLOADED` poster.
- `DELETE /api/v1/series/{seriesId}/thumbnails/{posterId}` removes an uploaded poster and restores the fallback selection.
- `/api/v1/series/{seriesId}/poster` is not part of this API (404).

Live inspection at `441e1d0` confirmed the `Manga` and `Comics` libraries both have `importComicInfoBook=true`, `importComicInfoSeries=true`, `importLocalArtwork=true`, `scanOnStartup=false`, `scanInterval=DISABLED`. The local artwork directory (`D:\MediaManager\Artwork`) is outside the library roots, so Komga does not import it. For Kagurabachi, the series and book thumbnail hashes were identical to the generated page-1 thumbnail (`9e8f2910...`, 205x300). The book `ComicInfo.xml` only supplied series, number, year, page count and language; it supplied no cover. MangaBaka metadata can supply a `cover.raw` image URL for application artwork, but that image is not written into Komga metadata or the library. The official VIZ Kagurabachi Vol. 1 cover is therefore an explicit trusted publisher image.

## Selection policy

`packages/core/series-art.ts` selects the first verified candidate in this order:

1. **Exact local volume 1 / issue 1 cover**: the local CBZ exists at the canonical `bookPath` (`v0001.cbz` for manga, `#0001.cbz` for comics), its `ComicInfo.xml` matches title/alias, year, number and English language where required, and the matching application artwork `Artwork/<folder>/<stem>.jpg` exists and validates.
2. **Trusted official volume 1 / issue 1 cover**: a pinned registry entry matching kind, normalized name and year, fetched only from an HTTPS publisher host. The only current entry is VIZ's official Kagurabachi Vol. 1 image (ISBN 9781974752553).
3. **Representative series art**: `Title.artwork` URLs from trusted metadata hosts (`images.mangabaka.dev`, `image.tmdb.org`).
4. **Earliest collected cover**: the lowest-numbered verified local book/artwork pair in the series folder.
5. **No candidate**: leave Komga's current selection/default untouched.

Every image is bounded (12 MiB, 32 MP, 15 s, no redirects), fully decoded and validated with sharp; JPEGs are preserved, other formats are normalized to JPEG. Series identity is checked by exact canonical folder path plus metadata title and release year. No CBZ or original artwork bytes are modified.

## Komga integration and manual protection

`Komga` in `packages/core/komga.ts` implements the authenticated poster API. `ensureSeriesPoster` in `packages/core/series-art.ts`:

- preserves any `USER_UPLOADED` or `SIDECAR` poster not recorded as managed by this feature (including unselected manual art);
- records managed poster ids in `.runtime/series-art.json`; only ledger-managed art may be replaced;
- compares the current selected thumbnail hash with the candidate hash and returns `unchanged` without uploading on repeats;
- uploads with `selected=true`, verifies the new selected thumbnail hash, then deletes a superseded managed poster, avoiding duplicates;
- leaves the default when no candidate, no series, or unverified identity is found.

`Pipeline.process` fires `ensureSeriesPoster` after a comic/manga book is published and available, without awaiting it. Failures are logged as `SERIES_ART_FAILED` and do not affect publication. `backfillSeriesPosters` is the reusable sequential backfill entry point; it verifies ExtHDD first and supports `{ dryRun: true }`.

## Authorized live backfill (22 December 2026)

Verified ExtHDD with `scripts/volume.ps1` (`OK`) before the poster-only backfill. All four series previously had no uploaded/sidecar posters (`GENERATED` fallback). The backfill used the Komga poster API only; no restarts, settings edits, CBZ changes or media writes occurred. A repeat run returned `unchanged` for all four and left one selected poster each.

| Title | Provider / source | Uploaded poster id | Before thumbnail SHA-256 | After thumbnail SHA-256 | Result |
| --- | --- | --- | --- | --- | --- |
| Kagurabachi (2023) | VIZ official Vol. 1 / `trusted-official-vol1` | `0SM2223GMG5DQ` | `9e8f29106388547eb6df19875666b0f5b81240dee53db5e067000b3b309d1950` | `c6f1376f0be65cc789a2101469250ca0110e0843475bc05d3d164b8eadc52243` | selected; repeat unchanged |
| Yu Yu Hakusho (1990) | Local `v0001.cbz` artwork / `local-vol1` | `0SM2225JRG2K1` | `be5c0aaa5d61a160de8f228a94668233cc7d335ab409c7880d3df88d1a5363f4` | `ffb6842ba511b40188ade7da767445d6f3deba9be770aeedeb5b8591eee87909` | selected; repeat unchanged |
| Absolute Batman (2024) | Local `#0001.cbz` artwork / `local-issue1` | `0SM2227W0GDYA` | `40ac4df9d641b18a3485f1a4bad337815c0bd5eaddafdde1f06c8ac407878aed` | `98779c7a2131f2510123162e3684873b675fa540acc609937aed0260d435b41c` | selected; repeat unchanged |
| Batman: The Dark Knight Returns (1986) | Local `#0001.cbz` artwork / `local-issue1` | `0SM2229Y4G145` | `b220ca1da654ba253fd628bb954bfe3b4b0f6cd85f8d1db4605c2868538238df` | `235682ea09b5d60fe2193ee6b3fcd8e5f5c9d8cb70e1e05db15005ef8a832910` | selected; repeat unchanged |

Series ids: Kagurabachi `0SKS2FTSTKNMG`, Yu Yu Hakusho `0SKS2CYQTKP48`, Absolute Batman `0SKQCD4Y6KT3X`, Batman: The Dark Knight Returns `0SKS5WSQ6KWF3`.

## Rollback

Original CBZ and artwork files were not modified, and no previous uploaded poster existed. To restore the prior generated defaults, delete only the four uploaded poster ids with the authenticated admin API:

`DELETE /api/v1/series/{seriesId}/thumbnails/{posterId}`

Then remove the corresponding entries from `.runtime/series-art.json` and verify `GET /api/v1/series/{seriesId}/thumbnails` is empty and `GET /api/v1/series/{seriesId}/thumbnail` returns the previous SHA-256 listed above. Deleting a selected uploaded poster makes Komga fall back to the generated series thumbnail. Do not delete series or book files.

## Verification

- `pnpm check`
- `pnpm build`
- `node --test dist/tests/series-art.test.js` (manga/comic selection, trusted publisher fallback, metadata/earliest fallback, manual protection, managed replacement, idempotence, unavailable/untrusted/invalid/unverified art, offline storage, backfill, Komga API client)
- Scoped `biome lint` on the four changed source/test files (no warnings)
