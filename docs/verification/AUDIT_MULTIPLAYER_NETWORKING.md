# Multiplayer / networking audit — why multiplayer does not work in the ports

Date: 2026-12-10. Scope: static audit only. No external network calls were
made, no multiplayer server was contacted, and no window was opened (no
headless probe was run; see Limitations). This file is the only file changed
by this audit.

Artifact identity (re-verified during this audit):

- Engine `web/engine/libpayback2.so` SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`
- Browser artifact `wasm_translator/scene.wasm` SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (matches the pinned `6543e22b…` required by the brief)

## Verdict

Claim: **Multiplayer is not implemented in either port, and this is a
documented scope exclusion, not a regression.** The single-player paths that
were re-scoped under `R4.3` (`PASS (SCOPED)`, meaning "scoped and evidenced",
not "working") are unaffected. The guest's Photon code is present and intact
in the binary but is never reached in the ports, for three independent
reasons, any one of which is sufficient alone:

1. JNI gates answer "signed out / offline" before any Photon call
   (`GMS_isSignedIn -> 0`, `ANDROID_isOnline -> 0`, `ANDROID_isChatAllowed -> 0`).
2. The guest's socket imports have no working implementation on web, and a
   deliberately stubbed DNS on native.
3. There is no server in this repo and no evidence any Photon server
   (cloud app or self-hosted) is reachable with the embedded credentials;
   liveness was not tested (no external calls, per brief).

Severity: **HIGH for feature completeness** (P7 cannot exit while
multiplayer is a guest-facing menu), **no severity as a regression**
(never worked in the port; single-player unaffected; no crash/hang/data-loss
evidenced statically — the UI dead-ends at sign-in/consent text, see
"User-visible behaviour"). Latent risk if the gates are ever flipped without
the transport work: see stub inventory, items W-2/N-3.

Status labels (AGENTS.md vocabulary):

| Feature | Status | Note |
|---|---|---|
| Photon multiplayer (LoadBalancing + Chat) | NOT STARTED | Scoped out under R4.3 `PASS (SCOPED)` (scope definition only) |
| GMS sign-in / achievements / leaderboards / invites | NOT STARTED | Signed-out defaults in both ports (FEATURE_INVENTORY §7.3) |
| Apex AGAPI / challenges / server time (`httpGet`) | NOT STARTED | No JNI handler; returns null/empty |
| Native socket transport primitives | IN PROGRESS (partial) | Real `socket/connect/setsockopt` wrappers exist; DNS stubbed; `send/recv/select/ioctl` resolve via host `dlsym` (see N-2) |
| Browser socket transport | NOT STARTED | No handlers registered (W-1) |

## 1. The expected multiplayer stack in the original game

All evidence below is from the pinned `libpayback2.so` (read-only
`nm -D` / `strings -a` / `objdump -d`) cross-checked against
`docs/reference/FEATURE_INVENTORY.md` §7 and `tools/cover/bucket_report.md`.

```
Guest UI (engine, phrases)
  Play > Multiplayer (table 0x381898: Quick=2764, Public=3231,
                      Private=3233, Shortcode=2742; join 0x3825a0)
  Challenges (Hourly/Daily/Weekly, ph 3273-3275)     [Apex HTTP, below]
        |
        v  JNI gates into Java (PaybackActivity)
  GMS_isSignedIn / GMS_startSignIn .................. Google Play Games
  ANDROID_isOnline, ANDROID_isChatAllowed ........... platform state
  ANDROID_getReceivedURL ("payback2://invite=") ..... invite deep links
        |
        v  ExitGames Photon C++ SDK, statically linked (1,762 ExitGames
           dynamic symbols; LoadBalancing::Client, Chat::Client,
           Photon::PhotonPeer, Internal::{EnetPeer,TPeer,EnetConnect,
           TConnect,PhotonConnect})
  LoadBalancing::Client::connect(auth, region, appId, protocol)
    - opAuthenticate -> NameServer -> Master -> Game server (rooms:
      opCreateRoom/opJoinRoom/opJoinRandomRoom/opJoinLobby;
      Quick = join-random, Public/Private/Shortcode = named rooms)
    - onOperationResponse 0x30a424 (2,385 insns), onEvent 0x308764
  Chat::Client::connect / onEvent 0x319510 ......... text chat (no voice:
                                                      opus_encoder_ctl is in
                                                      the never-executed bucket)
  Session encryption: opExchangeKeysForEncryption, egbn_* (BN montgomery),
    egaes256_* (AES-256). NOT TLS — no OpenSSL/libssl import exists in the
    dynamic symbol table (149 undefined symbols; none are ssl/tls/curl).
        |
        v  Transport (PhotonConnect subclass selected by protocol byte)
  EnetConnect (UDP):  socket(AF_INET=2|SOCK_DGRAM=2|IPPROTO_UDP=17,
                             or AF_INET6=10)  @0x33bae4; default port 5055
  TConnect  (TCP):    socket(AF_INET|SOCK_STREAM=1|IPPROTO_TCP=6,
                             or AF_INET6)      @0x3367b8; default port 4530
  sendBuffer/recvBuffer (@0x325d34/@0x32608c) call PLT send/recv
  getAddrInfo (@0x325f84) calls getaddrinfo; reads ai_family@+4,
    ai_addr@+0x20 (Bionic addrinfo layout), port parsed from "host:port"
    in PhotonConnect::startConnection (@0x3266f8)
    |
    +--> Photon Cloud (NameServer/Master/Game/Chat servers, app-id based)
    |    OR self-hosted Photon Server (Master+Game+Chat apps) — same wire
    |    protocol. There is NO peer-to-peer LAN mode in this SDK path:
    |    Photon is client-server; "LAN play" still needs a Photon Server.
    v
  Apex backend (parallel, not Photon): PHP AGAPI over Java
    httpGet(String) JNI ("httpGet" string in .so; PaybackActivity.java:2173
    in APK_ANALYSIS.md:372)
    http://www.apex-designs.net/pb2scripts_2106_14_android
    %s/a.php, %s/a_us.php, %s/a_we.php (cloud save, 0xeb77c)
    %s/%c.php?challenge_id=%d&player_id=...   (challenges, 0xf0a38)
    pb2_invite.php?game_id=%s                 (invites)
```

Guest-side facts that constrain any fix:

- **Two UUID-shaped app-id literals** are embedded in `.rodata`
  (file offsets `0x66259` and `0x6a778`; recoverable with
  `strings -a -t x web/engine/libpayback2.so` filtered for UUID shape).
  Consistent with separate LoadBalancing and Chat Photon app IDs.
  Prefixes `b7936cff-…` / `41399564-…` recorded here without reproducing
  the full values in this document. **Validity, region binding and
  liveness were not tested.**
- **No WebSocket transport class exists in the binary** (no `WsConnect`/
  `WebSocket` symbol; only `EnetConnect` (UDP) and `TConnect` (TCP)).
  The guest therefore cannot speak `wss://` to Photon Cloud as-is, on any
  target, without a translation layer *below* the guest's socket calls.
- **No TLS in the guest.** Photon session encryption is the SDK's own
  DH + AES scheme (`egbn_*`/`egaes256_*`, 4 fn / 4,236 insns,
  `bucket_report.md:56-63`). TLS, if wanted, must be provided by the host
  transport/relay, not the guest.
- No `localhost`/`127.0.0.1` literal, no region literal, and no
  `*.exitgames.com` hostname literal were found in strings. The
  NameServer hostname is the SDK constant (`LoadBalancing::Client::
  NAMESERVER` symbol exists) resolved at runtime via `getaddrinfo`;
  region is passed to `Client::connect`/`selectRegion` at runtime
  (value not statically determined here).
- Coverage bucket (dynamic, from a full played single-player session):
  `photon-networking` 4 fn / 5,063 insns "needs a live Photon server"
  (`bucket_report.md:47-54,91,177,234`); crypto companions never execute
  either (`bucket_report.md:56-63,92`). The Photon callbacks are
  import-gated: their only referrers are the import bridges below.

## 2. Stub inventory — current ports

### Web (static `scene.wasm` track; legacy Unicorn worker noted separately)

| ID | Item | Location | Behaviour today |
|---|---|---|---|
| W-1 | No `socket`/`connect` handlers registered | `wasm_translator/scene_runtime.mjs` (registrations at :569-710, :751-872, :1224-1240; no socket registration anywhere in `wasm_translator/*.mjs`) | Guest calls hit `failGuest` (:1074-1090, :1174): returns `0n` (fd 0 / fake success) in non-strict mode, throws `UnknownGuestCallError` in strict mode |
| W-2 | `send`, `recv`, `getaddrinfo`, `freeaddrinfo`, `setsockopt`, `ioctl`, `select` are PairIP "oracle GOT holes" with no relocation and no name in `symbol_map.json` | `wasm_translator/relocate.mjs:70-73` (slot list); `wasm_translator/build_scene.py:82-97` (`load_imports` only from `symbol_map.json`/`alias_map.json`, which contain `socket`/`connect` only) | Same `failGuest` path as W-1. The static build never wires them |
| W-3 | Legacy Unicorn worker emits return-0 trampolines for all oracle holes incl. network symbols | `web/wasm_engine_worker.js:499-506` (`getOrEmitShim` returns `0`), seeded at :2912-2914, :2942 | `getaddrinfo -> 0` (success) without writing the result pointer: guest would dereference garbage if reached. **Latent crash risk, currently unreachable (see §3)** |
| W-4 | JNI: every boolean incl. `GMS_isSignedIn`, `ANDROID_isChatAllowed` → 0; `ANDROID_isOnline` → `config.online` (default unset → 0); strings → `""` except `en`/`GB` | `wasm_translator/jni_env_shim.mjs:520-531` (bool), :532-544 (strings), :505-518 (ints: `GMS_getLastInviteVariant -> -1`, `HW_GetTellAFriendSentType -> 3`) | Multiplayer menu stops at sign-in/consent text; chat disabled; invites never arrive (`ANDROID_getReceivedURL -> ""`) |
| W-5 | No `httpGet` JNI handler (Apex AGAPI/challenges/cloud) | `wasm_translator/jni_env_shim.mjs` (no `httpGet` anywhere in `wasm_translator/*.mjs`, `port/src/jni_env.c`) | Generic object-method default returns null (`:543`); Apex endpoints never fetched from web |
| W-6 | `scene_libc.mjs` explicitly excludes sockets | `wasm_translator/scene_libc.mjs:28-31` | By design; no socket surface in the libc layer |
| W-7 | `web/vfs.js` `fetch()` is asset loading only | `web/vfs.js:93` | Not a guest-network path; no WebSocket/WebRTC code exists in `web/` |

No `WebSocket`, `RTCPeerConnection`, or raw-socket capability is used
anywhere in `web/` or `wasm_translator/` for guest traffic (grep-verified;
the only `connect()` matches are WebAudio graph connections).

### Native macOS (`port/`)

| ID | Item | Location | Behaviour today |
|---|---|---|---|
| N-1 | `getaddrinfo` is a hard stub | `port/src/shims.c:416-422` — sets result NULL, returns `-2` (`EAI_NONAME`), comment: *"networking arrives in a later phase"*; registered at :451 | First hard blocker on native: `PhotonConnect::getAddrInfo` (@0x325f84) sees non-zero return → error state, no connection attempted |
| N-2 | `send`/`recv`/`select`/`ioctl` have no explicit shim | oracle slots `port/src/oracle_holes.h:75-81`; wired in `port/src/elf_load.c:243-258` via `pb_shim_lookup` (`port/src/shims.c:113-160`) | They silently resolve via `dlsym(RTLD_DEFAULT)` (not in the poison list at `shims.c:118-135`): host-libc functions called directly with guest ABI. Mostly workable (same register ABI), with caveats: guest `fd_set`/timeval layout vs Darwin, `select` fd limits, flags constants |
| N-3 | Unresolved imports abort | `port/src/shims.c:54-91` (`pb_missing_import` prints the symbol and `abort()`s) | Any future Photon path that hits an unregistered import kills the process instead of degrading — must be fixed before gating is relaxed |
| N-4 | Real `socket`/`connect` wrappers exist, with Linux→Darwin translation | `port/src/shims.c:383-413` (AF_INET6 10→30, `SOCK_NONBLOCK`, sockaddr `sa_len`/family translation); registered :449-453 | Usable primitives, currently unreachable from Photon because of N-1. Caveat: `shim_setsockopt` (:426-428) passes level/optname through untranslated — Linux `SOL_SOCKET=1` does not match Darwin `0xffff`; guest setsockopt calls would target the wrong level until translated |
| N-5 | JNI defaults mirror web | `port/src/jni_env.c:500-543` (default return 0; specials `GMS_getLastInviteVariant -> -1` :518-526, `HW_GetTellAFriendSentType -> 3` :527-535) | Same signed-out/offline gates as W-4 |
| N-6 | `port/src/android_shim.c` has no network surface | grep: no socket/GMS/Photon handling (only generic zero stubs, e.g. :343-412) | Nothing to reuse there for transport; the work is in `shims.c` |

**Key asymmetry:** native is *closer* than it looks — real socket/connect
wrappers and (via `dlsym`) send/recv already function at the ABI level.
The native blockers are (a) the `getaddrinfo` stub, (b) sockaddr/addrinfo
layout synthesis (guest expects Bionic layout: family@+4, addr@+0x20),
(c) setsockopt constant translation, (d) the abort-on-missing stub,
(e) the JNI gates, and (f) the absence of a server. Web needs (e), (f),
plus an entire socket-API implementation, because browsers have no raw
UDP/TCP sockets at all.

## 3. User-visible behaviour today (static evidence)

- Main menu → Play → Multiplayer submenu exists (Quick/Public/Private/
  Shortcode). Selecting it reaches sign-in/consent text ("Please sign in
  to Google Play", ph 2749) and stops; the guest never enters the Photon
  lobby flow (phrases 2733-2775: Finding match/Connecting/Unable to join
  room are never displayed from a real attempt). This matches the
  recorded port behaviour in `FEATURE_INVENTORY.md:238-242` ("menus reach
  sign-in/consent text and stop. Never presented as a working connection").
- Because the JNI gates fire first, the dangerous stubs (W-1/W-3/N-3) are
  **currently unreachable from the UI**: no hang, crash, or fake-success
  connection is observable in normal play. This is the one piece of good
  news — the exclusion fails closed and honestly.
- Challenges (Hourly/Daily/Weekly) similarly never populate: `httpGet`
  has no handler (W-5), so no leaderboard/challenge data loads and no
  error is surfaced beyond inert defaults.
- GMS achievements/leaderboards are silently frozen in both ports
  (`GMS_isSignedIn -> 0`), as already documented (`FEATURE_INVENTORY.md:266-271`).

No headless probe was run for this audit: the stock launcher
(`tools/cover/launch.mjs`) defaults to `headless:false` (offscreen
windowed Chrome) and the brief forbids on-screen windows, allowing
headless only within 25 s; driving Play → Multiplayer → Quick through
the input bridge and asserting the dead-end within that budget was not
attempted rather than risk violating the constraint. The static gate
chain above (W-4/N-5 fire before any socket call; FEATURE_INVENTORY
§7.1 records the same menu behaviour from prior runtime passes) is
sufficient to explain the reported symptom. A confirmation probe is
listed as Phase 0 work below.

## 4. What "working" would require, per target

### Native macOS (direct sockets available)

1. Replace the `getaddrinfo` stub (`shims.c:416-422`) with a shim that
   calls Darwin `getaddrinfo` and **synthesises Bionic-layout results**
   (`ai_family`@+4, `ai_addr`@+0x20, `ai_next` chain the guest actually
   reads — verified at `0x325fd4-0x325fe8`), plus a working
   `freeaddrinfo`. Handing back a Darwin `addrinfo` directly will misread.
2. Translate `setsockopt` level/optname Linux→Darwin (`shims.c:426-428`);
   audit N-2's `dlsym` path for `select` (fd_set size) and `ioctl`
   (FIONREAD constants differ).
3. Replace abort-on-missing for network symbols (N-3) with logged
   failure returns (`-1`/`ENOSYS`) until each is implemented.
4. JNI policy decision: guest still gates on `GMS_isSignedIn`/
   `ANDROID_isOnline`. Options: (a) keep signed-out and accept that
   Photon auth runs anonymous (Photon `AuthenticationValues` with no
   GMS token — the guest's own code path must be verified to allow it),
   or (b) provide a clearly-labelled *local* identity shim (synthetic
   player id/name). Either way this is a product decision, not a
   transport detail; presenting a fake Google sign-in as real would
   violate AGENTS.md ("never call a local stub a successful network
   implementation").
5. A server: either (i) Photon Cloud reachable with the embedded app
   IDs (validity unknown — must be tested *with permission and network
   access*, outside this audit's constraints), with region selection
   confirmed against the guest's `connect` call, or (ii) a self-hosted
   Photon Server (proprietary ExitGames installer + licence; **not in
   this repo and not redistributable by us**), or (iii) a clean-room
   Photon-protocol server (large; see phases).

### Browser (no raw sockets; the hard target)

Browsers offer only WebSocket (message-oriented, TCP-like, `wss://`
only from https pages) and WebRTC DataChannels (datagram-like, but
peer-to-peer with signalling). The guest binary speaks neither: it calls
POSIX `socket/connect/send/recv/getaddrinfo/select` (W-1/W-2). Therefore:

1. **Implement the guest's socket API in JS** in `scene_runtime`
   (register real handlers for `socket`, `connect`, `send`, `recv`,
   `getaddrinfo`, `freeaddrinfo`, `setsockopt`, `select`, `ioctl`,
   `close`): allocate guest fds, buffer datagrams, honour non-blocking
   semantics via the existing JSPI/thread machinery. `getaddrinfo` shim
   returns synthetic Bionic-layout results pointing at a relay
   endpoint; `connect` is intercepted and remapped to the relay.
2. **A relay server is mandatory** for browser→Photon: JS (WebSocket)
   → relay (raw UDP to Photon port 5055 / TCP 4530). One WebSocket
   binary message per guest `send()` maps cleanly onto connected-UDP
   semantics; the relay must preserve message boundaries and ordering
   and handle the TCP transport variant stream-wise if the guest
   selects TConnect. Hosting, TLS (`wss`), auth-to-relay, and abuse
   limits are new infrastructure — none exists in this repo.
3. Alternatively WebRTC DataChannels to the same relay (better
   datagram semantics, worse operational complexity: STUN/TURN,
   signalling). Not recommended as v1.
4. Same JNI-policy and server questions as native. Mixed-content note:
   the Apex `http://` endpoints can never be fetched from an https page
   (W-5); a browser `httpGet` would need a same-origin proxy or the
   relay. This affects challenges/cloud, not Photon match traffic.
5. Mobile browsers (P3/M3.x) inherit all of the above plus the existing
   unclosed mobile gates; nothing multiplayer-specific is testable
   until desktop web works.

### Server infrastructure inventory (confirmed)

- In-repo: **none.** `find` for `*photon*`/`*relay*`/`*gameserver*`
  (excluding `node_modules`) returns only docs/coverage artefacts; there
  is no `Dockerfile`, compose file, Photon Server XML, or relay code.
- Embedded credentials: two Photon app-id UUIDs in the `.so` (§1);
  no region string, no custom-auth secret, no GMS OAuth client evidence
  in the engine binary (GMS is Java-side in the APK, not present here).
- Whether those app IDs are still valid / the Photon Cloud apps still
  exist is **unknown and was not tested** (brief: no external calls).

## 5. Phased plan (with effort estimates)

Estimates are engineering-days for one developer, excluding waiting on
third parties (licences, hosting). Each phase ends at a verification
record in `docs/verification/` per AGENTS.md evidence standard.

| Phase | Work | Effort | Exit evidence |
|---|---|---|---|
| 0. Honest dead-end + decision | (a) Optional ≤25 s headless confirmation probe of Play→Multiplayer dead-end (headless only). (b) Product decision recorded: pursue Photon Cloud, self-hosted, or permanent scope-exclusion. (c) If exclusion stands: guest-facing "multiplayer unavailable" path is already honest — just link this audit from FEATURE_INVENTORY §7.1 and close R4.3 wording. | 0.5-1 d (decision is the long pole) | Probe log/screenshot (headless) or recorded skip rationale; decision note |
| 1. Native transport completion | Real `getaddrinfo` with Bionic-layout synthesis + `freeaddrinfo`; setsockopt/select/ioctl constant translation; replace abort-stub with failure returns for network symbols; audit N-2 `dlsym` path. Still no server: guest should now reach a *real* connect attempt to a chosen host:port and fail with a real network error, not a stub error. | 2-4 d | Native headless test: PhotonConnect reaches `connect()` to a local `127.0.0.1` UDP/TCP listener (test harness, not a Photon server); no aborts; `git diff --check` clean |
| 2. Native end-to-end vs a server | **Requires Phase 0 decision + external server.** Photon Cloud: confirm app-id validity/region (needs permitted network access; not done in this audit). Self-hosted: procure Photon Server licence/binary, configure Master/Game/Chat apps matching guest ports (5055 UDP / 4530 TCP). Then: JNI identity decision (anonymous Photon auth vs labelled local identity), Quick/Public match between two native instances, chat, shortcode/private rooms. | Cloud: 3-6 d if app IDs live; Self-hosted: 1-2 w incl. procurement/setup; Clean-room Photon server: 4-8 w+ (not recommended without a dedicated effort) | Two-instance match record (both ends native), join/create-room/chat observed, limitations stated; regression test in `port/tests/` |
| 3. Browser transport via relay | Implement guest socket API in `scene_runtime` (W-1 fixes) with synthetic `getaddrinfo`/`connect` redirection; build/host the WS↔UDP/TCP relay (TLS, message-boundary preservation, both transports); same server decision as Phase 2; `httpGet` proxy endpoint if challenges are also scoped in. | 1.5-3 w (relay hosting/ops excluded) | Headless Chrome: two browser instances complete Quick match via relay; strict-mode run with zero `UnknownGuestCallError` for socket symbols |
| 4. GMS / Apex (only if scoped in) | Local-identity shim clearly labelled non-Google, or real Google sign-in (requires OAuth client + Play Games web reimplementation — a separate product). Apex `httpGet` via relay/proxy for challenges; achievements/leaderboards need a backend of our own (Google's are unreachable without Play Games). | 1 w (labelled local identity + httpGet proxy) to open-ended (real GMS) | Per-feature records; nothing presented as Google sign-in unless it is |

Recommended sequencing if multiplayer is re-scoped **in**: Phase 0 →
Phase 1 → Phase 2 (native first, cheapest proof) → Phase 3. If Photon
Cloud app IDs turn out dead at Phase 2, the honest outcomes are
self-hosted Photon Server (licence cost) or reverting to the documented
exclusion — not a simulation.

Explicitly **not** recommended: faking `GMS_isSignedIn -> 1` and/or
returning synthetic Photon responses so menus "appear to work". That
would violate AGENTS.md's evidence standard and the R4.3 principle
("unavailable services … not simulated as working").

## 6. Limitations of this audit

- Static analysis only: `nm -D`, `strings -a`, `objdump -d` on the pinned
  engine, plus source reading of both ports. No runtime/multiplayer
  attempt, no headless probe (see §3), no external network contact.
- Whether the embedded Photon app IDs are valid, which region the guest
  requests, and whether the guest permits anonymous (non-GMS) Photon
  auth were not determined — each needs either deeper guest-RE or a
  permitted live test.
- The exact protocol byte the guest passes to
  `LoadBalancing::Client::connect` (UDP/Enet vs TCP/TConnect) was not
  traced to its construction site; both transports are implemented in
  the SDK and both must be supported by any relay (Phase 3).
- Line numbers cite the working tree as found (2026-12-10), which had
  pre-existing uncommitted changes; they were taken from the files as
  read during this audit, not from a clean checkout.
- Effort estimates are judgement, not measurements.

## 7. Regression gate (proposed)

- `cd web && npm test` must keep passing; add a test asserting that
  `socket`/`connect`/`getaddrinfo` guest calls are *either* handled by
  a registered handler *or* produce a recorded `UnknownGuestCallError`
  in strict mode (never a silent return-0 success) — this makes the
  current W-1/W-2 limitation visible until Phase 3 lands.
- Native: `port/tests/` headless check that a guest `getaddrinfo` call
  still returns the stub error today (documents N-1), flipping to a
  real-resolution assertion when Phase 1 lands; and a check that no
  network symbol resolves to the abort trampoline (N-3).
- Until Phase 2/3 evidence exists, roadmap wording must keep Photon
  multiplayer at NOT STARTED with the R4.3 scope note; this audit does
  not change any status in `PLAN.md`/`PORTING_ROADMAP.md` (out of scope
  for this task).