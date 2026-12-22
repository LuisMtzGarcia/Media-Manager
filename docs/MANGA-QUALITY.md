# Deterministic manga scan quality selection

Research and design proposal, 22 December 2026. Policy id: **`manga-quality/1`**. Base verified on `master` at `4f9adf3` (`scripts/jellyfin.ps1` was already modified and is preserved untouched). This document is advisory: it adds no runner code, migration, source consent, download, media inspection or automatic replacement. Implementation belongs to the selection agent after the contract below is accepted.

## 1. Current manga behavior and gap

The current manga rank is entirely a listing-name heuristic in [packages/core/selection.ts](../packages/core/selection.ts):

```ts
// packages/core/selection.ts:172-174
if (t.kind === "manga") {
  score = (/digital/i.test(n) ? 40 : 0) + (/\bv(?:ol)?\.?\s*\d/i.test(n) ? 20 : 0);
  summary = "manga - " + (/digital/i.test(n) ? "digital" : "scan") + " edition";
```

`decide()` sorts eligible/review/reject, then unit presence, seeders, `quality`, unit count, size and key. The anime branch is separate. This has three consequences:

1. A tag such as `[Digital]`, `v2` or `v03` moves a listing without any evidence about its pages, resolution, sharpness, compression or completeness.
2. The volume regex also matches revision tags such as `v2` (`Chapter 98 v2` scored 20 in the worked check below). It was intended for volumes.
3. Nothing measures post-acquisition image quality. The current score cannot justify replacing an installed file.

Other relevant authorities and constraints:

- [docs/REQUIREMENTS.md](REQUIREMENTS.md) M10/M35/M36/M37 and the manga section prefer the highest-quality available edition, monitor new releases/editions and preserve reading progress through upgrades. [docs/MILESTONES.md](MILESTONES.md) records M10 progress transfer as partly unverified.
- [docs/DECISIONS.md](DECISIONS.md) says chapter progress stays in PostgreSQL independent of installed or preferred edition, never remove superseded media, and a higher-quality preference does not automatically replace a file. `EditionInput.quality` is a 0-100 owner/release-feed preference (`releases.ts` schema), and `chooseEditions()`/`coverage()` sort volume flag then that feed `quality` (`packages/core/releases.ts:58`, `packages/core/books.ts:234-238`). The `upgrade_available` query (`releases.ts:802`) compares two feed `quality` integers. Those fields are not measured image quality and must not be overloaded with it.
- Commit `6e74b1f` (branch `t3/manga-collection-coverage`, not on master) adds `packages/core/manga.ts` `planMangaCoverage()`, `manga_intents`, and coverage notes for `series`, `chapter`, `sample`, `latest` and `future` scopes. It deliberately keeps publication metadata separate from edition/discovery units and expands a volume only with verified volume-number/edition evidence. Its `installedByUnit`, `publicationVerified`, `latestUnresolved`, `missingUnits` and `caughtUp` answer **coverage**, not image quality. Section 6 defines how measured quality must coordinate with it.
- [docs/EDITIONS.md](EDITIONS.md) defines movie/TV edition priority and says Criterion/bitrate proxies apply there; it explicitly excludes manga. Manga needs its own evidence-backed rules.

## 2. Evidence model: claims, measured facts and heuristics

| Level | Examples | May rank a new attempt? | May justify replacing an installed file? |
| --- | --- | --- | --- |
| Pre-download listing claim | `[Digital]`, `v2`, uploader, `[Batch]`, chapter/volume range, `[English]`, `AI upscale`, `denoised`, `lossless`, file size, seeders, description | Only as attempt ordering with stable ties; never as measured quality | **No.** Claim-only evidence cannot compare as measured or trigger an upgrade. |
| Post-acquisition measured evidence | Decoded image dimensions, page-equivalent geometry, archive CRC/decode, luma/chroma metrics, JPEG block/ringing measurements, page fingerprints, file/entry SHA-256, tool versions | Yes, per coverage/edition-gate rules | Only with complete gates, high confidence, score gain and no-regression checks. |
| Validated contract/gate facts | Archive opens and every page decodes, page count matches verified unit manifest, English edition/chapter mapping verified, hashes recorded, progress is unit-keyed | Gate/confidence inputs | Gates block; they do not add quality points. |
| Heuristic proxies | All numeric anchors, weights, edge-width upscale suspicion, halo/denoise/moire/framing detectors, clipping penalties | Scoring only after measurement; provisional | Only as part of the high-confidence rule; not proven perceptual facts. |

**Pre-download claims are untrusted text.** `[Digital]` does not prove a native digital source; `v2` does not prove a better scan; a volume range proves no chapter coverage until the file manifest and edition mapping verify it (the current `inspect()` already requires explicit chapter files for manga packs). A listing claim such as `AI upscale`, `denoised` or `lossless` is recorded as a warning/provenance claim but never overrides pixel measurements: a `PNG` can contain recompressed JPEG pixels, and a "lossless" claim can be false.

**No-reference measurement is not ground truth.** Objective no-reference quality models are hard because there is no pristine reference; algorithms are trained/evaluated against subjective databases and authentically distorted images (Mittal et al. 2012; Varga 2020). Even so, image-quality assessment is standard practice in digitization because pixel dimensions alone are insufficient: FADGI guidance and its AutoSFR tool measure the actual resolution present in an image rather than trusting a nominal dpi, and the Library of Congress Recommended Formats Statement prefers "Highest resolution available, not rescaled or interpolated" and uncompressed/lossless masters ([sources](#sources)). The numeric thresholds below are therefore **provisional heuristics**, not validated facts or FADGI/ISO conformance.

## 3. Policy `manga-quality/1`

### 3.1 Unit of comparison and hard gates

Compare only candidates that describe the **same English edition content** and the **same chapter/unit coverage** as the installed file or requested target. A candidate is assessed per covered chapter/unit and aggregated with medians across page-equivalents; chapter boundaries are not averaged away.

Hard gates (all required before a numerical score exists):

1. **Identity/run**: exact series and run (year/run matching as already enforced for manga listings); `Gaiden`, spin-offs, other series and chapter 0/96.5 specials are not equivalent unless the requested edition explicitly maps them.
2. **Language**: complete English pages verified in the artifact (page text/OCR or verified publisher edition metadata where available; listing language tags alone are only claims). Conflicting language or `RAW`/`English` tags route to review, not automatic English acceptance.
3. **Edition equivalence**: same edition/translation content (publisher/edition id, chapter map, specials/extra chapters, colour pages). An omnibus, deluxe edition, colour edition or volume mapping with different content is a distinct edition; never compare or replace across editions automatically. Volume-to-chapter equivalence must use the verified edition mapping (`EditionInput` start/end/volume), not a title string.
4. **Coverage completeness**: every requested unit is present with exact verified chapter/page coverage. Missing chapters or pages, duplicate or truncated pages, unknown coverage, or a volume pack whose file manifest does not prove the range are incomplete. Incomplete candidates are `ineligible` for upgrade (they may still be reviewed for acquisition of missing units).
5. **Integrity**: archive and entry CRCs/checksums, image magic bytes, full decode of every included page, bounded pixel limits; no corrupt/zero-byte/truncated images. Record file SHA-256 and per-entry SHA-256/size.
6. **Page order**: natural archive order plus ComicInfo/page metadata or, for comparison against the installed file, per-page fingerprint alignment. Unverified or misaligned order blocks automatic upgrade and caps confidence; reordered pages or inserted/removed content route to review.
7. **Provenance**: source/indexer, uploader/publisher, info hash or offer id, acquisition time/request id, file hash, measurement tool versions and policy version. Provenance is evidence for traceability and confidence, not a quality bonus.

Unknowns are explicit: `languageVerified`, `coverageVerified`, `pageOrderVerified`, `provenanceHashPresent`, `sampleScope`, failed flags. Missing evidence never gets the benefit of the doubt: claim-only or partial candidates can be attempted/held for review, but cannot displace an installed file.

### 3.2 Reproducible measurement and sampling

Measurement runs only on authorized, integrity-checked bytes in the existing quarantine/checking path; it does not authorize transfer or write media itself. Decode with pinned project `sharp`/libvips, one recorded version, bounded pixel count, no auto-rotation beyond explicit EXIF orientation policy (orientation is recorded so a rotated page is corrected deterministically before geometry).

**Sampling.** For an automatic-upgrade profile, measure **all page-equivalents** of all covered units (`scope: "full"`). For large pack screening only, use a deterministic bounded sample:

- Sort archive entries by natural order on canonical entry path (numeric-aware).
- Always include the first and last page of each covered chapter.
- Select up to 24 page-equivalents per chapter by taking, within each page-position quartile, entries in ascending SHA-256 order of `manga-quality/1|editionId|unit|pageIndex|fileSha256`.
- Require at least 12 sampled page-equivalents (or all pages when fewer exist). Record exact selected indices, archive hashes and seed in the profile.
- A sampled profile gets confidence at most `medium` and can never auto-upgrade. One bad or cropped page missed by sampling is exactly why.

**Page normalization (before metrics).** Deterministic, per decoded page:

- Estimate border/paper colour as the median of the outer 2-pixel frame and its spatial MAD. If the border is uniform (MAD <= 4) and paper-like (median luma >= 200), find the bounding box of pixels differing from the border median by more than 24 luma (or by more than 16 in chroma deviation); trim only if each side trim is <= 20% of the dimension. Otherwise (dark/full-bleed pages) keep the full page and record `trimmed: false`.
- Spread detection: for a content box with aspect `w/h >= 1.10`, search the central 42-58% of width for a gutter column whose content-pixel count over the middle 90% of height is <= 5% and < 25% of the median content count in flanking zones 26-38% and 62-74% on both sides, and require each half to contain >= 5% content. If found, split at the gutter (exclude a 12-pixel band around the gutter), trim each half, and count **two page-equivalents**. Otherwise count one page-equivalent; never split a landscape single page just for its aspect ratio.
- A spread therefore contributes its per-half content height and area, not the doubled full spread width/resolution. Margins also do not count as resolution. Record per-page-equivalent content box, `hEq` (content height), width and area.
- Normalize each page-equivalent's content area to **1600 px content height** preserving aspect with `sharp.resize({ kernel: "lanczos3" })` for normalized detail metrics only. Compute native-grid JPEG/block and edge-width metrics **before** resizing. This makes a 3200 px spread of two 1600 px pages equivalent to two 1600 px single pages rather than a 2x higher-resolution winner.

### 3.3 Metric definitions

Let `Y = 0.2126 R + 0.7152 G + 0.0722 B` on decoded 8-bit sRGB/greyscale values (record colourspace/bit depth; do not linearize for these edge heuristics). `Cb/Cr` are chroma proxies from the same decoded values. All aggregates are per chapter/unit then combined across covered units; `P50` is median, `P90/P95/P99` percentiles with nearest-rank deterministic interpolation. Metrics are quantized to 4 decimal places and scores to integers so results hash identically.

1. **Line/text sharpness `A` (acutance at normalized scale).** On the 1600-px normalized page-equivalent, compute Sobel gradient magnitude `G = sqrt(Gx^2 + Gy^2)/8` and discrete Laplacian magnitude `L = |4Y - up - down - left - right|/4` (OpenCV definitions). Let `E` be content pixels whose `G` is at least `max(4, P80(G))`. For page-equivalent `p`:

   `A_p = mean(L over E) / (mean(G over E) + 1e-6)`

   `A = P50(A_p)` over sampled page-equivalents. Anchors: `A <= 0.12 -> 0`, `A >= 0.48 -> 100`; `raw_detail = clamp((A - 0.12)/0.36, 0, 1)`. Rationale: blur/upscaling lowers L relative to G; crisp lines and anti-aliased text raise it. Heuristic limitation: line style, ink density, aliasing and legitimately soft gradients change `A`; mild sharpening raises it and is handled only by halo/noise terms.

2. **Native resolution and upscale integrity.** `hEq` is the median page-equivalent native content height (px) from normalized geometry. Native edge width `W` is the median 10-90% luma transition distance in **native pixels** along gradient normals at strong edges (`G >= 48`, interpolated samples at 0.25 px steps; median). Then:

   - `sRes = clamp(log2(hEq/720) / log2(2160/720), 0, 1)` (0 below 720 px content height, 100 at >=2160 px headroom).
   - `pInterp = clamp((W - 1.8)/(4.0 - 1.8), 0, 1)`.
   - native subscore `sNative = sRes * (1 - 0.75 * pInterp) * 100`.
   - flag `upscale-suspect` when `pInterp >= 0.5`.

   Rationale: raw pixel height alone rewards interpolation; multiplying resolution by native-width integrity penalizes an upscaled 3600 px image whose edges are 3-4 px wide. LoC RFS explicitly prefers not rescaled/interpolated; FADGI AutoSFR measures actual resolution rather than nominal pixels. Limitation: out-of-focus scans and aggressive anti-aliasing also widen `W`; AI upscalers that add sharpening/hallucinated edges can evade this detector, so it is a heuristic, not proof of upscaling. A sharp 2x upscale with no added detail has roughly the same useful detail as its native source at 1600 px, and the tie-safe rule keeps the incumbent unless the gain clears the threshold.

3. **Screentone/moire fidelity.** On midtone 32x32 tiles (48 <= tile mean `Y` <= 215 and tile range >= 20), compute `T_tile = std(Y - median3x3(Y)) / (P95(tile) - P5(tile) + 1)`; `T = P50(T_tile)` (if fewer than 2 midtone tiles, set `T = 0.10`, neutral, because pure line-art pages cannot prove tone loss). `pToneLoss = clamp((0.10 - T)/0.07, 0, 1)`. For moire, take 64x64 midtone tiles (tile std >= 8), Hann-window FFT, frequencies from 1/12 to 1/2 cycles/px excluding DC; find dominant peak `P1`; spectral spurious ratio `M_tile` = energy of non-harmonic peaks (not integer multiples of the `P1` frequency within +/-1 bin) divided by `P1` energy + 1e-9; `M = P90(M_tile)`; `pMoire = clamp((M - 0.10)/0.20, 0, 1)`. Chroma moire `C` is the standard deviation of 8x8 box-averaged `Cb/Cr` over midtone tiles divided by 4, clamped 0..1. Tone subscore `sTone = 100 * clamp(1 - 0.55*pMoire - 0.45*pToneLoss - 0.15*C, 0, 1)`; flag `moire` when `pMoire >= 0.5`. Rationale: manga detail includes screentone patterns and fine ink; destructive denoising or bad resampling flattens or beats with them. Limitation: FFT peaks on regular hatching, vertical panel borders and scanned paper texture can false-positive; `T` depends on tile mix and art style.

4. **Noise, denoise and halo balance.** Robust flat-region noise `N = 1.4826 * P50(|Y - median3x3(Y)|)` over content pixels whose local 3x3 range is <= 12; if fewer than 5% qualify, use the lowest-range quartile (record fallback). `pNoise = clamp((N - 2.5)/(15 - 2.5), 0, 1)`. Halo `H`: at strong edges (`G >= 48`), place a 9-sample profile along the gradient normal (`s = -4..+4` px); define low/high plateaus from offsets `{-4,-3}` and `{+3,+4}`, ordered; `h_p = max(0, max_{s in -2..2} Y(s) - highPlateau, lowPlateau - min_{s in -2..2} Y(s)) / (highPlateau - lowPlateau + 1)`; `H = P90(h_p)`; `pHalo = clamp((H - 0.04)/0.12, 0, 1)`. Denoise suspicion combines low noise and lost fine texture: `pDenoise = clamp((1.2 - N)/1.2, 0, 1) * clamp((0.10 - T)/0.07, 0, 1)`. Clean subscore `sClean = 100 * clamp(1 - 0.35*pNoise - 0.40*pHalo - 0.35*pDenoise, 0, 1)`. Flags `halo` / `denoise-suspect` at `>= 0.5`. Rationale: grain and denoise are opposite failure modes; oversharpening adds overshoot. Halo also discounts sharpness: the detail subscore uses `raw_detail * (1 - 0.6*pHalo)`. Limitation: anti-aliased official art can have legitimate soft transitions; clean vector/B&W pages can have very low `N`; this is a heuristic, not a diagnosis.

5. **JPEG/compression artifacts versus lossless container.** Blockiness on the native grid (before resize) inside the content box: for each phase `p = 0..7` and each axis, boundary gradient `D_b = mean |Y(x,y)-Y(x-1,y)|` at positions `x ≡ p (mod 8)`, interior gradient `D_i` at non-boundary positions; `B_p = max(0, D_b/(D_i + 0.5) - 1)`; `B = max` over phases and axes. `pBlock = clamp((B - 0.06)/0.14, 0, 1)`. Ringing `R = mean(|Y - median3x3(Y)| over 3-px band around strong edges) / (mean strong-edge G + 1)`; `pRing = clamp((R - 0.04)/0.12, 0, 1)`. Chroma subsampling artifact `pChroma = clamp(chromaSubsampling? measured chroma-edge lag ratio : 0, 0, 1)` (record JPEG metadata `chromaSubsampling` from `sharp.metadata()`; a 4:2:0 colour page has lag, grayscale has none). Codec subscore `sCodec = 100 * clamp(1 - 0.55*pBlock - 0.35*pRing - 0.10*pChroma, 0, 1)`; flag `compression-artifacts` when `pBlock >= 0.5` or `pRing >= 0.5`. **Container is not a score:** lossless PNG has no automatic bonus; a PNG wrapping recompressed JPEG pixels still has block/ringing artifacts and loses. A high-quality JPEG with weak artifacts can be near a lossless native file (synthetic check: 9248 vs 9387), consistent with LoC describing JPEG lossy DCT 8x8 MCUs and acceptable access format, and W3C PNG as lossless. Limitation: 8x8 grid alignment is lost after arbitrary crop/rescale; the phase search handles shifts but not resampling, double recompression is not provable from pixels alone, and grayscale JPEGs do not have chroma subsampling.

6. **Contrast/clipping.** On the content box (margins trimmed): `range = P99(Y) - P01(Y)`; `sRangeSpan = clamp((range - 120)/100, 0, 1)`. On midtone content pixels `24 < Y < 231` (if >= 2% of content pixels), `midContrast = P95 - P5`; `sMid = clamp((midContrast - 40)/100, 0, 1)` else `sMid = 1`. `whiteClip = fraction(Y >= 252)`, `blackClip = fraction(Y <= 3)`; `pClip = 0.5*clamp((whiteClip - 0.55)/0.25, 0, 1) + 0.5*clamp((blackClip - 0.60)/0.25, 0, 1)`. Range subscore `sRange = 100 * clamp(0.55*sRangeSpan + 0.45*sMid, 0, 1) * (1 - 0.5*pClip)`; flag `clipping` at `pClip >= 0.5`. Rationale: line art legitimately uses paper white and solid black ink, so clipping thresholds are deliberately conservative and only catch extreme washed/crushed content. Limitation: white highlights and black fills are not distinguishable from clipping without a reference; `range` can be gamed by destructive contrast stretching, which also raises noise/halo flags.

7. **Framing/cropping.** `cropRisk` in 0..1 = fraction/severity of pages with content ink touching the original image boundary on 1-3 sides after allowed margin trimming and where sibling pages show paper margins (full-bleed pages touching all 4 sides are recorded as `bleed`, not automatically cropped). `sFraming = 100 * (1 - cropRisk)`; flag `crop-risk` at `cropRisk >= 0.5`. Limitation: legitimately margin-trimmed publisher pages, double-page bleed and dark full-bleed art can look like cropping; this is a review flag, never proof of lost art without a reference page or fingerprint comparison.

**Page order/missing pages** are gates, not score terms. Primary order verification uses explicit ComicInfo/numbered page order plus archive CRC; upgrade comparison additionally aligns per-page 32x32 grayscale normalized correlation against the incumbent (e.g., match threshold >= 0.90 with monotonic order) to detect reorder/insert/delete. A single missing page makes the candidate `pagesComplete: false` regardless of image score.

### 3.4 Weights, subscores, thresholds and rationale

Subscores are each 0..100. Weights sum to 100; total `score = round(sum(weight_i * subscore_i))` is an integer 0..10000 (display `score/100` is 0..100 convenience only and is **not** written into `editions.quality`).

| Criterion | Weight | Subscore formula | Rationale |
| --- | ---: | --- | --- |
| Detail/line-text sharpness | 25 | `100 * clamp((A - 0.12)/0.36, 0, 1) * (1 - 0.6*pHalo)` | Lines and lettering are the primary reading content; equal normalized scale removes raw-pixel bias. |
| Native resolution + upscale integrity | 15 | `100 * sRes * (1 - 0.75*pInterp)` | Extra usable resolution helps, but nominal dimensions from interpolation must not win; lower than detail because pixel count is a poor standalone proxy. |
| Screentone/moire fidelity | 15 | `100 * clamp(1 - 0.55*pMoire - 0.45*pToneLoss - 0.15*C, 0, 1)` | Manga tone art is easily wrecked by denoise/bad resampling and moire. |
| Noise/denoise/halo balance | 15 | `100 * clamp(1 - 0.35*pNoise - 0.40*pHalo - 0.35*pDenoise, 0, 1)` | Penalizes both grain/noise and waxy denoise/oversharpen; non-monotonic "cleaner is better" is wrong. |
| Compression/JPEG artifacts | 15 | `100 * clamp(1 - 0.55*pBlock - 0.35*pRing - 0.10*pChroma, 0, 1)` | Lossy DCT/block/ringing removes fine tone and text; equal weight to avoid container-tag bias. |
| Contrast/clipping | 10 | `100 * clamp(0.55*sRangeSpan + 0.45*sMid, 0, 1) * (1 - 0.5*pClip)` | Washed/crushed scans hurt readability; lower weight because line art legitimately clips and stretching can fake contrast. |
| Framing/cropping | 5 | `100 * (1 - cropRisk)` | Cropped art is serious but hard to detect without a reference; low weight plus a critical flag. |

Thresholds/constants (all provisional `manga-quality/1`):

- `UPGRADE_DELTA = 300` score units (3.0 on 0..100 display): candidate must improve by >= 300 over the installed measured profile. Rationale: larger than a negligible rounding/resample difference and requiring measurable gain in weighted criteria; must be calibrated against real authorized fixtures before trust.
- `REGRESSION_MAX = 12`: for every criterion, candidate subscore must not fall more than 12 points below the installed subscore. Conflicting metrics (sharper but moire/tone/codec worse) therefore do **not** auto-upgrade, even if total score gain exceeds 300.
- New critical flags (`upscale-suspect`, `halo`, `denoise-suspect`, `moire`, `compression-artifacts`, `clipping`, `crop-risk`) that the installed profile does not have block automatic upgrade; decision becomes `review`.
- **Automatic-upgrade eligibility requires high confidence**: `scope: "full"` (all pages), all gates pass, provenance hashes present, and page order verified or fingerprint-aligned. Medium/low confidence, sampled profiles, archive-order-only profiles, claim-only installed/candidate baselines, or policy-version mismatches return `review` and keep the installed file.
- Any change to formulas, weights, anchors, sampling, normalization or decoder version requires a new policy version (e.g. `manga-quality/2`); scores across versions are never compared. Store metrics at finite precision and compute in a fixed evaluation order to keep deterministic output; do not hash raw floating intermediates as user-facing evidence without deterministic serialization.

### 3.5 Decision, tie-breaks and preserving installed files

`compareMangaQuality(installed, candidate)`:

1. If candidate failed a hard gate -> `reject` (ineligible/review for coverage only; no score).
2. If candidate has no measured profile (claim-only/unknown) -> `review`; never upgrade.
3. If installed is absent -> `install` only if candidate is measured, complete, high confidence; otherwise `review` (hold for inspection/owner). Never treat claim-only as measured quality.
4. If installed has no measured profile -> `review`; cannot prove an upgrade without a measured baseline (measure installed from its verified local bytes first if authorized).
5. If coverage/edition are not equivalent -> `not-comparable`/`review`; distinct editions may be installed alongside only as a separate edition, not an automatic replacement.
6. Compute `gain = candidate.score - installed.score`. If `gain <= 0` -> `keep` (incumbent wins exact/negative ties). If `0 < gain < UPGRADE_DELTA` -> `keep` (no churn).
7. If any criterion regression `< -REGRESSION_MAX` -> `review` with conflicting-metrics explanation; keep installed until owner decision.
8. If candidate adds a critical flag not on installed -> `review`.
9. If candidate/installed confidence is not acceptable -> `review`.
10. Otherwise `upgrade` (eligible for automatic staged installation under existing authorization rules), with gain and reasons.

**Stable tie-breaks** for new candidates without an incumbent: score desc, confidence `high > medium > low`, fewer critical flags, then ascending SHA-256 of canonical key `"manga-quality/1\n" + provider + "\n" + id + "\n" + infoHash + "\n" + editionId + "\n" + fileSha256 + "\n" + sortedUnits.join(",")`. The result must not depend on listing order, time or array index. For equal/within-threshold scores, the incumbent wins; claim-only candidates never enter measured ranking and tie-break deterministically only as attempt order.

**Preserving installed files.** A winning upgrade never deletes, overwrites, renames away or truncates the installed artifact, its source/evidence rows, or its on-disk bytes. Measure the candidate from quarantined/staged bytes; publish it to a new content-addressed path/hash; keep the old artifact and hash for rollback; only after new publication and verification is recorded does the preferred-edition pointer change. Identical candidate SHA-256 reuses the existing asset (no duplicate download/asset). Chapter reading progress in PostgreSQL (`progress`, keyed actor/title/season/unit) is untouched and remains independent of edition/asset preference; no progress reset on upgrade. If the existing `assets(title,season,unit)` uniqueness and one-source-per-asset schema cannot represent both artifacts, add a revision/history/edition representation via backend migration; do not silently overwrite `assets.filename/hash` or delete the old source. If verification fails, roll back only the new artifact/profile; existing media remains.

## 4. Worked Kagurabachi listing comparison (claims only)

The listings below are the synthetic Nyaa fixture names in [tests/book-feed.test.ts](../tests/book-feed.test.ts) lines 70-102 (title object `kagurabachi`, id `manga:kagurabachi`); they are **not** live measurements, not assertions that any listed group/scan is better, and not actual image-quality claims. The existing discovery test expected units `[87, 89, 91, 98, 99, 100, 101]` and rejected near misses without downloading media. The old score column is exactly `selection.ts:173` evaluated on those strings; the new column is the `manga-quality/1` claim-only result from the synthetic rule script.

| Fixture listing | Old `selection.ts` score | Problem with old score | `manga-quality/1` result | Coverage/eligibility note |
| --- | ---: | --- | --- | --- |
| `[Vitreous] Kagurabachi - Chapter 120 [English]` | 0 | No digital tag; implies "scan" with no evidence | claim-only, no score | Unit 120; different chapter from Ch. 100; never comparable across units. |
| `[TitanScans] Kagurabachi - Chapter 101 [English]` | 0 | Same | claim-only, no score | Unit 101; attempt ordering only. |
| `[Viz Media] Kagurabachi - Ch. 100 [English] [Digital]` | 40 | `Digital` tag treated as +40 quality | claim-only (`digital: true`), no score | Unit 100; `Digital` is a publisher/listing claim, not measured native detail. |
| `[ScanGroup] Kagurabachi - Chapter 98 v2 [English]` | **20** | Volume regex `\bv(?:ol)?\.?\s*\d` matches revision `v2` | claim-only; `v2` is a revision claim, not volume quality | Unit 98; same unit as Ch. 098. |
| `[ScanGroup] Kagurabachi - Chapter 098 [English]` | 0 | Baseline | claim-only, no score | Unit 98; `v2` vs `098` cannot be declared better without measured pages; equal claim-only ties use canonical key only. |
| `[ScanGroup] Kagurabachi - Chapter 097-099 [English]` | 0 | Range has no quality meaning | claim-only | Units 97-99 coverage claim; requires manifest verification for requested units. |
| `[ScanGroup] Kagurabachi v03 [English]` | 20 | Volume tag treated as +20 quality | claim-only (`volume: true`) | Chapter range unknown from listing alone; volume edition mapping must be verified after authorization. |
| `[ScanGroup] Kagurabachi v04 (Chapters 20-30) [English]` | 20 | Volume tag +20 without verified chapter files | claim-only | Range 20-30 claim; current `inspect()` requires explicit chapter files for manga packs, so no inferred coverage or quality. |
| `[ScanGroup] Kagurabachi - Chapters 001-050 [English]` | 0 | No tag | claim-only | Range 1-50 claim; not equivalent to a single-chapter candidate. |
| `[ScanGroup] Kagurabachi [Batch] Chapters 1-50 [English]` | 0 | `Batch` no weight | claim-only | Same range claim as previous; batch tag is not quality evidence; claim-only tie breaks canonically, neither is measured better. |
| `[Spanish] Kagurabachi - Chapter 95 [English]` | 0 | Conflicting language tags | claim/listing conflict -> review/verify | Do not assume English from one tag; unit 95. |
| `[ScanGroup] Kagurabachi - Chapter 95 [Spanish]` | 0 | Explicit non-English | not English / reject for English request | Do not treat as English edition. |

Additional fixture near misses (already rejected by existing discovery/tests, consistent with `manga-quality/1` gates): `[RAW] ... [English]`, `... Chapter 94 [RAW]`, `Kagurabachi: Samurai Curse - Chapter 1`, `Kagurabachi Gaiden - Chapter 1`, `Kagurabachi - Chapter 0`, `Kagurabachi (2020) - Chapter 88`, `Other Manga - Chapter 50`, chapter 96.5. The new policy agrees these cannot be accepted as equivalent English Kagurabachi chapters on listing evidence alone.

Worked conclusion: the old score ranked `[Viz Media] ... [Digital]` (40) and `... v2`/`v03` (20) above plain chapter listings (0) solely from text, and even misread `v2` as a volume. Under `manga-quality/1` every row is claim-only with no measured score, so none can trigger an upgrade or a claim of actual image quality; only after authorized acquisition and measurement can two candidates covering the same English edition/chapter units be compared, and even then only with complete gates and confidence rules.

## 5. Synthetic in-memory rule tests and honest limitations

An in-memory Node 24 script (not committed; run from the approved temp path `C:/Users/Luis Martinez/AppData/Local/Temp/opencode/manga-quality-synthetic.mjs`, using the repository's local Node) implemented the formulas above and exercised invented measurement profiles and page boxes. It accessed no media, network, DB or repository files. These are arithmetic/rule tests, **not** empirical validation of the anchors on real manga.

| Case | Synthetic input highlights | Result | Honest observation |
| --- | --- | --- | --- |
| Installed native baseline | `h=1900, A=.42, W=1.35, N=3, T=.14, M=.03, B=.01, R=.015` | score 9387, high confidence, no flags | Reference profile for comparison. |
| Native vs 2x upscale | upscaled: `h=3600, A=.18, W=3.4` | 7077, flag `upscale-suspect`; `keep` installed | Higher raw pixels did not win; native detail subscore 16.67, native 45.45. |
| Oversharpen | `A=.56, W=1.2, H=.19, N=4.2` | 7653, flag `halo`; detail 40, clean 55.24; `keep` | Halo discount prevented sharpness metric from winning. Mild sharpening with `H<~0.10` could still score higher; cannot reliably separate mild enhancement from oversharpening without reference (limitation). |
| Destructive denoise | `A=.27, W=2.2, N=.4, T=.02` | 7161, flag `denoise-suspect`; tone 55, clean 76.67; `keep` | Low noise was not rewarded as "clean". On line-art-only pages `T` falls back neutral, so denoise may go undetected (limitation). |
| Recompression in PNG | `B=.19, R=.16, N=3.6` with PNG container claim | 7654, flag `compression-artifacts`; codec 13.93; `keep` | Pixel artifacts mattered regardless of container. Rescaled images can destroy 8x8 grid evidence; ringing heuristic may miss mild recompression (limitation). |
| High-quality JPEG vs lossless | JPEG `A=.40, W=1.4, B=.03, R=.02` vs lossless native | JPEG 9248 vs lossless 9387; `keep` | No automatic lossless bonus; only measured JPEG penalty; close scores are plausible. |
| Spread/margins geometry | 3200x2200 spread, box 60..3140 x 80..2120, gutter 1600; single 1800x2600 with 200-px margins | spread: 2 page-eq, `hEq=2040`, area/page-eq 3,117,120; single: `hEq=2000`, area 3,120,000 | Raw spread width 3080 / height 2200 would over-credit the spread; normalization makes halves comparable to the single page with margins excluded. |
| Missing page | Perfect-looking pixels but `pagesComplete=false` | `ineligible`, gate failed, `reject` | Page count/order gate beats image quality; score not computed. |
| Conflicting metrics (tone/moire) | installed mid 7585; candidate sharp-but-moire 8568 (gain 983) with `tone -80.71, range -20` | `review` ("conflicting metrics: tone -80.7143, range -20"), installed stays | Total gain >= 300 was blocked by regression guard; candidate also flagged `moire`. Review, not auto-upgrade. |
| Conflicting metrics (codec) | installed mid 7585; sharp-but-blocky 9027 (gain 1442) with `codec -58.81` | `review` ("conflicting metrics: codec -58.8095") | Same guard works for an artifact regression. |
| Positive genuine upgrade | installed small `h=1000, A=.25` (7330) -> high-confidence native `h=2400, A=.44` (9701) | `upgrade` (gain 2371, no regression >12) | Demonstrates the happy path only for a high-confidence, full-measurement candidate. |
| Medium-confidence candidate | Same 9701 score but sample/archive-order only | `review`: confidence medium; auto-upgrade requires high | Sampling/order uncertainty blocks replacement. |
| Claim-only incumbent | installed is a `[Digital]` listing with no measured profile | `review`: cannot prove an upgrade | Claim baseline cannot be displaced automatically by measured candidate. |
| Gate failures | not English, incomplete coverage, corrupt archive/image, distinct edition | `ineligible`/`reject` each | Language, coverage, integrity, edition equivalence gates independent of score. |
| Near tie | installed 9387 vs candidate 9457 (gain 70) | `keep` (gain below 300) | Small gains do not cause churn. |
| Tie stability | two equal-score candidates with opposite input order; equal installed/candidate score 9248 | canonical key picks `provider:aaaa` both orders; incumbent wins 9248 vs 9248 (`keep`) | Deterministic independent of listing order; incumbent tie protection. |
| Kagurabachi fixture listings | table in Section 4 | all claim-only/no score; `v2` old score 20 bug reproduced | No actual quality assertion; only pre-download claim handling. |

**Failures/limits reported honestly:**

- All anchors (`A` 0.12/0.48, `W` 1.8/4.0, halo 0.04/0.16, noise 2.5/15, tone 0.10/0.07, moire 0.10/0.30, block 0.06/0.20, ringing 0.04/0.16, clipping 0.55/0.60, range 120/220, weights, `UPGRADE_DELTA=300`, `REGRESSION_MAX=12`) are uncalibrated engineering hypotheses. No authorized real manga fixtures or subjective reader panel were used; the tests prove the rule arithmetic and fail-safe decisions only.
- No-reference metrics can be gamed by sharpening/hallucinated detail, and good-looking line art can score low on smooth gradients; BRISQUE-style no-reference quality is itself recognized as difficult (sources below). The `W` upscale proxy cannot prove AI upscaling if the upscaler sharpens edges.
- The conflicting-metrics guard may over-block real upgrades because scans legitimately trade grain/sharpness slightly differently; owner review is intentional, and the constants need calibration.
- Crop/full-bleed detection, FFT moire on hatching/panel lines, clipping on solid ink, and denoise detection on line-art-only pages all have known false-positive/false-negative modes. None alone justifies deletion or automatic replacement.
- A deterministic sample can miss a local defect (one missing/cropped/bad page); therefore sampled profiles can never auto-upgrade. Full measurement of every page is required for high confidence.
- Page order cannot be proven from pixels alone for a lone candidate; archive/ComicInfo order is a claim unless verified by metadata or fingerprint alignment against a trusted reference. OCR/text extraction is not assumed.
- Reproducibility depends on pinned decoder/libvips/FFT versions and deterministic implementation; platform differences in floating point must be quantized/serialized as specified, and tool version is part of the profile key.
- Claims are not harmless if promoted to scores: the old heuristic's `v2` volume misclassification was reproduced, showing how text tags can misrank without any page evidence.

## 6. Implementation contract for the selection agent

This is a proposed seam, not code in this commit. Keep all existing movie/TV/comic ranking, edition priority, acquisition authorization, coverage planning and media-protection rules intact.

### 6.1 Pure module boundary

Propose `packages/core/manga-quality.ts` (name may be adjusted by the implementer; no changes to that file here) with pure, deterministic exports:

- `MANGA_QUALITY_POLICY = "manga-quality/1"`.
- `extractMangaClaims(listing: { name: string; provider: string; ... }): MangaQualityClaimEvidence` - extracts only claim tags (`digital`, `volume`, `batch`, `lossless`, `aiUpscale`, `denoised`, language/RAW, chapter/volume ranges) for warnings/attempt ordering; never a numeric measured score.
- `normalizeMangaPageGeometry(page: DecodedPageGeometry): PageEquivalentGeometry[]` - margin trim and spread split rules of Section 3.2; pure and unit-tested.
- `assessMangaQuality(input: MangaQualityEvidence): MangaQualityAssessment` - applies gates, confidence, formulas, flags. For `measurement === undefined` returns `{ status: "claim-only", score: undefined, confidence: "claim", reasons }`; for failed gates `{ status: "ineligible", score: undefined, failedGates }`.
- `compareMangaQuality(installed: MangaQualityAssessment | undefined, candidate: MangaQualityAssessment): MangaQualityComparison` - implements Section 3.5, returns `{ decision: "upgrade" | "keep" | "review" | "reject" | "install" | "not-comparable", gain?, regressions?, reasons, preservesInstalled: true, automatic }`.
- `mangaQualityDecisionKey(assessment/evidence)` / canonical hash helper for stable tie-breaks and profile hashes. Use `node:crypto` SHA-256 on canonical serialized evidence.

Keep the measurement adapter separate from the ranker (for example `packages/core/manga-quality-measure.ts` or worker-side module owned by backend): it consumes only authorized, integrity-checked quarantine bytes, decodes with pinned `sharp`, computes raw measurements and hashes, and returns plain data. It must not download, publish, delete, or decide authorization. The ranker must not read/write the filesystem, DB, network or environment.

### 6.2 Persistence and coordination with `6e74b1f`

- Add immutable, append-only quality evidence/profiles (e.g. table `manga_quality_profiles`) keyed by policy version + artifact file SHA-256 + edition id + unit range/coverage + measurement scope, storing gates, metrics, tool versions, source/provenance, confidence, flags, score and reasons. Never edit old profiles; a policy/tool change creates new versions and cannot be compared across versions.
- **Do not reuse `EditionInput.quality` (0..100 feed preference) as the measured score**, and do not write measured scores into `editions.quality` or change `chooseEditions()`/`coverage()` semantics silently. If the reader-facing preferred edition must reflect measured quality, add an explicit separate preference/evidence field or query and migrate `upgrade_available` deliberately; keep existing feed `quality` behavior for coverage/edition compatibility. `releases.ts:802`'s integer comparison is not a measured-quality signal.
- **Coordinate with `6e74b1f`** (`packages/core/manga.ts`, `manga_intents`, `requests.ts`, `collection-commands.ts`, migration `0105_manga_intents.sql`): quality assessment consumes `planMangaCoverage()` output only as eligibility/completeness context (`publicationVerified`, `desiredUnits`, `installedUnits`, `installedByUnit`, `missingUnits`); it must never invent publication totals, mark pending/missing units present, expand a volume coverage, or change intent scope (`series`, `chapter`, `sample`, `latest`, `future`). `MangaAssetEvidence`/`installedByUnit` remain coverage-only; optional linking to a separate quality profile is acceptable only additively and must not alter `planMangaCoverage()` results or dedup rules for overlapping volumes/chapter files. Do not edit `6e74b1f`-owned files in the same change without lead coordination; add a separate module and tests first.
- Existing assets are unique per `(title, season, unit)` and `sources` is one row per asset with unique hash. Preserving old installed files therefore needs an explicit design before automatic replacement: add a new verified artifact/revision record (or edition/preferred pointer) rather than overwriting `assets.filename`/`assets.hash`, `sources`, or on-disk files. A durable decision record should reference installed hash, candidate hash, policy profile ids, decision, reasons and time. Chapter `progress` rows stay unchanged. New upgrade publication follows existing integrity, storage/volume-verification, quarantine and scan pipelines; no destructive conversion, no automatic deletion, no Plex impact.
- Existing `selection.ts` manga `qualityDetails()` should stop treating listing tags as measured quality: return explicit claim-only/ranking explanation (`band: "claim"` or equivalent) and never a measured score; integrate measured profile score only when a stored/measured assessment exists for the candidate artifact. `decide()` must not allow a claim score to outrank a measured profile or trigger a replacement; keep its existing deterministic tie-breaks for non-quality fields. Keep `inspect()` language/coverage/spin-off gates and existing `packManga`/pack chapter rules. Add the upgrade comparison in the worker/release flow only where installed hashes and self-owned files are verified; never compare an unmeasured listing against installed bytes.
- Report/explain decisions with `policyVersion`, evidence level (`claim`/`measured`/`ineligible`), confidence, failed gates, score gain, regressions and flags. Do not surface "best scan" or playback/quality claims without measured evidence; claim-only candidates are only attempt priority.

### 6.3 Evidence and result shapes (suggested)

```ts
type MangaQualityAssessment = {
  policy: "manga-quality/1";
  status: "claim-only" | "ineligible" | "measured";
  confidence: "claim" | "none" | "low" | "medium" | "high";
  gates: {
    identity: boolean;
    languageEnglish: boolean;
    editionEquivalent: boolean;
    coverageComplete: boolean;
    pagesComplete: boolean;
    integrityValid: boolean;
    pageOrderVerified: boolean;
    provenanceHash: boolean;
  };
  failedGates: string[];
  evidenceLevel: "claim" | "measured" | "ineligible";
  scope?: "full" | "sample";
  sample?: { selectedPageEquivalents: { unit: number; index: number }[]; seedHash: string };
  criteria?: { name: "detail" | "native" | "tone" | "clean" | "codec" | "range" | "framing"; weight: number; value: number }[];
  score?: number; // integer 0..10000, only when status === "measured"
  flags: string[];
  reasons: string[];
  profileHash?: string; // SHA-256 of canonical serialized evidence including tool versions
};

type MangaQualityComparison = {
  decision: "upgrade" | "keep" | "review" | "reject" | "install" | "not-comparable";
  gain?: number;
  regressions?: { name: string; delta: number }[];
  reasons: string[];
  automatic: boolean;
  preservesInstalled: true;
};
```

Evidence must record `fileSha256`, entry hashes/sizes, edition id/coverage mapping, page count, valid page count, measurement scope, selected pages, `sharp`/libvips/FFT versions, content boxes, per-page metrics/aggregates and claim tags. Same bytes + same tool/policy versions + same sampling seed must produce byte-identical canonical JSON/profile hash and identical decisions regardless of input array order/time.

### 6.4 Acceptance cases for the selection agent

Unit tests (`tests/manga-quality.test.ts` or equivalent) using synthetic measurement profiles and synthetic geometry, no media/network/DB needed:

1. Native vs 2x upscale: native 9387 beats upscale 7077; upscale flagged; `keep` installed; no claim from listing tags can displace native.
2. Oversharpen: halo discount lowers detail/clean; `keep`; flag `halo`.
3. Destructive denoise: low noise + lost `T` gives tone/clean penalty, flag `denoise-suspect`, `keep`.
4. Recompression: PNG container with block/ringing pixels gets codec penalty, flag, `keep`; high-quality JPEG vs lossless native has no container bonus and near-tie `keep`.
5. Spread/margins: 2-page spread split into two page-equivalents, `hEq` per half equals single page height; margins trimmed; landscape page without gutter not split; spread does not get double resolution.
6. Missing page, corrupt image/CRC, non-English, incomplete/unknown coverage, distinct edition: `ineligible`/`reject`, never `upgrade`; no score invented.
7. Conflicting metrics: overall gain >=300 but criterion regression < -12 (tone or codec test) returns `review` with regression reasons and keeps installed; new critical flag returns `review`.
8. Unverified/claim-only listing or installed claim-only baseline: `claim-only`, no score, `review`, no upgrade; old `[Digital]`/`v2`/`v03` tags never produce measured score and `v2` is not treated as volume in new claim extraction (if legacy code still scores it, document as old behavior only).
9. Genuine high-confidence full native candidate with gain >=300 and no regression returns `upgrade` (automatic only if existing authorization/storage checks pass); sampled/medium/low/archive-order candidate returns `review`.
10. Stable ordering: same candidates in reversed/shuffled order yield same assessment hashes, same winner; equal scores incumbent wins; gain 70 < 300 returns `keep`.
11. Installed preservation: simulated successful upgrade publishes new verified artifact/profile while old file/hash/source rows and `progress` remain; failure rolls back only new artifact; identical hash reuses artifact; no delete/overwrite.
12. Coordination with `6e74b1f`: `planMangaCoverage()` outputs unchanged by presence/absence of quality profiles; quality profile never fills `missingUnits`/`publicationVerified`/`caughtUp`; intent parsing/scopes unchanged; volume mapping coverage still requires verified edition/file evidence; append-only profile keyed by policy/version; different policy versions not compared.
13. Determinism/reproducibility: same synthetic bytes and pinned tool version produce identical profile JSON/hash/assessment; changing policy/tool version requires new profile and no cross-version score comparison.
14. Integration boundary: movie/TV/comic ranking and `EDITIONS.md` behavior unchanged; `sharp` decode bounded and only on authorized quarantined bytes; no download/delete/merge/push in ranker; media writes go through existing verified storage path.

## 7. Implementation notes and local chapter 100 findings (22 December 2026)

The policy above is implemented in two new modules; no selection/search/ranking integration, migration, service, torrent, DB or media write is performed here. `packages/core/manga-quality.ts` is pure policy (claims, geometry, gates, formulas, flags, deterministic comparison, sampling selector, fingerprint alignment, canonical keys/hashes). `packages/core/manga-quality-measure.ts` is the in-memory measurement adapter using the pinned local `sharp`/libvips decoder and yauzl/CRC bounds. It consumes authorized bytes, never reads/writes files/DB/network/environment inside the module, returns no page image bytes, and applies hard gates before any score exists. Installed files are never deleted, overwritten, renamed or truncated; `compareMangaQuality()` only returns a recommendation with `preservesInstalled: true`.

### 7.1 Exported interfaces

```ts
// pure policy (packages/core/manga-quality.ts)
MANGA_QUALITY_POLICY; UPGRADE_DELTA; REGRESSION_MAX; MANGA_QUALITY_CRITERIA;
extractMangaClaims(listing): MangaQualityClaimEvidence;
rankMangaListing(listing, options?): MangaListingRank; // claim-only, score: undefined, canAutoUpgrade: false
compareMangaListingRanks(a, b): number;
normalizeMangaPageGeometry(page: DecodedPageGeometry): PageEquivalentGeometry[];
assessMangaQuality(evidence: MangaQualityEvidence): MangaQualityAssessment;
compareMangaQuality(installed | undefined, candidate): MangaQualityComparison;
rankMangaAssessments(candidates); compareMangaCandidates(a, b);
alignMangaPageFingerprints(reference, candidate, threshold?): MangaFingerprintAlignment;
selectMangaSamplePageEquivalents is exported by the measure module;
mangaQualityTieBreakKey(input); mangaQualityCanonicalJson(value); mangaQualityCanonicalHash(value);

// measurement adapter (packages/core/manga-quality-measure.ts)
measureMangaQuality(input: MangaQualityMeasureInput): Promise<{
  assessment: MangaQualityAssessment;
  evidence: MangaQualityEvidence;
}>;
selectMangaSamplePageEquivalents({ editionId, fileSha256, chapters });
naturalCompareMangaPath(a, b);
```

`measureMangaQuality()` accepts either `archive: { bytes, fileSha256?, unit?, entryUnits?, logicalPageCounts? }` (in-memory CBZ with CRC/size/entry-name checks; release names such as `[web] (VIZ){LQ}` are accepted, traversal/unsafe paths rejected) or `pages: { unit, name, bytes, sha256?, logicalPages? }[]` plus honest `edition`, `identity`, `target.units`/`target.manifest` (`pageCount` physical entries; optional verified `logicalPageCount`), `pageOrder`, `provenance`, optional `fingerprintReference` and `scope: "full" | "sample"`. `identity`/`edition`/`pageOrder` accept an optional explicit `contradiction: true`; otherwise missing/unverified facts are unknown and verified contradictions are explicit. Evidence records `fileSha256`, entry hashes/sizes, tool versions, physical/logical counts, geometry, per-page metrics/fingerprints and aggregate metrics. `profileHash` hashes canonical evidence without untrusted listing claims. No page buffers/encodings are returned or logged.

**Gate and decision contract.** Every gate has a `gateStates` value `"pass" | "unknown" | "contradiction"`; `failedGates` lists every non-pass gate for compatibility, plus `unknownGates`/`contradictionGates`. Unknown/unverified gates produce `status: "unverified"` (no score) and `compareMangaQuality()` returns `review` (never `reject` solely for missing proof, never automatic upgrade). Explicit contradictions or integrity failures (verified non-English, distinct/unmapped-conflict edition, missing/extra page or unit manifest contradiction, reordered/fingerprint-mismatched order, corrupt/CRC/decode/limit failure, hash mismatch) produce `status: "ineligible"` and `reject`. Authorized first intake (`installed` absent) does not require an installed comparison baseline/fingerprint reference; a complete high-confidence measured candidate with no critical flags returns `install`. Critical flags `upscale-suspect`, `halo`, `compression-artifacts` (blockiness) and `clipping` block automatic install/upgrade; provisional `moire`, `crop-risk`, `denoise-suspect` and `ringing-suspect` are advisory flags only (still scored/reported but never the sole automatic blocker). A `sample` profile is capped at `medium`; archive-order-only at `low`; full-bleed spread logical counts from labels/verified evidence cap measured confidence at `medium` (art is never split by aspect guess). Only full + all gates pass + high confidence + no critical flags can be `automatic`. Non-measured assessments also carry canonical `tieBreakKey`/`tieBreakHash` and deterministic ordering. All anchors/weights remain uncalibrated hypotheses.

Implementation interpretations and bounds: halo is measured on the native content grid (before Lanczos normalization) with guards for flat plateau ends and single-step edges; moire ignores local spectral maxima below 5% of dominant peak power; edge-width requires distinct low/high plateau ends; `midContrast = -1` is the no-midtone sentinel and is excluded from unit/overall aggregation unless all pages/units are sentinel; crop-risk counts pages touching 1–3 original sides when a sibling has a paper border (full-bleed pages recorded as `bleed`). Claims distinguish series/run year `(2023)` before a chapter marker from publication year `(2025)` after the unit/real Nyaa filename, parse real names like `Kagurabachi 100 (2025) (Digital) (LuCaZ).cbz` to series `Kagurabachi`/unit `100`, honor `listing.language`/`listing.category` with conflict warnings, and treat `Chapter 98 - v2`, `Chapter 98 (v2)` and `v2 Chapter 98` as revision claims rather than volumes while standalone `v03`/`v04 (Chapters 20-30)` remain volumes. Physical image entries are separate from logical counts; full-bleed spreads use explicit page labels (`p002-003`, `002-003`) or verified `logicalPages`/`logicalPageCounts` without splitting art. Bounds (`MANGA_QUALITY_LIMITS`): ≤500 entries, ≤16 MiB/entry, ≤480 MiB expanded/aggregate bytes, ≤24 Mpx per image, ≤20 aspect ratio before decode, ≤16 Mpx normalized output before resize, ≤240 Mpx aggregate decoded pixels across both decode passes (full/sample); exceeding array count/bytes or media limits returns bounded ineligible errors (or `MANGA_QUALITY_LIMIT` for oversized input arrays).

### 7.2 Actual read-only local chapter 100 comparison

Run locally against the two staged CBZs identified by the private recovery note after verifying ExtHDD enrollment and matching staged sizes/SHA-256 locally. No services, DB, torrent actions, network fetches or media writes were performed; local paths, private note content and pages were not committed. `tests/fixtures/kagurabachi-quality.json` contains the sanitized aggregate findings.

- **Independent alignment** (32×32 grayscale normalized correlation, monotonic greedy matching): 17/17 entries matched, monotonic, correlation `0.9998–1.0`; format pairs 15 `jpeg→jpeg` + 2 `png→jpeg`. 1r0n has one unmatched extra pure-white blank JPEG page (784×1145, min=max=255, std=0) inserted after its page 000. It is retained in full-archive metrics/logical count, never silently discarded.
- **Actual pixel differences**: 15 shared single-page JPEG pairs have zero decoded pixel difference (MAE 0, max 0). The two PNG-vs-JPEG double-page entries differ by MAE `2.1853`/`2.048`, max absolute difference `40`/`44`, PSNR `35.34`/`35.85 dB`, changed-pixel fraction `0.4162`/`0.4128` on flattened 8-bit sRGB pixels. No format/container bonus is applied.
- **Physical vs logical counts**: LuCaZ has 17 physical image entries, 2 full-bleed spread entries (explicit `p002-003`/`p016-017` labels) and 19 logical pages; 1r0n has 18 physical entries, 2 spread entries and 20 logical pages (including the extra blank). Because these full-bleed double-page entries have no uniform paper gutter, the geometry keeps each as one page-equivalent (17/18 geometry page-equivalents) and never guesses by aspect or splits art; logical count comes from explicit labels/verified evidence.
- **Full unmodified archive policy result**: both LuCaZ and 1r0n have `status: "unverified"`, `confidence: "none"`, `score: undefined`, `unknownGates`: `languageEnglish`, `editionEquivalent`, `coverageComplete`, `pagesComplete`, and `contradictionGates: []` (English/edition are claim-only in-artifact and no verified unit/page manifest is present; no explicit contradiction/integrity failure). `compareMangaQuality()` therefore returns `review` in both directions, `automatic: false`, `preservesInstalled: true`, `gain: undefined` — no score invented and no automatic replacement.

Aggregate metrics were still recorded as bounded evidence (medians over page-equivalents; not a score):

| Group | Archive | acutance | hEq | edgeWidth | toneT | moireM | noiseN | haloH | blockinessB | ringingR | contrastRange | midContrast | whiteClip | blackClip | cropRisk |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Full unmodified | LuCaZ | 0.2947 | 1145 | 1.6564 | 0.0553 | 3.9985 | 0 | 0.0398 | 0.0860 | 0.1485 | 255 | 191 | 0.4575 | 0.1620 | 0.6078 |
| Full unmodified | 1r0n (incl. extra blank) | 0.2941 | 1145 | 1.6637 | 0.0561 | 3.9150 | 0 | 0.0403 | 0.0815 | 0.1484 | 255 | 191 | 0.4562 | 0.1591 | 0.5741 |
| Aligned shared entries | LuCaZ | 0.2947 | 1145 | 1.6564 | 0.0553 | 3.9985 | 0 | 0.0398 | 0.0860 | 0.1485 | 255 | 191 | 0.4575 | 0.1620 | 0.6078 |
| Aligned shared entries | 1r0n | 0.2947 | 1145 | 1.6594 | 0.0553 | 3.9985 | 0 | 0.0407 | 0.0860 | 0.1485 | 255 | 191 | 0.4549 | 0.1620 | 0.6078 |
| Singles (15) | LuCaZ = 1r0n | 0.2934 | 1145 | 1.6564 | 0.0507 | 3.9985 | 0 | 0.0407 | 0.0932 | 0.1482 | 255 | 191 | 0.4575 | 0.1561 | 0.6889 |
| Spreads (2 PNG vs 2 JPEG) | LuCaZ | 0.3171 | 1145 | 1.6500 | 0.0620 | 4.3162 | 0 | 0.0281 | 0.0021 | 0.1749 | 255 | 191 | 0.3172 | 0.3848 | 0 |
| Spreads (2 PNG vs 2 JPEG) | 1r0n | 0.3202 | 1145 | 1.6955 | 0.0637 | 4.4443 | 0 | 0.0357 | 0.0110 | 0.1876 | 255 | 191.5 | 0.2900 | 0.3641 | 0 |
| Extra blank page (1r0n only) | 1r0n | 0 | 1145 | 1.8000 | 0.1000 | 0 | 0 | 0 | 0 | 0 | 0 | -1 | 1.0000 | 0 | 0 |

**Observed policy limitations / uncertainty:** (1) Full-bleed 1568×1145 double-page entries have no qualifying uniform paper gutter; explicit labels/verified logical counts count 2 logical pages without guessing aspect or splitting art. Geometry page-equivalents remain 17/18 (chapter 100) and 16/16 (chapter 120), while logical counts are 19/20 and 19 (with verified labels/override). (2) Provisional moire/crop-risk/ringing/denoise flags are advisory only and uncalibrated on real manga; observed metrics (moire proxy ≈4.0, cropRisk ≈0.57–0.61, ringing ≈0.15) demonstrate false-positive risk on halftones, dark/full-bleed pages and panel borders; they are reported for review/calibration and never the sole automatic blocker. (3) English/edition metadata is absent in-artifact; listing English category/tags and `Digital` remain claims. (4) 15/17 shared entries are pixel-identical; there is no measured quality winner among shared content, and the spread PNG-vs-JPEG difference is encoding, not a container bonus.

### 7.3 Chapter 120 equality control and separate Flash acceptance

Local read-only comparison of original vs normalized-installed chapter 120 CBZ (after both PowerShell shells verified the enrolled ExtHDD): ExtHDD enrollment and both artifact hashes matched the recovery note; 16/16 image payload hashes were identical in the same order (internal filenames differ). Measurement produced identical aggregate metrics, geometry (ignoring names), per-page metrics and fingerprints; both assessments were `unverified` on unknown language/edition facts with `score: undefined`, and profile hashes differ only because outer artifact hashes/names differ. Original internal labels carry 3 spread ranges giving 16 physical entries / 19 logical pages / 3 full-bleed spreads; normalized names lose labels (`0004.png` etc.) so raw logical count is 16, while passing explicit verified `logicalPageCounts` for the normalized copy restores logical count 19 with equal metrics and fingerprints. Observed aggregate metrics: acutance `0.2812`, hEq `1145`, edgeWidth `2.3636`, toneT `0.0862`, moireM `8.3747`, noiseN `0`, haloH `0.0886`, blockinessB `0.0186`, ringingR `0.2494`, contrastRange `255`, midContrast `188.5`, whiteClip `0.2773`, blackClip `0.1115`, cropRisk `0.0833`.

Separate Flash acceptance can run on a locally held chapter 120 CBZ without emitting pages by compiling to a private `--outDir` (not shared `dist`) and calling the module with bytes read read-only by the harness; the module prints/returns only aggregate metrics, gates, hashes, flags, physical/logical counts and fingerprints:

```ts
const bytes = readFileSync(localCbzPath); // read-only in caller; module never reads files
const { assessment, evidence } = await measureMangaQuality({
  archive: { bytes, unit: 120 },
  listing: { name: "Kagurabachi 120 (2026) (Digital) (LuCaZ).cbz", provider: "nyaa", id: "public-id", infoHash: "public-info-hash" },
  edition: { editionId: "verified-edition-id", targetEditionId: "verified-edition-id", language: "en", languageVerified: false, equivalentToTarget: false },
  identity: { verified: true, series: "Kagurabachi", year: 2023 },
  target: { units: [120] },
  provenance: { provider: "nyaa", source: "nyaa", infoHash: "public-info-hash" },
});
console.log({ policy: assessment.policy, status: assessment.status, confidence: assessment.confidence,
  score: assessment.score ?? null, gateStates: assessment.gateStates,
  unknownGates: assessment.unknownGates, contradictionGates: assessment.contradictionGates,
  criticalFlags: assessment.criticalFlags, advisoryFlags: assessment.advisoryFlags,
  physicalEntryCount: evidence.measurement?.physicalEntryCount,
  logicalPageCount: evidence.measurement?.logicalPageCount,
  metrics: evidence.measurement?.metrics ?? null, toolVersions: assessment.tools });
```

Honest verification facts must be supplied in `edition`/`target.manifest`/`pageOrder` before any high-confidence score or automatic decision can exist; otherwise the result stays unverified/claim-only/review (no score, no auto upgrade) and preserves installed media. Run `tests/manga-quality.test.ts` offline for deterministic in-memory pixel fixtures and the economical regression matrix (real Nyaa/claims parsing, publication vs series year, language/category conflicts, v2 variants vs volumes, unknown vs contradiction gates, first-intake/critical/advisory flags, upscale, compression/PNG wrap, gutter and full-bleed spread counts, line art, clipping, denoise/halo, conflicts, ties/non-measured tie keys, midContrast sentinel aggregation, sampling, fingerprints, bounds/aspect/normalized/aggregate pixels, equality/reproducibility and installed preservation).

## Sources

All URLs below were fetched and read on 22 December 2026 while preparing this proposal; claims are attributed to the linked page and quoted terms are from it. The ISO catalogue page returned HTTP 403 and is intentionally not cited as verified content; FADGI/LoC pages are used for the standards context.

1. **FADGI, Technical Guidelines for Digitizing Cultural Heritage Materials, 3rd Edition (approved 10 May 2023)** - https://www.digitizationguidelines.gov/guidelines/digitize-technical.html (guidelines page; links the 3rd-edition PDF). Used for: digitization quality is evaluated with imaging best practices/targets, not a single nominal number.
2. **FADGI Still Image Conformance & Testing Software (OpenDICE and AutoSFR)** - https://www.digitizationguidelines.gov/guidelines/digitize-OpenDice.html . Used for: AutoSFR measures the actual resolution present in images and aids appropriate scanning resolution; OpenDICE/measurement validity depends on input targets.
3. **Library of Congress, Recommended Formats Statement - Still Image Works** - https://www.loc.gov/preservation/resources/rfs/stillimg.html . Used for: preferred digital photographs "Highest resolution available, not rescaled or interpolated"; uncompressed preferred and lossless compression/lower compression ratios acceptable; DWT preferred to DCT. Scope is still-image preservation, not manga ranking, so used only as principle support.
4. **Library of Congress, Sustainability of Digital Formats: JPEG Image Encoding Family (fdd000017)** - https://www.loc.gov/preservation/digital/formats/fdd/fdd000017.shtml . Used for: lossy JPEG modes use DCT on 8-by-8-pixel minimum coded units (MCU) blocks and variable quality parameters; JPEG does not work well with bitonal/palette-color images; for lossy-only sources JPEG is acceptable as an access format while uncompressed/lossless masters are preferred. Basis for 8x8 blockiness/ringing heuristics and "container is not quality".
5. **Library of Congress, JFIF/JPEG File Interchange Format 1.02 (fdd000018)** - https://www.loc.gov/preservation/digital/formats/fdd/fdd000018.shtml . Used for: JPEG/JFIF is a wrapper around JPEG encoding, whose other profiles include lossless extensions; file extension/container alone says nothing about pixel fidelity.
6. **W3C, Portable Network Graphics (PNG) Specification (Third Edition), W3C Recommendation 24 June 2025** - https://www.w3.org/TR/png-3/ . Used for: PNG is a lossless raster format; lossless container alone does not repair prior lossy origin.
7. **sharp (libvips) API documentation** - resizing/kernels and Lanczos: https://sharp.pixelplumbing.com/api-resize ; input metadata/stats (including JPEG `chromaSubsampling` and dimensions): https://sharp.pixelplumbing.com/api-input ; operations (sharpen, median, blur, normalise): https://sharp.pixelplumbing.com/api-operation . Used for: deterministic pinned decoder/resampling/resize kernel (`lanczos3`), metadata/statistics and operation references in the proposed measurement adapter.
8. **OpenCV 4.x documentation, Image Filtering** - https://docs.opencv.org/4.x/d4/d86/group__imgproc__filter.html . Used for: Sobel/Laplacian filter definitions underlying acutance and edge metrics.
9. **Mittal, A., Moorthy, A. K., & Bovik, A. C. (2012), "No-Reference Image Quality Assessment in the Spatial Domain", IEEE Transactions on Image Processing 21(12), 4695-4708** - https://doi.org/10.1109/TIP.2012.2214050 (DOI verified; citation metadata resolved). Used for: no-reference image quality assessment is an active modeling problem; proxy metrics are not ground truth.
10. **Varga, D. (2020), "Comprehensive evaluation of no-reference image quality assessment algorithms on authentic distortions", arXiv:2011.07950** - https://arxiv.org/abs/2011.07950 . Used for: NR-IQA predicts quality without a pristine reference, relies on heuristic/ML models evaluated against perceptual databases, and performance depends on algorithm/distortion type; supports treating the thresholds here as provisional heuristics requiring calibration.

Repository evidence used: [docs/REQUIREMENTS.md](REQUIREMENTS.md), [docs/MILESTONES.md](MILESTONES.md), [docs/DECISIONS.md](DECISIONS.md), [docs/EDITIONS.md](EDITIONS.md), [packages/core/selection.ts](../packages/core/selection.ts), [packages/core/releases.ts](../packages/core/releases.ts), [packages/core/books.ts](../packages/core/books.ts), [packages/core/book-feed.ts](../packages/core/book-feed.ts), [tests/book-feed.test.ts](../tests/book-feed.test.ts), and commit `6e74b1f` (`packages/core/manga.ts`, `tests/manga-coverage.test.ts`, `migrations/0105_manga_intents.sql`, `packages/core/requests.ts`, `packages/core/collection-commands.ts`).
