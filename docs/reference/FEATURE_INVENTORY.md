# Feature inventory — original vs port (P0 / P7 / R4.3)

Evidence-backed inventory of guest-facing features in the original
Payback 2 engine (`web/engine/libpayback2.so`) versus the macOS native and
browser ports. Created for roadmap items P0 (feature inventory), P7
(modes/services) and PLAN R4.3 (unavailable services scoped explicitly).
This document does **not** change roadmap statuses; the parent session
owns updates to `PLAN.md`, `docs/PORTING_ROADMAP.md` and
`docs/verification/README.md`.

- Date: 2026-12-10 (static/file analysis only; no window was opened)
- Engine: `web/engine/libpayback2.so`, SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
  (matches `docs/PORTING_ROADMAP.md` baseline snapshot)
- APK: `extracted_apkm/base.apk`, SHA-256
  `d913eca7debecd4a636ef110d52597200101fb60b24ab996b66a33f038ef493f`
- Bundled music: `web/audio/music.m4a` SHA-256
  `b5c8af7abfd74b98f78028e7dc71ed9d532db97b7106dc46ec290a631e650fb8`,
  byte-identical to `res/raw/music.m4a` in the APK
  (`unzip -p extracted_apkm/base.apk res/raw/music.m4a | shasum -a 256`)

Scope labels used here (per task brief, distinct from roadmap status
labels in `AGENTS.md`): `IN SCOPE` = single-player/core guest features the
ports are intended to reproduce; `DEGRADED / OUT OF SCOPE` = guest features
that depend on Android-only or external live services and are explicitly
not simulated as working.

## 1. How the facts below were extracted (reproducible)

All extraction was static (Node/Python/objdump/strings; no browser or
native window). Re-run commands are listed in §9.

### 1.1 Phrase/localsation system

The three asset files are LZMA (`FORMAT_ALONE`) streams, not plaintext:

| File (`web/assets/Data/Additional/`) | Compressed | Decoded | Content |
|---|---:|---:|---|
| `Phrases_data.dat` | 122,039 B | 368,638 B | NUL-separated text blob (all languages) |
| `Phrases_main.dat` | 13,029 B | 53,000 B = 13,250 u32 | offset tables for phrase ids 1351-4000, 5 banks x 2650 |
| `Phrases_level.dat` | 3,774 B | 54,000 B = 13,500 u32 | offset tables for phrase ids 0-449, 5 banks x 2700 |

The guest getter proves this layout (`objdump -d --start-address=0x198370
--stop-address=0x198500 web/engine/libpayback2.so`): `GetPhrase(w0)` splits
on `cmp w0,#0x1c1` (ids 0-449, table stride 10800 bytes/bank, 1800/block),
then `sub w9,w3,#0x547; cmp w9,#0xa59` (ids 1351-4001, stride 10600),
then `idx-5000 <= 0x100` forwarded to `0xeffd4` (level phrases 5000-5256),
else the "Level phrases not supported" path. In both table branches an
empty (`0xffffffff`) slot falls back to bank 1.

Banks are languages: de=0, en=1, es=2, fr=3, it=4
(`port/src/jni_env.c:251-283`, locale table at engine `0x396430..0x396450`,
row selector at `0x396458`). Bank 1 (English) is therefore also the
built-in fallback. Resolving ids against bank 1 yields coherent UI text
(e.g. 1351 `Play`, 3155 `Customise`, 1353 `Options`); 1,917 of the 2,650
English slots are non-empty. The engine also pushes every resolved phrase
to Java via `ANDROID_StorePhrase(int,String)` (`port/src/main.c:1207-1209`;
captured in `docs/verification/P5_MUSIC_BRIDGE.md:37-39`).

### 1.2 Menu tables (.data.rel.ro)

UI screens are static 24-byte entry arrays in `.data.rel.ro`
(vaddr `0x381480`, file offset = vaddr - 0x4000):
`{u32 kind, u32 phraseId, u32 f2, u32 f3, u32 f4, u32 f5}`, terminated by a
`kind==1` entry. Kind `0` is a screen title, `2` a submenu link, `38` a
cycling setting, `43` a slider, `34` a confirm prompt, `35` a help-text
body. Resolving every entry's phrase id through §1.1 gives the full menu
map in §2. Anchors supplied in the brief check out exactly: OPTIONS at
`0x386290`, main menu rows at `0x386350`, CUSTOMISE at `0x384fe8`
(same anchors cited in `docs/verification/SAVE_WRITE_ROUNDTRIP.md:17`).

## 2. Menus and settings pages

| Screen | Guest evidence (engine vaddr + phrase ids) | Contents | Scope |
|---|---|---|---|
| Main menu | rows at `0x386350` (header `0,-1` at `0x386338`); Play=1351, Customise=3155, Options=1353, Extras=1359, Help=1548 | 5 links, no title | IN SCOPE |
| Play ("GAME MENU") | title `0x382900` (ph 2086); Campaign=2500 (kind 20), Story=1355 (kind 3), Multiplayer=2456 (kind 4), Challenges=1449, Custom=2501 | 5 entries | IN SCOPE (Campaign/Story/Custom); Multiplayer/Challenges DEGRADED (§7) |
| Story (level select) | table `0x382840`, kind 19 rows ph 2180-2185 | Ready Or Not, Gangster Tripping, Going For Gold, Remote Control, Caught By The Fuzz, Born Slippy | IN SCOPE |
| Campaign | GAME MENU kind-20 row; episode/rank phrases 2880-2886; unlock phrases 3188-3198 (`Level/Event/Episode/Vehicle/City/Mode Unlocked:`) | Progression screen is code-driven (no static table found in the aligned `.data.rel.ro` scan); episodes listed in §3.2 | IN SCOPE |
| Custom (match setup) | GAME MENU Custom row; 9 per-mode Options tables `0x381a90`..`0x3820f0` (Opponents/Team size, Kill limit, Time limit, Target score/earnings, Route, Reverse, Traffic, AI Difficulty, Cops, Weapons, bases/zones…) | Mode + map + options selection; mode→table assignment is by table order, not proven here | IN SCOPE locally; its Multiplayer/Challenges siblings are not |
| Multiplayer submenu | table `0x381898`: Quick=2764, Public=3231, Private=3233, Shortcode=2742; `0x381958` variant (`kind 27`); Shortcode entry `0x3825a0` (Join=3230) | Photon lobby/create/join flow | DEGRADED / OUT OF SCOPE (§7.1) |
| Challenges submenu | table `0x3819a0`: Hourly=3273, Daily=3274, Weekly=3275; result notices ph 2735-2737 | Timed online challenges | DEGRADED / OUT OF SCOPE (§7.4) |
| Customise | title `0x384fe8` (Character=2508); Body=3156, Head=3600, Clothing=3157, Weapons=3158, Randomise=2504 (confirm ph 2070/2071/2072) | Link hub to detail tables below | IN SCOPE |
| Customise > Body | table `0x382af8`: Gender=3601, Skin colour=3616, Blemishes=3667, Height=2700, Fat=3605, Muscle=3606, Neck/Chest/Hand/Waist/Hip/Feet size=3621/3617/3619/3622/3620/3618 | 12 sliders/selectors | IN SCOPE |
| Customise > Head | table `0x3832c0`: Overall, Hair, Eyes, Ears, Nose, Mouth, Lips, Chin; sub-tables Eyes `0x382c48`, Hair `0x382d68`/`0x382df8`, Nose `0x382e70`, Ears `0x382f48`, Overall `0x382fc0`, Mouth `0x3830c8`, Lips `0x3831a0`, Chin `0x383230` | Facial sliders (e.g. Colour/Size/Angle/Separation/Wide/Round/Brow…) | IN SCOPE |
| Customise > Clothing | table `0x3833c8`: Head wear=3611, Eye wear, Tops, Bottoms, Shoes | 5 categories | IN SCOPE |
| Customise > Weapons (detail) | hub `0x384ec8`; per-weapon tables e.g. `0x383710` Pistol, `0x383a10` Shotgun, `0x383d10` Minigun, `0x384010` Flamethrower, `0x384310` Grenades, `0x384610` Rocket, `0x384910` Laser (each: projectiles/flames/beam/explosion + Body rows, `kind 12` = -4/ph rows are damage falloff slots, not text) | Appearance/damage previews for the 10 weapons in §3.4 | IN SCOPE |
| Options (hub) | title `0x386290`; Controls=1364, Graphics=1600, Camera=1591, Music playlist=2786 (kind 38), Speed units=3216 (kind 38) | 5 rows; Speed units cycles MPH=3217/KM/H=3218 (verified persisted, §5) | IN SCOPE (music row partially DEGRADED, §6) |
| Options > Controls | two parallel sets: `0x386458`/`0x3864e8`/`0x386578` and duplicate `0x3865d8`/`0x386668`/`0x3866f8` (Sensitivity=1520, Linearity=1521, Control Method=2855, Aiming Style=2512, Invert X/Y=2515/2516, Driving=3013, Aiming=2517, Calibrate ph 1522-1524) | The duplication (likely per input scheme) is in the binary; which set a given host shows is not proven statically | IN SCOPE |
| Options > Graphics | tables `0x3861e8` and `0x386848`: Automatic=1587, Resolution (%)=1588, Shader quality=1589, Draw distance=1590 (+ kind 37 row) | 4 settings | IN SCOPE |
| Options > Camera | tables `0x386170` and `0x3867d0`: On foot=1593, In vehicle=1592, Height=1464 | 3 settings | IN SCOPE |
| Extras | MAIN row ph 1359 only; **no static Extras table exists** in the aligned scan of `.data.rel.ro` (`0x381490`-`0x38d850`) — the screen is code-built. Neighbouring tables it plausibly aggregates: Credits `0x385b10` (story-text rows from `0x385b88`), Reset `0x385f48`/`0x385fc0`/`0x386038` (Campaign/Story), Privacy `0x386110` > Policy `0x386098` | Shop=3436, Replays=1392, Ad Break=3435 phrases sit in the same text range | Contents IN SCOPE where local; Shop/ads DEGRADED (§7.5) |
| Help | hub `0x3856f0`: Game Modes, Controls, Mini Map=3024, Cops=3022, Support; variant `0x385a68` (Goal instead of Game Modes); bodies at `0x3851b0` (Controls: Move & Attack/Vehicles/Driving/Tanks/Helicopters), `0x3854e0` Game Modes, `0x3855e8` Mini Map, `0x385630` Cops, `0x385678` Support ("Go to website?") | Local help texts are static phrase bodies | IN SCOPE except Support website (DEGRADED, §7.6) |
| Pause / End / Results | Pause `0x386b18` (Resume=1386, Options, Help, End=1661); End `0x386a88` (Respawn=1466, Restart=2869, Quit=2099, each with Are-you-sure? ph 2070); RESULTS `0x386c08`/`0x386c98` (Settings=2776, Ready=2773); Replay complete `0x386cf8` (Continue=2110); Playing-time top-up `0x386a10` (+10 mins/+1 hour/+5 hours, ph 3213-3215) | In-match lifecycle dialogs | IN SCOPE except Playing-time purchase (§7.5) |

Shared confirm dialog everywhere: `Are you sure?` ph 2070 with
Yes=2071 / No=2072.

## 3. Modes, maps, vehicles, weapons

### 3.1 Game modes (9)

Phrase ids 2600-2608 with matching descriptions 2650-2658 and help bodies
`0x385258`..`0x385498`:

| # | Mode (ph) | Rule (ph+50 description, abridged) |
|---|---|---|
| 2600 | Brawl | Most kills; points lost for suicide |
| 2601 | Gang Warfare | Teams; most kills wins |
| 2602 | Capture The Swag | Take rival swag to your base |
| 2603 | Kingpin | Score inside the marked zone (double alone) |
| 2604 | Conquest | Control zones to steal enemy points |
| 2605 | Race | First over laps wins |
| 2606 | Sprint | First across the line wins |
| 2607 | Knockout | Last place eliminated each clock cycle |
| 2608 | Rampage | Solo; target score by missions/havoc (2658) |

Custom-mode Options variants (9 tables listed in §2) correspond to these
modes; local single-player Custom is IN SCOPE.

### 3.2 Campaign structure

- Episodes/ranks ph 2880-2886: Crook, Thief, Hit Man, Goodfella, Yakuza,
  Godfather, Epilogue.
- Story levels (§2): 6 named levels.
- Named events (title/description phrase pairs, count verified by script):
  block A ph 2900-2998 = 50 (e.g. Banger Racing, One Man Army=2958,
  Telephone Trauma=2956), block B ph 3100-3150 = 26 (e.g. Tanks A Lot=3140,
  Requiem Mass=3150), block C ph 3800-3830 = 16 (e.g. Tank Knockout=3802,
  Weapon Soup=3814). Total 92 title/description pairs in the text corpus.
  Reachability of every pair in this build is **not** proven (phrases may
  include unused legacy text; cf. PSX-era strings ph 2164-2178).
- Crook single-player path is the verified playable route on both tracks
  (`PLAN.md` N2.1; roadmap P6 notes).

### 3.3 Maps and cities — discrepancy recorded, not smoothed over

- **Asset evidence:** `web/assets/Data/Maps/` contains 12 numbered map
  packs `0`..`11`, each with exactly 7 files
  (`.amct .cmap .env.pak .ref.pak .rem.pak .vis.pak .zones`; 84 files),
  plus `MapTextures/` (25 files incl. `Info.dat`). This matches the APK
  asset tree (`docs/research/APK_ANALYSIS.md:127-133`).
- **Text evidence:** only 3 city names exist in the English bank:
  Freedom City=1840, Los Francos City=1841, Corona City=1842 (also as the
  numbered list 2170-2172 `1./2./3.`). Legacy demo/lite strings
  ph 1514-1519 ("full version's 10 other cities") refer to a different
  (lite) product and must not be read as this build's city count.
- Conclusion: inventory **12 map packs** and **3 named cities**; the
  map↔city mapping is code/data-driven and was not resolved statically.
  No city names beyond the three are claimed.

### 3.4 Vehicles (28) and weapons (10)

Vehicles ph 2330-2357 (contiguous, count verified): Mundaneo, Pug, Portia,
Bus, Vapour, Pug GTI, Fjord, Van, Limo, Cop car, Scooby, Tank, Evo, Taxi,
Ice cream van, Pickup truck, Hotrod, Helicopter, Pug Racer, Truck, SWAT
van, RC truck, Remote controlled car, Boat, Rocket car, Vapour GT, X550R,
Rambler.

Weapons (Customise hub `0x384ec8`, 10): Pistol=1936, Shotgun=1922,
Minigun=1921, Flamethrower=1919, Grenades=1920, Rocket=1918, Laser=1947,
Knife=1945, Explosives=1937, Auto Turret=1946.

## 4. Asset inventory (counts from the shipped tree)

| Asset class | Count | Evidence |
|---|---:|---|
| Total manifest entries | 841 | `wasm_translator/asset_manifest.json` (script-verified) |
| Map packs | 12 x 7 files | `web/assets/Data/Maps/` listing |
| MapTextures | 25 files | `web/assets/Data/Maps/MapTextures/` |
| Speech clips (`.ama`) | 514 | `web/assets/Data/Speech/`; also `APK_ANALYSIS.md:127,167,216` |
| Shaders (`.glsl`) | 76 | `web/assets/Data/Shaders/`; `APK_ANALYSIS.md:127` |
| Additional `.dat` payloads | meshes/animation/SoundData/MapRoute etc. | `strings` refs in §9; `APK_ANALYSIS.md:131-133` |
| Skydome `.webp` (3, lossy) | platform-gated, never decoded | `tools/cover/bucket_report.md:200-238` (D11a): loader only ever asks for `%s.amct` |
| Bundled music `music.m4a` | 1,601,847 B | §6; `P5_MUSIC_BRIDGE.md` scope |

## 5. Persistence

Save-file names found as engine string literals (`strings -a
web/engine/libpayback2.so`): `Payback.ini`, `Backup.sav`, `Resume_.sav`,
`_Resume_.sav`, `Retry.sav`, `Slot%d.ini`, `receivedURL.dat`
(also `scene_libc.mjs:25`).

| File | Guest role | Web port | Native port | Scope |
|---|---|---|---|---|
| `Payback.ini` (26,744 B) | Settings/customisation + progress | Written by guest serializer `0x31d0d8 -> 0x210b58 -> 0x1da718 -> 0xef7ec`; restored via `0x1eb340`; Round-trip PASS (SCOPED) on tab-hide (`SAVE_WRITE_ROUNDTRIP.md:6,23-26`; `ARCHITECTURE.md:51`) | Flush code exists (`port/src/main.c:1481-1495`, `PB_SAVE_STATE` -> `0x31d0d8`) but acceptance N2.4 is NOT STARTED (`PLAN.md` N2.4) | IN SCOPE; immediate-unload (`pagehide`) and Android byte-compare still open |
| `Backup.sav` (26,744 B) | Full save mirror | Same serializer/round-trip as above | Same as above | IN SCOPE (same caveats) |
| `Resume_.sav` / `_Resume_.sav` | Mid-mission resume snapshot (name evidence only) | No dedicated verification found; treated as guest-managed files in the same VFS | Same | IN SCOPE as guest files; behaviour UNVERIFIED in this inventory |
| `Retry.sav`, `Slot%d.ini` | Retry/slot saves (name evidence only) | As above | As above | IN SCOPE as guest files; behaviour UNVERIFIED |
| `receivedURL.dat` | Persisted invite/deep-link string | Written via guest file path (`scene_libc.mjs:25`) | Same VFS mirroring (`port/src/main.c:30`) | DEGRADED (invite content never arrives, §7.3) |

Correction to an older hypothesis: `bucket_report.md` D9h
(`tools/cover/bucket_report.md:280-317`) guessed the bit-packer at
`0x1518a0` was the save writer. The measured path
(`SAVE_WRITE_ROUNDTRIP.md:17`) shows `0x1518a0`/`0x16282c` never execute;
the real serializer is `0x1da718`. The D9h text is retained there as
history and must not be cited as current.

Cloud save is a separate, unavailable path — see §7.2.

## 6. Audio

| Channel | Guest evidence | Web behaviour | Native behaviour | Scope |
|---|---|---|---|---|
| SFX/UI stings (OpenSL queue) | Engine imports only `slCreateEngine`; all else via OpenSL ES 1.0 object model (`port/src/opensles_shim.c:3-5,797-821`; installed at `port/src/main.c:1304`) | `SLAndroidSimpleBufferQueueItf.Enqueue` -> AudioWorklet sink (`wasm_translator/scene_audio.mjs:3-4`); in-match guest PCM can still be zero — P5/W1.3 open (`P5_MUSIC_BRIDGE.md:95,135-138`) | CoreAudio queue via same OpenSL shim; headless gate passes, device-mode parity open (`PLAN.md` N2.3) | IN SCOPE, verification incomplete |
| Speech (Opus-in-`.ama`) | 514 `.ama` clips (§4); decoder in guest | Played through guest mixer path above | Same | IN SCOPE |
| Speech **encode** (Opus encoder) | `opus_encoder_ctl` covered bucket | Never executed (`bucket_report.md:26,72-74,94`) — no voice-chat encode in reachable flows | Same guest code, never reached | DEGRADED / OUT OF SCOPE (needs Photon voice path) |
| Bundled music `music.m4a` | `ANDROID_startMusic(-2)` / playlist index 2->track 0 (`P5_MUSIC_BRIDGE.md:7-9,51-62`); guest list `[stop, all device songs, "Payback music"]` | Host bridge plays `web/audio/music.m4a` looping vol 1.0; real-input OPTIONS click-through verified headless (`P5_MUSIC_BRIDGE.md:64-67,120-138`) | No equivalent bundled-track bridge verified in native record searched | IN SCOPE (web PASS scoped; native unverified here) |
| Device MediaStore playlists | `ANDROID_getNumPlaylists/Name/Id`, `HW_IsPlaylistPermissionGranted`; Android reads `MediaStore.Audio.Playlists` (`APK_ANALYSIS.md:244`) | Shim synthesises exactly 1 playlist ("Payback music", id 1) (`jni_env_shim.mjs:608-634`; `P5_MUSIC_BRIDGE.md:56`); device tracks `-1`/`>=0` never play, warn once each (`P5_MUSIC_BRIDGE.md:67`) | Native shim has no playlist surface comparable to web (defaults return 0, §7) | DEGRADED / OUT OF SCOPE by design (Android+permission only) |
| Intro video `PlayIntro` | `res/raw/intro.mp4` in APK (3,845,533 B, `unzip -l`) | Fake intro state via JNI (`ANDROID_isIntroPlaying`); no video decode claimed | Same fake (`port/src/jni_env.c:360ff` comment block) | DEGRADED (cosmetic) |

## 7. Unavailable / external services (R4.3)

Rule applied throughout: an unavailable service is documented with its
guest evidence and its port-visible degradation. Nothing below is
simulated as working. Default JNI answers in both ports are the root of
most degradations: web returns `0` for unknown booleans/ints
(`wasm_translator/jni_env_shim.mjs:511-540`: every boolean incl.
`GMS_isSignedIn` -> 0, `ANDROID_isOnline` -> config default 0 at `:524`,
empty strings except language `en`/country `GB` at `:505-540`);
native returns `0` likewise except the two documented specials
`GMS_getLastInviteVariant -> -1` and `HW_GetTellAFriendSentType -> 3`
(`port/src/jni_env.c:504-533`).

### 7.1 Photon multiplayer — DEGRADED / OUT OF SCOPE

- Guest evidence: ExitGames Photon statically linked (`LoadBalancing::Client`,
  `PhotonPeer`, `Chat::Client`, `EnetConnect`, encryption exchange;
  `APK_ANALYSIS.md:101,142`); symbols in the engine (`nm`: `0x30a424`
  `onOperationResponse`, `0x308764`/`0x319510` `onEvent`). Coverage bucket:
  4 functions / 5,063 insns, "needs a live Photon server"
  (`bucket_report.md:23,47-54,91,177,234`). Crypto companions
  (`egbn_*`, `egaes256_*`, 4 fn / 4,236 insns, `bucket_report.md:24,56-63,92`)
  are Photon's session encryption.
- Guest UI still present: Multiplayer submenu (§2), lobby phrases
  (ph 2733-2775: Finding match/Connecting/Unable to join room), chat
  welcome ph 2066, mute/block phrases 2894-2897.
- Port behaviour: Photon functions never execute in either port (no
  server, no network stack for them); menus reach sign-in/consent text
  and stop. Never presented as a working connection.
  `ANDROID_isChatAllowed -> 0` in both shims (web `:522-524` comment;
  native default 0).

### 7.2 Cloud save / account sync — DEGRADED / OUT OF SCOPE

- Guest evidence: `GAME_MergeData` JNI entry -> `PROFILE_QueueMergeCloudSavedData`
  (`0x20d5e0`) -> drainer (`0x20d4c0`) -> `SETTINGS_MergeSaveBuffer`
  `0x1db0ec` (16,494 insns), "no native producer exists"
  (`bucket_report.md:107-109,270`); string `HW_WriteToCloud` in the JNI
  surface (`strings` §9); cloud PHP endpoints at `0xeb77c`
  (`%s/a.php`, `%s/a_us.php`, `%s/a_we.php`) and `0xf0a38`
  (`%s/%c.php?challenge_id=…&player_id=…`) (`bucket_report.md:155-157`).
- Port behaviour: local files only (§5). No merge ever occurs; no cloud
  account exists to merge with. Local save is **not** cloud save.

### 7.3 Google Play Games / GMS — DEGRADED / OUT OF SCOPE

- Guest evidence: JNI strings `GMS_isSignedIn`, `GMS_startSignIn`,
  `GMS_getCurrentPlayerId/DisplayName`, `GMS_submitToXpLeaderboard`,
  `GMS_getXpLeaderboard*`, `GMS_getAchievementProgress`,
  `GMS_setAchievementProgress`, `GMS_getNumFriends`, `GMS_getFriend*`,
  `GMS_getLastInviter`, `GMS_getLastInviteVariant`, `GMS_boughtIAP`
  (`strings` §9). APK bundles Play Games 23.1.0 / Sign-In 20.7.0
  (`APK_ANALYSIS.md:94,557`). Guest text: "Please sign in to Google Play"
  ph 2749, leaderboards ph 3455-3459, achievements ph 3320ff.
- Port behaviour: `GMS_isSignedIn -> 0`, `GMS_getLastInviteVariant -> -1`
  (no invite), `GMS_getLastInviter -> ""` in web
  (`jni_env_shim.mjs:505-524`); native same specials (`jni_env.c:518-525`).
  Invites via `payback2://invite=` (`APK_ANALYSIS.md:142,447`,
  `ANDROID_getReceivedURL -> ""`) never arrive. Achievements/leaderboards
  silently do not progress — and are not claimed to.

### 7.4 Apex backend / challenges / server time — DEGRADED / OUT OF SCOPE

- Guest evidence: AGAPI PHP templated URLs (`%s/%c.php?a=%d…`, `%s/cp.php…`
  7-int telemetry) and first-party endpoints
  `http://www.apex-designs.net/pb2scripts_2106_14_android`,
  `pb2_invite.php?game_id=`, `privacy_policy.html`, `payback2_faq_android.html`
  (`APK_ANALYSIS.md:100-103,518-545`; all reproduced by `strings` §9).
  `fetchServerTimestamp` anti-cheat (`APK_ANALYSIS.md:103,545`).
  Hourly/Daily/Weekly challenge phrases ph 2735-2737, 3273-3276.
- Port behaviour: no fetch implementation is wired to these guest paths;
  challenge results/leaderboards never populate. The ports make no claim
  of backend reachability (the endpoints' current liveness was not tested
  and must not be assumed).

### 7.5 Ads and billing/IAP — DEGRADED / OUT OF SCOPE

- Guest evidence: `HW_ShowInterstitial`, `HW_PlayVideoAd`, `HW_CanPlayVideoAd`,
  `HW_CanShowInterstitial`, `ANDROID_GetAdViewed`,
  `ANDROID_setAdPriorityVideo/Interstitial`, `GMS_buyIAP`,
  `GMS_getIAPTitle/Price/Description`, `GMS_haveIAPsUpdated`,
  `ANDROID_haveMadePurchase` (`strings` §9). APK: AdMob 24.5.0 + 8-network
  mediation, Billing 7.0.0 (`APK_ANALYSIS.md:92-94,264-288,554-557`);
  client-side-only entitlements `coin_unlimited`, `noads`, `coin_doubler`
  (`APK_ANALYSIS.md:343-346`). Guest shop text: Coin Doubler=3460,
  Unlimited Coins=3461, Ad Break=3435, Watch ad=3437, Restore Purchases=2789,
  playing-time packs ph 3203-3207.
- Port behaviour: web int default makes `ANDROID_getAdViewed -> 0`
  ("not viewed", `jni_env_shim.mjs:517`); booleans `HW_Can*Ad -> 0`;
  `GMS_*IAP -> 0/""`. No ad is shown and no purchase is possible or
  faked: coin-doubler/unlimited/multiplayer-time items are simply
  unobtainable in the ports. (Original Android granted them client-side
  only — `APK_ANALYSIS.md:580` — which the ports deliberately do not
  reproduce as a fake store.)

### 7.6 Share / rate / tell-a-friend / privacy / notifications — DEGRADED / OUT OF SCOPE

- Guest evidence: `ANDROID_AskToRate`, `ANDROID_GetRateStateUpdated`,
  `ANDROID_GetAskedToRate`, `ANDROID_GetEnjoying`, `ANDROID_ShareText`,
  `ANDROID_doShareType`, `ANDROID_tellAFriend`, `ANDROID_GetShareInviteLinkInProgress`,
  `HW_CanTellAFriend`, `HW_GetTellAFriendSentType`, `HW_OpenURL`,
  `ANDROID_ShowPrivacyOptions`, `ANDROID_addNotificationToQueue` +
  `ANDROID_init/clear/closeNotificationQueue` (`strings` §9). Guest text:
  Rate Payback 2=3067, Tell your friends=3070-3071, share by
  Twitter/Facebook/Email ph 3277-3283, Privacy>Policy (§2).
  In the original Java several of these were already empty stubs
  (`HW_LogEvent`, `HW_ShowMoreApps`, `GMS_invitePlayers`;
  `APK_ANALYSIS.md:288,468-473`), and reminders were non-functional on
  Android 13+ (`APK_ANALYSIS.md:460-466`).
- Port behaviour: `HW_GetTellAFriendSentType -> 3` ("not sent") in both
  ports — returning 0 caused a reward loop rewriting saves ~56x/s
  (`jni_env_shim.mjs:510-512`; `jni_env.c:526-533`). Rate/share dialogs
  therefore never complete and never award coins/emails. Privacy/policy
  links have no browser target wired (no `HW_OpenURL` handler).
  Notifications are inert (no queue consumer in either host).

### 7.7 PairIP anti-tamper — not a guest feature; OUT OF SCOPE by construction

- Guest evidence: `com.pairip.application.Application`, signature check
  (`APK_ANALYSIS.md:44,70-79,590`), `libpairipcore.so` 525 KB
  (`APK_ANALYSIS.md:179`), `VENDING.CHECK_LICENSE` permission
  (`APK_ANALYSIS.md:237`).
- Port behaviour: the ports run the already-patched engine `.so`/WASM
  with plaintext `.text`; the PairIP VM entry `ExecuteProgram` is a
  required stub (`port/src/shims.c:135`). PairIP never runs and must
  never be simulated — there is no user-visible PairIP feature to degrade.

### 7.8 Platform-gated decoder/crypto remainders — DEGRADED / OUT OF SCOPE

- WebP kernels: 16 fn / 15,942 insns PLATFORM-GATED; the shipped Android
  assets use `.amct` for every texture including the 3 parallel skydomes
  (`bucket_report.md:200-238`).
- JNI-android-bridge bucket (2 fn / 1,462 insns:
  `GameActivity_register 0x31bac4`, `GameActivityMotionEvent_fromJava 0x31e0c0`):
  Android-only by construction (`bucket_report.md:25,65-70,93`); the ports
  supply their own GameActivity/input bridges instead.
- Total accounting: all 137 uncovered >=500-insn functions carry a named
  reason (`bucket_report.md:185,234-239`); per `PLAN.md` W1.5 the
  accounting is complete with one hypothesis measurement outstanding.
  Coverage is not a completion metric and no row above claims coverage as
  feature parity.

## 8. Summary matrix

| Feature group | Scope | Web desktop | Native macOS |
|---|---|---|---|
| Main/Play/Story/Campaign/Custom menus, single-player modes (9), 12 map packs, 28 vehicles, 10 weapons, Customise, Options (Controls/Graphics/Camera), Help (local) | IN SCOPE | Playable path verified in prior records; full menu-by-menu acceptance not claimed here | Playable campaign path (N2.1 PASS scoped) |
| Save read/write (`Payback.ini`/`Backup.sav`) | IN SCOPE | PASS (SCOPED), tab-hide round-trip | Code present, N2.4 NOT STARTED |
| OpenSL SFX/speech, bundled `music.m4a` | IN SCOPE | Music bridge verified; in-match PCM still open (W1.3) | Headless gate passes; device parity open |
| Device MediaStore music | DEGRADED / OUT OF SCOPE | 1 synthetic playlist only | No equivalent surface |
| Photon multiplayer + chat | DEGRADED / OUT OF SCOPE | Never connects | Never connects |
| GMS sign-in/achievements/leaderboards/invites | DEGRADED / OUT OF SCOPE | Signed-out defaults | Signed-out defaults |
| Cloud save merge, Apex AGAPI/challenges/server-time | DEGRADED / OUT OF SCOPE | Local files only | Local files only |
| Ads, billing/IAP, playing-time purchases | DEGRADED / OUT OF SCOPE | No ads, no store (not faked) | No ads, no store (not faked) |
| Rate/share/tell-a-friend, privacy links, notifications | DEGRADED / OUT OF SCOPE | Inert defaults (type 3 / 0) | Inert defaults (type 3 / 0) |
| PairIP, WebP desktop path, Opus encode | DEGRADED / OUT OF SCOPE | N/A by construction | N/A by construction |

## 9. Reproduction commands (all exit 0 unless noted)

```sh
shasum -a 256 web/engine/libpayback2.so extracted_apkm/base.apk web/audio/music.m4a
unzip -p extracted_apkm/base.apk res/raw/music.m4a | shasum -a 256
unzip -l extracted_apkm/base.apk 'assets/Data/Additional/*'   # phrase file sizes
python3 -c "import lzma,struct; d=lzma.decompress(open('web/assets/Data/Additional/Phrases_main.dat','rb').read(),format=lzma.FORMAT_ALONE); print(len(d))"  # 53000
objdump -d --start-address=0x198370 --stop-address=0x198500 web/engine/libpayback2.so  # GetPhrase proof, §1.1
strings -a web/engine/libpayback2.so | grep -E '^(ANDROID_|GMS_|HW_|GAME_)'            # JNI surface, §7
strings -a web/engine/libpayback2.so | grep -i 'apex-designs\|\.php'                  # backend URLs, §7.4
strings -a web/engine/libpayback2.so | grep -E '\.(sav|ini|dat)'                      # save names, §5
nm -D web/engine/libpayback2.so | grep -i photon                                      # Photon symbols, §7.1
ls web/assets/Data/Maps web/assets/Data/Speech web/assets/Data/Shaders                # §4 counts
grep -n 'photon-networking' tools/cover/bucket_report.md                              # §7 buckets
```

Phrase/menu resolution used for §2-§3: LZMA-decompress the three
`Phrases_*.dat` files; bank 1 English offsets
`main[2650+(id-1351)]` for ids 1351-4000 and
`level[2700+1800+id]` for ids 0-449; read 24-byte entries at
vaddr-0x4000 offset in `.data.rel.ro` (script logic as described in §1;
no file outside this document was modified to produce it).

## 10. Limitations

1. Static analysis only. Screen flow (which table follows which tap),
   Campaign/Extras code-built screens, and per-mode Options table
   assignment were inferred from table structure, not driven at runtime.
2. Map-pack ↔ city-name mapping unresolved (§3.3); event-pair
   reachability unproven (§3.2); `Resume_/Retry/Slot` file behaviour
   unverified beyond names (§5).
3. Small-index phrases (0-449) were resolved with the derived
   bank/block formula; the two `Controls` table sets and the `kind 10/37`
   rows' exact host semantics are recorded, not interpreted.
4. Liveness of `apex-designs.net` endpoints and Photon app IDs was not
   tested (and no network claim is made either way).
5. Port-status cells summarise existing verification records
   (`SAVE_WRITE_ROUNDTRIP.md`, `P5_MUSIC_BRIDGE.md`, `PLAN.md` rows);
   this inventory presents no new runtime measurements.