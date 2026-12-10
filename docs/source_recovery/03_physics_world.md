# 03 — Physics / World / Collision (clean-room behavioural spec)

Status: static-analysis spec only. No window, browser, or device was launched for this document, and no roadmap status is changed by it. This file describes observable/structural facts and unknowns for a clean-room reimplementation; it contains no copied code, assets, or text beyond short factual names (file names, format suffixes, marker addresses, and labels needed to identify behaviour).

Primary evidence: docs/verification/AUDIT_PHYSICS_NPC_CLIPPING.md (hereafter "physics audit"), docs/reference/FEATURE_INVENTORY.md §3.1–3.3 (modes/maps), tools/cover/nav.mjs (markers), wasm_translator/asset_manifest.json (841 entries), on-disk sizes under web/assets/Data/Maps/, and guest strings in web/engine/libpayback2.so (SHA-256 400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd). Pinned scene binary wasm_translator/scene.wasm SHA-256 6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f (22,185,933 B), unchanged before/after writing this file.

Conventions: Known = directly evidenced in the sources above. Hypothesis = plausible inference, not proven. Unknown = no evidence in this set. Confidence labels refer to evidence strength, not implementation priority.

---

## 1. Ranked summary: known vs unknown

### 1.1 Known (High confidence unless noted)

| # | Fact | Evidence |
|---|---|---|
| K1 | There is no host-side collision, height, gravity, or water simulation in either port track. Gameplay physics runs inside the guest binary on both tracks (native ARM64; web translated). | Physics audit, "Static audit: where physics lives" (host-code search returns only unrelated hits). |
| K2 | The world is organised as 12 numbered per-map packs, indices 0–11, each with 7 files: .amct .cmap .env.pak .ref.pak .rem.pak .vis.pak .zones (84 files), plus a shared MapTextures/ set (25 files). | FEATURE_INVENTORY §3.3; manifest map entries (109 incl. MapTextures); disk listing. |
| K3 | Only 3 city names exist in the English text bank; the pack-index to city mapping is unresolved and must not be invented. | FEATURE_INVENTORY §3.3. |
| K4 | Guest loads per-map data by formatted path templates of the form Data/Maps/&lt;n&gt;.&lt;suffix&gt; for the suffixes in K2 (short factual path names). | Guest strings; wasm_translator/validate_scene_libc.mjs:136-151 formats the .cmap name for index 6. |
| K5 | The .zones loader validates counts: guest error strings state a need for 6 base zones and 8 control zones, reporting the actual count on mismatch. | Guest strings (physics audit; re-verified by strings during this spec). |
| K6 | Zone-based objectives exist in the 9-mode set: capturing a rival item to a base, scoring inside a marked zone, and controlling zones to take points are mode rules. | FEATURE_INVENTORY §3.1 (Brawl, Gang Warfare, Capture The Swag, Kingpin, Conquest, Race, Sprint, Knockout, Rampage). |
| K7 | A drowning death outcome exists for the local player: an acceptance detector in web/translated/acceptance.mjs:449-466,521-560 matches a measured death-overlay image derived from a genuine capture. Water rendering passes/shaders and a shared water texture asset exist. | Physics audit; acceptance.mjs grep; manifest entries Data/Additional/water.amct and Data/Shaders/*Water*.glsl. |
| K8 | Per-map file sizes are bounded and stable; no zero-length files under web/assets; manifest sizes match disk. .cmap ranges 8,775–36,742 B; .zones ranges 674–864 B; the four .pak files per map range roughly 84 KB–1.15 MB. | Disk listing + manifest (this spec, §2.2 table). |
| K9 | In the one dynamically audited route (headless web, Campaign→Crook→One Man Army / "Brawl", HUD 1st/16), no NPC falling/clipping/drowning was visible in ≤25 s runs; match entry is gated by an engine counter marker, asset misses were 0, and map-6 data files were served at full on-disk size in the menu phase. | Physics audit runs 1–3. Absence of evidence in a narrow window — not proof the reported symptom cannot occur. |
| K10 | Two commonly sampled memory markers are not physics: i16 @0x3a7000 is a counter/high-water field used only as an in-match gate (count &gt; 10, tools/cover/nav.mjs:14-18), and i16 @0x1425d48 is an audio bank selector toggling 0/1. No pedestrian/NPC/entity position table is known in docs or code; tools/cover/symbols.json (2,532 symbols) contains no gameplay-entity symbols. | Physics audit, "Known engine markers" and "Entity/NPC table search"; nav.mjs state reader. |
| K11 | 28 vehicles and 10 weapons are inventoried by name; Custom match setup exposes Traffic, AI Difficulty, and Cops options alongside bases/zones. | FEATURE_INVENTORY §3.4 and §2 (Custom row). Names/options only — no dynamics data. |

### 1.2 Hypotheses (treat as questions, not facts)

| # | Hypothesis | Why it is only a hypothesis |
|---|---|---|
| H1 | .cmap is the per-map collision and/or terrain-height input consumed by the guest ground-clamp. | The audit frames tunnelling "through a .cmap cell" as a candidate mechanism (C1), but no loader call-site or format field has been decoded. The suffix name alone does not prove the internal representation (grid, compressed cells, triangles, or something else). |
| H2 | .zones carries spawn/base/control-zone placements (positions, radii/boxes, team tags). | Count validation (K5) plus zone-based mode rules (K6) imply objective placement data, but record layout, coordinate space, and per-mode interpretation are undecoded. First two u32s are uniformly 2, 2048 across all 12 files (this spec) — meaning unknown. |
| H3 | The four .pak suffixes partition world content (environment, visibility, reflections, removable/dynamic objects, etc.). | Suffixes are suggestive only. No expansion or content partition is evidenced in this source set; do not assign roles by name. |
| H4 | Data/Additional/MapRoute.dat (50,780 B) and MapRouteData.dat (78,057 B) hold race/AI route data shared across maps. | Both path strings and manifest entries exist, and Race/Sprint modes and traffic imply routes somewhere. No consumer call-site was located in this evidence set. |
| H5 | ObjHullVertData/ObjHullTriData/ObjHullEdgeData.dat (8,373 / 1,937 / 1,363 B) and per-class ObjStructure*.dat files hold hull/mesh data that may double as colliders for vehicles/persons/structures. | Names suggest hulls; coupling to world collision, scale, and per-instance fitting is unknown. Mesh data is not collision data until proven. |
| H6 | The reported "NPCs fall through / drown" symptom, if it occurs in the port, is caused by host-integration divergence (dt spikes under slice scheduling, or vector NaN min/max semantics) rather than missing data. | Ranked candidates C1/C2 in the physics audit, both explicitly unconfirmed; C4 (missing/zero map-6 data) was falsified for the load path tested. |

### 1.3 Unknown (no evidence in this set — the main recovery backlog)

- Internal format of every per-map file: header fields beyond the first few u32s, compression/encoding, cell/record sizes, coordinate system, units, and axis orientation for .cmap and .zones.
- Any gravity constant, integration scheme (Euler/semi-implicit/fixed-step), timestep, dt clamp, terminal velocity, jump behaviour, slope behaviour, ground normal, or multi-layer ground (bridges, rooftops, interiors) support.
- Water surface height per map, immersion/depth thresholds, buoyancy, swimming/wading, vehicle-in-water behaviour, and drowning timing — including whether AI characters can drown by design or only by pathing/induction into water.
- Vehicle dynamics of any kind: mass, acceleration/braking curves, steering, wheel/suspension model, hull shapes, damage, boat buoyancy, helicopter lift/rotor model, tank tracks, rocket-car thrust. Vehicle roster (K11) gives names only.
- Pedestrian definition itself: whether ambient traffic pedestrians exist separately from on-foot combatants (player + AI opponents in a 16-entrant Brawl), and any NPC steering, obstacle avoidance, respawn, or death rules. No entity table is known (K10).
- Whether .cmap supports vertical layering, portals/interiors, or is a single-valued heightfield; world bounds and out-of-bounds policy (kill plane? respawn? invisible walls?).
- Streaming policy: load order, chunking, prefetch, caching/eviction, and which files are read at match entry vs. during play. Only menu-phase map-6 reads at full size and a +30-read match-entry delta (paths not dumped in-match) are recorded.
- Determinism: whether the guest uses fixed or variable timestep, seeded RNG, or any replay/lockstep property. Multiplayer is degraded/out-of-scope for the ports (FEATURE_INVENTORY §7.1), so network determinism is not a local requirement — but local same-input reproducibility is currently unmeasured either way.

---

## 2. World streaming and map/zone data flow

### 2.1 What the flow is known to look like

1. Selection (guest UI): mode + map + options (opponents, traffic, AI difficulty, cops, weapons, bases/zones) are chosen in Custom / Campaign flows (FEATURE_INVENTORY §2). Which pack index a given city/event selects is code/data-driven and unresolved (K3).
2. Guest-side load: the guest formats Data/Maps/&lt;n&gt;.* paths (K4) and reads them through the host asset VFS. The web VFS records per-path bytes read and misses (wasm_translator/scene_runtime.mjs:312, 1022, 1037-1038, 1057); the native track mirrors guest file access in its VFS. The guest, not the host, parses the packs — there is no host-side world builder to port (K1).
3. Validation visible at the boundary: .zones count checks (6 base / 8 control, K5) fail with a guest error naming the file. .cmap headers are consistent across all 12 packs (first u32 0x5a–0x5d; second u32 0x0f000001 in every file; third u32 0; fourth 0x68000000 or 0x6a000000; zero-byte fraction ~0.4–0.6%) — recorded here as raw header facts only; no field semantics are claimed.
4. Shared data: MapTextures/ (25 files incl. Info.dat), Data/Additional/water.amct, character/structure/skeleton .dat payloads, and the two MapRoute files (H4) are global, not per-pack. Whether they load per-match or once per session is unrecorded.

### 2.2 Per-map pack inventory (manifest = disk sizes)

| Pack | .cmap (B) | .zones (B) | .amct (B) | .env.pak (B) | .ref.pak (B) | .rem.pak (B) | .vis.pak (B) |
|---|---:|---:|---:|---:|---:|---:|---:|
| 0 | 14,756 | 784 | 37,580 | 623,007 | 190,360 | 254,659 | 476,257 |
| 1 | 15,334 | 714 | 37,863 | 467,888 | 205,814 | 254,394 | 1,147,076 |
| 2 | 36,742 | 704 | 46,673 | 1,007,700 | 224,846 | 414,876 | 961,300 |
| 3 | 24,531 | 734 | 37,351 | 695,464 | 269,883 | 159,984 | 1,125,735 |
| 4 | 16,272 | 834 | 39,579 | 530,434 | 216,413 | 125,991 | 936,887 |
| 5 | 8,775 | 864 | 31,935 | 302,065 | 95,883 | 117,652 | 217,581 |
| 6 | 19,545 | 764 | 42,881 | 666,982 | 235,713 | 186,235 | 1,025,210 |
| 7 | 21,707 | 674 | 43,120 | 790,635 | 193,209 | 368,631 | 443,037 |
| 8 | 21,431 | 814 | 39,296 | 707,768 | 172,413 | 325,556 | 281,127 |
| 9 | 18,766 | 764 | 35,993 | 729,064 | 252,184 | 109,855 | 927,014 |
| 10 | 8,848 | 724 | 23,657 | 308,825 | 84,340 | 165,188 | 204,029 |
| 11 | 18,629 | 774 | 37,355 | 609,145 | 149,418 | 237,008 | 499,619 |

Sources: asset_manifest.json map entries, confirmed against ls -l web/assets/Data/Maps/ during this spec.

Safe observations: .zones files are tiny (674–864 B) and therefore hold at most a few dozen compact records; .cmap files are 9–37 KB, far too small for a dense per-vertex heightfield of a large city at fine resolution — suggesting compression, coarse cells, sparse/vector data, or that .cmap is not primarily a heightfield at all. All remain hypotheses (H1).

### 2.3 Streaming unknowns that block a faithful reimplementation

- Whether the guest loads the whole pack at match entry or streams regions during play (the word "streaming" is not evidenced either way; only full-size reads in the menu phase and an un-dumped +30 reads at entry are known, physics audit run 3).
- Whether .vis.pak (largest per-pack file on several maps) gates geometry/occupancy by visibility cell — relevant because a visibility-linked occupancy structure could double as the spatial partition for collision. Pure speculation at this point.
- Cache lifetime across matches, and whether switching packs frees prior collision/zone data.

---

## 3. Gravity, water, and drowning — mechanics as observed

Observed: essentially nothing quantitative. The physics audit's headless runs (≤25 s, mostly idle player, one Brawl route) produced no falling/clipping/drowning NPC in 1 Hz stills, and no entity position table exists to sample (K9, K10). The symptom report itself is the only evidence that falling entities are ever seen. Everything below is therefore a spec of questions, with the few hard facts flagged.

- Gravity exists in the guest in the weak sense that entities can fall, drown, and die in-match; no constant, direction convention, or integration rule is evidenced. Do not assume 9.81 m/s², a particular timestep, or a ground clamp — each is a measurement target (§6, E-gravity).
- Water rendering exists (water texture asset, three water shader pairs, distant-water pass warnings in guest strings, K7). Render passes say nothing about collision volumes.
- Drowning death exists for the player (K7): an overlay death state is measurable in the port's own acceptance tooling. Trigger conditions (depth threshold, submersion time, vehicle vs on-foot, respawn point) are unknown.
- NPC drowning is unobserved and unreproduced. If AI characters end up in water, guest-intended drowning is a plausible explanation for some "NPCs drown" reports; the port-specific question is whether host divergence (H6) pushes NPCs into water/through ground more often than the original. The audit ranks: C1 dt-spike tunnelling from slice scheduling (Medium, web-only), C2 vector FMAXNM/FMINNM + horizontal-reduction NaN semantics (Medium, web-only), C3 FMA double-rounding drift (Low), C4 missing data (falsified for map 6), C5 fixed-point scaling (Low), C6 endianness/alignment (no candidate). None is confirmed.
- No host-side mitigation is justified yet: per repo rules, do not add y-clamps/respawn hacks. Fix the upstream cause once a candidate is confirmed (§6).

---

## 4. Vehicles, pedestrians, NPCs — behaviour unknowns

Known roster-level facts only (K11): 28 named vehicles spanning ordinary cars to tank, helicopter, boat, and rocket car; 10 weapons; a 16-entrant on-foot/vehicle combat format in the audited Brawl route; Custom options for Traffic, AI Difficulty, and Cops. Help text structure (FEATURE_INVENTORY §2) references on-foot, driving, tank, and helicopter control topics — names only.

Everything dynamic is unknown and must be recovered by measurement or guest-code analysis before a clean-room physics layer can claim compatibility:

- Vehicles: per-vehicle mass/size/hull, acceleration, braking, steering response, drift, collision impulse/restitution, wheel or hover/float model, and the special-case physics for boat (buoyancy), helicopter (lift), tank, RC vehicles. Whether vehicle collision uses the world .cmap, per-vehicle hulls (H5), or both is unknown.
- Characters/NPCs: capsule/box dimensions, walk/run speeds, jump, gravity response, ground alignment on slopes, vehicle entry/exit, death/respawn, and hit reactions. Whether "pedestrians" distinct from AI combatants exist (ambient traffic figures) is unknown; the Traffic option may refer to vehicles only.
- AI: path following (H4 routes?), obstacle avoidance, water avoidance (or lack of it), target selection, difficulty scaling, cop behaviour. No steering/pathing evidence exists in this set.
- Interactions: vehicle–vehicle, vehicle–character, character–character, projectile–world/character resolution, and explosion impulses are all unmeasured. Weapon damage falloff slots exist in customisation tables (FEATURE_INVENTORY §2) — again, structure without values.

---

## 5. Determinism and timestep expectations

### 5.1 Host-integration facts (port side, not guest)

- Guest threads on the web track run in 4,096-instruction JSPI slices (wasm_translator/scene_threads.mjs:159, quantum default also at scene_runtime.mjs:329,607), yielding via macrotasks; the page loop is single-flight rAF with STEP_BUDGET = 250000 (web/translated/run_v2.mjs:45, step call :1205).
- Guest time on web is wall-clock monotonic (performance.now(), scene_threads.mjs:193-194); the native track uses CLOCK_MONOTONIC directly. Neither track imposes a guest-visible fixed timestep — any guest dt clamping is internal to the guest and unlocated.
- Translator FP divergences relevant to physics accumulation are documented in wasm_translator/scene_fp.py: fused multiply-add lowered as mul+add with two roundings (:39-42), scalar NaN-preferring min/max is exact (:546) but vector/horizontal forms propagate NaN differently from AArch64 (:2251-2252 and physics audit C2). These are port divergences to fix at the translator if C2/C3 are ever confirmed — not guest behaviour.
- Observed frame rates in the audit varied widely (≈34 fps in-match run 1; decay to ≈10 fps in a menu state in run 2), so any wall-clock-integrated guest physics would see highly variable dt on web. Whether the guest caps dt is the open C1 question.

### 5.2 What a clean-room implementation should (and should not) assume

- Do not assume the guest is deterministic, fixed-step, or seeded; do design the reimplementation so it can be run deterministically (fixed-step accumulator, stable iteration order, explicit RNG stream) to make future A/B measurement against the guest possible. Bit-exactness with the guest is not currently a claimable goal for any subsystem in this document.
- Treat dt handling as a measured parameter, not a design choice: the clean-room spec must include a dt-cap decision gate (§6, E1/E2) before any clamp value is chosen.

---

## 6. Falsifying experiments (ranked by information per cost)

| ID | Experiment | Falsifies / discriminates | Cost |
|---|---|---|---|
| E-stream | Re-run the audit's match-entry probe dumping assetReadByPath in-match; assert every Data/Maps/&lt;n&gt;.* file served at full size, assetMisses == 0. | Closes the C4 caveat; reveals load order/chunking (§2.3). | Low (short headless run; not performed here per brief) |
| E2 | Native track (PB_HEADLESS=1) same route/map as web, stills at 1 Hz. Native has no slice quantum. | If native is clean where web falls through → web scheduling/FP implicated (C1/C2/C3); if both fall through → guest-intended behaviour or data issue. | Low–Medium |
| E1 | CPU-throttle sweep (CDP 4×/20×) during driven in-match play; correlate fall-through/drown frequency with throttling. | C1 (dt spikes → tunnelling). Clean under throttle weakens C1. | Medium |
| E3 | (a) Unit-check emitted vector/horizontal min/max against AArch64 NaN semantics with NaN-lane inputs; (b) locate .cmap height/clamp consumers in guest code and check scalar vs vector forms. | C2. (a) is cheap and can be done without the guest; (b) needs RE. | Low (a) / High (b) |
| E-entity | RE the spawn/skinned-draw path to locate the entity/character table; sample positions/velocities per tick; scan float lanes for NaN/Inf. | Unblocks direct measurement for C1/C2/C3 discrimination and all of §4. Symbols search already negative (K10), so this is genuine RE work. | High |
| E-gravity | Controlled drops: place player/vehicle at surveyed heights (camera/minimap calibration), time falls of known distance on web and native; fit acceleration and check dt-scaling and ground-stop behaviour. | Establishes gravity constant/integrator class; detects tunnelling threshold vs fall speed. | Medium (needs E-entity or a reliable in-world ruler) |
| E-water | Drive/wade the player into water on ≥2 maps with water edges; record overlay timing vs depth, vehicle vs on-foot, respawn point. Repeat with AI in view if E-entity lands. | Drowning trigger conditions; NPC-drown-by-design vs by-divergence. | Medium |
| E-zones | In a copy of assets only: perturb .zones counts/records and observe guest errors/behaviour (never touch shipped assets). Correlate zone coordinates with spawn/objective locations per mode. | .zones record semantics (H2); base/control zone roles per mode. | Medium |
| E-cmap | Offline format analysis: entropy/segment analysis of .cmap payloads across the 12 packs; correlate decoded candidates with known world geometry. | H1 internal representation. Hardest item; gates the whole collision design. | High |

Suggested order: E-stream + E3(a) first (cheap, decisive for C4/C2a), then E2, then E1; E-entity and E-cmap are the long poles and should start in parallel once E2/E1 implicate a track.

---

## 7. Clean-room implementation requirements

These are requirements for a from-scratch implementation informed by this spec — deliberately not a transcription of any guest internals (none are known).

### 7.1 Collision representation (must decide after E-cmap/E-entity)

- Support a ground query returning, for an (x,z) footprint: height, surface normal, and surface type (land/water/unknown), plus a swept segment test so fast entities cannot tunnel between steps.
- Do not commit to "single heightfield" until layering pressure is measured: bridges, rooftops, ramps, interiors, and stacked roads are all plausible in a city map and each breaks a pure heightfield. The representation must allow multi-layer answers or explicit triangle/box colliders layered over a heightfield.
- Static colliders (buildings/props) and dynamic colliders (vehicles/characters) need separate stores with different update rates; hull data (H5) must be validated against observed contact behaviour before reuse as colliders.
- Loader must fail loudly on missing/truncated data (mirror the .zones count-check behaviour, K5) — a zero-filled fallback is exactly the failure shape suspected in the symptom report.

### 7.2 Spatial broadphase

- Uniform-grid or BVH over static colliders keyed to the same cell size used by the ground query (so height and overlap queries share one partition); dynamic entities in a separate list tested against the static structure plus pairwise/entity-group tests.
- Zones (H2) are gameplay volumes for spawns/objectives, not collision: keep them in a distinct store queried by containment, per mode (capture/kingpin/conquest rules, K6).
- Broadphase cells must be sized from measured entity speeds × timestep (swept-AABB overlap), not guessed.

### 7.3 Timestep

- Fixed-step accumulator with an explicit, measured dt cap and substepping based on max entity speed vs. smallest collision feature; render interpolation decoupled from physics steps.
- Deterministic iteration order (stable entity ordering, seeded RNG owned by the physics layer) so experiments E1/E2/E-gravity can be replayed bit-for-bit within the clean-room build.
- Float semantics: single-precision state matching the guest's apparent FP32 world (unverified), with NaN-preferring min/max semantics made explicit in helper functions — never relying on host-language default min/max NaN behaviour (the C2 lesson).

### 7.4 Data flow

- One loader per suffix with: header validation (only the uniform header facts in §2.1 may be asserted today), size/record-count consistency checks against the manifest (§2.2), and per-zone count validation with guest-style error reporting (K5).
- Streaming: whole-pack load at match entry is the only evidenced behaviour (§2.1); any during-play streaming is a later optimisation gated on E-stream results, and must never leave a region with missing collision data active.

---

## 8. Complexity estimate

| Subsystem | Complexity | Dominant risk |
|---|---|---|
| .zones loader + zone volumes | Low–Medium | Record semantics (H2) undecoded; validation behaviour known |
| .cmap format recovery + ground query | High | Representation unknown (H1); E-cmap is on the critical path |
| Static-collider store + broadphase | Medium | Depends on .cmap/hull answers |
| Character controller (gravity, slope, water) | Medium–High | No measured constants; E-gravity/E-water pending |
| Vehicle physics (28 types incl. boat/heli/tank) | High–XL | Per-class models entirely unmeasured |
| NPC/AI (traffic, opponents, cops) + routes (H4) | High–XL | Entity table unknown (K10); E-entity is a prerequisite |
| Water volumes + drowning rules | Medium–High | Player trigger known to exist (K7); thresholds unknown |
| Deterministic timestep layer | Medium | Easy to build, hard to validate against the guest |

Overall: this subsystem is XL — not because any single piece is algorithmically exotic, but because the two format recoveries (.cmap, .zones) and the entity-table RE gate everything else, and vehicle/NPC dynamics have zero measured parameters today. The cheapest high-value next steps are E-stream and E3(a) (§6); the critical path is E-cmap + E-entity.

## 9. Limitations of this spec

- Static analysis only, per brief: no launches of any kind. Dynamic observations (runs 1–3, frame rates, marker behaviour) are inherited from the physics audit, not re-measured here.
- Mode/map facts come from FEATURE_INVENTORY's static phrase/menu analysis; pack-index ↔ city/mode mapping remains unresolved (K3).
- All .pak contents, .cmap payload semantics, and .zones record layouts are opaque in this document by design — naming a guess as fact would poison the clean-room build.
- The symptom that motivated the audit (NPCs falling/drowning) was not reproduced in the audited window; this spec therefore ranks causes without confirming any.

## 10. Verification of this spec

- wasm_translator/scene.wasm SHA-256 before/after writing: 6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f (see handoff for the executed check).
- git diff --check exit 0; this spec adds only this file (docs/source_recovery/03_physics_world.md); no source edits, no commit.