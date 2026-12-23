# Edition selection and prioritization

## Priority (movies and TV, anime excluded)

1. Criterion 4K
2. Criterion (non-4K)
3. Edition-matching releases (when a preferred edition is set), ranked by technical priority
4. Non-matching releases, ranked by technical priority

Within a band, technical priority is: Criterion 4K > Criterion (non-4K) > 4K HDR Dolby Vision (DoVi/DV/Dolby Vision tags) > 4K HDR (HDR10) > bitrate (file size as proxy). After quality (and audio-preferences/cut tiebreaks), seeder count is graded: more seeders win ties, while zero-seeder releases stay last regardless of quality.

Criterion is the absolute pinnacle. If a Criterion edition exists, no edition research is needed and it outranks everything else, including an edition-matching 4K HDR release.

## Edition override

`Target.edition` (packages/core/selection.ts) holds an optional preferred edition string. When set, `queries()` searches that edition first, and `quality()` ranks releases whose name contains every token of the edition above releases of other editions (except Criterion, which always wins).

## Future feature — automatic best-edition research (not implemented)

Before search, research the best edition of the requested movie when multiple editions exist (for example Blade Runner cuts, Kingdom of Heaven cuts, or The Matrix color-graded versions). Also consider fan-made editions: open matte versions, fan-made HDR conversions, and similar community releases. Populate `Target.edition` with the chosen edition, then search it with the technical prioritization above. Criterion skips this research entirely.

## Bitrate from the torrent description

1337x uploaders often put the bitrate in the torrent description rather than in the title. The current ranking uses the total file size (`Hit.bytes`) as the bitrate proxy for the sub-4K-HDR band. A future enhancement should fetch the 1337x detail description to extract the explicit bitrate and prefer it over the size proxy when available. Same-title comparisons make size a reasonable proxy today, but different cuts/runtimes, extra audio/subtitle tracks, and box sets can distort it.
