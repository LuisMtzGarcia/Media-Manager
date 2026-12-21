# Dolby Vision on Infuse via Jellyfin

## Status and boundary

This is a plan only. It changes no code, media, services, device settings, network configuration or firewall. `packages/core/video.ts` remains unchanged. Existing compatibility decisions stay in force. Profiles 5 and 8.1 are preserved, Profile 7 is held for review and unsupported or unknown Dolby Vision is held.

The target is Infuse Pro on Apple TV 4K through Jellyfin on the trusted private LAN, with the LG G5 OLED as the display. Requirements §12 remains authoritative. Direct playback, Dolby Vision, HDR10 fallback and Atmos are not verified by metadata, a Jellyfin HTTP 206 response or library visibility. Record physical device observations separately. Keep Plex and existing media untouched.

## Preflight

- Confirm the owner-approved target stack before testing. Record the exact Apple TV model, tvOS version, Infuse version, LG model and firmware, HDMI path, Jellyfin version, audio path and Infuse Dolby Vision setting. Support is device and OS dependent.
- Verify the enrolled ExtHDD identity before any write. Check free space for the full source, a full candidate and a working margin. If space or identity is uncertain, stop. Never use system temporary storage for generated media.
- Hash the source SHA-256 and record size, provenance and owner authorization for the exact file. Read-only inspection uses ffprobe, MediaInfo and mkvmerge. Confirm local versions and capture them in the report. Local tools are dovi_tool 2.3.4 and mkvmerge 104.0. Before future execution, inspect the installed dovi_tool help for mode 2 and `convert --discard`, since the upstream README tracks `main`.
- Treat an ordinary SDR movie as an SDR control only. Do not rename, relabel, generate or promote it as a Profile 7 fixture. It cannot validate MEL, FEL, RPU conversion, Dolby Vision signalling or Dolby Vision playback. If the owner has not supplied an authorized real Profile 7 source, the Profile 7 and conversion path stays blocked as awaiting an authorized Profile 7 fixture. Synthetic probe tests may exercise report branches but are not real Profile 7 media evidence.
- Confirm Jellyfin access for the dedicated non-admin viewer account on an owner-approved private binding scoped to the Apple TV. Do not expose services publicly or use loopback from another device. Use an isolated test library or approved test path where possible. Keep existing libraries, real library items and Plex unchanged.

## Profile and RPU policy

Inspect Dolby Vision fields from ffprobe, MediaInfo and mkvmerge, then inspect the RPU with dovi_tool in read-only analysis on verified storage. Cross-check profile, compatibility identifier, enhancement-layer presence, RPU presence, CM version and RPU coverage against frame count. Any disagreement, parse error, missing RPU or ambiguous enhancement layer is unknown and goes to quarantine. Never infer Dolby Vision from a filename.

| Classification | Action | Required handling and claim limit |
| --- | --- | --- |
| No Dolby Vision, including SDR | Preserve | Ordinary non-DV handling. Never counts as Profile 7 evidence. |
| Profile 5 | Preserve original | No RPU conversion, no discard and no Profile 8 rewrite. Test the original bitstream on the physical device. Do not assume an HDR10 fallback. |
| Profile 8.1 | Preserve original | Profile 8 with base-layer compatibility identifier 1. Keep the RPU intact. HDR10 fallback may be observed, but Dolby Vision requires the TV to show Dolby Vision. |
| Profile 7 MEL | Hold for owner review | Classify the enhancement layer as MEL and record RPU evidence. Only an approved candidate may use mode 2 conversion and EL discard. Disclose that the EL is discarded. Do not claim the candidate equals the original. |
| Profile 7 FEL | Hold for owner review | Classify the enhancement layer as FEL and record RPU evidence. Mode 2 conversion also removes luma/chroma mapping for FEL and discards EL information. Disclose loss of the enhancement layer, residual detail and mapping before any approval. |
| Unknown or unsupported | Quarantine | Includes unsupported profiles, Profile 8 values other than 8.1, inconsistent probes, malformed or absent required RPU data and uncertain MEL/FEL status. Keep out of Jellyfin libraries and run no conversion. |

Profile 7 is not converted merely by remuxing the container. Converting its RPU and discarding the enhancement layer changes the video bitstream and is a disclosed loss, not a lossless remux. Do not use Profile 5 conversion modes or synthesize Dolby Vision metadata.

## Non-destructive workflow and timestamps

1. Inspect the source in place without writing beside the original. Produce a read-only classification report and a proposed candidate plan. State whether the action is preservation, container-only remux or Profile 7 conversion with EL discard. List every discarded or changed element.
2. Obtain the first owner approval for candidate creation only. Bind it to the source hash, exact tool versions, proposed operation, disclosed losses, verified destination on ExtHDD and timestamp. This grants no source removal and no production library replacement. If hashes, tools, losses or destination change, stop and request fresh approval.
3. Create a new uniquely named candidate in staging with exclusive creation. Never overwrite the source, an existing candidate, a Jellyfin library item or a Plex file. For Profiles 5 and 8.1, do not run RPU conversion. If an approved container-only remux is ever needed, use mkvmerge 104.0 stream copy and keep video and subtitles unchanged.
4. For an approved Profile 7 candidate, use dovi_tool 2.3.4 with the verified mode 2 conversion and EL discard path. Mux the converted video with mkvmerge 104.0. Copy the original audio, subtitle, attachment and chapter content using original stream copy and preserve language tags, titles, flags, dispositions and metadata. Do not transcode video or audio.
5. Preserve media timing explicitly. Raw HEVC extraction drops Matroska timestamps, so export the original video track timestamps and apply them to the converted track. Do not let mkvmerge substitute a default frame duration. Verify first and last video timestamps, total duration, frame count, chapter starts, and audio and subtitle packet timing against the source. Any unexplained gap, offset, drop, duplicate or delay fails verification.
6. Verify the candidate before publication. Confirm Profile 8.1 and base-layer compatibility identifier 1 for a converted candidate, EL absent, RPU parseable and aligned with the video frame count, probe agreement, copied tracks present, duration and timestamps preserved, and SHA-256 recorded. A failed candidate stays quarantined and is not served by Jellyfin.
7. Record UTC ISO 8601 timestamps for creation, approval, verification and each physical observation. Report freshness and expiry for approvals. A changed source hash, output hash, verification result, tool version or expired or revoked approval invalidates the decision.
8. Source removal remains disabled. Any later removal proposal requires a separate owner approval bound to the exact source and output hashes and a verified report, using the existing approval contract. No automatic conversion, deletion or overwrite command is added by this plan.

## Approvals and reports

Generate a private machine-readable JSON report per video and a concise human-readable summary. Keep credentials, tokens, private logs and unnecessary personal paths out of reports. Preserve the existing report fields and decisions. Add evidence for source and candidate hashes, tool versions, UTC event times, stream map, video and colour metadata, Dolby Vision profile and compatibility identifier, MEL or FEL evidence, RPU CM version and coverage, enhancement loss disclosure, timestamp checks, quarantine reasons, approval state and physical results.

Report `hardwareVerified` as false until an operator records real device playback. A passing metadata report or Jellyfin delivery is not device verification. Continue to distinguish implementations and synthetic tests from integration tests, real Profile 7 evidence and physical hardware verification. Do not imply Atmos preservation from generic E-AC-3. TrueHD remains a multichannel spatial fallback. Only a separately observed compatible device may support an Atmos claim.

## Physical playback and device matrix

Confirm the actual installed device stack first. The verified Infuse 7.7.2 release note describes expanded Profile 8 support including CMv4.0 and states that the highest support is on a 2022 Apple TV 4K with tvOS 17 or newer, with older devices likely a step down. Treat that as version and device context, not proof for the owner's Apple TV.

| Test row | Source requirement | Expected review focus |
| --- | --- | --- |
| SDR control | Existing authorized SDR control | Baseline playback only. Does not prove Dolby Vision. |
| Profile 5 | Authorized original | Preserve original. Record TV indication and whether playback works, falls back or fails. |
| Profile 8.1 | Authorized original, covering CMv2.9 and CMv4.0 where available | Preserve original. Distinguish Dolby Vision from HDR10 fallback. |
| Profile 7 MEL and FEL originals | Authorized real Profile 7 fixtures | Research observation only while held. Record actual device response and do not publish as ready. |
| Converted Profile 7 candidates | Verified candidate for each available fixture | Confirm direct playback and disclosed loss context. Keep original preserved. |
| Unknown Dolby Vision | Controlled quarantine case | Confirm the item is absent from Jellyfin libraries and never played. |

For every row record source and candidate hashes, device and app versions, UTC observation time, operator, actual TV and Infuse indications, result and failure detail with secrets removed. Confirm direct play rather than transcoding, picture and audio content, start, seeking near the beginning, middle and end, pause and resume, chapters, English and Latin American Spanish subtitle selection and sync, and audio sync. Reject or mark failed for black screen, wrong colours, unintended fallback, stalls or unverified signalled mode. Measure the actual LAN path and peak bitrate separately per [NETWORK](NETWORK.md). The PC Ethernet link has been 100 Mbps and the Apple TV is on Wi-Fi in another room, so a low-bitrate pass does not establish high-bitrate suitability. Mark M14 complete only after the owner accepts real physical results.

## Failure and rollback

- Any probe disagreement, unknown profile, missing or invalid RPU, uncertain MEL or FEL, insufficient space, changed hash, tool failure or stale approval fails closed. Hold or quarantine and publish nothing.
- An interrupted or invalid candidate remains outside Jellyfin with its failure report and staging identity. Do not resume a corrupt output or overwrite it. Retry from the untouched source only after review in a new staging path.
- A playback failure changes only the test record and access to the candidate. Keep the original and candidate intact, hide or disable only the isolated test library entry, and restore any owner-approved server or device settings from the pre-test record. Do not delete media to roll back.
- No rollback path touches Plex, existing production media or the preserved source. Quarantine and partial generated outputs stay on verified ExtHDD until the owner decides their disposition.

## Verified references

- [dovi_tool README](https://github.com/quietvoid/dovi_tool/blob/main/README.md). Verified mode 2 converts the RPU for Profile 8.1 compatibility and removes luma/chroma mapping for Profile 7 FEL. `convert --discard` discards the enhancement layer, with the documented example `dovi_tool -m 2 convert --discard file.hevc`.
- [Infuse 7.7.2 release note](https://community.firecore.com/t/infuse-7-7-2-now-available/48208). Verified expanded Profile 8 support including CMv4.0 and the stated Apple TV 4K and tvOS dependence. Confirm the installed app and target hardware before applying it.

## Implementation order

1. Extend packages/core/video.ts and its profile fixtures to distinguish unknown metadata from confirmed SDR. Store the tool versions, source hash, layer classification and proposed losses with each inspection.
2. Add a conversion job keyed by source hash, recipe and tool versions. Keep status in PostgreSQL and send only a job ID through BullMQ. Check for a verified candidate before starting a retry. Test duplicate delivery, power interruption, insufficient space and missing storage.
3. Add the comparison report and an explicit candidate selector to intake. Keep the original download approval intact. A decision to discard enhancement data is separate from download authorization. Leave source deletion disabled.
4. Exercise an authorized MEL sample first, then FEL. Compare the HDR10 base layer before and after conversion using decoded frame hashes. Record the Infuse result for each independently. Keep automatic conversion off until the device matrix passes.
