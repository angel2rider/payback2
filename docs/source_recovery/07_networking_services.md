# 07 — Networking / Online Services (clean-room behavioural spec)

Date: 2026-12-10. Static analysis only. No window, browser, device, or
external network contact was used for this document. This is a
behavioural specification recovered from symbols, strings, disassembly
citations, and prior verification records in this repo — not a copy of
any original source. No credentials and no full application IDs are
reproduced (app IDs below appear only as an 8-hex-digit prefix plus
total length).

Primary evidence (read in full for this spec):

- `docs/verification/AUDIT_MULTIPLAYER_NETWORKING.md` — stack diagram §1,
  stub inventory W-1..W-7 / N-1..N-6 §2, user-visible behaviour §3,
  per-target requirements §4, phased plan §5, gates §7.
- `docs/verification/MULTIPLAYER_NATIVE_TRANSPORT.md` — Phase 0/1 native
  shim completion record, endpoint facts (ports, protocol byte, address
  construction), and the Phase-2 live connection checklist.
- `docs/reference/FEATURE_INVENTORY.md` §7 — GMS (7.3), Apex (7.4),
  cloud (7.2), ads/billing (7.5), share/rate/notifications (7.6).
- Read-only local re-verification for this spec: `nm -D` + `c++filt`
  and `strings -a` on `web/engine/libpayback2.so` (Photon/Chat `op*`
  symbols, GMS/Apex/HW names). No binary was executed.

Artifact identity at time of writing: engine
`web/engine/libpayback2.so` SHA-256
`400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`;
browser artifact `wasm_translator/scene.wasm` SHA-256
`6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
(re-verified unchanged after writing this file; see verification note
at the end).

## 0. Summary verdict

| Capability | Status label | One-line reason |
|---|---|---|
| Photon multiplayer (LoadBalancing + Chat) | `NOT STARTED` | Never reached in either port: JNI sign-in/online/chat gates answer 0, web has no socket layer, no server exists in-repo, embedded app-ID liveness untested |
| Native POSIX socket primitives | `IN PROGRESS` (partial, loopback-proven) | `MULTIPLAYER_NATIVE_TRANSPORT.md`: real `getaddrinfo` with Bionic-layout synthesis, translated `socket/connect/send/recv/select/ioctl/sockopt`, loopback UDP/TCP echo passes headlessly — proven at the shim boundary, not yet guest-driven into Photon |
| Browser socket transport | `NOT STARTED` | No handlers registered in `wasm_translator/scene_runtime.mjs`; guest sits in PairIP oracle GOT holes (`relocate.mjs`; audit W-1/W-2) |
| GMS sign-in / achievements / leaderboards / invites | `NOT STARTED` | Signed-out defaults in both ports (FEATURE_INVENTORY §7.3) |
| Apex AGAPI / challenges / server time (`httpGet`) | `NOT STARTED` | No JNI handler anywhere; generic default returns null/empty (audit W-5) |
| Ads / billing IAP | `NOT STARTED` | Booleans/ints default to "cannot show / not purchased"; nothing shown, sold, or faked (§7.5) |

The exclusion fails closed: the Play → Multiplayer menu reaches
sign-in/consent text ("Please sign in to Google Play", phrase 2749) and
stops. No crash, hang, or fake-success connection is reachable in normal
play because the JNI gates fire before any socket call (audit §3).
Single-player is unaffected. Nothing in this subsystem may be presented
as working until Phase-2-style evidence exists (two instances in one
room, §6.4).

## 1. Photon client–server model

### 1.1 Topology — client-server only, no peer-to-peer, no LAN mode

The guest statically links the ExitGames Photon C++ SDK (audit §1:
1,762 `ExitGames` dynamic symbols). The model is strictly
client–server, in three server roles plus a parallel chat service:

```
Guest UI phrases --> JNI gates (Java side in original) --> Photon SDK
  LoadBalancing::Client  (rooms, lobby, events)   app ID #1
  Chat::Client           (text chat)              app ID #2 (parallel)
        |
        v  PhotonPeer / Internal::{EnetPeer, TPeer}
  NameServer --opAuthenticate--> redirects to --> Master server
        |                                            |
        |                          opAuthenticate again, join lobby
        |                                            v
        +-------------------------------------> Game server (room)
  Chat:  NameServer --opAuthenticateOnNameServer--> FrontEnd
              --opAuthenticateOnFrontEnd--> Chat channels
```

Facts that constrain any reimplementation:

- **No peer-to-peer / direct-IP mode in this SDK path.** "LAN play"
  would still require a Photon Server (Master+Game+Chat apps) speaking
  the same wire protocol (audit §1). A clean-room substitute must
  therefore implement server roles, not just a socket pair.
- **No WebSocket transport class exists in the binary** (no
  `WsConnect`/`WebSocket` symbol; only `EnetConnect` and `TConnect`).
  The guest cannot speak `wss://` to a Photon-compatible endpoint
  unmodified. Browser support must translate *below* the guest's POSIX
  socket calls (§6.2).
- **No TLS in the guest.** No OpenSSL/libssl import exists among the
  ~149 undefined dynamic symbols (audit §1). Photon session encryption
  is the SDK's own scheme: `opExchangeKeysForEncryption` on
  `PeerBase`, `egbn_*` (big-number, Montgomery) and `egaes256_*`
  (AES-256) symbols, 4 functions / 4,236 instructions in coverage
  (`bucket_report.md`, FEATURE_INVENTORY §7.1). If TLS is wanted on a
  browser leg, the host relay provides it; the guest never sees it.
- **No voice chat** in the multiplayer path: `opus_encoder_ctl` sits in
  the never-executed coverage bucket (audit §1). Chat is text-only.
- Coverage: the `photon-networking` bucket is 4 functions / 5,063
  instructions, "needs a live Photon server" — the callbacks are
  import-gated, their only referrers being the import bridges
  (audit §1; FEATURE_INVENTORY §7.1). Static presence ≠ executed.

### 1.2 Ports and protocol selection

Two transport classes, selected by a protocol byte (audit §1;
`MULTIPLAYER_NATIVE_TRANSPORT.md`, "Photon endpoint facts"):

| Transport class | Socket shape | Default port | Key addresses in pinned `.so` |
|---|---|---|---|
| `Internal::EnetConnect` (UDP) | `socket(AF_INET=2 or AF_INET6=10, SOCK_DGRAM=2, IPPROTO_UDP=17)` | **5055** (`0x13bf`) | factory `0x33bae4`; port getter `0x33baa0` |
| `Internal::TConnect` (TCP) | `socket(AF_INET or AF_INET6, SOCK_STREAM=1, IPPROTO_TCP=6)` | **4530** (`0x11b2`) | factory `0x3367b8`; port getter `0x33677c` |

Selection mechanics (from disassembly cited in the transport record):

- `LoadBalancing::Client::connect(auth, region, appId, protocol)`
  at `0x305b3c` reads the protocol byte at `this+0x270` (`0x305d14`)
  and picks 5055 vs 4530 accordingly. A `+3` port offset in one branch
  (`0x305d2c`) suggests a secure-variant port, but the flag semantics
  were **not traced** (unknown U-4, §7).
- The same function builds a `"<addr>:<port>"` string and calls
  `PhotonPeer::connect(string, NULL)` (`0x305d9c`); a reconnect path
  reuses a stored `host:port` (`0x305c5c`).
- `PhotonConnect::startConnection` (`0x3266f8`) parses `host:port`
  itself (including `[v6]` bracket handling) and spawns the connect
  thread. `getAddrInfo` (`0x325f84`) calls `getaddrinfo` with
  `service=NULL`, reads `ai_family` at **+4** and `ai_addr` at **+0x20**
  (Bionic layout — the reason native shims must synthesise results
  rather than hand back Darwin `addrinfo`, whose `ai_addr` is at
  +0x18), and the guest patches the port into the sockaddr itself.
- `sendBuffer`/`recvBuffer` (`0x325d34`/`0x32608c`) bottom out in PLT
  `send`/`recv`. The guest compares Linux errno codes (EAGAIN=11 retry,
  EINPROGRESS=115 retry, EMSGSIZE/ENETUNREACH/ECONNRESET error classes),
  which is why the completed native shims publish Linux errno values
  into the guest's Bionic errno slot (`MULTIPLAYER_NATIVE_TRANSPORT.md`).

**Which protocol the game actually requests is unknown.** The byte at
`this+0x270` was not traced to its construction site in game/UI code
(audit §6; transport record checklist step 3). Both transports are
implemented in the SDK and both are now shimmed natively, so a
server/relay design must support both until live observation decides
(unknown U-3).

**Endpoints are runtime values, not literals.** No `*.exitgames.com`,
`photoncloud`, region, `localhost`, or `127.0.0.1` hostname literal
exists in strings. `LoadBalancing::Client::NAMESERVER` (BSS symbol at
`0x24af530`) and `Chat::Client::M_NAMESERVER` (`0x24af5c8`) exist, but
the host and region string passed to `Client::connect` /
`selectRegion` are filled at runtime by game code that was not traced.
Any clean-room deployment must *discover* the NameServer hostname by
observation (checklist step 1 in the transport record: resolver-query
logging under `PB_NET_TEST=1`), then redirect it (e.g. `/etc/hosts` to
`127.0.0.1`) for loopback capture — binary patching would need its own
provenance record and is not assumed here.

**Embedded app IDs.** Two UUID-shaped literals (each a 36-character
UUID string) sit in `.rodata` at file offsets `0x66259` and `0x6a778`,
consistent with separate LoadBalancing and Chat app IDs. Prefixes only,
per this spec's rules: `b7936cff-…` and `41399564-…`. Validity, region
binding, and liveness were **not tested** (no external calls permitted
in either audit). Whether the corresponding Photon Cloud apps still
exist is unknown U-1.

### 1.3 Authentication flow (packet-name level)

No byte layouts are specified here — they were not extracted; capture
requires the loopback step (§6.4, unknown U-6). The *named* sequence,
from symbols in the pinned binary (re-verified by `nm` for this spec):

1. **JNI gates (original, Java side).** Guest UI first consults
   `GMS_isSignedIn` / `GMS_startSignIn`, `ANDROID_isOnline`,
   `ANDROID_isChatAllowed`, and invite arrival via
   `ANDROID_getReceivedURL` (`"payback2://invite="`). In both ports
   these currently answer signed-out/offline/empty, which is the
   primary dead-end (§3 of audit; FEATURE_INVENTORY §7.1/§7.3).
   Under the native test-only env flag `PB_NET_TEST=1` the three gates
   return 1 with an explicit "SYNTHETIC … not a real Google sign-in"
   log line (`MULTIPLAYER_NATIVE_TRANSPORT.md`); this creates no
   Google identity or token.
2. **Transport init.** `PhotonPeer::connect(host:port)` establishes the
   socket via `EnetConnect::socket` or `TConnect::socket`; then the
   peer init handshake runs — `Internal::TPeer::sendInit` (`0x335554`)
   on the TCP path and the `EnetPeer` init path on the UDP path —
   before any application operation. Reliable/unreliable command
   queueing, CRC (`EnetPeer::calculateCrc`), fragmentation
   (`sendInFragments`), and ack handling (`sendAcksOnly`) live in
   `EnetPeer` and are part of the wire behaviour a clean-room server
   must match (§6.3).
3. **Region (optional/client-driven).** `Client::opGetRegions` /
   `Peer::opGetRegions` and `Client::selectRegion(string)` exist in
   the SDK; the region value the game passes was not determined
   statically (unknown U-2). A clean-room NameServer must at minimum
   tolerate whatever region string arrives.
4. **NameServer authentication.** `LoadBalancing::Peer::opAuthenticate`
   (`0x31126c`; args: appId, appVersion, enable-encryption flag,
   `AuthenticationValues`, flag, region) is sent to the NameServer.
   Server replies redirect the client to a Master server address.
5. **Master authentication.** `opAuthenticate` repeats against the
   Master. `AuthenticationValues` (symbols re-verified) carries:
   `setType(byte)`, `setUserId`, `setSecret`, `setData(bytes)`,
   `setParameters(string)`, `setParametersWithUsernameAndToken(user,
   token)`. A multi-step custom-auth continuation also exists in the
   SDK: `Client::opCustomAuthenticationSendNextStepData`.
   **Whether the game ever populates a token, a userId, or neither
   (anonymous) is the open anonymous-auth question (§6.5, unknown U-5).**
   No custom-auth secret or GMS OAuth client evidence exists in the
   engine binary; GMS auth material, if any, lives Java-side in the
   original APK, which is not present here.
6. **(Optional) session encryption.** `Client::establishEncryption` →
   `PeerBase::opExchangeKeysForEncryption`, using the SDK's
   big-number/AES-256 helpers. Whether the game enables it (the
   `opAuthenticate` boolean) was not traced (unknown U-7).
7. **Lobby / room entry** (§2). `onConnectToMasterFinished` and
   `onStatusChanged` are the client callbacks that follow Master auth;
   `onOperationResponse` (`0x30a424`, 2,385 instructions) and
   `onEvent` (`0x308764` LoadBalancing; `0x319510` Chat) dispatch all
   later traffic.
8. **Chat (parallel client).** `Chat::Client::connect(auth, region)`
   (`0x317e14`) with app ID #2: `Chat::Peer::opAuthenticateOnNameServer`
   (`0x31a4d4`) → redirect → `opAuthenticateOnFrontEnd` (`0x31a9d4`) →
   channel operations (§2.2). Chat welcome phrase 2066; mute/block
   phrases 2894–2897 (FEATURE_INVENTORY §7.1) imply moderation controls
   exist in UI regardless of transport.

## 2. Room, lobby, and chat operations a server must speak

Symbol presence in the SDK is **not** proof the game calls every op.
The table separates (a) menu-proven flows, (b) SDK ops present in the
binary whose game-level use is unconfirmed, and (c) chat ops.

### 2.1 Menu-proven multiplayer flows (FEATURE_INVENTORY §7.1; audit §1/§3)

Main menu → Play → Multiplayer submenu (phrase table `0x381898`):
Quick (2764), Public (3231), Private (3233), Shortcode (2742); join
screen `0x3825a0`. Lobby phrases 2733–2775 include Finding match /
Connecting / Unable to join room.

| Menu entry | Behavioural meaning | Photon op(s) (symbol-level) |
|---|---|---|
| Quick Match | Matchmaking into any open room matching criteria | `Peer::opJoinRandomRoom` (hashtable criteria, byte flags, expected-users, lobby name/type) |
| Public | Browse/join a named visible room | `opJoinLobby` then `opJoinRoom(name, …)` or `opJoinOrCreateRoom` |
| Private | Create or join a named, non-listed room | `opCreateRoom(name, RoomOptions, props)` / `opJoinRoom(name, …)` |
| Shortcode | Join by short code entered in UI | Same named-room path; code is the room name (exact encoding unknown, U-8) |

`RoomOptions` setters present in the binary define the room-property
surface a clean-room server must honour: `setIsOpen`, `setIsVisible`,
`setMaxPlayers`, `setPlayerTtl`, `setEmptyRoomTtl`, `setLobbyName`,
`setLobbyType`, `setCustomRoomProperties`, `setPropsListedInLobby`.
Player/room custom properties go through hashtables
(`opSetPropertiesOfRoom/Player`, `addCustomProperties`/
`mergeCustomProperties` on `MutableRoom`/`MutablePlayer`) — these are
the likely carriers for race mode, laps, player name, car choice, etc.,
but **key names and value types are unknown without capture (U-8)**.

### 2.2 SDK operation inventory (present in binary; game use unconfirmed per-op)

LoadBalancing `Peer`/`Client` ops (addresses from `nm -D` this spec):

- Auth/session: `opAuthenticate`, `opGetRegions`, `opCustomAuthenticationSendNextStepData`, `opWebRpc`, `opCustom`, `fetchServerTimestamp`, `establishEncryption`, `disconnect`, `service`/`serviceBasic` pump, `sendOutgoingCommands`/`dispatchIncomingCommands`, `sendAcksOnly`.
- Lobby: `opJoinLobby` (`0x310a1c`), `opLeaveLobby` (`0x310688`), `opLobbyStats` (`0x311de4`, with `LobbyStatsRequest/Response` types), `selectRegion`, auto-join-lobby flag (`setAutoJoinLobby`).
- Rooms: `opCreateRoom` (`0x3134b4`), `opJoinRoom` (`0x313808`), `opJoinOrCreateRoom` (Client `0x3073a0`), `opJoinRandomRoom` (`0x3124ec`), `opLeaveRoom` (`0x310c0c`), `opSetPropertiesOfRoom`, `opSetPropertiesOfPlayer`.
- In-room events: `opRaiseEvent` (`0x310d80`) with `RaiseEventOptions` (`setChannelID`, `setEventCaching`, `setInterestGroup`, `setReceiverGroup`, `setTargetPlayers`, `setCacheSliceIndex`, `setForwardToWebhook`) — almost certainly the gameplay-synchronisation channel (positions/race state), but event codes/payloads are **entirely unknown without capture (U-8)**. Interest groups via `opChangeGroups`.
- Social: `opFindFriends` (`0x311c68`, `FriendInfo` type).

Chat `Peer`/`Client` ops: `opAuthenticateOnNameServer`,
`opAuthenticateOnFrontEnd`, `opSubscribe`/`opUnsubscribe` (channels),
`opPublishMessage`, `opSendPrivateMessage`, `opAddFriends`/
`opRemoveFriends`, `opSetOnlineStatus`, `fetchServerTimestamp`,
`disconnect`.

A clean-room server does not need all of these to prove the first
two-instance match (§6.4 gives the P0 subset), but a server that omits
an op the guest actually sends will desync or error the client —
which ops those are is determinable only by capture against a
loopback stub (§7).

## 3. GMS / Apex / cloud / ads / billing surface

All of the following are **out of scope / degraded** in both ports by
the R4.3 rule: documented, not simulated (FEATURE_INVENTORY §7).
Functional descriptions below say what each service *did* in the
original, which is what a clean-room replacement would have to provide.

### 3.1 Google Play Games (GMS) — identity, achievements, leaderboards, invites

JNI surface (strings in `.so`, re-verified for this spec): `GMS_isSignedIn`,
`GMS_startSignIn`, `GMS_isSigningIn`, `GMS_getCurrentPlayerId`,
`GMS_getCurrentPlayerDisplayName`, `GMS_getAchievementProgress`,
`GMS_setAchievementProgress`, `GMS_submitToXpLeaderboard`,
`GMS_getXpLeaderboard*` (rank, size, total players, entry score/name/
is-local), `GMS_getNumFriends`, `GMS_getFriendDisplayName`,
`GMS_getFriendPlayerID`, `GMS_getLastInviter`, `GMS_getLastInviteVariant`,
`GMS_getInviteSent`, `GMS_cancelSentInvites`, `GMS_boughtIAP`,
`GMS_buyIAP`, `GMS_getIAPTitle/Price/Description`, `GMS_haveIAPsUpdated`,
`GMS_transactionInProgress`. Original APK bundled Play Games 23.1.0 /
Sign-In 20.7.0 (FEATURE_INVENTORY §7.3, citing `APK_ANALYSIS.md`).

Functionally: GMS supplied (a) the signed-in identity the multiplayer
gate checks, (b) a friend graph and invite delivery (`payback2://invite=`
deep links arrive via `ANDROID_getReceivedURL`), (c) achievements and
XP leaderboards the UI phrases reference (leaderboards ph 3455–3459,
achievements ph 3320ff), and (d) the billing client (§3.4). In the
ports: `GMS_isSignedIn -> 0`, `GMS_getLastInviteVariant -> -1`,
`GMS_getLastInviter -> ""`; achievements/leaderboards are silently
frozen and never claimed to progress.

### 3.2 Apex backend (AGAPI over HTTP) — challenges, invites, server time

Parallel to Photon, not part of it. The guest calls a Java
`httpGet(String)` JNI bridge (string `"httpGet"` in `.so`); the
original Java side fetched templated URLs under one base:
`http://www.apex-designs.net/pb2scripts_2106_14_android` (an `https://`
variant string also exists in the binary). Endpoint families cited in
FEATURE_INVENTORY §7.4 / audit §1:

- Cloud-save / profile sync scripts: `%s/a.php`, `%s/a_us.php`,
  `%s/a_we.php` (offsets `0xeb77c`) and the challenge variant
  `%s/%c.php?challenge_id=%d&player_id=…` (`0xf0a38`); a generic
  `%s/%c.php?a=%d…` and `%s/cp.php…` telemetry form (7-int) also exist.
- Invites: `pb2_invite.php?game_id=` / `?game_id=%s`.
- Static pages: `privacy_policy.html`, `payback2_faq_android.html`.
- `fetchServerTimestamp` anti-cheat behaviour (server-clock checks);
  challenge phrases Hourly/Daily/Weekly (ph 2735–2737, 3273–3276).

Functionally: this backend supplied rotating challenges with
server-validated scores, invite-link generation, cloud-save merge
material (§3.3), and trusted time. In the ports there is **no**
`httpGet` handler (web `jni_env_shim.mjs` has none; native likewise —
audit W-5), so challenges never populate and no error is surfaced
beyond inert defaults. Endpoint liveness was not tested and must not
be assumed. Note for any browser revival: plain `http://` endpoints
can never be fetched from an HTTPS page (mixed content) — a same-origin
proxy or the relay (§6.2) is required.

### 3.3 Cloud save / account sync

Guest path: `GAME_MergeData` JNI entry → `PROFILE_QueueMergeCloudSavedData`
(`0x20d5e0`) → drainer (`0x20d4c0`) → `SETTINGS_MergeSaveBuffer`
(`0x1db0ec`) (FEATURE_INVENTORY §7.2); `HW_WriteToCloud` is in the JNI
surface. Functionally this merged cloud saves into the local profile
when an account existed. In the ports: local files only; no merge ever
occurs; local save is explicitly **not** cloud save.

### 3.4 Ads and billing (IAP)

JNI surface: `HW_ShowInterstitial`, `HW_PlayVideoAd`,
`HW_CanPlayVideoAd`, `HW_CanShowInterstitial`,
`HW_GetTopAvailableInterstitialPriority`, `HW_GetTopAvailableVideoPriority`,
`ANDROID_GetAdViewed`, `ANDROID_setAdPriorityVideo/Interstitial`,
`ANDROID_haveMadePurchase`, plus the GMS IAP names in §3.1. Original
APK: AdMob 24.5.0 with 8-network mediation, Billing 7.0.0
(FEATURE_INVENTORY §7.5). Client-side-only entitlements in the
original: `coin_unlimited`, `noads`, `coin_doubler`; shop phrases
include Coin Doubler (3460), Unlimited Coins (3461), Ad Break (3435),
Watch ad (3437), Restore Purchases (2789), playing-time packs
(3203–3207).

Functionally: rewarded/interstitial video funded coins and
multiplayer-time extensions; IAP sold permanent boosts. In the ports:
`HW_Can*Ad -> 0`, `ANDROID_getAdViewed -> 0`, `GMS_*IAP -> 0/""` — no
ad is shown and no purchase is possible *or faked*; the items are
simply unobtainable. The ports deliberately do not reproduce the
original's client-side-only entitlement grant as a fake store.

### 3.5 Share / rate / tell-a-friend / privacy / notifications

JNI surface: `ANDROID_AskToRate`, `ANDROID_GetRateStateUpdated`,
`ANDROID_GetAskedToRate`, `ANDROID_GetEnjoying`, `ANDROID_ShareText`,
`ANDROID_doShareType`, `ANDROID_tellAFriend`,
`ANDROID_GetShareInviteLinkInProgress`, `ANDROID_SyncCohort`,
`HW_CanTellAFriend`, `HW_GetTellAFriendSentType`, `HW_OpenURL`,
`ANDROID_ShowPrivacyOptions`, `ANDROID_init/clear/closeNotificationQueue`,
`ANDROID_addNotificationToQueue`. Several of these were already empty
stubs in the original Java (`HW_LogEvent`, `HW_ShowMoreApps`,
`GMS_invitePlayers`), and scheduled reminders were non-functional on
Android 13+ (FEATURE_INVENTORY §7.6).

Port behaviour worth preserving in any clean-room client: both ports
return `HW_GetTellAFriendSentType -> 3` ("not sent") because returning
0 caused a reward loop rewriting saves ~56×/s. Rate/share dialogs
never complete or award; privacy links have no target wired;
notifications are inert — no queue consumer exists in either host.

### 3.6 PairIP anti-tamper (not a service feature)

`com.pairip.application.Application`, signature checks,
`libpairipcore.so`, `VENDING.CHECK_LICENSE` (FEATURE_INVENTORY §7.7).
The ports run the already-patched engine with plaintext `.text`; the
PairIP VM entry is a required stub. There is no user-visible feature
to reimplement and it must never be simulated.

## 4. Current port state (what exists, what does not)

**Native (macOS).** Transport primitives are completed at the shim
boundary (`MULTIPLAYER_NATIVE_TRANSPORT.md`, superseding audit items
N-1/N-2/N-4): real host `getaddrinfo` with synthesised Bionic-layout
results (`ai_family@+4`, `ai_addr@+0x20`, `ai_next@+48`, Linux
sockaddr copies, field-translated hints, `EAI_*` mapping), working
`freeaddrinfo`, and explicit translated wrappers for
`socket/connect/send/recv/sendto/recvfrom/select/ioctl/setsockopt/
getsockopt/getsockname/getpeername` with Linux errno publication into
the guest slot and request-code mapping (e.g. `FIONREAD 0x541b`).
Network symbols can no longer fall through to raw `dlsym` or the
abort trampoline. Verified headlessly: loopback UDP and TCP echo,
`select`, `ioctl(FIONREAD)`, sockopt translation, Linux errno values
(`port/tests/native_net_harness.c`, `verify_native_net.sh` exit 0);
save/audio gates still pass. **Not** verified: any guest-driven socket
call into Photon (blocked by gates/default sign-in and the absence of
a peer), remote-name resolution, and any Photon packet. `close` is
correctly left to host `dlsym` (host fds); `bind/listen/accept` are
absent because the guest is a client only.

**Web.** Unchanged from the audit: no socket/connect handlers
registered (W-1), `send/recv/getaddrinfo/freeaddrinfo/setsockopt/
ioctl/select` are unrelocated oracle holes with no name in
`symbol_map.json` (W-2), the legacy Unicorn worker's return-0
trampolines are a latent dereference risk if ever reached (W-3), and
`scene_libc.mjs` excludes sockets by design (W-6). No WebSocket,
WebRTC, or raw-socket guest path exists in `web/` or
`wasm_translator/` (grep-verified in the audit). JNI defaults mirror
native signed-out behaviour (W-4/N-5), including `ANDROID_isOnline`
defaulting to an unset config value → 0.

## 5. What "working" requires — targets compared

Native has direct sockets, so its blockers are: (1) a server (§6.3),
(2) discovery of the runtime NameServer host/region (U-2), (3) the JNI
identity policy (§6.5), and (4) protocol-byte confirmation (U-3).
Browser additionally needs an entire guest socket API in JS plus a
relay (§6.2), because browsers have no raw UDP/TCP at all. Both need
the same server; neither needs any change to the pinned guest binary.

Explicitly not recommended (audit §5): faking `GMS_isSignedIn -> 1` as
a permanent default, or returning synthetic Photon responses so menus
"appear to work". A clearly-labelled synthetic gate for headless
transport tests already exists (`PB_NET_TEST=1`) and must stay opt-in.

## 6. Clean-room server / client requirements

### 6.1 Native client (prerequisites already met vs remaining)

Met: socket-API translation layer (above), honest signed-out default,
opt-in synthetic gate for testing. Remaining before any live attempt:

1. Discover the runtime NameServer hostname and region (resolver
   logging under `PB_NET_TEST=1`; transport-record checklist step 1).
2. Loopback capture: redirect that hostname to `127.0.0.1`, listen on
   UDP 5055 and TCP 4530, capture the Init handshake and first
   `opAuthenticate`, and confirm the guest enters its error state —
   not an abort — on malformed replies (checklist step 2). This is
   also the first guest-driven `getAddrInfo → socket → connect →
   send` evidence.
3. Record the chosen protocol (UDP vs TCP; the `+3` secure-port
   branch) from capture (checklist step 3).

### 6.2 Browser client — relay is mandatory

Design (audit §4): implement the guest socket API in the JS runtime
(register real handlers for `socket`, `connect`, `send`, `recv`,
`getaddrinfo`, `freeaddrinfo`, `setsockopt`, `select`, `ioctl`,
`close`): allocate guest fds, buffer datagrams, honour non-blocking
semantics via the existing thread/JSPI machinery, return synthetic
Bionic-layout `getaddrinfo` results, and remap `connect` to the
relay endpoint. Then:

- **Relay:** browser WebSocket (`wss://`, TLS-terminated) ↔ relay ↔
  raw UDP 5055 / TCP 4530 to the Photon-compatible server. One binary
  WS message per guest `send()` preserves connected-UDP message
  boundaries; the TCP variant needs stream reassembly on the relay.
  Relay must preserve ordering, handle both transports, and add
  auth-to-relay, abuse limits, and hosting/TLS operations — none of
  which exists in this repo today.
- **WebRTC DataChannels** to the same relay would give better
  datagram semantics but worse operations (STUN/TURN, signalling);
  not recommended for v1.
- **Apex `httpGet`** (if challenges/cloud are scoped in) needs a
  same-origin proxy or the relay for the mixed-content reason (§3.2);
  this does not affect Photon match traffic.
- Mobile browsers inherit all of the above plus their own unclosed
  gates; nothing multiplayer-specific is testable until desktop web
  works (audit §4).

### 6.3 Server options (pick one; none exists in-repo)

Confirmed inventory: **no server in this repo** — no Photon Server
config, Dockerfile/compose, relay code, or game-server code (audit
§4). Options, in increasing clean-room effort:

1. **Photon Cloud with the embedded app IDs.** Cheapest *if* the two
   app IDs are still valid and bound to the expected regions — both
   unknown, untested, and testable only with permission + network
   access outside this spec's constraints. The guest's own
   NameServer/Master/Game/Chat wire behaviour would be the reference.
2. **Self-hosted Photon Server (proprietary ExitGames binary +
   licence).** Configure Master/Game/Chat apps matching guest ports
   (5055 UDP / 4530 TCP). Not in this repo and not redistributable by
   us; procurement/setup time applies.
3. **Clean-room Photon-protocol server (the subject of this spec).**
   Must implement, behaviourally: NameServer authenticate + redirect,
   Master authenticate, lobby join/leave/stats, room create/join/
   join-random/join-or-create/leave with `RoomOptions` semantics,
   room/player property hashtables, `opRaiseEvent` fan-out with
   caching/targeting/interest-group options, the `EnetPeer` wire
   layer (reliable/unreliable commands, acks, CRC, fragmentation,
   resend, server-timestamp/ping), optional session encryption
   (`opExchangeKeysForEncryption` DH + AES-256), and the Chat service
   (NameServer→FrontEnd auth, channels, publish/private messages,
   friends, online status). Wire formats, op codes, and parameter
   keys must be recovered from **capture**, not copied from any
   external implementation knowledge beyond the public behaviour of
   the named operations.

### 6.4 Minimum end-to-end evidence (Phase-2 exit, from audit §5)

Two instances (native+native first — cheapest proof) connect, pass
NameServer→Master auth, enter one room (Quick via `opJoinRandomRoom`
and/or named via create/join), exchange at least one `opRaiseEvent`,
and exchange one Chat message — with captures/logs retained and
limitations stated. Browser exit additionally requires two browser
instances via the relay with zero `UnknownGuestCallError` for socket
symbols in strict mode.

### 6.5 The anonymous-auth question (product decision, not transport)

The guest gates on GMS sign-in before Photon, but Photon
`AuthenticationValues` supports multiple shapes (type, userId,
secret, data, username+token parameter pair; §1.3 step 5). Open
questions: does the guest populate a GMS-derived token/userId, an
empty identity, or a locally generated userId? Does the target server
accept type-0 anonymous auth? Options:

- **(a) Anonymous Photon auth** — viable only if guest code path +
  server both accept it (verify by capture/live test, U-5).
- **(b) Labelled local identity** — a synthetic player id/name shim,
  presented honestly as local, never as Google sign-in. A clean-room
  server can mint/accept such ids deterministically.
- **(c) Real GMS** — requires an OAuth client + Play Games web/native
  reimplementation; a separate product, out of scope here.

Faking a Google token is prohibited by the repo's evidence standard.

### 6.6 Clean-room GMS/Apex equivalents (only if scoped in)

- Identity/achievements/leaderboards: our own backend behind the
  existing JNI names, or a purely local store — either way labelled
  as non-Google. Google's Play Games backends are unreachable without
  Play Games itself.
- Challenges/cloud: reimplement the *behaviour* (rotating challenge
  definitions, score submission, server time, cloud-save merge
  payloads) behind an `httpGet`-compatible facade served by the relay
  or a same-origin proxy. Original endpoint payloads/formats are
  unknown without capture (U-9); the original `http://` hosts'
  liveness must not be assumed.
- Ads/billing: no clean-room equivalent short of a real ad network /
  store integration; default scope keeps them unobtainable-not-faked.

## 7. Explicit unknowns requiring live observation

Each item below is **not determinable statically** from the evidence
available to this spec. "Live observation" means the permitted-network
checklist in `MULTIPLAYER_NATIVE_TRANSPORT.md` (steps 1–5), which this
spec did not execute.

- **U-1 App-ID validity.** Whether either embedded app ID
  (`b7936cff-…`, `41399564-…`, 36-char UUIDs) still maps to a live
  Photon Cloud app, its region binding, and which ID is
  LoadBalancing vs Chat.
- **U-2 Runtime endpoint + region.** The NameServer hostname(s) and
  the region string the guest passes to `connect`/`selectRegion`;
  no literals exist in the binary.
- **U-3 Protocol selection.** Whether the game requests UDP/Enet
  (5055) or TCP/TConnect (4530) — the byte at `Client+0x270` was not
  traced to its construction site.
- **U-4 Secure-port `+3` branch.** Semantics of the `+3` port offset
  branch in `Client::connect` (`0x305d2c`).
- **U-5 Anonymous auth.** Whether guest + server accept Photon auth
  with no GMS token/userId (AuthenticationValues type 0), a supplied
  userId, or a custom-auth multi-step exchange
  (`opCustomAuthenticationSendNextStepData` exists in the SDK;
  game use unknown). Also whether `opAuthenticate`'s
  encryption-enable flag is set (U-7).
- **U-6 Wire format.** Init handshake bytes, op/event codes,
  parameter keys/types for every `op*` in §2, `EnetPeer` command
  framing/CRC/fragmentation details, and error behaviour on
  malformed replies. Symbol names only are known today.
- **U-7 Session encryption.** Whether `establishEncryption` /
  `opExchangeKeysForEncryption` is exercised by the game, and with
  which parameters.
- **U-8 Gameplay payloads.** `opRaiseEvent` event codes/payloads,
  room/player property keys (mode, laps, car, name…), shortcode
  encoding, matchmaking criteria hashtable for Quick, and Chat
  channel naming (per-room? global?).
- **U-9 Apex protocol.** Request/response formats of the
  `a.php`/`%c.php`/`cp.php`/`pb2_invite.php` families, challenge
  lifecycle rules, server-time/anti-cheat checks, and cloud-merge
  payload semantics — plus current liveness of the original hosts.
- **U-10 Server-side limits.** Room/player TTL defaults actually
  used, max players, lobby type used by the game, disconnect/timeout
  values (`setDisconnectTimeout` exists; game values unknown), and
  ping/timestamp intervals.

## 8. Complexity / effort per phase

Engineering-days for one developer, excluding waiting on third
parties (licences, hosting, permission). Native Phase 1 is partially
spent (see note). Estimates inherited from audit §5, adjusted where
the transport record changed the facts; all are judgement, not
measurements.

| Phase | Work | Effort | Exit evidence |
|---|---|---|---|
| 0. Decision + honest dead-end | Record product decision (Photon Cloud / self-hosted / clean-room / permanent exclusion); optional ≤25 s headless confirmation probe of the sign-in dead-end | 0.5–1 d (decision is the long pole) | Decision note; probe log or recorded skip rationale |
| 1. Native transport completion | **Done at shim boundary** (real `getaddrinfo` + Bionic synthesis, translated socket suite, loopback echo — transport record). Remaining: guest-driven socket evidence via loopback Photon stub | Was 2–4 d; residual capture harness ~1–2 d | Guest `getAddrInfo→socket→connect→send` to a local listener; no aborts |
| 2a. Native E2E vs Photon Cloud | Confirm app-ID validity/region (permitted network only); anonymous-vs-token auth resolution; Quick + named rooms + chat between two native instances | 3–6 d **if** app IDs live | Two-instance match record + regression test in `port/tests/` |
| 2b. Native E2E vs self-hosted Photon Server | Procure licence/binary; configure Master/Game/Chat on 5055/4530; same E2E as 2a | 1–2 w incl. procurement/setup | Same as 2a |
| 2c. Clean-room Photon server | Wire capture + format recovery (1–2 w); NameServer/Master/Game incl. `EnetPeer` reliability layer + room/lobby ops (3–5 w); Chat service (1–2 w, parallelisable); encryption if guest requires it (+1 w) | **4–8 w+** (audit concurs; not recommended without dedicated effort) | Two-instance match + chat against clean-room server only; capture corpus retained |
| 3. Browser transport via relay | JS guest-socket API + Bionic `getaddrinfo` synthesis + connect remapping in `scene_runtime`; WS↔UDP/TCP relay (TLS, boundary preservation, both transports); `httpGet` proxy if Apex scoped in | 1.5–3 w (hosting/ops excluded) | Two headless browser instances complete Quick match via relay; strict mode clean of socket `UnknownGuestCallError` |
| 4. GMS / Apex equivalents | Labelled local identity + own leaderboard/challenge/cloud backend behind existing JNI/`httpGet` names; real GMS = separate product | ~1 w for labelled-local + `httpGet` proxy; open-ended for real GMS | Per-feature records; nothing presented as Google sign-in unless it is |

Recommended sequencing if multiplayer is re-scoped **in**: Phase 0 →
Phase 1 residual capture → Phase 2a (cheapest proof; fall back to 2b,
then 2c only with a dedicated effort) → Phase 3 → Phase 4. If the
embedded app IDs are dead, the honest outcomes are 2b/2c or the
documented exclusion — not a simulation. Roadmap wording stays
`NOT STARTED` for Photon multiplayer until Phase-2 evidence exists;
this spec changes no status.

## 9. Regression gates (proposed, from audit §7 + transport record)

- Web: `cd web && npm test` green; add a test asserting guest
  `socket`/`connect`/`getaddrinfo` calls are either handled by a
  registered handler or produce a recorded `UnknownGuestCallError`
  in strict mode — never silent return-0 success.
- Native: `PB_HEADLESS=1 port/tests/verify_native_net.sh` exit 0
  (getaddrinfo layout/EAI mapping, UDP+TCP loopback, select,
  ioctl(FIONREAD), sockopt translation, Linux errno publication);
  `verify_native_save.sh` and `verify_native_audio.sh` remain green.
  Extend with the loopback Init-capture assertion when Phase-1
  residual lands; keep `PB_NET_TEST` opt-in forever.

## 10. Limitations of this spec

- Static only: symbol/string/disassembly citations plus prior
  verification records. No binary execution, no headless probe, no
  network contact, no live Photon/Apex/GMS endpoint touched.
- Line/address citations follow the working tree and pinned `.so` as
  recorded in the source documents (2026-12-10); the tree carries
  pre-existing uncommitted changes unrelated to this spec.
- Which SDK `op*` functions the game actually *calls* (vs merely
  linking) is inferred from menus/phrases for §2.1 only; §2.2 is
  presence, not usage. U-3/U-5/U-6/U-8 resolve only by capture.
- Effort figures are judgement inherited from the audit, adjusted for
  completed Phase-1 native work; they are not measurements.

## Verification note (for this file)

- Only `docs/source_recovery/07_networking_services.md` was created
  by this task. No source, asset, or generated artifact was edited.
- `wasm_translator/scene.wasm` SHA-256 re-verified unchanged after
  writing: `6543e22b…3189f` (full value in header).
- `git diff --check` result: recorded in the handoff for this task.