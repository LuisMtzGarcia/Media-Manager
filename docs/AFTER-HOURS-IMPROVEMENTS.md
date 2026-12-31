# After Hours improvements from the 11-step 3D-quality checklist

Proposal · 2026-12-31 · based on [the 11-step X checklist](https://x.com/natsume_aurlia/status/2138511625892294747) and a 12-worker source review

Status: research and proposal only. No application code, assets or Blender stages were changed.

## Bottom line

The checklist is aimed at general 3D games; After Hours is already stronger than the checklist's baseline in the places that matter most for a small offline store: deterministic Blender Python geometry, beveled hard-surface fixtures, a real Cycles irradiance bake, an offline single-file runtime and scripted Playwright checks. The best returns are not new engines or AI asset services. They are:

1. **Adopt now, low risk:** ACES tone mapping/exposure with before/after review; procedural PBR variation (roughness/grime/edge wear); a seeded collision bot with coverage, stuck and performance telemetry plus masked visual snapshots; selective HRTF audio for the radio and car, plus a procedural convolution reverb zone and occlusion filtering.
2. **Prototype next, measured and one at a time:** a Cycles AO bake on the existing rectangular bake charts; glTF quantization and WebP/atlas payload checks; KTX2 or Meshopt only if measured artifact/GPU-memory numbers justify the decoder overhead.
3. **Skip for After Hours:** Tripo/ElevenLabs MCP generation, SDF/Geometry Nodes for the hard-surface shop, high-poly retopology/normal-bake workflow, Rigify/IK rigs (no characters), Rapier/Jolt physics and destruction, runtime GTAO/SSAO, a WebGPU/TSL rewrite, full UnrealBloomPass, Draco, and FMOD/Wwise/ffmpeg processing.

The biggest visual wins are likely tone mapping, real surface variation and baked occlusion — all offline-friendly and much cheaper than adding a renderer rewrite or physics engine.

## Scorecard

| Step | Decision | After Hours fit |
| --- | --- | --- |
| 1. MCP specialized agents (Tripo, ElevenLabs, Blender) | **Skip** external generators; keep the scripted Blender pipeline | Tripo and ElevenLabs are keyed cloud services; the popular Blender MCP add-on is third-party. They conflict with offline single-file output, no generated cover art and browser-synthesized audio. |
| 2. Procedural modeling | **Keep current Python approach; skip SDF for now** | Blender 5.0+ has real SDF grids in Geometry Nodes, but they are OpenVDB voxel shapes suited to organic forms. The shop is metric boxes/rods and the bake expects rectangular quad charts. |
| 3. Retopology and baking | **Adopt AO bake prototype; skip retopo/high-to-low normal workflow** | Geometry is already low-poly and beveled. Cycles AO ignores scene lights and is independent of the lighting bake; it could add contact depth. A normal-map bake from a high-poly sculpt is not needed for boxes. |
| 4. PBR materials | **Adopt** | Solid-color Principled materials with scalar roughness dominate. Roughness variation, curvature-driven edge wear/grime and a little AO are the cheapest realism gains. Covers and signs stay untouched. |
| 5. Rigging and IK | **Skip** | No characters, skinned meshes, slopes/stairs or spring-bone hair/cloth. The first-person `Rig` already handles camera motion and collisions. Revisit only if an animated character is ever added. |
| 6. Lighting and post-processing | **Adopt ACES tone mapping; prototype only cheap selective bloom; skip GTAO and WebGPU rewrite** | Renderer defaults to `NoToneMapping`; ACES is a small change but requires retuning. Full bloom costs 13 extra float render targets, GTAO adds a second geometry pass and can double-darken baked lighting. |
| 7. Physics and destruction | **Skip** | Static two-department store; no destructible structures. Rapier compat is about 4.34 MB embedded WASM; a grid/BFS bot is enough for the static barrier map. |
| 8. Rendering optimization | **Adopt measurement first; keep merged batches; add BatchedMesh/LOD only where numbers demand** | Store geometry is already merged by group/material; the hub `web/room.ts` still creates many individual meshes. Instrument `renderer.info` and frame work before changing geometry. |
| 9. Spatial audio | **Adopt selectively** | Radio and passing car can use HRTF panners; add a procedural convolution zone and low-pass occlusion. Avoid HRTF on every bed. No audio files or ffmpeg needed. |
| 10. Compression and delivery | **Measure, then try quantization/WebP; KTX2/Meshopt only if justified** | `GLTFLoader.parse` and `file://` single-file embedding already work. KTX2 adds about 682 KB raw / 910 KB base64 of decoder assets; Meshopt's decoder is about 25 KB; Draco about 268 KB. Inlined KTX2 passed one headless Edge `file://` smoke test only. |
| 11. Automated playtest | **Adopt** | Extend the existing Playwright checks with a seeded bot over `Barriers.json`, stuck/penetration invariants, coverage, perf telemetry and masked baselines. Keep SwiftShader timings as regression signals only. |
| Cross-cutting: offline single HTML | **Guardrail** | `file://` pages are opaque origins; decoders must be inlined and tested; WebKit caps live WebGL contexts at 16 main-thread / 4 worker. Keep WebGL2 and a single context. |

## Recommended roadmap

Follow the source post's own advice: one step at a time, capture before/after at the same camera poses, and keep only changes that visibly help or measurably reduce cost.

### Wave 1 — low risk, no new asset dependency or GPU

These can be prototyped from source and existing stages without new external services.

1. **Tone mapping and color grade**
   - Scope: `guide/store/shop.ts` renderer setup, `web/room.ts` for consistency, custom glass/road shaders in `guide/store/outside.ts`.
   - Set `renderer.toneMapping = THREE.ACESFilmicToneMapping` and tune `toneMappingExposure` against the baked irradiance atlas. Check that the custom `ShaderMaterial` glass/road passes include the tone-mapping stage; they currently include color-space conversion only. Compare entry, video aisle, comics aisle and window shots under Baked and Original lighting.
   - Do not add `EffectComposer` yet; a filmic curve plus small exposure/grade tuning is much cheaper than bloom/AO passes.
2. **PBR surface variation in the existing pipeline**
   - Scope: `guide/store/kit.py` materials and/or the `onBeforeCompile` path in `guide/store/shop.ts`, `guide/store/surfaces.ts` for any small generated masks.
   - Add roughness breakup, subtle albedo grime and edge wear on shelves, trim, floor and painted metal instead of uniform scalar roughness. Prefer world/UV procedural noise in the existing shader or small tiling masks over large new atlases. Keep covers, signs and printed text crisp.
   - Bake or derive curvature/concavity masks if going beyond analytic noise: convexity drives edge wear, concavity drives dirt. Remember Blender procedural nodes are not exported to glTF automatically; bake maps or reproduce the math in the shader.
3. **Seeded playtest bot + telemetry**
   - Scope: `guide/store/check.ts` (or a sibling check), `guide/store/package.ts`/`shop.ts` for a test-only diagnostic hook, `browser/studies.spec.ts` where useful.
   - Load `Barriers.json` into a 2D occupancy grid, run deterministic seeded waypoint/random-walk routes with BFS between targets, and assert each frame: never inside a barrier clearance, progress resets on stuck threshold, recorded coverage percent, screenshot/log on failure.
   - Add a test-only diagnostics hook that sets `renderer.info.autoReset = false`, resets once per frame and reports draw calls, triangles, geometries, textures and `requestAnimationFrame` work. The planar reflection already calls `render()` twice, so `renderer.info` otherwise reports only the last pass. Treat SwiftShader timings as regression ratios, not PC/iPad FPS.
   - Add `toHaveScreenshot` baselines at fixed poses with reduced motion enabled, explicit `threshold`/`maxDiffPixels`, and masks for the readout/HUD. Store failure screenshots/traces with `screenshot: "only-on-failure"` and `trace: "retain-on-failure"`; avoid always-on tracing during timing runs.
4. **Selective spatial audio**
   - Scope: `guide/store/sound.ts`.
   - Use `PannerNode` with `panningModel: "HRTF"` for the counter radio and passing car only; keep diffuse vent/rain/tires on the existing manual/stereo mix. Update listener position/orientation from the camera, with a fallback to `setPosition`/`setOrientation` where needed.
   - Add a short procedurally generated impulse response at `audioContext.sampleRate` for one or two reverb zones (tile brighter/longer, carpet shorter/darker) and crossfade wet gain as the player crosses zones. For wall/window occlusion, filter the radio/car with low-pass stages; one Biquad is only 12 dB/octave, so cascade if needed.
   - Keep everything synthesized in-browser; no audio files or ffmpeg stage.

### Wave 2 — asset and bake changes, requires ExtHDD and Blender

1. **Baseline measurement first**
   - When the external drive is connected, record the packaged single-HTML byte breakdown (GLB, light atlas, covers, models, fonts, JS), startup time, `renderer.info` counts and frame work on PC and physical iPad. The artifact could not be measured during this review because the drive was disconnected.
2. **Cycles AO bake prototype**
   - Scope: `guide/store/bake-store.py` and `guide/store/package.ts`, plus `guide/store/shop.ts` AO binding.
   - Add a separate `type="AO"` bake using World AO settings (ignores scene lights), on the existing rectangular charts or a second packed set. Load as non-color/linear data and bind through `aoMap` (r180 uses `texture.channel`, defaulting to UV0). Keep it separate from the diffuse irradiance bake so either can be toggled.
   - Current `bake-store.py` requires every receiver face to be a quad rectangle; keep that constraint or extend the chart packer deliberately. Bake on CPU by default; if using OptiX GPU, request a GPU Manager window first because it is the long/exclusive job class on the shared RTX card.
   - Also improve naming clarity in `shop.ts`: the existing `PileLight`/`TileLight` images assigned to `aoMap` are baked diffuse light maps, not ambient occlusion.
3. **Payload experiment**
   - Run glTF quantization/reorder (gltfpack default output) on `Shop.glb` and the inspection GLBs; it needs no decoder because Three.js handles `KHR_mesh_quantization`. Try WebP for the light atlas (the store already uses WebP for prints) and compare visual error and bytes.
   - Only if the atlas still dominates: prototype KTX2 ETC1S for the smooth irradiance atlas (rough estimate 0.2–2.0 MB vs about 5.3 MB raw UASTC for 2304×2304; ETC1S is ideal for gradients; UASTC if ETC1S smears). Inlining the Basis transcoder works through `LoadingManager.setURLModifier` in one headless Edge `file://` test, but adds about 682 KB raw/910 KB base64 plus worker/transcode startup. Verify in the real iPad browser before adopting. Meshopt (`setMeshoptDecoder`, ~25 KB decoder) is the fallback if geometry payload matters; skip Draco.
4. **Conditional hub optimization**
   - If studies-hub measurements show draw-call pressure, use `BatchedMesh` or shared geometry/instancing in `web/room.ts`; today each box/book creates its own geometry/material. Add `LOD` only if separate detail levels are authored for distant street/background geometry; it gives no benefit on a single merged mesh.

### Wave 3 — evaluate only with a measured problem

- **Selective low-resolution bloom** for emissive strips/neon: try a small custom threshold/downsample add-on rather than stock `UnrealBloomPass` (5 mips, 11 half-float bloom targets plus 2 composer buffers). Skip if the current shader glow already reads well.
- **Custom toast/culling**: no built-in occlusion culling exists in r180; use per-room visibility or portal checks if measurements show the second department is a draw cost. Keep the existing on-demand render loop.
- **KTX2 for GLB textures** if the atlas/texture memory is the proven bottleneck; revisit only with a device test.

### Explicit skips

- **Tripo / ElevenLabs / generated assets:** cloud API keys, quotas/costs, AI-generated content conflicts with the mock's authentic-cover rule and fully offline/synthesized-audio constraints. No official Blender MCP add-on exists; the popular one is third-party.
- **SDF / Geometry Nodes rewrite:** Blender 5.0+ SDF grids are real, but the developers describe voxel grids as memory-heavy for detailed shapes; the shop is rectangular hard-surface geometry already generated parametrically in Python. If an organic prop is ever added, SDF + Geometry Nodes inputs could be scoped to that prop only.
- **Retopology / high-to-low normal bakes:** no high-poly sculpted assets; Bevel with Harden Normals already provides bevel shading. Low-poly kit is well within realistic budgets.
- **Rigging / IK:** no characters. The first-person rig and collision barriers are the right abstraction.
- **Rapier / destruction / Recast NavMesh:** static scene, no destruction; 4.34 MB embedded Rapier compat and 1.01 MB Recast compat are far more than needed. A custom grid/BFS over `Barriers.json` is deterministic and tiny. `three-pathfinding` (~10.5 KB) is an option only if the bot needs richer path queries.
- **GTAO/SSAO pass:** duplicates baked occlusion and adds a G-buffer/geometry pass; fix AO in the bake instead.
- **WebGPU/TSL rewrite:** r180 `EffectComposer` is WebGLRenderer-only, WebGPU bundles are larger, and the WebGL2 fallback backend is marked private. No user-visible benefit offline.
- **FMOD/Wwise/ffmpeg:** browser-only synthesis is already the design; no external audio pipeline needed.

## Step-by-step evidence and After Hours mapping

### 1. MCP specialized agents — skip

- Tripo's documented generation call is a cloud `POST https://openapi.tripo3d.ai/v3/generation/text-to-model` with a Bearer API key; its pricing page lists credit tiers and plan-gated MCP.
- ElevenLabs sound effects are a cloud `POST /v1/sound-generation` with an API key and 0.5–30 s clips; list price is $0.12/min.
- The widely used `ahujasid/mcp-for-blender` states it is a third-party integration not made by Blender; no official Blender Foundation MCP add-on was found in the extensions directory API.
- **After Hours:** keep `guide/store/build.py`, `bake-store.py`, `package.ts` as the deterministic asset path. If agent convenience is wanted, wrap those local commands (stage/model/bake/inspect/package) in MCP or a subagent, never remote asset generation.

### 2. Procedural modeling — keep Python; SDF not justified

- Blender 5.0 added grid sockets and SDF nodes: Mesh to SDF Grid, Points to SDF Grid, Grid to Mesh, SDF Grid Boolean and SDF filters. `Mesh to SDF Grid` exposes Voxel Size and Band Width; `Grid to Mesh` exposes Threshold and Adaptivity.
- Blender's own developer post calls SDF grids an OpenVDB float grid with zero-crossing surface and describes them as a fairly inefficient way to store detailed shapes compared with a mesh, with smooth booleans as the payoff.
- Geometry Nodes modifier inputs are per-object editable values, so shared groups can be reused with different parameters. The Python interface API is `NodeTreeInterface.new_socket(...)`.
- **After Hours:** existing Python generator already exposes constants/parameters and exports deterministic merged batches. SDF adds voxel meshing and non-rectangular topology that complicates the quad-chart bake. Keep the current kit; add Geometry Nodes only for a future organic prop or if a fixture family genuinely benefits from per-object parameter editing.

### 3. Retopology and baking — AO prototype; no retopo

- Cycles AO bake uses World AO settings and ignores scene lights, so it can be baked independently of the store's light rig.
- `bpy.ops.object.bake` defaults include `type='COMBINED'`, 16 px `EXTEND` margin, tangent normals, cage off; always pass the pass type explicitly.
- Normal and displacement maps are data encoded as colors; set them Non-Color in Blender / linear or `NoColorSpace` in Three.js. AO and roughness scalar masks follow the same data-map logic (inference from their scalar nature).
- Bevel Harden Normals already keeps large faces flat while bevel faces shade smoothly; `kit.py` already sets `harden_normals=True`.
- Three.js r180 samples `aoMap` via `aoMap.channel` (default UV0).
- **After Hours:** `bake-store.py` packs rectangular charts at 2304² with a 4 px gutter and filters them; adding an AO bake on those charts is a contained experiment. Keep the receiver/quad constraints. No high-poly source means normal-map retopo has little to contribute; spend the bake budget on AO.

### 4. PBR materials — adopt

- glTF metallic-roughness packs metalness in B and roughness in G, linearly; when no texture is bound both are treated as 1.0 and scalar factors pass through. Blender exports unconnected Principled Metallic/Roughness sliders as factor-only values.
- Three.js `aoMap` channel behavior as above; standard maps are supported by `MeshStandardMaterial`.
- Curvature maps place wear on convex edges and dirt in concave creases (Polycount technical wiki); Unreal's PBR documentation notes roughness is frequently mapped to add physical variation.
- **After Hours:** solid-color materials in `kit.py` (`roughness`, `metalness` only) and the procedural textures in `surfaces.ts` leave every surface looking new. Add roughness variation and subtle grime/edge wear; use small masks or shader noise. Keep printed covers/signs clean. This is probably the largest visual-quality gain per byte.

### 5. Rigging and IK — not applicable

- No skinned characters, slopes/stairs, tails, capes or hair; `guide/motion/core.ts` handles the camera rig with AABB wall sliding and deterministic frame-rate-independent motion, already tested at 30–144 Hz.
- Reconsider only if an animated shopkeeper/customer or third-person mode is ever introduced.

### 6. Lighting and post — ACES now; selective bloom maybe; no GTAO/WebGPU

- Three.js r180 WebGLRenderer defaults to `NoToneMapping`, exposure 1.0. `OutputPass` applies tone mapping/color-space at the end of an `EffectComposer` chain because render-target passes are not tone mapped automatically. `ACESFilmicToneMapping` is enum 4.
- `UnrealBloomPass` allocates one bright HalfFloat target plus horizontal/vertical targets for 5 mips (11 targets), and `EffectComposer` adds two more buffers (13 extra float targets). `GTAOPass` is documented as better quality than SSAO but more expensive, with a 512×512 default and its own normal/depth buffer.
- `EffectComposer` is documented as WebGLRenderer-only. `WebGPURenderer` has a WebGL2 fallback, but its `WebGLBackend` is marked `@private`; r180 minified sizes measured 579,780 bytes (`three.webgpu.min.js`) + 22,331 (`three.tsl.min.js`) vs 338,908 for `three.module.min.js`.
- **After Hours:** add ACES tone mapping/exposure and retune the custom lighting shader; custom `ShaderMaterial` glass/road need the tone-mapping stage added explicitly. The existing on-demand render loop stays. Avoid stock bloom/GTAO/WebGPU unless a visual review says a cheap custom selective pass is worth it.

### 7. Physics and destruction — skip

- Rapier's no-bundler compat package embeds WASM base64; v0.21.0 `dist/rapier.mjs` is 4,340,292 bytes (standalone WASM 3,082,103 bytes). Its built-in kinematic character controller exists, but the docs warn character control is game-specific and may not fit out of the box.
- Recast offline NavMesh is possible for largely static environments; TileCache adds temporary obstacles for semi-dynamic scenes. The Recast runtime compat wasm is 1,013,548 bytes uncompressed; `three-pathfinding` v1.3.0 ESM is 10,539 bytes.
- **After Hours:** no destruction or moving obstacles that change walkability. Existing `Rig.slide()` with `Barriers.json` is sufficient and already deterministic. Use a grid/BFS bot rather than a NavMesh library unless path queries become complex.

### 8. Rendering optimization — measure first

- `renderer.info` exposes calls/triangles/points/lines and geometry/texture counts, no GPU time or texture bytes. Counters reset each `render()`; with the planar reflection pass, set `autoReset = false` and reset manually once per frame to see totals.
- `InstancedMesh` uses one draw call per geometry/material and one bounding sphere for all instances (per-batch culling); recompute bounds after matrix edits. `BatchedMesh` handles different geometries sharing one material with per-object culling/sorting and fixed capacity. `LOD` switches separately authored child meshes with optional hysteresis; no benefit without lower-detail meshes.
- Google RAIL guidance: aim for about 10 ms of app work per frame at 60 FPS inside the 16.7 ms budget.
- **After Hours:** the store GLB is already batched by group/material and renders on demand; `web/room.ts` is the obvious unbatched scene if measurements show draw-call load. Instrument first, then decide on `BatchedMesh`/instancing/LOD. No built-in occlusion culling exists in r180.

### 9. Spatial audio — adopt selectively

- `PannerNode` defaults to `equalpower` panning with inverse distance, refDistance 1, rolloff 1, maxDistance 10000; HRTF is more perceptually spatial but more costly convolution.
- MDN notes Firefox still requires deprecated `AudioListener.setOrientation()`/`setPosition()` for listener orientation/position. `ConvolverNode.buffer` must be at the AudioContext sample rate or it throws. A low-pass `BiquadFilterNode` is second-order 12 dB/octave; there is no built-in reverb-zone or wall-occlusion node.
- **After Hours:** `sound.ts` already computes distance/pan manually, has an echo for radio and footstep variation. Add HRTF only for 2–3 point sources, one procedural convolution zone (or two) and filter-based occlusion; keep diffuse beds on cheap stereo. Verify CPU on real hardware; test RMS/mute/visibility behavior stays green.

### 10. Compression and delivery — measure; use low-overhead tools first

- `GLTFLoader` wraps embedded GLB images in Blob URLs; use `GLTFLoader.parse()` with the self-contained bytes (the store already does this). KTX2Loader fetches `basis_transcoder.js`/`.wasm` via FileLoader and creates a Blob worker with a WASM copy per loader; r180 decoder overhead totals measured at 682,293 raw bytes (KTX2Loader + WorkerPool + ktx-parse + zstddec + Basis JS/WASM) = about 909,732 base64 chars if embedded separately.
- Draco's glTF WASM pair plus loader is 267,657 raw bytes; MeshoptDecoder is one 24,848-byte module with embedded WASM. gltfpack's default quantized GLB needs no decoder (Three r111+ reads `KHR_mesh_quantization`); `-c` meshopt needs `setMeshoptDecoder`; gltfpack does not support Draco.
- KTX2 `KHR_texture_basisu` requires dimensions multiples of 4 (2304 satisfies this); ETC1S is roughly 0.3–3 bpp (about 0.2–2.0 MB for the 2304² atlas), UASTC LDR 4×4 is 8 bpp (about 5.3 MB before Zstd). WebP study: 25–34% smaller than JPEG at equal SSIM, not a PNG comparison.
- **After Hours:** prints already use WebP; `Shop.glb` and the light atlas are not compressed beyond base64. First measure bytes; then try gltfpack quantization and WebP atlas encoding (no decoder). Prototype KTX2 ETC1S only if atlas size/VRAM is the bottleneck, and test in Safari/iPad; one Edge `file://` test showed inline data URIs work but is not cross-browser proof. The same `file://` opaque-origin rule makes runtime decoder fetches fail — inlining or `LoadingManager.setURLModifier` is mandatory.

### 11. Automated playtest — adopt

- Playwright `toHaveScreenshot` uses pixelmatch, default `threshold` 0.2, `maxDiffPixels` unset, platform/browser-named baselines. `screenshot: "only-on-failure"` and `trace: "retain-on-failure"` exist; always-on tracing is documented as performance heavy. `page.clock.install` can make timers/rAF/performance deterministic, but must come before other clock calls and conflicts with real timing measurement.
- Chromium's automatic SwiftShader WebGL fallback is deprecated; explicit args (`--enable-unsafe-swiftshader`; plus `--use-gl=angle --use-angle=swiftshader-webgl` if needed) keep software WebGL working. SwiftShader is CPU-only, so timings are not device FPS. No Playwright-native frame-budget API exists; measure `requestAnimationFrame` timing in-page.
- **After Hours:** `guide/store/check.ts` already covers pointer lock, touch, collisions, pan stability, audio RMS, pending-print race and reduced motion. Add the seeded bot/invariants/coverage + diagnostics hook + masked snapshots above; keep existing scripted regressions. `browser/studies.spec.ts` covers viewport behavior only; add hub interaction assertions if room.ts changes.

## Research evidence and limits

- Run: 12 workers (probe first, then 8 + 4), all on the Flash low variant; 60 raw findings. No browser/desktop tools were used by workers; only web search/fetch and local shell for package/byte checks.
- Web search was rate-limited (HTTP 429) for nearly all workers, so evidence came from directly opened official docs, source code, package/registry metadata and standards, plus one worker's local Edge `file://` KTX2 smoke test.
- Quote check: of 60 findings, 33 quotes matched fetched raw text exactly, 7 matched after whitespace normalization, 15 matched after HTML/Markdown/JSDoc normalization, 2 could not be re-fetched (W3C Web Audio returned 403 to the lead script; worker had opened it), and 3 were formatting/assembled quotes whose claims were checked manually against the fetched page (ElevenLabs endpoint assembled from docs text; Rapier bullets converted to Markdown; BatchedMesh JSDoc line wrapping). No fabricated or contradictory claim was found.
- Sources that blocked access: W3C Web Audio (403 to script), Blender projects/lab pages (403/Cloudflare), Khronos WebGL wiki (403), several Slate/old docs URLs (404), GitHub API unauthenticated limits.
- No GPU work was done. Long Blender Cycles bakes on OptiX or local image generation would need a GPU Manager window; CPU baking remains available. Nothing was tested in Blender, on the physical iPad, in Safari/Firefox, or against ExtHDD assets (drive disconnected).

## Unknowns and the smallest real tests

1. **Does ACES + grade improve the store?** Capture the four fixed poses in Baked and Original modes before/after; confirm custom glass/road shaders tone-map correctly; keep only if the owner prefers it.
2. **Does an AO bake pay for itself?** Bake one AO map on the existing stage on CPU (or through a GPU Manager OptiX window), inspect shelf backs/under fixtures, measure bake time and atlas bytes, and compare with analytic contact shading. Reject if it darkens prints or costs too much.
3. **What actually dominates the single HTML?** When ExtHDD is connected, measure packaged bytes by section, startup, `renderer.info` draw calls/triangles/textures, and frame work on PC and physical iPad. Then run gltfpack quantization and WebP atlas trials; only then decide on KTX2 ETC1S/Meshopt.
4. **Does the bot catch real navigation bugs?** Run seeded routes against current `Barriers.json`, verify zero penetration/stuck, record coverage; inject an artificial collision bug and confirm the bot fails with a screenshot and log.
5. **Does spatial audio help without battery/CPU cost?** A/B HRTF radio/car + procedural reverb + occlusion against the current mix with headphone/subjective check and CPU observation; keep `AnalyserNode` RMS/mute/visibility tests passing.
6. **Does the hub need batching?** Measure draw calls in `web/room.ts`; if high, prototype `BatchedMesh` or shared geometry and compare before/after.

## Key references opened

- [Three.js r180 WebGLRenderer](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/renderers/WebGLRenderer.js) · [OutputPass](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/postprocessing/OutputPass.js) · [UnrealBloomPass](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/postprocessing/UnrealBloomPass.js) · [GTAOPass](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/postprocessing/GTAOPass.js) · [EffectComposer](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/postprocessing/EffectComposer.js) · [WebGLBackend](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/renderers/webgl-fallback/WebGLBackend.js)
- [Three.js r180 InstancedMesh](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/objects/InstancedMesh.js) · [BatchedMesh](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/objects/BatchedMesh.js) · [LOD](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/objects/LOD.js) · [KTX2Loader](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/loaders/KTX2Loader.js) · [DRACOLoader](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/loaders/DRACOLoader.js) · [GLTFLoader](https://raw.githubusercontent.com/mrdoob/three.js/r180/examples/jsm/loaders/GLTFLoader.js) · [LoadingManager](https://raw.githubusercontent.com/mrdoob/three.js/r180/src/loaders/LoadingManager.js)
- [Blender 5.2 Cycles baking](https://docs.blender.org/manual/en/5.2/render/cycles/baking.html) · [bpy.ops.object.bake](https://docs.blender.org/api/5.2/bpy.ops.object.html#bpy.ops.object.bake) · [Blender 5.0 Geometry Nodes release notes](https://developer.blender.org/docs/release_notes/5.0/geometry_nodes/) · [Volume grids post](https://code.blender.org/2025/10/volume-grids-in-geometry-nodes/) · [Bevel](https://docs.blender.org/manual/en/5.2/modeling/modifiers/generate/bevel.html) · [Color management](https://docs.blender.org/manual/en/5.2/render/color_management/color_spaces.html) · [glTF exporter](https://docs.blender.org/manual/en/5.2/addons/import_export/scene_gltf2.html)
- [glTF 2.0 spec](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) · [KHR_texture_basisu](https://raw.githubusercontent.com/KhronosGroup/glTF/main/extensions/2.0/Khronos/KHR_texture_basisu/README.md) · [Basis Universal](https://raw.githubusercontent.com/BinomialLLC/basis_universal/master/README.md) · [gltfpack](https://raw.githubusercontent.com/zeux/meshoptimizer/master/gltf/README.md) · [WebP study](https://developers.google.com/speed/webp/docs/webp_study)
- [W3C Web Audio](https://www.w3.org/TR/webaudio/) · [MDN AudioListener](https://developer.mozilla.org/en-US/docs/Web/API/AudioListener) · [ConvolverNode.buffer](https://developer.mozilla.org/en-US/docs/Web/API/ConvolverNode/buffer) · [BiquadFilterNode](https://developer.mozilla.org/en-US/docs/Web/API/BiquadFilterNode)
- [Rapier JS getting started](https://rapier.rs/docs/user_guides/javascript/getting_started_js) · [Rapier character controller](https://rapier.rs/docs/user_guides/javascript/character_controller) · [recast-navigation-js README](https://raw.githubusercontent.com/isaac-mason/recast-navigation-js/main/README.md)
- [Playwright snapshots](https://playwright.dev/docs/test-snapshots) · [Trace viewer](https://playwright.dev/docs/trace-viewer) · [Clock](https://playwright.dev/docs/clock) · [Chromium SwiftShader](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/swiftshader.md) · [web.dev RAIL](https://web.dev/articles/rail)
- [MDN file:// CORS errors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS/Errors/CORSRequestNotHttp) · [WebKit WebGL context cap](https://raw.githubusercontent.com/WebKit/WebKit/main/Source/WebCore/html/canvas/WebGLRenderingContextBase.cpp) · [Three.js issue 22445](https://github.com/mrdoob/three.js/issues/22445)
- [Tripo API](https://platform.tripo3d.ai/docs/introduction) · [Tripo pricing](https://www.tripo3d.ai/pricing) · [ElevenLabs sound effects](https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert) · [ElevenLabs pricing](https://elevenlabs.io/pricing/api) · [ahujasid/mcp-for-blender](https://github.com/ahujasid/mcp-for-blender)
- Game art references: [Polycount curvature map](https://wiki.polycount.com/wiki/Curvature_map) · [Unreal PBR materials](https://dev.epicgames.com/documentation/en-us/unreal-engine/physically-based-materials?application_version=4.27)
