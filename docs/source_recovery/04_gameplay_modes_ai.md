# 04 — Gameplay, modes, AI and progression (clean-room behavioural spec)

State label for this document: **specification only — no roadmap status is changed and no feature is claimed complete from this file.** Parent session owns `PLAN.md` and `docs/PORTING_ROADMAP.md`.

- Date / method: static analysis of repository documents only. No window, browser, device, or emulator was launched for this file.
- Primary evidence: `docs/reference/FEATURE_INVENTORY.md` (menu tables, phrase IDs, counts, persistence names), `PLAN.md`, `docs/PORTING_ROADMAP.md`, and verification records cited per row.
- Pinned artifact at time of writing: `wasm_translator/scene.wasm` SHA-256 `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`.
- Clean-room rule for this file: original dialogue/description sentences are paraphrased in our own words. Facts are keyed by phrase ID, table address, count, or file name. Short functional labels (one-to-three-word category names a translator needs, e.g. a vehicle class noun) are used sparingly; no long original strings are reproduced.

## Evidence vocabulary (used in every row)

| Label | Meaning |
|---|---|
| `EVIDENCED` | Present in a static table / asset count / string-literal name in the cited record |
| `OBSERVED` | Reported as seen in a dated verification record (still, HUD reading, file listing) |
| `INFERENCE` | Plausible reading of the evidence; **not** proven — the clean-room implementer must verify before encoding it as behaviour |
| `UNKNOWN` | No usable evidence in the sources read; must not be invented silently |

Complexity scale (clean-room reimplementation effort, not original-code size): `S` = ID-keyed table/form, `M` = one screen or rule set with options, `L` = code-driven screen or cross-system state, `XL` = guest-logic simulation (AI/physics/scoring) whose internals are not yet located.

---

## 1. Menu flow

Evidence base: 24-byte menu-entry arrays (kind, phraseId, four parameters, kind-1 terminator) resolved at `FEATURE_INVENTORY.md` §1.2/§2; kinds 0/2/38/43/34 are title/link/cycling/slider/confirm in that record. A shared two-choice confirm dialog (phrase IDs 2070-2072) is reused across destructive actions — `EVIDENCED` (§2 footer, pause/end rows).

### 1.1 Flow map (paraphrased)

1. **Main menu** — 5 links, no title row: entry phrases 1351, 3155, 1353, 1359, 1548 (play / character-editor / settings / extras / help functions). `EVIDENCED`, rows `0x386350`, header `0x386338`.
2. **Play hub** — title phrase 2086 at `0x382900` with 5 entries: campaign (2500, kind 20), story (1355, kind 3), multiplayer (2456, kind 4), timed online challenges (1449), custom match (2501). Local rows (campaign/story/custom) are `IN SCOPE`; the two network rows are `DEGRADED / OUT OF SCOPE` (§7 of the inventory) and must terminate in an honest unavailable state, never a simulated connection.
3. **Story select** — six rows, phrase IDs 2180-2185, kind 19, table `0x382840`. `EVIDENCED` count/order; titles are not reproduced here.
4. **Campaign screen** — entered via the kind-20 play row. **Code-driven**: no static table was found in the aligned `.data.rel.ro` scan, so screen population, locking and ordering are runtime/data behaviour, not rows to transcribe. `EVIDENCED` absence of a table; contents in §3 below.
5. **Custom match setup** — mode choice plus map plus a per-mode options table: nine tables spanning `0x381a90`..`0x3820f0`. The option *vocabulary* collected across the nine tables is: opponent count / team size, kill limit, time limit, target score or earnings, route choice, reversed route, traffic toggle, AI difficulty, police presence, weapon set, and base/zone parameters. **Which table belongs to which mode, and which options each subset exposes, are `UNKNOWN`** — assignment by table order is explicitly unproven in the inventory (§2, Custom row). Spec requirement: model options as data keyed by mode ID (2600-2608), not by table position.
6. **Character editor hub** — title phrase 2508 at `0x384fe8`; five links (phrases 3156, 3600, 3157, 3158, and a randomise action 2504 behind the shared confirm). Detail pages: body (table `0x382af8`, 12 controls), head (table `0x382c48`..`0x383230` sub-tables), clothing (table `0x3833c8`, 5 categories), weapons appearance/tuning (`0x383710`..`0x384910` per-weapon tables). `EVIDENCED` (§2).
7. **Settings hub** — title at `0x386290`; rows for controls (1364), graphics (1600), camera (1591), music playlist (2786, cycling), speed units (3216, cycling between phrases 3217/3218). Sub-pages exist in two parallel table sets for controls and graphics/camera; which set a given host shows is `UNKNOWN` statically (§2).
8. **Extras** — a single main-menu link (1359); **no static table** in the scanned range, so aggregation of credits/reset/privacy/shop-like entries is `INFERENCE` from neighbouring tables (§2, Extras row). Only local entries may be implemented; shop/ad entries stay out of scope.
9. **Help** — hub `0x3856f0` plus a variant (`0x385a68`); static body pages for controls, modes, minimap, police, support. Help bodies for vehicles mention on-foot, driving, armoured and aircraft control groupings (paraphrase of §2 Help row). Support-page external navigation is degraded.
10. **In-match lifecycle** — pause table `0x386b18` (resume/settings/help/end functions; confirm-gated end), end table `0x386a88` (respawn/restart/quit, each confirm-gated), results tables `0x386c08`/`0x386c98`, replay-complete `0x386cf8`, and a playing-time purchase row group `0x386a10` (phrases 3213-3215) that is **out of scope as a purchase** — no fake store. `EVIDENCED` (§2, last row).

Verified traversals (runtime records, not this analysis): main -> play -> campaign -> first episode -> first event -> match is the route used by `PLAN.md` N2.1 (`PASS (SCOPED)`, native) and by the web NPC-audit route (`AUDIT_PHYSICS_NPC_CLIPPING.md:23-27`). Options and the editor hub are reachable from main and their edits are the persistence probes in §6. Screen *transition* mechanics beyond these routes are `INFERENCE` from kind codes.

| Feature | Complexity | Clean-room requirement |
|---|---|---|
| Static menus (main/play/story/editor/settings/help/pause/results) | M | Rebuild from (kind, phraseId, params) rows; no original text embedded — resolve strings by phrase ID through a locale-table interface (English bank 1 is also the fallback bank, `EVIDENCED` §1.1) |
| Campaign screen | L | Data-driven episode/event list with lock state from save (§3); do not hard-code a static order that evidence does not give |
| Custom setup (9 modes × options) | L | Option schema per §1.1(5); per-mode subsets must be measured, not guessed from table order |
| Confirm dialog | S | One reusable component, phrase IDs 2070/2071/2072 as keys |
| Extras screen | L / UNKNOWN | Local-only entries; composition unproven — verify by driving the guest, not by table scan |

---

## 2. The nine modes — rules as far as evidenced

Mode identities are phrase IDs 2600-2608 with description phrases 2650-2658 and help bodies `0x385258`..`0x385498` (`EVIDENCED`, §3.1). Rules below are **paraphrases of the short description facts**, each marked separately; anything about scoring rates, tie-breaks, respawn timing, or zone geometry is `UNKNOWN` unless a row cites a record.

| Mode ph | Paraphrased objective (`EVIDENCED` intent) | Win/end condition | Key unknowns |
|---|---|---|---|
| 2600 | Free-for-all elimination scoring: player ranking tracks eliminations, and a self-inflicted death reduces the player's score rather than merely respawning them | Highest score when the configured limit/time expires — `INFERENCE` from kill-limit/time-limit options vocabulary (§1.1(5)) | Score per elimination, suicide penalty magnitude, tie-break, respawn delay/points |
| 2601 | Team variant of elimination scoring | Team with most eliminations wins — `EVIDENCED` intent | Team sizes, friendly-fire/accounting, team scoring split |
| 2602 | Carry a contested item from a rival base back to your own base for points | Repeated captures accumulate to target — `INFERENCE` | Item carrier rules on death, capture count/score, base assignment (zone-count evidence §5) |
| 2603 | Hold position inside a single marked zone to accumulate score; being the zone's sole occupant raises the rate | Target score reached or timer ends — `INFERENCE` | Zone movement cadence, solo multiplier value, occupant definition |
| 2604 | Hold numbered control zones to drain the opposing side's score | Score depletion / survival — `INFERENCE` | Zone count per map (see §5: control-zone expectation of 8), drain rate, capture speed |
| 2605 | Circuit race: complete the configured laps ahead of the field | First to finish all laps — `EVIDENCED` intent | Lap definition/checkpoints, wrong-way handling, grid/order |
| 2606 | Point-to-point race over a chosen route (reverse option exists in §1.1(5)) | First across the finish — `EVIDENCED` intent | Route data source, reversal semantics for checkpoints |
| 2607 | Timed elimination race: at each clock cycle the last-placed entrant is removed | Last survivor wins — `INFERENCE` from description fact | Cycle length, placement metric, elimination vs spectate state |
| 2608 | Solo score attack: reach a target score through mission actions and destructive mayhem | Target score reached or timer ends — `INFERENCE` | Score sources/weights, target configurability (target-score option `EVIDENCED` in vocabulary) |

Cross-mode facts: a results/standing presentation exists (results tables §1.1(10)); the one observed match (mode 2600 via the campaign route below) showed a position field of the form *nth of 16* and a countdown timer on the HUD (`OBSERVED`, `AUDIT_PHYSICS_NPC_CLIPPING.md:83`; MuMu record HUD in `ANDROID_MUMU_REFERENCES.md`). **INFERENCE:** that match had 16 entrants under its default configuration; entrant count is a custom-setup option in other contexts (§1.1(5)) — do not hard-code 16 for all modes.

Roadmap scope honesty: single-player modes are **inventoried, not verified end-to-end**. `PORTING_ROADMAP.md` P7 still lists "verify single-player modes end-to-end and across repeated sessions" as open, and `PLAN.md` has no per-mode acceptance row. Only the campaign entry into mode 2600 (below) carries runtime evidence. Every other mode row in a reimplementation needs its own driven acceptance test before any completeness claim.

| Feature | Complexity | Requirement |
|---|---|---|
| Mode rules engine (9 modes) | XL | One shared match core (timer, entrants, respawn, scoring events) + 9 small objective modules keyed 2600-2608; unknown constants above must be measured per mode, not borrowed across modes |
| Race family (2605-2607) | L | Route/checkpoint data per map pack; reversal option; elimination cadence for 2607 `UNKNOWN` |
| Zone family (2602-2604) | L | Base/control-zone data per map (§5); scoring rates `UNKNOWN` |

---

## 3. Campaign structure: episodes, events, stars

- **Episodes/ranks:** seven phrase IDs 2880-2886 — a ladder from the first (entry) episode through five intermediate ranks to a closing episode. `EVIDENCED` count/range (§3.2); individual rank titles not reproduced here. **INFERENCE:** the ladder is sequential progression gated by completion; the campaign screen shows later episodes locked while only the first is unlocked (`OBSERVED` in the MuMu capture table: campaign screen with first episode unlocked, others locked — `ANDROID_MUMU_REFERENCES.md`, capture row for the campaign screen).
- **Events:** 92 title/description phrase pairs exist in the corpus, in three blocks: 50 pairs (phrases 2900-2998), 26 pairs (3100-3150), and 16 pairs (3800-3830) (`EVIDENCED` counts, §3.2). **Reachability of every pair in this build is `UNKNOWN`** — the corpus may contain legacy text. A reimplementation must drive the campaign screen to enumerate the live event set rather than transcribing 92 pairs. The one event on the verified route is in the first block (phrase 2958) and enters mode 2600 — both facts `OBSERVED` (route in `AUDIT_PHYSICS_NPC_CLIPPING.md:23-27` and the MuMu navigation record).
- **Story is a separate list:** six level-select rows (2180-2185, §1.1(3)), distinct from campaign episodes/events. Whether story completion feeds campaign stars/unlocks is `UNKNOWN` — do not merge the two lists.
- **Stars:** `OBSERVED` reading on a non-pristine emulator profile: first-episode progress read as 0 of 24 and whole-campaign progress as 5 of 243 (`ANDROID_MUMU_REFERENCES.md:127` area; also cited in `P6_ANDROID_SAVE_COMPARISON.md:19`). **INFERENCE:** the denominators are the star totals available in that episode / in the campaign, and the numerators are stars already earned by the pre-existing profile. Star thresholds per event, per-episode totals beyond the first, and the arithmetic connecting 92 text pairs to 243 stars are all `UNKNOWN`.
- **Unlock notices:** phrase block 3188-3198 announces unlocks across six categories (level, event, episode, vehicle, city, mode) — `EVIDENCED` as a phrase range (§2 Campaign row); the exact gating graph (what unlocks what, at what star count) is `UNKNOWN`.
- **Cities/maps:** 12 numbered map packs (84 files, 7 per pack) but only 3 named cities in the English bank (phrases 1840-1842) — `EVIDENCED` discrepancy recorded in §3.3. Map-pack-to-city mapping is `UNKNOWN`; legacy lite/demo text about additional cities must not be used (§3.3).

| Feature | Complexity | Requirement |
|---|---|---|
| Episode ladder (7) + event list | L | Enumerate live events from the code-driven screen; key by phrase ID; lock state from save data |
| Star accounting | L | Preserve the observed denominators as *targets to verify* (24 / 243); per-event awards `UNKNOWN` — measure by completing events on the reference build |
| Unlock graph | L / UNKNOWN | Six announcement categories `EVIDENCED`; edges must be discovered by playthrough, never assumed to be a simple chain |

---

## 4. Vehicles and weapons catalogues

### 4.1 Vehicles — 28 entries, phrase IDs 2330-2357 (`EVIDENCED`, contiguous)

The inventory (§3.4) lists the 28 short labels; they are not reproduced at length here. Behavioural categories needed by a reimplementation (paraphrased from those labels, `INFERENCE` at category level): ordinary road cars and vans/trucks/buses; emergency-service cars/vans; an armoured tracked vehicle; a helicopter; a boat; remote-controlled cars/trucks; and high-performance or rocket-assisted variants. `EVIDENCED` only: (a) the catalogue exists as a contiguous ID range, (b) vehicles participate in unlock announcements (§3 unlock phrases), (c) at least one special vehicle is the player's vehicle in the observed campaign-route match (tank rear view in HUD stills, `OBSERVED` in the MuMu record), and (d) help bodies group controls for driving, tanks and helicopters separately (§1.1(9)).

`UNKNOWN`: per-vehicle statistics (speed, armour, handling), occupancy (on-foot entry/exit rules per class), traffic-vs-player distinction, and which events grant which vehicles. No values may be invented; each must be measured or read from data files by the parent session's static work.

### 4.2 Weapons — 10 entries (`EVIDENCED`, Customise hub `0x384ec8`)

Phrase IDs (inventory §3.4): 1936, 1922, 1921, 1919, 1920, 1918, 1947, 1945, 1937, 1946. Delivery classes below are `INFERENCE` from the short functional labels and from the editor detail tables, which `EVIDENCED`-ly contain projectile / flame / beam / explosion rows plus body rows, and `kind 12` slots that are **damage-falloff parameters, not text** (§2 Customise-weapons row). Per-weapon tables were located for seven of the ten at `0x383710`..`0x384910`; three tables were not individually anchored in the record — `UNKNOWN` addresses, not missing weapons.

| Class (paraphrase) | IDs in class | Behavioural requirement |
|---|---|---|
| Hand ballistic (pistol) | 1936 | Hitscan/projectile + falloff slots per editor table |
| Scatter ballistic (shotgun) | 1922 | Multi-pellet spread — `INFERENCE`, measure |
| Rapid ballistic (minigun type) | 1921 | High rate of fire — `INFERENCE`, measure |
| Flame projection | 1919 | Continuous cone + flame preview rows `EVIDENCED` |
| Thrown explosive | 1920 | Arcing projectile + explosion rows `EVIDENCED` |
| Launched explosive (rocket type) | 1918 | Direct projectile + explosion rows `EVIDENCED` |
| Energy beam (laser type) | 1947 | Beam preview rows `EVIDENCED`; hit model `UNKNOWN` |
| Melee (knife type) | 1945 | Contact range — `INFERENCE` |
| Placed explosive | 1937 | Deployment + remote/delay semantics `UNKNOWN` |
| Placed automatic turret | 1946 | Autonomous targeting class — `INFERENCE`; targeting rules `UNKNOWN` |

Weapon *behaviour in combat* (damage numbers, ammo, pickup/respawn economy, AI weapon choice) is `UNKNOWN` in the sources read. The editor tables prove an appearance/tuning surface exists (`EVIDENCED`); a clean-room build must treat tuning rows as parameters to measure against the reference, including the falloff slots the inventory warns are numeric, not display text. Multiplayer-only weapon gating (“weapons” option in custom setup) is `EVIDENCED` only as vocabulary (§1.1(5)).

| Feature | Complexity | Requirement |
|---|---|---|
| Vehicle catalogue (28) | L | ID-keyed data table (2330-2357); per-class handling/occupancy measured separately; unlock edges per §3 |
| Weapon catalogue (10) | L | ID-keyed definitions + editor tuning/falloff parameters; delivery classes above are hypotheses to falsify |
| Weapon editor previews | M | Projectile/flame/beam/explosion preview rows are `EVIDENCED` structure; visuals are a rendering concern, not text |

---

## 5. AI: opponents, police, pedestrians, traffic

This is the thinnest evidence area. Everything below separates what records show from what a reimplementation will eventually need.

### 5.1 Opponent AI (in-match entrants)

- `OBSERVED`: in the verified campaign-route match, the HUD showed a position within a 16-entrant field and a running timer; the minimap drew opponent markers (`AUDIT_PHYSICS_NPC_CLIPPING.md:83,107`); distant figures and road vehicles were visible in stills with streets/buildings grounded.
- `UNKNOWN`: movement, targeting, weapon use, respawn placement, vehicle entry, and difficulty scaling of opponents. The audit explicitly could not reproduce behaviour beyond ~25 s of near-idle play and found **no entity/position table** in docs, symbols, or strings (audit §Entity/NPC table search): 2,532 named symbols contain no gameplay-entity symbols.
- Expectation for a clean-room build (`INFERENCE` from mode intent §2): opponents are guest-simulated actors who navigate the map pack, contest the mode objective, and respawn/eliminate per mode rules. Rates, reaction delays and error models are `UNKNOWN` and must be measured by driven reference sessions before any AI is tuned.

### 5.2 Police ("cops")

- `EVIDENCED`: a help page about police (phrase 3022), a police option in custom setup vocabulary, and police-type vehicles in the catalogue (§4.1). Zone-data strings expect **6 base zones and 8 control zones** per map (paraphrased counts, `AUDIT_PHYSICS_NPC_CLIPPING.md` static audit) — relevant to modes 2602/2604, not directly to police.
- `UNKNOWN`: pursuit model, wanted/star-like escalation (no evidence read uses “stars” for police heat — campaign stars in §3 are progression, a different system; conflating them would be an invention), spawn rules, and whether police exist in campaign events at all.

### 5.3 Pedestrians

- `UNKNOWN` in the sources read. The NPC audit's symbol/string search found no pedestrian table or behaviour surface, and its stills (idle player, ~25 s windows) do not establish pedestrian presence, counts, routes, or reactions (`AUDIT_PHYSICS_NPC_CLIPPING.md` verdict + limitations).
- Requirement: do **not** invent a pedestrian system from genre expectations. If driven reference play shows pedestrians, record counts/routes/reactions first; until then the correct spec state is “not evidenced”.

### 5.4 Traffic vehicles

- `EVIDENCED` as an option (“traffic” in custom-setup vocabulary) and `OBSERVED` as road vehicles present in stills (`AUDIT_PHYSICS_NPC_CLIPPING.md` run 1/3 observations: cars on roads).
- `UNKNOWN`: density, route following, collision response, despawn/respawn. Map-route data payloads exist in the asset tree (inventory §4) — `INFERENCE` that traffic/race routes ride on that data, unproven per mode.

### 5.5 Physics/AI integrity expectations (guest-owned)

All gameplay physics executes inside the guest on both tracks; there is no host collision code (`EVIDENCED`, NPC audit static audit). A drowning outcome when an actor ends up in water is guest-intended behaviour (water passes in guest strings; drowning detector in the acceptance harness) — `EVIDENCED` as a mechanic, frequency `UNKNOWN`. Unconfirmed divergence candidates (dt-spike tunnelling, vector min/max NaN propagation) are tracked as PLAN items P1-P3 / roadmap P8; they are **hypotheses, not findings**, and a clean-room build must not add host-side gravity clamps or respawn hacks (audit “suggested fixes” gate). Locating the entity table (spawn/skinned-draw RE) is the named unblock for direct position sampling.

| Feature | Complexity | Requirement |
|---|---|---|
| Opponent actors | XL | Guest-simulated; measure behaviour before tuning; position field (nth of N) + timer + minimap markers are the only `OBSERVED` contracts |
| Police actors | XL / UNKNOWN | No pursuit model may be asserted until driven reference evidence exists |
| Pedestrians | XL / UNKNOWN | Presence itself unproven in sources read — verify first |
| Traffic | L / XL | Toggle `EVIDENCED`; density/routes `UNKNOWN`, likely route-data driven (`INFERENCE`) |

---

## 6. Scoring, progression and persistence hooks

### 6.1 Progression state

- Progress (episode/event completion, stars §3, unlocks §3, editor state, settings) lives in the guest's 26,744-byte save blob pair (`Payback.ini` / `Backup.sav`, byte-identical twins in every snapshot) — `EVIDENCED` (`FEATURE_INVENTORY.md` §5; `N2_4_NATIVE_SAVE_ROUNDTRIP.md`). Individual field offsets are mostly `UNKNOWN`; the records prove only that a settings edit and an editor edit each change a small number of bytes and survive reload (web tab-hide round-trip, `W1.1 PASS (SCOPED)`, `SAVE_WRITE_ROUNDTRIP.md`; native headless 3-boot round-trip, `N2.4 PASS (SCOPED)`, `N2_4_NATIVE_SAVE_ROUNDTRIP.md` — note the inventory §5 native cell saying “NOT STARTED” is superseded by `PLAN.md` N2.4).
- **Flush timing differs by platform — do not unify by assumption:** on the reference Android build, a settings toggle did **not** rewrite the save at toggle or menu-exit time; the file changed only at match start (`OBSERVED`, `ANDROID_MUMU_REFERENCES.md` saves section). The web port flushes on tab-hide/`saveState()` (`OBSERVED`, `SAVE_WRITE_ROUNDTRIP.md`) and the native gate flushes via an explicit save-state call on clean exit. Immediate-unload flush (`pagehide`) remains open (PLAN S2); native UI-edited mutation and window-close autosave remain open (PLAN N2.4 limitations). A clean-room spec therefore defines *what* persists (the blob) and lists flush triggers per host as separate, testable contracts.
- Serializer chain (addresses, `EVIDENCED`): entry `0x31d0d8` -> `0x210b58` -> `0x1da718` -> writer `0xef7ec`; restore via `0x1eb340`. The older bit-packer hypothesis is falsified history — do not cite it (inventory §5 correction).

### 6.2 Resume / retry / slot files

- `EVIDENCED` names only: `Resume_.sav`, `_Resume_.sav`, `Retry.sav`, `Slot%d.ini` (inventory §5).
- `OBSERVED` on Android: two resume-snapshot files (about 2.7 MB and 0.78 MB) existed after match play at paused/end stages; no retry or slot files appeared; whether resume files survive clean completion or are deleted at match end is unproven (`ANDROID_MUMU_REFERENCES.md`, later device-listing section). No port probe has ever produced these files (`AUDIT_AUDIO_INPUT_ASSETS_SAVES.md` S1).
- Requirement: implement as guest-managed files behind the same generic store; acceptance = drive death->retry and pause->resume and assert the files appear, reload changed state, and are cleaned up correctly (PLAN S1, currently `NOT STARTED`). Sizes above are single-device `OBSERVED` values, not format constants.

### 6.3 Score, earnings and currency hooks

- `EVIDENCED` vocabulary only: custom-setup target-score/earnings options (§1.1(5)); mode 2608 target score (§2); shop/economy phrase IDs exist but purchases are out of scope (`FEATURE_INVENTORY.md` §7.5, R4.3). Ports must not fake a coin economy, ad rewards, or playing-time purchases.
- `UNKNOWN`: earnings per event/mode, currency balances in the blob, and any star->currency conversion. Cross-load evidence is menu/OPTIONS-scoped only (PLAN W1.1 limitations): port<->Android save interchange is `PASS (SCOPED)` for tested boots, with clean-default byte parity unproven (260-byte difference) — a clean-room build must target *state* equivalence proved by UI-visible toggles, not byte identity, until decoded.

### 6.4 Customise (editor) persistence contract

- Editor controls (§1.1(6)) are settings-page state in the same blob: a body-editor edit (gender selector) round-tripped on the web track alongside the speed-units edit (`OBSERVED`, `SAVE_WRITE_ROUNDTRIP.md`). Randomise is confirm-gated (phrases 2070-2072).
- `UNKNOWN`: which editor fields are one-per-field vs derived, clothing item catalogue/gating, and weapon-tuning parameter ranges (§4.2). Native UI-edited editor persistence has no proof yet (N2.4 limitation).

| Feature | Complexity | Requirement |
|---|---|---|
| Save blob read/write/restore | L | Guest serializer addresses above; host owns only flush triggers + storage; corrupt/truncated recovery proven for the pair, slot files have no corruption story (S4) |
| Resume/retry/slot | L | Guest-managed; driven acceptance (S1) before any claim; cleanup-on-complete `UNKNOWN` |
| Stars/unlocks/earnings fields | L / UNKNOWN | State lives in blob; offsets mostly undecided — decode by toggle-and-diff experiments, as the records did for settings |
| Editor persistence | M | Same blob; web-proven for one selector; full field-by-field round-trip still to measure |

---

## 7. Difficulty settings

- `EVIDENCED`: exactly one difficulty surface in the sources read — an “AI difficulty” option in the custom-setup vocabulary (§1.1(5)), i.e. a per-match option, not a global settings page. No global difficulty row exists in the settings hub (§1.1(7)).
- `UNKNOWN`: the option's values/range, which modes expose it, what it scales (opponent accuracy, aggression, speed, all?), and any campaign-side difficulty ramp across the seven episodes (§3 ladder may or may not imply rising difficulty — `INFERENCE` from ladder structure only, with zero measured values).
- Controls-page sensitivity/linearity/invert rows (phrases 1520/1521, 2515/2516) are input shaping, **not** game difficulty — do not conflate.
- Requirement: expose difficulty as a per-mode custom parameter keyed by mode ID; its effect sizes are measurement targets in the same driven sessions that establish §5 opponent behaviour. Default value `UNKNOWN`.

Complexity: `S` as a stored option, `XL` as a behaviour (it is only meaningful once opponent AI exists to scale).

---

## 8. What this spec does not establish (explicit gaps)

1. Per-mode options subsets and the mode<->options-table assignment (`UNKNOWN`, §1.1(5)); all scoring constants, respawn rules, tie-breaks.
2. Live campaign contents: reachable subset of the 92 event pairs, event -> mode/map/vehicle assignments, star awards, unlock graph edges.
3. The map-pack (12) <-> city (3) mapping and per-map zone layouts beyond the 6-base / 8-control-zone expectations.
4. Vehicle/weapon statistics, falloff values, pickup economy; police, pedestrian and traffic behaviour models; opponent AI parameters.
5. Save-blob field layout beyond the few toggle-proven bytes; resume/retry/slot lifecycles; earnings/currency semantics.
6. Extras-screen composition and the duplicate controls/graphics/camera table-set selection rule.
7. Any runtime behaviour beyond the single verified campaign->episode->event->mode-2600 route (PLAN N2.1 `PASS (SCOPED)`) and the menu/OPTIONS-scoped save cross-loads (PLAN W1.1).

Roadmap alignment: P7 (`IN PROGRESS`) owns “verify single-player modes end-to-end” (open); P6 (`IN PROGRESS`) owns S1/S2 persistence remainders; R4.3 (`PASS (SCOPED)`) owns the degraded-services scope used in §1/§6.3. Nothing here upgrades any of those statuses.

## 9. Reproduction commands (static only, exit 0)

```sh
shasum -a 256 wasm_translator/scene.wasm
git status --short
git diff --check
grep -n "PASS (SCOPED)" PLAN.md
grep -n "Verify single-player modes" docs/PORTING_ROADMAP.md
```

Phrase-ID facts above are taken from `docs/reference/FEATURE_INVENTORY.md` §1-§5 and §8 (extraction method and reproduction commands in its §9); star and resume-file observations from `docs/verification/ANDROID_MUMU_REFERENCES.md`; AI/physics limits from `docs/verification/AUDIT_PHYSICS_NPC_CLIPPING.md`; persistence contracts from `docs/verification/SAVE_WRITE_ROUNDTRIP.md`, `docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md`, `docs/verification/P6_ANDROID_SAVE_COMPARISON.md`, and `docs/verification/AUDIT_AUDIO_INPUT_ASSETS_SAVES.md` (S1/S2/S4 rows).